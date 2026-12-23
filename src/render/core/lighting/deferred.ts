/**
 * Deferred lighting: sun x atmosphere transmittance x eclipse x cloud shadow x cascade + contact shadows,
 * sky irradiance, environment probe (SH9 diffuse + prefiltered cube specular), planetshine, local lights,
 * map fill light, and emissive. Material branches by MATERIAL_ID; terrain, regolith and water go through
 * the overridable chunks.
 */
import { RENDER_FORMATS, type RenderContext } from '@/core/contracts/render';
import type { DefLibrary } from '@/core/contracts/defs';
import type { SimSnapshot } from '@/core/contracts/sim';
import { quat, v3 } from '@/core/math';
import { bodyToSphere } from '../frame/math';
import { createSceneBindings, type SceneBindings } from '../sceneBindings';
import { RINGSHINE_DAY_SIN, RINGSHINE_LAT, RINGSHINE_LON, RINGSHINE_NIGHT_SIN, RINGSHINE_RECOMPUTE_SIN, ringshineGeometryOf, ringshineTable, type RingshineTable } from './ringshine';
import { MAX_BODIES } from '../shaders/chunksFrame';
import { SPOT_SHADOW_MAX, SPOT_SHADOW_SIZE } from '../shadows/spotShadows';
import type { CoreShaderLibrary, Tracked } from '../shaders/library';
import { f32ToF16 } from '../util/gpu';

export interface HapkeParams {
  b0: number;
  hS: number;
  bP: number;
  cP: number;
}
export const DEFAULT_HAPKE: HapkeParams = { b0: 1.8, hS: 0.065, bP: 0.25, cP: 0.3 };

/** Scalar Hapke BRDF x mu0 (rendering-design 8.2); mirrors the WGSL `hapke`. */
export function hapkeBrdfMu0(w: number, mu0: number, mu: number, g: number, p: HapkeParams): number {
  const B = p.b0 / (1 + Math.tan(g / 2) / p.hS);
  const cg = Math.cos(g);
  const P = 1 + p.bP * cg + p.cP * (1.5 * cg * cg - 0.5);
  const gam = Math.sqrt(1 - w);
  const H0 = (1 + 2 * mu0) / (1 + 2 * mu0 * gam);
  const H = (1 + 2 * mu) / (1 + 2 * mu * gam);
  return (w / (4 * Math.PI)) * (mu0 / (mu0 + mu)) * ((1 + B) * P + H0 * H - 1);
}

/** Normalisation geometry of the albedo maps: incidence 30 deg, emission 0, phase 30 deg. */
export const HAPKE_NORM = { mu0: Math.cos(Math.PI / 6), mu: 1, g: Math.PI / 6 };

/** Lambert-equivalent albedo of a Hapke surface with single-scattering albedo w at the normalisation geometry. */
export const hapkeAlbedoAtNorm = (w: number, p: HapkeParams): number => (Math.PI * hapkeBrdfMu0(w, HAPKE_NORM.mu0, HAPKE_NORM.mu, HAPKE_NORM.g, p)) / HAPKE_NORM.mu0;

/**
 * 256-entry inversion table: map albedo (0..1) -> single-scattering albedo w such that rendering at the
 * normalisation geometry reproduces the map value exactly. Albedos above what w -> 1 can reach saturate.
 */
export function buildHapkeLut(p: HapkeParams, n = 256): Float32Array {
  const out = new Float32Array(n);
  const wMax = 0.999999;
  const aMax = hapkeAlbedoAtNorm(wMax, p);
  for (let i = 0; i < n; i++) {
    const a = i / (n - 1);
    if (a >= aMax) {
      out[i] = wMax;
      continue;
    }
    let lo = 0;
    let hi = wMax;
    for (let k = 0; k < 40; k++) {
      const mid = 0.5 * (lo + hi);
      if (hapkeAlbedoAtNorm(mid, p) < a) lo = mid;
      else hi = mid;
    }
    out[i] = 0.5 * (lo + hi);
  }
  return out;
}

/**
 * How the stage's fragment shader is written (why one lighting pipeline takes the browser 3
 * to 4 s to create). The two forms compute the same terms from the same expressions in the same order:
 *
 *  - 'sites': the direct BRDF is called where each kind of light is handled - for the sun, in the
 *    planetshine's loop and in the local lights' loop. The backends have no calls: every call is the whole
 *    function in place, so the five materials' direct BRDFs (the water's is the ocean's, some 700 lines with
 *    its wave sums) stand three times in the compiled shader.
 *  - 'loop': the sun, the two planetshine fills and the local lights are slots of ONE loop whose body calls
 *    the direct BRDF once; the ambient term is added behind the sun's slot, where it always was in the sum.
 *  - 'sun-loop': the sun's site and the ambient term as at 'sites', the other lights at one site (two in all).
 *
 * THE DEFAULT IS 'loop' (first-frame round, by the lead's word): created alone in 1.9 s where 'sites' takes 3.8 to
 * 4.9 s and 'sun-loop' 2.6 s (out/scratch/first-frame/logs/j7-quiet-by-form.log, gpu-quiet), and the image gate with
 * it on 33 of 33 clean, every exact checkpoint at 0 pixels (j6-gate-loop.log): the same products in the same order.
 */
export type LightingForm = 'sites' | 'loop' | 'sun-loop';
export const LIGHTING_FORM_DEFAULT: LightingForm = 'loop';

/**
 * SUN_LIT_TARGET (round picture-stability 3, the lead's corrected decision on METER2 rule 8): the stage's second
 * target, 'scene.sunLit', holds for every geometry pixel the share of what it shows (its pre-exposed luminance, the
 * emissive included) that the SUN'S BEAM gives it - the sun's slot of the sum, after the air, the eclipse, the cloud,
 * the cascades and the contact shadow. 0 where nothing but emitters, local lights, the planetshine or the sky light
 * the pixel (city lights, lamps, the ground a flame lights), 1 on ground in full sun, and 0 where no geometry is (the
 * target is cleared every frame). The exposure meter counts it (exposureMeter.ts): the share of the frame that is
 * sunlit surface, which METER2 rule 8 (b) weighs by. The HDR colour is the same to the bit (the same products in the
 * same order: the sun's term is read off the sum, not added again).
 */
export const SUN_LIT_FORMAT: GPUTextureFormat = 'r8unorm';

/** Texels of a ring's optical-depth row at level 0 and its levels (down to one texel). */
export const RING_DEPTH_WIDTH = 512;
export const RING_DEPTH_LEVELS = 10;

/**
 * The chunk 'rings' (request core-15's second half, round picture-stability 6): the rings' shadow
 * for any pass. The includer declares `ringDepthTex: texture_2d_array<f32>` - the shared resource 'rings.opticalDepth',
 * through the scene binding set 'rings' (the deferred lighting binds the same texture in its own group) - and has the
 * frame uniforms and `linearClamp`. The deferred lighting's function, moved here as it was (no pixel moves).
 */
export const RINGS_WGSL = /* wgsl */ `/// Share of the sunlight that the frame bodies' rings pass to a camera-relative point (1 = none in
/// the way): the sun ray from the point crosses each ring plane once at most; there the normal optical depth tau(r)
/// is read over the width the solar disc covers on the plane (the penumbra: its mip, and the share of that width
/// inside the annulus), and the slant transmittance exp(-tau x scale / |dot(sunDir, normal)|) multiplies. A frame
/// without a ringed body (BodyUniform.rings.w = 0 for all) returns 1 at once.
fn ringSunTransmittance(posRelCam: vec3f, sunDir: vec3f) -> f32 {
  var t = 1.0;
  for (var i = 0u; i < frame.counts.x; i++) {
    let rg = frame.bodies[i].rings;
    if (rg.w <= 0.0) { continue; }
    let nrm = frame.bodies[i].fixedZ.xyz;
    let s = dot(sunDir, nrm);
    if (abs(s) < 1e-4) { continue; }
    let toPlane = dot(frame.bodies[i].center.xyz - posRelCam, nrm) / s;
    if (toPlane <= 0.0) { continue; }
    let q = posRelCam + sunDir * toPlane - frame.bodies[i].center.xyz;
    let span = rg.y - rg.x;
    let x = (length(q) - rg.x) / span;
    // Half the width of the solar disc's footprint on the plane, in units of the annulus' span.
    let h = toPlane * frame.sunDir.w / (abs(s) * span);
    let inside = clamp((min(x + h, 1.0) - max(x - h, 0.0)) / max(2.0 * h, 1e-7), 0.0, 1.0);
    if (inside <= 0.0) { continue; }
    let lod = clamp(log2(max(2.0 * h * ${RING_DEPTH_WIDTH}.0, 1.0)), 0.0, ${RING_DEPTH_LEVELS - 1}.0);
    let tau = textureSampleLevel(ringDepthTex, linearClamp, vec2f(clamp(x, 0.0, 1.0), 0.5), i, lod).r;
    t *= mix(1.0, exp(-tau * rg.z / abs(s)), inside);
  }
  return t;
}
`;

/**
 * A ring's normal optical depth by radius as the lighting's table holds it (`RingRenderDef.opticalDepth`, any power
 * of two long, resampled to RING_DEPTH_WIDTH: groups averaged in transmittance, or entries repeated) and its mip chain:
 * level k averages pairs of level k - 1 IN TRANSMITTANCE (a wide footprint over a gappy ring passes the light its gaps
 * pass), stored back as optical depth.
 */
export function ringDepthLevels(opticalDepth: readonly number[]): Float32Array[] {
  const n = opticalDepth.length;
  const first = new Float32Array(RING_DEPTH_WIDTH);
  for (let i = 0; i < RING_DEPTH_WIDTH; i++) {
    if (n >= RING_DEPTH_WIDTH) {
      const k = n / RING_DEPTH_WIDTH;
      let tr = 0;
      for (let j = 0; j < k; j++) tr += Math.exp(-opticalDepth[i * k + j]!);
      first[i] = -Math.log(Math.max(tr / k, 1e-6));
    } else {
      first[i] = opticalDepth[Math.floor((i * n) / RING_DEPTH_WIDTH)]!;
    }
  }
  const levels = [first];
  for (let l = 1; l < RING_DEPTH_LEVELS; l++) {
    const up = levels[l - 1]!;
    const level = new Float32Array(up.length / 2);
    for (let i = 0; i < level.length; i++) level[i] = -Math.log(Math.max(0.5 * (Math.exp(-up[2 * i]!) + Math.exp(-up[2 * i + 1]!)), 1e-6));
    levels.push(level);
  }
  return levels;
}

/**
 * The rings' light on their own body's deck (`ringshineLight`): only for a pixel of a ringed frame body's
 * deck (BodyUniform.rings.w > 0, within 2 % of its radius of its sphere), where the sun is under the horizon. Every other
 * pixel - every view without a ringed body - runs none of it.
 */
const RINGSHINE_BLOCK = /* wgsl */ `
  // ---- ringshine: the rings' light on their own body's deck, where the sun is under the horizon
  if (bi >= 0 && frame.bodies[bi].rings.w > 0.0 && s.altitude < 0.02 * bodyRadius) {
    let rs = ringshineLight(u32(bi), pos, muS);
    if (rs.e.r + rs.e.g + rs.e.b > 0.0) { lit += brdfDirect(s, rs.dir) * rs.e * g.ao; }
  }
`;

/** The sun, the ambient term, the planetshine and the local lights with the direct BRDF called at each of them. */
const lightsAtSites = (): string => /* wgsl */ `
  // ---- sun
  var lit = vec3f(0.0);
  let muS = dot(upA, sunA);
  var vis = sunVisibility(pos, sunDir) * ringSunTransmittance(pos, sunDir);
  // Clouds: x = share of the sun's illuminance in the direct beam, y = share
  // that arrives at all. The beam is the sun term; y - x comes from the cloud base and is ambient light.
  // (Looked up at night as well: the share of the sky that is seen under cloud must not jump at sunset.)
  var cl = vec2f(1.0);
  if (bi >= 0) { cl = cloudLight(pos, bi, s.up, r, sunDir); }
  var cloudBase = vec3f(0.0);
  if (vis > 0.0) {
    var sunE = frame.sunIlluminance.rgb * vis;
    if (bi >= 0) {
      sunE *= atmosphereSunTransmittance(transmittanceLut, u32(bi), r, muS);
      // Illuminance of a horizontal surface by the cloud base: what the cloud passes on diffusely.
      cloudBase = sunE * (max(muS, 0.0) * (cl.y - cl.x));
      sunE *= cl.x;
    }
    // Cloth is lit on both sides (wrapped diffuse, light shining through), so its cascade lookup uses the
    // normal turned towards the sun: whatever stands between the fabric and the sun shadows it whichever way
    // it faces. Every other material is dark through its BRDF on faces turned away (the lookup returns 1).
    var nShadow = s.n;
    if (s.materialId == MATERIAL_CLOTH && dot(s.n, sunDir) < 0.0) { nShadow = -s.n; }
    // Terrain and regolith may ask for a wider filter in RT4.a: the shadow of a
    // coarse terrain mesh on itself is softened to the size of its caster quads.
    var soft = 0.0;
    if (s.materialId == MATERIAL_TERRAIN || s.materialId == MATERIAL_REGOLITH) { soft = decodeShadowSoftness(g.clearcoatRoughness); }
    let shadow = sampleSunShadowSoft(pos, nShadow, pix, soft) * aoc.y;
    if (shadow > 0.0) {
      s.lightAlpha = 0.6 * frame.sunDir.w;
      lit += brdfDirect(s, sunDir) * sunE * shadow;
    }
  }
  // (What the sun's beam alone gives the pixel: the meter's share of sunlit geometry, SUN_LIT_TARGET.)
  let sunLight = lit;
  s.lightAlpha = 0.0;

${AMBIENT_INPUT}
  lit += brdfAmbient(s, amb);
${RINGSHINE_BLOCK}
  // ---- planetshine (directional fills computed on the CPU from the snapshot)
  var receiver = MAX_BODIES;
  if (bi >= 0 && s.altitude < 0.5 * bodyRadius) { receiver = u32(bi); }
  for (var k = 0u; k < 2u; k++) {
    let sh = frame.shine[receiver * 2u + k];
    if (sh.illuminance.r + sh.illuminance.g + sh.illuminance.b > 0.0) {
      // The other bodies hide the shining one by the overlap of their discs (the Moon
      // under a low orbit's horizon lights nothing). A planet's disc is an extended source without a shadow
      // map: the baked occlusion (RT0.a) stands in for the vessel's own parts, as it does for the probe. A
      // closed cabin writes 0 and receives none of it.
      let shVis = shineVisibility(pos, sh);
      if (shVis > 0.0) { lit += brdfDirect(s, sh.dir.xyz) * sh.illuminance.rgb * (g.ao * shVis); }
    }
  }

  // ---- local lights (point, capsule and spot; source radius; chunk local_lights)
  var near = lightsNear(pos);
  for (var i = nextLight(&near); i != NO_LIGHT; i = nextLight(&near)) {
    let ll = localLightSample(i, pos, s.n);
    if (ll.w > 0.0) {
      var vis = 1.0;
      let kind = lightGrid.lights[i].endKind.w;
      if (kind > 2.5) { vis = spotShadow(u32(round(kind - 3.0)), pos, s.n, distance(lightGrid.lights[i].posRange.xyz, pos)); }
      lit += brdfDirect(s, ll.xyz) * lightGrid.lights[i].intensity.rgb * (ll.w * vis);
    }
  }
`;

/**
 * The same sum with the direct BRDF called once: slot 0 is the sun (the ambient term is added behind it), slots
 * 1 and 2 the planetshine, the rest the local lights. Each slot states its light as a direction, an
 * illuminance and a factor, and the body adds brdfDirect(s, l) * e * k - the product each site formed.
 */
const lightsInOneLoop = (): string => /* wgsl */ `
  // ---- sun
  var lit = vec3f(0.0);
  let muS = dot(upA, sunA);
  var vis = sunVisibility(pos, sunDir) * ringSunTransmittance(pos, sunDir);
  // Clouds: x = share of the sun's illuminance in the direct beam, y = share
  // that arrives at all. The beam is the sun term; y - x comes from the cloud base and is ambient light.
  // (Looked up at night as well: the share of the sky that is seen under cloud must not jump at sunset.)
  var cl = vec2f(1.0);
  if (bi >= 0) { cl = cloudLight(pos, bi, s.up, r, sunDir); }
  var cloudBase = vec3f(0.0);
  var sunE = vec3f(0.0);
  var sunShadow = 0.0;
  if (vis > 0.0) {
    sunE = frame.sunIlluminance.rgb * vis;
    if (bi >= 0) {
      sunE *= atmosphereSunTransmittance(transmittanceLut, u32(bi), r, muS);
      // Illuminance of a horizontal surface by the cloud base: what the cloud passes on diffusely.
      cloudBase = sunE * (max(muS, 0.0) * (cl.y - cl.x));
      sunE *= cl.x;
    }
    // Cloth is lit on both sides (wrapped diffuse, light shining through), so its cascade lookup uses the
    // normal turned towards the sun: whatever stands between the fabric and the sun shadows it whichever way
    // it faces. Every other material is dark through its BRDF on faces turned away (the lookup returns 1).
    var nShadow = s.n;
    if (s.materialId == MATERIAL_CLOTH && dot(s.n, sunDir) < 0.0) { nShadow = -s.n; }
    // Terrain and regolith may ask for a wider filter in RT4.a: the shadow of a
    // coarse terrain mesh on itself is softened to the size of its caster quads.
    var soft = 0.0;
    if (s.materialId == MATERIAL_TERRAIN || s.materialId == MATERIAL_REGOLITH) { soft = decodeShadowSoftness(g.clearcoatRoughness); }
    sunShadow = sampleSunShadowSoft(pos, nShadow, pix, soft) * aoc.y;
  }

${AMBIENT_INPUT}

  // ---- planetshine (directional fills computed on the CPU from the snapshot): slots 1 and 2
  var receiver = MAX_BODIES;
  if (bi >= 0 && s.altitude < 0.5 * bodyRadius) { receiver = u32(bi); }

  var near = lightsNear(pos);
  // (What the sun's beam alone gives the pixel, slot 0's product: the meter's share of sunlit geometry, SUN_LIT_TARGET.)
  var sunLight = vec3f(0.0);
  for (var slot = 0u; ; slot++) {
    var lightOn = false;
    var lightDir = vec3f(0.0);
    var lightE = vec3f(0.0);
    var lightK = 0.0;
    if (slot == 0u) {
      if (sunShadow > 0.0) {
        lightOn = true;
        lightDir = sunDir;
        lightE = sunE;
        lightK = sunShadow;
        s.lightAlpha = 0.6 * frame.sunDir.w;
      }
    } else if (slot < 3u) {
      let sh = frame.shine[receiver * 2u + (slot - 1u)];
      if (sh.illuminance.r + sh.illuminance.g + sh.illuminance.b > 0.0) {
        // The other bodies hide the shining one by the overlap of their discs (the Moon
        // under a low orbit's horizon lights nothing). A planet's disc is an extended source without a shadow
        // map: the baked occlusion (RT0.a) stands in for the vessel's own parts, as it does for the probe. A
        // closed cabin writes 0 and receives none of it.
        let shVis = shineVisibility(pos, sh);
        if (shVis > 0.0) {
          lightOn = true;
          lightDir = sh.dir.xyz;
          lightE = sh.illuminance.rgb;
          lightK = g.ao * shVis;
        }
      }
    } else {
      // ---- local lights (point, capsule and spot; source radius; chunk local_lights)
      let i = nextLight(&near);
      if (i == NO_LIGHT) { break; }
      let ll = localLightSample(i, pos, s.n);
      if (ll.w > 0.0) {
        var spotVis = 1.0;
        let kind = lightGrid.lights[i].endKind.w;
        if (kind > 2.5) { spotVis = spotShadow(u32(round(kind - 3.0)), pos, s.n, distance(lightGrid.lights[i].posRange.xyz, pos)); }
        lightOn = true;
        lightDir = ll.xyz;
        lightE = lightGrid.lights[i].intensity.rgb;
        lightK = ll.w * spotVis;
      }
    }
    if (lightOn) { lit += brdfDirect(s, lightDir) * lightE * lightK; }
    if (slot == 0u) {
      sunLight = lit;
      s.lightAlpha = 0.0;
      lit += brdfAmbient(s, amb);
    }
  }
${RINGSHINE_BLOCK}`;

/**
 * TWO SITES of the direct BRDF (first-frame round, the lead's follow-up): the sun and the ambient term exactly as at
 * the sites (`lightsAtSites`, token for token), then the planetshine and the local lights in one loop with one call -
 * the same products added in the same order: slots 0 and 1 the planetshine, the rest the local lights.
 */
const lightsSunThenLoop = (): string => {
  const sites = lightsAtSites();
  const cut = sites.indexOf('  // ---- planetshine');
  if (cut < 0) throw new Error('deferred lighting: the sites form has no planetshine section');
  return `${sites.slice(0, cut)}  // ---- planetshine (slots 0 and 1) and local lights (the rest): one site of the direct BRDF
  var receiver = MAX_BODIES;
  if (bi >= 0 && s.altitude < 0.5 * bodyRadius) { receiver = u32(bi); }
  var near = lightsNear(pos);
  for (var slot = 0u; ; slot++) {
    var lightOn = false;
    var lightDir = vec3f(0.0);
    var lightE = vec3f(0.0);
    var lightK = 0.0;
    if (slot < 2u) {
      let sh = frame.shine[receiver * 2u + slot];
      if (sh.illuminance.r + sh.illuminance.g + sh.illuminance.b > 0.0) {
        let shVis = shineVisibility(pos, sh);
        if (shVis > 0.0) {
          lightOn = true;
          lightDir = sh.dir.xyz;
          lightE = sh.illuminance.rgb;
          lightK = g.ao * shVis;
        }
      }
    } else {
      let i = nextLight(&near);
      if (i == NO_LIGHT) { break; }
      let ll = localLightSample(i, pos, s.n);
      if (ll.w > 0.0) {
        var spotVis = 1.0;
        let kind = lightGrid.lights[i].endKind.w;
        if (kind > 2.5) { spotVis = spotShadow(u32(round(kind - 3.0)), pos, s.n, distance(lightGrid.lights[i].posRange.xyz, pos)); }
        lightOn = true;
        lightDir = ll.xyz;
        lightE = lightGrid.lights[i].intensity.rgb;
        lightK = ll.w * spotVis;
      }
    }
    if (lightOn) { lit += brdfDirect(s, lightDir) * lightE * lightK; }
  }
`;
};

/** What the ambient BRDF is handed: the sky table or the probe, under cloud (reads s, cl, cloudBase, muS; declares amb). */
const AMBIENT_INPUT = /* wgsl */ `
  // ---- ambient
  // The sky table and the probe are alternatives, never summed (the probe already contains the sky):
  // terrain and water take the table, standard and cloth the probe, regolith the table on a body that
  // has one and the probe on an airless body.
  var amb: AmbientInput;
  let skyShare = mix(0.35, 1.0, cl.x);
  amb.skyIrradiance = vec3f(0.0);
  var skyHorizontal = vec3f(0.0);
  var hasSkyTable = false;
  if (bi >= 0) {
    let b = frame.bodies[bi];
    let layer = i32(b.fixedX.w);
    hasSkyTable = layer >= 0;
    if (layer >= 0 && r < b.prevCenter.w) {
      let uv = skyIrradianceUvFromRMuS(max(r, bodyRadius), muS, bodyRadius, b.prevCenter.w);
      skyHorizontal = textureSampleLevel(skyIrradianceLut, linearClamp, uv, layer, 0.0).rgb;
    }
    // Under cloud about a third of the blue sky is still seen (between and beside the clouds), and the
    // cloud base adds its white light. Both are diffuse: no cast shadows, ambient occlusion applies.
    skyHorizontal = skyHorizontal * skyShare + cloudBase;
    amb.skyIrradiance = skyHorizontal * (0.5 + 0.5 * dot(s.n, s.up));
  }
  let refl = reflect(-s.v, s.n);
  let NoV = max(dot(s.n, s.v), 1e-4);
  amb.specularOcclusion = saturate(pow(NoV + s.ao, exp2(-16.0 * s.roughness - 1.0)) - 1.0 + s.ao);
  amb.envIrradiance = vec3f(0.0);
  amb.envSpecular = vec3f(0.0);
  amb.envSpecularCoat = vec3f(0.0);
  amb.skyReflection = vec3f(0.0);
  if (s.materialId == MATERIAL_STANDARD || s.materialId == MATERIAL_CLOTH || (s.materialId == MATERIAL_REGOLITH && !hasSkyTable)) {
    // The probe is captured at the vessel: it does not hold the cloud base over THIS surface. Under cloud
    // the surface sees a third of what the probe shows, and the cloud base as a uniform white sky over it
    // (irradiance cloudBase on a horizontal face, luminance cloudBase / pi in a mirror that looks up).
    // On the ground of an airless body the probe (captured at the active vessel, and held while the camera
    // is far from it) stands for the light of the lit ground around a surface, and that ground is lit only
    // where the sun is over the LOCAL horizon. Without this the whole night side of the Moon took the fill
    // of the ground under a vessel over the day side (from 20,000 km at a fixed exposure the night side
    // stood at display level 37 beside the day side's 144).
    var envShare = skyShare;
    if (s.materialId == MATERIAL_REGOLITH) { envShare *= smoothstep(-0.02, 0.08, muS); }
    amb.envIrradiance = envIrradiance(s.n) * envShare + cloudBase * (0.5 + 0.5 * dot(s.n, s.up));
    if (s.materialId == MATERIAL_STANDARD) {
      let mips = f32(textureNumLevels(envProbeCube)) - 1.0;
      let base = cloudBase * ((0.5 + 0.5 * dot(refl, s.up)) / PI);
      amb.envSpecular = textureSampleLevel(envProbeCube, linearClamp, refl, s.roughness * mips).rgb * skyShare + base;
      if (s.clearcoat > 0.0) { amb.envSpecularCoat = textureSampleLevel(envProbeCube, linearClamp, refl, s.clearcoatRoughness * mips).rgb * skyShare + base; }
    }
  } else if (bi >= 0) {
    // Water and terrain reflect the sky: the camera's sky-view table nearby, the local sky irradiance far away.
    let near = saturate(1.0 - dist / 50000.0);
    let camUp = frame.bodies[bi].cameraUp.xyz;
    let sv = textureSampleLevel(skyViewLut, linearClamp, skyViewUv(refl, camUp, sunDir), 0.0).rgb;
    amb.skyReflection = mix(skyHorizontal / PI, sv, near);
  }
`;

/** The stage's module in a form, before the library expands its `#include`s (`bindings`: the scene bindings' declarations). */
export const lightingSource = (bindings: string, form: LightingForm): string => /* wgsl */ `
#include "frame"
#include "fullscreen"
#include "gbuffer"
#include "brdf"
#include "eclipse"
#include "local_lights"
#include "atmosphere_common"
#include "shadows"
${bindings}
@group(2) @binding(0) var gAlbedo: texture_2d<f32>;
@group(2) @binding(1) var gNormal: texture_2d<f32>;
@group(2) @binding(2) var gMaterial: texture_2d<f32>;
@group(2) @binding(3) var gExtra: texture_2d<f32>;
@group(2) @binding(4) var gEmissive: texture_2d<f32>;
@group(2) @binding(5) var aoTex: texture_2d<f32>;        // half resolution: r = ambient occlusion, g = contact shadow
@group(2) @binding(6) var aoDepthTex: texture_2d<f32>;   // half resolution: the reversed-Z depth the AO was computed at
@group(2) @binding(7) var hapkeLut: texture_2d<f32>;
@group(2) @binding(8) var ringDepthTex: texture_2d_array<f32>;   // r = the normal optical depth of frame body i's rings by radius (layer i; mips)
@group(2) @binding(9) var ringshineTex: texture_2d_array<f32>;   // frame body i's ringshine: layer 2i the irradiance on a face up over the sun's, 2i + 1 its direction (east, north, up)
#include "rings"
/// The rings' light on frame body i's deck (lighting/ringshine.ts): from the body's table over the latitude
/// and the longitude from the sun's meridian (its sphere space; the table holds 0 to 180 degrees, the other half its
/// mirror), as a direction and an illuminance on a face toward it; where the sun stands ${RINGSHINE_DAY_SIN} (its sine) over
/// the point's horizon none, a smoothstep down to ${RINGSHINE_NIGHT_SIN} (muS: the sun's sine there, sphere space).
struct RingshineLight { dir: vec3f, e: vec3f }
fn ringshineLight(i: u32, pos: vec3f, muS: f32) -> RingshineLight {
  var out: RingshineLight;
  out.dir = vec3f(0.0, 0.0, 1.0);
  out.e = vec3f(0.0);
  let night = 1.0 - smoothstep(${RINGSHINE_NIGHT_SIN.toFixed(4)}, ${RINGSHINE_DAY_SIN.toFixed(4)}, muS);
  if (night <= 0.0) { return out; }
  let b = frame.bodies[i];
  let axis = b.fixedZ.xyz;
  let up = normalize(bodyToSphere(i, pos - b.center.xyz));
  let sunS = normalize(bodyToSphere(i, b.sunDir.xyz));
  let meridian = sunS - axis * dot(sunS, axis);
  if (dot(meridian, meridian) < 1e-12) { return out; }
  let sx = normalize(meridian);
  let sy = cross(axis, sx);
  let lat = asin(clamp(dot(up, axis), -1.0, 1.0));
  let lon = atan2(dot(up, sy), dot(up, sx));
  let uv = vec2f(abs(lon) / PI, (lat + 0.5 * PI) / PI);
  let e = textureSampleLevel(ringshineTex, linearClamp, uv, 2u * i, 0.0).rgb;
  if (e.r + e.g + e.b <= 0.0) { return out; }
  var d = textureSampleLevel(ringshineTex, linearClamp, uv, 2u * i + 1u, 0.0).xyz;
  if (lon < 0.0) { d.x = -d.x; }
  let eastRaw = cross(axis, up);
  if (dot(eastRaw, eastRaw) < 1e-12) { return out; }
  let east = normalize(eastRaw);
  let north = cross(up, east);
  let dir = normalize(east * d.x + north * d.y + up * max(d.z, 1e-3));
  out.dir = dir;
  // The table's irradiance is on a face up: on a face toward the light it is that over the cosine.
  out.e = frame.sunIlluminance.rgb * e * (night / max(dot(dir, up), 0.05));
  return out;
}
// Shadow maps of spot lights: a light whose endKind.w is 3 + k has map k.
struct SpotShadowU { viewProj: array<mat4x4f, ${SPOT_SHADOW_MAX}>, params: array<vec4f, ${SPOT_SHADOW_MAX}> }   // params: tan(half fov), near, far
@group(3) @binding(0) var spotShadowTex: texture_depth_2d_array;
@group(3) @binding(1) var<uniform> spotShadowU: SpotShadowU;
/// Visibility (0..1) of spot light map k at a camera-relative point with unit normal n, distance d from the light:
/// normal offset of 1.5 texels at that distance, 3 x 3 bilinear PCF. Outside the map: 1.
fn spotShadow(k: u32, pos: vec3f, n: vec3f, d: f32) -> f32 {
  let texel = 2.0 * d * spotShadowU.params[k].x / ${SPOT_SHADOW_SIZE}.0;
  let c = spotShadowU.viewProj[k] * vec4f(pos + n * (1.5 * texel), 1.0);
  if (c.w <= 0.0) { return 1.0; }
  let ndc = c.xyz / c.w;
  if (abs(ndc.x) >= 1.0 || abs(ndc.y) >= 1.0 || ndc.z >= 1.0) { return 1.0; }
  let uv = vec2f(ndc.x * 0.5 + 0.5, 0.5 - ndc.y * 0.5);
  var s = 0.0;
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      s += textureSampleCompareLevel(spotShadowTex, shadowCompare, uv + vec2f(f32(x), f32(y)) / ${SPOT_SHADOW_SIZE}.0, i32(k), ndc.z);
    }
  }
  return s / 9.0;
}
#include "brdf_terrain"
#include "brdf_regolith"
#include "brdf_water"

fn brdfDirect(s: Surface, l: vec3f) -> vec3f {
  switch (s.materialId) {
    case MATERIAL_TERRAIN: { return brdfTerrainDirect(s, l); }
    case MATERIAL_REGOLITH: { return brdfRegolithDirect(s, l); }
    case MATERIAL_WATER: { return brdfWaterDirect(s, l); }
    case MATERIAL_CLOTH: { return brdfClothDirect(s, l); }
    default: { return brdfStandardDirect(s, l); }
  }
}
fn brdfAmbient(s: Surface, a: AmbientInput) -> vec3f {
  switch (s.materialId) {
    case MATERIAL_TERRAIN: { return brdfTerrainAmbient(s, a); }
    case MATERIAL_REGOLITH: { return brdfRegolithAmbient(s, a); }
    case MATERIAL_WATER: { return brdfWaterAmbient(s, a); }
    case MATERIAL_CLOTH: { return brdfClothAmbient(s, a); }
    default: { return brdfStandardAmbient(s, a); }
  }
}

/// Depth-aware 4-tap upsample of the half-resolution AO / contact-shadow target.
fn sampleAo(uv: vec2f, depth: f32) -> vec2f {
  let size = vec2i(textureDimensions(aoTex));
  let st = uv * vec2f(size) - 0.5;
  let base = floor(st);
  let f = st - base;
  let zFull = viewZFromDepth(depth);
  var sum = vec2f(0.0);
  var wsum = 0.0;
  for (var k = 0; k < 4; k++) {
    let o = vec2i(k & 1, k >> 1);
    let ip = clamp(vec2i(base) + o, vec2i(0), size - 1);
    let z = viewZFromDepth(textureLoad(aoDepthTex, ip, 0).r);
    let diff = min(abs(z - zFull) / max(min(z, zFull), 1e-3), 1000.0);
    let w = (select(1.0 - f.x, f.x, o.x == 1) * select(1.0 - f.y, f.y, o.y == 1) + 0.02) / (1.0 + diff * 300.0);
    sum += textureLoad(aoTex, ip, 0).rg * w;
    wsum += w;
  }
  return sum / wsum;
}

#include "cloud_shadow"

fn envIrradiance(n: vec3f) -> vec3f {
  let c = envSh9.c;
  let e = c[0].rgb * 0.282095
    + c[1].rgb * (0.488603 * n.y) + c[2].rgb * (0.488603 * n.z) + c[3].rgb * (0.488603 * n.x)
    + c[4].rgb * (1.092548 * n.x * n.y) + c[5].rgb * (1.092548 * n.y * n.z)
    + c[6].rgb * (0.315392 * (3.0 * n.z * n.z - 1.0)) + c[7].rgb * (1.092548 * n.x * n.z)
    + c[8].rgb * (0.546274 * (n.x * n.x - n.y * n.y));
  return max(e, vec3f(0.0));
}

/// The lit HDR colour, and the share of it the sun's beam gives (SUN_LIT_TARGET: what the exposure meter counts as sunlit).
struct LightingOut {
  @location(0) color: vec4f,
  @location(1) sunShare: vec4f,
}

@fragment fn fs(in: FullscreenOut) -> LightingOut {
  let pix = vec2u(in.position.xy);
  let depth = textureLoad(sceneDepthOpaqueTex, pix, 0);
  let emissive = textureLoad(gEmissive, pix, 0).rgb;
  let g = gbufferUnpack(textureLoad(gAlbedo, pix, 0), textureLoad(gNormal, pix, 0), textureLoad(gMaterial, pix, 0), textureLoad(gExtra, pix, 0));
  // A closed interior lit by its own feature: its light is complete in RT5, at the cabin's exposure.
  if (g.materialId == MATERIAL_INTERIOR) { return LightingOut(vec4f(writeHdr(emissive), 1.0), vec4f(0.0)); }
  let pos = positionFromDepth(in.uv, depth);
  let dist = length(pos);
  let aoc = sampleAo(in.uv, depth);

  var s: Surface;
  s.pos = pos;
  s.viewDist = dist;
  s.n = g.normal;
  s.ao = g.ao * aoc.x;
  s.v = -pos / max(dist, 1e-6);
  s.roughness = g.roughness;
  s.albedo = g.albedo;
  s.metallic = g.metallic;
  s.t = g.tangent;
  s.anisotropy = g.anisotropy;
  s.clearcoat = g.clearcoat;
  s.clearcoatRoughness = g.clearcoatRoughness;
  s.param = g.param;
  s.materialId = g.materialId;
  s.lightAlpha = 0.0;
  let bi = nearestBody(pos);
  s.bodyIndex = bi;
  s.up = s.n;
  s.altitude = 0.0;
  var sunDir = frame.sunDir.xyz;
  var r = 0.0;
  var bodyRadius = 0.0;
  if (bi >= 0) {
    let b = frame.bodies[bi];
    let rel = pos - b.center.xyz;
    r = length(rel);
    s.up = rel / max(r, 1.0);
    bodyRadius = b.center.w;
    s.altitude = r - bodyRadius;
    sunDir = b.sunDir.xyz;
  }
  // The pixel as the atmosphere's tables see it: a body with a shape is taken in its sphere space,
  // as the atmosphere feature marches its shell (the deck's ellipsoid is the tables' ground there): r, the up and
  // the sun's direction for the transmittance and the sky light; the ambient's tilt takes the ellipsoid's normal.
  // The BRDF keeps the real normal and the real sun direction. A body without a shape takes s.up and sunDir.
  var upA = s.up;
  var sunA = sunDir;
  if (bi >= 0 && bodyShaped(u32(bi))) {
    let relS = bodyToSphere(u32(bi), pos - frame.bodies[bi].center.xyz);
    r = length(relS);
    upA = relS / max(r, 1.0);
    sunA = normalize(bodyToSphere(u32(bi), sunDir));
    s.up = normalize(bodyToSphere(u32(bi), upA));
    s.altitude = r - bodyRadius;
  }
  var emissiveScale = 1.0;
  if (s.materialId == MATERIAL_DISPLAY) {
    // A display is an emitter behind a glass front: a dielectric (F0 0.04) at the G-buffer roughness, never
    // metallic, never wet, RT4 unused. RT5 holds its image at full brightness; RT2.a (brightness 0..1)
    // scales it here, together with the transmission of the glass towards the eye relative to normal
    // incidence, (1 - F(NoV)) / (1 - F0): a display states its luminance as seen head-on and fades into
    // the reflection at grazing angles.
    emissiveScale = s.param * (1.0 - pow5(1.0 - saturate(dot(s.n, s.v))));
    s.metallic = 0.0;
    s.anisotropy = 0.0;
    s.clearcoat = 0.0;
    s.param = 0.0;
    s.materialId = MATERIAL_STANDARD;
  } else if (s.materialId == MATERIAL_STANDARD) {
    // Wetness darkens dielectrics and smooths the surface.
    s.albedo *= mix(1.0, 0.6, s.param * (1.0 - s.metallic));
    s.roughness = mix(s.roughness, min(s.roughness, 0.2), s.param);
  }
${form === 'loop' ? lightsInOneLoop() : form === 'sun-loop' ? lightsSunThenLoop() : lightsAtSites()}

  // ---- map-view fill light (declared ambient, unshadowed)
  lit += s.albedo * frame.sunIlluminance.rgb * (frame.misc.x / PI);

  let preExposed = lit * frame.exposure.x + emissive * emissiveScale;
  // The share of what the pixel shows that the sun's beam lights (after the air, the eclipse, the cloud, the cascades
  // and the contact shadow): emitters and what the local lights, the planetshine and the sky light count nothing.
  let shown = luminance(preExposed);
  let sunShare = select(0.0, saturate(luminance(sunLight) * frame.exposure.x / shown), shown > 0.0);
  return LightingOut(vec4f(writeHdr(preExposed), 1.0), vec4f(sunShare, 0.0, 0.0, 0.0));
}
`;

export interface LightingInputs {
  albedo: GPUTextureView;
  normal: GPUTextureView;
  material: GPUTextureView;
  extra: GPUTextureView;
  emissive: GPUTextureView;
  ao: GPUTextureView;
  aoDepth: GPUTextureView;
}

export class DeferredLighting {
  private readonly bindings: SceneBindings;
  private readonly sceneLayout: GPUBindGroupLayout;
  private readonly gbufferLayout: GPUBindGroupLayout;
  private readonly pipeline: Tracked<GPURenderPipeline>;
  private readonly hapkeLut: GPUTexture;
  private readonly hapkeView: GPUTextureView;
  private readonly ringDepth: GPUTexture;
  private readonly ringView: GPUTextureView;
  private readonly ringshine: GPUTexture;
  private readonly ringshineView: GPUTextureView;
  /** Per frame body index: the body and the sun's elevation over its ring plane its ringshine table was computed for. */
  private readonly ringshineOf: ({ id: string; sunSin: number } | null)[] = new Array(MAX_BODIES).fill(null);
  private readonly spotLayout: GPUBindGroupLayout;
  private spotGroup: GPUBindGroup | null = null;
  private sceneGroup: GPUBindGroup | null = null;
  private sceneVersion = -1;
  private gbufferGroup: GPUBindGroup | null = null;
  private inputs: LightingInputs | null = null;

  constructor(
    private readonly ctx: RenderContext,
    shaders: CoreShaderLibrary,
    readonly form: LightingForm = LIGHTING_FORM_DEFAULT,
  ) {
    const device = ctx.device;
    this.bindings = createSceneBindings(ctx, 1, 0, ['shadow', 'atmosphereLuts', 'env', 'cloudShadow', 'sceneDepthOpaque']);
    this.sceneLayout = device.createBindGroupLayout({ label: 'lighting.scene', entries: this.bindings.layoutEntries });
    this.gbufferLayout = device.createBindGroupLayout({
      label: 'lighting.gbuffer',
      entries: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9].map((binding) => ({
        binding,
        visibility: GPUShaderStage.FRAGMENT,
        texture: { sampleType: binding === 6 ? ('unfilterable-float' as const) : ('float' as const), viewDimension: binding >= 8 ? ('2d-array' as const) : ('2d' as const) },
      })),
    });
    // The rings' light on their body's deck (lighting/ringshine.ts): two layers per frame body - the
    // irradiance on a face up over the sun's (rgb), and the light's mean direction in (east, north, up) - zero for a body
    // without rings. Written by updateRingshine.
    this.ringshine = device.createTexture({ label: 'lighting.ringshine', format: 'rgba16float', size: [RINGSHINE_LON, RINGSHINE_LAT, 2 * MAX_BODIES], usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    this.ringshineView = this.ringshine.createView({ dimension: '2d-array' });
    // The rings' optical depth by radius, one layer per frame body: written by setBodies with the
    // Hapke rows; 0 (no ring) for a body without rings.
    this.ringDepth = device.createTexture({ label: 'lighting.ringDepth', format: 'r16float', size: [RING_DEPTH_WIDTH, 1, MAX_BODIES], mipLevelCount: RING_DEPTH_LEVELS, usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    this.ringView = this.ringDepth.createView({ dimension: '2d-array' });
    // The same table for every pass (request core-15's second half): the scene binding set 'rings' and the chunk 'rings'.
    ctx.resources.publish('rings.opticalDepth', this.ringView);

    // Albedo -> single-scattering albedo, one row per frame body: written by setBodies, when the first
    // snapshot says which bodies the frame holds and whenever they are others (frame/bodies.ts). (The stage
    // itself exists from the renderer's creation, so that its pipeline can be created ahead: CoreRenderer.warm.)
    this.hapkeLut = device.createTexture({ label: 'lighting.hapkeLut', format: 'r16float', size: [256, MAX_BODIES], usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
    this.hapkeView = this.hapkeLut.createView();

    this.spotLayout = device.createBindGroupLayout({
      label: 'lighting.spotShadows',
      entries: [
        { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'depth', viewDimension: '2d-array' } },
        { binding: 1, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      ],
    });
    this.pipeline = shaders.tracked(() => device.createRenderPipeline(this.descriptor(shaders.createModule('core.lighting', lightingSource(this.bindings.wgsl, this.form)))));
  }

  /** What the stage's pipeline is created with, from a module of its source. */
  private descriptor(module: GPUShaderModule): GPURenderPipelineDescriptor {
    return {
      label: 'core.lighting',
      layout: this.ctx.device.createPipelineLayout({ label: 'core.lighting', bindGroupLayouts: [this.ctx.frameBindGroupLayout, this.sceneLayout, this.gbufferLayout, this.spotLayout] }),
      vertex: { module, entryPoint: 'fullscreenVs' },
      fragment: { module, entryPoint: 'fs', targets: [{ format: RENDER_FORMATS.hdr }, { format: SUN_LIT_FORMAT }] },
      primitive: { topology: 'triangle-list' },
      // Fullscreen triangle at clip z = 0: with reversed-Z 'less' passes only where geometry was drawn.
      depthStencil: { format: RENDER_FORMATS.depth, depthWriteEnabled: false, depthCompare: 'less' },
    };
  }

  /**
   * For measurements of the stage's creation: its module's source in a form, before
   * the library expands its `#include`s, and the descriptor its pipeline is created with from a module.
   */
  probe(form: LightingForm = this.form): { label: string; wgsl: string; descriptor: (module: GPUShaderModule) => GPURenderPipelineDescriptor } {
    return { label: 'core.lighting', wgsl: lightingSource(this.bindings.wgsl, form), descriptor: (module) => this.descriptor(module) };
  }

  /** The spot-light shadow maps and their uniform (src/render/core/shadows/spotShadows.ts). */
  setSpotShadows(view: GPUTextureView, uniform: GPUBuffer): void {
    this.spotGroup = this.ctx.device.createBindGroup({ label: 'lighting.spotShadows', layout: this.spotLayout, entries: [{ binding: 0, resource: view }, { binding: 1, resource: { buffer: uniform } }] });
  }

  setInputs(inputs: LightingInputs): void {
    this.inputs = inputs;
    this.gbufferGroup = null;
  }

  /** The frame's bodies in frame order: their rows of the Hapke table (rows of non-Hapke bodies use the default parameters). */
  setBodies(defs: DefLibrary, bodyIds: readonly string[]): void {
    const lut = new Uint16Array(256 * MAX_BODIES);
    for (let b = 0; b < MAX_BODIES; b++) {
      const params = defs.bodies[bodyIds[b] ?? '']?.render.surface?.hapke ?? DEFAULT_HAPKE;
      const row = buildHapkeLut(params);
      for (let i = 0; i < 256; i++) lut[b * 256 + i] = f32ToF16(row[i]!);
    }
    this.ctx.device.queue.writeTexture({ texture: this.hapkeLut }, lut, { bytesPerRow: 512 }, [256, MAX_BODIES]);
    // The rings: each layer's mip chain from its body's RingRenderDef.opticalDepth, 0 without.
    for (let b = 0; b < MAX_BODIES; b++) {
      const def = defs.bodies[bodyIds[b] ?? ''];
      const table = def?.rings?.length ? def.render.rings?.opticalDepth : undefined;
      const levels = table ? ringDepthLevels(table) : null;
      for (let l = 0; l < RING_DEPTH_LEVELS; l++) {
        const width = RING_DEPTH_WIDTH >> l;
        const row = new Uint16Array(Math.max(width, 2));
        if (levels) for (let i = 0; i < width; i++) row[i] = f32ToF16(levels[l]![i]!);
        this.ctx.device.queue.writeTexture({ texture: this.ringDepth, mipLevel: l, origin: [0, 0, b] }, row, { bytesPerRow: Math.max(width * 2, 4) }, [width, 1, 1]);
      }
    }
  }

  /**
   * The rings' light on their body's deck (lighting/ringshine.ts): for each frame body with rings and their
   * tables, its table is computed (on the CPU: 6 to 31 ms for Saturn) and written when the body comes into the frame and
   * whenever the sun's elevation over its ring plane (in its sphere space) has moved by RINGSHINE_RECOMPUTE_SIN since; a
   * layer whose body has no rings is zero. A frame without a ringed body computes and writes nothing.
   */
  updateRingshine(defs: DefLibrary, bodyIds: readonly string[], snapshot: SimSnapshot, on = true): void {
    const star = snapshot.bodies.find((b) => b.id === snapshot.starId);
    for (let i = 0; i < MAX_BODIES; i++) {
      const id = bodyIds[i] ?? '';
      const def = defs.bodies[id];
      const body = snapshot.bodies.find((b) => b.id === id);
      let sunSin: number | null = null;
      // (`on` false: the measurement stage `ringshine` off - every table zero, computed again when it is on.)
      if (on && def?.rings?.length && def.render.rings?.litIF?.length && body && star) {
        const axis = quat.rotate(body.qFixedToRoot, { x: 0, y: 0, z: 1 });
        const toSun = bodyToSphere(def, body, v3.normalize(v3.sub(star.rRoot, body.rRoot)));
        sunSin = v3.dot(v3.normalize(toSun), axis);
      }
      const had = this.ringshineOf[i] ?? null;
      if (sunSin === null) {
        if (had !== null) this.writeRingshine(i, null);
        this.ringshineOf[i] = null;
        continue;
      }
      if (had && had.id === id && Math.abs(had.sunSin - sunSin) < RINGSHINE_RECOMPUTE_SIN) continue;
      const geometry = ringshineGeometryOf(def!, sunSin);
      this.writeRingshine(i, geometry ? ringshineTable(geometry) : null);
      this.ringshineOf[i] = { id, sunSin };
    }
  }

  private writeRingshine(i: number, table: RingshineTable | null): void {
    const texels = RINGSHINE_LON * RINGSHINE_LAT;
    for (let layer = 0; layer < 2; layer++) {
      const data = new Uint16Array(texels * 4);
      if (table) {
        const src = layer === 0 ? table.e : table.d;
        for (let t = 0; t < texels; t++) for (let c = 0; c < 3; c++) data[t * 4 + c] = f32ToF16(src[t * 3 + c]!);
      }
      this.ctx.device.queue.writeTexture({ texture: this.ringshine, origin: [0, 0, 2 * i + layer] }, data, { bytesPerRow: RINGSHINE_LON * 8 }, [RINGSHINE_LON, RINGSHINE_LAT, 1]);
    }
  }

  /**
   * The stage's tracked pipeline, for `shaders.warm`. It includes chunks that features replace in their
   * `init` (the water, terrain and regolith BRDFs), so it is final only when the last feature was added.
   */
  pipelines(): Tracked<unknown>[] {
    return [this.pipeline];
  }

  draw(pass: GPURenderPassEncoder): void {
    if (!this.inputs || !this.spotGroup) return;
    const device = this.ctx.device;
    const v = this.bindings.version();
    if (!this.sceneGroup || v !== this.sceneVersion) {
      this.sceneVersion = v;
      this.sceneGroup = device.createBindGroup({ label: 'lighting.scene', layout: this.sceneLayout, entries: this.bindings.entries() });
    }
    if (!this.gbufferGroup) {
      const i = this.inputs;
      this.gbufferGroup = device.createBindGroup({
        label: 'lighting.gbuffer',
        layout: this.gbufferLayout,
        entries: [i.albedo, i.normal, i.material, i.extra, i.emissive, i.ao, i.aoDepth, this.hapkeView, this.ringView, this.ringshineView].map((resource, binding) => ({ binding, resource })),
      });
    }
    pass.setPipeline(this.pipeline.get());
    pass.setBindGroup(1, this.sceneGroup);
    pass.setBindGroup(2, this.gbufferGroup);
    pass.setBindGroup(3, this.spotGroup);
    pass.draw(3);
  }
}

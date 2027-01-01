/**
 * Core WGSL chunks, part 2: BRDFs (incl. the three overridable chunks), eclipse, atmosphere helpers,
 * sun shadow sampling, transparency helper, depth-aware upsample. Signatures are documented in
 * docs/RENDER_API.md and are part of the public API.
 */
import { LIGHT_GRID, MAX_LIGHTS } from '../frame/limits';

export const SHADOW_MAX_CASCADES = 8;

export const BRDF_WGSL = /* wgsl */ `
#include "frame"
#include "gbuffer"

/// A shaded point. Filled by the deferred pass from the G-buffer; forward shaders fill it themselves.
struct Surface {
  pos: vec3f,              // camera-relative position (ROOT axes, m)
  viewDist: f32,           // distance from the eye (m)
  n: vec3f,                // unit shading normal (ROOT axes)
  ao: f32,                 // baked AO x screen-space AO, 0..1
  v: vec3f,                // unit vector towards the eye
  roughness: f32,          // perceptual roughness
  albedo: vec3f,           // linear base colour
  metallic: f32,
  t: vec3f,                // unit tangent (anisotropy direction)
  anisotropy: f32,         // -1..1
  up: vec3f,               // local vertical of the nearest body at the point (unit); n when there is no body
  altitude: f32,           // height above the nearest body's reference radius (m)
  clearcoat: f32,
  clearcoatRoughness: f32,
  param: f32,              // material parameter (MATERIAL_PARAM)
  lightAlpha: f32,         // extra GGX alpha of the light being evaluated (angular radius of the source); set per light by the caller
  materialId: u32,
  bodyIndex: i32,          // nearest frame body, -1 = none
}

/// Ambient light arriving at a surface, prepared by the caller. The two irradiance terms are ALTERNATIVES:
/// the probe already contains the sky (rendering-design 8.3), so no surface may add both. Terrain and water
/// take skyIrradiance (valid per pixel at any distance); standard and cloth take envIrradiance (the probe
/// at the active vessel) and ignore skyIrradiance; for regolith the caller sets envIrradiance only on a
/// body without an atmosphere table (where skyIrradiance is 0).
struct AmbientInput {
  skyIrradiance: vec3f,    // lux from the sky hemisphere ('atmosphere.skyIrradianceLut'), already tilted to the surface normal
  envIrradiance: vec3f,    // lux from the environment probe SH ('env.sh9') along the normal (0 for terrain and water)
  envSpecular: vec3f,      // cd/m^2, prefiltered 'env.probeCube' along the reflection vector at the surface roughness
  envSpecularCoat: vec3f,  // the same at the clearcoat roughness
  skyReflection: vec3f,    // cd/m^2, sky radiance along the reflection vector, valid at any distance (water)
  specularOcclusion: f32,
}

fn pow5(x: f32) -> f32 { let x2 = x * x; return x2 * x2 * x; }
fn D_GGX(NoH: f32, a: f32) -> f32 {
  let a2 = a * a;
  let d = (NoH * a2 - NoH) * NoH + 1.0;
  return a2 / (PI * d * d);
}
fn V_SmithGGXCorrelated(NoV: f32, NoL: f32, a: f32) -> f32 {
  let a2 = a * a;
  let gv = NoL * sqrt(NoV * NoV * (1.0 - a2) + a2);
  let gl = NoV * sqrt(NoL * NoL * (1.0 - a2) + a2);
  return 0.5 / max(gv + gl, 1e-6);
}
fn D_GGX_Anisotropic(NoH: f32, ToH: f32, BoH: f32, at: f32, ab: f32) -> f32 {
  let a2 = at * ab;
  let d = vec3f(ab * ToH, at * BoH, a2 * NoH);
  let w2 = a2 / max(dot(d, d), 1e-12);
  return a2 * w2 * w2 / PI;
}
fn V_SmithGGXCorrelated_Anisotropic(at: f32, ab: f32, ToV: f32, BoV: f32, ToL: f32, BoL: f32, NoV: f32, NoL: f32) -> f32 {
  let lv = NoL * length(vec3f(at * ToV, ab * BoV, NoV));
  let ll = NoV * length(vec3f(at * ToL, ab * BoL, NoL));
  return 0.5 / max(lv + ll, 1e-6);
}
fn F_Schlick(f0: vec3f, VoH: f32) -> vec3f { return f0 + (vec3f(1.0) - f0) * pow5(1.0 - VoH); }
fn Fd_Burley(NoV: f32, NoL: f32, LoH: f32, roughness: f32) -> f32 {
  let f90 = 0.5 + 2.0 * roughness * LoH * LoH;
  return (1.0 + (f90 - 1.0) * pow5(1.0 - NoL)) * (1.0 + (f90 - 1.0) * pow5(1.0 - NoV)) / PI;
}
/// Karis' analytic fit of the split-sum environment BRDF: specular = f0 * x + y.
fn envBrdfApprox(roughness: f32, NoV: f32) -> vec2f {
  let c0 = vec4f(-1.0, -0.0275, -0.572, 0.022);
  let c1 = vec4f(1.0, 0.0425, 1.04, -0.04);
  let r = roughness * c0 + c1;
  let a004 = min(r.x * r.x, exp2(-9.28 * NoV)) * r.x + r.y;
  return vec2f(-1.04, 1.04) * a004 + r.zw;
}
/// Multiple-scattering energy compensation factor for the specular lobe (Kulla-Conty via the split-sum albedo).
fn energyCompensation(f0: vec3f, roughness: f32, NoV: f32) -> vec3f {
  let dfg = envBrdfApprox(roughness, NoV);
  return vec3f(1.0) + f0 * (1.0 / max(dfg.x + dfg.y, 0.05) - 1.0);
}
fn ggxAlpha(roughness: f32, lightAlpha: f32) -> f32 {
  let a = max(roughness * roughness, 0.0015);
  return sqrt(a * a + lightAlpha * lightAlpha);
}

/// MATERIAL_STANDARD: BRDF x NoL for unit light direction l. Isotropic or anisotropic GGX (height-correlated
/// Smith) + Burley diffuse + multiscatter compensation, optional clearcoat.
fn brdfStandardDirect(s: Surface, l: vec3f) -> vec3f {
  let NoL = dot(s.n, l);
  if (NoL <= 0.0) { return vec3f(0.0); }
  let h = normalize(s.v + l);
  let NoV = max(dot(s.n, s.v), 1e-4);
  let NoH = saturate(dot(s.n, h));
  let LoH = saturate(dot(l, h));
  let f0 = mix(vec3f(0.04), s.albedo, s.metallic);
  let diffuseColor = s.albedo * (1.0 - s.metallic);
  let a = ggxAlpha(s.roughness, s.lightAlpha);
  var dv: f32;
  if (s.anisotropy != 0.0) {
    let at = max(a * (1.0 + s.anisotropy), 0.0015);
    let ab = max(a * (1.0 - s.anisotropy), 0.0015);
    let b = normalize(cross(s.n, s.t));
    dv = D_GGX_Anisotropic(NoH, dot(s.t, h), dot(b, h), at, ab)
       * V_SmithGGXCorrelated_Anisotropic(at, ab, dot(s.t, s.v), dot(b, s.v), dot(s.t, l), dot(b, l), NoV, NoL);
  } else {
    dv = D_GGX(NoH, a) * V_SmithGGXCorrelated(NoV, NoL, a);
  }
  let spec = dv * F_Schlick(f0, LoH) * energyCompensation(f0, s.roughness, NoV);
  var c = diffuseColor * Fd_Burley(NoV, NoL, LoH, s.roughness) + spec;
  if (s.clearcoat > 0.0) {
    let ac = ggxAlpha(max(s.clearcoatRoughness, 0.03), s.lightAlpha);
    let fc = (0.04 + 0.96 * pow5(1.0 - LoH)) * s.clearcoat;
    c = c * (1.0 - fc) + vec3f(D_GGX(NoH, ac) * (0.25 / max(LoH * LoH, 1e-4)) * fc);
  }
  return c * NoL;
}
fn brdfStandardAmbient(s: Surface, a: AmbientInput) -> vec3f {
  let NoV = max(dot(s.n, s.v), 1e-4);
  let f0 = mix(vec3f(0.04), s.albedo, s.metallic);
  let dfg = envBrdfApprox(s.roughness, NoV);
  // Diffuse ambient is the probe alone: 'env.sh9' already holds the sky, adding a.skyIrradiance would count it twice.
  let diffuse = s.albedo * (1.0 - s.metallic) * a.envIrradiance * (s.ao / PI);
  let spec = a.envSpecular * (f0 * dfg.x + vec3f(dfg.y)) * energyCompensation(f0, s.roughness, NoV) * a.specularOcclusion;
  var c = diffuse + spec;
  if (s.clearcoat > 0.0) {
    let fc = (0.04 + 0.96 * pow5(1.0 - NoV)) * s.clearcoat;
    c = c * (1.0 - fc) + a.envSpecularCoat * (fc * a.specularOcclusion);
  }
  return c;
}

/// MATERIAL_CLOTH: Charlie sheen + wrapped diffuse; s.param = thin-surface translucency (back-lighting).
fn brdfClothDirect(s: Surface, l: vec3f) -> vec3f {
  let NoLs = dot(s.n, l);
  let NoL = saturate(NoLs);
  let h = normalize(s.v + l);
  let NoV = max(dot(s.n, s.v), 1e-4);
  let NoH = saturate(dot(s.n, h));
  let a = max(s.roughness * s.roughness, 0.05);
  let sin2 = max(1.0 - NoH * NoH, 0.0078125);
  let dCharlie = (2.0 + 1.0 / a) * pow(sin2, 0.5 / a) / TWO_PI;
  let vNeubelt = 1.0 / (4.0 * (NoL + NoV - NoL * NoV) + 1e-4);
  let sheen = mix(vec3f(0.04), s.albedo, 0.35) * (dCharlie * vNeubelt);
  let wrap = saturate((NoLs + 0.3) / 1.69);
  let front = s.albedo * (wrap / PI) * (1.0 - 0.5 * s.param) + sheen * NoL;
  // Light arriving on the far side shines through the fabric: diffuse transmission with a forward lobe.
  let back = saturate(-NoLs);
  let forward = 0.6 + 0.4 * pow(saturate(dot(-s.v, l)), 4.0) * 4.0;
  let through = s.albedo * s.albedo * (s.param * back * forward / PI);
  return front + through;
}
fn brdfClothAmbient(s: Surface, a: AmbientInput) -> vec3f {
  return s.albedo * a.envIrradiance * (s.ao / PI);   // the probe alone, as for standard materials
}
`;

export const BRDF_TERRAIN_WGSL = /* wgsl */ `
// OVERRIDABLE chunk "brdf_terrain" (MATERIAL_TERRAIN). Fixed signatures:
//   fn brdfTerrainDirect(s: Surface, l: vec3f) -> vec3f      BRDF x NoL for unit light direction l
//   fn brdfTerrainAmbient(s: Surface, a: AmbientInput) -> vec3f   luminance from ambient light
// s.param = wetness 0..1 (the caller has NOT applied it). Default: Lambert + a low GGX lobe.
fn terrainWet(s: Surface) -> vec4f {
  let w = s.param;
  return vec4f(s.albedo * mix(1.0, 0.55, w), mix(s.roughness, min(s.roughness, 0.3), w));
}
fn brdfTerrainDirect(s: Surface, l: vec3f) -> vec3f {
  let NoL = dot(s.n, l);
  if (NoL <= 0.0) { return vec3f(0.0); }
  let m = terrainWet(s);
  let h = normalize(s.v + l);
  let NoV = max(dot(s.n, s.v), 1e-4);
  let a = ggxAlpha(max(m.w, 0.25), s.lightAlpha);
  let f0 = mix(0.02, 0.04, s.param);
  let spec = D_GGX(saturate(dot(s.n, h)), a) * V_SmithGGXCorrelated(NoV, NoL, a) * (f0 + (1.0 - f0) * pow5(1.0 - saturate(dot(l, h))));
  return (m.rgb / PI + vec3f(spec)) * NoL;
}
fn brdfTerrainAmbient(s: Surface, a: AmbientInput) -> vec3f {
  let m = terrainWet(s);
  let NoV = max(dot(s.n, s.v), 1e-4);
  let dfg = envBrdfApprox(max(m.w, 0.25), NoV);
  return (m.rgb * a.skyIrradiance / PI + a.skyReflection * (0.03 * dfg.x + dfg.y)) * s.ao;
}
`;

export const BRDF_REGOLITH_WGSL = /* wgsl */ `
// OVERRIDABLE chunk "brdf_regolith" (MATERIAL_REGOLITH). Fixed signatures:
//   fn brdfRegolithDirect(s: Surface, l: vec3f) -> vec3f
//   fn brdfRegolithAmbient(s: Surface, a: AmbientInput) -> vec3f
// Requires 'hapkeLut' (texture_2d<f32>, 256 x MAX_BODIES r16float: albedo -> single-scattering albedo w per
// body row), which the deferred lighting module binds. s.param = crater freshness 0..1.
// Default: the Hapke function of rendering-design 8.2 (shadow-hiding opposition surge, Lommel-Seeliger limb).

/// BRDF x mu0 of a Hapke surface. p = (b0, hS, bP, cP).
fn hapke(w: vec3f, mu0: f32, mu: f32, g: f32, p: vec4f) -> vec3f {
  let B = p.x / (1.0 + tan(g * 0.5) / p.y);
  let cg = cos(g);
  let P = 1.0 + p.z * cg + p.w * (1.5 * cg * cg - 0.5);
  let gam = sqrt(vec3f(1.0) - w);
  let H0 = (1.0 + 2.0 * mu0) / (vec3f(1.0) + 2.0 * mu0 * gam);
  let H = (1.0 + 2.0 * mu) / (vec3f(1.0) + 2.0 * mu * gam);
  return w / (4.0 * PI) * (mu0 / (mu0 + mu)) * ((1.0 + B) * P + H0 * H - 1.0);
}
fn hapkeW(albedo: vec3f, bodyIndex: i32) -> vec3f {
  let v = (f32(max(bodyIndex, 0)) + 0.5) / f32(MAX_BODIES);
  let u = clamp(albedo, vec3f(0.0), vec3f(1.0)) * (255.0 / 256.0) + 0.5 / 256.0;
  return vec3f(textureSampleLevel(hapkeLut, linearClamp, vec2f(u.r, v), 0.0).r,
               textureSampleLevel(hapkeLut, linearClamp, vec2f(u.g, v), 0.0).r,
               textureSampleLevel(hapkeLut, linearClamp, vec2f(u.b, v), 0.0).r);
}
fn brdfRegolithDirect(s: Surface, l: vec3f) -> vec3f {
  let mu0 = dot(s.n, l);
  if (mu0 <= 0.0) { return vec3f(0.0); }
  let mu = max(dot(s.n, s.v), 1e-3);
  let g = min(acos(clamp(dot(l, s.v), -1.0, 1.0)), 3.1);
  var p = frame.bodies[max(s.bodyIndex, 0)].hapke;
  // Fresh ejecta: a wider, weaker opposition surge than mature soil.
  p.x *= 1.0 - 0.3 * s.param;
  p.y *= 1.0 + s.param;
  return hapke(hapkeW(s.albedo, s.bodyIndex), mu0, mu, g, p);
}
fn brdfRegolithAmbient(s: Surface, a: AmbientInput) -> vec3f {
  // At most one of the two is non-zero: the sky table on a body with an atmosphere, the probe on an airless one.
  return s.albedo * (a.skyIrradiance + a.envIrradiance) * (s.ao / PI);
}
`;

export const BRDF_WATER_WGSL = /* wgsl */ `
// OVERRIDABLE chunk "brdf_water" (MATERIAL_WATER; also what a forward water pass should call). Fixed signatures:
//   fn brdfWaterDirect(s: Surface, l: vec3f) -> vec3f
//   fn brdfWaterAmbient(s: Surface, a: AmbientInput) -> vec3f
// s.param = encodeWaterDepth(depth), s.albedo = imagery colour of the water, s.roughness = resolved roughness.
// brdfWaterDirect leaves in 'waterMirrored' what of its value is the mirror of the light in the waves, per lux.
// Default: GGX with F0 0.02 and the Cox-Munk unresolved slope variance, sky reflection, depth colour.
var<private> waterMirrored: f32 = 0.0;

/// GGX alpha of the unresolved sea-surface slopes: sigma^2 = 0.003 + 0.00512 U10 (Cox-Munk).
fn waterAlpha(s: Surface) -> f32 {
  let wind = frame.bodies[max(s.bodyIndex, 0)].ocean.a;
  let sigma2 = 0.003 + 0.00512 * wind;
  return sqrt(sigma2 + pow(s.roughness, 4.0));
}
/// Diffuse body colour of the water column: imagery colour in the shallows, modelled deep colour below.
fn waterBodyColor(s: Surface) -> vec3f {
  let k = max(frame.bodies[max(s.bodyIndex, 0)].ocean.rgb, vec3f(1e-4));
  let depth = decodeWaterDepth(s.param);
  let backscatter = vec3f(0.0025);
  let chroma = s.albedo / max(luminance(s.albedo), 1e-3);
  let deep = 0.33 * backscatter / (k + backscatter) * mix(vec3f(1.0), chroma, 0.5);
  let t = exp(-k * depth * 2.5);
  return s.albedo * t + deep * (vec3f(1.0) - t);
}
fn brdfWaterDirect(s: Surface, l: vec3f) -> vec3f {
  let NoL = dot(s.n, l);
  waterMirrored = 0.0;
  if (NoL <= 0.0) { return vec3f(0.0); }
  let h = normalize(s.v + l);
  let NoV = max(dot(s.n, s.v), 1e-4);
  let a = sqrt(sq(waterAlpha(s)) + sq(s.lightAlpha));
  let f = 0.02 + 0.98 * pow5(1.0 - saturate(dot(l, h)));
  let spec = D_GGX(saturate(dot(s.n, h)), a) * V_SmithGGXCorrelated(NoV, NoL, a) * f;
  waterMirrored = spec * NoL;
  return (waterBodyColor(s) * ((1.0 - f) / PI) + vec3f(spec)) * NoL;
}
fn brdfWaterAmbient(s: Surface, a: AmbientInput) -> vec3f {
  let NoV = max(dot(s.n, s.v), 1e-4);
  let dfg = envBrdfApprox(sqrt(waterAlpha(s)), NoV);
  let f = 0.02 * dfg.x + dfg.y;
  return waterBodyColor(s) * a.skyIrradiance * ((1.0 - f) / PI) + a.skyReflection * f;
}
`;

export const ECLIPSE_WGSL = /* wgsl */ `
#include "frame"
/// Visible fraction (0..1) of a disc of angular radius rs whose centre is at angular distance d from the
/// centre of an occluding disc of angular radius ro (radians; exact lens area, penumbra and annular cases;
/// a straight-edge form is used when the occluder is much larger than the source, e.g. a horizon).
fn discVisibleFraction(rs: f32, ro: f32, d: f32) -> f32 {
  if (d >= rs + ro) { return 1.0; }
  if (d <= ro - rs) { return 0.0; }
  if (d <= rs - ro) { return 1.0 - (ro * ro) / (rs * rs); }
  if (ro > 40.0 * rs) {
    let x = clamp((d - ro) / rs, -1.0, 1.0);
    return 1.0 - (acos(x) - x * sqrt(max(1.0 - x * x, 0.0))) / PI;
  }
  let a1 = acos(clamp((d * d + rs * rs - ro * ro) / (2.0 * d * rs), -1.0, 1.0));
  let a2 = acos(clamp((d * d + ro * ro - rs * rs) / (2.0 * d * ro), -1.0, 1.0));
  let k = max((-d + rs + ro) * (d + rs - ro) * (d - rs + ro) * (d + rs + ro), 0.0);
  let lens = rs * rs * a1 + ro * ro * a2 - 0.5 * sqrt(k);
  return clamp(1.0 - lens / (PI * rs * rs), 0.0, 1.0);
}
/// Fraction of the solar disc visible from a camera-relative point, against every non-star frame body
/// (lunar and solar eclipses, a planet's own night side and terminator penumbra).
fn sunVisibility(posRelCam: vec3f, sunDir: vec3f) -> f32 {
  var vis = 1.0;
  for (var i = 0u; i < frame.counts.x; i++) {
    if ((bodyFlags(i) & BODY_FLAG_STAR) != 0u) { continue; }
    if (bodyShaped(i)) {
      // A body with a shape occludes as the sphere of its radius in its sphere space: its
      // terminator and its shadow are the ellipsoid's, within the distortion of the angles there.
      vis *= shapedOccluderVisibility(i, posRelCam, sunDir, frame.sunDir.w);
      continue;
    }
    let toBody = frame.bodies[i].center.xyz - posRelCam;
    let dist = length(toBody);
    let dir = toBody / max(dist, 1e-3);
    let ro = asin(min(frame.bodies[i].center.w / max(dist, 1e-3), 1.0));
    let sep = atan2(length(cross(dir, sunDir)), dot(dir, sunDir));
    vis *= discVisibleFraction(frame.sunDir.w, ro, sep);
  }
  return vis;
}
/// Visible fraction of a source disc (angular radius rs, unit direction l) behind frame body i that has a shape,
/// from a camera-relative point: the lens-area test in the body's sphere space (bodyToSphere, chunk frame).
fn shapedOccluderVisibility(i: u32, posRelCam: vec3f, l: vec3f, rs: f32) -> f32 {
  let toBody = bodyToSphere(i, frame.bodies[i].center.xyz - posRelCam);
  let dist = length(toBody);
  let dir = toBody / max(dist, 1e-3);
  let ls = normalize(bodyToSphere(i, l));
  let ro = asin(min(frame.bodies[i].center.w / max(dist, 1e-3), 1.0));
  let sep = atan2(length(cross(dir, ls)), dot(dir, ls));
  return discVisibleFraction(rs, ro, sep);
}
/// Fraction of a planetshine light's source disc that every OTHER non-star frame body leaves visible from a
/// camera-relative point: the Moon behind the Earth lights nothing in low orbit.
/// The light carries the shining body's frame index (dir.w) and angular radius (illuminance.a). CPU twin:
/// shineVisibleFraction() in src/render/core/frame/math.ts.
fn shineVisibility(posRelCam: vec3f, sh: ShineLight) -> f32 {
  let shining = i32(round(sh.dir.w));
  let rs = max(sh.illuminance.a, 1e-7);
  var vis = 1.0;
  for (var i = 0u; i < frame.counts.x; i++) {
    if ((bodyFlags(i) & BODY_FLAG_STAR) != 0u || i32(i) == shining) { continue; }
    if (bodyShaped(i)) {
      vis *= shapedOccluderVisibility(i, posRelCam, sh.dir.xyz, rs);
      continue;
    }
    let toBody = frame.bodies[i].center.xyz - posRelCam;
    let dist = length(toBody);
    let dir = toBody / max(dist, 1e-3);
    let ro = asin(min(frame.bodies[i].center.w / max(dist, 1e-3), 1.0));
    let sep = atan2(length(cross(dir, sh.dir.xyz)), dot(dir, sh.dir.xyz));
    vis *= discVisibleFraction(rs, ro, sep);
  }
  return vis;
}

/// Lux on level ground of body 'i' under 'up' from the other bodies that shine on it, as if it had no air.
fn shineOnGround(i: u32, up: vec3f) -> vec3f {
  let a = frame.shine[2u * i];
  let b = frame.shine[2u * i + 1u];
  return a.illuminance.rgb * saturate(dot(up, a.dir.xyz)) + b.illuminance.rgb * saturate(dot(up, b.dir.xyz));
}
`;

export const LOCAL_LIGHTS_WGSL = /* wgsl */ `
#include "frame"
struct LightUniform {
  posRange: vec4f,      // xyz = camera-relative position, w = influence radius (m)
  endKind: vec4f,       // xyz = second end point (capsule; the position itself for point and spot), w = 0 point / 1 capsule / 2 spot / 3 + k spot with shadow map k
  intensity: vec4f,     // rgb = linear-sRGB luminous intensity (cd; on the beam axis for a spot), a = source radius (m)
  shape: vec4f,         // xy = octahedral-encoded unit beam axis (spot), z = cos(inner half angle), w = cos(outer half angle)
}
// Masks of ${MAX_LIGHTS} bits, two vec4u each: bit i = light i may reach something in that slice of depth / tile of the picture.
struct LightGrid {
  slices: array<vec4u, ${LIGHT_GRID.slices * 2}>,
  tiles: array<vec4u, ${LIGHT_GRID.tilesX * LIGHT_GRID.tilesY * 2}>,
  lights: array<LightUniform, ${MAX_LIGHTS}>,
}
@group(0) @binding(7) var<uniform> lightGrid: LightGrid;
const NO_LIGHT = 0xffffffffu;

/// The lights that may reach a camera-relative point, in their order:
///   var near = lightsNear(pos);
///   for (var i = nextLight(&near); i != NO_LIGHT; i = nextLight(&near)) { ... lightGrid.lights[i] ... }
/// A point outside the picture (a volume's, a puff's middle) has no tile: it is given every light of the frame.
struct LightsNear {
  slice: u32,
  tile: u32,
  word: u32,
  bits: u32,
}
fn lightSliceOf(depth: f32) -> u32 {
  return min(u32(log2(max(depth, ${LIGHT_GRID.nearest}) / ${LIGHT_GRID.nearest}) * ${LIGHT_GRID.slicesPerOctave}), ${LIGHT_GRID.slices - 1}u);
}
fn lightWord(near: LightsNear) -> u32 {
  let at = near.word >> 2u;
  let lane = near.word & 3u;
  if (near.tile == NO_LIGHT) {
    let left = frame.counts.y - near.word * 32u;
    return select((1u << (left & 31u)) - 1u, 0xffffffffu, left >= 32u);
  }
  return lightGrid.slices[near.slice * 2u + at][lane] & lightGrid.tiles[near.tile * 2u + at][lane];
}
fn lightsNear(posRelCam: vec3f) -> LightsNear {
  var near = LightsNear(0u, NO_LIGHT, 0u, 0u);
  if (frame.counts.y == 0u) { return near; }
  let depth = dot(posRelCam, frame.cameraForward.xyz);
  if (depth > 0.0) {
    let ndc = vec2f(dot(posRelCam, frame.cameraRight.xyz) / frame.cameraRight.w, dot(posRelCam, frame.cameraUp.xyz) / frame.cameraUp.w) / depth + frame.lensShift.xy;
    let at = floor((ndc * 0.5 + 0.5) * vec2f(${LIGHT_GRID.tilesX}.0, ${LIGHT_GRID.tilesY}.0));
    if (all(at >= vec2f(0.0)) && all(at < vec2f(${LIGHT_GRID.tilesX}.0, ${LIGHT_GRID.tilesY}.0))) {
      near.tile = u32(at.y) * ${LIGHT_GRID.tilesX}u + u32(at.x);
      near.slice = lightSliceOf(depth);
    }
  }
  near.bits = lightWord(near);
  return near;
}
fn nextLight(near: ptr<function, LightsNear>) -> u32 {
  loop {
    if ((*near).bits != 0u) {
      let i = (*near).word * 32u + countTrailingZeros((*near).bits);
      (*near).bits &= (*near).bits - 1u;
      return i;
    }
    (*near).word++;
    if ((*near).word * 32u >= frame.counts.y) { return NO_LIGHT; }
    (*near).bits = lightWord(*near);
  }
}

/// Local light i at a camera-relative point with unit normal n:
/// xyz = the unit direction to hand to the BRDF, w = the factor so that
///   lit += brdfDirect(s, l.xyz) * lightGrid.lights[i].intensity.rgb * l.w.
/// Point, capsule (nearest point of the segment) and spot (smoothstep in the cosine between the outer and
/// the inner half angle, about the beam axis) lights; inverse square with a smooth window at the influence
/// radius. A source with a radius R floors the falloff at 1 / R^2 (never brighter than its own surface) and
/// its direction is tilted towards the normal by R (the point of the sphere or tube nearest the normal's
/// side): a surface whose horizon cuts the source receives the part above it. R = 0 is the point source
/// exactly. Pass n = vec3f(0.0) for a volume (no tilt). w = 0 outside the influence radius or the cone.
/// Unit beam axis of a spot light from LightUniform.shape.xy (octahedral; octEncodeUnit() packs it).
fn lightAxisDecode(e: vec2f) -> vec3f {
  var a = vec3f(e, 1.0 - abs(e.x) - abs(e.y));
  let t = max(-a.z, 0.0);
  a.x += select(t, -t, a.x >= 0.0);
  a.y += select(t, -t, a.y >= 0.0);
  return normalize(a);
}
fn localLightSample(i: u32, posRelCam: vec3f, n: vec3f) -> vec4f {
  let L = lightGrid.lights[i];
  let kind = L.endKind.w;
  var toL = L.posRange.xyz - posRelCam;
  if (kind > 0.5 && kind < 1.5) {
    let ab = L.endKind.xyz - L.posRange.xyz;
    let t = saturate(dot(posRelCam - L.posRange.xyz, ab) / max(dot(ab, ab), 1e-6));
    toL = L.posRange.xyz + ab * t - posRelCam;
  }
  let d2 = dot(toL, toL);
  let range2 = L.posRange.w * L.posRange.w;
  if (d2 >= range2) { return vec4f(0.0); }
  var w = sq(saturate(1.0 - sq(d2 / range2)));
  let radius = L.intensity.a;
  let toLn = toL * inverseSqrt(max(d2, 1e-8));
  if (kind > 1.5) {
    w *= smoothstep(L.shape.w, L.shape.z, dot(-toLn, lightAxisDecode(L.shape.xy)));
    if (w <= 0.0) { return vec4f(0.0); }
  }
  var l = toLn;
  if (radius > 0.0) { l = normalize(toL + n * radius); }
  return vec4f(l, w / max(d2, max(radius * radius, 1e-4)));
}
`;

export const ATMOSPHERE_COMMON_WGSL = /* wgsl */ `
#include "frame"
const TRANSMITTANCE_LUT_SIZE = vec2f(256.0, 64.0);
const SKY_IRRADIANCE_LUT_SIZE = vec2f(64.0, 16.0);
const AERIAL_SLICES = 32.0;

/// Altitude (m) at distance t along a ray from a point at radius r0 / altitude h0 with mu = dot(rayDir, up).
/// Exact and cancellation-free for t from 1 m to 1e8 m (rendering-design 2.3).
fn altitudeAt(t: f32, r0: f32, h0: f32, mu: f32) -> f32 {
  let r = sqrt(r0 * r0 + 2.0 * r0 * mu * t + t * t);
  return h0 + (2.0 * r0 * mu * t + t * t) / (r + r0);
}

fn lutUnitToTexCoord(x: f32, size: f32) -> f32 { return 0.5 / size + x * (1.0 - 1.0 / size); }
fn lutTexCoordToUnit(u: f32, size: f32) -> f32 { return (u - 0.5 / size) / (1.0 - 1.0 / size); }

/// Bruneton (r, mu) -> UV of 'atmosphere.transmittanceLut' (256 x 64). rb / rt = bottom / top radius.
/// mu must be above the horizon of the bottom sphere (rays that hit the ground are not in the table).
fn transmittanceUvFromRMu(r: f32, mu: f32, rb: f32, rt: f32) -> vec2f {
  let H = sqrt(rt * rt - rb * rb);
  let rho = sqrt(max(r * r - rb * rb, 0.0));
  let d = max(-r * mu + sqrt(max(r * r * (mu * mu - 1.0) + rt * rt, 0.0)), 0.0);
  let dMin = rt - r;
  let dMax = rho + H;
  let xMu = (d - dMin) / max(dMax - dMin, 1e-3);
  let xR = rho / H;
  return vec2f(lutUnitToTexCoord(clamp(xMu, 0.0, 1.0), TRANSMITTANCE_LUT_SIZE.x), lutUnitToTexCoord(clamp(xR, 0.0, 1.0), TRANSMITTANCE_LUT_SIZE.y));
}
/// Inverse of transmittanceUvFromRMu: returns (r, mu).
fn rMuFromTransmittanceUv(uv: vec2f, rb: f32, rt: f32) -> vec2f {
  let xMu = lutTexCoordToUnit(uv.x, TRANSMITTANCE_LUT_SIZE.x);
  let xR = lutTexCoordToUnit(uv.y, TRANSMITTANCE_LUT_SIZE.y);
  let H = sqrt(rt * rt - rb * rb);
  let rho = H * xR;
  let r = sqrt(rho * rho + rb * rb);
  let dMin = rt - r;
  let dMax = rho + H;
  let d = dMin + xMu * (dMax - dMin);
  var mu = 1.0;
  if (d > 0.0) { mu = clamp((H * H - rho * rho - d * d) / (2.0 * r * d), -1.0, 1.0); }
  return vec2f(r, mu);
}
/// mu_s of the sun at which 'atmosphere.skyIrradianceLut' ends: it holds nothing there.
const SKY_ENDS = -0.2;
/// (r, mu_s) -> UV of 'atmosphere.skyIrradianceLut' (64 x 16): u = (mu_s + 0.2) / 1.2, v = (r - rb) / (rt - rb).
fn skyIrradianceUvFromRMuS(r: f32, muS: f32, rb: f32, rt: f32) -> vec2f {
  return vec2f(lutUnitToTexCoord(clamp((muS + 0.2) / 1.2, 0.0, 1.0), SKY_IRRADIANCE_LUT_SIZE.x),
               lutUnitToTexCoord(clamp((r - rb) / (rt - rb), 0.0, 1.0), SKY_IRRADIANCE_LUT_SIZE.y));
}
fn rMuSFromSkyIrradianceUv(uv: vec2f, rb: f32, rt: f32) -> vec2f {
  return vec2f(rb + lutTexCoordToUnit(uv.y, SKY_IRRADIANCE_LUT_SIZE.y) * (rt - rb),
               lutTexCoordToUnit(uv.x, SKY_IRRADIANCE_LUT_SIZE.x) * 1.2 - 0.2);
}
/// Direction -> UV of 'atmosphere.skyViewLut' (192 x 108) around the camera: u = azimuth from the sun azimuth
/// / 2 pi + 0.5, v = 0.5 + 0.5 sign(l) sqrt(|l| / (pi / 2)) with l the elevation above the local horizontal.
fn skyViewUv(dir: vec3f, up: vec3f, sunDir: vec3f) -> vec2f {
  let l = asin(clamp(dot(dir, up), -1.0, 1.0));
  var e = sunDir - up * dot(sunDir, up);
  if (dot(e, e) < 1e-8) { e = cross(up, vec3f(0.0, 0.0, 1.0)) + cross(up, vec3f(1.0, 0.0, 0.0)) * 1e-3; }
  e = normalize(e);
  let nrm = cross(up, e);
  let az = atan2(dot(dir, nrm), dot(dir, e));
  return vec2f(az / TWO_PI + 0.5, 0.5 - 0.5 * sign(l) * sqrt(abs(l) / (PI * 0.5)));
}
/// Distance (m) of aerial-perspective slice coordinate s in [0, 32]; the texel centre of layer k is s = k + 0.5.
fn aerialSliceToDistance(s: f32) -> f32 { return 50.0 * (exp2(0.5 * s) - 1.0); }
fn aerialDistanceToSlice(d: f32) -> f32 { return clamp(2.0 * log2(max(d, 0.0) / 50.0 + 1.0), 0.0, AERIAL_SLICES); }

/// Transmittance from a point (radius r from the body centre, mu = cos of the angle between the local
/// vertical and the sun) to the sun through body 'bodyIndex's atmosphere. Handles points above the shell
/// (the ray is moved to its entry point). Does NOT include the solid body's shadow: multiply by sunVisibility().
fn atmosphereSunTransmittance(lut: texture_2d_array<f32>, bodyIndex: u32, r: f32, mu: f32) -> vec3f {
  let b = frame.bodies[bodyIndex];
  let rt = b.prevCenter.w;
  let layer = i32(b.fixedX.w);
  if (rt <= 0.0 || layer < 0) { return vec3f(1.0); }
  let rb = b.center.w;
  var rr = max(r, rb);
  var m = mu;
  if (rr > rt) {
    // Outside the shell: only rays that dip into it are attenuated.
    let rp2 = rr * rr * (1.0 - m * m);
    if (m >= 0.0 || rp2 >= rt * rt) { return vec3f(1.0); }
    m = -sqrt(max(1.0 - rp2 / (rt * rt), 0.0));
    rr = rt;
  }
  let muHorizon = -sqrt(max(1.0 - (rb * rb) / (rr * rr), 0.0));
  let uv = transmittanceUvFromRMu(rr, max(m, muHorizon), rb, rt);
  return textureSampleLevel(lut, linearClamp, uv, layer, 0.0).rgb;
}

// --- clouds of which only the cover is known ('clouds.coverageMap')
/// What the lit sides of the clouds around send into a cloud's shadow, as a share of the sun's light.
const CLOUD_FILL = 0.08;
/// How closed a cover is, and the share of what an overcast would pass that arrives under clouds so closed: what leaves the
/// base of a single one spreads over more ground than its shadow covers.
fn cloudClosed(cover: f32) -> f32 { return smoothstep(0.6, 0.95, cover); }
fn cloudBaseShare(closed: f32) -> f32 { return mix(0.3, 1.0, closed); }
/// The mean cover where the map says 'map', the fair-weather fields that it does not show included.
fn cloudCoverOf(map: f32) -> f32 { return saturate(map * frame.cloudCover.x + frame.cloudCover.y * (1.0 - smoothstep(0.0, 0.3, map))); }
/// What they leave of a light whose height has the sine m, on the ground and in the mean: x = in the beam, y = in all.
/// Clouds stand in clusters with clear sky between them, which a low beam crosses more than one of; within a cluster, about
/// as high as half their width, they leave the fewer gaps to the beam the lower it comes.
fn cloudFarLight(map: f32, sine: f32) -> vec2f {
  let m = max(sine, 0.05);
  // (What the map does not show takes no light from the last of the sun: the near map, which knows where it is, ends there,
  // and a clear sky must not darken with it.)
  let cover = mix(saturate(map * frame.cloudCover.x), cloudCoverOf(map), smoothstep(0.05, 0.2, m));
  let depth = (frame.cloudFar.z + frame.cloudCover.w * max(map - frame.cloudCover.z, 0.0)) / m;
  let clear = pow(1.0 - cover, 1.6 + 0.14 * (1.0 - cover) * (1.0 - cover) * (1.0 / m - 1.0));
  let gap = clear + (1.0 - clear) * pow(saturate(1.0 - cover / max(1.0 - clear, 1e-4)), 0.5 + 0.5 * sqrt(1.2 / (m * m) - 0.2));
  let beam = exp(-4.0 * depth);
  // (Two-stream, over the way of the beam: under a low sun a deck, whose tops then shade one another, lets less of its light through.)
  let total = beam + (1.0 - beam) * min(cloudBaseShare(cloudClosed(cover)) / (1.0 + mix(0.95, 0.5, smoothstep(0.1, 0.45, m)) * depth) + CLOUD_FILL, 1.0);
  return mix(vec2f(beam, total), vec2f(1.0), gap);
}

/// A light beside another counts from this share of it on: half a step of an 8-bit picture.
const LIGHT_COUNTS = 1.0 / 512.0;
/// What the stars give level ground, lux: the light of a night that has no other.
const STARLIGHT = 1e-3;
/// Direction to a body that shines on body 'i', in the sphere space of 'i': what its tables are parameterised by.
fn shineDirOn(i: u32, sh: ShineLight) -> vec3f {
  if (!bodyShaped(i)) { return sh.dir.xyz; }
  return normalize(bodyToSphere(i, sh.dir.xyz));
}
/// What the air of a body scatters down of the light of the bodies that shine on it: 'e' = lux on level ground, 'most' = which of
/// its two lights most of that comes from.
struct SkyShine { e: vec3f, most: u32 }
/// ... of body 'i' at the radius r under the local vertical 'up' (both in its sphere space). The table of the star's sky
/// ('atmosphere.skyIrradianceLut') read at the height of each: air scatters every light alike. 'star' = the star's own sky
/// there, beside which a moon may count for nothing.
fn skyShineIrradiance(lut: texture_2d_array<f32>, i: u32, r: f32, up: vec3f, star: vec3f) -> SkyShine {
  var o = SkyShine(vec3f(0.0), 0u);
  let b = frame.bodies[i];
  if (i32(b.fixedX.w) < 0 || r >= b.prevCenter.w) { return o; }
  var most = 0.0;
  for (var k = 0u; k < 2u; k++) {
    let sh = frame.shine[2u * i + k];
    if (luminance(sh.illuminance.rgb) <= LIGHT_COUNTS * luminance(star)) { continue; }
    let uv = skyIrradianceUvFromRMuS(max(r, b.center.w), dot(up, shineDirOn(i, sh)), b.center.w, b.prevCenter.w);
    let e = textureSampleLevel(lut, linearClamp, uv, i32(b.fixedX.w), 0.0).rgb * sh.illuminance.rgb / max(frame.sunIlluminance.rgb, vec3f(1e-6));
    o.e += e;
    if (luminance(e) > most) { most = luminance(e); o.most = k; }
  }
  return o;
}
/// Lux on level ground of body 'i' from the beams of the bodies that shine on it, through its air ('lut' =
/// 'atmosphere.transmittanceLut'; the rest as above).
fn shineOnLevel(lut: texture_2d_array<f32>, i: u32, r: f32, up: vec3f, star: vec3f) -> vec3f {
  var e = vec3f(0.0);
  for (var k = 0u; k < 2u; k++) {
    let sh = frame.shine[2u * i + k];
    if (luminance(sh.illuminance.rgb) <= LIGHT_COUNTS * luminance(star)) { continue; }
    let mu = dot(up, shineDirOn(i, sh));
    if (mu > 0.0) { e += sh.illuminance.rgb * mu * atmosphereSunTransmittance(lut, i, r, mu); }
  }
  return e;
}
`;

/**
 * The chunk 'far_atmosphere' (round picture-stability 7): the frame body's shell
 * between the eye and a point BEYOND the aerial-perspective volume's range (3,277 km) - a ring behind a giant's limb. The
 * includer has the chunk 'atmosphere_common' (it includes it) and passes its 'atmosphere.transmittanceLut' (the scene
 * binding set 'atmosphereLuts'). Nothing of the game includes it yet: no pixel can move by it.
 */
export const FAR_ATMOSPHERE_WGSL = /* wgsl */ `
#include "atmosphere_common"
/// Transmittance per channel of frame body i's shell along the eye's ray up to a camera-relative point that lies OUTSIDE
/// the shell (a ring). An eye inside the shell: the whole way out along the ray (the point is beyond the
/// top). An eye outside it: the ray crosses the shell in front of the point only where its closest approach to the
/// body's centre comes between the eye and the point and lies under the shell's top - then the whole crossing's, from the
/// transmittance table at the eye (atmosphereSunTransmittance moves an eye above the shell to the ray's entry: exact
/// from the table) - and 1 elsewhere (a ring in front of the limb, or seen against space). The body's sphere space for a
/// body with a shape; 1 for a body without an atmosphere table. The in-scatter of that crossing is the atmosphere
/// feature's: with it the blend's source is alpha x (T x ring + S).
fn farShellTransmittance(lut: texture_2d_array<f32>, posRelCam: vec3f, i: u32) -> vec3f {
  let b = frame.bodies[i];
  let rt = b.prevCenter.w;
  if (rt <= 0.0 || i32(b.fixedX.w) < 0) { return vec3f(1.0); }
  let eye = bodyToSphere(i, -b.center.xyz);
  let seg = bodyToSphere(i, posRelCam);
  let len = length(seg);
  if (len <= 0.0) { return vec3f(1.0); }
  let d = seg / len;
  let r = length(eye);
  let mu = dot(eye, d) / max(r, 1.0);
  if (r > rt) {
    let closest = -dot(eye, d);
    if (closest <= 0.0 || closest >= len || dot(eye, eye) - closest * closest >= rt * rt) { return vec3f(1.0); }
  }
  return atmosphereSunTransmittance(lut, i, r, mu);
}
`;

export const SHADOWS_WGSL = /* wgsl */ `
#include "frame"
// Requires the including module to declare (see sceneBindings 'shadow'):
//   shadowCascades: texture_depth_2d_array   ('shadow.cascades')
//   shadowU: ShadowUniforms (uniform)        ('shadow.uniforms')
const SHADOW_MAX_CASCADES = ${SHADOW_MAX_CASCADES}u;
struct ShadowCascade {
  viewProj: mat4x4f,   // camera-relative ROOT axes -> shadow clip; xy in [-1, 1], z = 0 at the light's side .. 1; valid for THIS frame
  params: vec4f,       // x = world size of one texel along u (m), y = world length of the clip z range (m), z = blend weight 0..1, w = world size of one texel along v (m; smaller than x in a cascade fitted to its receivers)
  lightDir: vec4f,     // xyz = unit direction towards the light of this cascade (ROOT axes), w = half extent along u (m)
  axisU: vec4f,        // xyz = world direction of +u in the shadow map (unit), w = layer of 'shadow.cascades' holding this cascade
  axisV: vec4f,        // xyz = world direction of +v (texture y, down), w = flags: 1 = holds a craft (re-rendered every frame, or in turn while the craft rests), 2 = fitted to a whole body
  light: vec4f,        // x = whose shadow it holds (0 = the star, 1 + i = the light of frame body i), y = how much of that shadow is laid on the light 0..1, z = penumbra slope (2 tan(angular radius of the light)), w = the part of the light's disc that is up where lightDir was aimed from
}
struct ShadowUniforms {
  count: vec4u,        // x = cascades in use, z = whose shadow some of them hold beside the star's (1 + i = the light of frame body i, 0 = nobody's)
  settings: vec4f,     // x = 1 / map size, y = normal offset (texels)
  cascades: array<ShadowCascade, ${SHADOW_MAX_CASCADES}>,
}

/// Smallest PCF kernel radius and largest penumbra radius, in texels; radius of the blocker search.
const SHADOW_MIN_KERNEL = 1.5;
const SHADOW_MAX_KERNEL = 12.0;
const SHADOW_SEARCH = 6.0;
/// Staggered cascades: how far the smallest kernel may grow across the light to become round on the receiver.
const SHADOW_STRETCH_MAX = 4.0;
/// Slope by which a blocker must stand clear of the receiver plane to count for the widened part of the kernel.
const SHADOW_CONE = 0.3;
/// Pixels per shadow texel at the receiver below which the kernel turns per pixel, and above which it is fixed.
const SHADOW_SPIN_FULL = 2.0;
const SHADOW_SPIN_NONE = 8.0;

fn shadowVogel(i: u32, n: u32, phi: f32) -> vec2f {
  let r = sqrt((f32(i) + 0.5) / f32(n));
  let a = f32(i) * 2.39996323 + phi;
  return vec2f(cos(a), sin(a)) * r;
}

/// PCSS-lite lookup in one cascade: 8-tap blocker search, 12-tap rotated Vogel PCF with a penumbra from the
/// light's true angular size, normal-offset and receiver-plane slope bias.
///
/// The kernel is laid out in metres on the map plane, along two axes given by the receiver: 'along' (the
/// direction in which the receiver plane recedes from the light: one metre of map covers 1 / NoL metres of
/// receiver there) and 'across' (constant depth, unstretched). Its smallest size is SHADOW_MIN_KERNEL
/// texels. In a staggered cascade that minimum is widened across the light until the kernel is round ON THE
/// RECEIVER (at most SHADOW_STRETCH_MAX times): at low sun a one-texel step of a shadow edge is 1 / sin(sun
/// elevation) texels long on the ground, and a kernel that is only 1.5 texels wide across the light leaves
/// those steps standing as teeth (14 deg sun) or as a comb at the shadow tip (6 deg). Every-frame cascades
/// keep the round map-space minimum, so the thin shadows of nearby hardware stay crisp.
///
/// The kernel's rotation (per pixel, from blue noise) turns the filter's banding into noise that the TAA
/// averages. Where a shadow texel covers several pixels (a receiver at arm's length from the camera: the
/// well of a window seen from the cabin) that noise is coarser than the TAA can hide, so the rotation fades
/// out between SHADOW_SPIN_FULL and SHADOW_SPIN_NONE pixels per texel: the fixed pattern of bilinear
/// comparisons is smooth there.
///
/// 'softRadius' (m on the receiver, 0 = none) is a smallest filter radius requested by the receiver's
/// G-buffer (terrain whose shadow is cast by its own coarse mesh): the kernel is at
/// least that wide across the light and that wide times NoL along it (one metre of map covers 1 / NoL
/// metres of receiver there), up to SHADOW_MAX_KERNEL texels.
fn shadowSampleCascade(i: u32, p: vec3f, n: vec3f, noise: vec4f, softRadius: f32) -> f32 {
  let cas = shadowU.cascades[i];
  let texel = vec2f(cas.params.x, cas.params.w);
  let texelMax = max(texel.x, texel.y);
  let zRange = cas.params.y;
  let layer = i32(cas.axisU.w);
  let ground = (u32(cas.axisV.w) & 1u) == 0u;
  let l = cas.lightDir.xyz;
  let NoL = dot(n, l);
  if (NoL <= 0.0) { return 1.0; }   // back faces are dark through the BRDF; avoids acne at the terminator
  let sinT = sqrt(saturate(1.0 - NoL * NoL));
  let po = p + n * (texelMax * shadowU.settings.y * sinT) + l * (texelMax * 0.5);
  let c = cas.viewProj * vec4f(po, 1.0);
  let uv = vec2f(c.x * 0.5 + 0.5, 0.5 - c.y * 0.5);
  let zr = c.z;
  // Map metres -> uv.
  let toUv = shadowU.settings.x / texel;
  // Receiver-plane depth gradient per metre along u and v (world dz = dot(step, n) / NoL), clamped, in clip z.
  let nUV = vec2f(dot(cas.axisU.xyz, n), dot(cas.axisV.xyz, n));
  let g = clamp(nUV / max(NoL, 0.02), vec2f(-40.0), vec2f(40.0)) / zRange;
  var alongDir = vec2f(1.0, 0.0);
  if (dot(nUV, nUV) > 1e-8) { alongDir = normalize(nUV); }
  let acrossDir = vec2f(-alongDir.y, alongDir.x);
  let minAlong = SHADOW_MIN_KERNEL * length(alongDir * texel);
  let minAcross0 = SHADOW_MIN_KERNEL * length(acrossDir * texel);
  var minAcross = minAcross0;
  if (ground) { minAcross = max(minAcross0, min(minAlong / max(NoL, 1e-3), minAcross0 * SHADOW_STRETCH_MAX)); }
  // Pixels per texel at the receiver (the finer texel axis against the pixel footprint at that distance).
  let pixelM = length(p) * 2.0 * frame.cameraUp.w * frame.renderSize.w;
  let perTexel = min(texel.x, texel.y) / max(pixelM, 1e-9);
  let phi = noise.x * TWO_PI * (1.0 - smoothstep(SHADOW_SPIN_FULL, SHADOW_SPIN_NONE, perTexel));
  let softAcross = softRadius;
  let softAlong = softRadius * NoL;
  // (A planet's disc can be many times as wide as the star's: its penumbra is looked for as much farther, up to where the
  // filter reaches, by taps as dense about the middle as the star's: else a wide search misses a thin caster.)
  let reach = select(SHADOW_SEARCH, clamp(SHADOW_SEARCH * cas.light.z / (2.0 * frame.sunDir.w), SHADOW_SEARCH, SHADOW_MAX_KERNEL), cas.light.x > 0.0);
  let search = max(max(reach * texelMax, minAcross), min(softAcross, SHADOW_MAX_KERNEL * texelMax));
  var blockerSum = 0.0;
  var blockers = 0.0;
  for (var k = 0u; k < 8u; k++) {
    let w = shadowVogel(k, 8u, phi) * (search * select(1.0, sqrt((f32(k) + 0.5) / 8.0), cas.light.x > 0.0));
    let d = textureSampleLevel(shadowCascades, nearestClamp, uv + w * toUv, layer, 0);
    let zref = zr + dot(g, w) - texelMax / zRange;
    if (d < zref) { blockerSum += d; blockers += 1.0; }
  }
  if (blockers == 0.0) { return 1.0; }
  let blockerDist = max(zr - blockerSum / blockers, 0.0) * zRange;
  let penumbra = blockerDist * cas.light.z * 0.5;
  let largest = SHADOW_MAX_KERNEL * texelMax;
  let rAlong = min(max(max(penumbra, minAlong), softAlong), largest);
  let rAcross = min(max(max(penumbra, minAcross), softAcross), largest);
  var lit = 0.0;
  for (var k = 0u; k < 12u; k++) {
    let dk = shadowVogel(k, 12u, phi + 1.3);
    let w = alongDir * (dk.x * rAlong) + acrossDir * (dk.y * rAcross);
    // Beyond the basic kernel a tap only counts blockers that stand clear of the receiver plane by a slope
    // of SHADOW_CONE, so relief beside the receiver (a crater wall across the light) does not darken it.
    let bias = 0.75 * texelMax + SHADOW_CONE * max(abs(dk.y) * rAcross - max(penumbra, minAcross0), 0.0);
    let zref = zr + dot(g, w) - bias / zRange;
    lit += textureSampleCompareLevel(shadowCascades, shadowCompare, uv + w * toUv, layer, zref);
  }
  return lit / 12.0;
}

/// How much of the answer at a point the cascade gives, 0..1, by where the point lies in it (shadow clip): none at its
/// borders, and none close behind its near plane. Casters beyond that plane lie flat on it, and the slack in depth that a
/// grazed slope is given would take them for the slope itself: a lit band across a mountain's shadow. (The map of a whole body
/// holds all of it behind its near plane and answers from there on.)
fn shadowCascadeShare(cas: ShadowCascade, c: vec3f) -> f32 {
  let edge = 1.0 - max(abs(c.x), abs(c.y));
  let behind = select(saturate(c.z * 20.0 - 1.0), step(1e-6, c.z), (u32(cas.axisV.w) & 2u) != 0u);
  return saturate(edge * 10.0) * saturate((1.0 - c.z) * 20.0) * behind * cas.params.z;
}

/// Visibility (0 shadowed .. 1 lit) of a light (ShadowCascade.light.x) from a camera-relative point with unit normal n
/// (ROOT axes): the finest cascade that covers the point and holds that light's shadow. 'pixel' seeds the blue-noise
/// rotation and the cross-cascade dither, 'softRadius' is a smallest filter radius on the receiver, m.
/// Returns 1 where no such cascade covers the point and with the default (empty) resources.
fn shadowOfLight(light: f32, posRelCam: vec3f, n: vec3f, pixel: vec2u, softRadius: f32) -> f32 {
  let noise = blueNoise(pixel);
  let count = min(shadowU.count.x, SHADOW_MAX_CASCADES);
  for (var i = 0u; i < count; i++) {
    let cas = shadowU.cascades[i];
    if (cas.light.x != light) { continue; }
    let c = cas.viewProj * vec4f(posRelCam, 1.0);
    let fade = shadowCascadeShare(cas, c.xyz);
    if (fade <= 0.0 || (fade < 1.0 && noise.b >= fade)) { continue; }   // dithered cross-fade into the next cascade
    return shadowSampleCascade(i, posRelCam, n, noise, softRadius);
  }
  return 1.0;
}
/// Half extent (m) from which a map is asked for ground far off. Its near plane, where all casters beyond it lie, stands twice
/// as far from its centre; what stands nearer than that (a craft, a tower, a cabin) is not taken for ground.
const SHADOW_GROUND_MAP = 1500.0;
/// Whether ground far off keeps the star from a camera-relative point: a caster at any distance towards the light is in the
/// map, at its near plane at the farthest. False where no map wide enough holds the point.
fn starBehindGround(posRelCam: vec3f) -> bool {
  for (var i = 0u; i < min(shadowU.count.x, SHADOW_MAX_CASCADES); i++) {
    let cas = shadowU.cascades[i];
    if (cas.light.x != 0.0 || cas.lightDir.w < SHADOW_GROUND_MAP) { continue; }
    let c = cas.viewProj * vec4f(posRelCam, 1.0);
    if (max(abs(c.x), abs(c.y)) >= 1.0 || c.z <= 0.0 || c.z >= 1.0) { continue; }
    let texel = vec2i(vec2f(c.x * 0.5 + 0.5, 0.5 - c.y * 0.5) / shadowU.settings.x);
    let blocker = textureLoad(shadowCascades, texel, i32(cas.axisU.w), 0);
    return (c.z - blocker) * cas.params.y >= min(4000.0, 1.8 * cas.lightDir.w);
  }
  return false;
}
/// Sun visibility from the cascades that hold the sun's shadow.
fn sampleSunShadow(posRelCam: vec3f, n: vec3f, pixel: vec2u) -> f32 {
  return sampleSunShadowSoft(posRelCam, n, pixel, 0.0);
}
/// sampleSunShadow with a smallest filter radius on the receiver, m (0 = sampleSunShadow exactly): what the
/// deferred pass uses for MATERIAL_TERRAIN / MATERIAL_REGOLITH with decodeShadowSoftness(RT4.a).
fn sampleSunShadowSoft(posRelCam: vec3f, n: vec3f, pixel: vec2u, softRadius: f32) -> f32 {
  return shadowOfLight(0.0, posRelCam, n, pixel, softRadius);
}
/// Visibility of a planetshine light (ShineLight.dir.w = its body) from the cascades: 1 while they hold the sun's shadow.
/// 'mu' = the sine of its height over the ground or over the slope, the lower; 1 for what is no ground. RT4.a was worked out
/// for the star, which by night grazes other slopes than this light does: of it the lookup takes what the terrain's own
/// quads need (some pixels), and the filter of a grazed slope where this light grazes it.
/// 'seen' = the part of its disc that the point has.
fn sampleShineShadow(body: f32, posRelCam: vec3f, n: vec3f, pixel: vec2u, softRadius: f32, mu: f32, seen: f32) -> f32 {
  let light = body + 1.0;
  if (light < 1.0 || light != f32(shadowU.count.z)) { return 1.0; }
  // How much of the shadow is laid on the light is one measure for all the cascades that hold it, by the distance from the
  // camera, down to nothing where the last of them ends: the border of a map, which travels with the camera or moves when
  // the map is drawn anew, is never seen.
  let dist = length(posRelCam);
  var laid = 0.0;
  var below = 1.0;
  let count = min(shadowU.count.x, SHADOW_MAX_CASCADES);
  for (var i = 0u; i < count; i++) {
    let cas = shadowU.cascades[i];
    if (cas.light.x != light) { continue; }
    laid = max(laid, cas.light.y * (1.0 - smoothstep(0.5, 0.95, dist / cas.lightDir.w)));
    below = cas.light.w;
  }
  // The maps look to a point of the disc that is up round the camera. Where less of the disc is up, far round the body, that
  // point may have set, and the ground itself would shade every wall that the rest still shines on.
  laid *= smoothstep(0.5, 1.0, seen / max(below, 1e-4));
  if (laid <= 0.0) { return 1.0; }
  let quads = 16.0 * frame.cameraUp.w * frame.renderSize.w * dist * smoothstep(40.0, 160.0, dist);
  let grazed = (1.0 - smoothstep(0.03, 0.14, mu)) * clamp(0.02 * dist, 0.25, 40.0);
  return mix(1.0, shadowOfLight(light, posRelCam, n, pixel, max(min(softRadius, quads), grazed)), laid);
}
/// Sun visibility (0 shadowed .. 1 lit) from the sun shadow cascades with ONE hardware comparison tap (2 x 2
/// bilinear) in the cascade that covers the point: no blocker search, no kernel, no noise. For surfaces
/// whose own detail hides a soft edge (water). The cascade selection, the normal offset and
/// the bias are sampleSunShadow's (the tap is the kernel's centre tap); where sampleSunShadow dithers from a
/// cascade's border into the next one, this takes both in the dither's proportions. Returns 1 where no
/// cascade covers the point and with the default (empty) resources.
fn sampleSunShadowHard(posRelCam: vec3f, n: vec3f) -> f32 {
  let count = min(shadowU.count.x, SHADOW_MAX_CASCADES);
  var lit = 0.0;
  var left = 1.0;   // the share no cascade has taken yet
  for (var i = 0u; i < count; i++) {
    let cas = shadowU.cascades[i];
    if (cas.light.x != 0.0) { continue; }
    let c0 = cas.viewProj * vec4f(posRelCam, 1.0);
    let fade = shadowCascadeShare(cas, c0.xyz);
    if (fade <= 0.0) { continue; }
    let l = cas.lightDir.xyz;
    let NoL = dot(n, l);
    var tap = 1.0;   // back faces are dark through the BRDF, as in shadowSampleCascade
    if (NoL > 0.0) {
      let texelMax = max(cas.params.x, cas.params.w);
      let sinT = sqrt(saturate(1.0 - NoL * NoL));
      let po = posRelCam + n * (texelMax * shadowU.settings.y * sinT) + l * (texelMax * 0.5);
      let c = cas.viewProj * vec4f(po, 1.0);
      let uv = vec2f(c.x * 0.5 + 0.5, 0.5 - c.y * 0.5);
      tap = textureSampleCompareLevel(shadowCascades, shadowCompare, uv, i32(cas.axisU.w), c.z - 0.75 * texelMax / cas.params.y);
    }
    lit += left * fade * tap;
    left *= 1.0 - fade;
    if (left <= 0.0) { break; }
  }
  return lit + left;
}
`;

/** Not every device filters 32-bit float textures: what lives in one is read through this. */
export const LOAD_LINEAR_WGSL = /* wgsl */ `
/// Bilinear lookup in level 0 of a texture that no sampler may filter, clamped at its edges.
fn loadLinear(t: texture_2d<f32>, uv: vec2f) -> vec4f {
  let last = vec2i(textureDimensions(t)) - 1;
  let st = uv * vec2f(last + 1) - 0.5;
  let f = fract(st);
  let a = clamp(vec2i(floor(st)), vec2i(0), last);
  let b = clamp(vec2i(floor(st)) + 1, vec2i(0), last);
  return mix(
    mix(textureLoad(t, a, 0), textureLoad(t, vec2i(b.x, a.y), 0), f.x),
    mix(textureLoad(t, vec2i(a.x, b.y), 0), textureLoad(t, b, 0), f.x),
    f.y);
}
`;

export const CLOUD_SHADOW_WGSL = /* wgsl */ `
#include "frame"
#include "load_linear"
#include "atmosphere_common"
// Requires the including module to declare (see sceneBindings 'cloudShadow'):
//   cloudShadowMapTex: texture_2d<f32>     ('clouds.shadowMap')
//   cloudCoverageMapTex: texture_2d<f32>   ('clouds.coverageMap')

/// cloudFarLight at a camera-relative point 'pos' of body 'bodyIndex', for a light in any direction ('mu' = its zenith cosine, at least 0.05;
/// 'r' = the point's distance from the body's centre): by the coverage map, where the light crosses the layer's middle height.
fn cloudFarAt(pos: vec3f, bodyIndex: i32, r: f32, mu: f32, lightDir: vec3f) -> vec2f {
  if (i32(frame.cloudFar.x) != bodyIndex || r >= frame.cloudFar.y) { return vec2f(1.0); }
  let rel = pos - frame.bodies[bodyIndex].center.xyz;
  let bq = dot(rel, lightDir);
  let t = -bq + sqrt(max(bq * bq - (r * r - frame.cloudFar.y * frame.cloudFar.y), 0.0));
  let d = normalize(rootToFixed(u32(bodyIndex), rel + lightDir * t));
  let uv = vec2f(fract(atan2(d.y, d.x) / TWO_PI + 0.5), acos(clamp(d.z, -1.0, 1.0)) / PI);
  let light = cloudFarLight(textureSampleLevel(cloudCoverageMapTex, linearClamp, uv, 0.0).r, mu);
  // (Ground as high as the clouds stands out of their shadow, over the same altitudes as the air does.)
  return mix(vec2f(1.0), light, saturate((frame.cloudFar.y - r) / 600.0));
}

/// What the clouds leave of the sun's illuminance at a camera-relative point 'pos' of body 'bodyIndex' ('up'
/// = local vertical there, 'r' = its distance from the body centre): x = the share that arrives in the
/// direct beam, y = the share that arrives at all (the beam plus what the cloud passes on diffusely). y - x
/// is light from the cloud base: white and not directional. The near map around the camera, the coverage
/// map beyond it. The near map is depth-resolved: a receiver above the cloud is not shadowed by it, one
/// inside it by the part above it only. Exactly (1, 1) with the default resources and parameters.
/// 'clouds.shadowMap': r = optical depth of the whole layer as the ground sees it (beam + diffuse), g =
/// where the cloud begins on the sun side, b = mean extinction behind that point, a = optical depth of the
/// direct beam alone divided by r (1 and more; a texel below 1, the default's 0 included, counts as 1: a
/// map that does not tell beam from diffuse casts its whole shadow in the beam).
fn cloudLight(pos: vec3f, bodyIndex: i32, up: vec3f, r: f32, sunDir: vec3f) -> vec2f {
  let muS = max(dot(up, sunDir), 0.05);
  let far = cloudFarAt(pos, bodyIndex, r, muS, sunDir);
  let he = frame.cloudNear0.w;
  if (he > 0.0 && i32(frame.cloudNear1.w) == bodyIndex) {
    let rel = pos - frame.cloudNear0.xyz;
    let q = vec2f(dot(rel, frame.cloudNear1.xyz), dot(rel, frame.cloudNear2.xyz)) / he;
    let edge = 1.0 - max(abs(q.x), abs(q.y));
    if (edge > 0.0) {
      // The map's projection direction (unit, towards the sun) and the receiver's place along it.
      let s = dot(rel, cross(frame.cloudNear1.xyz, frame.cloudNear2.xyz));
      // r = optical depth of the whole layer on this line, g = where the cloud begins on the sun side
      // (distance along the projection direction from the map plane), b = mean extinction behind that point.
      let m = loadLinear(cloudShadowMapTex, q * 0.5 + 0.5);
      let tau = clamp((m.g - s) * m.b, 0.0, m.r) * frame.cloudNear2.w / muS;
      return mix(far, vec2f(exp(-tau * max(m.a, 1.0)), exp(-tau)), saturate(edge * 8.0));
    }
  }
  return far;
}
/// The beam's share, 0..1, of what the clouds pass of a light in any direction (arguments as for cloudFarAt).
fn cloudBeamShare(pos: vec3f, bodyIndex: i32, r: f32, mu: f32, lightDir: vec3f) -> f32 {
  let light = cloudFarAt(pos, bodyIndex, r, mu, lightDir);
  return light.x / max(light.y, 1e-4);
}

/// Share of the sun's illuminance that reaches the point at all, beam and diffuse together (cloudLight().y):
/// for a shader that lights with one factor on the sun. One that separates the two uses cloudLight.
fn cloudShadow(pos: vec3f, bodyIndex: i32, up: vec3f, r: f32, sunDir: vec3f) -> f32 {
  return cloudLight(pos, bodyIndex, up, r, sunDir).y;
}
`;

export const TRANSPARENCY_WGSL = /* wgsl */ `
#include "frame"
#include "load_linear"
#include "atmosphere_common"
// Requires the including module to declare (see sceneBindings 'transparency'):
//   aerialPerspectiveTex: texture_3d<f32>   ('atmosphere.aerialPerspective')
//   cloudsScreenTex: texture_2d<f32>        ('clouds.screen')
//   cloudsDepthTex: texture_2d<f32>         ('clouds.depth')
//   aerialTransmittanceTex: texture_3d<f32> ('atmosphere.aerialTransmittance')
//   shellScatterTex: texture_2d<f32>        ('atmosphere.shellScatter')

/// Mandatory for everything drawn in drawTransparent. 'uv' = screen UV of the fragment, 'distance' = metres
/// from the eye, 'colour' = pre-exposed PREMULTIPLIED radiance, 'alpha' = opacity. Adds the in-scatter in
/// front of the fragment, applies the transmittance up to it, and attenuates the fragment by the
/// transmittance of the cloud in front of the pixel in proportion to how far into the cloud's span it lies
/// ('clouds.depth': r = begin, g = end): untouched in front of the cloud, fully attenuated behind it.
/// The transmittance is per channel where the atmosphere publishes 'atmosphere.aerialTransmittance' (its
/// alpha is 1 then; request atmosphere-clouds-4: smoke and plumes redden with distance as the ground behind
/// them does), else the mean transmittance of 'atmosphere.aerialPerspective'.a in all three.
/// Exactly neutral with the default resources.
fn applyAtmosphere(uv: vec2f, distance: f32, colour: vec3f, alpha: f32) -> vec4f {
  let slice = aerialDistanceToSlice(distance);
  let ap = textureSampleLevel(aerialPerspectiveTex, linearClamp, vec3f(uv, slice / AERIAL_SLICES), 0.0);
  let nearFade = saturate(slice * 2.0);
  let apT = textureSampleLevel(aerialTransmittanceTex, linearClamp, vec3f(uv, slice / AERIAL_SLICES), 0.0);
  let trans = vec3f(1.0) + (select(vec3f(ap.a), apT.rgb, apT.a > 0.5) - 1.0) * nearFade;
  let c = colour * trans + ap.rgb * (nearFade * frame.exposure.x * alpha);
  let span = loadLinear(cloudsDepthTex, uv).rg;
  let cloudTrans = textureSampleLevel(cloudsScreenTex, linearClamp, uv, 0.0).a;
  // (A span of no depth, or a publisher that wrote the begin alone, is a step at the begin.)
  let behind = smoothstep(span.r, max(span.g, span.r * 1.0001), distance);
  let k = 1.0 + (cloudTrans - 1.0) * behind;
  return vec4f(c * k, alpha * k);
}

/// The shell's in-scatter along this pixel's whole ray, for a transparent drawn BEHIND a body's limb beyond the aerial
/// volume's range ('atmosphere.shellScatter'; 'pixel' = the fragment's position.xy): rgb
/// pre-exposed, a = 1 where the ray crosses a shell. Published only while the camera is outside every shell the
/// atmosphere draws; (0, 0, 0, 0) everywhere else and with the default resources. The blend's source is then
/// alpha x (T x colour + S), T the core's farShellTransmittance (a chunk of its own), S this rgb where T < 1.
fn shellScatterAt(pixel: vec2f) -> vec4f {
  let size = vec2i(textureDimensions(shellScatterTex));
  return textureLoad(shellScatterTex, clamp(vec2i(pixel), vec2i(0), size - vec2i(1)), 0);
}
`;

export const UPSAMPLE_WGSL = /* wgsl */ `
#include "frame"
/// Depth-aware 4-tap upsample of a half-resolution target ('src', same size as 'scene.depthHalf') to a
/// full-resolution pixel with reversed-Z depth 'fullDepth' at 'uv'. Bilinear weights are multiplied by the
/// similarity of view distance; 'useNearest' selects which half-res depth the source was computed against
/// (false: depthHalf.r, the farthest sample of each 2 x 2 block - what a volume marched to; true: .g, the
/// nearest). Falls back to the closest-depth tap at silhouettes.
fn upsampleDepthAware(src: texture_2d<f32>, depthHalf: texture_2d<f32>, uv: vec2f, fullDepth: f32, useNearest: bool) -> vec4f {
  let size = vec2i(textureDimensions(src));
  let st = uv * vec2f(size) - 0.5;
  let base = floor(st);
  let f = st - base;
  let zFull = viewZFromDepth(fullDepth);
  var sum = vec4f(0.0);
  var wsum = 0.0;
  var best = vec4f(0.0);
  var bestDiff = 3.0e38;
  for (var k = 0; k < 4; k++) {
    let o = vec2i(k & 1, k >> 1);
    let ip = clamp(vec2i(base) + o, vec2i(0), size - 1);
    let dh = textureLoad(depthHalf, ip, 0).rg;
    let z = viewZFromDepth(select(dh.r, dh.g, useNearest));
    let diff = min(abs(z - zFull) / max(min(z, zFull), 1e-3), 1000.0);
    let bil = select(1.0 - f.x, f.x, o.x == 1) * select(1.0 - f.y, f.y, o.y == 1);
    let w = (bil + 0.01) / (1.0 + diff * 200.0) * step(diff, 0.25);
    let v = textureLoad(src, ip, 0);
    sum += v * w;
    wsum += w;
    if (diff < bestDiff) { bestDiff = diff; best = v; }
  }
  if (wsum < 1e-4) { return best; }
  return sum / wsum;
}
`;

/**
 * The unified per-pixel atmosphere march (half resolution) and its composite into the HDR target.
 *
 * March: one ray per half-resolution pixel through every atmosphere body it crosses (up to two), from the
 * eye to the farthest scene depth of its 2 x 2 block. The state of the path is also recorded at the cloud
 * depth of the pixel and at the nearest depth of the block, so the pass yields two complete candidates:
 *   far  = everything behind the farthest surface of the block,
 *   near = everything behind its nearest surface,
 * each as (add, mul) with  final = add + mul x scene.  Clouds are folded in here:
 *   add = inscatterFront + T_toCloud L_cloud + T_cloud inscatterBack,   mul = T_cloud T_total.
 *
 * Composite: per full-resolution pixel, each of the four surrounding half-resolution texels gives its two
 * candidates; the value at the pixel's own depth is interpolated between them, the taps are blended with
 * bilinear x depth-agreement weights (nearest-depth fallback), and one dual-source blend writes
 * add + mul x destination. Where no depth edge is near, the far candidates come through a cubic filter instead (atmoSharp).
 */
import { ATMO_UNIFORM_WGSL } from '../uniforms';
import { OVERHEAD_WGSL } from './overhead';

/** What the air under clouds scatters towards the eye. */
export const CLOUDED_SOURCE_WGSL = /* wgsl */ `
/// ... at a point, given its clear-sky source terms: the singly scattered sunlight is that of the light the cloud lets
/// through (beam and diffuse), and the multiply scattered light, which comes from the whole sky, keeps a floor and follows the same share.
fn atmoCloudedSource(direct: vec3f, multi: vec3f, passed: f32) -> vec3f {
  return direct * passed + multi * (0.3 + 0.7 * passed);
}
`;

/**
 * Chunk "atmosphere_cloud_shadow": needs `atmo`, `atmoShadowTex` (the MOMENT map of the cloud shadow pass:
 * r = optical depth of the direct beam along the sun line, g, b = r x mean and mean squared altitude of the
 * extinction, altitudes as fractions of the cloud shell, a = r x the depth that the diffuse light has to cross) and `atmoCoverageWide` (r = the mean
 * cover of a block of 8 x 8 texels of the coverage map, with mips: CloudSystem.buildCoverageWide)
 * declared by the includer.
 */
export const CLOUD_SHADOW_WGSL = /* wgsl */ `
${CLOUDED_SOURCE_WGSL}
/// What stands between a point and the sun: the optical depth that the near map gives for the beam and for the diffuse
/// light, that map's weight, and what clouds known by their cover alone leave beyond it.
struct AtmoCloudAbove { tau: f32, diffuse: f32, near: f32, far: vec2f }
/// 'pos' = camera-relative point of body 'bi', 'up' = local vertical there, r = its radius, muS = dot(up, sun
/// direction). Near the camera the moment map gives a depth-resolved answer along the sun line (the share of a
/// line's extinction that lies above the point's altitude; the three moments interpolate, so a lookup across a
/// cloud edge is a thinner cloud, not a ramp of unlike quantities); beyond it the coverage map at the point where
/// the sun ray crosses the middle of the low layer.
/// 'lod' = level of the moment map: 0 = its texels, higher = blurred (the penumbra far from the cloud, and
/// all that a few samples along a sight line can carry).
fn atmoCloudAbove(pos: vec3f, bi: u32, up: vec3f, r: f32, muS: f32, lod: f32) -> AtmoCloudAbove {
  var o = AtmoCloudAbove(0.0, 0.0, 0.0, vec2f(1.0));
  if (i32(bi) != atmo.bodies.z || r >= atmo.cloudShell.y) { return o; }
  let m = max(muS, 0.05);
  // The near map first: inside it (all but its outer eighth) the coverage map is not needed at all.
  let he = atmo.shadowOrigin.w;
  if (he > 0.0) {
    let rel = pos - atmo.shadowOrigin.xyz;
    // (The map is narrower along v than along u by shadowFilter.y.)
    let q = vec2f(dot(rel, atmo.shadowU.xyz), dot(rel, atmo.shadowV.xyz) / atmo.shadowFilter.y) / he;
    let edge = 1.0 - max(abs(q.x), abs(q.y));
    if (edge > 0.0) {
      let b = textureSampleLevel(atmoShadowTex, linearClamp, q * 0.5 + 0.5, lod);
      if (b.r > 1e-4) {
        let mean = b.g / b.r;
        let sd = sqrt(max(b.b / b.r - mean * mean, 1e-5));
        let hn = (r - atmo.cloudShell.x) / (atmo.cloudShell.y - atmo.cloudShell.x);
        // (The extinction of a line spread evenly over mean +- sqrt(3) sd; a small floor keeps a thin
        // layer from becoming a step.)
        let above = saturate(0.5 + (mean - hn) / (3.4641 * sd + 0.02)) * atmo.shadowV.w / m;
        o.tau = b.r * above;
        o.diffuse = b.a / b.r * above;
      }
      o.near = saturate(edge * 8.0);
      if (o.near >= 1.0) { return o; }
    }
  }
  if (r < atmo.far.x) {
    let sunDir = frame.bodies[bi].sunDir.xyz;
    let bq = r * muS;
    let t = -bq + sqrt(max(bq * bq + (atmo.far.x - r) * (atmo.far.x + r), 0.0));
    let dfix = normalize(rootToFixed(bi, up * r + sunDir * t));
    let uv = vec2f(fract(atan2(dfix.y, dfix.x) / TWO_PI + 0.5), acos(clamp(dfix.z, -1.0, 1.0)) / PI);
    // Points well below the layer are under all of it; inside the layer the term fades out towards the
    // layer radius instead of switching. (Read at the size of the pixel that asks: from far away one pixel
    // covers many texels of the map. The texture holds blocks of eight texels of the map and their mips: this
    // term only acts tens of kilometres from the camera and more.)
    let lod = max(log2(length(pos) * atmo.cloudMarch.w * atmo.noiseRot.w / (TWO_PI * frame.bodies[bi].center.w)) - 3.0, 0.0);
    let map = textureSampleLevel(atmoCoverageWide, linearClamp, uv, lod).r;
    o.far = mix(vec2f(1.0), cloudFarLight(map, m), saturate((atmo.far.x - r) / 600.0));
  }
  return o;
}

/// ... as one optical depth of the beam, along the sun line.
fn atmoCloudTauAt(pos: vec3f, bi: u32, up: vec3f, r: f32, muS: f32, lod: f32) -> f32 {
  let a = atmoCloudAbove(pos, bi, up, r, muS, lod);
  return mix(-log(max(a.far.x, 1e-6)), a.tau, a.near);
}

/// Share of the sun's illuminance that passes a cloud of optical depth tau along the sun line, in the beam and diffusely
/// together (two-stream, over the depth 'diffuse'; plus CLOUD_FILL). The ground under an overcast is dim, not black.
fn atmoCloudPass(tau: f32, diffuse: f32) -> f32 {
  let direct = exp(-tau);
  return min(direct + (1.0 - direct) * (1.0 / (1.0 + atmo.cloudLight.y * diffuse) + CLOUD_FILL), 1.0);
}

/// atmoCloudPass for the point at distance s along the path of 'ray' (camera ray d), which speaks for 'span' metres of it;
/// 1 for bodies without clouds.
fn atmoCloudPassOnRay(bi: u32, d: vec3f, ray: AtmoRay, s: f32, span: f32) -> f32 {
  if (i32(bi) != atmo.bodies.z) { return 1.0; }
  // (The map is read about as wide as that stretch is on it: one spot of kilometres would be a grain in the haze.)
  let across = span * vec2f(dot(d, atmo.shadowU.xyz), dot(d, atmo.shadowV.xyz) / max(atmo.shadowFilter.y, 1e-3));
  let lod = max(log2(max(0.35 * length(across) * atmo.shadowMap.z / max(atmo.shadowOrigin.w, 1.0), 1.0)), 2.5);
  let pos = d * (ray.t0 + s);
  let up = normalize(pos - frame.bodies[bi].center.xyz);
  let a = atmoCloudAbove(pos, bi, up, frame.bodies[bi].center.w + max(atmoRayAltitude(ray, s), 0.0), dot(up, frame.bodies[bi].sunDir.xyz), lod);
  return mix(a.far.y, atmoCloudPass(a.tau, a.diffuse), a.near);
}
`;

/** A texture of half the picture's size, enlarged without the loss of a bilinear filter. */
const SHARP_WGSL = /* wgsl */ `
/// The texture through a cubic filter (Catmull-Rom, five lookups), kept inside the range of the four texels around. Clouds come to the
/// picture through two half-size textures: a bilinear filter at each would take a third of their detail of four to eight pixels.
fn atmoSharp(tex: texture_2d<f32>, uv: vec2f) -> vec4f {
  let size = vec2f(textureDimensions(tex));
  let pos = uv * size;
  let c1 = floor(pos - 0.5) + 0.5;
  let f = pos - c1;
  let w0 = -0.5 * f * (1.0 - f) * (1.0 - f);
  let w3 = -0.5 * f * f * (1.0 - f);
  let w12 = 1.0 - w0 - w3;
  let w2 = f * (0.5 + f * (2.0 - 1.5 * f));
  let a = (c1 - 1.0) / size;
  let m = (c1 + w2 / w12) / size;
  let b = (c1 + 2.0) / size;
  let k = array<f32, 5>(w12.x * w0.y, w0.x * w12.y, w12.x * w12.y, w3.x * w12.y, w12.x * w3.y);
  let sum = textureSampleLevel(tex, linearClamp, vec2f(m.x, a.y), 0.0) * k[0]
          + textureSampleLevel(tex, linearClamp, vec2f(a.x, m.y), 0.0) * k[1]
          + textureSampleLevel(tex, linearClamp, m, 0.0) * k[2]
          + textureSampleLevel(tex, linearClamp, vec2f(b.x, m.y), 0.0) * k[3]
          + textureSampleLevel(tex, linearClamp, vec2f(m.x, b.y), 0.0) * k[4];
  let i = vec2i(c1);
  let last = vec2i(size) - 1;
  let q0 = textureLoad(tex, clamp(i, vec2i(0), last), 0);
  let q1 = textureLoad(tex, clamp(i + vec2i(1, 0), vec2i(0), last), 0);
  let q2 = textureLoad(tex, clamp(i + vec2i(0, 1), vec2i(0), last), 0);
  let q3 = textureLoad(tex, clamp(i + vec2i(1, 1), vec2i(0), last), 0);
  return clamp(sum / (k[0] + k[1] + k[2] + k[3] + k[4]), min(min(q0, q1), min(q2, q3)), max(max(q0, q1), max(q2, q3)));
}`;

/**
 * The march. Bindings (group 1): 0 = AtmoU, 1 = transmittance, 2 = multi-scattering (texture_2d_array),
 * 3 = cloud shadow map, 4 = coverage map for wide pixels, 5 = 'scene.depthHalf', 6 = cloud radiance / transmittance,
 * 7 = cloud geometry (begin, end, mean distance), 8 = 'scene.depth'.
 *
 * `fine` = false: the half-resolution march described above (four targets: far and near candidates).
 * `fine` = true: one ray per FULL-resolution pixel of the rectangle `atmo.tile` into two tile targets
 * (add, mul), to the pixel's own depth, with the buffers of the full-resolution cloud march read texel for
 * texel. Used while the shells in view fit into the tile (a planet seen from afar): there one
 * half-resolution texel spans hundreds of kilometres, more than the whole atmosphere is deep, and neither
 * the two-candidate interpolation nor a bilinear cloud lookup across the silhouette means anything.
 */
export function marchFsWgsl(fine: boolean): string {
  return /* wgsl */ `
#include "atmosphere_model"
${ATMO_UNIFORM_WGSL}
@group(1) @binding(0) var<uniform> atmo: AtmoU;
@group(1) @binding(1) var transLut: texture_2d_array<f32>;
@group(1) @binding(2) var msLut: texture_2d_array<f32>;
@group(1) @binding(3) var atmoShadowTex: texture_2d<f32>;
@group(1) @binding(4) var atmoCoverageWide: texture_2d<f32>;
@group(1) @binding(5) var depthHalfTex: texture_2d<f32>;
@group(1) @binding(6) var cloudTex: texture_2d<f32>;
@group(1) @binding(7) var cloudGeomTex: texture_2d<f32>;
@group(1) @binding(8) var sceneDepthTex: texture_depth_2d;
#include "atmosphere_cloud_shadow"
${OVERHEAD_WGSL}
/// Distance along the centre ray d of a 2 x 2 block that stands for the surface point of one of its pixels
/// (that pixel's own ray dp, distance tp). Near the camera the two rays are the same path and the distance
/// is kept. Far away half a block of lateral offset moves the end point by kilometres of altitude (a planet
/// seen from space: the centre ray would stop short of the ground, or run on below it), and what the path
/// collects depends on the altitude it ends at: there the point of EQUAL ALTITUDE on the centre ray is taken.
fn marchEquivalent(bi: u32, ray: AtmoRay, tp: f32, dp: vec3f) -> vec2f {
  let rayP = atmoRay(bi, dp);
  let sp = tp - rayP.t0;
  let sc = tp - ray.t0;
  // A surface point outside the shell on either ray: the atmosphere does not see the difference.
  if (rayP.len <= 0.0 || ray.len <= 0.0 || sp <= 0.0 || sc <= 0.0) { return vec2f(tp, 3.0e38); }
  let hp = atmoRayAltitude(rayP, sp);
  let w = smoothstep(50.0, 400.0, abs(atmoRayAltitude(ray, sc) - hp));
  if (w <= 0.0) { return vec2f(tp, hp); }
  // (Sphere-space distances along the ray of a body with a shape: divided by its m, they are metres.)
  let roots = atmoRaySphere(ray.r, ray.h - hp, ray.mu, frame.bodies[bi].center.w + hp) / ray.m;
  // The centre ray never reaches that altitude (a block across the limb): its lowest point stands in.
  var s = max(-ray.r * ray.mu, 0.0) / ray.m;
  if (roots.y >= roots.x) {
    s = roots.x;
    if (abs(roots.y - sc) < abs(roots.x - sc)) { s = roots.y; }
  }
  if (s <= 0.0) { return vec2f(tp, hp); }
  return vec2f(mix(tp, ray.t0 + s, w), hp);
}

/// Airglow: the light the upper atmosphere of the body in slot 'a' (body bi) emits along the eye ray d, up
/// to tEnd metres from the eye, in cd/m^2 (not pre-exposed). Each layer is optically thin and Gaussian in
/// altitude; its emission is integrated over the stretches of the ray that lie within three sigma of its
/// peak (eight samples each: the limb's brightening by the long tangent path follows from the geometry).
/// [0] = what lies before the ray's lowest point (from an eye above the layer, nothing but thin air in
/// between), [1] = what lies beyond it (behind the dense air the path crosses: the caller weights it with
/// the transmittance of the whole path, and the clouds in front of it hide it); w = the distance from the
/// eye at which that part begins.
fn atmoAirglow(bi: u32, a: i32, d: vec3f, tEnd: f32) -> array<vec4f, 2> {
  var out = array<vec4f, 2>(vec4f(0.0, 0.0, 0.0, 3.0e38), vec4f(0.0, 0.0, 0.0, 3.0e38));
  var geo = atmo.airglow0;
  var cols = array<vec3f, 2>(atmo.airglow0C0.rgb, atmo.airglow0C1.rgb);
  if (a == 1) {
    geo = atmo.airglow1;
    cols = array<vec3f, 2>(atmo.airglow1C0.rgb, atmo.airglow1C1.rgb);
  }
  if (geo.y <= 0.0 && geo.w <= 0.0) { return out; }
  let up = frame.bodies[bi].cameraUp.xyz;
  let r0 = frame.bodies[bi].cameraUp.w;
  let h0 = frame.bodies[bi].sunDir.w;
  let rb = frame.bodies[bi].center.w;
  let mu = atmoPreciseMu(d, up);
  let sLow = max(-r0 * mu, 0.0);
  for (var l = 0; l < 2; l++) {
    let alt = select(geo.x, geo.z, l == 1);
    let sig = select(geo.y, geo.w, l == 1);
    if (sig <= 0.0) { continue; }
    let hiR = alt + 3.0 * sig;
    let loR = max(alt - 3.0 * sig, 0.0);
    let outer = atmoRaySphere(r0, h0 - hiR, mu, rb + hiR);
    if (outer.y < outer.x || outer.y <= 0.0) { continue; }
    let inner = atmoRaySphere(r0, h0 - loR, mu, rb + loR);
    var iv = array<vec2f, 2>(outer, vec2f(1.0, -1.0));
    if (inner.y >= inner.x && inner.y > 0.0) {
      iv[0] = vec2f(outer.x, inner.x);
      iv[1] = vec2f(inner.y, outer.y);
    }
    for (var k = 0; k < 2; k++) {
      let s0 = max(iv[k].x, 0.0);
      let s1 = min(iv[k].y, tEnd);
      if (s1 <= s0) { continue; }
      let ds = (s1 - s0) / 8.0;
      var sum = 0.0;
      for (var j = 0; j < 8; j++) {
        let z = (altitudeAt(s0 + (f32(j) + 0.5) * ds, r0, h0, mu) - alt) / sig;
        sum += exp(-0.5 * z * z);
      }
      let e = cols[l] * (sum * ds);
      let part = select(1, 0, 0.5 * (s0 + s1) < sLow);
      out[part] = vec4f(out[part].rgb + e, min(out[part].w, s0));
    }
  }
  return out;
}

const HDR_SLACK = 8.0;

struct MarchOut {
  @location(0) addFar: vec4f,
  @location(1) mulFar: vec4f,
${
  fine
    ? ''
    : `  @location(2) addNear: vec4f,
  @location(3) mulNear: vec4f,`
}
}

${fine ? '' : SHARP_WGSL}
@fragment fn fs(in: FullscreenOut) -> MarchOut {
${
  fine
    ? `  // The full-resolution pixel of this tile texel, its own ray and its own depth.
  let tp = vec2i(in.position.xy);
  let pix = tp + vec2i(atmo.tile.xy);
  let ray = viewRay((vec2f(pix) + 0.5) * frame.renderSize.zw);
  let len = length(ray);
  let d = ray / len;
  let tFar = viewZFromDepth(textureLoad(sceneDepthTex, pix, 0)) * len;
  let tNear = tFar;
  let cloudSize = vec2i(textureDimensions(cloudGeomTex));
  let ctp = min(tp, cloudSize - 1);
  let cloud = textureLoad(cloudTex, ctp, 0);
  let cloudGeom = textureLoad(cloudGeomTex, ctp, 0).rgb;`
    : `  let pix = vec2i(in.position.xy);
  let dh = textureLoad(depthHalfTex, pix, 0).rg;
  let ray = viewRay(in.uv);
  let len = length(ray);
  let d = ray / len;
  var tFar = viewZFromDepth(dh.r) * len;
  var tNear = viewZFromDepth(dh.g) * len;
  var hNear = 3.0e38;   // altitude of the nearest surface point of the block above body 0 (when it is in its shell)
  let nearSpread = min(tFar - tNear, 0.25 * tNear);
  if (dh.r != dh.g && atmo.bodies.x >= 0) {
    // Which pixels of the block hold its nearest and its farthest depth, and what stands for them on this ray.
    let full = vec2i(textureDimensions(sceneDepthTex));
    var offNear = vec2i(0);
    var offFar = vec2i(0);
    for (var k = 0; k < 4; k++) {
      let o = vec2i(k & 1, k >> 1);
      let z = textureLoad(sceneDepthTex, min(pix * 2 + o, full - 1), 0);
      if (z == dh.g) { offNear = o; }
      if (z == dh.r) { offFar = o; }
    }
    let b0 = u32(atmo.bodies.x);
    let ray0 = atmoRay(b0, d);
    let rayNear = viewRay((vec2f(pix * 2 + offNear) + 0.5) * frame.renderSize.zw);
    let eqNear = marchEquivalent(b0, ray0, viewZFromDepth(dh.g) * length(rayNear), normalize(rayNear));
    tNear = eqNear.x;
    hNear = eqNear.y;
    if (dh.r > 0.0) {
      let rayFar = viewRay((vec2f(pix * 2 + offFar) + 0.5) * frame.renderSize.zw);
      tFar = max(marchEquivalent(b0, ray0, viewZFromDepth(dh.r) * length(rayFar), normalize(rayFar)).x, tNear);
    }
  }
  // The cloud buffers live on the unjittered pixel lattice: look them up where this (jittered) ray points.
  let uvCloud = in.uv - frame.jitter.xy * frame.renderSize.zw;
  let cloudSize = vec2i(textureDimensions(cloudGeomTex));
  let cloud = atmoSharp(cloudTex, uvCloud);
  // r = where the cloud begins along the ray, g = where it ends, b = its opacity-weighted mean distance:
  // read with the same four texels and weights as the radiance (over those that hold a cloud), so that
  // wherever the radiance has cloud there is a distance for it, and the far and the near candidate below
  // agree about it.
  let cst = uvCloud * vec2f(cloudSize) - 0.5;
  let cfr = cst - floor(cst);
  var geomSum = vec3f(0.0);
  var geomW = 0.0;
  for (var k = 0; k < 4; k++) {
    let o = vec2i(k & 1, k >> 1);
    let g = textureLoad(cloudGeomTex, clamp(vec2i(floor(cst)) + o, vec2i(0), cloudSize - 1), 0).rgb;
    let w = select(1.0 - cfr.x, cfr.x, o.x == 1) * select(1.0 - cfr.y, cfr.y, o.y == 1);
    if (g.b < 1.0e37) { geomSum += g * w; geomW += w; }
  }
  var cloudGeom = vec3f(3.0e38);
  if (geomW > 1e-4) { cloudGeom = geomSum / geomW; }`
}
  let tCloud = cloudGeom.b;
  let xi = blueNoise(vec2u(pix)).x;

  // Two points along the ray at which the path state is recorded, in order of distance.
  let cloudFirst = tCloud <= tNear;
  var evT = array<f32, 2>(min(tCloud, tNear), max(tCloud, tNear));
  var evL = array<vec3f, 2>(vec3f(0.0), vec3f(0.0));
  var evTr = array<vec3f, 2>(vec3f(1.0), vec3f(1.0));
  var evDone = array<bool, 2>(false, false);

  var L = vec3f(0.0);
  var T = vec3f(1.0);
  for (var a = 0; a < 2; a++) {
    let bix = atmo.bodies[a];
    if (bix < 0) { continue; }
    let bi = u32(bix);
    let ray = atmoRay(bi, d);
    // (The airglow in front of the ray's lowest point lies in front of every cloud and surface the path
    // meets in the dense air; the part beyond it is added behind them, after the march.)
    let glow = atmoAirglow(bi, a, d, tFar);
    for (var e = 0; e < 2; e++) {
      if (!evDone[e] && glow[0].w < 1.0e38 && evT[e] <= glow[0].w) { evL[e] = L; evTr[e] = T; evDone[e] = true; }
    }
    L += T * glow[0].rgb;
    // Path of this body in distances from its start: up to the scene surface.
    let sEnd = min(ray.len, tFar - ray.t0);
    if (sEnd <= 0.0) {
      for (var e = 0; e < 2; e++) {
        if (!evDone[e] && glow[1].w < 1.0e38 && evT[e] <= glow[1].w) { evL[e] = L; evTr[e] = T; evDone[e] = true; }
      }
      L += T * glow[1].rgb;
      continue;
    }
    for (var e = 0; e < 2; e++) {
      if (!evDone[e] && evT[e] <= ray.t0) { evL[e] = L; evTr[e] = T; evDone[e] = true; }
    }
    let n = max(i32(atmo.steps[a]), 4);
    let cosSun = dot(d, frame.bodies[bi].sunDir.xyz);
    let phase = vec2f(atmoPhaseR(cosSun), atmoPhaseM(cosSun, frame.bodies[bi].mie.w));
    var cdf = atmoBuildCdf(bi, ray, 0.0, sEnd);
    let othersA = atmoOtherVisibility(d * ray.t0, frame.bodies[bi].sunDir.xyz, bi);
    let othersB = atmoOtherVisibility(d * (ray.t0 + sEnd), frame.bodies[bi].sunDir.xyz, bi);
    let overhead = atmoOverhead(bi, d, ray, sEnd);
    var sPrev = 0.0;
    var kLo = 0;   // knot interval in which the current stratum begins
    for (var i = 0; i < n; i++) {
      let kHere = kLo;
      var sNext = sEnd;
      if (i < n - 1) {
        kLo = atmoCdfInterval(&cdf, f32(i + 1) / f32(n), kLo);
        sNext = atmoCdfAt(&cdf, f32(i + 1) / f32(n), kLo);
      }
      // The medium and the smooth part of the light are taken at the middle of the stratum: no noise in a
      // clear sky. Only the cloud shadow, which has edges, is looked up at a blue-noise position inside the
      // stratum (a different one for every sample: golden-ratio sequence), so shafts dither instead of band.
      let sm = atmoInvCdf(&cdf, (f32(i) + 0.5) / f32(n), kHere);
      let o = atmoSampleAt(transLut, msLut, bi, atmo.layers[a], d, ray, sm, phase, mix(othersA, othersB, sm / sEnd));
      var src = o.direct + o.multi;
      if (bix == atmo.bodies.z) {
        let sj = atmoInvCdf(&cdf, (f32(i) + fract(0.5 + (xi - 0.5) * frame.time.w + f32(i) * 0.61803398875)) / f32(n), kHere);
        src = atmoOverheadSource(overhead, bi, d, ray, sj, sNext - sPrev, sm, sEnd, o);
      }
      var segA = sPrev;
      for (var e = 0; e < 2; e++) {
        if (!evDone[e] && evT[e] - ray.t0 < sNext) {
          let cut = max(evT[e] - ray.t0, segA);
          let dtc = cut - segA;
          L += T * src * atmoSegment(o.ext, dtc);
          T *= exp(-o.ext * dtc);
          evL[e] = L;
          evTr[e] = T;
          evDone[e] = true;
          segA = cut;
        }
      }
      let dt = sNext - segA;
      L += T * src * atmoSegment(o.ext, dt);
      T *= exp(-o.ext * dt);
      sPrev = sNext;
    }
    for (var e = 0; e < 2; e++) {
      if (!evDone[e] && glow[1].w < 1.0e38 && evT[e] <= glow[1].w) { evL[e] = L; evTr[e] = T; evDone[e] = true; }
    }
    L += T * glow[1].rgb;
  }
  for (var e = 0; e < 2; e++) {
    if (!evDone[e]) { evL[e] = L; evTr[e] = T; }
  }

  let iCloud = select(1, 0, cloudFirst);
  let iNear = 1 - iCloud;
  let ex = frame.exposure.x;
  let cap = vec3f(HDR_MAX);

  // Far candidate: the whole path, with the cloud at its depth.
  let Lc = evL[iCloud];
  let Tc = evTr[iCloud];
  let mulFar = T * cloud.a;
  let addFar = (Lc + (L - Lc) * cloud.a) * ex + Tc * cloud.rgb;

  var o: MarchOut;
  // add + mul x HDR_MAX never exceeds HDR_MAX by more than HDR_SLACK: the blended result stays inside the
  // HDR range (the half-float target has steps of 32 at HDR_MAX, so the slack cannot even be stored). The
  // slack is there for the thinnest air: where 1 - mul is below float32 resolution a bound without it would
  // erase the glow of the upper atmosphere one colour channel at a time.
  o.mulFar = vec4f(saturate3(mulFar), 1.0);
  o.addFar = vec4f(min(writeHdr(addFar), max(cap * (vec3f(1.0) - o.mulFar.rgb), vec3f(HDR_SLACK))), 1.0);
${
  fine
    ? ''
    : `  // Near candidate: the path up to the nearest surface of the block; the cloud only if it lies in front of it.
  let Ln = evL[iNear];
  let Tn = evTr[iNear];
  // Is the nearest surface behind the cloud? By distance: it lies beyond where the cloud ends (with a
  // margin for the cloud having been marched along a ray half a pixel away: half the depth range of the
  // block). Where altitude decides it outright it does: a surface under the layer is behind every cloud
  // seen from above the layer, and in front of every cloud seen from under it.
  var behind = saturate((tNear + 0.5 * nearSpread - cloudGeom.r) / max(cloudGeom.g - cloudGeom.r, 1.0));
  // From anywhere above the cloud base: a cloud that begins nearer than the surface is in front of it (the
  // ray is under the base before it reaches the surface). Without this, a cloud end interpolated from a
  // neighbouring texel whose surface lies further away would put part of the cloud behind this one: the
  // near and the far candidate would then disagree, and the rows of a block with them.
  if (atmo.bodies.z >= 0 && atmo.bodies.z == atmo.bodies.x && hNear < atmo.cloudShell.z) {
    let h0 = frame.bodies[u32(atmo.bodies.x)].sunDir.w;
    if (h0 < atmo.cloudShell.z) { behind = 0.0; } else if (cloudGeom.r < tNear) { behind = 1.0; }
  }
  let Lcn = min(Lc, Ln);
  let Tcn = max(Tc, Tn);
  let mulNear = Tn * (1.0 + (cloud.a - 1.0) * behind);
  let addNear = mix(Ln * ex, (Lcn + (Ln - Lcn) * cloud.a) * ex + Tcn * cloud.rgb, behind);

  o.mulNear = vec4f(saturate3(mulNear), 1.0);
  o.addNear = vec4f(min(writeHdr(addNear), max(cap * (vec3f(1.0) - o.mulNear.rgb), vec3f(HDR_SLACK))), 1.0);`
}
  return o;
}
`;
}

/**
 * The composite's draws: 'dual' = one draw with dual-source blending, 'mul' / 'add' = the two draws of the fallback,
 * 'scatter' = the shell's in-scatter for the transparents behind it ('atmosphere.shellScatter'):
 * the same `add` into a target of its own, with a = 1 where the composite changes the pixel (its
 * transmittance under 1 or its in-scatter over 0: for a camera outside the shell, where the pixel's ray crosses it).
 */
export type CompositeMode = 'dual' | 'mul' | 'add' | 'scatter';

function compositeOutWgsl(mode: CompositeMode): string {
  if (mode === 'scatter') {
    return /* wgsl */ `struct CompositeOut { @location(0) scatter: vec4f }
fn pack(add: vec3f, mul: vec3f) -> CompositeOut {
  let crosses = min(mul.r, min(mul.g, mul.b)) < 1.0 || max(add.r, max(add.g, add.b)) > 0.0;
  return CompositeOut(vec4f(add, select(0.0, 1.0, crosses)));
}`;
  }
  return mode === 'dual'
    ? /* wgsl */ `struct CompositeOut {
  @location(0) @blend_src(0) add: vec4f,
  @location(0) @blend_src(1) mul: vec4f,
}
fn pack(add: vec3f, mul: vec3f) -> CompositeOut { return CompositeOut(vec4f(add, 1.0), vec4f(mul, 1.0)); }`
    : /* wgsl */ `struct CompositeOut { @location(0) color: vec4f }
fn pack(add: vec3f, mul: vec3f) -> CompositeOut { return CompositeOut(vec4f(${mode === 'mul' ? 'mul' : 'add'}, 1.0)); }`;
}

/**
 * Composite of the full-resolution tile march: the tile texel of the pixel, as it is. Bindings (group 1):
 * 0 = AtmoU, 1 = add, 2 = mul (tile targets). `mode` as for compositeFsWgsl.
 */
export function compositeFineFsWgsl(mode: CompositeMode): string {
  return /* wgsl */ `${mode === 'dual' ? 'enable dual_source_blending;' : ''}
#include "frame"
#include "fullscreen"
${ATMO_UNIFORM_WGSL}
@group(1) @binding(0) var<uniform> atmo: AtmoU;
@group(1) @binding(1) var addTex: texture_2d<f32>;
@group(1) @binding(2) var mulTex: texture_2d<f32>;
${compositeOutWgsl(mode)}

@fragment fn fs(in: FullscreenOut) -> CompositeOut {
  let tp = vec2i(in.position.xy) - vec2i(atmo.tile.xy);
  return pack(textureLoad(addTex, tp, 0).rgb, textureLoad(mulTex, tp, 0).rgb);
}
`;
}

/**
 * Composite fragment shader. Bindings (group 1): 0..3 = addFar, mulFar, addNear, mulNear (half res),
 * 4 = 'scene.depthHalf', 5 = 'scene.depth', 6 = AtmoU. `mode`: 'dual' = one draw with dual-source blending,
 * 'mul' / 'add' = the two draws of the fallback, 'scatter' = the shell's in-scatter (CompositeMode).
 */
export function compositeFsWgsl(mode: CompositeMode): string {
  const out = compositeOutWgsl(mode);
  return /* wgsl */ `${mode === 'dual' ? 'enable dual_source_blending;' : ''}
#include "frame"
#include "fullscreen"
${ATMO_UNIFORM_WGSL}
@group(1) @binding(0) var addFarTex: texture_2d<f32>;
@group(1) @binding(1) var mulFarTex: texture_2d<f32>;
@group(1) @binding(2) var addNearTex: texture_2d<f32>;
@group(1) @binding(3) var mulNearTex: texture_2d<f32>;
@group(1) @binding(4) var depthHalfTex: texture_2d<f32>;
@group(1) @binding(5) var sceneDepthTex: texture_depth_2d;
@group(1) @binding(6) var<uniform> atmo: AtmoU;
${out}
${SHARP_WGSL}
/// The bilinear weight of the k-th of four texels around a point.
fn compositeShare(fr: vec2f, k: i32) -> f32 { return select(1.0 - fr.x, fr.x, (k & 1) == 1) * select(1.0 - fr.y, fr.y, k > 1); }

@fragment fn fs(in: FullscreenOut) -> CompositeOut {
  let pix = vec2i(in.position.xy);
  let own = textureLoad(sceneDepthTex, pix, 0);
  let zFull = viewZFromDepth(own);
  let size = vec2i(textureDimensions(addFarTex));
  let st = in.uv * vec2f(size) - 0.5;
  let base = floor(st);
  let fr = st - base;
  // The depths the four surrounding texels were marched to, and how far the pixel's own depth is from
  // each: zero at either depth of a texel, growing with the gap in between (a third surface inside the
  // block) and outside the bracket.
  var depths: array<vec2f, 4>;
  var diffs: array<f32, 4>;
  var uniformDepth = true;
  var smoothHere = true;
  var plane = 0.0;   // the depth here of the plane through the four (stored depths are linear over the screen on a plane)
  for (var k = 0; k < 4; k++) {
    let ip = clamp(vec2i(base) + vec2i(k & 1, k >> 1), vec2i(0), size - 1);
    let dh = textureLoad(depthHalfTex, ip, 0).rg;
    depths[k] = dh;
    let zF = viewZFromDepth(dh.r);
    let zN = viewZFromDepth(dh.g);
    let below = max(zN - zFull, 0.0);
    let above = max(zFull - zF, 0.0);
    let inside = min(max(zFull - zN, 0.0), max(zF - zFull, 0.0));
    diffs[k] = min((below + above + inside) / max(min(zFull, zF), 1e-3), 1000.0);
    uniformDepth = uniformDepth && dh.r == dh.g && diffs[k] < 2.0e-4;
    smoothHere = smoothHere && dh.r > 0.0 && zF - zN < 0.05 * zN;
    plane += 0.5 * (dh.r + dh.g) * compositeShare(fr, k);
  }
  // (A smooth surface that runs away from the eye is no edge, though its depth changes with every row: water towards the
  // horizon would show the clouds before it in doubled rows. It is curved, so by the square: a third of a percent is
  // nothing, a twentieth is an edge. Where it ends, the sky behind is no part of it.)
  let off = abs(plane - own) / max(own, 1e-12);
  let bend = 60.0 * off * off;
  // Most of the frame: sky, and surfaces without a depth edge nearby. The four texels agree with the pixel, or lie with it on
  // one smooth surface (a planet seen from orbit): the weights below come to bilinear ones, and the cubic filter keeps more of
  // the detail. (Not at the outline of a mountain: the clouds behind it are not its own.)
  if (uniformDepth || (smoothHere && bend < 1.0e-5)) {
    return pack(atmoSharp(addFarTex, in.uv).rgb, atmoSharp(mulFarTex, in.uv).rgb);
  }
  // (Nor is a horizon an edge that an eye over the bases of the clouds sees: what it sees there are the clouds before it.)
  let horizon = select(3.0e38, sqrt(2.0 * atmo.cloudShell.x * atmo.cloudShell.z), atmo.cloudShell.z > 0.0);
  var sumA = vec3f(0.0);
  var sumM = vec3f(0.0);
  var wsum = 0.0;
  var bestA = vec3f(0.0);
  var bestM = vec3f(1.0);
  var bestDiff = 3.0e38;
  for (var k = 0; k < 4; k++) {
    let o = vec2i(k & 1, k >> 1);
    let ip = clamp(vec2i(base) + o, vec2i(0), size - 1);
    let dh = depths[k];
    let zF = viewZFromDepth(dh.r);
    let zN = viewZFromDepth(dh.g);
    var a = textureLoad(addFarTex, ip, 0).rgb;
    var m = textureLoad(mulFarTex, ip, 0).rgb;
    let diff = select(diffs[k], min(diffs[k], bend), dh.r > 0.0) * (1.0 - smoothstep(0.5, 0.7, min(zFull, zN) / horizon));
    if (dh.r != dh.g) {
      // Interpolate between the texel's near and far candidates at the pixel's own depth.
      let w = saturate((zFull - zN) / max(zF - zN, 1e-6 * zN));
      if (w < 1.0) {
        a = mix(textureLoad(addNearTex, ip, 0).rgb, a, w);
        m = mix(textureLoad(mulNearTex, ip, 0).rgb, m, w);
      }
    }
    let weight = (compositeShare(fr, k) + 0.01) / (1.0 + diff * 200.0) * step(diff, 0.25);
    sumA += a * weight;
    sumM += m * weight;
    wsum += weight;
    if (diff < bestDiff) { bestDiff = diff; bestA = a; bestM = m; }
  }
  if (wsum < 1e-4) { return pack(bestA, bestM); }
  return pack(sumA / wsum, sumM / wsum);
}
`;
}

/** 'src1' (the second blend source of dual-source blending) is newer than the installed WebGPU typings. */
const SRC1 = 'src1' as GPUBlendFactor;

/** Blend states of the composite draws: destination = add + mul x destination; destination alpha is kept. */
export const COMPOSITE_BLEND: Record<'dual' | 'mul' | 'add', GPUBlendState> = {
  dual: { color: { srcFactor: 'one', dstFactor: SRC1, operation: 'add' }, alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' } },
  mul: { color: { srcFactor: 'zero', dstFactor: 'src', operation: 'add' }, alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' } },
  add: { color: { srcFactor: 'one', dstFactor: 'one', operation: 'add' }, alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' } },
};

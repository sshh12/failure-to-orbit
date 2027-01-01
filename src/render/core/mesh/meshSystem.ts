/**
 * Mesh system for every render package: ModelData upload, PBR materials (incl. anisotropy and clearcoat
 * into RT4), instanced draws into the G-buffer and the sun shadow cascades with camera-relative
 * per-instance transforms (current + previous), per-instance parameters, LOD pick by projected size with
 * dithered cross-fade, Kaplanyan specular AA, and the body-fixed / moving caster split.
 *
 * What stands keeps its instances on the card (stands.ts); the same shaders draw both.
 *
 * Bind groups of the G-buffer pipeline: 0 frame, 1 batch (instances, places, what is drawn), 2 material.
 * Bind groups of the shadow pipeline:   0 frame, 1 core shadow pass (cascade matrix), 2 batch.
 */
import { blackbodyRadiance } from './blackbody';
import { MATERIAL_ID, OCEAN_WETNESS_SLOTS, RENDER_FORMATS, type FrameContext, type MeshData, type ModelData, type PbrMaterialDef, type ShadowCascadeView, type SharedResources } from '@/core/contracts/render';
import { quat, v3, type Mat4, type Quat, type Vec3, type Vec3Tuple } from '@/core/math';
import { frustumTangents, lensShiftOf } from '../frame/math';
import type { CoreShaderLibrary, Tracked } from '../shaders/library';
import { heldInTurn } from '../shadows/cascadeMath';
import { createBufferChecked, f32ToF16 } from '../util/gpu';
import { instanceRows } from './instanceRows';
import { createStandBatch, type StandBatch } from './stands';
import type { TextureUploadFrame, TextureUploadStats } from './textureLoads';
import type { ProceduralTexture, TextureManager, TextureRef } from './textures';

export const INSTANCE_FLOATS = 36;
/** Default LOD switch sizes: LOD 1 below 220 px projected diameter, LOD 2 below 60 px, ... */
export const DEFAULT_LOD_PIXELS: readonly number[] = [220, 60, 16];
/** Half-width of the dithered LOD cross-fade band, as a fraction of the switch size. */
export const LOD_FADE_BAND = 0.15;

export const SHADOW_PASS_WGSL = /* wgsl */ `
// Group 1 of every drawShadow pipeline; the core binds it before calling the hooks.
struct ShadowPassUniforms {
  viewProj: mat4x4f,   // camera-relative ROOT axes -> shadow clip of the cascade being rendered
  params: vec4f,       // x = texel size along u (m; the coarser axis), y = depth range (m), z = array layer, w = 1 when re-rendered every frame
}
@group(1) @binding(0) var<uniform> shadowPass: ShadowPassUniforms;
`;

/**
 * Alpha test shared by the G-buffer and the cut-out shadow shader. Near (a texel
 * covers a pixel or more) the cut is at `cutoff`, dithered by half the alpha's screen-space gradient so that
 * the TAA anti-aliases the edge. Far (several texels per pixel, coarse mips) the mip-averaged alpha is the
 * share of the surface that is solid, and a fixed cut would make a 70 % open grating vanish (its average
 * alpha falls under the cutoff) or close up: there the test becomes stochastic (keep with probability alpha),
 * which the TAA and the shadow filter turn into the right partial coverage.
 */
const CUTOUT_WGSL = /* wgsl */ `
fn cutoutFootprint(uv: vec2f, size: vec2f) -> f32 {
  return max(length(dpdx(uv * size)), length(dpdy(uv * size)));
}
fn cutoutThreshold(cutoff: f32, alphaWidth: f32, texelsPerPixel: f32, noise: f32) -> f32 {
  return mix(cutoff - (noise - 0.5) * alphaWidth, noise, smoothstep(1.0, 4.0, texelsPerPixel));
}
`;

/** Numbers of a place: the rows of a 3x4 transform now, and those of the frame before. */
export const PLACE_FLOATS = 24;
/** Where an instance holds the number of its place. */
export const INSTANCE_PLACE = 28;

/** The instances of a batch in bind group `group`: `placed` says where one is. */
const instanceWgsl = (group: number): string => /* wgsl */ `
struct MeshInstance {
  m0: vec4f, m1: vec4f, m2: vec4f,   // rows of the 3x4 transform local -> the axes of its place
  p0: vec4f, p1: vec4f, p2: vec4f,   // the same for the previous frame
  params: vec4f,                     // temperature (K), soot, frost, wetness
  params2: vec4f,                    // number of its place, unused, emissive scale, share of the sky's light
  tint: vec4f,                       // rgb the paint is multiplied by, a = how much of it (0 = the material as it is)
}
/// A place -> camera-relative (ROOT axes) now, and relative to the PREVIOUS eye in the frame before. Place 0 is the eye's own.
struct MeshPlace { m0: vec4f, m1: vec4f, m2: vec4f, p0: vec4f, p1: vec4f, p2: vec4f }
/// One that a draw takes: its dither fade (1 = solid) is negative for the inverted pattern.
struct MeshDrawn { instance: u32, fade: f32 }
@group(${group}) @binding(0) var<storage, read> instances: array<MeshInstance>;
@group(${group}) @binding(3) var<storage, read> places: array<MeshPlace>;
@group(${group}) @binding(4) var<storage, read> drawn: array<MeshDrawn>;
fn rowIn(o: vec4f, m0: vec4f, m1: vec4f, m2: vec4f) -> vec4f { return o.x * m0 + o.y * m1 + o.z * m2 + vec4f(0.0, 0.0, 0.0, o.w); }
fn placedNow(i: u32) -> array<vec4f, 3> {
  let I = instances[i];
  let P = places[u32(I.params2.x)];
  return array<vec4f, 3>(rowIn(P.m0, I.m0, I.m1, I.m2), rowIn(P.m1, I.m0, I.m1, I.m2), rowIn(P.m2, I.m0, I.m1, I.m2));
}
fn placedBefore(i: u32) -> array<vec4f, 3> {
  let I = instances[i];
  let P = places[u32(I.params2.x)];
  return array<vec4f, 3>(rowIn(P.p0, I.p0, I.p1, I.p2), rowIn(P.p1, I.p0, I.p1, I.p2), rowIn(P.p2, I.p0, I.p1, I.p2));
}
fn instancePos(m: array<vec4f, 3>, p: vec3f) -> vec3f {
  return vec3f(dot(m[0].xyz, p) + m[0].w, dot(m[1].xyz, p) + m[1].w, dot(m[2].xyz, p) + m[2].w);
}
`;

const GBUFFER_SHADER = /* wgsl */ `
#include "frame"
#include "noise"
#include "gbuffer"
${instanceWgsl(1)}
${CUTOUT_WGSL}
@group(1) @binding(1) var blackbodyLut: texture_2d<f32>;
// 'ocean.wetness' (src/core/contracts/render.ts): the water at the vessels that float or are entering it.
struct OceanVesselWater { plane: vec4f, normal: vec4f, params: vec4f }
struct OceanWetness { count: vec4u, vessels: array<OceanVesselWater, ${OCEAN_WETNESS_SLOTS}> }
@group(1) @binding(2) var<uniform> oceanWetness: OceanWetness;
struct Material {
  baseColor: vec4f,   // rgb, a = metallic
  params: vec4f,      // roughness, shading id, material parameter, anisotropy
  emissive: vec4f,    // rgb cd/m^2, a = clearcoat
  misc: vec4f,        // clearcoat roughness, shadow softness (m; terrain and regolith), uv scale
  cutout: vec4f,      // x = alpha cutoff (0 = opaque), y = 1: a mark laid over a face (PbrMaterialDef.laid), zw unused
}
@group(2) @binding(0) var<uniform> material: Material;
@group(2) @binding(1) var baseColorTex: texture_2d<f32>;
@group(2) @binding(2) var normalTex: texture_2d<f32>;
@group(2) @binding(3) var ormTex: texture_2d<f32>;
@group(2) @binding(4) var emissiveTex: texture_2d<f32>;

struct VIn {
  @location(0) pos: vec3f,
  @location(1) normal: vec3f,
  @location(2) tangent: vec4f,
  @location(3) uv: vec2f,
  @location(4) masks: vec4f,
  @builtin(instance_index) inst: u32,
}
struct VOut {
  @builtin(position) clip: vec4f,
  @location(0) n: vec3f,
  @location(1) t: vec4f,
  @location(2) uv: vec2f,
  @location(3) masks: vec4f,
  @location(4) currClip: vec4f,
  @location(5) prevClip: vec4f,
  @location(6) @interpolate(flat) inst: u32,
  @location(9) @interpolate(flat) fade: f32,
  @location(7) pos: vec3f,           // camera-relative position (ROOT axes, m)
  @location(8) share: vec2f,         // of a mark: how far from its middle, along and across, in halves of its size
}

// ---- a mark, nowhere finer than a pixel on the screen. A line that covers the middle of a pixel in one jittered frame of
// three is dots to the resolve, however bright: as a strip a pixel wide, as much fainter, it is in every frame.
/// A little over a pixel: between two strips of exactly one a rounding would leave a gap.
const MARK_PIXEL = 1.05;
fn markClip(m: array<vec4f, 3>, v: vec3f, w: f32) -> vec4f {
  return frame.viewProj * vec4f(dot(m[0], vec4f(v, w)), dot(m[1], vec4f(v, w)), dot(m[2], vec4f(v, w)), w);
}
/// Pixels on the screen of a metre in the direction 'ct' at the point 'c' (both in clip space).
fn markPixels(c: vec4f, ct: vec4f) -> vec2f { return (ct.xy * c.w - c.xy * ct.w) * 0.5 * frame.renderSize.xy / (c.w * c.w); }
/// How far a corner of a mark moves along and across it (xy, m), and how far it stands for from its middle (zw) in place of
/// 'at'. 'c' = the corner, 'mid' = the middle, 'ct', 'cb' = a metre along and across, in clip space; 'size' = half the mark's.
fn markReach(c: vec4f, mid: vec4f, ct: vec4f, cb: vec4f, at: vec2f, size: vec2f) -> vec4f {
  let near = frame.cameraForward.w;
  if (c.w <= near) { return vec4f(0.0, 0.0, at); }
  // The line is what is longer on the screen: a bar seen end on lies across it. (By the middle: all corners must agree.)
  let turned = mid.w > near && length(markPixels(mid, ct)) * size.x < length(markPixels(mid, cb)) * size.y;
  let e = array<vec2f, 2>(markPixels(c, ct), markPixels(c, cb));
  let e1 = select(e[0], e[1], turned);
  let e2 = select(e[1], e[0], turned);
  let s = select(size, size.yx, turned);
  let a = select(at, at.yx, turned);
  let ee = max(dot(e1, e1), 1e-12);
  // Metres of a pixel along the line's image, and square to it.
  let metres = (abs(e1.x) + abs(e1.y)) / vec2f(ee, max(abs(e1.x * e2.y - e1.y * e2.x), 1e-12));
  let by = max(vec2f(0.0), 0.5 * MARK_PIXEL * metres - s) * a / s;
  // What is square to the line on the screen is aslant on the deck.
  let go = vec2f(by.x - by.y * dot(e2, e1) / ee, by.y);
  // Under a low eye the deck recedes within the pixel.
  let k = 1.0 / max(1.0 - dot(go, select(vec2f(ct.w, cb.w), vec2f(cb.w, ct.w), turned)) / c.w, 0.1);
  let r = vec4f(go * k, a + by * k);
  return select(r, r.yxwz, turned);
}

@vertex fn vs(v: VIn) -> VOut {
  let D = drawn[v.inst];
  let m = placedNow(D.instance);
  var at = v.pos;
  var o: VOut;
  o.share = vec2f(0.0);
  if (material.cutout.y > 0.0) {
    let size = vec2f(abs(v.tangent.w), length(v.tangent.xyz));
    let along = v.tangent.xyz / size.y;
    let across = cross(v.normal, along) * sign(v.tangent.w);
    let reach = markReach(markClip(m, v.pos, 1.0), markClip(m, v.pos - along * v.uv.x - across * v.uv.y, 1.0),
                          markClip(m, along, 0.0), markClip(m, across, 0.0), v.uv, size);
    at += along * reach.x + across * reach.y;
    o.share = reach.zw / size;
  }
  let p = instancePos(m, at);
  let q = instancePos(placedBefore(D.instance), at);
  o.clip = frame.viewProj * vec4f(p, 1.0);
  o.currClip = frame.viewProjUnjittered * vec4f(p, 1.0);
  o.prevClip = frame.prevViewProj * vec4f(q, 1.0);
  // Normals transform with the cofactor matrix (correct under non-uniform scale).
  let r0 = m[0].xyz; let r1 = m[1].xyz; let r2 = m[2].xyz;
  o.n = normalize(vec3f(dot(cross(r1, r2), v.normal), dot(cross(r2, r0), v.normal), dot(cross(r0, r1), v.normal)));
  o.t = vec4f(normalize(vec3f(dot(r0, v.tangent.xyz), dot(r1, v.tangent.xyz), dot(r2, v.tangent.xyz))), sign(v.tangent.w));
  o.uv = v.uv * material.misc.zw;
  o.masks = v.masks;
  o.inst = D.instance;
  o.fade = D.fade;
  o.pos = p;
  return o;
}

/// Wetness (0..1) of a surface point from 'ocean.wetness': 1 below the highest level the water has reached on
/// the hull of a vessel at the water (its wet line, 2 cm soft edge), 0 above it and away from any such vessel.
fn hullWetness(p: vec3f) -> f32 {
  var wet = 0.0;
  let n = min(oceanWetness.count.x, ${OCEAN_WETNESS_SLOTS}u);
  for (var i = 0u; i < n; i++) {
    let w = oceanWetness.vessels[i];
    let rel = p - w.plane.xyz;
    if (dot(rel, rel) < w.plane.w * w.plane.w) {
      wet = max(wet, 1.0 - smoothstep(w.normal.w - 0.02, w.normal.w + 0.02, dot(rel, w.normal.xyz)));
    }
  }
  return wet;
}

/// Value noise in [0, 1] over a 2-D lattice.
fn latticeNoise2(p: vec2f, seed: i32) -> f32 {
  let i = vec2i(floor(p));
  let f = fract(p);
  let u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash2f(i, seed), hash2f(i + vec2i(1, 0), seed), u.x), mix(hash2f(i + vec2i(0, 1), seed), hash2f(i + vec2i(1, 1), seed), u.x), u.y);
}
/// Streak noise of a layer on a painted surface (soot, frost) in texture space, in [0, 1] about 0.5: 'uvm' is
/// the mesh UV before the material's scale (metres on a vehicle: u round the part, v along it); cells of
/// 'cell' metres, long along v, and an octave four times larger; gives way to its mean where a cell is under
/// a pixel (no shimmer far away).
fn layerStreaks(uvm: vec2f, cell: vec2f, seed: i32) -> f32 {
  let p = uvm / cell;
  let footprint = max(fwidth(p.x), fwidth(p.y));
  let fine = mix(latticeNoise2(p, seed), 0.5, smoothstep(0.5, 2.0, footprint));
  let coarse = mix(latticeNoise2(p * 0.25, seed + 31), 0.5, smoothstep(0.5, 2.0, footprint * 0.25));
  return 0.55 * fine + 0.45 * coarse;
}

/// Black-body emission (cd/m^2, linear sRGB) from the 256-entry table: T = 500 .. 5000 K.
fn blackbody(T: f32) -> vec3f {
  let u = clamp((T - 500.0) / 4500.0, 0.0, 1.0) * 255.0;
  let i = u32(floor(u));
  let a = textureLoad(blackbodyLut, vec2u(i, 0u), 0);
  let b = textureLoad(blackbodyLut, vec2u(min(i + 1u, 255u), 0u), 0);
  let c = mix(a, b, fract(u));
  return c.rgb * exp2(c.a);
}

@fragment fn fs(v: VOut, @builtin(front_facing) front: bool) -> GBufferOut {
  let I = instances[v.inst];
  if (abs(v.fade) < 1.0) {
    let nz = blueNoise(vec2u(v.clip.xy)).a;
    if (select(nz, 1.0 - nz, v.fade < 0.0) >= abs(v.fade)) { discard; }
  }
  let base = textureSample(baseColorTex, anisoRepeat, v.uv);
  // Alpha test of cut-out materials. (Derivatives first: they need uniform control flow.)
  let alphaWidth = fwidth(base.a);
  let texelsPerPixel = cutoutFootprint(v.uv, vec2f(textureDimensions(baseColorTex)));
  if (material.cutout.x > 0.0) {
    if (base.a < cutoutThreshold(material.cutout.x, alphaWidth, texelsPerPixel, blueNoise(vec2u(v.clip.xy)).g)) { discard; }
  }
  // The part of the pixel that a mark covers.
  var cover = 1.0;
  if (material.cutout.y > 0.0) {
    // (Even across the screen is the share over the distance, not the share: under a low eye the two part.)
    let pixel = MARK_PIXEL * fwidth(v.share * v.clip.w) / v.clip.w;
    if (any(abs(v.share) > 1.001 * max(vec2f(1.0), 0.5 * pixel))) { discard; }
    let part = min(vec2f(1.0), 2.0 / max(pixel, vec2f(1e-6)));
    cover = part.x * part.y;
  }
  let orm = textureSample(ormTex, anisoRepeat, v.uv);
  let tn = textureSample(normalTex, anisoRepeat, v.uv).xyz * 2.0 - 1.0;
  let em = textureSample(emissiveTex, anisoRepeat, v.uv).rgb;

  var N = normalize(v.n);
  if (!front) { N = -N; }
  var T = v.t.xyz - N * dot(v.t.xyz, N);
  T = select(normalize(T), tangentFrame(N)[0], dot(T, T) < 1e-8);
  let B = cross(N, T) * v.t.w;
  var n = normalize(T * tn.x + B * tn.y + N * tn.z);

  var albedo = base.rgb * material.baseColor.rgb;
  var roughness = clamp(material.params.x * orm.g, 0.02, 1.0);
  var metallic = saturate(material.baseColor.a * orm.b);
  let ao = orm.r * v.masks.g * I.params2.w;
  let shading = u32(material.params.y + 0.5);
  var param = material.params.z;

  // What lies ON the paint (soot, frost) covers its clear coat and its brushed highlight: 1 = bare.
  var coat = 1.0;
  if (shading == MATERIAL_STANDARD) {
    // A livery colours paint, not bare metal; wear, soot and frost lie over it.
    albedo *= mix(vec3f(1.0), I.tint.rgb, I.tint.a * (1.0 - metallic));
    // Edge wear exposes bare, slightly rough metal; soot and frost are driven per instance, each as a density
    //.
    let wear = v.masks.r * 0.6;
    albedo = mix(albedo, vec3f(0.56, 0.57, 0.58), wear);
    metallic = mix(metallic, 1.0, wear);
    roughness = mix(roughness, 0.42, wear);
    let uvm = v.uv / max(abs(material.misc.zw), vec2f(1e-6));
    // Soot is a density, not a mask: the weight, modulated by a third in streaks of 6 cm x 1.5 m (and
    // 24 cm x 6 m) along the flow. A thin deposit is a grey veil with a little warmth over the surface (its
    // albedo is multiplied, so tiles, seams and markings still show); a thick one is neutral black (request
    // vehicle-pad-13: soot is close to neutral, not coffee brown). Roughness, metalness and the clear coat
    // follow the density continuously: nothing has an edge unless the weight has one.
    let sootDensity = saturate(saturate(I.params.y * v.masks.b) * (0.67 + 0.66 * layerStreaks(uvm, vec2f(0.06, 1.5), 7)));
    let sootVeil = smoothstep(0.0, 0.5, sootDensity);
    let soot = smoothstep(0.2, 0.85, sootDensity);
    albedo = mix(albedo * mix(vec3f(1.0), vec3f(0.42, 0.38, 0.33), sootVeil), vec3f(0.022, 0.021, 0.020), soot * 0.96);
    roughness = mix(roughness, 0.92, smoothstep(0.0, 0.7, sootDensity));
    metallic *= 1.0 - smoothstep(0.15, 0.9, sootDensity);
    // Frost is a coat with a thickness, not a mask: the weight, modulated by a
    // quarter in runnels of 8 cm x 1.2 m. A thin coat is a translucent haze (the paint and its markings show
    // through, greyed); from a weight of about 0.6 the coat is opaque rime, cool white and dead matte.
    // Nothing has an edge unless the weight has one.
    let frostWeight = saturate(I.params.z * v.masks.a);
    let frostDensity = saturate(frostWeight * (0.75 + 0.5 * layerStreaks(uvm, vec2f(0.08, 1.2), 19)));
    let frostCover = smoothstep(0.0, 0.6, frostDensity);
    albedo = mix(albedo, vec3f(0.90, 0.94, 1.0), frostCover);
    roughness = mix(roughness, 0.95, frostCover);
    metallic *= 1.0 - frostCover;
    coat = (1.0 - smoothstep(0.0, 0.35, sootDensity)) * (1.0 - frostCover);
    param = max(param, max(I.params.w, hullWetness(v.pos)));
  } else if (shading == MATERIAL_TERRAIN) {
    // Site structures: soot is grime and frost is rime, plain blends of the vertex masks.
    let soot = saturate(I.params.y * v.masks.b);
    albedo = mix(albedo, vec3f(0.018, 0.017, 0.016), soot * 0.92);
    roughness = mix(roughness, 0.9, soot);
    metallic *= 1.0 - soot;
    let frost = saturate(I.params.z * v.masks.a);
    albedo = mix(albedo, vec3f(0.86, 0.89, 0.93), frost);
    roughness = mix(roughness, 0.62, frost);
    metallic *= 1.0 - frost;
    param = max(param, max(I.params.w, hullWetness(v.pos)));
  } else if (shading == MATERIAL_DISPLAY) {
    // RT2.a of a display is its brightness; the deferred pass scales the emitted image (RT5) by it.
    param = saturate(param);
  }

  // Kaplanyan-Hill geometric specular anti-aliasing: widen the lobe by the normal variance in the pixel.
  let du = dpdx(N);
  let dv = dpdy(N);
  let kernel = min(2.0 * 0.25 * (dot(du, du) + dot(dv, dv)), 0.18);
  let a = roughness * roughness;
  roughness = sqrt(sqrt(saturate(a * a + kernel)));

  var emissive = material.emissive.rgb * em * I.params2.z;
  if (I.params.x > 500.0) { emissive += blackbody(I.params.x) * (0.85 * (1.0 - 0.6 * metallic)); }

  var o = gbufferPack(albedo, ao, n, roughness, metallic, shading, param,
                      velocityFromClip(v.currClip, v.prevClip), emissive * frame.exposure.x);
  if (shading == MATERIAL_STANDARD) {
    let Ta = normalize(T - n * dot(T, n));
    o.extra = gbufferExtra(n, Ta, material.params.w * coat, material.emissive.a * coat, material.misc.x);
  } else if (shading == MATERIAL_TERRAIN || shading == MATERIAL_REGOLITH) {
    o.extra.a = encodeShadowSoftness(material.misc.y);
  }
  // (The blend's weight: the alpha that is stored stays the deck's. A coat is as much of one as the mark covers.)
  if (material.cutout.y > 0.0) { o.albedo.a = cover; o.material.a = cover; o.extra.b *= cover; }
  return o;
}
`;

const SHADOW_SHADER = /* wgsl */ `
#include "frame"
#include "shadow_pass"
${instanceWgsl(2)}
@vertex fn vs(@location(0) pos: vec3f, @builtin(instance_index) inst: u32) -> @builtin(position) vec4f {
  return shadowPass.viewProj * vec4f(instancePos(placedNow(drawn[inst].instance), pos), 1.0);
}
`;

/** Shadow pass of cut-out materials: the alpha test of the G-buffer shader, with uv. */
const SHADOW_CUTOUT_SHADER = /* wgsl */ `
#include "frame"
#include "shadow_pass"
${instanceWgsl(2)}
struct Material { baseColor: vec4f, params: vec4f, emissive: vec4f, misc: vec4f, cutout: vec4f }
@group(3) @binding(0) var<uniform> material: Material;
@group(3) @binding(1) var baseColorTex: texture_2d<f32>;
struct SOut {
  @builtin(position) clip: vec4f,
  @location(0) uv: vec2f,
}
@vertex fn vs(@location(0) pos: vec3f, @location(1) uv: vec2f, @builtin(instance_index) inst: u32) -> SOut {
  var o: SOut;
  o.clip = shadowPass.viewProj * vec4f(instancePos(placedNow(drawn[inst].instance), pos), 1.0);
  o.uv = uv * material.misc.zw;
  return o;
}
${CUTOUT_WGSL}
@fragment fn fs(v: SOut) {
  let a = textureSample(baseColorTex, anisoRepeat, v.uv).a;
  let alphaWidth = fwidth(a);
  let texelsPerPixel = cutoutFootprint(v.uv, vec2f(textureDimensions(baseColorTex)));
  if (a < cutoutThreshold(material.cutout.x, alphaWidth, texelsPerPixel, blueNoise(vec2u(v.clip.xy)).g)) { discard; }
}
`;

/** Pose of a frame (body-fixed or vessel) relative to the camera, now and one frame ago. */
export interface ParentPose {
  originRelCam: Vec3;
  q: Quat;
  prevOriginRelCam: Vec3;
  prevQ: Quat;
}

export interface MeshInstance {
  /** Model origin relative to the camera (ROOT axes, float64) and model -> ROOT orientation. */
  originRelCam: Vec3;
  q: Quat;
  /** Uniform or per-axis scale (default 1). */
  scale?: number | Vec3Tuple;
  /** Previous frame, relative to the PREVIOUS camera eye (default: no motion on screen). */
  prevOriginRelCam?: Vec3;
  prevQ?: Quat;
  /**
   * Caster class: true = fixed to the body the shadow cascades are anchored to (terrain props, site
   * structures): drawn into every cascade. false = moving (vessels, debris): only into cascades that are
   * re-rendered every frame, and into those in which it hardly moves until their next capture (`moved`).
   */
  bodyFixed: boolean;
  /** How far a moving one comes over the body in a frame, m (absent: not known). */
  moved?: number;
  castShadow?: boolean;
  /** It is in no picture and only casts its shadow, for which its place is all that counts. */
  casterOnly?: boolean;
  /** Kelvin; above 500 K the surface glows as a black body. */
  temperature?: number;
  soot?: number;
  frost?: number;
  wetness?: number;
  /** Dither fade 0..1 (1 = solid). */
  fade?: number;
  /** Multiplier on the material's emissive luminance (default 1). */
  emissiveScale?: number;
  /** Of the sky's light, how much comes to where it is, 0..1 (default 1): a room shut off from the sky has little of it, and so has who stands in it. */
  sky?: number;
  /** A livery: linear rgb that multiplies the paint of 'standard' materials (not their metal), and its strength 0..1. Absent = the materials' own colours. */
  tint?: readonly [r: number, g: number, b: number, strength: number] | null;
}

/** What an instance has besides its place (`MeshBatch.addRows`). */
export type InstanceLook = Omit<MeshInstance, 'originRelCam' | 'q' | 'prevOriginRelCam' | 'prevQ' | 'scale'>;

/** Place something given in a parent frame (body-fixed or VES): exact float64 composition for now and the previous frame. */
export function instanceInFrame(parent: ParentPose, localPos: Vec3, localRot: Quat | null, rest: Omit<MeshInstance, 'originRelCam' | 'q' | 'prevOriginRelCam' | 'prevQ'>): MeshInstance {
  return {
    ...rest,
    originRelCam: v3.add(parent.originRelCam, quat.rotate(parent.q, localPos)),
    q: localRot ? quat.mul(parent.q, localRot) : parent.q,
    prevOriginRelCam: v3.add(parent.prevOriginRelCam, quat.rotate(parent.prevQ, localPos)),
    prevQ: localRot ? quat.mul(parent.prevQ, localRot) : parent.prevQ,
  };
}

export interface ModelOptions {
  /** Projected diameter (px) below which LOD i + 1 replaces LOD i. Default DEFAULT_LOD_PIXELS. */
  lodPixels?: readonly number[];
}

export interface ModelHandle {
  readonly name: string;
  readonly lodCount: number;
  /** Bounding sphere of LOD 0 in model space. */
  readonly boundsCenter: Vec3Tuple;
  readonly boundsRadius: number;
  /** Triangles per LOD. */
  readonly triangles: readonly number[];
  /**
   * Ask for the textures of the model's materials now. A model's textures are NOT asked for when it is created:
   * they are asked for when the model is first added to a batch (it is in the scene), or here, by a feature
   * that knows the model is about to be shown (a part's models that only some poses draw). Asked once. Resolves when
   * each is on screen, as its reduced copy where it has one, or cannot be had. `behind`: nobody waits for them (`CoreApi.completeWhen`),
   * until the same is asked without it, of this model or of another that has them too.
   */
  requestTextures(behind?: boolean): Promise<void>;
  destroy(): void;
}

export interface MeshBatch {
  /** Start a new frame: clears the instance list. Call in `prepare`. */
  begin(frame: FrameContext): void;
  add(model: ModelHandle, instance: MeshInstance): void;
  /**
   * The same for a place the caller holds as a matrix: `rows` and `prevRows` are the 3x4 local -> camera-relative
   * transforms (row by row; the previous one relative to the PREVIOUS eye), `scale` the largest scale in them.
   */
  addRows(model: ModelHandle, rows: Float64Array, prevRows: Float64Array, scale: number, look: InstanceLook): void;
  /** Upload the instance buffer. Call once after the last `add`, still in `prepare`. */
  finish(): void;
  /** Call from `drawGBuffer`. */
  drawGBuffer(pass: GPURenderPassEncoder): void;
  /** Call from `drawShadow`: draws body-fixed casters always, and moving ones when `cascade.everyFrame` or when they hardly move in it (`MeshInstance.moved`). */
  drawShadow(pass: GPURenderPassEncoder, cascade: ShadowCascadeView): void;
  /**
   * Every caster inside a perspective frustum (a spot light's shadow map; the core calls it for every batch).
   * Group 1 (the shadow pass uniform) is bound by the caller.
   */
  drawSpotShadow(pass: GPURenderPassEncoder, viewProj: Mat4, frameIndex: number): void;
  /** Instances and triangles submitted to the G-buffer in the last frame. */
  readonly stats: { instances: number; triangles: number; shadowTriangles: number };
  destroy(): void;
}

export interface MeshSystem {
  createModel(data: ModelData, options?: ModelOptions): ModelHandle;
  /** Register a procedural texture that PbrMaterialDef.textures can name by id. */
  registerProceduralTexture(id: string, texture: ProceduralTexture): void;
  createBatch(label: string): MeshBatch;
  /** A batch for what stands: its instances stay on the card (stands.ts). Models of one level only. */
  createStands(label: string): StandBatch;
  /** Draw every live batch's casters into a spot-light shadow map (the core's own pass). */
  drawSpotShadows(pass: GPURenderPassEncoder, viewProj: Mat4, frameIndex: number): void;
  /**
   * Declare the reduced copy of a texture (a smaller file made from the same bake): `idOrUrl` as
   * PbrMaterialDef.textures names the map, `coarse` the reduced file. A texture asked for after this is shown
   * from its reduced copy first and replaced in place when the full map is in.
   */
  registerCoarseTexture(idOrUrl: string, coarse: string): void;
  /**
   * True when no texture that was asked for is still on its way: the textures of every model that has been in
   * a batch (or was asked for with `requestTextures`) are their FULL maps. A reduced copy on screen is not idle.
   */
  isIdle(): boolean;
  /**
   * Texture loads started so far and still outstanding, for a progress display;
   * `unseen`: of the outstanding ones, those whose first stage (the reduced copy where there is one) is on its way.
   * `behind`: those on their way that nobody waits for, which are in no other number and not in `isIdle`.
   */
  loads(): { pending: number; total: number; unseen: number; behind: number };
  /**
   * Textures are written to the GPU in the renderer's frames, in pieces (bands of rows of level 0, then the mip
   * chain a level a frame) under a BUDGET OF BYTES A FRAME (default TEXTURE_UPLOAD_BYTES_PER_FRAME):
   * a frame writes pieces while they fit, its first piece always. A page that nobody watches
   * frames of (a loading screen, a held transit) may raise it.
   */
  setTextureUploadBytes(bytes: number): void;
  /**
   * The same budget in the unit it was once given in: `ms` / 2 times the default budget of bytes (2 -> the
   * default, 8 -> four times it). The page's time is no longer what is counted (a band costs the page almost
   * nothing and the GPU process its whole copy).
   */
  setTextureUploadBudget(ms: number): void;
  /**
   * ONE BUDGET A FRAME FOR THE STORE'S TEXTURES AND A FEATURE'S GEOMETRY: take `bytes` (what the feature is about
   * to write: its `createModel`'s arrays) of this frame's budget. True when they fit what the frame has left or
   * nothing was written in the frame yet - they are then counted under `label`; false: write them in a later
   * frame. The store writes at the frame's beginning, before the features' `prepare`: a feature takes what the
   * store left (asked outside a frame, the bytes count in the frame before).
   */
  takeUploadBytes(bytes: number, label: string): boolean;
  /**
   * What the frames since `sinceMs` (the page's clock, `performance.now()`) handed to the GPU: each frame that
   * wrote, with its bytes and budget, by texture (`mesh.tex.<url>`: bytes, bands and mip levels written in it and
   * left after it) and the features' takes by label. The last 64 frames that wrote are kept.
   */
  textureWrites(sinceMs: number): TextureUploadFrame[];
  /**
   * Whether a texture that has a reduced copy is shown from the copy first (default true). A host that has
   * every full map on hand before anything is drawn - the calibration, whose needs list brings them - sets it
   * false: the copies are then not asked for at all (8 MB the full maps would only replace at once). Textures
   * resolved before the call keep the way they were asked.
   */
  setCoarseFirst(on: boolean): void;
  /** Pieces, images and bytes written so far, the budget, the most bytes and pieces of one frame, the page's time of the writes (ms, a record). */
  textureUploads(): TextureUploadStats;
  /**
   * The texture a material texture is shown from now (null: not asked for or nothing of it in yet), for test
   * readbacks; `srgb`: the role it is used in (base colour and emissive maps).
   */
  textureOf(idOrUrl: string, srgb: boolean): GPUTexture | null;
  /** The system's tracked pipelines (G-buffer both cull modes, shadow, cut-out shadow), for `shaders.warm`. */
  pipelines(): Tracked<unknown>[];
}

interface GpuMaterial {
  def: PbrMaterialDef;
  buffer: GPUBuffer;
  /** The material's four textures; null until they are asked for (`ModelHandle.requestTextures`). */
  refs: TextureRef[] | null;
  versions: number;
  bindGroup: GPUBindGroup | null;
}

interface GpuLod {
  /** All of the mesh in one buffer: its attributes one after the other (`at`, by vertex slot), then its indices. */
  buffer: GPUBuffer;
  at: readonly number[];
  indexAt: number;
  indexCount: number;
  groups: MeshData['groups'];
}

interface ModelImpl extends ModelHandle {
  lods: GpuLod[];
  materials: GpuMaterial[];
  /** Some material is alpha-tested: the shadow pass draws per material group. */
  cutout: boolean;
  lodPixels: readonly number[];
  uid: number;
  /** The materials' textures have been asked for: when each is seen (`requestTextures`). */
  texturesSeen: Promise<void> | null;
  destroyed: boolean;
}

const VERTEX_LAYOUT: GPUVertexBufferLayout[] = [
  { arrayStride: 12, attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }] },
  { arrayStride: 12, attributes: [{ shaderLocation: 1, offset: 0, format: 'float32x3' }] },
  { arrayStride: 16, attributes: [{ shaderLocation: 2, offset: 0, format: 'float32x4' }] },
  { arrayStride: 8, attributes: [{ shaderLocation: 3, offset: 0, format: 'float32x2' }] },
  { arrayStride: 4, attributes: [{ shaderLocation: 4, offset: 0, format: 'unorm8x4' }] },
];

class Group {
  data = new Float32Array(INSTANCE_FLOATS * 8);
  /** Bounding sphere per instance: x, y, z (camera-relative), radius. */
  spheres = new Float32Array(4 * 8);
  /** bit 0 = inside the view frustum, bit 1 = casts a shadow. */
  flags = new Uint8Array(8);
  /** How far each comes over the body in a frame, m: 0 for what is fixed to it. */
  moved = new Float32Array(8);
  /** Dither fade, negative for the inverted pattern. */
  fades = new Float32Array(8);
  count = 0;
  first = 0;
  constructor(
    readonly model: ModelImpl,
    readonly lod: number,
    readonly bodyFixed: boolean,
  ) {}
  grow(): void {
    const cap = this.flags.length * 2;
    const d = new Float32Array(INSTANCE_FLOATS * cap);
    d.set(this.data);
    this.data = d;
    const s = new Float32Array(4 * cap);
    s.set(this.spheres);
    this.spheres = s;
    const f = new Uint8Array(cap);
    f.set(this.flags);
    this.flags = f;
    const m = new Float32Array(cap);
    m.set(this.moved);
    this.moved = m;
    const k = new Float32Array(cap);
    k.set(this.fades);
    this.fades = k;
  }
}

export function createMeshSystem(args: {
  device: GPUDevice;
  shaders: CoreShaderLibrary;
  frameLayout: GPUBindGroupLayout;
  shadowPassLayout: GPUBindGroupLayout;
  textures: TextureManager;
  /** For 'ocean.wetness' (the wet line on hulls). */
  resources: SharedResources;
  reportError: (m: string) => void;
}): MeshSystem {
  const { device, shaders, frameLayout, shadowPassLayout, textures, resources, reportError } = args;

  const batchLayout = device.createBindGroupLayout({
    label: 'mesh.batch',
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 3, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
      { binding: 4, visibility: GPUShaderStage.VERTEX, buffer: { type: 'read-only-storage' } },
    ],
  });
  const materialLayout = device.createBindGroupLayout({
    label: 'mesh.material',
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      ...[1, 2, 3, 4].map((binding) => ({ binding, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' as const } })),
    ],
  });

  // Black-body table: rgb = colour at luminance 1, a = log2(luminance).
  const bb = new Uint16Array(256 * 4);
  for (let i = 0; i < 256; i++) {
    const { luminance, color } = blackbodyRadiance(500 + (i / 255) * 4500);
    bb[i * 4] = f32ToF16(color[0]);
    bb[i * 4 + 1] = f32ToF16(color[1]);
    bb[i * 4 + 2] = f32ToF16(color[2]);
    bb[i * 4 + 3] = f32ToF16(Math.log2(Math.max(luminance, 1e-9)));
  }
  const bbTex = device.createTexture({ label: 'mesh.blackbody', format: 'rgba16float', size: [256, 1], usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST });
  device.queue.writeTexture({ texture: bbTex }, bb, {}, [256, 1]);
  const bbView = bbTex.createView();
  /** What a batch is drawn from, in one of its groups. */
  const batchGroup = (label: string, instances: GPUBuffer, places: GPUBuffer, drawn: GPUBuffer): GPUBindGroup =>
    device.createBindGroup({
      label: `mesh.batch.${label}`,
      layout: batchLayout,
      entries: [
        { binding: 0, resource: { buffer: instances } },
        { binding: 1, resource: bbView },
        { binding: 2, resource: { buffer: resources.get('ocean.wetness') } },
        { binding: 3, resource: { buffer: places } },
        { binding: 4, resource: { buffer: drawn } },
      ],
    });
  /** The place of everything that is placed anew in every frame: the eye's own axes. */
  const atEye = device.createBuffer({ label: 'mesh.at-eye', size: PLACE_FLOATS * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
  device.queue.writeBuffer(atEye, 0, new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0]));

  const gbufferTargets: GPUColorTargetState[] = [
    { format: RENDER_FORMATS.gbufferAlbedo },
    { format: RENDER_FORMATS.gbufferNormal },
    { format: RENDER_FORMATS.gbufferMaterial },
    { format: RENDER_FORMATS.gbufferVelocity },
    { format: RENDER_FORMATS.gbufferExtra },
    { format: RENDER_FORMATS.hdr },
  ];
  // A mark changes the colour (RT0), the roughness and the metalness (RT2) of the face under it, by the part of the pixel it covers,
  // and brings its clear coat (RT4), as rough as its own is. The rest stays the face's: its relief, its occlusion, its motion.
  const paint: GPUBlendState = { color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' }, alpha: { srcFactor: 'zero', dstFactor: 'one', operation: 'add' } };
  const coat: GPUBlendState = { color: { srcFactor: 'one', dstFactor: 'one', operation: 'max' }, alpha: { srcFactor: 'one', dstFactor: 'zero', operation: 'add' } };
  const { RED, GREEN, BLUE, ALPHA, ALL } = GPUColorWrite;
  const marked: Record<number, { blend: GPUBlendState; writeMask: number }> = { 0: { blend: paint, writeMask: ALL }, 2: { blend: paint, writeMask: RED | GREEN }, 4: { blend: coat, writeMask: BLUE | ALPHA } };
  const markTargets = gbufferTargets.map((t, i): GPUColorTargetState => ({ ...t, writeMask: 0, ...marked[i] }));
  const gbufferPipelines: Tracked<{ back: GPURenderPipeline; none: GPURenderPipeline; mark: GPURenderPipeline }> = shaders.tracked(() => {
    const module = shaders.createModule('mesh.gbuffer', GBUFFER_SHADER);
    const layout = device.createPipelineLayout({ label: 'mesh.gbuffer', bindGroupLayouts: [frameLayout, batchLayout, materialLayout] });
    const make = (name: string, cullMode: GPUCullMode, targets: GPUColorTargetState[], depth: Omit<GPUDepthStencilState, 'format'>): GPURenderPipeline =>
      device.createRenderPipeline({
        label: `mesh.gbuffer.${name}`,
        layout,
        vertex: { module, entryPoint: 'vs', buffers: VERTEX_LAYOUT },
        fragment: { module, entryPoint: 'fs', targets },
        primitive: { topology: 'triangle-list', cullMode, frontFace: 'ccw' },
        depthStencil: { format: RENDER_FORMATS.depth, ...depth },
      });
    const solid = { depthWriteEnabled: true, depthCompare: 'greater' } as const;
    return {
      back: make('back', 'back', gbufferTargets, solid),
      none: make('none', 'none', gbufferTargets, solid),
      mark: make('mark', 'back', markTargets, { depthWriteEnabled: false, depthCompare: 'greater-equal', depthBias: 16, depthBiasSlopeScale: 0.25 }),
    };
  });
  const shadowPipeline: Tracked<GPURenderPipeline> = shaders.tracked(() => {
    const module = shaders.createModule('mesh.shadow', SHADOW_SHADER);
    return device.createRenderPipeline({
      label: 'mesh.shadow',
      layout: device.createPipelineLayout({ label: 'mesh.shadow', bindGroupLayouts: [frameLayout, shadowPassLayout, batchLayout] }),
      vertex: { module, entryPoint: 'vs', buffers: [VERTEX_LAYOUT[0]!] },
      primitive: { topology: 'triangle-list', cullMode: 'none', unclippedDepth: true },
      depthStencil: { format: RENDER_FORMATS.shadow, depthWriteEnabled: true, depthCompare: 'less', depthBias: 2, depthBiasSlopeScale: 1.5 },
    });
  });
  // Cut-out materials: position and uv, the base colour's alpha tested in the fragment.
  const shadowCutoutPipeline: Tracked<GPURenderPipeline> = shaders.tracked(() => {
    const module = shaders.createModule('mesh.shadow.cutout', SHADOW_CUTOUT_SHADER);
    return device.createRenderPipeline({
      label: 'mesh.shadow.cutout',
      layout: device.createPipelineLayout({ label: 'mesh.shadow.cutout', bindGroupLayouts: [frameLayout, shadowPassLayout, batchLayout, materialLayout] }),
      vertex: { module, entryPoint: 'vs', buffers: [VERTEX_LAYOUT[0]!, { arrayStride: 8, attributes: [{ shaderLocation: 1, offset: 0, format: 'float32x2' }] }] },
      fragment: { module, entryPoint: 'fs', targets: [] },
      primitive: { topology: 'triangle-list', cullMode: 'none', unclippedDepth: true },
      depthStencil: { format: RENDER_FORMATS.shadow, depthWriteEnabled: true, depthCompare: 'less', depthBias: 2, depthBiasSlopeScale: 1.5 },
    });
  });

  const meshBuffer = (label: string, arrays: readonly ArrayBufferView<ArrayBuffer>[]): { buffer: GPUBuffer; at: number[] } => {
    let size = 0;
    const at = arrays.map((a) => {
      const start = size;
      size += Math.ceil(a.byteLength / 4) * 4;
      return start;
    });
    const buffer = createBufferChecked(device, { label, size: Math.max(16, size), usage: GPUBufferUsage.VERTEX | GPUBufferUsage.INDEX | GPUBufferUsage.COPY_DST }, reportError);
    arrays.forEach((a, i) => device.queue.writeBuffer(buffer, at[i]!, a));
    return { buffer, at };
  };

  const textureRefs = (m: GpuMaterial, behind = false): TextureRef[] => {
    const t = m.def.textures ?? {};
    return (m.refs ??= [textures.resolve(t.baseColor, 'baseColor', behind), textures.resolve(t.normal, 'normal', behind), textures.resolve(t.orm, 'orm', behind), textures.resolve(t.emissive, 'emissive', behind)]);
  };

  const materialBindGroup = (m: GpuMaterial): GPUBindGroup => {
    const refs = textureRefs(m);
    let v = 0;
    for (const r of refs) v += r.version;
    if (!m.bindGroup || v !== m.versions) {
      m.versions = v;
      m.bindGroup = device.createBindGroup({
        label: `mesh.material.${m.def.name}`,
        layout: materialLayout,
        entries: [{ binding: 0, resource: { buffer: m.buffer } }, ...refs.map((r, i) => ({ binding: i + 1, resource: r.view }))],
      });
    }
    return m.bindGroup;
  };

  /** Instances `first` .. `first + n` of a level of a model in the G-buffer; `bound`: its buffers are. */
  const drawSeen = (pass: GPURenderPassEncoder, model: ModelImpl, lod: GpuLod, first: number, n: number, bound: boolean): void => {
    const pipes = gbufferPipelines.get();
    if (!bound) {
      for (let b = 0; b < VERTEX_LAYOUT.length; b++) pass.setVertexBuffer(b, lod.buffer, lod.at[b]!);
      pass.setIndexBuffer(lod.buffer, 'uint32', lod.indexAt);
    }
    for (const mg of lod.groups) {
      // A material group without indices draws nothing (see `casters`).
      if (mg.count === 0) continue;
      const mat = model.materials[mg.material]!;
      pass.setPipeline(mat.def.laid ? pipes.mark : mat.def.doubleSided ? pipes.none : pipes.back);
      pass.setBindGroup(2, materialBindGroup(mat));
      pass.drawIndexed(mg.count, n, mg.start, 0, first);
    }
  };
  /** Draws the casters of one pass, whose batch is `group`, run by run: model by model, a model's runs one after the other. */
  const casters = (pass: GPURenderPassEncoder, group: GPUBindGroup): ((model: ModelImpl, lod: GpuLod, first: number, n: number) => void) => {
    let plain = false;
    let bound: GpuLod | null = null;
    return (model, lod, first, n) => {
      if (!model.cutout) {
        if (!plain) {
          pass.setPipeline(shadowPipeline.get());
          pass.setBindGroup(2, group);
          plain = true;
        }
        if (bound !== lod) {
          pass.setVertexBuffer(0, lod.buffer, lod.at[0]!);
          pass.setIndexBuffer(lod.buffer, 'uint32', lod.indexAt);
          bound = lod;
        }
        pass.drawIndexed(lod.indexCount, n, 0, 0, first);
        return;
      }
      // Per material group: cut-out materials through the alpha-tested pipeline.
      for (const mg of lod.groups) {
        if (mg.count === 0) continue;
        const mat = model.materials[mg.material]!;
        const cut = (mat.def.alphaCutoff ?? 0) > 0;
        pass.setPipeline(cut ? shadowCutoutPipeline.get() : shadowPipeline.get());
        pass.setBindGroup(2, group);
        if (cut) pass.setBindGroup(3, materialBindGroup(mat));
        pass.setVertexBuffer(0, lod.buffer, lod.at[0]!);
        if (cut) pass.setVertexBuffer(1, lod.buffer, lod.at[3]!);
        pass.setIndexBuffer(lod.buffer, 'uint32', lod.indexAt);
        pass.drawIndexed(mg.count, n, mg.start, 0, first);
      }
      // The next opaque model rebinds the plain pipeline.
      plain = false;
      bound = null;
    };
  };

  let nextModelUid = 1;
  /** Every live batch: the core draws them all into the spot-light shadow maps. */
  const batches = new Set<Pick<MeshBatch, 'drawSpotShadow'>>();
  const system: MeshSystem = {
    drawSpotShadows(pass, viewProj, frameIndex) {
      for (const b of batches) b.drawSpotShadow(pass, viewProj, frameIndex);
    },
    registerProceduralTexture: (id, texture) => textures.registerProcedural(id, texture),
    registerCoarseTexture: (idOrUrl, coarse) => textures.registerCoarse(idOrUrl, coarse),
    isIdle: () => textures.pendingLoads() === 0,
    loads: () => ({ pending: textures.pendingLoads(), total: textures.startedLoads(), unseen: textures.unseenLoads(), behind: textures.behindLoads() }),
    setTextureUploadBytes: (bytes) => textures.setUploadBytes(bytes),
    setTextureUploadBudget: (ms) => textures.setUploadBudget(ms),
    takeUploadBytes: (bytes, label) => textures.takeUploadBytes(bytes, label),
    textureWrites: (sinceMs) => textures.writesSince(sinceMs),
    setCoarseFirst: (on) => textures.setCoarseFirst(on),
    textureUploads: () => textures.uploadStats(),
    textureOf: (idOrUrl, srgb) => textures.textureOf(idOrUrl, srgb),
    pipelines: () => [gbufferPipelines, shadowPipeline, shadowCutoutPipeline],

    createModel(data, options = {}) {
      if (data.lods.length === 0) throw new Error(`model ${data.name}: no LODs`);
      // (Marks last: what they are painted on is there by then.)
      const laid = (g: MeshData['groups'][number]): number => (data.materials[g.material]?.laid ? 1 : 0);
      const lods: GpuLod[] = data.lods.map((mesh, li) => {
        const vcount = mesh.positions.length / 3;
        const masks = mesh.masks ?? new Uint8Array(vcount * 4).fill(255).map((x, i) => (i % 4 === 0 ? 0 : x));
        const { buffer, at } = meshBuffer(`mesh.${data.name}.lod${li}`, [mesh.positions, mesh.normals, mesh.tangents, mesh.uvs, masks, mesh.indices] as ArrayBufferView<ArrayBuffer>[]);
        return { buffer, at, indexAt: at[5]!, indexCount: mesh.indices.length, groups: [...mesh.groups].sort((a, b) => laid(a) - laid(b)) };
      });
      const materials: GpuMaterial[] = data.materials.map((def) => {
        const u = new Float32Array(20);
        u.set([def.baseColor[0], def.baseColor[1], def.baseColor[2], def.metallic], 0);
        const param = def.shading === 'cloth' ? (def.translucency ?? 0) : def.shading === 'display' ? 1 : 0;
        u.set([def.roughness, MATERIAL_ID[def.shading], param, def.anisotropy ?? 0], 4);
        const e = def.emissive ?? [0, 0, 0];
        u.set([e[0], e[1], e[2], def.clearcoat ?? 0], 8);
        u.set([def.clearcoatRoughness ?? 0.1, def.shadowSoftness ?? 0, def.uvScale?.[0] ?? 1, def.uvScale?.[1] ?? 1], 12);
        u.set([Math.max(def.alphaCutoff ?? 0, 0), def.laid ? 1 : 0, 0, 0], 16);
        const buffer = device.createBuffer({ label: `mesh.material.${def.name}`, size: 80, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
        device.queue.writeBuffer(buffer, 0, u);
        // The textures are asked for when the model is first in a batch, or by `requestTextures`.
        return { def, buffer, refs: null, versions: -1, bindGroup: null };
      });
      const b = data.lods[0]!.bounds;
      const center: Vec3Tuple = [(b.min[0] + b.max[0]) / 2, (b.min[1] + b.max[1]) / 2, (b.min[2] + b.max[2]) / 2];
      const model: ModelImpl = {
        uid: nextModelUid++,
        name: data.name,
        lodCount: lods.length,
        boundsCenter: center,
        boundsRadius: Math.hypot(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]) / 2,
        triangles: lods.map((l) => l.indexCount / 3),
        lods,
        materials,
        cutout: materials.some((m) => (m.def.alphaCutoff ?? 0) > 0),
        lodPixels: options.lodPixels ?? DEFAULT_LOD_PIXELS,
        texturesSeen: null,
        destroyed: false,
        requestTextures(behind = false) {
          const refs = materials.flatMap((m) => textureRefs(m, behind));
          if (!behind) for (const r of refs) r.wanted?.();
          return (model.texturesSeen ??= Promise.all(refs.map((r) => r.seen)).then(() => undefined));
        },
        destroy() {
          model.destroyed = true;
          for (const l of lods) l.buffer.destroy();
          for (const m of materials) m.buffer.destroy();
        },
      };
      for (const l of data.lods) {
        for (const g of l.groups) if (!materials[g.material]) throw new Error(`model ${data.name}: group refers to missing material ${g.material}`);
      }
      return model;
    },

    createBatch(label) {
      const groups = new Map<number, Group>();
      let buffer: GPUBuffer | null = null;
      let capacity = 0;
      let bindGroup: GPUBindGroup | null = null;
      let boundWetness = -1;
      let upload = new Float32Array(INSTANCE_FLOATS * 64);
      let drawnBuffer: GPUBuffer | null = null;
      let drawn = new Float32Array(2 * 64);
      let frame: FrameContext | null = null;
      let pxScale = 1;
      let tanX = 1;
      let tanY = 1;
      // The side planes of the camera's frustum (off-centre under a lens shift).
      let side = frustumTangents(1, 1, [0, 0]);
      /** Each side plane's radius factor. */
      let kr = Math.SQRT2;
      let kl = Math.SQRT2;
      let kt = Math.SQRT2;
      let kb = Math.SQRT2;
      const stats = { instances: 0, triangles: 0, shadowTriangles: 0 };

      // (Nothing is allocated for an instance that is added: a number is the group's key, the rows and the
      // bounding sphere are written into kept arrays. A frame adds every instance of the scene, three times
      // over for a vessel's parts, and what each add left behind was the collector's to clear - in pauses that
      // land in the frames that allocate; request app-integration-28.)
      const groupOf = (model: ModelImpl, lod: number, bodyFixed: boolean): Group => {
        const key = model.uid * 64 + lod * 2 + (bodyFixed ? 1 : 0);
        let g = groups.get(key);
        if (!g) {
          g = new Group(model, lod, bodyFixed);
          groups.set(key, g);
        }
        return g;
      };

      const push = (g: Group, rows: Float64Array, prevRows: Float64Array, inst: InstanceLook, cx: number, cy: number, cz: number, radius: number, inView: boolean, fade: number, invert: boolean): void => {
        if (g.count === g.flags.length) g.grow();
        const o = g.count * INSTANCE_FLOATS;
        const d = g.data;
        for (let i = 0; i < 12; i++) d[o + i] = rows[i]!;
        if (inst.casterOnly !== true) {
          for (let i = 0; i < 12; i++) d[o + 12 + i] = prevRows[i]!;
          d[o + 24] = inst.temperature ?? 0;
          d[o + 25] = inst.soot ?? 0;
          d[o + 26] = inst.frost ?? 0;
          d[o + 27] = inst.wetness ?? 0;
          d[o + 30] = inst.emissiveScale ?? 1;
          d[o + 31] = inst.sky ?? 1;
          const tint = inst.tint;
          d[o + 32] = tint ? tint[0] : 1;
          d[o + 33] = tint ? tint[1] : 1;
          d[o + 34] = tint ? tint[2] : 1;
          d[o + 35] = tint ? tint[3] : 0;
        }
        d[o + INSTANCE_PLACE] = 0;
        g.fades[g.count] = invert ? -fade : fade;
        const s = g.count * 4;
        g.spheres[s] = cx;
        g.spheres[s + 1] = cy;
        g.spheres[s + 2] = cz;
        g.spheres[s + 3] = radius;
        g.flags[g.count] = (inView ? 1 : 0) | (inst.castShadow !== false && fade >= 0.5 ? 2 : 0);
        g.moved[g.count] = inst.bodyFixed ? 0 : (inst.moved ?? Infinity);
        g.count++;
      };

      /** View-space sphere test against the four side planes and the eye plane (infinite far). */
      const inFrustum = (cx: number, cy: number, cz: number, radius: number): boolean => {
        const m = frame!.view;
        const vx = m[0]! * cx + m[4]! * cy + m[8]! * cz;
        const vy = m[1]! * cx + m[5]! * cy + m[9]! * cz;
        const depth = -(m[2]! * cx + m[6]! * cy + m[10]! * cz);
        return depth > -radius && vx < depth * side.right + radius * kr && -vx < depth * side.left + radius * kl && vy < depth * side.top + radius * kt && -vy < depth * side.bottom + radius * kb;
      };

      const rowsOf = instanceRows;
      const rows = new Float64Array(12);
      const prevRows = new Float64Array(12);

      const batch: MeshBatch = {
        stats,
        begin(f) {
          frame = f;
          for (const [key, g] of groups) {
            if (g.model.destroyed) groups.delete(key);
            else g.count = 0;
          }
          stats.shadowTriangles = 0;
          tanX = 1 / f.projUnjittered[0]!;
          tanY = 1 / f.projUnjittered[5]!;
          side = frustumTangents(tanX, tanY, lensShiftOf(f.camera));
          kr = Math.hypot(1, side.right);
          kl = Math.hypot(1, side.left);
          kt = Math.hypot(1, side.top);
          kb = Math.hypot(1, side.bottom);
          pxScale = f.renderSize[1] / tanY;
        },

        add(handle, inst) {
          const s = inst.scale ?? 1;
          const sx = typeof s === 'number' ? s : s[0];
          const sy = typeof s === 'number' ? s : s[1];
          const sz = typeof s === 'number' ? s : s[2];
          rowsOf(rows, inst.originRelCam, inst.q, sx, sy, sz);
          rowsOf(prevRows, inst.prevOriginRelCam ?? inst.originRelCam, inst.prevQ ?? inst.q, sx, sy, sz);
          batch.addRows(handle, rows, prevRows, Math.max(Math.abs(sx), Math.abs(sy), Math.abs(sz)), inst);
        },

        addRows(handle, rows, prevRows, scale, inst) {
          if (!frame) throw new Error(`mesh batch ${label}: add() before begin()`);
          const model = handle as ModelImpl;
          // In the scene from now on: its textures are asked for (once).
          if (!model.texturesSeen) void model.requestTextures();
          const c = model.boundsCenter;
          const cx = rows[0]! * c[0] + rows[1]! * c[1] + rows[2]! * c[2] + rows[3]!;
          const cy = rows[4]! * c[0] + rows[5]! * c[1] + rows[6]! * c[2] + rows[7]!;
          const cz = rows[8]! * c[0] + rows[9]! * c[1] + rows[10]! * c[2] + rows[11]!;
          const radius = model.boundsRadius * scale;
          const inView = inst.casterOnly !== true && inFrustum(cx, cy, cz, radius);
          if (!inView && inst.castShadow === false) return;
          const fade = inst.fade ?? 1;
          if (model.lodCount === 1) {
            push(groupOf(model, 0, inst.bodyFixed), rows, prevRows, inst, cx, cy, cz, radius, inView, fade, false);
            return;
          }
          const dist = Math.max(Math.sqrt(cx * cx + cy * cy + cz * cz), 1e-3);
          const sizePx = (radius / dist) * pxScale;

          let lod = 0;
          while (lod < model.lodCount - 1 && sizePx < (model.lodPixels[lod] ?? 0) * (1 - LOD_FADE_BAND)) lod++;
          // Inside the band around the next switch size both LODs are drawn with complementary dither patterns.
          const t = lod < model.lodCount - 1 ? (model.lodPixels[lod] ?? 0) : 0;
          if (t > 0 && sizePx < t * (1 + LOD_FADE_BAND)) {
            const k = (sizePx - t * (1 - LOD_FADE_BAND)) / (2 * LOD_FADE_BAND * t);
            push(groupOf(model, lod, inst.bodyFixed), rows, prevRows, inst, cx, cy, cz, radius, inView, fade * k, false);
            push(groupOf(model, lod + 1, inst.bodyFixed), rows, prevRows, inst, cx, cy, cz, radius, inView, fade * (1 - k), true);
          } else {
            push(groupOf(model, lod, inst.bodyFixed), rows, prevRows, inst, cx, cy, cz, radius, inView, fade, false);
          }
        },

        finish() {
          let total = 0;
          for (const g of groups.values()) {
            g.first = total;
            total += g.count;
          }
          stats.instances = total;
          if (total === 0) return;
          if (upload.length < total * INSTANCE_FLOATS) {
            upload = new Float32Array(Math.max(total * INSTANCE_FLOATS, upload.length * 2));
            drawn = new Float32Array((2 * upload.length) / INSTANCE_FLOATS);
          }
          const numbers = new Uint32Array(drawn.buffer);
          for (const g of groups.values()) {
            upload.set(g.data.subarray(0, g.count * INSTANCE_FLOATS), g.first * INSTANCE_FLOATS);
            for (let i = 0, n = g.first; i < g.count; i++, n++) {
              numbers[2 * n] = n;
              drawn[2 * n + 1] = g.fades[i]!;
            }
          }
          const wetnessVersion = resources.version('ocean.wetness');
          if (!buffer || !drawnBuffer || capacity < total || wetnessVersion !== boundWetness) {
            if (!buffer || !drawnBuffer || capacity < total) {
              buffer?.destroy();
              drawnBuffer?.destroy();
              capacity = Math.max(64, 2 ** Math.ceil(Math.log2(total)));
              buffer = createBufferChecked(device, { label: `mesh.batch.${label}`, size: capacity * INSTANCE_FLOATS * 4, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST }, reportError);
              drawnBuffer = createBufferChecked(device, { label: `mesh.drawn.${label}`, size: capacity * 8, usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST }, reportError);
            }
            boundWetness = wetnessVersion;
            bindGroup = batchGroup(label, buffer, atEye, drawnBuffer);
          }
          device.queue.writeBuffer(buffer, 0, upload, 0, total * INSTANCE_FLOATS);
          device.queue.writeBuffer(drawnBuffer, 0, drawn, 0, 2 * total);
        },

        drawGBuffer(pass) {
          stats.triangles = 0;
          if (!bindGroup || stats.instances === 0) return;
          pass.setBindGroup(1, bindGroup);
          for (const g of groups.values()) {
            if (g.count === 0) continue;
            const lod = g.model.lods[g.lod]!;
            let bound = false;
            let i = 0;
            while (i < g.count) {
              if (!(g.flags[i]! & 1)) {
                i++;
                continue;
              }
              let j = i + 1;
              while (j < g.count && g.flags[j]! & 1) j++;
              drawSeen(pass, g.model, lod, g.first + i, j - i, bound);
              bound = true;
              stats.triangles += (lod.indexCount / 3) * (j - i);
              i = j;
            }
          }
        },

        drawShadow(pass, cascade) {
          const m = cascade.viewProj;
          // Clip units per metre along u and along v (they differ in a cascade fitted to its receivers).
          const scaleU = Math.hypot(m[0]!, m[4]!, m[8]!);
          const scaleV = Math.hypot(m[1]!, m[5]!, m[9]!);
          drawCasters(pass, (g, k) => {
            if (!cascade.everyFrame && !heldInTurn(g.moved[k]!, cascade.texelSize)) return false;
            const o = k * 4;
            const r = g.spheres[o + 3]!;
            if (r < 0.5 * cascade.texelSize) return false;
            const x = g.spheres[o]!;
            const y = g.spheres[o + 1]!;
            const z = g.spheres[o + 2]!;
            return Math.abs(m[0]! * x + m[4]! * y + m[8]! * z + m[12]!) < 1 + r * scaleU && Math.abs(m[1]! * x + m[5]! * y + m[9]! * z + m[13]!) < 1 + r * scaleV;
          });
        },

        drawSpotShadow(pass, viewProj, frameIndex) {
          // Only a batch filled this frame (a feature that was switched off keeps last frame's instances).
          if (!frame || frame.frameIndex !== frameIndex) return;
          // A perspective frustum: every caster whose bounding sphere is inside its six planes.
          const m = viewProj;
          const planes: number[][] = [];
          const row = (i: number): number[] => [m[i]!, m[4 + i]!, m[8 + i]!, m[12 + i]!];
          const r0 = row(0);
          const r1 = row(1);
          const r2 = row(2);
          const r3 = row(3);
          for (const p of [r3.map((v, i) => v + r0[i]!), r3.map((v, i) => v - r0[i]!), r3.map((v, i) => v + r1[i]!), r3.map((v, i) => v - r1[i]!), r2, r3.map((v, i) => v - r2[i]!)]) {
            const l = Math.hypot(p[0]!, p[1]!, p[2]!) || 1;
            planes.push(p.map((v) => v / l));
          }
          drawCasters(pass, (g, k) => {
            const o = k * 4;
            const x = g.spheres[o]!;
            const y = g.spheres[o + 1]!;
            const z = g.spheres[o + 2]!;
            const r = g.spheres[o + 3]!;
            for (const p of planes) if (p[0]! * x + p[1]! * y + p[2]! * z + p[3]! < -r) return false;
            return true;
          });
        },

        destroy() {
          batches.delete(batch);
          buffer?.destroy();
          drawnBuffer?.destroy();
          buffer = drawnBuffer = null;
          bindGroup = null;
          groups.clear();
        },
      };

      /** Draw the shadow casters that `visibleIn` keeps (castShadow flag first). */
      const drawCasters = (pass: GPURenderPassEncoder, visibleIn: (g: Group, k: number) => boolean): void => {
          if (!bindGroup || stats.instances === 0) return;
          const draw = casters(pass, bindGroup);
          for (const g of groups.values()) {
            if (g.count === 0) continue;
            const lod = g.model.lods[g.lod]!;
            // An EMPTY level of detail is a model's way of saying "nothing from this far" (a window's glass, a
            // small panel: its far LOD has no triangles). It casts nothing, and a draw of 0 indices is never
            // submitted: WebGPU warns about one ("... with an index count of 0 is unusual", request shell-menu-5:
            // the G-buffer walks the material groups and an empty LOD has none, so only the shadow passes did it).
            if (lod.indexCount === 0) continue;
            const visible = (k: number): boolean => (g.flags[k]! & 2) !== 0 && visibleIn(g, k);
            let i = 0;
            while (i < g.count) {
              if (!visible(i)) {
                i++;
                continue;
              }
              let j = i + 1;
              while (j < g.count && visible(j)) j++;
              draw(g.model, lod, g.first + i, j - i);
              stats.shadowTriangles += (lod.indexCount / 3) * (j - i);
              i = j;
            }
          }
      };
      batches.add(batch);
      return batch;
    },

    createStands(label) {
      const stands = createStandBatch<ModelImpl>({
        device, label, reportError,
        version: () => resources.version('ocean.wetness'),
        group: batchGroup,
        seen(pass, group) {
          pass.setBindGroup(1, group);
          return (model, first, n) => drawSeen(pass, model, model.lods[0]!, first, n, false);
        },
        casters(pass, group) {
          const draw = casters(pass, group);
          return (model, first, n) => draw(model, model.lods[0]!, first, n);
        },
      });
      batches.add(stands);
      return { ...stands, destroy: () => void (batches.delete(stands), stands.destroy()) };
    },
  };
  return system;
}

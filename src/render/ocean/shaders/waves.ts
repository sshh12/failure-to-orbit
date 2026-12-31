/**
 * WGSL chunk "ocean_waves": the per-frame ocean uniform block, the chart mapping (plane offset from the
 * reference point -> sphere offset, cancellation-free), the shared analytic swell, the FFT cascades, the quiet
 * water about a craft and splash ripples, and the displaced-surface evaluation used by the surface vertex shader and by
 * the readback compute shader (so the readback measures what is drawn; only the calm a ship leaves is not in it).
 *
 * The including module declares, before including this chunk:
 *   oceanU: OceanUniforms (uniform),  oceanDisp: texture_2d_array<f32> ('ocean.displacement'),
 *   oceanDispPrev: texture_2d_array<f32> (previous frame), oceanDeriv: texture_2d_array<f32> ('ocean.derivatives'),
 *   oceanFoam: texture_2d_array<f32>,
 * and includes "frame" (samplers).
 *
 * Conventions: all wave maths is in BODY-FIXED axes; plane coordinates (x along e = east, y along f = north
 * at the anchor) are offsets from the frame's reference point c (the camera's nadir on the sea-level sphere);
 * cascade texture coordinates are plane coordinates / L plus the float64-reduced fraction of the reference.
 */
import { MAX_SWELL } from '../swell';
import { FOAM_LEVELS } from '../foamCriterion';
import { CASCADE_COUNT, CASCADE_MIPS, LONG_LAYER } from '../spectrum';
import { WAKE_STACKS, WAKE_WINDOWS } from '../wakeMap';

export const MAX_VESSELS = 8;
export const MAX_RIPPLES = 8;
/** Number of vec4 in OceanUniforms (see packOceanUniforms). */
export const OCEAN_UNIFORM_VEC4 = 93 + WAKE_WINDOWS + WAKE_STACKS.length;
/**
 * Period (m) along and across the wind of the foam's wind streaks (surfaceWgsl.ts `oceanFoamStreaks`): a whole
 * number of the cells of each octave, so the reference point's coordinates are handed in modulo it without a seam.
 */
export const FOAM_STREAK_PERIOD = 3072;
export const OCEAN_UNIFORM_BYTES = OCEAN_UNIFORM_VEC4 * 16;

export const OCEAN_WAVES_WGSL = /* wgsl */ `
const OCEAN_MAX_SWELL = ${MAX_SWELL}u;
const OCEAN_CASCADES = ${CASCADE_COUNT}u;
const OCEAN_LONG_LAYER = ${LONG_LAYER}u;
const OCEAN_CASCADE_MIPS = ${CASCADE_MIPS}.0;
const OCEAN_MAX_VESSELS = ${MAX_VESSELS}u;
const OCEAN_MAX_RIPPLES = ${MAX_RIPPLES}u;
const OCEAN_G = 9.80665;

struct OceanCascade {
  geom: vec4f,    // x = patch length L (m), y = 1 / L, z / w = plane coordinates of the reference point / L, modulo 1
  filt0: vec4f,   // fraction of the slope variance that survives the texture filter at mips 0..3
  filt1: vec4f,   // ... at mips 4..7 (mip 8 and coarser: 0)
  stats: vec4f,   // x = slope variance, y = height RMS (m), z = band mean omega (rad/s, TMA), w = residual amplitude in the quiet water about a craft
}
struct OceanVessel {
  a: vec4f,       // the box about the craft: xy = its middle from the reference point, zw = from there to the middle of its bow (m)
  b: vec4f,       // x = its half breadth, y = its top over the still sea (m), z = radius of the quiet water about it (m; 0 = none), w = how quiet, 0..1
}
struct OceanUniforms {
  cHat: vec4f,          // xyz = unit body-fixed direction of the reference point, w = sea-level radius R (m)
  axisE: vec4f,         // xyz = chart east axis e (unit, body-fixed), w = 1 / (R |q_c|)
  axisF: vec4f,         // xyz = chart north axis f (unit), w = camera height above sea level (m, float64)
  rot0: vec4f, rot1: vec4f, rot2: vec4f,             // body-fixed -> ROOT, columns (this frame)
  prevRot0: vec4f, prevRot1: vec4f, prevRot2: vec4f, // previous frame
  refRel: vec4f,        // xyz = reference point - camera (ROOT axes, m), w = frame body index
  refRelPrev: vec4f,    // xyz = reference point - previous camera (previous ROOT axes), w = 1 when valid
  fade: vec4f,          // x = fadeStart, y = fadeEnd, z = radius of complete wave detail, w = lift of the flat band surface (m)
  wind: vec4f,          // x = U10 (m/s), y = Cox-Munk mean square slope, z = slope variance below the finest cascade, w = choppiness (already in the textures)
  time: vec4f,          // x = tau = frac(t / T), y = tau of the previous frame, z = T (s), w = dt (s)
  glint: vec4f,         // x = reactive-mask value inside the sun's glitter path, y = slope variance left to the lobe below every wave layer, z = factor on the wave detail from the camera's height (1 low .. 0 high), w = profiling: terms of the near pass switched off (bits; 0 normally)
  shore: vec4f,         // x = shore foam depth (m), y = refraction distortion, z = chromatic offset, w = threshold of the whitecaps' criterion for a pixel without the foam map
  counts: vec4u,        // x = swell components, y = vessels, z = ripples, w = flags (bit 0 = the wakes' map has the waves ships make, bit 1 = something in the air may throw its shadow anywhere on the sea, bits 8..11 = debug view, bits 16..20 = wave layers updated this frame)
  wake: array<vec4f, ${WAKE_WINDOWS}>,   // the windows of the wakes' map (wakeMap.ts), stack by stack, finest first: xy = middle from the reference point (m), z = 1 / texel (1/m), w = texels along a side (0 = no wakes)
  wakeStacks: array<vec4f, ${WAKE_STACKS.length}>,   // xy = middle of a stack of them (m), z = 1 / its finest texel (1/m; 0 = there is none), w = how many times finer that is than was asked for, as a power of two (0..1)
  swellDirK: array<vec4f, ${MAX_SWELL}>,    // xyz = unit body-fixed direction, w = wavenumber k
  swellAmpPhase: array<vec4f, ${MAX_SWELL}>, // x = amplitude, y = phase at the reference point now, z = d . cHat, w = phase one frame earlier
  cascades: array<OceanCascade, ${CASCADE_COUNT}>,
  vessels: array<OceanVessel, ${MAX_VESSELS}>,
  ripples: array<vec4f, ${MAX_RIPPLES}>,     // impacts: xy = plane offset from the reference point, z = age now (s), w = hull radius R0 (m, to the centimetre) + 0.0099 x strength (0..1)
  rippleParams: vec4f,  // x = wavenumber k, y = lifetime (s), z = group speed (m/s), w = omega (rad/s)
  misc: vec4f,          // x = sea level above the reference radius (m), y = wave height bound (m), z = FFT chop scale (1; a debug hook), w = largest TAA reactive value
  // Capillary detail layers: the finest cascade compressed by 'scale' and rotated, slopes x 'amplitude'.
  detail: array<vec4f, 2>,   // x = scale, y = cos(rotation), z = sin(rotation), w = slope amplitude
  detailOrigin: vec4f,       // xy / zw = texture coordinates of the reference point for layer 0 / 1, modulo 1
  field: vec4f,              // roughness-field texture: xy = plane offset of its centre from the reference point, z = extent (m), w = 1 / extent
  // Long-wave normals layer (layer OCEAN_LONG_LAYER of the wave arrays): slopes only, two rotated copies.
  long: OceanCascade,        // geom = (L, 1 / L, 0, 0), filt0 / filt1, stats = (slope variance, height RMS, band mean omega, 0)
  longRot: vec4f,            // xy = (cos, sin) of copy 0's rotation, zw = copy 1's
  longOrigin: vec4f,         // xy / zw = texture coordinates of the reference point for copy 0 / 1, modulo 1
  foam: vec4f,               // x = share of the residual foam's density that shows, y = albedo of the thinnest lace relative to fresh foam, z = ring-wave height at a hull's radius / that radius, w = lifetime of an impact's foam (s)
  surf: vec4f,               // x = depth where the swell breaks (m), y = bore phase per sqrt(m) of depth, z = bores per repeat period, w = spread of an impact's foam (hull radii)
  // Foam map levels (foamMap.ts): xy = plane offset of the centre of texel (0, 0) from the reference point (m),
  // z = texel (m), w = 1 when the level holds foam this frame.
  foamLevel: array<vec4f, ${FOAM_LEVELS}>,
  // The foam's wind streaks: xy = (sin, cos) of the wind's compass direction (the data's windDir, as the foam map's
  // trail takes it; plane axes x = east, y = north), z / w = the reference point's coordinates along / across it
  // modulo FOAM_STREAK_PERIOD (m).
  streak: vec4f,
  // Whitecaps read off the waves (foamCriterion.ts foamRead): xy = 1 / standard deviation of the criterion and of the slope
  // along the wind, z = threshold, w = the roller's life (rad of the wave); capFoam xy = decay of the breaker's foam and of
  // what it leaves (1/rad), z = breaking per standard deviation over the threshold.
  cap: vec4f,
  capFoam: vec4f,
}

fn oceanRot(v: vec3f) -> vec3f { return oceanU.rot0.xyz * v.x + oceanU.rot1.xyz * v.y + oceanU.rot2.xyz * v.z; }
fn oceanRotPrev(v: vec3f) -> vec3f { return oceanU.prevRot0.xyz * v.x + oceanU.prevRot1.xyz * v.y + oceanU.prevRot2.xyz * v.z; }
fn oceanRotInv(v: vec3f) -> vec3f { return vec3f(dot(v, oceanU.rot0.xyz), dot(v, oceanU.rot1.xyz), dot(v, oceanU.rot2.xyz)); }

/// Offset R (n - cHat) (body-fixed, m) of the sphere point at plane offset p from the reference point.
/// Cancellation-free for any |p| up to hundreds of km (rendering-design 2.3).
fn oceanSphereOffset(p: vec2f) -> vec3f {
  let c = oceanU.cHat.xyz;
  let d = (oceanU.axisE.xyz * p.x + oceanU.axisF.xyz * p.y) * oceanU.axisE.w;
  let e = 2.0 * dot(c, d) + dot(d, d);
  let s = sqrt(1.0 + e);
  let inv = -e / (s * (1.0 + s));
  return (d * (1.0 + inv) + c * inv) * oceanU.cHat.w;
}
/// Unit up (body-fixed) at a sphere offset.
fn oceanUpAt(delta: vec3f) -> vec3f { return normalize(oceanU.cHat.xyz + delta / oceanU.cHat.w); }

fn oceanWrapPhase(ph: f32) -> f32 { return ph - TWO_PI * floor(ph / TWO_PI); }

struct OceanSwellSample {
  height: f32,        // m
  grad: vec3f,        // tangential gradient of the height (body-fixed, m/m)
  disp: vec2f,        // horizontal (Gerstner) particle displacement in plane axes (m), for the Lagrangian chop
  variance: f32,      // slope variance carried by the components at this filter width
}

/// The shared swell at sphere offset 'delta' (body-fixed, m) and unit up 'up'. prev = evaluate one frame earlier.
/// 'filterWidth' (m) band-limits each component (0 = exact, the physics surface). Mirrors oceanSwellHeight.
fn oceanSwellEval(delta: vec3f, up: vec3f, filterWidth: f32, prev: bool) -> OceanSwellSample {
  return oceanSwellEvalAlong(delta, up, filterWidth, vec4f(0.0), prev);
}
/// The same with an anisotropic band limit: 'stretch.xyz' = unit horizontal direction (body-fixed) along which the
/// filter is 'stretch.w' (m) wide instead of 'filterWidth' (a pixel's footprint on the sea is long along the view).
/// A component is filtered with the width along its own direction of travel, exp(-(k w)^2 / 2): under 1 % of a
/// wave two filter widths long is left, so nothing near the sampling limit survives to alias.
fn oceanSwellEvalAlong(delta: vec3f, up: vec3f, filterWidth: f32, stretch: vec4f, prev: bool) -> OceanSwellSample {
  var o: OceanSwellSample;
  o.height = 0.0;
  o.grad = vec3f(0.0);
  o.disp = vec2f(0.0);
  o.variance = 0.0;
  let invR = 1.0 / oceanU.cHat.w;
  for (var i = 0u; i < min(oceanU.counts.x, OCEAN_MAX_SWELL); i++) {
    let dk = oceanU.swellDirK[i];
    let ap = oceanU.swellAmpPhase[i];
    let dd = dot(dk.xyz, delta);
    let dn = ap.z + dd * invR;
    let sinAng = sqrt(max(0.0, 1.0 - dn * dn));
    let w = smoothstep(0.15, 0.5, sinAng);
    if (w == 0.0) { continue; }
    let ph = oceanWrapPhase(select(ap.y, ap.w, prev) + dk.w * dd);
    // d(phase)/d(surface position) = k (d - (d . n) n): the component's wavevector on the sphere.
    let kt = dk.xyz - up * dot(dk.xyz, up);
    let dir = kt / max(length(kt), 1e-6);
    let al = abs(dot(dir, stretch.xyz));
    let fwd = sqrt(sq(stretch.w * al) + sq(filterWidth) * (1.0 - al * al));
    let band = exp(-0.5 * sq(dk.w * fwd));
    let a = ap.x * w * band;
    let c = cos(ph);
    let s = sin(ph);
    o.height += a * c;
    o.grad += -a * dk.w * s * kt;
    o.disp += -a * s * vec2f(dot(dir, oceanU.axisE.xyz), dot(dir, oceanU.axisF.xyz));
    o.variance += 0.5 * sq(a * dk.w * sinAng);
  }
  return o;
}

/// TMA depth factor (amplitude) of a cascade band in water of depth 'h' (m): sqrt(Phi(omega sqrt(h / g))).
fn oceanTma(c: u32, h: f32) -> f32 { return oceanTmaOmega(oceanU.cascades[c].stats.z, h); }
/// The same for a band of mean angular frequency 'omega' (rad/s).
fn oceanTmaOmega(omega: f32, h: f32) -> f32 {
  let wh = omega * sqrt(max(h, 0.0) / OCEAN_G);
  var phi = 1.0;
  if (wh < 1.0) { phi = 0.5 * wh * wh; } else if (wh < 2.0) { phi = 1.0 - 0.5 * sq(2.0 - wh); }
  return sqrt(phi);
}

/// How quiet the water is at plane offset p for a craft that floats there, 0..1. (Not about a ship: see oceanWakeAt.)
fn oceanQuiet(p: vec2f) -> f32 {
  var q = 0.0;
  for (var i = 0u; i < min(oceanU.counts.y, OCEAN_MAX_VESSELS); i++) {
    let v = oceanU.vessels[i];
    if (v.b.z > 0.0) { q = max(q, (1.0 - smoothstep(1.3 * v.b.z, 2.0 * v.b.z, distance(p, v.a.xy))) * v.b.w); }
  }
  return q;
}

/// Hull radius R0 (x) and strength 0..1 (y) of an impact from the w of its entry in oceanU.ripples.
fn oceanImpact(w: f32) -> vec2f {
  let c = w * 100.0;
  let r0 = floor(c + 0.004);
  return vec2f(r0 * 0.01, clamp((c - r0) / 0.99, 0.0, 1.0));
}

/// The water's answer to a vessel entering it, around each impact still alive: height and
/// plane-space gradient at plane offset p. prev = one frame earlier.
///  - Ring waves: a train of three to four crests that leaves the hull's radius R0 (the first crest stands there
///    after 0.3 s) and runs out at 0.8 of the waves' phase speed, 'foam.z' x R0 x strength high at R0, falling as
///    sqrt(R0 / r) and e^(-t / 6 s), gone by rippleParams.y.
///  - At the centre the cavity (0.3 R0 x strength deep for the first 0.4 s; the hull stands in it) and the rebound, a
///    ring of water against the hull between 0.35 and 1 s (oceanImpactCentre).
fn oceanRipples(p: vec2f, prev: bool) -> vec3f {
  var o = vec3f(0.0);
  let k = oceanU.rippleParams.x;
  let life = oceanU.rippleParams.y;
  let cg = oceanU.rippleParams.z;
  let omega = oceanU.rippleParams.w;
  for (var i = 0u; i < min(oceanU.counts.z, OCEAN_MAX_RIPPLES); i++) {
    let r = oceanU.ripples[i];
    let age = r.z - select(0.0, oceanU.time.w, prev);
    if (age <= 0.0 || age >= life) { continue; }
    let im = oceanImpact(r.w);
    let r0 = im.x;
    let rel = p - r.xy;
    let dist = length(rel);
    let dir = rel / max(dist, 1e-3);
    let front = r0 + 1.6 * cg * age;
    let width = 1.6 * TWO_PI / k + 0.15 * (front - r0);
    let fall = sqrt(r0 / max(dist, r0)) * exp(-age / 6.0) * (1.0 - smoothstep(0.75 * life, life, age)) * smoothstep(0.0, 0.3, age);
    let a = oceanU.foam.z * r0 * im.y * exp(-sq((dist - front) / width)) * fall;
    let ph = k * (dist - r0) - omega * age;
    o.x += a * cos(ph);
    o.y += -a * k * sin(ph) * dir.x;
    o.z += -a * k * sin(ph) * dir.y;
    if (age < 1.0) {
      let c = oceanImpactCentre(age, dist, im);
      o.x += c.x;
      o.y += c.y * dir.x;
      o.z += c.y * dir.y;
    }
  }
  return o;
}

/// THE REBOUND (round terrain-sea 5): the water the hull pushed aside rushes back as the cavity closes and rises in a
/// RING AGAINST THE HULL - its crest OCEAN_REBOUND_HEIGHT R x strength high (between 0.35 and 1 s), standing just
/// outside the hull and moving out as it falls, OCEAN_REBOUND_WIDTH R wide. (Until then a Gaussian dome 0.5 R high OVER
/// the centre: over a capsule sunk in its cavity a hemisphere that swallowed it from +0.5 to +0.8 s, white with the
/// impact's thick foam.) x = the crest's height over R x strength, y = its distance from the centre over R.
const OCEAN_REBOUND_HEIGHT = 0.35;
const OCEAN_REBOUND_WIDTH = 0.45;
fn oceanReboundShape(age: f32) -> vec2f {
  let up = smoothstep(0.35, 0.55, age) * (1.0 - smoothstep(0.75, 1.0, age));
  return vec2f(OCEAN_REBOUND_HEIGHT * up, 1.1 + 0.7 * smoothstep(0.35, 1.0, age));
}

/// The cavity and the rebound of an impact (im: oceanImpact: R and strength) at distance dist from its centre, age (s)
/// under 1: height (x, m) and its derivative along the distance (y). The cavity: 0.3 R x strength deep at the centre for
/// the first 0.4 s, 0.9 R wide (the hull stands in it); the rebound: oceanReboundShape.
fn oceanImpactCentre(age: f32, dist: f32, im: vec2f) -> vec2f {
  let r0 = im.x;
  let cav = -0.3 * r0 * im.y * (1.0 - smoothstep(0.25, 0.45, age));
  let g = exp(-sq(dist / (0.9 * r0)));
  let rb = oceanReboundShape(age);
  let w = OCEAN_REBOUND_WIDTH * r0;
  let x = (dist - rb.y * r0) / w;
  let a = rb.x * r0 * im.y * exp(-x * x);
  return vec2f(cav * g + a, cav * g * (-2.0 * dist / sq(0.9 * r0)) + a * (-2.0 * x / w));
}

/// Cascade texture coordinates of plane offset p.
fn oceanCascadeUv(c: u32, p: vec2f) -> vec2f {
  let g = oceanU.cascades[c].geom;
  return g.zw + p * g.y;
}

struct OceanFftSample {
  disp: vec3f,     // x / z = horizontal displacement along e / f (m), y = height (m)
  dxdz: f32,       // d Dx / d y (cross term of the Jacobian)
}

/// FFT displacement at plane offset p, band-limited to 'filterWidth' (m) by the texture mip, with per-cascade
/// amplitude factors 'amp' (damping x TMA x detail). prev = the previous frame's field.
fn oceanFftDisplacement(p: vec2f, filterWidth: f32, amp: vec4f, prev: bool) -> OceanFftSample {
  var o: OceanFftSample;
  o.disp = vec3f(0.0);
  o.dxdz = 0.0;
  for (var c = 0u; c < OCEAN_CASCADES; c++) {
    if (amp[c] == 0.0) { continue; }
    let g = oceanU.cascades[c].geom;
    let lod = clamp(log2(max(filterWidth * 256.0 * g.y, 1e-6)), 0.0, OCEAN_CASCADE_MIPS - 1.0);
    let uv = oceanCascadeUv(c, p);
    var t: vec4f;
    if (prev) { t = textureSampleLevel(oceanDispPrev, linearRepeat, uv, c, lod); }
    else { t = textureSampleLevel(oceanDisp, linearRepeat, uv, c, lod); }
    o.disp += t.xyz * amp[c];
    o.dxdz += t.w * amp[c];
  }
  return o;
}

/// Fraction (0..1) of complete wave detail at eye distance d: 1 inside fade.z, 0 from 0.98 fadeStart on (the last
/// 2 % before fadeStart are already the flat surface with the far sheet's own inputs: there the two passes must give
/// the same pixel, and a sparkle is a count of facets, which a normal tilted in the fourth digit can change by one);
/// and 0 everywhere for a camera so high that no pixel resolves more than the far-wave bank of brdf_water draws.
fn oceanDetail(d: f32) -> f32 { return (1.0 - smoothstep(oceanU.fade.z, 0.98 * oceanU.fade.x, d)) * oceanU.glint.z; }

/// Height of the shared swell at sphere offset 'delta' as it was 'back' seconds ago (deep-water dispersion; for the
/// foam a breaking swell crest leaves behind, not for the drawn surface).
fn oceanSwellHeightBack(delta: vec3f, back: f32) -> f32 {
  var h = 0.0;
  let invR = 1.0 / oceanU.cHat.w;
  for (var i = 0u; i < min(oceanU.counts.x, OCEAN_MAX_SWELL); i++) {
    let dk = oceanU.swellDirK[i];
    let ap = oceanU.swellAmpPhase[i];
    let dd = dot(dk.xyz, delta);
    let dn = ap.z + dd * invR;
    let w = smoothstep(0.15, 0.5, sqrt(max(0.0, 1.0 - dn * dn)));
    h += ap.x * w * cos(ap.y + dk.w * dd + sqrt(OCEAN_G * dk.w) * back);
  }
  return h;
}

struct OceanSurfacePoint {
  delta: vec3f,      // final sphere offset of the displaced point from the reference (body-fixed, m), on the sea-level sphere
  up: vec3f,         // unit up there
  height: f32,       // total height above the sea-level sphere (m)
  swell: f32,        // swell part of it (oceanSwellHeight at the final horizontal position)
  fft: f32,          // FFT part (render-only)
  ripple: f32,       // splash ripple part (render-only)
  finalPlane: vec2f, // final horizontal position, plane offset (m)
  swellGrad: vec3f,  // tangential gradient of the swell part there (body-fixed, m/m), at the filter width
  swellVar: f32,     // slope variance the swell carries at that filter width
}

/// The displaced surface for Lagrangian plane offset p0: horizontal Gerstner motion of the swell plus FFT chop
/// move the point to p = p0 + D; the height is the swell evaluated AT p (so the drawn surface's height at any
/// horizontal position equals oceanSwellHeight there) plus the FFT height carried from p0 plus ripples.
fn oceanSurfaceAt(p0: vec2f, filterWidth: f32, detail: f32, amp: vec4f, prev: bool) -> OceanSurfacePoint {
  let delta0 = oceanSphereOffset(p0);
  return oceanSurfaceFrom(p0, delta0, oceanUpAt(delta0), filterWidth, detail, amp, prev);
}

/// oceanSurfaceAt with the Lagrangian point's sphere offset and up already known (shared by this and the
/// previous frame's evaluation of the same vertex).
fn oceanSurfaceFrom(p0: vec2f, delta0: vec3f, up0: vec3f, filterWidth: f32, detail: f32, amp: vec4f, prev: bool) -> OceanSurfacePoint {
  var o: OceanSurfacePoint;
  if (detail <= 0.0) {
    // Between fadeStart and fadeEnd the surface is the flat sea-level sheet.
    o.delta = delta0;
    o.up = up0;
    o.height = 0.0;
    o.swell = 0.0;
    o.fft = 0.0;
    o.ripple = 0.0;
    o.finalPlane = p0;
    o.swellGrad = vec3f(0.0);
    o.swellVar = 0.0;
    return o;
  }
  let sw0 = oceanSwellEval(delta0, up0, filterWidth, prev);
  let f = oceanFftDisplacement(p0, filterWidth, amp * detail, prev);
  let p = p0 + (sw0.disp * detail + f.disp.xz);
  o.finalPlane = p;
  o.delta = oceanSphereOffset(p);
  o.up = oceanUpAt(o.delta);
  let sw = oceanSwellEval(o.delta, o.up, filterWidth, prev);
  let rp = oceanRipples(p, prev);
  o.swell = sw.height * detail;
  o.swellGrad = sw.grad * detail;
  o.swellVar = sw.variance * detail * detail;
  o.fft = f.disp.y;
  o.ripple = rp.x * detail;
  o.height = o.swell + o.fft + o.ripple;
  return o;
}

/// 1 when wave layer c (a cascade, or OCEAN_LONG_LAYER) is updated this frame, 0 when no pixel can resolve it.
fn oceanLayerOn(c: u32) -> f32 { return f32((oceanU.counts.w >> (16u + c)) & 1u); }

/// Per-cascade amplitude factors (quiet water about a craft x TMA in water of depth h) at plane offset p.
fn oceanAmplitudes(p: vec2f, h: f32) -> vec4f {
  var a = vec4f(1.0);
  let q = oceanQuiet(p);
  for (var c = 0u; c < OCEAN_CASCADES; c++) { a[c] = mix(1.0, oceanU.cascades[c].stats.w, q) * oceanTma(c, h) * oceanU.misc.z * oceanLayerOn(c); }
  return a;
}

/// Filtered fraction of cascade c's slope variance at (fractional) mip level l.
fn oceanFilteredFraction(c: u32, l: f32) -> f32 { return oceanFilteredFractionOf(oceanU.cascades[c], l); }
fn oceanFilteredFractionOf(cs: OceanCascade, l: f32) -> f32 {
  let li = clamp(l, 0.0, 8.0);
  let i0 = u32(floor(li));
  let t = li - f32(i0);
  var v = array<f32, 9>(cs.filt0.x, cs.filt0.y, cs.filt0.z, cs.filt0.w, cs.filt1.x, cs.filt1.y, cs.filt1.z, cs.filt1.w, 0.0);
  return mix(v[min(i0, 8u)], v[min(i0 + 1u, 8u)], t);
}
`;

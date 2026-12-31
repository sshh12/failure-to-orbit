/**
 * Forward near-field water (`drawWater`): the CDLOD patch mesh on the chart, displaced by swell + FFT chop +
 * ripples in the vertex shader, shaded per pixel by the shared brdf_water with the same lighting terms as the
 * deferred pass (sun x eclipse x transmittance x cloud shadow x cascade shadow, sky irradiance, planetshine,
 * local lights, map fill light), plus what only the near field can do: resolved wave normals with their
 * footprint-filtered variance, refraction of the seabed from 'scene.colorCopy' / 'scene.depthOpaque' with a
 * chromatic offset in the shallows and caustics on the bed, foam (whitecaps of the foam map, surf, wake, all
 * drawn through the foam lace), reflections of vessels. The hand-over: detail, refraction and
 * depth-based foam fade to zero by fadeStart; between fadeStart and fadeEnd the surface is the flat sea-level
 * sheet with the radiance brdf_water gave the sheet's own G-buffer inputs in the deferred pass (read from
 * 'scene.colorCopy'), opacity falling from 1 to 0.
 */
import { FOAM_LEVELS, FOAM_MAP_DISTANCE, FOAM_MAP_PIXEL, FOAM_PAST, FOAM_READ_PIXEL, FOAM_SEEN, FOAM_SEEN_WEIGHTS, FOAM_SIZE } from '../foamCriterion';
import { LACE_SIZE } from '../foamLace';
import { LOD_RANGE, MORPH_FRACTION, PATCH_CELLS } from '../nearField';
import { WAKE_FINEST, WAKE_RIM, WAKE_STACKS, WAKE_TEXELS, WAKE_WINDOWS } from '../wakeMap';
import { FOAM_STREAK_PERIOD } from './waves';

/**
 * A wave layer filtered beyond this mip keeps under 0.1 % of its slope variance (filteredSlopeFraction): its slopes
 * are not sampled (their variance is unresolved, in the GGX lobe). A layer that no pixel of the frame can see
 * sharper than this is not even updated (oceanFeature).
 */
export const OCEAN_LOD_CUT = 4.5;
/** The lace is sampled a second time this many times smaller (the tile stays periodic): bubbles close to the camera. */
export const LACE_FINE = 9;
/**
 * Lace tiles per long-wave patch (a whole number, so the tile stays fixed to the planet: 1638.4 m / 97 = 16.9 m,
 * against cascade periods of 1170, 282, 72.5 and 18.2 m).
 */
export const LACE_TILES = 97;

/**
 * `measure`: the pass with the debug views of the foam's measure (whiteCard, foamRadiance, surfAge; round
 * second-site 3; impact, round terrain-sea 5). THEY ARE NOT IN THE PASS THAT IS DRAWN (round terrain-sea 4, job b4-k1b): their code in the shader,
 * drawn or not, made the near pass of every pixel 0.23 ms dearer at the splashdown (0.34 above the coast) - compiled
 * out, the round's pass cost what it cost before the round; taken where their inputs were at hand instead (job b4-k1c)
 * it cost as much again. The feature makes the measuring pipeline only when one of them is asked for (oceanFeature).
 */
export const SURFACE_PIPELINE_WGSL = (sceneBindings: string, measure = false): string => /* wgsl */ `
#include "frame"
#include "gbuffer"
#include "brdf"
#include "eclipse"
#include "local_lights"
#include "atmosphere_common"
#include "shadows"
#include "cloud_shadow"
${sceneBindings}
@group(2) @binding(0) var<uniform> oceanU: OceanUniforms;
@group(2) @binding(1) var<storage, read> oceanPatches: array<vec4f>;
@group(2) @binding(2) var oceanDisp: texture_2d_array<f32>;
@group(2) @binding(3) var oceanDispPrev: texture_2d_array<f32>;
@group(2) @binding(4) var oceanDeriv: texture_2d_array<f32>;
@group(2) @binding(5) var oceanFoam: texture_2d_array<f32>;   // the foam map (foamMap.ts): r = breaker, g = what it left, b = the roller
@group(2) @binding(6) var oceanWake: texture_2d_array<f32>;   // the wakes' map (wakeMap.ts): white water, calm; slopes
@group(2) @binding(7) var oceanSampler: sampler;   // trilinear, repeat, 4x anisotropic
@group(2) @binding(8) var oceanField: texture_2d<f32>; // roughness field of brdf_water, baked over the near field (fieldWgsl.ts)
@group(2) @binding(9) var oceanLace: texture_2d<f32>;  // the foam lace (foamLace.ts): r = E[T], g = E[T^2], ba = gradient of T per tile
@group(2) @binding(10) var oceanCloudGrid: texture_2d<f32>; // the mirror's cloud terms per screen cell (cloudGridWgsl.ts)
#include "ocean_waves"
#include "ocean_water_forward"

const OCEAN_LOD_RANGE = ${LOD_RANGE.toFixed(4)};
const OCEAN_MORPH = ${MORPH_FRACTION.toFixed(4)};
const OCEAN_PATCH_CELLS = ${PATCH_CELLS.toFixed(1)};
const OCEAN_DEEP = 10000.0;
// The band is evaluated by the forward pass out to this multiple of fadeStart, beyond it read from the deferred pass.
const OCEAN_BAND_EVAL = 1.05;
const OCEAN_LOD_CUT = ${OCEAN_LOD_CUT.toFixed(2)};
// Below this the vertical march finds the seabed under a water point; deeper water changes neither the TMA
// attenuation (every band at full strength from about 15 m) nor the surf.
const OCEAN_VERTICAL_REACH = 24.0;
const OCEAN_FOAM_LEVELS = ${FOAM_LEVELS};
const OCEAN_FOAM_SIZE = ${FOAM_SIZE}.0;
const OCEAN_LACE_SIZE = ${LACE_SIZE}.0;
const OCEAN_LACE_FINE = ${LACE_FINE}.0;
const OCEAN_LACE_TILES = ${LACE_TILES}.0;
// Slopes of the summed wave layers are limited softly from this slope on (a wave steeper than about 0.45 breaks).
const OCEAN_SLOPE_KNEE = 0.4;
// Widths on the ground (m) of the swash's white running edge and of its film of bubbles, whatever the beach's slope.
const OCEAN_LIP_BAND_M = 0.5;
const OCEAN_SWASH_BAND_M = 9.0;
// THE SURF'S FOAM (second-site builder 3): a coverage that is born where a crest breaks, thick only
// in a narrow band there, thinning behind it into lace whose holes grow, then streaks, then nothing, carried by the
// water. Its constants:
// - the film of water (m) from which foam rides at its full density; a thinner film carries proportionally less (over a
//   rock awash or the back of a swash the foam thins with the water that carries it, and where there is no water
//   there is none: its edge is as soft as the film's);
const OCEAN_SURF_CARRY_M = 0.05;
// - the share of the surface a breaking crest's foam covers where it has just broken (the lace keeps its holes: never
//   a solid sheet) and, of that, the share it keeps making while the crest stays over shallow water past its break;
const OCEAN_SURF_DENSITY = 0.85;
const OCEAN_SURF_HELD = 0.6;
// - the time constant (s) of the foam's death once the crest has left: its density (the lace's threshold) falls by e
//   in a second, under the dissolve by about 2.5 s; its strands gather into the wind's streaks meanwhile;
const OCEAN_SURF_LIFE_S = 1.0;
// - the speed (m/s) at which what a crest or a bore leaves drifts shoreward with the water, along the swell: the
//   lace's noise is moved by it times the foam's age (advected, not a mask laid on the ground);
const OCEAN_SURF_DRIFT_MPS = 1.2;
// - how far surf foam past its break is a film of bubbles (thinner, no solid cores) rather than a thick layer;
const OCEAN_SURF_FILMY = 0.7;
// - the mean of what a bore leaves (boreLeft below, over its phase): what a pixel that does not resolve the bores sees.
const OCEAN_BORE_MEAN = 0.255;
// THE WHITECAPS' LACE: tiles of it per metre along and across the wind (whole numbers in the streaks' period), three
// times longer than wide: the wind draws what a breaker leaves out into tails.
const OCEAN_TAIL_LACE = vec2f(118.0, 341.0) / ${FOAM_STREAK_PERIOD}.0;
// THE SWELL AGAINST A STEEP ROCK FACE over deep water (round terrain-sea 4): the band (m of horizontal way from the face)
// where the run-up's foam lies, the width next to the face where it is thick when a crest arrives, and the height (m)
// over sea level the face lets the run-up carry before it breaks into white.
const OCEAN_WALL_BAND_M = 6.0;
const OCEAN_WALL_THICK_M = 1.5;
const OCEAN_WALL_CARRY_M = 0.1;
// ROCK AT THE WATERLINE (round terrain-sea 5): the probes stand this high (m) over the sea, and only water shallower than
// this (m) looks for a face (the open sea never does).
const OCEAN_WALL_PROBE_UP_M = 0.6;
const OCEAN_WALL_DEPTH_M = 12.0;
// Distances (m) up and down the bed's slope at which rock over the sea shelters the water from the swell
// (oceanSurfSheltered: a pool, a narrow gap between rocks).
const OCEAN_SHELTER_M = array<f32, 3>(4.0, 10.0, 25.0);
// THE FOAM OF AN IMPACT (round terrain-sea 5, the lead's law for a splashdown: a dense patch of aerated water some hull
// diameters across, white where it is thick, its edge breaking into lace with holes, spreading and thinning over about
// ten seconds, still lace at +6 s). R is the hull's radius at the waterline (vessels.ts waterlineRadius):
// - the patch's reach: OCEAN_IMPACT_REACH.x R at once, growing by the data's spread (hull radii) with the time constant
//   OCEAN_IMPACT_REACH.y (s);
const OCEAN_IMPACT_REACH = vec2f(1.6, 2.5);
// - laid from OCEAN_IMPACT_LAID.x s (the spray falling back, the rebound breaking) and whole at OCEAN_IMPACT_LAID.y s;
const OCEAN_IMPACT_LAID = vec2f(0.3, 1.1);
// - from then its density (the lace's threshold) falls by e every OCEAN_IMPACT_THIN_S, from OCEAN_IMPACT_CORE at the
//   hull, and at least OCEAN_IMPACT_FILMY of it is a film of bubbles (its thick white the lace's cores, at about half
//   their opacity: the white of a dense patch was opaque, its holes dark - job b5-d3);
const OCEAN_IMPACT_THIN_S = 6.5;
const OCEAN_IMPACT_CORE = 0.85;
const OCEAN_IMPACT_FILMY = 0.5;
// - the share of the light entering it that the bubbles under the surface send back out (green-white: the red is
//   absorbed on the way): the pale water a capsule sits in, which the lace's holes show (not dark water).
const OCEAN_AERATED_SHARE = 0.25;

// What the churned water behind a ship sends back out of the light that enters it, over what the water of an impact sends
// (a few hundredths: its bubbles are fewer).
const OCEAN_WAKE_AERATED = 0.17;

// The slopes across the view that go with the seven along it in a hull's image: with their weights they have a mean of
// zero, a variance of one and nothing in common with the slopes along.
const OCEAN_IMAGE_ACROSS = array<f32, 7>(-0.41, -0.74, 1.48, 0.0, -1.48, 0.74, 0.41);

// THE WHITECAPS' CRITERION as a pixel sees it (foamCriterion.ts foamSeen): weights of its three layers.
const OCEAN_BREAKING = vec3f(${FOAM_SEEN_WEIGHTS.map((x) => x.toFixed(6)).join(', ')});
/// Share of a pixel that breaking crests make white: 'c' = the criterion's mean over it, 'seen' = the share of the
/// criterion's variance that is in that mean.
fn oceanBreaking(c: f32, seen: f32) -> f32 {
  let x = (oceanU.shore.w - c) / sqrt(max(1.0 - seen, 0.0) + ${(FOAM_SEEN.soft ** 2).toFixed(6)});
  let t = 1.0 / (1.0 + 0.33267 * abs(x));
  let q = ((0.937298 * t - 0.1201676) * t + 0.4361836) * t * exp(-0.5 * x * x) * 0.39894228;
  return ${FOAM_SEEN.white.toFixed(4)} * select(q, 1.0 - q, x < 0.0);
}
/// What the foam map would hold here (breaker, what it left, roller), read off the waves of this moment
/// (foamCriterion.ts foamRead): 'c' = the criterion, 'q' = what it was a quarter of a wave ago.
fn oceanCapRead(c: f32, q: f32) -> vec3f {
  let s = oceanU.cap.z;
  let r = length(vec2f(c, q));
  if (r <= s) { return vec3f(0.0); }
  let phase = atan2(q, c);
  let since = select(phase, phase + TWO_PI, phase < 0.0);
  let until = min(phase, 0.0);
  let past = max(until - oceanU.cap.w * vec2f(${FOAM_PAST.map(([turn]) => turn.toFixed(6)).join(', ')}), vec2f(-PI));
  // (Now, at the crest or as it stands before it, and twice in the roller's past.)
  let over = saturate((vec4f(c, r * cos(until), r * cos(past)) - s) * oceanU.capFoam.z);
  let crown = saturate((r - s) * oceanU.capFoam.z);
  let before = max(dot(over.zw, vec2f(${FOAM_PAST.map(([, share]) => share.toFixed(6)).join(', ')})), crown * exp(-oceanU.capFoam.x * (TWO_PI + until)));
  let covered = max(vec2f(over.x), crown * exp(-oceanU.capFoam.xy * since));
  return vec3f(covered, max(over.y - before, 0.0) * exp(-max(phase, 0.0) / oceanU.cap.w));
}

/// Vertical water depth (m, below sea level) of the opaque surface seen at screen uv 'uv' with reversed depth
/// 'd' along the ray of a water point at eye distance 'waterDist'; OCEAN_DEEP where it says nothing (sky,
/// or an object in front of the water). This is the depth where the VIEW RAY meets the bed (the refraction path).
fn oceanColumnDepth(uv: vec2f, d: f32, waterDist: f32) -> f32 {
  if (d <= 0.0) { return OCEAN_DEEP; }
  let p = positionFromDepth(uv, d);
  let t = length(p);
  if (t < waterDist - 0.25) { return OCEAN_DEEP; }
  let ray = p / max(t, 1e-6);
  let b = frame.bodies[i32(oceanU.refRel.w)];
  let alt = altitudeAt(t, b.cameraUp.w, b.sunDir.w, dot(ray, b.cameraUp.xyz));
  return oceanU.misc.x - alt;
}

/// What the G-buffer says about the point 'q' (camera-relative) of a vertical under the water: x = eye distance of
/// the stored surface along q's pixel minus q's own (> 0: q is still above it), y = 1 when that surface is the
/// seabed (terrain), 0 when it says nothing about the bed (an object in the water, a stray fragment, sky, off screen).
fn oceanBedProbe(q: vec3f) -> vec2f {
  let pu = projectToUv(q);
  if (pu.w <= 0.0 || any(pu.xy < vec2f(0.0)) || any(pu.xy > vec2f(1.0))) { return vec2f(0.0); }
  let size = frame.renderSize.xy;
  let px = vec2i(clamp(pu.xy * size, vec2f(0.0), size - 1.0));
  let d = textureLoad(sceneDepthOpaqueTex, px, 0);
  let id = u32(textureLoad(gbufferMaterialTex, px, 0).b * 255.0 + 0.5);
  if (d <= 0.0 || (id != MATERIAL_TERRAIN && id != MATERIAL_REGOLITH)) { return vec2f(0.0); }
  return vec2f(length(positionFromDepth((vec2f(px) + 0.5) / size, d)) - length(q), 1.0);
}

/// Water depth (m) of the seabed straight BELOW the sea-level point 'posRel' (camera-relative, ROOT; 'up' its unit
/// up), independent of the view and of anything floating or sunk in the water: the vertical is marched down through
/// the depth copy to where it passes behind the stored SEABED (samples that show an object say nothing and are
/// skipped), then the crossing is bisected. 'guess' is a depth near which the bed is expected (where the view ray
/// meets it, when the pixel shows the bed): it sets how far the march reaches. 'fallback' is returned when the
/// vertical never shows the bed (hidden, or out of the frame). A bed deeper than the march returns the end of the
/// march, a lower bound; OCEAN_DEEP when even OCEAN_VERTICAL_REACH did not reach it.
fn oceanDepthBelow(posRel: vec3f, up: vec3f, guess: f32, fallback: f32) -> f32 {
  if (guess > 2.5 * OCEAN_VERTICAL_REACH) { return OCEAN_DEEP; }
  let reach = min(2.0 * guess + 2.0, OCEAN_VERTICAL_REACH);
  var tAbove = -1.0;
  var gapAbove = 0.0;
  var tBelow = -1.0;
  var gapBelow = 0.0;
  // The deepest samples said nothing (hidden by an object, or out of the frame): the bed may lie there.
  var blind = true;
  for (var i = 0u; i <= 6u; i++) {
    let t = reach * sq(f32(i) / 6.0);
    let pr = oceanBedProbe(posRel - up * t);
    if (pr.y < 0.5) {
      blind = true;
      continue;
    }
    blind = false;
    if (pr.x <= 0.0) {
      tBelow = t;
      gapBelow = pr.x;
      break;
    }
    tAbove = t;
    gapAbove = pr.x;
  }
  if (tBelow < 0.0) {
    if (blind) { return fallback; }
    return select(reach, OCEAN_DEEP, reach >= OCEAN_VERTICAL_REACH);
  }
  if (tAbove < 0.0) { return tBelow; }
  for (var k = 0u; k < 2u; k++) {
    let tm = 0.5 * (tAbove + tBelow);
    let pr = oceanBedProbe(posRel - up * tm);
    if (pr.y < 0.5) { break; }
    if (pr.x <= 0.0) {
      tBelow = tm;
      gapBelow = pr.x;
    } else {
      tAbove = tm;
      gapAbove = pr.x;
    }
  }
  return mix(tAbove, tBelow, saturate(gapAbove / max(gapAbove - gapBelow, 1e-4)));
}

/// The bed's SHAPE at pixel 'px' ('up' the unit up, ROOT): the plane through the seabed seen there and at its neighbours
/// in the depth copy, as oceanBedPlaneDepth takes it - xyz its upward unit normal, w 1; (up, 0) where the neighbours say
/// nothing (the frame's edge, a depth step, no bed): read as level ground.
fn oceanBedNormal(px: vec2i, up: vec3f) -> vec4f {
  let dim = vec2i(textureDimensions(sceneDepthOpaqueTex));
  let size = vec2f(dim);
  let d0 = textureLoad(sceneDepthOpaqueTex, px, 0);
  let qx = vec2i(select(px.x + 1, px.x - 1, px.x + 1 >= dim.x), px.y);
  let qy = vec2i(px.x, select(px.y + 1, px.y - 1, px.y + 1 >= dim.y));
  let dx = textureLoad(sceneDepthOpaqueTex, qx, 0);
  let dy = textureLoad(sceneDepthOpaqueTex, qy, 0);
  if (d0 <= 0.0 || dx <= 0.0 || dy <= 0.0) { return vec4f(up, 0.0); }
  let hit = positionFromDepth((vec2f(px) + 0.5) / size, d0);
  let ea = positionFromDepth((vec2f(qx) + 0.5) / size, dx) - hit;
  let eb = positionFromDepth((vec2f(qy) + 0.5) / size, dy) - hit;
  let g = cross(ea, eb);
  let gl = length(g);
  if (gl <= 1e-12 || max(length(ea), length(eb)) >= 0.2 * length(hit)) { return vec4f(up, 0.0); }
  let n = g / gl;
  return vec4f(select(-n, n, dot(n, up) >= 0.0), 1.0);
}

/// A hash in [0, 1) of the lattice point 'i', the lattice wrapped every 'period' cells.
fn oceanStreakHash(i: vec2f, period: vec2f) -> f32 {
  let w = i - period * floor(i / period);
  var h = u32(w.x) * 374761393u + u32(w.y) * 668265263u;
  h = (h ^ (h >> 13u)) * 1274126177u;
  h = h ^ (h >> 16u);
  return f32(h) * (1.0 / 4294967296.0);
}

/// Value noise at lattice coordinate 'q' on a lattice that repeats every 'period' cells.
fn oceanStreakLattice(q: vec2f, period: vec2f) -> f32 {
  let i = floor(q);
  let f = q - i;
  let s = f * f * (3.0 - 2.0 * f);
  let a = mix(oceanStreakHash(i, period), oceanStreakHash(i + vec2f(1.0, 0.0), period), s.x);
  let b = mix(oceanStreakHash(i + vec2f(0.0, 1.0), period), oceanStreakHash(i + vec2f(1.0, 1.0), period), s.x);
  return mix(a, b, s.y);
}

/// THE FOAM'S WIND STREAKS: where on the water foam gathers, 0..1 with a mean of a half, at plane
/// offset 'p' (m) for a pixel of footprint 'fp' (m). Old foam does not lie evenly: the wind and the currents it drives
/// draw it into streaks along the wind and leave lanes of clear water between them. Two octaves of noise fixed to
/// the planet, cells 32 x 6 m and 12 x 2.4 m along and across the wind, each fading to its mean where the pixel no
/// longer resolves it (no shimmer from a climb, and the mean density stays the density). Without them a foam density
/// that the surf or a breaker's history spreads over an area is drawn through the lace as an even cover, which from
/// some hundreds of metres - the lace's holes unresolved - is a flat, evenly white shape.
fn oceanFoamStreaks(p: vec2f, fp: f32) -> f32 {
  let w = oceanU.streak.xy;
  let along = oceanU.streak.z + dot(p, w);
  let across = oceanU.streak.w + dot(p, vec2f(w.y, -w.x));
  // (Whole numbers of cells in the period: 96 x 512 and 256 x 1280.)
  let q = vec2f(along, across) * (1.0 / ${FOAM_STREAK_PERIOD}.0);
  let a = oceanStreakLattice(q * vec2f(96.0, 512.0), vec2f(96.0, 512.0));
  let b = oceanStreakLattice(q * vec2f(256.0, 1280.0) + 17.0, vec2f(256.0, 1280.0));
  let n = 0.5 + 0.65 * (a - 0.5) * (1.0 - smoothstep(1.5, 4.0, fp)) + 0.35 * (b - 0.5) * (1.0 - smoothstep(0.6, 1.6, fp));
  return smoothstep(0.25, 0.75, n);
}

/// Ground over the sea at plane offset 'p' (0..1), as the depth copy shows it: what is seen where the sea-level point
/// projects stands 0.25 to 0.75 m or more over it (a rim the crests do not overtop). Off the frame or on the sky: 0.
fn oceanGroundOver(p: vec2f) -> f32 {
  let size = vec2f(textureDimensions(sceneDepthOpaqueTex));
  let delta = oceanSphereOffset(p);
  let seaPt = oceanU.refRel.xyz + oceanRot(delta);
  let q = projectToUv(seaPt);
  if (q.w <= 0.0 || q.x < 0.0 || q.y < 0.0 || q.x > 1.0 || q.y > 1.0) { return 0.0; }
  let px = vec2i(clamp(q.xy * size, vec2f(0.0), size - 1.0));
  let dk = textureLoad(sceneDepthOpaqueTex, px, 0);
  if (dk <= 0.0) { return 0.0; }
  let hit = positionFromDepth((vec2f(px) + 0.5) / size, dk);
  return smoothstep(0.25, 0.75, dot(hit - seaPt, oceanRot(oceanUpAt(delta))));
}

/// How far the water at plane offset 'p' is ENCLOSED (0..1): ground over the sea (oceanGroundOver) 12 or 30 m away
/// every way round - along the swell 'dir' both ways and across it both ways. The swell is drawn at full height over a
/// pool behind a rim of lava, and a crest that stood over its shallow water made foam there: a sheet of lace over a pool
/// tens of metres inland. A shore, a platform awash, a beach have a way out to open water (the swell
/// is the planet's, unrefracted: which way the sea lies is not its direction). Stops at the first open way.
/// (Second-site builder 3's 19c98964, taken out in 1fc8be02 as the suspected cost of the near pass; round terrain-sea 4
/// showed it was not - the pass with it 1.016 ms, without it 1.012 to 1.027 - and round terrain-sea 5 puts it back.)
fn oceanSurfEnclosed(p: vec2f, dir: vec2f) -> f32 {
  var enclosed = 1.0;
  for (var w = 0; w < 4; w++) {
    let way = select(select(vec2f(-dir.y, dir.x), vec2f(dir.y, -dir.x), w == 3), select(-dir, dir, w == 0), w < 2);
    let blocked = max(oceanGroundOver(p + way * 12.0), oceanGroundOver(p + way * 30.0));
    enclosed = min(enclosed, blocked);
    if (enclosed <= 0.0) { break; }
  }
  return enclosed;
}

/// How far the water at camera-relative 'base' (a point OCEAN_WALL_PROBE_UP_M over the sea) is SHELTERED from the swell
/// (0 or 1): rock that high over the sea within OCEAN_SHELTER_M of it BOTH up the bed's slope ('uphill', unit; 0 = a
/// level bed, nothing said) and down it - the far rim of a pool, the other side of a narrow gap between rocks. A face the
/// swell runs up has open water in front of it; still water that no swell reaches makes no foam. (Round terrain-sea 6,
/// the lead: a flat white patch with a hard outline filled a pool behind Ka Lae's shore rocks from 100 m - the term
/// switches named the wash against rock, with the crest's film under it; the enclosure test above saw a way out of it.)
fn oceanSurfSheltered(base: vec3f, uphill: vec3f) -> f32 {
  if (dot(uphill, uphill) < 0.5) { return 0.0; }
  var both = 1.0;
  for (var side = 0; side < 2; side++) {
    let way = select(-uphill, uphill, side == 0);
    var rock = 0.0;
    for (var k = 0; k < 3; k++) {
      let pr = oceanBedProbe(base + way * OCEAN_SHELTER_M[k]);
      if (pr.y > 0.5 && pr.x < 0.0) {
        rock = 1.0;
        break;
      }
    }
    both = min(both, rock);
    if (both <= 0.0) { break; }
  }
  return both;
}

/// THE SURF'S AGES at a point (s), from the excess of the swell's height over what the water under it can carry, now
/// and 0.35, 0.8, 1.8 and 3 s ago (e0 .. e4): x = since the crest last ROSE over it (it broke here then), y = since it
/// was last over it (0 while it is). Each crossing is put where the excess changes sign between two samples, by
/// linear interpolation, so both ages are continuous in place and in time (a sample that changes sign moves an age by
/// nothing). Over it at every sample: x = 3. Not over it in the last 3 s: y = 1e3 (no surf foam).
fn oceanSurfAges(e0: f32, e1: f32, e2: f32, e3: f32, e4: f32) -> vec2f {
  // (Unrolled on scalars: an array indexed at run time is scratch memory for the whole pass, taken or not.)
  // Since: the newest sample over it, and the crossing between it and the newer sample under it.
  var since = 1e3;
  var onset = 3.0;
  if (e0 > 0.0) { since = 0.0; }
  else if (e1 > 0.0) { since = 0.35 * e0 / (e0 - e1); }
  else if (e2 > 0.0) { since = 0.35 + 0.45 * e1 / (e1 - e2); }
  else if (e3 > 0.0) { since = 0.8 + 1.0 * e2 / (e2 - e3); }
  else if (e4 > 0.0) { since = 1.8 + 1.2 * e3 / (e3 - e4); }
  else { return vec2f(3.0, 1e3); }
  // The onset: the newest pair of samples whose newer one is over it and older one under it (the samples newer than the
  // newest one over it are all under, so no pair among them qualifies); none in the 3 s: 3.
  if (e0 > 0.0 && e1 <= 0.0) { onset = 0.35 * e0 / (e0 - e1); }
  else if (e1 > 0.0 && e2 <= 0.0) { onset = 0.35 + 0.45 * e1 / (e1 - e2); }
  else if (e2 > 0.0 && e3 <= 0.0) { onset = 0.8 + 1.0 * e2 / (e2 - e3); }
  else if (e3 > 0.0 && e4 <= 0.0) { onset = 1.8 + 1.2 * e3 / (e3 - e4); }
  return vec2f(onset, since);
}

/// Depth (m, vertical; negative where it lies higher) of the bed's PLANE below the camera-relative point 'p' (ROOT;
/// 'up' its unit up): the plane through the seabed seen at pixel 'px' and its neighbours.
/// What the vertical march falls back on where the vertical leaves the frame, and the depth of a bed at or above
/// sea level (the film of water that runs up a beach), which a march downwards cannot give.
fn oceanBedPlaneDepth(px: vec2i, p: vec3f, up: vec3f) -> f32 {
  let dim = vec2i(textureDimensions(sceneDepthOpaqueTex));
  let size = vec2f(dim);
  let hit = positionFromDepth((vec2f(px) + 0.5) / size, textureLoad(sceneDepthOpaqueTex, px, 0));
  // The plane of the bed's SHAPE, from its neighbours in the depth copy. (The G-buffer's normal carries the ground's
  // fine relief: a plane tilted by a ripple of the sand misses the bed a few metres on by decimetres, which is the
  // whole film of a swash. It stands only where the neighbours are across a depth step.)
  var n = octDecode(textureLoad(gbufferNormalTex, px, 0).xy);
  let qx = vec2i(select(px.x + 1, px.x - 1, px.x + 1 >= dim.x), px.y);
  let qy = vec2i(px.x, select(px.y + 1, px.y - 1, px.y + 1 >= dim.y));
  let dx = textureLoad(sceneDepthOpaqueTex, qx, 0);
  let dy = textureLoad(sceneDepthOpaqueTex, qy, 0);
  if (dx > 0.0 && dy > 0.0) {
    let ea = positionFromDepth((vec2f(qx) + 0.5) / size, dx) - hit;
    let eb = positionFromDepth((vec2f(qy) + 0.5) / size, dy) - hit;
    let g = cross(ea, eb);
    let gl = length(g);
    if (gl > 1e-12 && max(length(ea), length(eb)) < 0.2 * length(hit)) { n = g / gl; }
  }
  if (dot(n, up) < 0.0) { n = -n; }
  return dot(p - hit, n) / max(dot(up, n), 0.2);
}

/// Depth (m) of the bed straight below the sea-level point 'w' (camera-relative, ROOT; 'up' its unit up) where the
/// eye ray of the pixel meets the bed far from that vertical (at 'hit', 'column' m below sea level): from TWO
/// points of the bed, the one the pixel shows and the one seen where the vertical itself shows on screen (or, when
/// it leaves the frame, where the frame's border cuts the way to it), the line through the two carried on towards
/// the vertical, the less far the shorter the base between the two is against the way that is left (with no base
/// at all the answer is the depth the pixel shows). 'plane' is returned where that second point is not the bed.
/// Why not the bed's plane at the pixel (oceanBedPlaneDepth): it is the tangent of ONE facet of the bed's mesh
/// carried over the whole way, and it jumps where the eye ray crosses from one facet to the next, by the change of
/// slope times the way. Over a rippled shelf 5 to 20 m down that was 1 to 2 m from row to row of the bed's mesh:
/// the water's colour stood in straight terraces along the rows (visual round 3). The line through two points of
/// a continuous bed is continuous in the pixel.
fn oceanBedSecantDepth(hit: vec3f, column: f32, w: vec3f, up: vec3f, plane: f32) -> f32 {
  let size = frame.renderSize.xy;
  let pa = projectToUv(hit);
  let q = projectToUv(w - up * max(column, 0.5));
  if (q.w <= 0.0 || pa.w <= 0.0) { return plane; }
  // Towards the vertical's place on screen, as far as the frame reaches.
  let dir = q.xy - pa.xy;
  let lo = 0.5 / size;
  let hi = vec2f(1.0) - lo;
  var tMax = 1.0;
  if (dir.x > 1e-7) { tMax = min(tMax, (hi.x - pa.x) / dir.x); }
  if (dir.x < -1e-7) { tMax = min(tMax, (lo.x - pa.x) / dir.x); }
  if (dir.y > 1e-7) { tMax = min(tMax, (hi.y - pa.y) / dir.y); }
  if (dir.y < -1e-7) { tMax = min(tMax, (lo.y - pa.y) / dir.y); }
  let pb = vec2i(clamp((pa.xy + dir * max(tMax, 0.0)) * size, vec2f(0.0), size - 1.0));
  let db = textureLoad(sceneDepthOpaqueTex, pb, 0);
  let idb = u32(textureLoad(gbufferMaterialTex, pb, 0).b * 255.0 + 0.5);
  if (db <= 0.0 || (idb != MATERIAL_TERRAIN && idb != MATERIAL_REGOLITH)) { return plane; }
  let second = positionFromDepth((vec2f(pb) + 0.5) / size, db);
  let tb = length(second);
  let body = frame.bodies[i32(oceanU.refRel.w)];
  let depthB = oceanU.misc.x - altitudeAt(tb, body.cameraUp.w, body.sunDir.w, dot(second / max(tb, 1e-6), body.cameraUp.xyz));
  // Horizontal ways of the two from the vertical, along the way of the first.
  let a = hit - w;
  let hA = a - up * dot(a, up);
  let lA = length(hA);
  if (lA < 1e-3) { return column; }
  let bq = second - w;
  let sB = max(dot(bq - up * dot(bq, up), hA) / lA, 0.0);
  let base = max(lA - sB, 0.0);
  return depthB - sB * (column - depthB) / max(base + 0.5 * sB, 1e-3);
}

/// The seabed seen BESIDE pixel 'px' (to its left and right, 12 to 96 px out), for a water point whose vertical is
/// hidden by an object in the water: the shelf varies slowly, so the bed beside the object is the bed under it.
/// x = its depth (m; OCEAN_DEEP when no seabed is in view beside it), yz = screen uv of one such bed pixel.
fn oceanBedBeside(px: vec2i) -> vec3f {
  let size = vec2i(textureDimensions(sceneDepthOpaqueTex));
  for (var k = 0u; k < 4u; k++) {
    let off = 12 << k;
    var sum = 0.0;
    var n = 0.0;
    var uv = vec2f(0.0);
    for (var s = 0u; s < 2u; s++) {
      let q = vec2i(clamp(px.x + select(-off, off, s == 1u), 0, size.x - 1), px.y);
      let id = u32(textureLoad(gbufferMaterialTex, q, 0).b * 255.0 + 0.5);
      if (id != MATERIAL_TERRAIN && id != MATERIAL_REGOLITH) { continue; }
      let qu = (vec2f(q) + 0.5) / vec2f(size);
      let h = oceanColumnDepth(qu, textureLoad(sceneDepthOpaqueTex, q, 0), 0.0);
      if (h > 0.0 && h < 0.5 * OCEAN_DEEP) {
        sum += h;
        n += 1.0;
        uv = qu;
      }
    }
    if (n > 0.0) { return vec3f(sum / n, uv); }
  }
  return vec3f(OCEAN_DEEP, 0.0, 0.0);
}

/// The foam map of level 'layer' at texture coordinate uv, reconstructed with a cubic B-spline (four bilinear taps):
/// a level whose texels are larger than the pixel is magnified into smooth rounded patches, not texel squares.
fn oceanFoamSample(uv: vec2f, layer: i32) -> vec3f {
  let st = uv * OCEAN_FOAM_SIZE - 0.5;
  let i = floor(st);
  let f = st - i;
  let f2 = f * f;
  let f3 = f2 * f;
  let w0 = (1.0 - 3.0 * f + 3.0 * f2 - f3) / 6.0;
  let w1 = (4.0 - 6.0 * f2 + 3.0 * f3) / 6.0;
  let w2 = (1.0 + 3.0 * f + 3.0 * f2 - 3.0 * f3) / 6.0;
  let w3 = f3 / 6.0;
  let g0 = w0 + w1;
  let g1 = w2 + w3;
  let h0 = (i - 0.5 + w1 / g0) / OCEAN_FOAM_SIZE;
  let h1 = (i + 1.5 + w3 / g1) / OCEAN_FOAM_SIZE;
  let a = textureSampleLevel(oceanFoam, linearClamp, vec2f(h0.x, h0.y), layer, 0.0).rgb;
  let b = textureSampleLevel(oceanFoam, linearClamp, vec2f(h1.x, h0.y), layer, 0.0).rgb;
  let c = textureSampleLevel(oceanFoam, linearClamp, vec2f(h0.x, h1.y), layer, 0.0).rgb;
  let d = textureSampleLevel(oceanFoam, linearClamp, vec2f(h1.x, h1.y), layer, 0.0).rgb;
  return g0.y * (g0.x * a + g1.x * b) + g1.y * (g0.x * c + g1.x * d);
}

/// Where to look for the seabed below a water point whose pixel shows an OBJECT in the water at vertical depth
/// 'objectDepth' along the view ray: a few metres below the object (the march then reaches about twice that; a bed
/// it does not find is deeper than its reach, which is all that the waves and the foam need to know).
fn oceanObjectGuess(objectDepth: f32) -> f32 { return clamp(objectDepth + 2.0, 3.0, 0.5 * OCEAN_VERTICAL_REACH - 1.0); }

/// Beyond this depth of the bed where the view ray meets it, the bed's plane there stands for the bed straight below
/// (the waves, the surf and the foam no longer feel the bed; blended in over the 4 m before it).
const OCEAN_VERTICAL_FROM = 14.0;

/// The seabed depth under a camera-relative sea-level position (vertex stage).
fn oceanColumnDepthAt(posRel: vec3f, up: vec3f) -> f32 {
  let pu = projectToUv(posRel);
  if (pu.w <= 0.0) { return OCEAN_DEEP; }
  let size = vec2f(textureDimensions(sceneDepthOpaqueTex));
  let px = vec2i(clamp(pu.xy * size, vec2f(0.0), size - 1.0));
  // The view ray's own depth is a guess only where the pixel shows the seabed; an object in the water says nothing.
  let id = u32(textureLoad(gbufferMaterialTex, px, 0).b * 255.0 + 0.5);
  let along = oceanColumnDepth((vec2f(px) + 0.5) / size, textureLoad(sceneDepthOpaqueTex, px, 0), length(posRel));
  // (A bed more than 40 m down, or hidden: the waves do not feel it. Profile: the seabed's depth cost the open sea
  // 0.09 ms of the near pass for nothing.)
  if (along > 40.0) { return OCEAN_DEEP; }
  if (id == MATERIAL_TERRAIN || id == MATERIAL_REGOLITH) {
    // The vertical is marched only where the bed is within 4 m (the surf and the swash, where it matters and where
    // the vertical is short); deeper, the bed's plane stands for it.
    let plane = oceanBedPlaneDepth(px, posRel, up);
    if (along >= OCEAN_VERTICAL_FROM || plane > 4.0) { return plane; }
    var marched = mix(plane, oceanDepthBelow(posRel, up, along, plane), smoothstep(0.25, 0.75, plane));
    marched = mix(marched, plane, smoothstep(2.5, 4.0, plane));
    return mix(marched, plane, smoothstep(OCEAN_VERTICAL_FROM - 4.0, OCEAN_VERTICAL_FROM, along));
  }
  // An object hides the vertical: the bed beside it, or a few metres below the object when none is in view.
  let beside = oceanBedBeside(px).x;
  let guess = select(oceanObjectGuess(along), beside, beside < 0.5 * OCEAN_DEEP);
  return oceanDepthBelow(posRel, up, guess, select(2.0 * guess + 2.0, beside, beside < 0.5 * OCEAN_DEEP));
}

/// What ships do to the water at plane offset 'p', for a pixel 'fp' wide (m): x = white water 0..1, y = the share of the
/// short waves' variance it has taken, zw = the slope of the ships' own waves. Each stack of the map's windows is read between
/// two of its levels, as fine as the place in it and the pixel ask; of stacks that hold the point the finest counts.
fn oceanWakeAt(p: vec2f, fp: f32, waves: bool) -> vec4f {
  let side = oceanU.wake[0].w;
  if (side == 0.0) { return vec4f(0.0); }
  var levels = array<f32, ${WAKE_STACKS.length}>(${WAKE_STACKS.map((n) => `${n}.0`).join(', ')});
  var firsts = array<u32, ${WAKE_STACKS.length}>(${WAKE_STACKS.map((_, i) => `${WAKE_STACKS.slice(0, i).reduce((n, l) => n + l, 0)}u`).join(', ')});
  var level: array<f32, ${WAKE_STACKS.length}>;
  var share: array<f32, ${WAKE_STACKS.length}>;
  var texel = 0.0;   // log2 of what is read so far (m), and how much of the point that covers
  var held = 0.0;
  for (var i = 0u; i < ${WAKE_STACKS.length}u; i++) {
    let st = oceanU.wakeStacks[i];
    if (st.z == 0.0) { continue; }
    let q = abs(p - st.xy) * st.z / side;
    let r = max(max(q.x, q.y), 1e-6);
    // (Its rim keeps its place when its windows become twice as large; the finest there are have never been smaller.)
    let grown = select(st.w, 0.0, st.z * ${WAKE_FINEST * WAKE_TEXELS}.0 > 0.9 * side);
    var inside = 1.0 - smoothstep(${WAKE_RIM[0]}, ${WAKE_RIM[1]}, r * exp2(1.0 + grown - levels[i]));
    if (inside <= 0.0) { continue; }
    let holds = max(ceil(log2(r / ${WAKE_RIM[1]})), 0.0);
    let place = holds + smoothstep(${WAKE_RIM[0]}, ${WAKE_RIM[1]}, r * exp2(-holds));
    let pixel = log2(max(fp * st.z, 1e-6));
    level[i] = min(max(max(place, pixel), 1.0 - smoothstep(0.0, 0.4, st.w)), levels[i] - 1.0);
    let own = level[i] - log2(st.z);
    // (Where the pixel asks for less than a small stack has, the large one gives it.)
    if (i > 0u) { inside *= max(1.0 - held, smoothstep(0.0, 1.0, texel - own) * (1.0 - smoothstep(0.0, 1.0, pixel + st.w - levels[i] + 1.0))); }
    for (var j = 0u; j < i; j++) { share[j] *= 1.0 - inside; }
    share[i] = inside;
    texel = mix(select(texel, own, held == 0.0), own, inside);
    held += (1.0 - held) * inside;
  }
  var o = vec4f(0.0);
  for (var i = 0u; i < ${WAKE_STACKS.length}u; i++) { o += oceanWakeStack(p, firsts[i], level[i], share[i], waves); }
  return o;
}
fn oceanWakeStack(p: vec2f, first: u32, level: f32, share: f32, waves: bool) -> vec4f {
  if (share <= 0.0) { return vec4f(0.0); }
  let l = floor(level);
  let f = level - l;
  var o = oceanWakeWindow(p, first + u32(l), waves) * (1.0 - f);
  if (f > 0.004) { o += oceanWakeWindow(p, first + u32(l) + 1u, waves) * f; }
  return o * share;
}
fn oceanWakeWindow(p: vec2f, w: u32, waves: bool) -> vec4f {
  let win = oceanU.wake[w];
  let uv = ((p - win.xy) * (win.z / win.w) + vec2f(f32(w) + 0.5, 0.5)) / vec2f(${WAKE_WINDOWS}.0, 1.0);
  let cover = textureSampleLevel(oceanWake, linearClamp, uv, 0, 0.0).xy;
  if (!waves || (oceanU.counts.w & 1u) == 0u) { return vec4f(cover, 0.0, 0.0); }
  return vec4f(cover, textureSampleLevel(oceanWake, linearClamp, uv, 1, 0.0).xy);
}

/// A vessel's box: a direction or an offset 'q' of the plane along its axes (towards its bow, to port); its half sides.
fn oceanBoxAxes(v: OceanVessel, q: vec2f) -> vec2f {
  let u = v.a.zw / max(length(v.a.zw), 1e-3);
  return vec2f(dot(q, u), dot(q, vec2f(-u.y, u.x)));
}
fn oceanBoxHalf(v: OceanVessel) -> vec2f { return vec2f(length(v.a.zw), v.b.x); }
/// Where a way from 'o' along 'd' enters (x, not before its start) and leaves (y) a box 'half' wide to both sides of its
/// middle; y <= x: it passes.
fn oceanBoxSpan(o: vec2f, d: vec2f, half: vec2f) -> vec2f {
  let inv = 1.0 / select(d, vec2f(1e-6), abs(d) < vec2f(1e-6));
  let a = (-half - o) * inv;
  let b = (half - o) * inv;
  let near = min(a, b);
  let far = max(a, b);
  return vec2f(max(max(near.x, near.y), 0.0), min(far.x, far.y));
}

struct VsOut {
  @builtin(position) position: vec4f,
  @location(0) posRel: vec3f,
  @location(1) plane0: vec2f,
  @location(2) planeF: vec2f,
  @location(3) currClip: vec4f,
  @location(4) prevClip: vec4f,
  @location(5) height: f32,
  // The swell at the vertex, for the pixels near the eye (fs): xyz = its gradient (body-fixed, x detail), w = the
  // slope variance it carries; swellInfo = (its height x detail, the largest wavenumber of its components).
  @location(6) swellGrad: vec4f,
  @location(7) swellInfo: vec2f,
}

@vertex fn vs(@location(0) grid: vec2f, @builtin(instance_index) inst: u32) -> VsOut {
  let pt = oceanPatches[inst];
  let cell = pt.z;
  var p = pt.xy + grid * cell;
  let camH = oceanU.axisF.w;
  // CDLOD morph towards the parent grid over the outer part of this level's range (same distance as the CPU selection).
  let range = OCEAN_LOD_RANGE * cell * 2.0 * OCEAN_PATCH_CELLS;
  let mStart = range * (1.0 - OCEAN_MORPH);
  let morph = saturate((length(vec3f(p, camH)) - mStart) / (range - mStart));
  let odd = grid - 2.0 * floor(grid * 0.5);
  p -= odd * cell * morph;
  let dist = length(vec3f(p, camH));
  // Band limit of the displacement: continuous in distance, about 1.35 x the coarsest cell found there.
  let fw = dist / 36.0;
  let detail = oceanDetail(dist);
  let delta0 = oceanSphereOffset(p);
  let up0 = oceanUpAt(delta0);
  var h = OCEAN_DEEP;
  if (detail > 0.0 && (u32(oceanU.glint.w) & 4096u) == 0u) { h = oceanColumnDepthAt(oceanU.refRel.xyz + oceanRot(delta0), oceanRot(up0)); }
  let amp = oceanAmplitudes(p, h) * sqrt(1.0 - oceanWakeAt(p, fw, false).y);
  let sp = oceanSurfaceFrom(p, delta0, up0, fw, detail, amp, false);
  let lift = oceanU.fade.w * (1.0 - detail);
  let posRel = oceanU.refRel.xyz + oceanRot(sp.delta + sp.up * (sp.height + lift));
  var prevRel = posRel + frame.prevEyeOffset.xyz * -1.0;
  if (oceanU.refRelPrev.w > 0.5) {
    let pp = oceanSurfaceFrom(p, delta0, up0, fw, detail, amp, true);
    prevRel = oceanU.refRelPrev.xyz + oceanRotPrev(pp.delta + pp.up * (pp.height + lift));
  }
  var o: VsOut;
  o.position = frame.viewProj * vec4f(posRel, 1.0);
  o.currClip = frame.viewProjUnjittered * vec4f(posRel, 1.0);
  o.prevClip = frame.prevViewProj * vec4f(prevRel, 1.0);
  o.posRel = posRel;
  o.plane0 = p;
  o.planeF = sp.finalPlane;
  o.height = sp.height + lift;
  var kMax = 0.0;
  for (var i = 0u; i < min(oceanU.counts.x, OCEAN_MAX_SWELL); i++) { kMax = max(kMax, oceanU.swellDirK[i].w); }
  o.swellGrad = vec4f(sp.swellGrad, sp.swellVar);
  o.swellInfo = vec2f(sp.swell, kMax);
  return o;
}

struct FsOut {
  @location(0) color: vec4f,
  @location(1) velocity: vec2f,
}

@fragment fn fs(in: VsOut) -> FsOut {
  // Derivatives first, in uniform control flow.
  let dpx = dpdx(in.plane0);
  let dpy = dpdy(in.plane0);
  let lx = length(dpx);
  let ly = length(dpy);
  let fpMin = min(lx, ly);
  // The long axis of the footprint (along the view at grazing angles) is filtered twice as wide once the footprint
  // is elongated: a wave only two pixels long there does not survive to stripe the rows of the image.
  let widen = 1.0 + smoothstep(1.5, 4.0, max(lx, ly) / max(fpMin, 1e-9));
  let dqx = dpx * select(1.0, widen, lx >= ly);
  let dqy = dpy * select(1.0, widen, ly > lx);
  let fpMaj = max(lx, ly) * widen;
  // What the 4x anisotropic filter keeps: the minor axis, or a quarter of the major one.
  let fpTex = max(fpMin, fpMaj / 4.0);
  // The foam lace: mean and second moment of T over the footprint, and T again much finer for the bubbles. Its tile
  // is a whole fraction (1 / OCEAN_LACE_TILES) of the first long-wave copy's patch, in that copy's rotated axes: fixed
  // to the planet like the copy, and incommensurate with every cascade, so thin foam (the lace's highest values)
  // never repeats at a cascade's period.
  let lr = mat2x2f(oceanU.longRot.x, oceanU.longRot.y, -oceanU.longRot.y, oceanU.longRot.x);
  let g3 = oceanU.long.geom.y * OCEAN_LACE_TILES;
  let laceUv = (oceanU.longOrigin.xy + (lr * in.plane0) * oceanU.long.geom.y) * OCEAN_LACE_TILES;

  let pix = vec2u(in.position.xy);
  let uv = in.position.xy * frame.renderSize.zw;
  let posRel = in.posRel;
  let dist = length(posRel);
  let fadeStart = oceanU.fade.x;
  let fadeEnd = oceanU.fade.y;
  if (dist >= fadeEnd) { discard; }
  let opacity = 1.0 - smoothstep(fadeStart, fadeEnd, dist);
  let detail = oceanDetail(dist);
  let bi = i32(oceanU.refRel.w);
  let b = frame.bodies[bi];
  let size = frame.renderSize.xy;

  // What the G-buffer holds under this pixel. Between fadeStart and fadeEnd: the terrain's far sheet, already lit
  // by the deferred pass with this same brdf_water from the same inputs (the surface here is that flat sheet,
  // detail is zero): the forward surface takes exactly that radiance from the copy instead of evaluating it again,
  // and its opacity falls to 0 over the identical pixel underneath. Not next to fadeStart, though: there the
  // core's screen-space terms of the deferred pass (AO, 1.5 % of the distance wide) see the depth step down to the
  // seabed inside fadeStart and darken the sheet by up to 17 %; over OCEAN_BAND_EVAL x fadeStart the forward pass
  // evaluates brdf_water itself from the sheet's G-buffer inputs (below), which is what the deferred pass would
  // give without that step.
  let gm = textureLoad(gbufferMaterialTex, pix, 0);
  let gId = u32(gm.b * 255.0 + 0.5);
  let sheet = gId == MATERIAL_WATER && dist >= fadeStart;
  if (sheet && dist >= fadeStart * OCEAN_BAND_EVAL) {
    var ob: FsOut;
    ob.color = vec4f(writeHdr(textureLoad(sceneColorTex, pix, 0).rgb) * opacity, opacity);
    ob.velocity = velocityFromClip(in.currClip, in.prevClip);
    return ob;
  }
  // Inside fadeStart the terrain has discarded its sheet: the G-buffer holds the seabed, an object, or nothing.
  // A WATER fragment found there anyway is not this surface (a misplaced sheet fragment, request
  // terrain-render-cs-1) and tells nothing about the bottom: the pixel keeps its waves as open, deep water.
  let ga = textureLoad(gbufferAlbedoTex, pix, 0);
  let strayWater = gId == MATERIAL_WATER && !sheet;
  let dOpaque = textureLoad(sceneDepthOpaqueTex, pix, 0);
  let seabedPix = gId == MATERIAL_TERRAIN || gId == MATERIAL_REGOLITH;
  // Profiling switches (OCEAN_PROFILE_SKIP; 0 in the shipped pass): each bit leaves one term out.
  let prof = u32(oceanU.glint.w);
  if ((prof & 2048u) != 0u) {
    var op: FsOut;
    op.color = vec4f(0.0, 0.0, 0.0, opacity);
    op.velocity = velocityFromClip(in.currClip, in.prevClip);
    return op;
  }
  waterGlintScale = select(1.0, 0.0, (prof & 1u) != 0u);
  // The pixel brdf_water looks its planet-fixed lattices up from (the deferred pass works the same uv out).
  waterPixelUv = uv;
  // Something that floats or stands in the water is behind the surface here.
  let objectPix = !seabedPix && !strayWater && !sheet && dOpaque > 0.0;
  // Water column along the view ray to the opaque surface under the pixel (the refraction path).
  var column = OCEAN_DEEP;
  if (!strayWater && !sheet) { column = oceanColumnDepth(uv, dOpaque, dist); }
  let deltaF = oceanSphereOffset(in.planeF);
  let upF = oceanUpAt(deltaF);
  let upR = oceanRot(upF);
  // Depth of the WATER: the seabed straight below the water point, whatever floats or lies in the water (an
  // object under the pixel is not the bottom and does not change the waves, the foam or the colour of the water
  // above it).
  var seaDepth = OCEAN_DEEP;
  // The seabed beside an object in the water (depth, screen uv; x = OCEAN_DEEP: none in view).
  var beside = vec3f(OCEAN_DEEP, 0.0, 0.0);
  if (!sheet && !strayWater && dOpaque > 0.0 && (prof & 16u) == 0u) {
    if (seabedPix && column > 40.0) {
      // (Deep water: the bed where the eye ray meets it says all that is needed.)
      seaDepth = column;
    } else if (detail > 0.0) {
      var guess = column;
      var fallback = column;
      if (seabedPix) {
        fallback = oceanBedPlaneDepth(vec2i(pix), posRel - upR * in.height, upR);
      } else {
        // An object in the water hides the vertical: the bed beside it, or a few metres below the object.
        beside = oceanBedBeside(vec2i(pix));
        guess = select(oceanObjectGuess(column), beside.x, beside.x < 0.5 * OCEAN_DEEP);
        fallback = select(2.0 * guess + 2.0, beside.x, beside.x < 0.5 * OCEAN_DEEP);
      }
      if (seabedPix && (column >= OCEAN_VERTICAL_FROM || fallback > 4.0)) {
        // Deeper than the march goes (or seen from far off): the bed's plane next to where the march ends, and
        // from there the line through two points of the bed (continuous over the facets of the bed's mesh).
        let far = max(smoothstep(4.0, 6.0, fallback), smoothstep(OCEAN_VERTICAL_FROM, OCEAN_VERTICAL_FROM + 4.0, column));
        seaDepth = fallback;
        if (far > 0.0) {
          seaDepth = mix(fallback, oceanBedSecantDepth(positionFromDepth(uv, dOpaque), column, posRel - upR * in.height, upR, fallback), far);
        }
      } else {
        seaDepth = oceanDepthBelow(posRel - upR * in.height, upR, guess, fallback);
        if (seabedPix) {
          // A bed within decimetres of sea level, or above it (the run-up on a beach): its plane, which the eye ray
          // meets right behind the surface there and which may lie above sea level (a negative depth).
          seaDepth = mix(fallback, seaDepth, smoothstep(0.25, 0.75, fallback));
          seaDepth = mix(seaDepth, fallback, smoothstep(2.5, 4.0, fallback));
          seaDepth = mix(seaDepth, fallback, smoothstep(OCEAN_VERTICAL_FROM - 4.0, OCEAN_VERTICAL_FROM, column));
        }
      }
    } else if (seabedPix) {
      seaDepth = column;
    }
  }

  // Resolved wave slopes: FFT cascades (anisotropic, footprint-filtered), capillary and long-wave layers, swell, ripples.
  // Around a craft that is no ship the chop's DISPLACEMENT is damped (the waterline follows the swell); the slopes of the
  // short cascades stay: ripples of centimetres do not move the waterline, and they are what the hull's image breaks on.
  var amp = oceanAmplitudes(in.plane0, seaDepth) * detail;
  amp[2] = oceanTma(2u, seaDepth) * oceanU.misc.z * oceanLayerOn(2u) * detail;
  amp[3] = oceanTma(3u, seaDepth) * oceanU.misc.z * oceanLayerOn(3u) * detail;
  let layers = select(1.0, 0.0, (prof & 32u) != 0u);
  amp *= layers;
  var wake = vec4f(0.0);
  if (detail > 0.0 && (prof & 32768u) == 0u) { wake = oceanWakeAt(in.planeF, fpTex, true) * detail; }
  let calm = 1.0 - wake.y;
  var chop = vec2f(0.0);    // slopes of the cascades in Lagrangian coordinates (their own displacement pinches them)
  var extra = vec2f(0.0);   // slopes of the layers that carry no displacement
  var jxx = 1.0;
  var jyy = 1.0;
  var resolved = 0.0;
  // The slopes of the long waves alone (swell, long-wave layer, the two long cascades) and the variance they carry:
  // the surface a reflection or the bed's image wobbles on as a shape; what is finer breaks it up.
  var slowSlope = vec2f(0.0);
  var slowVar = 0.0;
  // The whitecaps' criterion here (the waves' convergence), and the share of its variance that this pixel resolves: what
  // the mips keep, and as much again lost in the tap's own blend between their texels. (A long footprint averages as the
  // square of its area does: that many mips up.)
  var crest = 0.0;
  var crestSeen = 0.0;
  // What the criterion was a quarter of a wave ago: the slope along the wind. (Its sign goes with that of the chop's
  // horizontal displacement, fftWgsl.ts, as the criterion's own does.)
  var crestPast = 0.0;
  let square = 0.5 * log2(fpMaj / fpTex);
  for (var c = 0u; c < OCEAN_CASCADES; c++) {
    let cs = oceanU.cascades[c];
    // A cascade filtered beyond OCEAN_LOD_CUT is not sampled at all; it fades out over the mip before.
    let lod = log2(max(fpTex * 256.0 * cs.geom.y, 1e-6));
    let keep = 1.0 - smoothstep(OCEAN_LOD_CUT - 1.0, OCEAN_LOD_CUT, lod);
    if (amp[c] == 0.0 || keep <= 0.0) { continue; }
    let a = amp[c] * keep;
    let der = textureSampleGrad(oceanDeriv, oceanSampler, oceanCascadeUv(c, in.plane0), c, dqx * cs.geom.y, dqy * cs.geom.y);
    chop += der.xy * a;
    jxx += der.z * a;
    jyy += der.w * a;
    let rv = oceanFilteredFraction(c, lod) * cs.stats.x * sq(a);
    resolved += rv;
    if (c < 2u) {
      slowSlope += der.xy * a;
      slowVar += rv;
      let unit = a * OCEAN_BREAKING[c] / sqrt(max(cs.stats.x, 1e-12));
      crest -= (der.z + der.w) * unit / oceanU.wind.w;
      crestPast += dot(der.xy, oceanU.streak.xy) * unit;
      crestSeen += sq(oceanFilteredFraction(c, lod + square) * a * OCEAN_BREAKING[c]);
    }
  }
  // Capillary detail: the finest cascade again, compressed and rotated, carrying the slope variance that the
  // JONSWAP cascades do not (Cox-Munk counts the capillaries); resolved only where a pixel is that small.
  {
    let c3 = oceanU.cascades[3];
    for (var k = 0u; k < 2u; k++) {
      let lay = oceanU.detail[k];
      let sc = lay.x * c3.geom.y;
      let lod = log2(max(fpTex * 256.0 * sc, 1e-6));
      let keep = 1.0 - smoothstep(OCEAN_LOD_CUT - 1.0, OCEAN_LOD_CUT, lod);
      let a = lay.w * amp[3] * keep;
      if (a <= 0.0) { continue; }
      let rot = mat2x2f(lay.y, lay.z, -lay.z, lay.y);
      let org = select(oceanU.detailOrigin.xy, oceanU.detailOrigin.zw, k == 1u);
      let uvd = org + (rot * in.plane0) * sc;
      let der = textureSampleGrad(oceanDeriv, oceanSampler, uvd, 3, (rot * dqx) * sc, (rot * dqy) * sc);
      extra += transpose(rot) * der.xy * a;
      resolved += oceanFilteredFraction(3u, lod) * c3.stats.x * sq(a);
    }
  }
  // Churned water has lost its short waves (all of these; the layer below is of waves longer than a ship is wide). The
  // variance of their slopes goes by the same share, what is resolved of it (above, counted whole) as what is not: that is
  // in the roughness field, which the lobe takes the rest from.
  let left = sqrt(calm);
  chop *= left;
  extra *= left;
  slowSlope *= left;
  jxx = mix(1.0, jxx, left);
  jyy = mix(1.0, jyy, left);
  amp *= left;
  // Long-wave normals layer: the wind sea above the high-pass wavelength that the four-component physics swell does
  // not carry, slopes only (the drawn height stays the swell). Two copies of one FFT layer, rotated a little apart,
  // each with half its variance: their sum does not repeat.
  {
    let lw = oceanU.long;
    let aL = 0.70710678 * detail * oceanTmaOmega(lw.stats.z, seaDepth) * oceanU.misc.z * oceanLayerOn(OCEAN_LONG_LAYER) * layers;
    let g = lw.geom.y;
    let lod = log2(max(fpTex * 256.0 * g, 1e-6));
    let keep = 1.0 - smoothstep(OCEAN_LOD_CUT - 1.0, OCEAN_LOD_CUT, lod);
    if (aL > 0.0 && keep > 0.0) {
      let ff = oceanFilteredFractionOf(lw, lod);
      for (var k = 0u; k < 2u; k++) {
        let cr = select(oceanU.longRot.xy, oceanU.longRot.zw, k == 1u);
        let rot = mat2x2f(cr.x, cr.y, -cr.y, cr.x);
        let uvl = select(oceanU.longOrigin.xy, oceanU.longOrigin.zw, k == 1u) + (rot * in.plane0) * g;
        let der = textureSampleGrad(oceanDeriv, oceanSampler, uvl, OCEAN_LONG_LAYER, (rot * dqx) * g, (rot * dqy) * g);
        let sl = transpose(rot) * der.xy * (aL * keep);
        extra += sl;
        slowSlope += sl;
        resolved += ff * lw.stats.x * sq(aL * keep);
        slowVar += ff * lw.stats.x * sq(aL * keep);
        let unit = OCEAN_BREAKING.z / sqrt(max(lw.stats.x, 1e-12));
        crest -= (der.z + der.w) * aL * keep * unit / oceanU.wind.w;
        crestPast += dot(sl, oceanU.streak.xy) * unit;
        crestSeen += sq(oceanFilteredFractionOf(lw, lod + square) * aL * keep * OCEAN_BREAKING.z);
      }
    }
  }
  // The slopes of the waves a ship makes are long ones: the eye sees them as shapes.
  extra += wake.zw;
  slowSlope += wake.zw;
  let rp = oceanRipples(in.planeF, false) * detail;
  // The cascades' horizontal displacement pinches their own slopes at the crests (and only theirs); the summed
  // slope is limited softly, so no facet spikes out of the lobe along a crest.
  var slope = chop / vec2f(max(jxx, 0.4), max(jyy, 0.4)) + extra + rp.yz;
  let sl = length(slope);
  if (sl > OCEAN_SLOPE_KNEE) { slope *= (OCEAN_SLOPE_KNEE + 0.5 * tanh((sl - OCEAN_SLOPE_KNEE) / 0.5)) / sl; }
  // The swell, each component band-limited by the footprint along its own direction of travel.
  let vFix = oceanRotInv(posRel / max(dist, 1e-6));
  var vHor = vFix - upF * dot(vFix, upF);
  vHor = vHor / max(length(vHor), 1e-4);
  // Near the eye the swell comes from the vertex stage: where neither the pixel's footprint nor the mesh's filter
  // (a 36th of the distance) is more than a sixth of a radian of the shortest component, both give that component
  // whole, the mesh's cells are a hundredth of its length, and its slopes interpolate over them to a quarter of a
  // per cent; the eight components are not worked out again for the pixel (from 3 m above the sea that is four
  // pixels of the water in five; profile: 0.06 ms of the near pass). Further out, per pixel as before.
  let swNear = 1.0 - smoothstep(0.15, 0.3, max(fpMaj, dist / 36.0) * in.swellInfo.y);
  var swGrad = in.swellGrad.xyz;
  var swVar = in.swellGrad.w;
  var swHeight = in.swellInfo.x;
  if ((prof & 64u) != 0u) {
    swGrad = vec3f(0.0);
    swVar = 0.0;
    swHeight = 0.0;
  } else if (detail > 0.0 && swNear < 1.0) {
    let sw = oceanSwellEvalAlong(deltaF, upF, fpMin, vec4f(vHor, fpMaj), false);
    swGrad = mix(sw.grad * detail, swGrad, swNear);
    swVar = mix(sw.variance * sq(detail), swVar, swNear);
    swHeight = mix(sw.height, swHeight, swNear);
  }
  let e = oceanU.axisE.xyz;
  let f = oceanU.axisF.xyz;
  let grad = swGrad + e * slope.x + f * slope.y;
  let nFixed = normalize(upF - grad);
  resolved += swVar;
  slowVar += swVar;
  let nSlowFixed = normalize(upF - (swGrad + e * slowSlope.x + f * slowSlope.y));

  var s: Surface;
  s.pos = posRel;
  s.viewDist = dist;
  s.v = -posRel / max(dist, 1e-6);
  s.n = oceanRot(nFixed);
  // A facet facing away from the eye is turned to the silhouette (what lies behind it is not visible).
  let nv = dot(s.n, s.v);
  if (nv < 0.02) { s.n = normalize(s.n + s.v * (0.02 - nv)); }
  s.up = upR;
  s.ao = 1.0;
  s.anisotropy = 0.0;
  s.t = vec3f(1.0, 0.0, 0.0);
  s.lightAlpha = 0.0;
  s.materialId = MATERIAL_WATER;
  s.bodyIndex = bi;
  s.altitude = oceanU.misc.x + in.height;
  // The slopes this pixel does not resolve: everything filtered away above, and at least the shortest capillaries.
  s.roughness = clamp(min(resolved, oceanU.wind.y - oceanU.glint.y) / oceanU.wind.y, 0.0, 1.0);
  // The planet-fixed roughness field of brdf_water, from the texture baked over the near field (mip-filtered with
  // this pixel's footprint, as the deferred path filters its octaves).
  // (Towards fadeStart brdf_water evaluates the field itself, as the deferred pass does for the sheet beyond.)
  waterFieldBaked = smoothstep(0.15, 0.4, detail);
  waterFieldValue = 1.0;
  if (waterFieldBaked > 0.0) {
    waterFieldValue = textureSampleGrad(oceanField, oceanSampler, (in.planeF - oceanU.field.xy) * oceanU.field.w + 0.5, dpx * oceanU.field.w, dpy * oceanU.field.w).r;
  }
  waterFieldValue *= calm;
  // The far waves take over as the near field's own waves fade; the planet-fixed lattices of brdf_water (glitter,
  // far waves, field) are anchored on the surface point while it carries waves and, as the detail fades, on the
  // point where the eye ray meets the sea-level sphere, which is the far sheet's.
  waterFarWeight = sqrt(max(1.0 - detail * detail, 0.0));
  waterAnchor = vec4f(posRel, detail);

  // ---- refraction of the real seabed (near field only): where the refracted ray meets the opaque scene.
  let sunDir = b.sunDir.xyz;
  let muS = dot(s.up, sunDir);
  let kMin = min(min(b.ocean.r, b.ocean.g), b.ocean.b);
  // The seabed contributes only where light can make the round trip through the column: beyond about
  // 6 / (2 kappa_min) metres (about 95 m of clear ocean) it is invisible, and refraction is skipped.
  let seeBottom = detail > 0.02 && !strayWater && !sheet && dOpaque > 0.0 && column * kMin < 3.0 && (prof & 4u) == 0u;
  var conf = 0.0;
  var uvR = uv;
  var hitDepth = 0.0;
  // Cosine of the refracted ray to the vertical as the attenuation uses it: a ray refracted at a real sea surface
  // stays inside the Snell cone of that surface (48.6 deg) plus the steepest wave slope.
  var cosPath = 1.0;
  var bedHit = vec2f(0.0);   // horizontal offset (plane axes, m) from the water point to where the refracted ray ends
  if (seeBottom && (column < 10.0 || !seabedPix)) {
    // (A bed more than 10 m down is a dim, soft colour: its image is not displaced, the straight look does; the
    // refracted image fades into it from 7 m. Profile: the march cost the shelf 0.19 ms.)
    // March the refracted ray through the depth copy (6 steps, denser near the surface) to the first opaque
    // surface behind the water: a submerged object or the seabed seen through the waves, no screen-space ghosts.
    // Close to the eye the ripples bend the image themselves; further out, where a pixel holds several of them,
    // each pixel would look somewhere else (a speckle of bed colours): there the long waves alone bend it.
    let nRefr = normalize(mix(s.n, oceanRot(nSlowFixed), smoothstep(0.004, 0.03, fpMin)));
    let tdir = refract(-s.v, nRefr, 1.0 / WATER_IOR);
    let cosT = max(dot(tdir, -s.up), 0.05);
    cosPath = max(cosT, 0.4);
    // The refracted ray is steeper than the view ray: it meets the bed about where the bed lies below the water
    // point (and an object in the water where the view ray does): the march reaches half as far again as the deeper
    // of the two, at least 4 m down; when it meets nothing it samples where it ends.
    let reach = min(max(max(column, min(seaDepth, 40.0)), 4.0) / max(cosT, 0.15), 60.0) * 1.5;
    var tHit = reach;
    var hitUv = uv;
    var lastUv = uv;
    var tLast = reach;
    var found = false;
    var hidden = false;
    var bedUv = vec2f(-1.0);   // the seabed seen beside the ray so far
    var tPrev = 0.0;
    for (var i = 1u; i <= 6u; i++) {
      let t = reach * sq(f32(i) / 6.0);
      let q = posRel + tdir * t;
      let pu = projectToUv(q);
      // Off screen there is nothing to see: keep the last sample that was on screen.
      if (pu.w <= 0.0 || any(pu.xy < vec2f(0.0)) || any(pu.xy > vec2f(1.0))) { break; }
      let px = vec2i(clamp(pu.xy * size, vec2f(0.0), size - 1.0));
      let d = textureLoad(sceneDepthOpaqueTex, px, 0);
      if (d <= 0.0) { break; }
      let below = length(positionFromDepth(pu.xy, d)) >= dist - 0.05;
      if (below) { lastUv = pu.xy; tLast = t; }
      if (pu.z <= d) {
        if (below) {
          // Behind an opaque surface since the last sample: bisect to where the ray went behind it.
          var lo = tPrev;
          var hi = t;
          for (var k = 0u; k < 3u; k++) {
            let tm = 0.5 * (lo + hi);
            let pm = projectToUv(posRel + tdir * tm);
            let dm = textureLoad(sceneDepthOpaqueTex, vec2i(clamp(pm.xy * size, vec2f(0.0), size - 1.0)), 0);
            if (pm.z <= dm) { hi = tm; } else { lo = tm; }
          }
          let ph = projectToUv(posRel + tdir * hi);
          let dh = textureLoad(sceneDepthOpaqueTex, vec2i(clamp(ph.xy * size, vec2f(0.0), size - 1.0)), 0);
          // A surface the ray really enters is met at its own depth. A ray that only passes BEHIND something nearer
          // to the eye (a float, a hull) crosses that thing's outline far behind it: what the ray meets then is
          // not in the picture.
          if (ph.w - viewZFromDepth(dh) < 0.3 + 0.03 * ph.w + 0.2 * (hi - lo) * 8.0) {
            tHit = 0.5 * (lo + hi);
            hitUv = ph.xy;
            found = true;
          } else {
            hidden = true;
          }
        }
        break;
      }
      // (The bed beside the ray is only asked for where the pixel shows an object: the stand-in below.)
      if (below && !seabedPix) {
        let sid = u32(textureLoad(gbufferMaterialTex, px, 0).b * 255.0 + 0.5);
        if (sid == MATERIAL_TERRAIN || sid == MATERIAL_REGOLITH) { bedUv = pu.xy; }
      }
      tPrev = t;
    }
    // How far the refracted image is trusted over the bed straight behind the pixel: fully for a hit well inside
    // the march and the frame, fading out as the hit nears the end of the march or the frame border, so
    // neighbouring pixels never switch between the two. Where the pixel shows an object in the water there is no
    // bed straight behind it: the refracted hit is all there is; a ray whose end is hidden takes the bed it passed
    // (the colour of the bed beside the object, through the column down to the bed), and one that met nothing
    // samples where the march ended.
    if (found) {
      let edge = min(min(hitUv.x, 1.0 - hitUv.x), min(hitUv.y, 1.0 - hitUv.y));
      conf = saturate(edge * 8.0) * (1.0 - smoothstep(0.6, 1.0, tHit / reach));
      if (!seabedPix) { conf = 1.0; }
    } else if (!seabedPix) {
      // The ray's end is hidden behind the object: the bed seen around the object stands in for it, through the
      // column of the water here (never the object's own image a second time, never a deep-water hole). Of the bed
      // the ray passed and the bed to the left and right of the pixel, the one closest to their mean without the
      // darkest: next to the object's outline lies the object's own shadow, and one sample of it spread over
      // everything the ray cannot see is a dark slab under the object.
      var standIn = vec2f(-1.0);
      if (seaDepth < 0.5 * OCEAN_DEEP) {
        var cuv: array<vec2f, 5>;
        var cl: array<f32, 5>;
        var cn = 0;
        if (bedUv.x >= 0.0) {
          cuv[0] = bedUv;
          cl[0] = luminance(textureSampleLevel(sceneColorTex, linearClamp, bedUv, 0.0).rgb);
          cn = 1;
        }
        for (var k = 0; k < 4; k++) {
          let off = select(select(-72, -28, k == 1), select(28, 72, k == 3), k >= 2);
          let q = vec2i(clamp(i32(pix.x) + off, 0, i32(size.x) - 1), i32(pix.y));
          let qid = u32(textureLoad(gbufferMaterialTex, q, 0).b * 255.0 + 0.5);
          if (qid != MATERIAL_TERRAIN && qid != MATERIAL_REGOLITH) { continue; }
          cuv[cn] = (vec2f(q) + 0.5) / size;
          cl[cn] = luminance(textureLoad(sceneColorTex, q, 0).rgb);
          cn += 1;
        }
        if (cn > 0) {
          var lSum = 0.0;
          var lMin = 1e30;
          for (var k = 0; k < cn; k++) {
            lSum += cl[k];
            lMin = min(lMin, cl[k]);
          }
          var want = lSum;
          if (cn > 1) { want = (lSum - lMin) / f32(cn - 1); }
          var bestD = 1e30;
          for (var k = 0; k < cn; k++) {
            let dk = abs(cl[k] - want);
            if (dk < bestD) {
              bestD = dk;
              standIn = cuv[k];
            }
          }
        }
      }
      if (standIn.x >= 0.0) {
        hitUv = standIn;
        tHit = clamp(seaDepth, 0.2, 60.0) / max(cosT, 0.15);
      } else {
        hitUv = lastUv;
        tHit = tLast;
      }
      conf = 1.0;
    }
    if (seabedPix) { conf *= 1.0 - smoothstep(7.0, 10.0, column); }
    uvR = uv + (hitUv - uv) * (oceanU.shore.y * detail);
    let dR = textureLoad(sceneDepthOpaqueTex, vec2i(clamp(uvR * size, vec2f(0.0), size - 1.0)), 0);
    if (dR <= 0.0 || length(positionFromDepth(uvR, dR)) < dist - 0.05) { conf = 0.0; }
    hitDepth = tHit * cosT;
    let hf = oceanRotInv(tdir) * tHit;
    bedHit = vec2f(dot(hf, e), dot(hf, f));
  }
  // One depth for the body colour and for the refracted bed: where the refracted ray is trusted, the depth it
  // found (under an object: the object's), elsewhere the seabed below the point.
  let bodyDepth = mix(max(seaDepth, 0.0), hitDepth, conf * detail);

  // ---- foam: whitecaps of the foam map, surf, wake, the lap at a hull; one density, drawn through the lace.
  var breaker = 0.0;   // thick, fresh foam (0..1)
  var surfBreaker = 0.0;   // the surf's fresh foam: its breaking fronts, bores and the swash's edge (0..1)
  var surfFoam = 0.0;      // the surf's share of the surface covered (all of its foam, fresh and old)
  var surfAge = 0.0;       // the mean age of the surf's foam here (s, at most 3): what its lace has drifted by
  var washFoam = 0.0;      // the wash against a rock face: fresh foam made at every wave (no film of old bubbles)
  var laceShift = vec2f(0.0);   // the lace's drift with the water (lace uv), surf foam only
  var density = 0.0;   // share of the surface covered around the point
  var mapped = 0.0;    // how far the whitecaps are those of the foam map (the rest: read off the pixel's own waves)
  var drawn = 0.0;     // how far the whitecaps are drawn one by one (the rest: their mean, waterWhite)
  var whitecap = 0.0;  // the share of it that is a whitecap's
  var tailFilm = 0.0;  // opacity of the film of bubbles behind its crest
  let foamOn = (prof & 2u) == 0u;
  // (The foam's terms one by one, OCEAN_PROFILE_SKIP whitecaps .. aerated: the splashdown's terms spec.)
  let whitecapsOn = (prof & 8192u) == 0u;
  if (!whitecapsOn) { waterWhite = 0.0; }
  if (detail > 0.0 && foamOn && whitecapsOn) {
    var wc = vec3f(0.0);
    // Finest level first: a finer level overrides the coarser ones by its weight, so once one covers the pixel
    // fully the coarser are not read. (A coarse or far pixel reads the caps off the waves themselves: the same ones, over a
    // belt so wide and round that neither the map's windows nor their way with the camera show.)
    var rest = 1.0 - max(smoothstep(${FOAM_MAP_PIXEL[0].toFixed(2)}, ${FOAM_MAP_PIXEL[1].toFixed(2)}, fpTex), smoothstep(${FOAM_MAP_DISTANCE[0].toFixed(1)}, ${FOAM_MAP_DISTANCE[1].toFixed(1)}, dist));
    for (var l = 0; l < OCEAN_FOAM_LEVELS && rest > 0.0; l++) {
      let lv = oceanU.foamLevel[l];
      if (lv.w < 0.5) { continue; }
      let fuv = (in.plane0 - lv.xy) / (lv.z * OCEAN_FOAM_SIZE) + 0.5 / OCEAN_FOAM_SIZE;
      let m = min(fuv, 1.0 - fuv);
      // A level is used inside its window (fading over the outer sixteenth) while the pixel resolves its texels.
      let w = saturate(min(m.x, m.y) * 16.0) * (1.0 - smoothstep(1.0, 2.5, fpTex / lv.z));
      if (w <= 0.0) { continue; }
      // One bilinear tap; magnified (texels larger than the pixel) and near foam: the B-spline. (Nearly all of the
      // sea holds no foam: the tap says so, and the four of the spline are saved. The spline's faint outermost
      // fringe, beyond where the tap sees anything, is below the density that shows.)
      var fs = textureSampleLevel(oceanFoam, linearClamp, fuv, l, 0.0).rgb;
      if (fpTex < lv.z && max(fs.x, fs.y) > 0.002) { fs = oceanFoamSample(fuv, l); }
      wc += fs * (w * rest);
      mapped += w * rest;
      rest *= 1.0 - w;
    }
    drawn = 1.0 - smoothstep(${FOAM_READ_PIXEL[0].toFixed(2)}, ${FOAM_READ_PIXEL[1].toFixed(2)}, fpTex);
    if (mapped < 1.0 && drawn > 0.0) { wc += oceanCapRead(crest * oceanU.cap.x, crestPast * oceanU.cap.y) * (1.0 - mapped); }
    // Shallow water damps the chop that breaks, and so does a wake.
    let chopped = oceanTma(1u, seaDepth) * calm;
    wc *= chopped;
    drawn *= detail;
    waterWhite = (1.0 - drawn) * chopped * oceanBreaking(crest, crestSeen);
    // Thick, opaque foam is the ROLLER alone, a thin line on the front of the crest where it breaks now; behind it what
    // the breaker covered and left is a film of bubbles that keeps its holes, and loses AREA as it ages (it tears and
    // shrinks; it does not thin to dust).
    breaker = smoothstep(0.15, 0.6, wc.z) / 1.6;
    density = max(min(max(0.9 * wc.x, oceanU.foam.x * smoothstep(0.15, 0.75, wc.y)), 0.75), 0.92 * saturate(1.5 * wc.z));
    whitecap = density;
    tailFilm = 0.05 + 0.13 * wc.x;
  }
  // Surf, where the water is shallower than the swell can stand in:
  //  - bores run shoreward at sqrt(g h) (lines of equal travel time to the shore, a sharp front with the foam it
  //    leaves behind), in stretches along the shore that start and stop (a planet-fixed pattern some 50 m long);
  //  - a swell crest that stands higher than the water under it can carry (about 0.3 of the depth and a little
  //    more) breaks where the surface itself draws it, and leaves foam behind (the same test 0.8, 1.8 and 3 s ago);
  //  - the swash: the film of water that runs up the beach is water (the wet sand shows through it), white only at
  //    its running edge, the last centimetres, with a little lace behind.
  // The film's edge and the swash are BANDS OF THE GROUND, as wide as the beach's slope makes them (request
  // ocean-24): a film thinner than 2.5 cm (or 0.35 m) is a line where the bed rises through it and was, on a bed that
  // lies level with the sea - a reef flat, a wave-cut platform, a coarse tile's coast - a sheet of flat white
  // hundreds of metres wide. The depths are those of a running edge LIP_BAND_M and a swash SWASH_BAND_M wide.
  // AND THEY ARE WHERE THERE IS WATER: the surface is drawn wherever it passes the depth test, and over ground that
  // lies level with the sea it passes in patches where the bed stands at or above the water point (the film
  // seaDepth + height is none there); the edge took a film of none for its thinnest and laid flat white over those
  // patches - on Ka Lae's coastal lava flats sheets of it, trees standing in them (wet: from 3 mm of film).
  // THE SWELL AGAINST ROCK (the lead's verdict on Madrakah, round terrain-sea 4: a cliff that drops into water deeper
  // than the surf had no white at its foot at all - the surf above needs a shallow bed). Where the eye ray, past the
  // water point, meets a STEEP face of the bed within OCEAN_WALL_BAND_M of horizontal way (a face the swell runs up and
  // falls back from), the water there is surf of its own: the swell's run-up against the rock breaks over the
  // OCEAN_WALL_CARRY_M that the face lets it carry, its thick white only within OCEAN_WALL_THICK_M of the rock, the lace
  // it leaves carried off the rock by the backwash, in stretches along the face. The way is the ray's: the band is
  // drawn on the side of a face the eye looks at (the side it can see). Not over a shallow bed: that is the surf's.
  // ROUND TERRAIN-SEA 5 (the lead: still no white at Madrakah's cliff foot from 600 m or 2 km; job b5-w1's mask of where
  // the rule fired): it fired in a strip from 100 m and nowhere from 600 m or 2 km - the face it sought was the bed UNDER
  // the water, and under Madrakah's cliff the bed slopes gently from the toe (the steep face stands OVER the water); and
  // from far its band was a pixel or less, which a pixel's centre seldom fell in. NOW ALSO ROCK AT THE WATERLINE: where
  // the depth copy holds rock at a point OCEAN_WALL_PROBE_UP_M over the sea a short way shoreward (up the bed's slope) -
  // probes at 1.5, 3 and 6 m, or at a half, one and two of the pixel's footprints where that is wider - the swell meets a
  // face there, wallX the way to it; in water under OCEAN_WALL_DEPTH_M only. FROM FAR THE BAND FADES TO ITS MEAN:
  // it is taken from the near edge of the pixel's footprint along the view, and where that footprint is
  // wider than the band the band covers band / footprint of the pixel next to the rock (wallCover).
  var wall = 0.0;
  var wallX = OCEAN_DEEP;
  var bedSlope = 0.0;
  var uphill = vec3f(0.0);
  if (seabedPix && detail > 0.0 && foamOn && seaDepth < OCEAN_WALL_DEPTH_M) {
    let bn = oceanBedNormal(vec2i(pix), upR);
    if (bn.w > 0.0) {
      let c = dot(bn.xyz, upR);
      bedSlope = sqrt(max(1.0 - c * c, 0.0)) / max(c, 0.05);
      let downhill = bn.xyz - upR * c;
      let dl = length(downhill);
      if (dl > 1e-4) { uphill = -downhill / dl; }
    }
    if (seaDepth > 0.75 * oceanU.surf.x && bedSlope > 1.0) {
      let down = -dot(posRel, upR) / max(dist, 1e-6);
      wallX = max(column + in.height, 0.0) * sqrt(max(1.0 - down * down, 0.0)) / max(down, 1e-3) * (2.0 - smoothstep(1.0, 2.5, bedSlope));
    }
    if (dot(uphill, uphill) > 0.5) {
      let base = posRel - upR * (in.height - OCEAN_WALL_PROBE_UP_M);
      for (var k = 0; k < 3; k++) {
        let reachK = max(1.5, 0.5 * fpMaj) * exp2(f32(k));
        let pr = oceanBedProbe(base + uphill * reachK);
        if (pr.y > 0.5 && pr.x < 0.0) {
          wallX = min(wallX, select(0.75, 0.5, k == 0) * reachK);
          break;
        }
      }
    }
    wall = (1.0 - smoothstep(0.3 * OCEAN_WALL_BAND_M, OCEAN_WALL_BAND_M, max(wallX - 0.5 * fpMaj, 0.0))) * min(1.0, OCEAN_WALL_BAND_M / max(fpMaj, 1e-3));
  }
  let surfHere = (seaDepth < oceanU.surf.x || wall > 0.0) && detail > 0.0 && foamOn && (prof & 16384u) == 0u;
  if (surfHere) {
    let film = seaDepth + in.height;
    let dyn = max(film, 0.0);
    let wet = smoothstep(0.0, 0.003, film);
    let lip = wet * (1.0 - smoothstep(0.0, min(0.025, bedSlope * OCEAN_LIP_BAND_M) + 0.003, dyn));
    let swashFilm = wet * 0.3 * (1.0 - smoothstep(0.0, min(oceanU.shore.x, bedSlope * OCEAN_SWASH_BAND_M) + 0.003, dyn));
    let cu = oceanCascadeUv(0u, in.planeF);
    // The stretches along the shore (some 22 m at their finest) and the bores' fronts (a thirtieth of the bores'
    // spacing, under a metre on the beach the phase assumes) fade to their means where the pixel no longer resolves
    // them: from a climb they were blocky checkerboard squares that shimmered (B23 of the trailer's feedback).
    let stretchSeen = 1.0 - smoothstep(3.0, 10.0, fpTex);
    let stretch = mix(0.45, smoothstep(0.3, 0.6, 0.5 + 0.5 * sin(TWO_PI * (19.0 * cu.x + 11.0 * cu.y) + 1.3 * sin(TWO_PI * (23.0 * cu.y - 7.0 * cu.x)))), stretchSeen);
    // The swell's direction (the amplitude-weighted direction of its trains, in the plane's axes): where the foam
    // drifts, which way the bed must rise for a bore to run up it, and the axes the enclosure is probed along
    // (oceanSurfEnclosed: no surf foam in a pool behind a rim).
    var drift = vec2f(0.0);
    for (var i = 0u; i < min(oceanU.counts.x, OCEAN_MAX_SWELL); i++) {
      let dk = oceanU.swellDirK[i];
      drift += oceanU.swellAmpPhase[i].x * vec2f(dot(dk.xyz, e), dot(dk.xyz, f));
    }
    let dl = length(drift);
    drift = select(vec2f(0.0), drift / dl, dl > 1e-6);
    // THE BORES RUN UP A BED THAT RISES ALONG THE SWELL (round terrain-sea 5, the lead at Madrakah from 100 m: thin closed
    // outlines that read as contour lines). A bore's front is a line of equal travel time to the shore, a contour of the
    // depth: over a shoal or round a shelf those close into rings, fronts running out to sea on the shoal's far side.
    // Now only where the bed rises along the swell (its slope's way against the swell's), the side a swell breaks on;
    // a bed too level to say keeps them as before.
    let swellR = oceanRot(e * drift.x + f * drift.y);
    let facing = mix(1.0, smoothstep(-0.1, 0.4, dot(uphill, swellR)), smoothstep(0.02, 0.08, bedSlope));
    let u = fract(oceanU.surf.y * sqrt(max(seaDepth, 0.0)) + oceanU.time.x * oceanU.surf.z + 0.12 * swHeight);
    let env = (1.0 - smoothstep(0.55 * oceanU.surf.x, oceanU.surf.x, seaDepth)) * smoothstep(0.02, 0.2, seaDepth) * stretch * facing;
    let frontSeen = 1.0 - smoothstep(0.5, 2.0, fpTex);
    // (Unresolved, a front's thin white line is no area of white: what it leaves, the bore, carries the coverage.)
    let front = smoothstep(0.0, 0.03, u) * (1.0 - smoothstep(0.03, 0.3, u)) * frontSeen * env;
    // What a bore leaves: dense just behind its front, thinning over the next third of the bores' spacing, gone before
    // the next bore (it was a tenth of the front's density there: a step at every front). Its age (s) is its phase.
    let boreLeft = smoothstep(0.0, 0.03, u) * exp(-u / 0.3) * (1.0 - smoothstep(0.5, 0.9, u));
    let bore = mix(OCEAN_BORE_MEAN, boreLeft, frontSeen) * env;
    let boreAge = u * oceanU.time.z / oceanU.surf.z;
    // A crest BREAKS where it rises higher than the water under it can carry (about 0.3 of the depth and a little more).
    // The foam it makes is a COVERAGE THAT AGES, from the surf's ages (oceanSurfAges, continuous): thick and fresh only
    // in the first half second after the crest rose over that depth - a band at the crest's front, a few metres wide;
    // behind it, while the crest stands over the shallows, lace that covers OCEAN_SURF_DENSITY of the surface where it
    // broke and OCEAN_SURF_HELD of that later; once the crest has left, lace whose holes grow (its density falls with
    // OCEAN_SURF_LIFE_S), gathering into the wind's streaks, then nothing. It fades in over the deepest quarter of the
    // surf's depth (no line along the depth where the surf begins). (Before: fresh white over every stretch of water the
    // crest stood over, and what it left at full density: flat white sheets with the outline of the depth.)
    // (Against a steep face: what the face lets the run-up carry, blended in with the band's weight.)
    let carry = mix(0.3 * clamp(seaDepth, 0.0, oceanU.surf.x) + 0.12, OCEAN_WALL_CARRY_M, wall);
    let e0 = oceanSwellHeightBack(deltaF, 0.0) - carry;
    let e1 = oceanSwellHeightBack(deltaF, 0.35) - carry;
    let e2 = oceanSwellHeightBack(deltaF, 0.8) - carry;
    let e3 = oceanSwellHeightBack(deltaF, 1.8) - carry;
    let e4 = oceanSwellHeightBack(deltaF, 3.0) - carry;
    let ages = oceanSurfAges(e0, e1, e2, e3, e4);
    // (How hard it breaks: the crest's highest excess in the 3 s; and how far it stands over that depth now.)
    let hard = smoothstep(0.0, 0.25, max(max(max(e0, e1), max(e2, e3)), e4));
    let rise = smoothstep(0.0, 0.15, e0);
    let shallow = 1.0 - smoothstep(0.75 * oceanU.surf.x, oceanU.surf.x, seaDepth);
    // (The share of this pixel's surf that is the rock face's alone: its thick white only next to the rock.)
    let wallOnly = wall * (1.0 - shallow);
    // A pool behind a rim (round terrain-sea 5, the enclosure test put back): no breaking crest, bore or wash there.
    // NOR IN WATER THE SWELL CANNOT REACH (round terrain-sea 6): rock over the sea both up and down the bed's slope
    // within some tens of metres (oceanSurfSheltered) - and no running edge or swash either: still water makes no foam.
    var exposed = 1.0;
    if (hard * shallow > 0.0 || bore > 0.0 || wall > 0.0 || lip > 0.0 || swashFilm > 0.0) {
      let enclosed = oceanSurfEnclosed(in.planeF, select(vec2f(1.0, 0.0), drift, dl > 1e-6));
      var sheltered = 0.0;
      if (enclosed < 1.0) { sheltered = oceanSurfSheltered(posRel - upR * (in.height - OCEAN_WALL_PROBE_UP_M), uphill); }
      exposed = 1.0 - max(enclosed, sheltered);
    }
    // THE WASH AGAINST ROCK (round terrain-sea 5): the swell alone, 0.2 m at Madrakah at the pictures' hour, seldom stood
    // over the face's OCEAN_WALL_CARRY_M and the band made no foam where it fired (job b5-w1). Every wave that reaches a
    // face surges up it and falls back white: the sea's whole height here (swell, wind waves, ripples) lifts the band's
    // foam (surge) - thick within OCEAN_WALL_THICK_M of the rock while the water stands high, lace over the band always,
    // in stretches along the face: a narrow broken white line that pulses with the waves.
    // (Fresh foam, made at every wave: not a film of bubbles - first flown, counted with the surf's old foam, it was a
    // faint film there, job b5-f2 - and from far its thick band fades to its MEAN, the band's share of the footprint,
    // not to the lace's.)
    let surge = smoothstep(-0.2, 0.3, in.height);
    // (The surf's terms one by one: the wash against rock, the crest that breaks - OCEAN_PROFILE_SKIP surfWash, surfCrest.)
    let washOn = select(1.0, 0.0, (prof & 4194304u) != 0u);
    let crestOn = select(1.0, 0.0, (prof & 8388608u) != 0u);
    let stretchWall = washOn * wall * (0.35 + 0.65 * stretch);
    let fresh = crestOn * rise * (1.0 - smoothstep(0.1, 0.6, ages.x)) * mix(1.0, 1.0 - smoothstep(0.3, OCEAN_WALL_THICK_M, wallX), wallOnly);
    // (At Madrakah's cliff foot the water is 1 to 4 m deep and its waves are low there: the surge alone made the line
    // faint from 600 m and 2 km - job b5-f3: the white stands at every wave, the surge lifting it.)
    let wallThick = stretchWall * (0.35 + 0.65 * surge) * mix(1.0 - smoothstep(0.3, OCEAN_WALL_THICK_M, wallX), min(1.0, 2.0 * OCEAN_WALL_THICK_M / max(fpMaj, 1e-3)), smoothstep(1.5, 5.0, fpTex));
    let young = rise * (1.0 - smoothstep(0.3, 3.0, ages.x));
    let carried = smoothstep(0.003, OCEAN_SURF_CARRY_M, film);
    // (Off a rock face the backwash carries the foam out, against the swell.)
    drift *= 1.0 - 2.0 * wallOnly;
    // Where the surf is: the shallows, and the band at a steep face in stretches along it (not a line of even white).
    let reach = max(shallow, stretchWall);
    washFoam = OCEAN_SURF_DENSITY * stretchWall * (0.65 + 0.35 * surge) * carried * exposed * detail;
    let crestBroken = crestOn * OCEAN_SURF_DENSITY * hard * reach * mix(OCEAN_SURF_HELD, 1.0, young) * exp(-ages.y / OCEAN_SURF_LIFE_S) * (1.0 - smoothstep(2.4, 3.0, ages.y)) * carried * exposed;
    let broken = max(crestBroken, washFoam);
    let bored = bore * carried * exposed;
    // The foam drifts shoreward with the water, along the swell: its lace is that of the place it was made, moved by
    // OCEAN_SURF_DRIFT_MPS times its age - the age since the crest left (while a crest stands over it, the foam rides
    // the water's own orbit: the lace is on the undisplaced plane) or since the bore's front passed. Mixed by the two
    // foams' densities; where neither has any, no drift (the lace of the whitecaps beyond the surf is not moved).
    // (The wash is made at every wave: of age none.)
    surfAge = (crestBroken * min(ages.y, 3.0) + bored * min(boreAge, 3.0)) / (broken + bored + 0.02);
    laceShift = (lr * (drift * (OCEAN_SURF_DRIFT_MPS * surfAge))) * g3;
    // What the breakers and bores leave, and the swash's film, gather into streaks along the wind with lanes of clear
    // water between them (oceanFoamStreaks; the mean density is kept) as they age: broken foam, not an even cover.
    let streaks = 0.2 + 1.6 * oceanFoamStreaks(in.planeF, fpTex);
    let gathered = mix(1.0, streaks, smoothstep(0.3, 2.0, surfAge));
    // The fresh band is a few metres wide, the swash's running edge half a metre: where the pixel is wider, their
    // thickness goes (what they cover stays, as lace: the band's mean, a pale line, not white pixels where a pixel's
    // centre happens to fall in the band).
    let freshSeen = 1.0 - smoothstep(1.5, 5.0, fpTex);
    let lipSeen = 1.0 - smoothstep(0.3, 1.5, fpTex);
    // THE RUNNING EDGE RUNS (round terrain-sea 5): white while the water advances over the bed (the swell rising here),
    // a faint wet line while it falls back - not a white contour drawn round every rock and shelf at every moment, which
    // from 100 m at Madrakah read as contour lines.
    let lipRun = lip * mix(0.15, 1.0, smoothstep(0.0, 0.04, e0 - e1)) * exposed;
    surfFoam = min(max(max(max(lipRun, swashFilm * exposed * streaks), broken * gathered), bored * gathered), 1.0) * detail;
    surfBreaker = max(max(max(fresh * carried * freshSeen, wallThick * carried) * exposed, front * exposed), 0.8 * lipRun * lipSeen) * detail;
    density = 1.0 - (1.0 - density) * (1.0 - surfFoam);
  }
  if (foamOn && wake.x > 0.0) {
    // Churned water is fresh, thick foam only where a hull works it; what it leaves is old foam: lace with the water
    // showing through, which gathers in the wind's streaks as it thins.
    let fresh = smoothstep(0.75, 0.98, wake.x);
    breaker = max(breaker, 0.6 * fresh);
    density = 1.0 - (1.0 - density) * (1.0 - saturate(0.85 * wake.x * mix(0.2 + 1.6 * oceanFoamStreaks(in.planeF, fpTex), 1.0, fresh)));
  }
  // The foam of an impact (round terrain-sea 5: the lead's law for a splashdown, judged on the
  // integrated splash). Until then: a plateau of density 0.85 to 0.55 of its reach with a THICK disc to 0.8 of it in the
  // first second, scaled by the bounding sphere about the vessel's origin (3.8 m for a capsule of 2 m) - on the
  // integrated splash a large flat white sheet with a hard outline and dark holes round the capsule; and on the lab's
  // float, held at its draft and seen from 25 m at 7 degrees, almost nothing (its thick disc lay under the float), and
  // nothing at +6 s (its density e-folded in 3 s). NOW, R the hull's radius at the waterline:
  //  - a DENSE PATCH OF AERATED WATER laid by the spray falling back and the rebound breaking (OCEAN_IMPACT_LAID),
  //    densest at the hull and thinning outwards into lace with holes (the tongues of what the spray threw are its rim),
  //    spreading over OCEAN_IMPACT_REACH and thinning in OCEAN_IMPACT_THIN_S: still lace at +6 s, a film at +10 s;
  //  - white where it is thick: near the hull in its first seconds the lace's thick cores; outwards and as it ages a film
  //    of bubbles (splashOld); thick, opaque white otherwise only in narrow bands - the churn at the hull's foot in the
  //    first seconds, the rebound's rim where it breaks;
  //  - THE REBOUND IS WATER (waves.ts oceanImpactCentre: a ring against the hull, never a dome over it): what the patch
  //    and the bubbles would lay on its body is thinned away while it stands (the sea's own shading, its glints);
  //  - under it all the aerated water (OCEAN_AERATED_SHARE): what the lace's holes show is pale water, not dark;
  //  - its light the surf's (surfShare: no more than falls on it).
  var splashOld = 0.0;   // density of impact foam that is a film of bubbles
  var impactFoam = 0.0;  // density of impact foam (all of it)
  var aerated = select(0.0, OCEAN_WAKE_AERATED * wake.x, foamOn);     // bubbles under the surface (0..1)
  for (var i = 0u; i < min(oceanU.counts.z, OCEAN_MAX_RIPPLES) && foamOn; i++) {
    let r = oceanU.ripples[i];
    let life = oceanU.foam.w;
    let t = r.z;
    if (t <= 0.0 || t >= life) { continue; }
    let im = oceanImpact(r.w);
    let reach = im.x * (OCEAN_IMPACT_REACH.x + oceanU.surf.w * (1.0 - exp(-t / OCEAN_IMPACT_REACH.y)));
    let off = in.planeF - r.xy;
    let rr = length(off);
    let dc = rr / reach;
    if (dc >= 1.3) { continue; }
    // The tongues: the rim's radius by the direction (0.64 to 1 of the reach), the same for the life of the impact.
    let ang = atan2(off.y, off.x + 1e-5);
    let seed = 40.0 * r.w;
    let d = dc / (0.82 + 0.18 * (0.6 * sin(5.0 * ang + seed) + 0.4 * sin(11.0 * ang + 2.3 * seed)));
    // The rebound's ring of water while it stands (its body, 0..1), and its rim breaking outwards as it falls.
    let rb = oceanReboundShape(t);
    let ringX = (rr - rb.y * im.x) / (OCEAN_REBOUND_WIDTH * im.x);
    let ring = (rb.x / OCEAN_REBOUND_HEIGHT) * exp(-ringX * ringX);
    // (Its thick white a narrow line on the crest, never on its body: first flown, rim and lace one band, a flat white
    // ring with a hard edge at +0.8 s - job b5-d2.) THE RIM's FOAM IS ITS LINE ALONE (round terrain-sea 6): the lace it
    // threw, a band of 0.45 coverage outside the crest from 0.55 to 2 s, was through the foam lace only the lace's largest
    // rafts - five isolated, fully covered white blobs with hard outlines in front of the ring at +0.83 / +1 s, the term
    // named by its switch (job b6-t3: impactRimLace alone drew them and nothing else; off, they were gone). What the rim
    // throws outwards is the crown's spray (the effects') and the patch's own outer lace.
    let rimOn = smoothstep(0.55, 0.75, t);
    let rim = select(1.0, 0.0, (prof & 131072u) != 0u) * rimOn * (1.0 - smoothstep(1.0, 1.4, t)) * exp(-sq((ringX - 0.6) / 0.3));
    // The churn at the hull's foot in the first seconds: THICK WHITE ONLY AGAINST THE HULL (to 0.15 R from its side), and
    // its foam thinning outwards through the lace to nothing at 1.9 R (round terrain-sea 6: thick and at 0.85 out to
    // 1.1-1.45 R it was a flat white ring with a hard outer edge at the hull's foot - job b6-t3, impactFoot alone).
    let rh = rr / im.x;
    let footOn = select(1.0, 0.0, (prof & 524288u) != 0u) * smoothstep(0.85, 1.0, rh) * (1.0 - smoothstep(1.2, 2.5, t));
    let footCore = footOn * (1.0 - smoothstep(1.0, 1.15, rh));
    let footLace = footOn * (1.0 - smoothstep(1.0, 1.9, rh));
    // (The rim is a FILM of bubbles, its white at most 0.4 of thick: drawn thick, rim and lace were white blobs with
    // hard edges and dark holes in front of the ring at +0.8 and +1 s - job b5-d4, the lead's verdict.)
    let band = im.y * max(footCore, 0.4 * rim) * detail;
    let laid = select(1.0, 0.0, (prof & 65536u) != 0u) * smoothstep(OCEAN_IMPACT_LAID.x, OCEAN_IMPACT_LAID.y, t) * exp(-max(t - OCEAN_IMPACT_LAID.y, 0.0) / OCEAN_IMPACT_THIN_S) * (1.0 - smoothstep(0.75 * life, life, t));
    // (The patch mostly a film of bubbles over the aerated water, its thick white the lace's cores at about half their
    // opacity: at +1 s an opaque white with holes of dark water in it - job b5-d3; its holes open outwards, where its
    // density falls, and show the aerated water's pale green.)
    let dens = max(OCEAN_IMPACT_CORE * im.y * laid * (1.0 - smoothstep(0.3, 1.0, d)) * (1.0 - 0.85 * ring), 0.75 * im.y * footLace) * detail;
    breaker = max(breaker, band);
    density = 1.0 - (1.0 - density) * (1.0 - dens);
    splashOld = max(splashOld, dens * (1.0 - band) * max(max(OCEAN_IMPACT_FILMY, smoothstep(0.0, 0.25, rim)), max(smoothstep(0.5, 0.9, d), smoothstep(2.5, 7.0, t))));
    impactFoam = max(impactFoam, dens);
    aerated = max(aerated, select(1.0, 0.0, (prof & 2097152u) != 0u) * im.y * smoothstep(0.1, 0.6, t) * (1.0 - smoothstep(0.35, 1.0, d)) * exp(-max(t - 1.0, 0.0) / 5.0) * (1.0 - 0.85 * ring) * detail);
  }
  // (Before the lap and the dissolve below: how far the foam here is an impact's old foam, or the surf's - whose thick
  // part, its fresh band, comes in by surfBreaker - and how far it is the surf's, which brdf_water lights as a layer
  // that takes no more light than falls on it.)
  let filmy = saturate((splashOld + OCEAN_SURF_FILMY * max(surfFoam - washFoam, 0.0)) / max(density, 1e-4));
  let surfShare = saturate((surfFoam + impactFoam) / max(density, 1e-4));
  // (And how far it is an impact's: its film thins to nothing at the lace's edge, below.)
  let impactShare = saturate(impactFoam / max(density, 1e-4));
  // The lap at a hull: where the water lies thin over something that floats in it (the eye ray meets the hull
  // within decimetres of the surface), the water works against it and froths: a ragged white ring at the waterline.
  if (objectPix && detail > 0.0 && foamOn && (prof & 1048576u) == 0u) {
    let thin =length(positionFromDepth(uv, dOpaque)) - dist;
    let lap = (1.0 - smoothstep(0.05, 0.55, thin)) * detail;
    breaker = max(breaker, 0.8 * (1.0 - smoothstep(0.02, 0.16, thin)) * detail);
    density = 1.0 - (1.0 - density) * (1.0 - 0.9 * lap);
  }
  // Where no other foam lies on it, the foam here is a whitecap's.
  let tail = select(0.0, 1.0, density - whitecap < 0.02);
  // The thinnest foam dissolves instead of leaving single specks.
  density = saturate((density - 0.08) / 0.92);
  // Foam is a layer with thickness: fresh foam is thick, opaque and white; what it leaves is thick only well inside
  // the lace (where T is far above the threshold) and thins towards its edges and around its holes to a film of
  // bubbles the water shows through (the pale green rim of real foam), pitted by the fine lace. Its relief (thicker
  // where T is higher: the gradient of T is its slope) is lit as its own surface.
  var foamOpaque = 0.0;
  var thick = 0.0;
  var foamShade = 1.0;
  var foamSlope = vec2f(0.0);
  if (density > 0.0) {
    // The lace: mean, second moment and gradient of T over the footprint, and T again much finer for the bubbles.
    // (Its place, and its change per metre of the plane: a whitecap's lies along the wind.)
    var lp = laceUv - laceShift;
    var lj = lr * g3;
    if (tail > 0.5) {
      let w = oceanU.streak.xy;
      lj = mat2x2f(OCEAN_TAIL_LACE * w, OCEAN_TAIL_LACE * vec2f(w.y, -w.x));
      lp = oceanU.streak.zw * OCEAN_TAIL_LACE + lj * in.plane0;
    }
    let laceM = textureSampleGrad(oceanLace, oceanSampler, lp, lj * dpx, lj * dpy);
    // (A whitecap's film lives on them: they stay for as long as the mips hold any of them, which is until a pixel is as
    // wide as the largest hole of the fine lace.)
    let fineLod = log2(max(fpTex * select(g3, OCEAN_TAIL_LACE.y, tail > 0.5) * OCEAN_LACE_FINE * OCEAN_LACE_SIZE, 1e-6));
    let bubbles = 1.0 - select(smoothstep(0.0, 1.5, fineLod), smoothstep(5.0, 7.0, fineLod), tail > 0.5);
    var laceFine = 0.5;
    var gT = laceM.ba;
    if (bubbles > 0.0) {
      let lf = textureSampleGrad(oceanLace, oceanSampler, lp * OCEAN_LACE_FINE, lj * dpx * OCEAN_LACE_FINE, lj * dpy * OCEAN_LACE_FINE);
      laceFine = mix(0.5, lf.r, bubbles);
      gT += lf.ba * (0.15 * OCEAN_LACE_FINE * bubbles);
    }
    let laceT = saturate(laceM.x + 0.15 * (laceFine - 0.5));
    let slopeT = transpose(lj) * gT;
    // Half-width of the foam edge: T's spread inside the footprint, at least the change of T across a pixel.
    let laceHalf = max(1.7320508 * sqrt(max(laceM.y - laceM.x * laceM.x, 0.0)), max(0.75 * length(slopeT) * fpTex, 0.004));
    var lump = 0.0;
    if (tail > 0.5) {
      // A WHITECAP: its solid white is a share of the lace too, the highest part of it: solid on the crest's front, torn
      // behind it. The rest is a film whose thickness grows with the square of how far T stands over the foam's edge: so it
      // varies at every size the lace has, from bubbles to rafts, and runs out to nothing at its edges and its old end.
      // Both are integrals over the T of the footprint: what a pixel does not resolve is in its mean, and the mean over
      // the lace is that of foamCriterion.ts foamDrawn at every distance. (A coarse footprint holds a few high T that its
      // spread alone does not tell: the interval grows to the whole range.)
      let edge = 1.0 - density;
      let solid = saturate(1.6 * breaker) * max(density - 0.075, 0.0);
      let width = min(laceHalf * (2.0 + 1.2 * laceHalf), 1.0);
      let low = clamp(laceT - laceHalf, 0.0, 1.0 - width);
      let high = low + width;
      let under = max(min(vec2f(low, high), vec2f(1.0 - solid)) - edge, vec2f(0.0));
      let film = tailFilm * saturate(1.0 - 0.09 / density) * 2.0 * laceFine * (under.y * under.y * under.y - under.x * under.x * under.x) / (width * density * density);
      let white = saturate((high - (1.0 - solid)) / width);
      foamOpaque = (white + film) * drawn;
      thick = white / max(white + film, 1e-4);
      // (The white is thickest, and palest, where the lace is highest; the mean over all of it stays.)
      lump = 0.4 * thick * (0.5 * (max(low, 1.0 - solid) + high) - (1.0 - 0.5 * solid));
    } else {
      // Covered fraction of the pixel: T inside its footprint is uniform about its mean with the measured spread
      // (within [0, 1], the range of T), and foam is where T > 1 - density.
      let laceLo = max(laceT - laceHalf, 0.0);
      let laceHi = min(laceT + laceHalf, 1.0);
      let cover = saturate((laceHi - (1.0 - density)) / max(laceHi - laceLo, 1e-4));
      // (An impact's old foam is a film of bubbles, never a thick layer: no solid cores, and half the film's opacity.)
      // (The surf's fresh foam is thick where the lace is well inside it, and thins at its edges and around its holes
      // like any foam: drawn solid, a front or a swash's edge read as paper laid on the water, request ocean-24.)
      // (Every fresh, thick foam likewise - the whitecaps' roller, the wake's churn, an impact's throw, the lap at a hull:
      // the law of round terrain-sea 4, no white thing on the water is a flat area with a hard outline.)
      let seen = 1.0 - smoothstep(0.06, 0.2, laceHalf);
      let inLace = smoothstep(0.0, 0.15, laceT - (1.0 - density));
      thick = max(saturate(1.6 * max(breaker, surfBreaker)) * inLace, saturate((laceT - (1.0 - density)) / 0.3) * (1.0 - 0.85 * filmy));
      // AN IMPACT's FILM THINS TO NOTHING AT ITS EDGE (round terrain-sea 6): the film's opacity stood at its full value
      // from the lace's contour in, so as the patch aged and its coverage fell, what was left were the lace's largest
      // rafts as islands of flat pale film with crisp outlines (the game's chase camera at +10 s, 8 m from the hull: job
      // b6-t3, impactPatch alone). Now it rises over the first 0.12 of T past the threshold (a few decimetres of the
      // lace): every island's edge is a fade, as a film of bubbles thins at its rim. (The surf's lace keeps its edge.)
      // (Where the footprint holds a spread of T wider than the fade, the covered fraction above already averages the
      // edges: no fade of its own there.)
      let filmEdge = mix(1.0, smoothstep(0.0, 0.12, laceT - (1.0 - density)), impactShare * seen);
      let film = 0.32 / 0.75 * (1.0 - 0.45 * filmy) * filmEdge;
      foamOpaque = cover * mix(film * (0.5 + 0.5 * laceFine), 1.0, thick);
    }
    foamShade = 0.9 + 0.2 * (laceFine - 0.5) + lump;
    // (A foam 3 cm thick where T is 0.3 above the threshold; the solid core is flatter, bubbles only.)
    foamSlope = slopeT * (0.1 * mix(1.0, 0.4, thick));
    let fl = length(foamSlope);
    if (fl > 0.9) { foamSlope *= 0.9 / fl; }
  }
  s.metallic = foamOpaque;
  // (1 = the forward pass's resolved foam; above 1 by the surf's share of it: brdf_water's waterFoamCos.)
  s.clearcoatRoughness = 1.0 + surfShare;
  // Albedo relative to fresh foam: the thinnest film a little greyer, and the bubbles' own shade.
  s.clearcoat = select(1.0, mix(oceanU.foam.y, 1.0, thick) * foamShade, foamOpaque > 0.0);
  // The foam's own normal: the wave's, flattened (foam fills the hollows), tilted by the foam's relief.
  s.t = oceanRot(normalize(normalize(nFixed + upF) - e * foamSlope.x - f * foamSlope.y));

  // Imagery colour: the sheet's (band), the seabed's (the terrain draws it with its albedo layer) or that of a stray
  // water fragment.
  s.albedo = select(vec3f(0.0), ga.rgb, sheet || strayWater || seabedPix);
  // Over an object in the water: the imagery colour of the seabed beside it (the water keeps its own colour).
  if (beside.x < 0.5 * OCEAN_DEEP) { s.albedo = textureLoad(gbufferAlbedoTex, vec2i(beside.yz * size), 0).rgb; }
  // Inside fadeStart that colour is the BED the terrain drew, and the bed of a pale shelf is far
  // brighter than any colour of water (sand 0.15 - 0.3 against water under 0.05): it is seen through the column by
  // the bottom term, and does not tint the water itself. (A dark bed, the basalt sand of the first site, tints as
  // before: luminance under 0.1.) A BED, not a bright speck of a dark one: the pebbles and stones of the first
  // site's basalt sand are bright pixels of its shelf (a few of them near the eye, single ones further out), and
  // the darkest of the pixel and four others 6 m of ground away (at least 8 pixels) decides: a shelf of pale sand
  // is pale in all five.
  waterTintScale = 1.0;
  if (!sheet && !strayWater) {
    var bed = luminance(s.albedo);
    if (bed > 0.1) {
      let tapPx = i32(clamp(6.0 / max(fpMin, 1e-3), 8.0, 96.0));
      for (var k = 0; k < 4; k++) {
        let o = select(vec2i(select(-tapPx, tapPx, k == 1), 0), vec2i(0, select(-tapPx, tapPx, k == 3)), k >= 2);
        let q = clamp(vec2i(pix) + o, vec2i(0), vec2i(size) - 1);
        bed = min(bed, luminance(textureLoad(gbufferAlbedoTex, q, 0).rgb));
      }
      waterTintScale = 1.0 - smoothstep(0.1, 0.16, bed);
    }
  }
  if (sheet) {
    // The band next to fadeStart: exactly the deferred pixel's inputs (detail is zero here), its own point included.
    s.pos = positionFromDepth(uv, dOpaque);
    s.viewDist = length(s.pos);
    s.v = -s.pos / max(s.viewDist, 1e-6);
    s.param = gm.a;
    s.roughness = gm.r;
    s.n = octDecode(textureLoad(gbufferNormalTex, pix, 0).xy);
    s.metallic = gm.g;
    s.clearcoat = 0.0;
    s.clearcoatRoughness = 0.0;
    waterFarWeight = 1.0;
    waterWhite = -1.0;
    waterAnchor = vec4f(0.0);
    waterFieldBaked = 0.0;
  } else {
    // The exact depth while the waves are drawn; towards fadeStart the 8-bit depth the sheet's G-buffer carries.
    let enc = encodeWaterDepth(bodyDepth);
    s.param = mix(round(enc * 255.0) / 255.0, enc, detail);
  }

  let view = (oceanU.counts.w >> 8u) & 15u;
${
  measure
    ? /* wgsl */ `
  // THE DEBUG VIEWS OF THE FOAM'S MEASURE (whiteCard, foamRadiance, surfAge), the measuring pipeline's alone.
  var dbgEarly = vec3f(0.0);
  // The foam, on the display's scale (0.6 = 1): its coverage of the pixel (all foam), the surf's share of the surface,
  // the surf foam's mean age (0..3 s). (Its fresh band: the foamMap view's red.)
  if (view == 12u) { dbgEarly = vec3f(waterFoamCoverage(s), surfFoam, surfAge / 3.0) * (0.6 / max(frame.exposure.x, 1e-30)); }
  // Where an impact acts (round terrain-sea 5, the splashdown's measure), on the display's scale: its foam's density,
  // the rebound's height here over its hull radius (the cavity's depth reads 0), the aerated water under the surface.
  if (view == 13u) {
    var dome = 0.0;
    for (var i = 0u; i < min(oceanU.counts.z, OCEAN_MAX_RIPPLES); i++) {
      let rp = oceanU.ripples[i];
      if (rp.z <= 0.0 || rp.z >= 1.0) { continue; }
      let im = oceanImpact(rp.w);
      dome = max(dome, oceanImpactCentre(rp.z, length(in.planeF - rp.xy), im).x / max(im.x, 0.01));
    }
    dbgEarly = vec3f(impactFoam, saturate(dome), aerated) * (0.6 / max(frame.exposure.x, 1e-30));
  }
  // Where the swell's run-up against a steep face fires (round terrain-sea 5, Madrakah's cliff foot), on the display's
  // scale: the rule's weight (the band x the slope test x the depth test), the band's geometry alone (how near the eye
  // ray meets the bed past the water point), the surf's foam where the rule fires.
  if (view == 14u) {
    let band = 1.0 - smoothstep(0.3 * OCEAN_WALL_BAND_M, OCEAN_WALL_BAND_M, wallX);
    dbgEarly = vec3f(wall, band, surfFoam * step(1e-3, wall)) * (0.6 / max(frame.exposure.x, 1e-30));
  }`
    : ''
}

  // ---- lighting: the deferred pass's terms, through the same brdf_water
  let r = b.center.w + s.altitude;
  var lit = vec3f(0.0);
  var bottomFar = vec3f(0.0);
  var sunEff = vec3f(0.0);
  // Clouds, as the deferred lighting applies them to the far sheet: the direct beam is the
  // sun term; what the cloud passes on diffusely is white light from the cloud base, ambient.
  var cl = vec2f(1.0);
  if ((prof & 256u) == 0u) { cl = cloudLight(posRel, bi, s.up, r, sunDir); }
  var cloudBase = vec3f(0.0);
  var sunAboveCloud = vec3f(0.0);   // the sun's illuminance here after the air and the eclipses, before the clouds
  let vis = sunVisibility(posRel, sunDir);
  if (vis > 0.0) {
    var sunE = frame.sunIlluminance.rgb * vis;
    sunE *= atmosphereSunTransmittance(transmittanceLut, u32(bi), r, muS);
    sunAboveCloud = sunE;
    cloudBase = sunE * (max(muS, 0.0) * (cl.y - cl.x));
    sunE *= cl.x;
    // The sun's shadow on the sea: of the shore and what stands on it (looked up over the shelf), of a thing in
    // the water (the pixel shows it), of a vessel at the water (where the way to the sun passes its box). With a vessel at the
    // water and deep water all round, the open sea beyond is in the sun: the lookup's eight taps are saved there
    // (profile: 0.08 ms at the splashdown). With no vessel at the water, or something in the air, it is looked up everywhere.
    var shaded = objectPix || (seabedPix && column < 60.0) || oceanU.counts.y == 0u || (oceanU.counts.w & 2u) != 0u;
    let sunF = oceanRotInv(sunDir);
    let toSun = vec2f(dot(sunF, e), dot(sunF, f));
    for (var i = 0u; i < min(oceanU.counts.y, OCEAN_MAX_VESSELS) && !shaded; i++) {
      let v = oceanU.vessels[i];
      // (With room for the swell the craft leans on, and for its parts that stand out.)
      let way = oceanBoxSpan(oceanBoxAxes(v, in.planeF - v.a.xy), oceanBoxAxes(v, toSun), oceanBoxHalf(v) + 0.1 * v.b.y + 1.0);
      shaded = way.y > way.x && way.x * muS < v.b.y + 1.0;
    }
    var shadow = 1.0;
    // (One comparison tap, request ocean-9: a shadow's edge on a sea with waves is broken by every ripple and seen
    // through the glitter, and the filtered lookup's eight-tap search cost the shelf 0.1 ms to find no blocker.)
    if (shaded && (prof & 128u) == 0u) { shadow = sampleSunShadowHard(posRel, s.n); }
    if (shadow > 0.0) {
      s.lightAlpha = 0.6 * frame.sunDir.w;
      if ((prof & 1024u) == 0u) { lit += brdfWaterDirect(s, sunDir) * sunE * shadow; }
      if (seeBottom) { bottomFar += waterBodyDirect(s, sunDir).bottom * sunE * shadow; }
      sunEff = sunE * shadow;
    }
  }
  s.lightAlpha = 0.0;
  var amb: AmbientInput;
  amb.skyIrradiance = vec3f(0.0);
  amb.envIrradiance = vec3f(0.0);
  amb.envSpecular = vec3f(0.0);
  amb.envSpecularCoat = vec3f(0.0);
  amb.skyReflection = vec3f(0.0);
  amb.specularOcclusion = 1.0;
  let layer = i32(b.fixedX.w);
  var skyHorizontal = vec3f(0.0);
  if (layer >= 0 && r < b.prevCenter.w) {
    let suv = skyIrradianceUvFromRMuS(max(r, b.center.w), muS, b.center.w, b.prevCenter.w);
    skyHorizontal = textureSampleLevel(skyIrradianceLut, linearClamp, suv, layer, 0.0).rgb;
  }
  // Under cloud about a third of the blue sky is still seen, and the cloud base adds its white light.
  // The sky the water MIRRORS under cloud: its two factors, worked out once here with this pass's sun and sky
  // from one tap of the cloud grid (cloudGridWgsl.ts: how closed the cover is, and under a deck the cloud where the
  // flat sea's mirrored ray through the screen cell meets the layer) and handed to every waterSkyRadiance of the
  // pixel.
  waterCloudIn = vec4f(0.0, 0.0, 0.0, 1.0);
  if ((prof & 256u) == 0u) { waterCloudIn = waterCloudFromGrid(textureSampleLevel(oceanCloudGrid, linearClamp, uv, 0.0), sunAboveCloud, muS, skyHorizontal); }
  amb.skyIrradiance = (skyHorizontal * mix(0.35, 1.0, cl.x) + cloudBase) * (0.5 + 0.5 * dot(s.n, s.up));
${
  measure
    ? /* wgsl */ `
  // THE LIT WHITE REFERENCE of this pixel (cd/m^2): a white Lambertian card square to the sun, in the sun (no shadow),
  // under this pixel's air, cloud and sky - the brightest any diffuse white can be in this light.
  if (view == 10u) { dbgEarly = (sunAboveCloud * cl.x + skyHorizontal * mix(0.35, 1.0, cl.x) + cloudBase + frame.sunIlluminance.rgb * frame.misc.x) / PI; }
  // The foam layer's own radiance: what this pixel would show wholly covered by its foam (its albedo, its normal, its sun
  // with the shadow, its sky), the water's terms left out (brdf_water's foam terms with a coverage of 1, written out).
  if (view == 11u) {
    var foamOnly = s;
    foamOnly.clearcoatRoughness = max(foamOnly.clearcoatRoughness, 1.0);
    var nF = normalize(waterPoint(s).n + s.up);
    if (foamOnly.clearcoatRoughness > 0.5) { nF = s.t; }
    dbgEarly = waterFoamAlbedo(foamOnly) / PI * (waterFoamCos(foamOnly, nF, sunDir) * sunEff + amb.skyIrradiance);
  }`
    : ''
}
  if ((prof & 512u) == 0u) { lit += brdfWaterAmbient(s, amb); }
  if (seeBottom) { bottomFar += waterBodyAmbient(s, amb).bottom; }
  var receiver = MAX_BODIES;
  if (s.altitude < 0.5 * b.center.w) { receiver = u32(bi); }
  for (var k = 0u; k < 2u; k++) {
    let sh = frame.shine[receiver * 2u + k];
    // Planetshine far below the sunlight on this pixel (moonlight by day) changes nothing visible: skipped.
    let shE = sh.illuminance.r + sh.illuminance.g + sh.illuminance.b;
    if (shE > 0.0 && shE > 1e-5 * (sunEff.r + sunEff.g + sunEff.b)) {
      lit += brdfWaterDirect(s, sh.dir.xyz) * sh.illuminance.rgb;
      if (seeBottom) { bottomFar += waterBodyDirect(s, sh.dir.xyz).bottom * sh.illuminance.rgb; }
    }
  }
  var lamps = lightsNear(posRel);
  for (var i = nextLight(&lamps); i != NO_LIGHT; i = nextLight(&lamps)) {
    let L = lightGrid.lights[i];
    var toL = L.posRange.xyz - posRel;
    if (L.endKind.w > 0.5) {
      // THE LIGHT's IMAGE IN THE WATER (the flame's light glittered in the sea at night, 95 % of the
      // night lift-off's blinks): the point of a capsule light that the mirror ray passes nearest, not the point
      // nearest the water - a flame's image is where its reflection is, along the whole flame.
      let ab = L.endKind.xyz - L.posRange.xyz;
      let a0 = L.posRange.xyz - posRel;
      let r = reflect(-s.v, s.n);
      let rab = dot(r, ab);
      let t = saturate((dot(r, a0) * rab - dot(a0, ab)) / max(dot(ab, ab) - rab * rab, 1e-6));
      toL = a0 + ab * t;
    }
    let d2 = dot(toL, toL);
    let range2 = L.posRange.w * L.posRange.w;
    if (d2 < range2) {
      let window = sq(saturate(1.0 - sq(d2 / range2)));
      // The source's own size widens the mirror's lobe, as the sun's disc does (0.6 times its angular radius): a light
      // metres wide some hundreds of metres away is a disc several times the sun's, mirrored by many facets at once (a
      // sheen with its glints in it), not a point that one facet in thousands mirrors for one frame.
      s.lightAlpha = 0.6 * min(L.intensity.a * inverseSqrt(max(d2, 1e-8)), 0.5);
      lit += brdfWaterDirect(s, toL * inverseSqrt(max(d2, 1e-8))) * L.intensity.rgb * (window / max(d2, 1e-4));
    }
  }
  s.lightAlpha = 0.0;
  lit += s.albedo * frame.sunIlluminance.rgb * (frame.misc.x / PI);
  let cov = waterFoamCoverage(s);
  // Aerated water after an impact: the bubbles under the surface send OCEAN_AERATED_SHARE of the light that enters back
  // out, green-white (the red is absorbed on the way): the pale patch a capsule sits in for the first seconds.
  if (aerated > 0.0) {
    lit += vec3f(0.42, 0.8, 0.72) * (amb.skyIrradiance + sunEff * max(muS, 0.0)) * (OCEAN_AERATED_SHARE * aerated / PI * (1.0 - cov));
  }

  // ---- the bed through the water, from the scene itself (the seabed as the deferred pass lit it, seen through
  // the column): the refracted image where the march is trusted, the bed straight behind the pixel elsewhere (the
  // same bed, the same light, the same column: no second look to switch to), brightened and darkened by the
  // caustics of the short waves. The modelled bottom of brdf_water takes over only as the detail fades.
  if (seeBottom) {
    var bed = bottomFar;
    let NoV = max(dot(s.n, s.v), 1e-4);
    let tr = (1.0 - waterFresnel(max(muS, 0.0))) * (1.0 - waterFresnel(NoV)) / 0.9604;
    let muW = waterRefractedCos(max(muS, 0.05));
    var so = s;
    var scene = vec3f(0.0);
    var known = 0.0;
    var straight = 0.0;
    if (seabedPix) {
      straight = 1.0;
      so.param = encodeWaterDepth(max(seaDepth, 0.0));
      let att = waterRrsOf(waterOptics(so), vec3f(0.0), muW, waterRefractedCos(max(dot(s.v, s.up), 0.0))).bottomAttenuation * tr;
      scene = textureLoad(sceneColorTex, pix, 0).rgb / max(frame.exposure.x, 1e-30) * att;
      known = 1.0;
    }
    if (conf > 0.0) {
      let ch = oceanU.shore.z * saturate(1.0 - hitDepth / 6.0);
      let seen = vec3f(
        textureSampleLevel(sceneColorTex, linearClamp, uv + (uvR - uv) * (1.0 - ch), 0.0).r,
        textureSampleLevel(sceneColorTex, linearClamp, uvR, 0.0).g,
        textureSampleLevel(sceneColorTex, linearClamp, uv + (uvR - uv) * (1.0 + ch), 0.0).b) / max(frame.exposure.x, 1e-30);
      so.param = encodeWaterDepth(hitDepth);
      let att = waterRrsOf(waterOptics(so), vec3f(0.0), muW, cosPath).bottomAttenuation * tr;
      scene = mix(scene, seen * att, max(conf, 1.0 - straight));
      known = max(known, conf);
    }
    bed = mix(bottomFar, scene, known * detail);
    // Caustics: sunlight reaching the bed point entered the surface up-sun of it; the short waves there focus it
    // (under a crest) or spread it (under a trough). The bundle's area changes by |det(1 + a H)|, a = (1 - 1/n) x
    // path, H the Hessian of the height: taken from the layers' convergence (curvature = mean wavenumber x
    // convergence / choppiness), as the footprint resolves them.
    if (bodyDepth < 8.0 && muS > 0.05 && sunEff.g > 0.0) {
      let sunW = refract(-sunDir, s.up, 1.0 / WATER_IOR);
      let cosW = max(dot(sunW, -s.up), 0.4);
      let hs = oceanRotInv(sunW - s.up * dot(sunW, s.up)) / cosW;
      let pS = in.planeF + bedHit * conf - vec2f(dot(hs, e), dot(hs, f)) * bodyDepth;
      var curv = 0.0;
      for (var c = 2u; c < OCEAN_CASCADES; c++) {
        let cs = oceanU.cascades[c];
        let lod = log2(max(fpTex * 256.0 * cs.geom.y, 1e-6));
        if (amp[c] == 0.0 || lod >= OCEAN_LOD_CUT) { continue; }
        let d = textureSampleLevel(oceanDeriv, linearRepeat, oceanCascadeUv(c, pS), c, max(lod, 0.0));
        curv += -(d.z + d.w) * amp[c] * sqrt(cs.stats.x) / max(cs.stats.y * oceanU.wind.w, 1e-6);
      }
      let q = 1.0 - 0.5 * (1.0 - 1.0 / WATER_IOR) * (bodyDepth / cosW) * curv;
      // 1 / |q|, softened where the bundle focuses to a line (a caustic is as bright as the sun's size and the
      // water's scattering let it be: about three times the mean).
      let focus = 0.95 / sqrt(q * q + 0.1);
      // The net itself: the ripples no texel of a cascade holds focus the light into a mesh of bright lines a few
      // centimetres to decimetres apart, two layers of it sliding over each other. Its picture is the foam lace
      // (a net of walls between holes), five times smaller, where the sunlight entered; it blurs with the depth and
      // with the footprint (the mip), and where it is no longer resolved it is its mean.
      let cuv = (oceanU.longOrigin.xy + (lr * pS) * oceanU.long.geom.y) * (OCEAN_LACE_TILES * 5.0);
      let clod = log2(max(fpTex * g3 * 5.0 * OCEAN_LACE_SIZE, 1.0)) + log2(1.0 + 0.25 * bodyDepth);
      let c1 = textureSampleLevel(oceanLace, linearRepeat, cuv + vec2f(112.0, 61.0) * oceanU.time.x, clod).r;
      let c2 = textureSampleLevel(oceanLace, linearRepeat, cuv * 1.37 + vec2f(-83.0, 97.0) * oceanU.time.x + vec2f(0.5, 0.25), clod + 0.45).r;
      let net = 1.0 + 1.5 * (1.0 - smoothstep(1.5, 4.5, clod)) * (smoothstep(0.7, 0.92, c1) + smoothstep(0.7, 0.92, c2) - 0.38);
      bed *= mix(1.0, focus * net, exp(-bodyDepth / 4.0) * (1.0 - smoothstep(6.0, 8.0, bodyDepth)) * detail * saturate(luminance(sunEff) / max(luminance(sunEff) + luminance(amb.skyIrradiance), 1e-9)));
    }
    lit += (bed - bottomFar) * (1.0 - cov);
  }

  // ---- vessels in the water: their image in the surface. What a ruffled sea gives is not a mirror image but a
  // smear, long up and down the view (the slopes towards and away from the eye turn the mirrored ray up and down) and
  // narrower across it (the slopes across are as steep, but turn the ray by the sine of the grazing angle only), that
  // wobbles with the waves the eye sees as shapes. So the eye ray is mirrored at the SMOOTH surface (swell, long
  // waves, the long chop), turned aside by the pixel's own ripples and both ways by seven slopes of the distribution
  // of what is finer, and each of the seven rays is followed through the vessel's box (along its keel, from the water
  // to its top: where a hull can be): where the picture shows the hull at a place on that
  // way, the hull's colour there; a ray that passes the hull, or whose way lies outside the frame, mirrors the sky like
  // any other water. The same seven slopes for every pixel: an image, not a stipple.
  var near = vec2f(0.0);
  var hulls: array<OceanVessel, 2>;
  // The eye stands over the origin of the plane, and a ray mirrored at the water runs on over the water away from it:
  // where that line does not pass the hull (with room for the turn the long waves give it), there is no image, and
  // none of what follows is worked out (profile: 0.05 ms at the splashdown, most of it for water without an image).
  // Of several on that line the first two are mirrored: what passes the first, or its image as it fades, shows the second. One
  // that the line only passes close by comes after all those that it meets.
  let outward = in.planeF / max(length(in.planeF), 1e-3);
  var first = vec2f(1e9);
  for (var i = 0u; i < min(oceanU.counts.y, OCEAN_MAX_VESSELS); i++) {
    let v = oceanU.vessels[i];
    let o = oceanBoxAxes(v, in.planeF - v.a.xy);
    let box = oceanBoxHalf(v);
    let far = max(v.b.y, length(box));
    let w = (1.0 - smoothstep(4.0 * far, 9.0 * far, length(max(abs(o) - box, vec2f(0.0))))) * detail;
    if (w <= 0.0) { continue; }
    let d = oceanBoxAxes(v, outward);
    let way = oceanBoxSpan(o, d, box + 0.15 * v.b.x + (0.2 + 0.4 * dot(s.v, upR)) * max(-dot(o, d), 0.0));
    let met = oceanBoxSpan(o, d, box);
    let at = select(1e8 + way.x, met.x, met.y > met.x);
    if (way.y <= way.x || at >= first.y) { continue; }
    if (at < first.x) {
      first = vec2f(at, first.x);
      near = vec2f(w, near.x);
      hulls[1] = hulls[0];
      hulls[0] = v;
    } else {
      first.y = at;
      near.y = w;
      hulls[1] = v;
    }
  }
  if (near.x > 0.0 && (prof & 8u) == 0u) {
    let pt = waterPoint(s);
    let alpha = waterAlphaOf(s, pt);
    let mw = waterMirror(s, pt, alpha);
    // Spread (one axis) of the slopes finer than the smooth surface.
    let sigV = sqrt(0.5 * max(oceanU.wind.y * pt.field - calm * slowVar, oceanU.glint.y));
    var hv = s.v - upR * dot(s.v, upR);
    hv = hv / max(length(hv), 1e-4);
    let nS = oceanRot(nSlowFixed);
    // Across the view: the slope of the ripples the pixel resolves, and the spread of those it does not.
    let av = cross(upR, hv);
    let ownA = dot(s.n - nS, av);
    let sigA = sqrt(0.5 * max(oceanU.wind.y * pt.field - calm * resolved, oceanU.glint.y));
    let mh0 = reflect(-s.v, nS);
    // (The seven slopes are shifted per pixel by up to half their spacing: the outlines of the seven images blur
    // into one another instead of standing as seven edges.)
    let jit = (blueNoise(pix).xy - 0.5) * 0.5;
    var sum = vec3f(0.0);
    var sky = vec3f(0.0);
    var skyKnown = false;
    var left = array<f32, 7>(1.0, 1.0, 1.0, 1.0, 1.0, 1.0, 1.0);   // of each ray, behind the first hull
    for (var i = 0u; i < 2u && near[i] > 0.0; i++) {
      let hull = hulls[i];
      // The water point from the middle of the vessel's box at sea level, and the box's axes (ROOT, level here).
      let ov = posRel - (oceanU.refRel.xyz + oceanRot(oceanSphereOffset(hull.a.xy)));
      var ax = oceanRot(e * hull.a.z + f * hull.a.w);
      ax = normalize(ax - upR * dot(ax, upR));
      let ay = cross(upR, ax);
      let oh = vec2f(dot(ov, ax), dot(ov, ay));
      let box = oceanBoxHalf(hull);
      // Where the mirrored ray's way over the water does not pass the box, none of the seven meets it (most of the water
      // around a vessel).
      var md = vec2f(dot(mh0, ax), dot(mh0, ay));
      md = md / max(length(md), 1e-4);
      let past = oceanBoxSpan(oh, md, box + 0.15 * hull.b.x + 2.0 * dot(s.v, upR) * (abs(ownA) + 1.7 * sigA) * max(-dot(oh, md), 0.0));
      let taps = select(0, 7, past.y > past.x);
      for (var k = 0; k < taps; k++) {
        // (Slopes at -1.5 .. 1.5 standard deviations, weights of the Gaussian, summing to one.)
        let dl = (f32(k) - 3.0) * 0.5 + jit.x;
        let wk = exp(-0.5 * dl * dl) * 0.2161;
        let nk = normalize(nS + hv * (dl * sigV) + av * (ownA + (OCEAN_IMAGE_ACROSS[k] + jit.y) * sigA));
        let m = reflect(-s.v, nk);
        let mu = dot(m, upR);
        if (mu <= 0.0) { continue; }
        // The ray's way through the box: from where it enters to where it leaves it, or rises above its top.
        let way = oceanBoxSpan(oh, vec2f(dot(m, ax), dot(m, ay)), box);
        let t0 = way.x;
        let t1 = min(way.y, (hull.b.y - dot(ov, upR)) / mu);
        if (t1 <= t0) { continue; }
        // The box only says where a hull CAN be. The image is of the hull the picture shows: four places along
        // that way, closer together where it begins, for there most hulls do, each looked up in the picture; the first that
        // holds something standing in the air at the ray's own distance (not the bed, not the sheet, not the sky behind) is
        // what the ray meets. A ray that meets nothing there goes on to the sky, which is what the water mirrors anyway:
        // nothing is added.
        var hit = false;
        var col = vec3f(0.0);
        var before = t0;
        for (var j = 0; j < 4 && !hit; j++) {
          let t = mix(t0, t1, sq((f32(j) + 0.5) * 0.25));
          let come = t - before;
          before = t;
          let pu = projectToUv(posRel + m * t);
          if (pu.w <= 0.0 || any(pu.xy <= vec2f(0.0)) || any(pu.xy >= vec2f(1.0))) { continue; }
          let hp = vec2i(clamp(pu.xy * size, vec2f(0.0), size - 1.0));
          let dq = textureLoad(sceneDepthOpaqueTex, hp, 0);
          if (dq <= 0.0) { continue; }
          let id = u32(textureLoad(gbufferMaterialTex, hp, 0).b * 255.0 + 0.5);
          if (id == MATERIAL_TERRAIN || id == MATERIAL_REGOLITH || id == MATERIAL_WATER) { continue; }
          // (The ray is at the surface the picture shows there or behind it: by no more than half the hull's breadth, or
          // than it has come since the last place, for then it went through that surface on the way.)
          let behind = pu.w - viewZFromDepth(dq);
          if (behind > -0.15 * hull.b.x && behind < max(hull.b.x, come)) {
            // (No brighter than the screen's white: seven looks at a hull find the glint of the sun on it here and there, and it
            // would stand in the water as single sparks.)
            let seen = textureSampleLevel(sceneColorTex, linearClamp, pu.xy, 0.0).rgb;
            col = seen / (max(luminance(seen), 1.0) * max(frame.exposure.x, 1e-30));
            hit = true;
          }
        }
        if (!hit) { continue; }
        if (!skyKnown) {
          sky = waterSkyRadiance(s, mw.xyz, alpha);
          skyKnown = true;
        }
        sum += (col - sky) * (wk * near[i] * left[k]);
        left[k] *= 1.0 - near[i];
      }
    }
    lit += sum * (mw.w * (1.0 - cov));
  }

  // Debug views (OCEAN_DEBUG_VIEWS): one term at a time, same exposure.
  if (view != 0u) {
    var d = vec3f(0.0);
    let pt = waterPoint(s);
    let alpha = waterAlphaOf(s, pt);
    let m = waterMirror(s, pt, alpha);
    switch (view) {
      case 1u: { d = waterSkyRadiance(s, m.xyz, alpha) * m.w * (1.0 - cov); }
      case 2u: { d = (waterBodyAmbient(s, amb).total + waterBodyDirect(s, sunDir).total * sunEff) * (1.0 - cov); }
      case 3u: {
        var ss = s;
        ss.lightAlpha = 0.6 * frame.sunDir.w;
        ss.albedo = vec3f(0.0);
        d = (brdfWaterDirect(ss, sunDir) - waterBodyDirect(ss, sunDir).total * (1.0 - cov)) * sunEff;
      }
      case 4u: { d = vec3f(cov * s.clearcoat) * 2000.0; }
      case 5u: { d = (s.n * 0.5 + 0.5) * 2000.0; }
      case 6u: { d = vec3f(s.roughness, sqrt(alpha), detail) * 2000.0; }
      case 7u: { d = vec3f(max(breaker, surfBreaker), density, mapped) * 2000.0; }
      case 8u: { d = vec3f(conf, min(seaDepth, 10.0) * 0.1, hitDepth * 0.1) * 2000.0; }
      // Surf inputs, on the display's scale: depth of the bed below sea level (0..3 m), the swell's height (-1.5..1.5 m), the film of water over the bed (0..1 m).
      case 9u: { d = vec3f(saturate(seaDepth / 3.0), saturate(swHeight / 3.0 + 0.5), saturate(seaDepth + in.height)) * (0.6 / max(frame.exposure.x, 1e-30)); }
${measure ? '      // whiteCard, foamRadiance, surfAge, impact: the measuring pipeline\'s (dbgEarly).\n      case 10u, 11u, 12u, 13u, 14u: { d = dbgEarly; }' : ''}
      default: { d = lit; }
    }
    lit = d;
  }

  var o: FsOut;
  o.color = vec4f(writeHdr(lit * frame.exposure.x) * opacity, opacity);
  // Motion vectors of the surface itself (water particle motion, swell, body rotation, camera). The evolving
  // wave pattern has no single motion vector (dispersive, many directions): TAA treats it like any change.
  o.velocity = velocityFromClip(in.currClip, in.prevClip);
  return o;
}
`;

/** Readback of the displaced surface at query points (plane offsets from the reference point). */
export const READBACK_WGSL = /* wgsl */ `
#include "frame"
@group(1) @binding(0) var<uniform> oceanU: OceanUniforms;
@group(1) @binding(1) var<storage, read> queries: array<vec4f>;     // xy = plane offset of the horizontal position
@group(1) @binding(2) var<storage, read_write> results: array<vec4f>; // x = total height, y = swell, z = FFT, w = ripple
@group(1) @binding(3) var<storage, read_write> residual: array<f32>;
@group(1) @binding(4) var oceanDisp: texture_2d_array<f32>;
@group(1) @binding(5) var oceanDispPrev: texture_2d_array<f32>;
#include "ocean_waves"
@compute @workgroup_size(64, 1, 1)
fn readback(@builtin(global_invocation_id) id: vec3u) {
  let i = id.x;
  if (i >= arrayLength(&queries)) { return; }
  let q = queries[i].xy;
  let dist = length(vec3f(q, oceanU.axisF.w));
  let detail = oceanDetail(dist);
  // The drawn vertex at Lagrangian p0 lands at p0 + D(p0): solve p0 + D(p0) = q by fixed-point iteration.
  var p0 = q;
  var sp: OceanSurfacePoint;
  for (var k = 0; k < 12; k++) {
    let amp = oceanAmplitudes(p0, 1e4);
    sp = oceanSurfaceAt(p0, 0.0, detail, amp, false);
    p0 += q - sp.finalPlane;
  }
  let amp = oceanAmplitudes(p0, 1e4);
  sp = oceanSurfaceAt(p0, 0.0, detail, amp, false);
  results[i] = vec4f(sp.height, sp.swell, sp.fft, sp.ripple);
  residual[i] = length(q - sp.finalPlane);
}
`;

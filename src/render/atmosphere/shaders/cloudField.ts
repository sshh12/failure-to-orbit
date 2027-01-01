/**
 * The low clouds as a function of the place and the time alone, and its cache round the eye.
 *
 * THE FUNCTION. Plumes stand on a lattice of rows of latitude in the frame of the cloud noise (the body's axes,
 * turned with the wind): no seams, no camera in it, the same for whoever looks. A plume is a stack of three
 * paraboloids; whether it stands, and how large, follows from the cover the weather asks for at its place, which
 * gathers in clusters. Where the cover closes, the cells of a deck take the plumes' place. The bodies are bent by
 * three smooth waves and carry billows of eight sizes, tall ones of two more, all in three dimensions.
 *
 * THE CACHE. What does not depend on the height is kept in square rings of texels round the eye, each twice as
 * coarse and as wide as the one before: the weather (from the map and the largest noise), and per column the top
 * of the smooth body and the distance to its outline. The march makes a dome of the two and adds the billows.
 * Clouds too small for a ring's texels, and every cloud too far away for the rings, are a share of the pixel.
 */

/** Rings of columns the uniform has room for. */
export const FIELD_RINGS = 8;
/** Rings of weather. */
export const FIELD_WEATHER_RINGS = 5;
/**
 * Sizes of plumes: the cell each stands in (m, at scale 1), its share of the cover, and the largest texel (as a share of
 * the size) that still draws it. Four, for `share` and `gone` of the uniform are one vector each; the first two are bent by
 * the close waves, the others by the wide ones.
 */
export const FIELD_PLUMES = [
  { size: 520, share: 0.18, texel: 0.4 },
  { size: 1150, share: 0.26, texel: 0.35 },
  { size: 2500, share: 0.32, texel: 0.35 },
  { size: 5200, share: 0.24, texel: 0.35 },
] as const;
/** Common period of every noise of the field, m at scale 1: all tiles below divide it. */
export const FIELD_PERIOD = 41600;
const BILLOW_TILE = 3200;
/** Tile of the finest billows. */
export const FINE_TILE = 200;
/** Turned axes of the billows, by columns: their lattice shows in no direction that a deck lies in. */
export const FIELD_TURN = [[0.36, 0.48, -0.8], [-0.8, 0.6, 0], [0.48, 0.64, 0.6]] as const;
/** How far billows stand out at most (m at scale 1), and how much further on a body of more than a kilometre. */
export const BILLOW_REACH = 320;
export const BILLOW_REACH_TALL = 160;
/** Tile of the waves that bend the clouds (m at scale 1). */
export const WARP_TILE = 10400;
/** Cover from which on a part of it is a closed deck. */
const FIELD_DECK_FROM = 0.45;
/** Mean of the fair-weather fields, as a share of `fairWeatherCoverage`: what they are where a pixel is too large to show them. */
export const FAIR_MEAN = 0.22;
/** Mean of the billow noise. */
const BILLOW_MEAN = 0.48;
/** Footprint (m) from which no single cloud is drawn any more. */
export const FIELD_FAR = 2500;
/** Share of a ring's side, on each side of the eye, that is read: the rest is what the eye may move before the ring follows. */
export const FIELD_REACH = 0.46;
/** How far plumes are placed, in units of the reach of the widest ring that draws them: to its corners, which come into reach when the eye moves. */
export const FIELD_DRAWN = 0.718 / FIELD_REACH;
const SIZES = FIELD_PLUMES.length;

export const CLOUD_FIELD_UNIFORM_WGSL = /* wgsl */ `
struct CloudFieldU {
  east: vec4f,     // axes of the anchor's plane in the noise frame; w of the first two = the eye along them (m)
  north: vec4f,
  up: vec4f,       // w = how far (m) the eye stands under the top of the reference sphere at the anchor
  at: vec4f,       // sine, cosine of the anchor's latitude, seed, reference radius (m)
  eye: vec4f,      // the eye in the noise frame modulo the period of the noise (m); w = reference radius over the eye's distance from the centre
  eyeTurned: vec4f, // the same in the turned axes of the billows; w = how far the finest billows have risen (tiles)
  look: vec4f,     // scale of every length written in the shader, how much the billows stand out, 0 a surface .. 1 a veil, level of the column rings below which none is read (it rises from one ring to the next before the finer one is given up)
  size: vec4f,     // texels along a side of a column ring, number of column rings (0 = the eye is too far away for single clouds), texels along a side of a weather ring, column rings kept at a time (ring i lies in layer i modulo it)
  share: vec4f,    // per size of plumes: its share of the cover
  gone: vec4f,     // and the first column ring whose texels are too large to draw it
  far: vec4f,      // x = how far (m) from the eye single clouds are drawn
  ring: array<vec4f, ${FIELD_RINGS}>,      // column rings: centre (texels), texel (m), half width that counts (m)
  weather: array<vec4f, ${FIELD_WEATHER_RINGS}>,   // the weather's
  rows: array<vec4f, ${SIZES}>,      // per size of plumes: size (m), rows in the window
  rows2: array<vec4f, ${SIZES}>,     // lower edge of the first row, height of a row (rad, from the anchor's latitude), first entry in the table of rows, number of the first row
}
`;

/** Places and points. Needs \`field: CloudFieldU\`. */
export const CLOUD_FIELD_FRAME_WGSL = /* wgsl */ `
/// The place (m, in the anchor's plane at the reference radius) under a point: q relative to the eye in the noise frame, h its altitude.
fn fieldPlace(q: vec3f, h: f32) -> vec2f {
  return vec2f(field.east.w + dot(field.east.xyz, q), field.north.w + dot(field.north.xyz, q)) * (field.at.w / (field.at.w + h));
}
/// The vertical (noise frame) through a point: q relative to the eye, h its altitude.
fn fieldUp(q: vec3f, h: f32) -> vec3f {
  return (q + field.east.xyz * field.east.w + field.north.xyz * field.north.w + field.up.xyz * (field.at.w - field.up.w)) / (field.at.w + h);
}
/// The point at altitude h over a place, relative to the eye.
fn fieldPoint(xy: vec2f, h: f32) -> vec3f {
  let p = xy / field.at.w;
  let z = sqrt(max(1.0 - dot(p, p), 0.0));
  let s = 1.0 + h / field.at.w;
  return field.east.xyz * (xy.x * s - field.east.w) + field.north.xyz * (xy.y * s - field.north.w)
       + field.up.xyz * (field.up.w + h * z - field.at.w * dot(p, p) / (1.0 + z));
}
/// A small step v (noise frame) from a place: xy = in the anchor's plane, z = upwards. (Upwards THERE: seen along the
/// anchor's axes a cloud would be bent otherwise after a new anchor.)
fn fieldAlong(v: vec3f, xy: vec2f) -> vec3f {
  let p = xy / field.at.w;
  let a = vec3f(dot(field.east.xyz, v), dot(field.north.xyz, v), dot(field.up.xyz, v));
  let up = dot(a, vec3f(p, sqrt(max(1.0 - dot(p, p), 0.0))));
  return vec3f(a.xy - up * p, up);
}
const FIELD_TURN = mat3x3f(${FIELD_TURN.flat().map((v) => v.toFixed(2)).join(', ')});
/// How far (m) a place is from the one under the eye.
fn fieldAway(xy: vec2f) -> f32 { return length(xy - vec2f(field.east.w, field.north.w) * field.eye.w); }
/// Level (with its fraction) in a set of rings: the finest that reaches a place and is not finer than the footprint.
fn fieldLevel(away: f32, footprint: f32, texel0: f32, half0: f32, first: f32, count: f32) -> f32 {
  let l = max(log2(max(footprint / texel0, 1.0)), log2(max(away / half0, 1e-3)) + 1.0);
  return clamp(l, first, count - 1.0);
}
/// Share of the next ring in the blend that ends a ring: over the last quarter of a level.
fn fieldBlend(l: f32) -> f32 { return saturate((l - floor(l)) * 4.0 - 3.0); }
`;

/** Needs the frame and \`fieldWeather: texture_2d_array<f32>\`. */
export const CLOUD_FIELD_WEATHER_WGSL = /* wgsl */ `
/// What the weather says of a place. 'which' 0: cover, density of the low clouds, depth they may grow to (km), relief of the
/// upper body (km); 1: amount of the upper body, its base and top (km), its extinction (1 / 100 m).
fn fieldWeatherAt(xy: vec2f, which: u32) -> vec4f {
  let l = fieldLevel(fieldAway(xy), 0.0, field.weather[0].z, field.weather[0].w, 0.0, ${FIELD_WEATHER_RINGS}.0);
  let i = u32(l);
  let f = fieldBlend(l);
  var a = textureSampleLevel(fieldWeather, linearRepeat, xy / (field.weather[i].z * field.size.z), 2u * i + which, 0.0);
  if (f > 0.0 && i < ${FIELD_WEATHER_RINGS - 1}u) { a = mix(a, textureSampleLevel(fieldWeather, linearRepeat, xy / (field.weather[i + 1u].z * field.size.z), 2u * i + 2u + which, 0.0), f); }
  return a;
}
`;

/** Needs the frame, `fieldWarp` and `cloudBaseNoise`. */
export const CLOUD_FIELD_CLUSTERS_WGSL = /* wgsl */ `
/// Waves of the largest scale (m), which push the clusters and the cells of a deck: where the ground lies along an axis
/// of their lattices, at the equator and the poles, they would otherwise stand in rows a tile apart.
fn fieldAstray(q: vec3f) -> vec3f {
  // (Never so far that it folds them: it goes with the clouds' scale, and not beyond a share of its own waves.)
  return (textureSampleLevel(fieldWarp, linearRepeat, (atmo.noiseLarge.xyz + q) * atmo.noiseLarge.w, 0.0).rgb - 0.5) * min(30000.0 * field.look.x, 0.086 / atmo.noiseLarge.w);
}
/// Clusters of tens of kilometres, of clusters of a few: x = the cover at a point (its mean over a region stays the
/// cover asked for), y = how tall plumes grow there, z = the cover that the plumes and the deck are given. 'levels' = 2 for
/// these; 3 where they are not drawn one by one.
fn fieldClusters(q: vec3f, cover: f32, footprint: f32, levels: i32) -> vec3f {
  var c = cover;
  var given = cover;
  var tall = 0.55;
  let p = field.eye.xyz + q;
  var tile = ${FIELD_PERIOD}.0 * field.look.x;
  let push = (textureSampleLevel(fieldWarp, linearRepeat, p / tile, 0.0).rgb - 0.5) * 5000.0 * field.look.x + fieldAstray(q);
  for (var k = 0; k < levels; k++) {
    // (A pixel larger than their cells sees their mean. And what is nearly closed has no clusters, nor has a cluster that is:
    // the little that they leave open would be hairlines along the walls of their cells, and their edges cliffs.)
    let keep = (1.0 - smoothstep(0.08, 0.2, footprint / tile)) * (1.0 - smoothstep(0.6, 0.9, c));
    let v = textureSampleLevel(cloudBaseNoise, linearRepeat, (p + push) / tile + 0.37 * f32(k), max(log2(footprint / tile * 128.0), 0.0));
    let s = max(pow(c, 0.34), 0.02);   // share of the ground that lies in clusters
    // (The finest cells fray the outlines, which would be long smooth curves.)
    let u = (v.b + 0.22 * (v.a - 0.5) * (1.0 - smoothstep(0.02, 0.08, footprint / tile)) - (1.0 - s)) / s;
    // Dense in the middle and thin at the rim, the wider the sparser: over the cluster its mean is c / s.
    let r = min(c / s, 0.95);
    c = mix(c, max(r * (2.0 - r) * smoothstep(0.0, 2.0 * (1.0 - r) / (2.0 - r), u), 0.03 * c), keep);
    if (k < 2) {
      tall += 0.6 * saturate(u) * keep + 0.3 * s * (1.0 - keep);
      given = c;
    }
    tile /= 3.0;
  }
  return vec3f(c, tall, given);
}
/// The part of a cover that is a closed deck, and how deep (m) that may grow where the weather allows clouds of a depth.
fn fieldDeck(c: f32) -> f32 { return c * smoothstep(${FIELD_DECK_FROM}, 0.9, c); }
fn fieldDeckDepth(depth: f32) -> f32 { return 0.55 * min(depth, 0.58 * atmo.cloudLow.x); }
`;

/** What the passes that fill the rings share. \`fieldPass.ring.x\` = which ring the columns pass or the weather pass fills, or which size of plumes the plume pass places. */
const FILL_WGSL = /* wgsl */ `
struct FieldPass { ring: vec4u }
@group(2) @binding(0) var<uniform> field: CloudFieldU;
@group(2) @binding(1) var<uniform> fieldPass: FieldPass;
/// The place of texel 'pix' of a ring of n texels round 'centre' (texels). (A texel keeps its place while the ring moves over it.)
fn fieldTexel(pix: vec2i, centre: vec2f, n: i32, texel: f32) -> vec2f {
  let lo = vec2i(centre) - n / 2;
  let i = lo + (((pix - lo) % n) + n) % n;
  return (vec2f(i) + 0.5) * texel;
}
/// A place of the rings in the root frame, relative to the eye (x, y, z), 'q' = the same in the noise frame.
fn fieldRoot(bi: u32, q: vec3f) -> vec3f {
  let f = vec3f(atmo.noiseRot.x * q.x - atmo.noiseRot.y * q.y, atmo.noiseRot.y * q.x + atmo.noiseRot.x * q.y, q.z);
  return frame.bodies[bi].fixedX.xyz * f.x + frame.bodies[bi].fixedY.xyz * f.y + frame.bodies[bi].fixedZ.xyz * f.z;
}
/// What the weather asks for where a cloud may stand: x = cover, y = how deep (m) it may grow. At one footprint, whoever
/// looks and from wherever: a cloud stands or does not.
fn fieldWanted(xy: vec2f) -> vec2f {
  let bi = u32(atmo.bodies.z);
  let q = fieldPoint(xy, atmo.cloudShell.z);
  let map = cloudMapAt(bi, fieldRoot(bi, q), 150.0);
  return vec2f(saturate(cloudLowCover(map.c, map.top) + cloudFairWeather(cloudLargeNoise(q, 150.0), map.c, 150.0)), cloudLowDepth(map.top));
}
`;

/** A row of latitude of the lattice: as many whole cells as fit round the body, of which 'count' lie in the window. Needs `fieldRows`. */
const ROW_WGSL = /* wgsl */ `
struct FieldRow { cells: f32, first: f32, lon: f32, width: f32, record: u32, count: f32 }   // cells round the body, number of the window's first, its western edge (from the anchor's longitude) and width (rad), its first record, cells in the window
fn fieldRow(k: u32, j: u32) -> FieldRow {
  let at = 2u * (u32(field.rows2[k].z) + j);
  let a = fieldRows[at];
  let b = fieldRows[at + 1u];
  return FieldRow(a.x, a.y, a.z, a.w, u32(b.x), b.y);
}
`;

/** One of the weather's rings (`fieldPass.ring.x`): the column function of the map, the noise and the sheets, once per texel. */
export const CLOUD_FIELD_WEATHER_CS_WGSL = /* wgsl */ `
${FILL_WGSL}
@group(2) @binding(2) var fieldOut: texture_storage_2d_array<rgba16float, write>;
@compute @workgroup_size(8, 8, 1)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let l = fieldPass.ring.x;
  let xy = fieldTexel(vec2i(id.xy), field.weather[l].xy, i32(field.size.z), field.weather[l].z);
  // (Not blurred to the texel where that is wider than what the weather is made of: cover and density would be others.)
  let bi = u32(atmo.bodies.z);
  let q = fieldPoint(xy, atmo.cloudShell.z);
  let col = cloudWeatherAt(bi, fieldRoot(bi, q), q, clamp(field.weather[l].z, 150.0 * sheetScale(), 1500.0 * sheetScale()), 0.0);
  textureStore(fieldOut, id.xy, 2u * l, vec4f(col.mean, col.dens, col.depth / 1000.0, col.relief / 1000.0));
  textureStore(fieldOut, id.xy, 2u * l + 1u, vec4f(col.amtUp, col.upBase / 1000.0, col.upTop / 1000.0, col.extUp * 100.0));
}
`;

/** The plumes of one size (`fieldPass.ring.x`) that stand in the window round the eye: place (m), radius and height (m), two random numbers. */
export const CLOUD_FIELD_PLUMES_CS_WGSL = /* wgsl */ `
#include "hash"
${FILL_WGSL}
@group(2) @binding(3) var fieldWarp: texture_3d<f32>;
@group(2) @binding(4) var<storage, read> fieldRows: array<vec4f>;
@group(2) @binding(5) var<storage, read_write> plumes: array<vec4u>;
${ROW_WGSL}
${CLOUD_FIELD_CLUSTERS_WGSL}
@compute @workgroup_size(64)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let k = fieldPass.ring.x;
  if (id.y >= u32(field.rows[k].y)) { return; }
  let row = fieldRow(k, id.y);
  let c = f32(id.x >> 1u);
  if (c >= row.count) { return; }
  let slot = row.record + id.x;
  plumes[slot] = vec4u(0u);
  var i = row.first + c;
  if (i >= row.cells) { i -= row.cells; }
  var h = hash4(i32(i), i32(field.rows2[k].w) + i32(id.y), i32(k) * 2 + i32(id.x & 1u), i32(field.at.z));
  var r: array<f32, 7>;
  for (var j = 0; j < 7; j++) { r[j] = hash_to_unit(h); h = hash_u32(h); }
  let lat = field.rows2[k].x + (f32(id.y) + r[0]) * field.rows2[k].y;
  let lon = row.lon + (c + r[1]) * row.width;
  // The place in the anchor's plane, from differences alone.
  let sl = field.at.x * cos(lat) + field.at.y * sin(lat);
  let cl = field.at.y * cos(lat) - field.at.x * sin(lat);
  let t = sin(0.5 * lon);
  let xy = vec2f(cl * sin(lon), sin(lat) + cl * field.at.x * 2.0 * t * t) * field.at.w;
  // (As far as the last ring that draws them is drawn: what comes into its reach later is there already.)
  if (fieldAway(xy) > ${FIELD_DRAWN} * field.ring[u32(min(field.gone[k], field.size.y)) - 1u].w || cl * cos(lon) * field.at.y + sl * field.at.x < 0.5) { return; }
  let w = fieldWanted(xy);
  if (w.x < 0.004) { return; }
  let cc = fieldClusters(fieldPoint(xy, atmo.cloudShell.z), w.x, 0.0, 2);
  // (What the deck leaves; the mean area of a plume is 0.42 of its cell, and two points try for each.)
  let deck = fieldDeck(cc.x);
  let single = clamp((cc.x - deck) / max(1.0 - deck, 1e-3), 0.0, 0.98);
  let chance = min(-log(1.0 - single) * field.share[k] / 0.84, 1.0);
  if (r[2] >= chance) { return; }
  // (Born small: a plume that the drifting weather calls up does not pop.)
  let grown = saturate((chance - r[2]) / max(chance, 0.05) * 1.6);
  let radius = field.rows[k].x * (0.30 + 0.26 * r[3]) * sqrt(grown);
  let height = min(radius * min((0.55 + 0.75 * r[4]) * cc.y * 1.15, 1.75), w.y);
  plumes[slot] = vec4u(bitcast<u32>(xy.x), bitcast<u32>(xy.y), pack2x16float(vec2f(radius, height)), pack2x16unorm(vec2f(r[5], r[6])));
}
`;

const PLUMES_READ_WGSL = /* wgsl */ `
${FILL_WGSL}
@group(2) @binding(3) var fieldWarp: texture_3d<f32>;
@group(2) @binding(4) var<storage, read> fieldRows: array<vec4f>;
@group(2) @binding(5) var<storage, read> plumes: array<vec4u>;
${ROW_WGSL}
@group(2) @binding(6) var fieldBillow: texture_3d<f32>;
/// Where the plumes are asked at a place: pushed by waves of about their own size, so that nothing is round (and not
/// further: steeper waves would draw some of them out into streaks). xy = for the two small sizes, zw = the large.
fn fieldPushed(xy: vec2f) -> vec4f {
  let big = field.look.x;
  let here = field.eye.xyz + fieldPoint(xy, atmo.cloudShell.z);
  let wide = (textureSampleLevel(fieldWarp, linearRepeat, here / (${FIELD_PERIOD}.0 * big), 0.0).rgb - 0.5) * 4500.0 * big;
  let close = (textureSampleLevel(fieldWarp, linearRepeat, here / (${WARP_TILE}.0 * big) + 0.37, 0.0).rgb - 0.5) * 1100.0 * big;
  return vec4f(xy + fieldAlong(close, xy).xy, xy + fieldAlong(wide, xy).xy);
}
/// Latitude against the anchor's and longitude from it, of a place in the anchor's plane.
fn fieldLatLon(at: vec2f) -> vec2f {
  let p = at / field.at.w;
  let z = sqrt(max(1.0 - dot(p, p), 0.0));
  let axis = field.at.y * z - field.at.x * p.y;
  // (The sine of the difference, from products that do not cancel.)
  let hyp = length(vec2f(p.x, axis));
  return vec2f(asin(clamp((field.at.y * p.y + field.at.x * z) * field.at.y - hyp * field.at.x, -1.0, 1.0)), atan2(p.x, axis));
}
struct Plume { at: vec2f, radius: f32, height: f32, second: vec2f, third: vec2f }   // the two upper parts lean with the wind
fn fieldPlume(row: FieldRow, cell: i32, two: i32) -> Plume {
  let n = i32(row.count);
  var i = cell;
  if (row.count == row.cells) { i = ((i % n) + n) % n; }
  if (i < 0 || i >= n) { return Plume(); }
  let rec = plumes[row.record + u32(2 * i + two)];
  if (rec.z == 0u) { return Plume(); }
  let at = bitcast<vec2f>(rec.xy);
  let rh = unpack2x16float(rec.z);
  // (East at the plume, not at the anchor: the meridians run together towards the poles.)
  let p = at / field.at.w;
  let z = sqrt(max(1.0 - dot(p, p), 0.0));
  let turn = atan2((field.at.y * p.y + field.at.x * z) * p.x, field.at.y * z - field.at.x * p.y);
  let e = vec2f(cos(turn), sin(turn));
  let r = unpack2x16unorm(rec.w);
  let a = r.x * 6.2831853 + turn;
  let b = a + 3.0 * r.y;
  let lean = 1.46 * clamp(atmo.cloudWind.x, -0.16, 0.16) * rh.y * e;
  return Plume(at, rh.x, rh.y, lean + 0.30 * rh.x * vec2f(cos(a), sin(a)), 1.6 * lean - 0.25 * rh.x * vec2f(cos(b), sin(b)));
}
const FIELD_SECOND = 0.70;   // radii of the upper parts, in units of the lowest one's
const FIELD_THIRD = 0.46;
`;

/** The lattice cells round a place, for one size: declares j (row of the window) and i (cell), and leaves with \`continue\`. */
const latticeLoop = (at: string, reach: string, body: string): string => /* wgsl */ `
    let ll = fieldLatLon(${at});
    let j0 = i32(floor((ll.x - field.rows2[k].x) / field.rows2[k].y));
    let reach = ${reach};
    for (var j = max(j0 - reach, 0); j <= min(j0 + reach, i32(field.rows[k].y) - 1); j++) {
      let row = fieldRow(k, u32(j));
      if (row.count < 1.0) { continue; }
      // (The longitude nearest to the middle of the window, which may lie across a pole from the anchor.)
      let east = ll.y - row.lon;
      let i0 = i32(floor((east - 6.2831853 * round((east - 0.5 * row.count * row.width) / 6.2831853)) / row.width));
      // (Once each, in the short rows round a pole.)
      for (var i = i0 - reach; i <= min(i0 + reach, i0 - reach + i32(row.cells) - 1); i++) {
        for (var two = 0; two < 2; two++) {
          let plume = fieldPlume(row, i, two);
          if (plume.radius <= 0.0) { continue; }
${body}
        }
      }
    }`;

/** A column ring: the top of the smooth body (m over the base; it goes on outside the outline) and the distance to its outline (m, positive inside). */
export const CLOUD_FIELD_COLUMNS_FS_WGSL = /* wgsl */ `
${PLUMES_READ_WGSL}
${CLOUD_FIELD_CLUSTERS_WGSL}
/// How much the frame with these two derivatives is stretched, in the direction in which it is most.
fn fieldStretch(dx: vec2f, dy: vec2f) -> f32 {
  return 0.5 * (length(vec2f(dx.x + dy.y, dx.y - dy.x)) + length(vec2f(dx.x - dy.y, dx.y + dy.x)));
}
/// The weather of the closed deck at a place: x = the cover, y = its share of the sky, z = how deep (m) clouds may grow.
fn fieldDeckWeather(xy: vec2f) -> vec3f {
  let big = field.look.x;
  let here = field.eye.xyz + fieldPoint(xy, atmo.cloudShell.z);
  // (Asked at a place pushed by lumps as large as clouds: where the cover rises fast the deck would end in a curve without
  // a cell in it, kilometres long. And the noise of its clusters no sharper than a kilometre: a share that jumps is a cliff.)
  let lumps = (textureSampleLevel(fieldWarp, linearRepeat, here / (${WARP_TILE}.0 * big) + 0.71, 0.0).rgb - 0.5) * 2000.0
            + (textureSampleLevel(fieldWarp, linearRepeat, here / (${WARP_TILE / 4}.0 * big), 0.0).rgb - 0.5) * 600.0;
  let lumped = xy + fieldAlong(lumps * big, xy).xy;
  let weather = fieldWanted(lumped);
  let c = fieldClusters(fieldPoint(lumped, atmo.cloudShell.z), weather.x, 1000.0 * big, 2).x;
  return vec3f(c, min(fieldDeck(c) + 0.4 * smoothstep(0.7, 0.95, weather.x), 1.0), weather.y);
}
/// The cells of the closed deck: how far an equalised noise stands over the level that leaves the deck its share of the sky.
fn fieldDeckLevel(xy: vec2f, share: f32, texel: f32) -> f32 {
  let big = field.look.x;
  let q = fieldPoint(xy, atmo.cloudShell.z);
  let here = field.eye.xyz + q;
  let astray = fieldAstray(q);
  let push = (textureSampleLevel(fieldWarp, linearRepeat, here / (${WARP_TILE}.0 * big), 0.0).rgb - 0.5) * 1100.0 * big;
  let turned = field.eyeTurned.xyz + FIELD_TURN * (q + astray + push);
  let lod = max(log2(texel / (41.0 * big)), 0.0);
  let v = 0.50 * textureSampleLevel(fieldBillow, linearRepeat, turned / (5200.0 * big), lod).r
        + 0.22 * textureSampleLevel(fieldBillow, linearRepeat, turned / (2080.0 * big) + 0.4, lod + 1.2).r
        + 0.28 * textureSampleLevel(cloudBaseNoise, linearRepeat, (here + astray + push) / (20800.0 * big), 0.0).b;
  // (The sum of the three is bell-shaped: its distribution function makes its values even.)
  return 1.0 / (1.0 + exp(-1.7 * (v - 0.455) / 0.1325)) - (1.0 - share);
}
@fragment fn fs(in: FullscreenOut) -> @location(0) vec4f {
  let l = fieldPass.ring.x;
  let big = field.look.x;
  let texel = field.ring[l].z;
  let xy = fieldTexel(vec2i(in.position.xy), field.ring[l].xy, i32(field.size.x), texel);
  let pushed = fieldPushed(xy);
  // (Where the waves stretch their frame, a metre of it is less than one on the ground.)
  let stretch = max(vec2f(fieldStretch(dpdx(pushed.xy), dpdy(pushed.xy)), fieldStretch(dpdx(pushed.zw), dpdy(pushed.zw))) / texel, vec2f(1.0));
  // (Bodies that touch grow together over some ninety metres. Further out than 'none' the lattice is not looked
  // through: as far as a ray wants to go in one step where this ring is read.)
  let join = 90.0 * big;
  let none = clamp(14.0 * texel, 700.0 * big, 5400.0 * big);
  // (Nor is a metre of the anchor's plane one on the ground, further from the anchor.)
  let slant = xy / field.at.w;
  let rise = sqrt(max(1.0 - dot(slant, slant), 0.04));
  let lean = slant / (rise * (1.0 + rise));
  var sumOut = exp(-none / join);
  var sumTop = 0.0;
  var sumW = 1e-9;
  for (var k = 0u; k < ${SIZES}u; k++) {
    if (f32(l) >= field.gone[k]) { continue; }
    let at = select(pushed.xy, pushed.zw, k > 1u);
${latticeLoop(
  'at',
  'i32(ceil(none / field.rows[k].x + 0.56))',
  `          let across = at - plume.at;
          let d = across + slant * dot(lean, across);
          let far = 1.4 * plume.radius + none + 150.0 * big;
          if (dot(d, d) > far * far) { continue; }
          let away = vec3f(length(d), length(d - plume.second), length(d - plume.third));
          let radii = plume.radius * vec3f(1.0, FIELD_SECOND, FIELD_THIRD);
          let edge = radii - away;
          let out = max(max(edge.x, edge.y), edge.z) / select(stretch.x, stretch.y, k > 1u);
          let f = away / radii;
          // (Steep sides under a round head, but no wall: a wall is drawn from its outline alone, a curtain.)
          let dome = vec3f(0.84, 0.95, 1.03) - vec3f(0.34, 0.36, 0.34) * f * f * f;
          let top = plume.height * max(max(max(dome.x, dome.y), dome.z), 0.2);
          sumOut += exp(min(out / join, 40.0));
          let w = exp(clamp(out / (0.2 * plume.radius), -12.0, 1.5) + top / (180.0 * big));
          sumTop += w * top;
          sumW += w;`,
)}
  }
  // (A body of more than half a kilometre has several heads, each about as wide as it is high: one dome is a hill.)
  let grown = smoothstep(350.0 * big, 1100.0 * big, sumTop / sumW);
  if (grown > 0.0) {
    let turned = field.eyeTurned.xyz + FIELD_TURN * fieldPoint(xy, atmo.cloudShell.z);
    let heads = textureSampleLevel(fieldBillow, linearRepeat, turned / (5200.0 * big) + 0.2, max(log2(texel / (41.0 * big)), 0.0)).rg;
    sumTop *= 1.0 - grown * (1.0 - min(0.45 + 0.7 * dot(heads, vec2f(0.7, 0.3)), 1.0));
  }
  // The closed deck.
  let far = max(200.0 * big, texel);
  let here = fieldDeckWeather(xy);
  let c = here.x;
  let share = here.y;
  let ramp = vec2f(fieldDeckWeather(xy + vec2f(far, 0.0)).x, fieldDeckWeather(xy + vec2f(0.0, far)).x) - c;
  // Where no deck may be, it is as far as to where one may; and a closed one is as far from its edge as its cover is above
  // what an edge has: the share itself ends at one, and says nothing of an edge a hundred metres away.
  let open = max(${FIELD_DECK_FROM} - c, 0.0) / length(vec3f(ramp / far, ${FIELD_DECK_FROM} / none));
  let rim = max(c - ${FIELD_DECK_FROM + 0.05}, 0.0) / length(vec3f(ramp / far, 1.25e-4 / big));
  if (share > 0.003 || open < none) {
    let q = fieldPoint(xy, atmo.cloudShell.z);
    let slow = textureSampleLevel(cloudBaseNoise, linearRepeat, (field.eye.xyz + q + fieldAstray(q)) / (${FIELD_PERIOD}.0 * big) + 0.61, 0.0).b;
    let level = fieldDeckLevel(xy, share, texel);
    // (Its tops do not end in nothing at the outline: over a rim without height a ray would see free way to the wall behind.)
    let top = fieldDeckDepth(here.z) * exp(slow - 0.5) * mix(0.3, 1.0, clamp(level / max(share, 0.25), 0.0, 1.0));
    // (A noise is no distance, but this one rises by one in 300 m where it is steepest. Divided by its own slope at each
    // place it would jump where that is small: a fluted wall. In a closed deck a hollow is no edge.)
    var out = clamp(mix(300.0 * level, 450.0, smoothstep(0.7, 0.95, share)) * big - open, -min(none, 1000.0 * big), 450.0 * big);
    if (out > 0.0) { out = min(out, rim); }
    sumOut += exp(out / join);
    let w = exp(clamp(out / (150.0 * big), -12.0, 1.5) + min(top / (180.0 * big), 60.0));
    sumTop += w * top;
    sumW += w;
  }
  return vec4f(sumTop / sumW, join * log(sumOut), 0.0, 0.0);
}
`;

/** The cloud at a point, for whoever marches. Needs the frame, `fieldColumns`, `fieldBillow`, `fieldWarp`. */
export const CLOUD_FIELD_BODY_WGSL = /* wgsl */ `
/// How much the single clouds of a place count for a footprint: 1 near by, 0 where all clouds are shares of the pixel.
fn fieldNear(xy: vec2f, footprint: f32) -> f32 {
  if (field.size.y < 0.5) { return 0.0; }
  // (None at the height from which even the coarsest ring is too fine, however narrow the view.)
  let high = field.look.w - (field.size.y - 1.0);
  return (1.0 - smoothstep(0.0, 1.0, high)) * (1.0 - smoothstep(0.6, 1.0, footprint / ${FIELD_FAR}.0)) * (1.0 - smoothstep(0.75, 1.0, fieldAway(xy) / field.far.x));
}
/// The level of the column rings that a place is read from.
fn fieldRingLevel(xy: vec2f, footprint: f32) -> f32 {
  return fieldLevel(fieldAway(xy), footprint, field.ring[0].z, field.ring[0].w, field.look.w, field.size.y);
}
fn fieldColumn(xy: vec2f, footprint: f32) -> vec2f {
  let l = fieldRingLevel(xy, footprint);
  let i = u32(l);
  let kept = u32(field.size.w);
  let f = fieldBlend(l);
  var a = textureSampleLevel(fieldColumns, linearRepeat, xy / (field.ring[i].z * field.size.x), i % kept, 0.0).rg;
  if (f > 0.0 && f32(i) < field.size.y - 1.5) { a = mix(a, textureSampleLevel(fieldColumns, linearRepeat, xy / (field.ring[i + 1u].z * field.size.x), (i + 1u) % kept, 0.0).rg, f); }
  return a;
}
/// Share of the cover that lies in plumes too small for the ring a place is read from, and has to be drawn as shares.
/// (None where a pixel would show such a plume as a cloud of its own: there a film over the whole field is worse than
/// the lack of its smallest clouds.)
fn fieldMissing(xy: vec2f, footprint: f32) -> f32 {
  let wide = smoothstep(15.0, 45.0, footprint / field.look.x);
  if (wide <= 0.0) { return 0.0; }
  return wide * dot(field.share, saturate((fieldRingLevel(xy, footprint) - field.gone) * 4.0 + 1.0));
}
struct FieldBody {
  d: f32,       // about how far (m) the point lies outside the cloud, negative inside
  top: f32,     // height of the body over its base here (m)
  z: f32,       // height over the base (m)
  inside: f32,  // how far (m) it lies inside the outline that the cloud has at this height, negative outside
  clear: f32,   // about how far (m) the point lies from what the cloud may reach
  crease: f32,  // 0 on a billow .. 1 in the furrow between two
  fray: f32,    // 0 where its surface is firm .. 1 where it frays
}
/// How far (m at scale 1) billows stand out at most, and how far they seldom do; 'tall' = 0 .. 1 for a body of more than a kilometre.
fn fieldBillowReach(tall: f32) -> f32 { return (${BILLOW_REACH}.0 + ${BILLOW_REACH_TALL}.0 * tall) * max(field.look.y, 1.0); }
fn fieldBillowOften(tall: f32) -> f32 { return (120.0 + 160.0 * tall) * field.look.y; }
/// How far a ray goes by the distances: 0 = not further than is sure, where a grazing ray that skips a thin edge is a
/// scribble on the rim of a near cloud; 1 = as far as is likely, where that is lost in the pixel or steps are dear.
fn fieldTrust(footprint: f32) -> f32 { return select(smoothstep(4.0, 14.0, footprint), 1.0, cloudCoarse()); }
/// What stands out of billows that would by x: all of it up to half of the most, and less and less of the rest. (Cut off,
/// or faded out with the distance, the large ones would end in a smooth wall.)
fn fieldStand(x: f32, reach: f32) -> f32 {
  let half = 0.5 * reach;
  return min(x, half) + half * (1.0 - exp(-max(x - half, 0.0) / half));
}
/// How much a billow of 'cell' metres still counts at a footprint.
fn fieldKeep(cell: vec4f, footprint: f32) -> vec4f { return 1.0 - smoothstep(vec4f(0.35), vec4f(0.9), footprint / cell); }
/// How far (m at scale 1, over the scale) billows stand out at a point, 'swell' with them; y = 0 on a billow .. 1 in the
/// furrow between two. 'push' bends their lattice, 'lively' = more of them in one place than in the next, 'tall' = with the
/// heads of a body of more than a kilometre, 'part' = the share of them that counts. 'd' = how far outside the smooth body
/// the point lies: the smallest ones show at the surface alone.
fn fieldBillows(q: vec3f, push: vec3f, lively: f32, tall: f32, footprint: f32, d: f32, part: f32, swell: f32, fine: bool) -> vec2f {
  var turned = (field.eyeTurned.xyz + FIELD_TURN * q) / field.look.x + FIELD_TURN * push;
  // (Sheared by long waves: along an axis of the lattice the same billow would stand on cloud after cloud.)
  turned += 1500.0 * sin(turned.zxy * ${(2 * Math.PI) / FIELD_PERIOD} + vec3f(0.0, 2.1, 4.2));
  let gain = 0.7 * field.look.y * part;
  let reach = fieldBillowReach(tall);
  let cells = vec4f(800.0, 400.0, 200.0, 100.0);
  let keep = fieldKeep(cells, footprint);
  let a = textureSampleLevel(fieldBillow, linearRepeat, turned / ${BILLOW_TILE}.0, max(log2(footprint / 25.0), 0.0)) - ${BILLOW_MEAN};
  var s = dot(a * cells, keep) * lively;
  if (tall > 0.0) {
    let g = textureSampleLevel(fieldBillow, linearRepeat, turned / ${WARP_TILE}.0 + 0.3, max(log2(footprint / 81.0), 0.0)) - ${BILLOW_MEAN};
    s += tall * dot(g.rg * vec2f(500.0, 700.0), fieldKeep(vec4f(2600.0, 1300.0, 1.0, 1.0), footprint).xy);
  }
  if (fine && footprint < 40.0 && abs(d - fieldStand(gain * s + swell, reach)) < 60.0) {
    let small = vec4f(50.0, 25.0, 12.5, 6.25);
    let b = textureSampleLevel(fieldBillow, linearRepeat, turned / ${FINE_TILE}.0 + vec3f(0.0, 0.0, field.eyeTurned.w), max(log2(footprint / 1.5625), 0.0)) - ${BILLOW_MEAN};
    s += 1.6 * dot(b * small, fieldKeep(small, footprint));
  }
  return vec2f(fieldStand(gain * s + swell, reach), saturate(-dot(a * vec4f(1.6, 1.5, 1.2, 0.9), keep)) * min(field.look.y, 1.0));
}
/// The body at a point: q relative to the eye in the noise frame, h its altitude; 'fine' = with the billows under a hundred metres.
fn fieldBody(q: vec3f, h: f32, footprintM: f32, fine: bool) -> FieldBody {
  let big = field.look.x;
  let footprint = footprintM / big;
  let warp = textureSampleLevel(fieldWarp, linearRepeat, (field.eye.xyz + q) / (${WARP_TILE}.0 * big), 0.0);
  // (A base that rises from one cloud to the next: bases all on one level are stripes on a far horizon.)
  let z = (h - atmo.cloudShell.z - min(180.0 * big, 0.1 * atmo.cloudLow.x) * warp.a) / big;
  let push = (warp.rgb - 0.5) * 860.0;
  let place = fieldPlace(q, h);
  let along = fieldAlong(push, place);
  let c = fieldColumn(place + along.xy * big, 0.5 * footprintM) / big;
  // A dome over the outline, nearly as round as the body is high: a thin one is a low one, and none stands on walls.
  let r = max(0.75 * c.x, 60.0);
  let side = max(r - c.y, 0.0);
  let over = max(z + 0.5 * along.z * saturate(z / 400.0) - (c.x - r), 0.0);
  var d = sqrt(side * side + over * over) - r;
  var hang = 0.0;
  var o: FieldBody;
  var round = r;
  // (Further out than the billows reach nobody needs them; but most of them lie nearer than the smooth body.)
  let tall = smoothstep(500.0, 1800.0, c.x);
  // (Never nothing: a ray that goes only as far as is sure would creep towards the reach.)
  o.clear = max(d - mix(fieldBillowReach(tall), fieldBillowOften(tall), fieldTrust(footprintM)), 0.5 * (d - fieldBillowOften(tall)));
  if (d < fieldBillowReach(tall)) {
    let swell = 0.07 * field.look.y * min(800.0, 0.9 * max(c.x, 150.0));
    let b = fieldBillows(q, 0.4 * push.yzx, 0.7 + 0.6 * smoothstep(0.3, 0.7, warp.a), tall, footprint, d, 0.75 + 0.25 * saturate(z / 350.0), swell, fine);
    o.crease = b.y;
    hang = 0.27 * (b.x - swell);
    d -= b.x;
    round += b.x;
    o.clear = d;
  }
  o.inside = select(c.y - r + sqrt(max(round * round - over * over, 0.0)), -1.0e4, z < 0.0 || over >= round) * big;
  // The base, joined to the body over some seventy metres.
  let base = -z - hang;
  let k = max(70.0 - abs(d - base), 0.0) / 70.0;
  o.d = (max(d, base) + k * k * 17.5) * big;
  o.clear = max(o.clear, base) * big;
  o.fray = 1.0 - smoothstep(0.3, 0.6, warp.a);
  o.top = c.x * big;
  o.z = z * big;
  return o;
}
/// Share of the full water of a cloud at height z (m) over its base: it grows upwards; and its integral from the base (m).
fn fieldWater(z: f32) -> f32 { return pow(clamp(z / 700.0, 0.004, 1.0), 0.667); }
fn fieldWaterBelow(z: f32) -> f32 { return 420.0 * pow(clamp(z / 700.0, 0.0, 1.0), 1.667) + max(z - 700.0, 0.0); }
`;

/**
 * THE SHADERS OF THE LAUNCH CLOUD (smoke.ts). The gas is a list of billows (billows.ts): spheres with a relief, each with its
 * own frame. Every picture they are laid into a volume that holds how far it is to the skin of all of them together, and a ray
 * walks by that; whose skin it is stands there too, so the finest of the relief comes from the billow itself and rides with
 * it. A billow that thins draws its skin in, first where it is torn, and leaves what it drew it in from as a haze: that stands
 * beside the skin in the same volume, has the same relief and the same light, and is one gas with it. A second, coarser volume
 * holds how much light comes through.
 */
import { PROBE_PAD } from './common';
import { DOMES, FLATTER, NOISE_SIZE } from './noise';

/** Cells of the volume of the gas and of that of the light, and blocks of 4 x 4 x 4 of the first that each keep a list of the billows in reach. */
export const GAS_CELLS = [160, 96, 160] as const;
export const LIGHT_CELLS = [80, 48, 80] as const;
export const CLOUD_BLOCKS = [40, 24, 40] as const;
/** Billows of one block at most (those with a skin are first: what there is no room for are old hazes), and the words such a list takes: how many, how far the next one is, and two numbers a word. */
const BLOCK_LIST = 126;
export const LIST_WORDS = 1 + BLOCK_LIST / 2;
/** Billows at most: a bit each in the shared list of 4 x 4 x 4 blocks. */
export const MOST_BILLOWS = 1536;
/** Names of billows, and none. */
const NAMES = MOST_BILLOWS + 1;
/** The highest a relief stands, over the billow's radius. */
const PEAK = 1.25;
/** Less firm than this a billow is all haze. */
const FIRM = 0.05;
/** How far the gas that a body lies on the ground with runs out from its middle, over its radius; and how high that skirt is. */
const SKIRT = 1.6;
const SKIRT_HIGH = 0.24;
/** Cells from a skin within which the way to it is known, and a little more for the billows a block must know of. */
const KNOWN = 3.6;
const IN_REACH = 3.8;
/** The widest domes of a relief, over the billow's radius, and how steep they are; and how many points to a dome hold all of it, and nothing. */
const WIDEST = '0.9';
const STEEP = '0.6';
const HELD = '6.0';
const GONE = '3.0';

const CLOUD_WGSL = /* wgsl */ `
struct CloudU {
  origin: vec4f,      // xyz = middle of the site on the ground relative to the camera (ROOT axes), w = number of billows
  axisE: vec4f,       // xyz = east (ROOT axes), w = S: horizontal scale of the volumes (m)
  axisU: vec4f,       // xyz = up, w = horizontal warp
  axisN: vec4f,       // xyz = north, w = Sy: vertical scale (m)
  grid: vec4f,        // x = vertical warp, y = half extent (m), z = height (m), w = size of the cloud over that for which lengths in metres hold (at most 1)
  sun: vec4f,         // xyz = unit direction to the sun, site frame (east, up, north), w = how deep the eye is in the gas 0..1
  lightA: vec4f,      // xyz = near end of the plume light (a segment along the jet), site frame, w = 1 when emitters were drawn this frame
  lightB: vec4f,      // xyz = its far end, w = most steps of a ray
  lightColor: vec4f,  // rgb = its intensity (cd), w = strength of the cloud's shadow on the ground 0..1
  soot: vec4f,        // rgb = albedo, w = view depth of the far end of the cloud (m)
  steam: vec4f,       // rgb = albedo, w = extinction of the dense gas, its mean (1/m)
  cloud: vec4f,       // a cylinder that holds the cloud: xy = middle (east, north), z = radius (m), w = height (m)
  share: vec2f,       // x = of soot in the extinction of all the gas, y = of the volumes' cells in use, along each side
}
struct Billow {
  at: vec4f,          // xyz = centre, w = radius (m)
  turn: vec4f,        // from its own axes to the site's
  gas: vec4f,         // extinction of soot and of steam (1/m), its number (0..1 on a body, 1..2 a body itself), how firm its skin is 0..1 (what is missing to one has gone over into haze)
}
@group(2) @binding(0) var<uniform> cu: CloudU;
fn cloudToUvw(p: vec3f) -> vec3f {
  let y = max(p.y, 0.0);
  return cu.share.y * vec3f(0.5 + 0.5 * p.x / (cu.axisE.w + cu.axisU.w * abs(p.x)), y / (cu.axisN.w + cu.grid.x * y), 0.5 + 0.5 * p.z / (cu.axisE.w + cu.axisU.w * abs(p.z)));
}
fn cloudFromUvw(uvw: vec3f) -> vec3f {
  let u = uvw / cu.share.y;
  let a = u.xz * 2.0 - 1.0;
  let h = cu.axisE.w * a / (1.0 - cu.axisU.w * abs(a));
  return vec3f(h.x, cu.axisN.w * u.y / (1.0 - cu.grid.x * u.y), h.y);
}
/// Width of a cell of the gas there, m.
fn cellAt(p: vec3f) -> f32 { let q = cu.axisE.w + cu.axisU.w * max(abs(p.x), abs(p.z)); return ${(2 / GAS_CELLS[0]).toFixed(5)} * q * q / (cu.axisE.w * cu.share.y); }
fn within(p: vec3f) -> bool { return max(abs(p.x), abs(p.z)) < cu.grid.y && p.y < cu.grid.z && p.y > -1.0; }
/// How firm the skin of a billow is at 'y' m over the ground: one the cells are too coarse for is a haze to them, and what lies
/// on the ground is thinner there, where it runs out.
fn firmAt(b: Billow, y: f32, cell: f32) -> f32 {
  let r = b.at.w;
  let low = saturate(1.0 - y / (0.3 * r));
  return b.gas.w * smoothstep(0.5, 1.2, r / cell) * (1.0 - 0.75 * low * low * (1.0 - smoothstep(0.4, 1.0, b.at.y / r)));
}
/// Share of the light of sun and sky that comes through so much gas. Droplets swallow next to nothing and throw light forwards:
/// it seeps through as through milk, and that falls with the way, not as its exponential. So the shadows of steam are pale.
fn seeping(t: f32) -> f32 { return 1.0 / (1.0 + 0.11 * t); }
/// The same for the flame, whose light is lost to all sides on the way as well: what went straight dies at once, what was turned
/// about wades on.
fn through(t: f32) -> f32 { return 0.55 * exp(-0.7 * t) + 0.3 * exp(-0.22 * t) + 0.15 * exp(-0.05 * t); }
/// (Such light also comes in from the sides: nowhere is it darker than behind nine free paths.)
fn softEnd(t: f32) -> f32 { return 9.0 * (1.0 - exp(-t / 9.0)); }
/// Depths are kept as 1 / (1 + depth / 4): between two cells that runs like the light, a depth or its exponential would step.
fn depthOf(r: f32) -> f32 { return 4.0 / max(r, 0.02) - 4.0; }
fn keepDepth(t: f32) -> f32 { return 1.0 / (1.0 + 0.25 * t); }
/// Where there is no haze its place holds the way to it (cells): so little that next to haze it counts as none.
fn keepWay(cells: f32) -> f32 { return -1e-4 * cells; }
fn wayOf(g: f32) -> f32 { return -1e4 * g; }
/// Nearest point of the plume light to 'p'.
fn flamePoint(p: vec3f) -> vec3f {
  let ab = cu.lightB.xyz - cu.lightA.xyz;
  return cu.lightA.xyz + ab * saturate(dot(p - cu.lightA.xyz, ab) / max(dot(ab, ab), 1e-3));
}
`;

/** Whose skin a place shows. (`billows` is the list of them.) */
const SKINS_WGSL = /* wgsl */ `
/// How much a metre under its skin counts for in a billow that is no longer firm.
fn slopeOf(firm: f32) -> f32 { return max(smoothstep(${FIRM}, 0.3, firm) * firm, 0.02); }
/// 'e' m under the skin of a billow: the less firm it is, the further it stands back behind the firm ones about it. (Up to a cell
/// over a skin the way must stay a way: cells mix it.)
fn sunk(e: f32, firm: f32, cell: f32) -> f32 {
  let cap = cell * mix(-${KNOWN}, 1.0, smoothstep(${FIRM}, 0.3, firm));
  return select(e, cap + slopeOf(firm) * (e - cap), e > cap);
}
/// By this the billow whose skin a place shows is chosen: how deep the place is in it, without its relief.
fn deepIn(b: Billow, p: vec3f, cell: f32) -> f32 { return sunk(b.at.w * (1.0 - 0.45 * (1.0 - b.gas.w)) - distance(p, b.at.xyz), b.gas.w, cell); }
/// The three billows a cell is deepest in, each by its number + 1 (0: none), in the two of its four halves that no filter reads:
/// as one number, its parts as the bits of halves that are neither infinite nor next to nothing.
fn keepNames(names: vec3u) -> vec2f {
  let all = names.x + ${NAMES}u * (names.y + ${NAMES}u * names.z);
  let part = vec2u(all % 61440u, all / 61440u);
  let bits = (part % 30720u + 1024u) | ((part / 30720u) << vec2u(15u));
  return unpack2x16float(bits.x | (bits.y << 16u));
}
fn namesOf(halves: vec2f) -> vec3u {
  let both = pack2x16float(halves);
  let bits = vec2u(both & 0xffffu, both >> 16u);
  let part = max(bits & vec2u(0x7fffu), vec2u(1024u)) - 1024u + 30720u * (bits >> vec2u(15u));
  let all = part.x + 61440u * part.y;
  return vec3u(all, all / ${NAMES}u, all / ${NAMES * NAMES}u) % ${NAMES}u;
}
/// Two billows share a place: the one it is deeper in, the next, and the share of the first. That of the next ends a cell before,
/// and where a third is as deep as it: there the two change places, and nothing may be seen of it.
struct Skins { a: Billow, b: Billow, mine: f32 }
fn skinsAt(names: vec3u, p: vec3f, cell: f32) -> Skins {
  var s = Skins(billows[max(names.x, 1u) - 1u], billows[max(names.y, 1u) - 1u], 1.0);
  if (names.y == 0u) { return s; }
  var c = billows[max(names.z, 1u) - 1u];
  var deep = vec3f(deepIn(s.a, p, cell), deepIn(s.b, p, cell), select(-1e9, deepIn(c, p, cell), names.z > 0u));
  // (The cell has them in order for its middle.)
  if (deep.z > deep.y) { let other = s.b; s.b = c; c = other; deep = deep.xzy; }
  if (deep.y > deep.x) { let other = s.a; s.a = s.b; s.b = other; deep = deep.yxz; }
  if (deep.z > deep.y) { s.b = c; deep = deep.xzy; }
  let ends = max(deep.z, deep.x - cell * max(slopeOf(s.a.gas.w), slopeOf(s.b.gas.w)));
  let share = vec2f(deep.x - ends, max(deep.y - ends, 0.0));
  s.mine = share.x * share.x / max(dot(share, share), 1e-9);
  return s;
}
`;

const RELIEF_WGSL = /* wgsl */ `
fn turnBy(q: vec4f, v: vec3f) -> vec3f { return v + 2.0 * cross(q.xyz, cross(q.xyz, v) + q.w * v); }
fn turnBack(q: vec4f, v: vec3f) -> vec3f { return turnBy(vec4f(-q.xyz, q.w), v); }
/// How much of domes 'pitch' m apart is left where they are known at points 'apart' m from each other.
fn kept(pitch: f32, apart: f32) -> f32 { return smoothstep(${GONE}, ${HELD}, pitch / apart); }
/// Where in the volume of the widest domes a point of a billow lies that is 'own' m from its middle in its own axes. (In that of
/// domes half as wide twice as far out, and so on.)
fn amongDomes(b: Billow, own: vec3f) -> vec3f { return own / (${DOMES.toFixed(1)} * ${WIDEST} * b.at.w) + b.gas.z * vec3f(0.37, 0.61, 0.83); }
/// How much is torn out of a billow that thins, 0..1, 'own' m from its middle in its own axes. (Half as long upwards: threads stand.)
fn tornAt(b: Billow, own: vec3f, foot: f32) -> f32 {
  let k = 0.4 / b.at.w;
  return saturate(2.5 * vfxNoiseLod(own * vec3f(k, 0.5 * k, k) + b.gas.z * vec3f(7.31, 3.17, 5.77) + vec3f(0.37, 0.0, 0.0), foot * k).a - 0.75);
}
`;

/** Which billows are in reach of which block. */
export const CLOUD_BIN_WGSL = /* wgsl */ `
${CLOUD_WGSL}
@group(2) @binding(1) var<storage, read> billows: array<Billow>;
@group(2) @binding(2) var<storage, read_write> listsOut: array<u32>;
const FAR = 16000.0;
var<workgroup> about: array<atomic<u32>, ${MOST_BILLOWS / 32}>;
var<workgroup> close: atomic<u32>;   // FAR less the way to the next of the others, in 64ths of a metre
/// Way from a box to the farthest the gas of a billow reaches, m.
fn gap(b: Billow, lo: vec3f, hi: vec3f) -> f32 {
  let r = b.at.w;
  return distance(b.at.xyz, clamp(b.at.xyz, lo, hi)) - r * select(${PEAK}, ${SKIRT}, b.gas.z >= 1.0 && b.at.y < r && lo.y < ${SKIRT_HIGH} * r);
}
@compute @workgroup_size(4, 4, 4) fn bin(@builtin(global_invocation_id) id: vec3u, @builtin(workgroup_id) group: vec3u, @builtin(local_invocation_index) me: u32) {
  const blocks = vec3u(${CLOUD_BLOCKS.join(', ')});
  // First all 64 together: what is about any of their blocks.
  let count = u32(cu.origin.w);
  var lo = cloudFromUvw(vec3f(group * 4u) / vec3f(blocks));
  var hi = cloudFromUvw(vec3f(min((group + 1u) * 4u, blocks)) / vec3f(blocks));
  // (The ground is not level everywhere: the lowest blocks hold what lies below them.)
  if (group.y == 0u) { lo.y = -1e4; }
  var reach = ${IN_REACH} * cellAt(max(abs(lo), abs(hi)));
  for (var i = me; i < count; i += 64u) {
    let d = gap(billows[i], lo, hi);
    if (d < reach) { atomicOr(&about[i >> 5u], 1u << (i & 31u)); } else { atomicMax(&close, u32(clamp((FAR - d) * 64.0, 0.0, FAR * 64.0))); }
  }
  workgroupBarrier();
  if (any(id >= blocks)) { return; }
  lo = cloudFromUvw(vec3f(id) / vec3f(blocks));
  hi = cloudFromUvw(vec3f(id + 1u) / vec3f(blocks));
  if (id.y == 0u) { lo.y = -1e4; }
  reach = ${IN_REACH} * cellAt(max(abs(lo), abs(hi)));
  // (A billow on a body that is too small for the cells here has no skin in them: firmAt.)
  let least = 0.5 * cellAt(select(min(abs(lo), abs(hi)), vec3f(0.0), lo * hi < vec3f(0.0)));
  let at = (id.x + blocks.x * (id.y + blocks.y * id.z)) * ${LIST_WORDS}u;
  var n = 0u;
  var pair = 0u;
  var way = FAR - f32(atomicLoad(&close)) / 64.0;
  for (var w = 0u; w < ${MOST_BILLOWS / 32}u && n < ${BLOCK_LIST}u; w++) {
    var bits = atomicLoad(&about[w]);
    while (bits != 0u && n < ${BLOCK_LIST}u) {
      let i = 32u * w + countTrailingZeros(bits);
      bits &= bits - 1u;
      if (billows[i].at.w < least && billows[i].gas.z < 1.0) { continue; }
      let d = gap(billows[i], lo, hi);
      way = min(way, d);
      if (d >= reach) { continue; }
      pair |= i << (16u * (n & 1u));
      if ((n & 1u) == 1u) { listsOut[at + 1u + (n >> 1u)] = pair; pair = 0u; }
      n++;
    }
  }
  if ((n & 1u) == 1u) { listsOut[at + 1u + (n >> 1u)] = pair; }
  listsOut[at] = n | (pack2x16float(vec2f(max(way, 0.0), 0.0)) << 16u);
}
`;

/**
 * The gas of the cells: r and b = the billows it is deepest in (keepNames), g = extinction of the haze (1/m; below 0: way to the
 * next of it, in cells, as in keepWay), a = depth under the skin of all (m; below 0: way to it, no farther than is known).
 */
export const CLOUD_DRESS_WGSL = /* wgsl */ `
#include "vfx_common"
${CLOUD_WGSL}
@group(2) @binding(1) var<storage, read> billows: array<Billow>;
@group(2) @binding(2) var<storage, read> lists: array<u32>;
@group(2) @binding(3) var gasOut: texture_storage_3d<rgba16float, write>;
@group(2) @binding(4) var domeTex: texture_3d<f32>;
${SKINS_WGSL}
${RELIEF_WGSL}
/// How high the relief of a billow stands there, m: round domes with narrow creases between them, on them domes half as wide, and
/// so on, as far as cells 'cell' m wide can hold them. (Each size is a layer of its own, added: one law for the sum of them
/// would dig where creases meet and smooth the tops. In space, not on a sphere: where several billows share a skin, that lies
/// anywhere in them.)
fn reliefAt(b: Billow, own: vec3f, cell: f32) -> f32 {
  var high = 0.0;
  var pitch = ${WIDEST} * b.at.w;
  var steep = ${STEEP};
  var q = amongDomes(b, own);
  for (var k = 0; k < 9; k++) {
    let held = kept(pitch, cell);
    if (held <= 0.0) { break; }
    high += held * steep * pitch * (0.3 - textureSampleLevel(domeTex, linearRepeat, q, 0.0).r);
    pitch *= 0.5;
    steep *= ${FLATTER};
    q *= 2.0;
  }
  return high;
}
@compute @workgroup_size(4, 4, 4) fn dress(@builtin(global_invocation_id) id: vec3u, @builtin(workgroup_id) block: vec3u) {
  let p = cloudFromUvw((vec3f(id) + 0.5) / vec3f(${GAS_CELLS.map((n) => n.toFixed(1)).join(', ')}));
  let cell = cellAt(p);
  let at = (block.x + ${CLOUD_BLOCKS[0]}u * (block.y + ${CLOUD_BLOCKS[1]}u * block.z)) * ${LIST_WORDS}u;
  let count = lists[at] & 0xffffu;
  var s = -${KNOWN} * cell;
  if (count == 0u) {
    // (Less half the way across a cell: by so much a value mixed of those about a place may be off.)
    s = min(s, 0.87 * cell - unpack2x16float(lists[at] >> 16u).x);
    textureStore(gasOut, id, vec4f(0.0, keepWay(-s / cell), 0.0, s));
    return;
  }
  var first = vec3f(-1e9);   // how deep this is in the three it is deepest in
  var names = vec3u(0u);
  var haze = 0.0;            // (the thickest: they are one gas, not one more each)
  var way = ${KNOWN} * cell;  // to the next haze
  for (var k = 0u; k < count; k++) {
    let i = (lists[at + 1u + (k >> 1u)] >> (16u * (k & 1u))) & 0xffffu;
    let b = billows[i];
    // (Named before anything is left out: cells beside each other have to name the same ones, in whatever order their lists run.)
    let deep = deepIn(b, p, cell);
    if (deep > first.x) { first = vec3f(deep, first.xy); names = vec3u(i + 1u, names.xy); }
    else if (deep > first.y) { first = vec3f(first.x, deep, first.y); names = vec3u(names.x, i + 1u, names.y); }
    else if (deep > first.z) { first.z = deep; names.z = i + 1u; }
    // (Two cells under a skin it is solid, whatever else is there.)
    if (s >= 2.0 * cell) { continue; }
    let r = b.at.w;
    let body = b.gas.z >= 1.0;
    var v = p - b.at.xyz;
    // Gas cannot give way into the ground: where a billow would go under it, it stands on it.
    if (v.y < 0.0) { v.y *= 0.25 + 0.75 * smoothstep(0.3 * r, 1.1 * r, b.at.y); }
    let l = max(length(v), 1e-3);
    // What a body lies on the ground with is pressed out from under it, and thins to nothing along the ground.
    var skirt = 0.0;
    let low = select(0.0, 1.0 - smoothstep(0.4, 1.0, b.at.y / r), body);
    if (low > 0.0) {
      let wide = length(v.xz);
      let aside = saturate((wide / r - 0.8) / ${(SKIRT - 0.8).toFixed(2)});
      skirt = 0.5 * low * sq(1.0 - aside) * sq(saturate(1.0 - p.y / (${(SKIRT_HIGH / 1.2).toFixed(2)} * r * (1.2 - aside))));
      way = min(way, length(max(vec2f(wide - ${SKIRT} * r, p.y - ${SKIRT_HIGH} * r), vec2f(0.0))));
    }
    let firm = firmAt(b, p.y, cell);
    let gone = 1.0 - firm;
    let holds = smoothstep(${FIRM}, 0.3, firm);
    let room = ${PEAK} * r - l;
    if (holds < 1.0 && room <= 0.0) { way = min(way, -room); }
    // (The bodies of a bank share one skin; the billows on them stand out of it.)
    let blend = select(0.12, 0.2, body) * r;
    // (One without a skin is a haze, of which there is none outside; while a skin goes, the way to it holds.)
    let least = select(s - blend, select(min(s - blend, 0.0), 0.0, holds <= 0.0), holds < 1.0);
    if (room <= least && skirt <= 0.0) { continue; }
    let own = turnBack(b.turn, v);
    var torn = 0.0;
    if (firm < 1.0 || skirt > 0.0) { torn = tornAt(b, own, cell); }
    // (One smaller than a cell would stand in it as a block.)
    let thin = (b.gas.x + b.gas.y) * smoothstep(0.3, 1.2, r / cell);
    haze = max(haze, thin * skirt * (1.0 - 0.8 * torn));
    if (room <= least) { continue; }
    var e = r + reliefAt(b, own, cell) - l;
    // A skin that goes is drawn in where it is torn, and the gas it was drawn in from is thin: one outline, and behind it no more
    // than is left.
    if (firm < 1.0) {
      e -= 0.9 * gone * torn * r;
      haze = max(haze, thin * gone * smoothstep(0.0, 0.5, e / r) * (1.0 - 0.5 * torn));
      e /= 1.0 + gone;
      if (holds < 1.0) { way = min(way, max(-e, 0.0)); }
    }
    e = sunk(e, firm, cell);
    if (e <= -${KNOWN} * cell) { continue; }
    let melt = max(blend * holds, 1e-6);
    let q = max(melt - abs(s - e), 0.0) / melt;
    s = max(s, e) + 0.25 * q * q * melt;
  }
  let named = keepNames(names);
  textureStore(gasOut, id, vec4f(named.x, select(keepWay(way / cell), haze, haze > 0.0), named.y, s));
}
`;

/** The light of the cells: r = towards the sun, a = straight up (both: depth, kept as in keepDepth), g = fourth root of the share of the plume's light; and b = how firm the skin there is. */
export const CLOUD_LIGHT_WGSL = /* wgsl */ `
#include "vfx_common"
${CLOUD_WGSL}
@group(2) @binding(1) var<storage, read> billows: array<Billow>;
@group(2) @binding(2) var gasTex: texture_3d<f32>;
@group(2) @binding(3) var lightOut: texture_storage_3d<rgba16float, write>;
${SKINS_WGSL}
fn sigmaAt(p: vec3f) -> f32 {
  if (!within(p)) { return 0.0; }
  let g = textureSampleLevel(gasTex, linearClamp, cloudToUvw(p), 0.0);
  return max(g.g, 0.0) + cu.steam.w * saturate(0.5 + 0.5 * g.a / cellAt(p));
}
@compute @workgroup_size(4, 4, 4) fn light(@builtin(global_invocation_id) id: vec3u) {
  let dims = textureDimensions(lightOut);
  if (any(id >= dims)) { return; }
  let p = cloudFromUvw((vec3f(id) + 0.5) / vec3f(dims));
  let cell = cu.axisE.w * ${(2 / LIGHT_CELLS[0]).toFixed(5)} / cu.share.y;
  // Steps start under the size of a cell and grow: what is near decides the shade of a billow, and it runs smoothly from cell to cell.
  var tau = 0.0;
  var step = 0.65 * cell;
  var q = p;
  for (var i = 0; i < 10 && within(q); i++) { q += cu.sun.xyz * step; tau += sigmaAt(q) * step; step *= 1.55; }
  var up = 0.0;
  step = 0.65 * cell;
  q = p;
  for (var i = 0; i < 6 && within(q); i++) { q.y += step; up += sigmaAt(q) * step; step *= 2.0; }
  // The plume is a line: once to its nearest point and once to one near its upper end (what lies above the jet's foot sees that).
  let near = flamePoint(p);
  let d2 = max(dot(near - p, near - p), 25.0);
  var lit = 0.0;
  for (var k = 0; k < 2; k++) {
    let v = select(mix(cu.lightA.xyz, cu.lightB.xyz, 0.12), near, k == 0) - p;
    let far = length(v);
    var t = 0.0;
    var h = 0.0203 * far;
    var depth = 0.0;
    for (var i = 0; i < 9; i++) { depth += sigmaAt(p + v * ((t + 0.5 * h) / max(far, 1e-3))) * h; t += h; h *= 1.4; }
    lit += 0.5 * through(softEnd(depth)) * d2 / max(far * far, 25.0);
  }
  // (Of the billows whose gas the cell has: one that is only near says nothing of it.)
  var firm = vec2f(0.0, 1e-3);
  for (var k = 0u; k < 8u; k++) {
    let g = textureLoad(gasTex, 2u * id + vec3u(k & 1u, (k >> 1u) & 1u, k >> 2u), 0);
    let names = namesOf(g.rb);
    if (names.x > 0u) {
      let skins = skinsAt(names, p, cellAt(p));
      firm += saturate(3.0 + g.a / cellAt(p)) * vec2f(mix(firmAt(skins.b, p.y, cellAt(p)), firmAt(skins.a, p.y, cellAt(p)), skins.mine), 1.0);
    }
  }
  textureStore(lightOut, id, vec4f(keepDepth(tau), sqrt(sqrt(lit)), firm.x / firm.y, keepDepth(up)));
}
`;

export const CLOUD_MARCH_WGSL = /* wgsl */ `
#include "vfx_common"
${CLOUD_WGSL}
@group(2) @binding(1) var<storage, read> billows: array<Billow>;
@group(2) @binding(2) var gasTex: texture_3d<f32>;
@group(2) @binding(3) var lightTex: texture_3d<f32>;
@group(2) @binding(4) var momentTex: texture_2d<f32>;
@group(2) @binding(5) var floretTex: texture_3d<f32>;
${SKINS_WGSL}
${RELIEF_WGSL}
struct MarchOut {
  @location(0) frontNear: vec4f,   // rgb = gas in front of the emitters (premultiplied, pre-exposed), a = its transmittance; cut at the nearer depth
  @location(1) backNear: vec4f,    // the gas behind the emitters, same cut
  @location(2) frontFar: vec4f,    // both again, cut at the farther depth
  @location(3) backFar: vec4f,
  @location(4) aux: vec4f,         // r, g = log2 of the two cut depths (m along the view axis), b = log2 of the mean distance of the gas in front (m)
}
fn lightAt(p: vec3f) -> vec4f { return textureSampleLevel(lightTex, linearClamp, cloudToUvw(p), 0.0); }
/// Depth under the skin, m.
fn depthAt(p: vec3f) -> f32 { return textureSampleLevel(gasTex, linearClamp, cloudToUvw(p), 0.0).a; }
/// What a face that leans so far from a light has of it: gas is lit some way round.
fn wrapped(cos: f32) -> f32 { return max(cos + 0.25, 0.0) / 1.25; }
/// Share of soot in what a billow swallows.
fn sooty(b: Billow) -> f32 { return b.gas.x / max(b.gas.x + b.gas.y, 1e-9); }
/// What one read gives of domes 'pitch' m apart and two sizes more on them, at q in their volume, as rays 'foot' m apart show
/// it: w = how high they stand (m), xyz = how they rise.
fn floretsAt(q: vec3f, pitch: f32, foot: f32) -> vec4f {
  let d = textureSampleLevel(floretTex, linearRepeat, q, max(log2(${(NOISE_SIZE / DOMES).toFixed(1)} * foot / pitch), 0.0));
  return (d - vec4f(vec3f(0.5), 0.6)) * vec4f(vec3f(8.0), 1.25 * pitch);
}
/// The rest of the relief of a billow, which the cells do not hold: w = how high it stands (m), xyz = how it rises along the axes of
/// the site. Three sizes from the first that the cells do not hold all of, as much as they miss of that, and for the rest three
/// from the next. Where one sees into the gas only what is wide, or it would stand in it as grain. (Two reads, always: rays that
/// go together wait for the longest loop among them, and for each of its reads.)
fn fineOf(b: Billow, p: vec3f, foot: f32, cell: f32) -> vec4f {
  let widest = ${WIDEST} * b.at.w;
  let k = max(ceil(log2(widest / (${HELD} * cell))), 0.0);
  let pitch = widest * exp2(-k);
  let missed = 1.0 - kept(pitch, cell);
  let q = amongDomes(b, turnBack(b.turn, p - b.at.xyz)) * exp2(k);
  let shown = max(foot, 0.4 * (1.0 - b.gas.w) * cell);
  let rise = ${STEEP} * pow(${FLATTER}, k) * (missed * floretsAt(q, pitch, shown) + (1.0 - missed) * ${FLATTER} * floretsAt(2.0 * q, 0.5 * pitch, shown));
  return vec4f(turnBy(b.turn, rise.xyz), rise.w);
}
/// The haze of the air in front of so much gas.
fn seen(uv: vec2f, light: vec3f, T: f32, dist: vec2f) -> vec4f {
  if (T > 0.9999) { return vec4f(0.0, 0.0, 0.0, 1.0); }
  let c = vfxAtmosphere(uv, dist.x / max(dist.y, 1e-6), light, 1.0 - T);
  return vec4f(writeHdr(c.rgb), 1.0 - c.a);
}

@fragment fn fs(in: FullscreenOut) -> MarchOut {
  let pix = vec2i(in.position.xy);
  // The 2 x 2 half-resolution pixels of this ray: the nearest and the farthest surface of all they stand for, their emitters.
  let hsize = vec2i(textureDimensions(sceneDepthHalfTex));
  var dNear = 0.0;
  var dFar = 1.0;
  var mr = 0.0;
  var mg = 0.0;
  for (var k = 0; k < 4; k++) {
    let ip = min(pix * 2 + vec2i(k & 1, k >> 1), hsize - 1);
    let dd = textureLoad(sceneDepthHalfTex, ip, 0);
    dNear = max(dNear, dd.g);
    dFar = min(dFar, dd.r);
    if (cu.lightA.w > 0.5) {
      let m = textureLoad(momentTex, ip, 0);
      mr += m.r;
      mg += m.g;
    }
  }
  var tE = 3.0e38;
  if (mg > 1e-4) { tE = exp2(mr / mg); }
  // Depths beyond the far end of the cloud are all the same to it. (Kept apart, the rows of rays next to the horizon, where the
  // ground's depth doubles from one row to the next, are never mixed: a cloud top there stands in level steps.)
  let zNear = min(viewZFromDepth(dNear), cu.soot.w);
  let zFar = min(viewZFromDepth(dFar), cu.soot.w);
  let nothing = vec4f(0.0, 0.0, 0.0, 1.0);
  var out = MarchOut(nothing, nothing, nothing, nothing, vec4f(log2(zNear), log2(zFar), 0.0, 0.0));

  let ray = viewRay(in.uv);
  let rayLen = length(ray);
  let dW = ray / rayLen;
  let tCut = zNear * rayLen;
  let o = cu.origin.xyz;
  let ro = -vec3f(dot(o, cu.axisE.xyz), dot(o, cu.axisU.xyz), dot(o, cu.axisN.xyz));
  var rd = vec3f(dot(dW, cu.axisE.xyz), dot(dW, cu.axisU.xyz), dot(dW, cu.axisN.xyz));
  rd = select(rd, vec3f(1e-7), abs(rd) < vec3f(1e-7));
  // The part of the ray in the cylinder that holds the cloud. (Its foot is under the site's ground, which is not level everywhere.)
  let oc = ro.xz - cu.cloud.xy;
  let qa = dot(rd.xz, rd.xz);
  let qb = dot(oc, rd.xz);
  let disc = qb * qb - qa * (dot(oc, oc) - cu.cloud.z * cu.cloud.z);
  if (disc <= 0.0) { return out; }
  let sq_ = sqrt(disc);
  let ty = (vec2f(-0.2 * cu.cloud.w, cu.cloud.w) - ro.y) / rd.y;
  var t = max(max(0.0, (-qb - sq_) / qa), min(ty.x, ty.y));
  let t1 = min(min(zFar * rayLen, (-qb + sq_) / qa), max(ty.x, ty.y));
  if (t1 <= t) { return out; }

  // Size of a ray of this pass at one metre (two half-resolution pixels; more where the setting asks for a coarser march), and
  // the smallest length that counts.
  let pixel = 4.0 * frame.cameraUp.w * vfx.half.w / max(vfx.time.w, 0.3);
  let metre = cu.grid.w;
  let probe = vfxProbes[${PROBE_PAD}];
  let sunE = probe.sun.rgb;
  let sky = vfxProbeAmbient(${PROBE_PAD}u);
  let bounced = 0.15 * sunE * max(cu.sun.y, 0.0);
  let cosT = dot(rd, cu.sun.xyz);
  let phase = 0.75 / pow(1.25 - cosT, 1.5);
  // An eye in the gas sees no skin: droplets swallow next to nothing, so in there it is white all round, and brighter where
  // the cloud ends sooner. (How much sooner a few places along the ray tell.)
  var white = 0.0;
  if (cu.sun.w > 0.0) {
    for (var k = 1; k < 4; k++) {
      let l = lightAt(ro + rd * (15.0 * f32(k * k) * metre));
      white += (0.25 + 0.75 / (1.0 + 0.06 * min(depthOf(l.r), depthOf(l.a)))) / 3.0;
    }
    white *= 0.8 + 0.3 * dot(rd, normalize(cu.sun.xyz + vec3f(0.0, 1.0, 0.0)));
  }
  let jet = distance(cu.lightA.xyz, cu.lightB.xyz);

  var Lf = vec3f(0.0); var Tf = 1.0; var Df = vec2f(0.0);     // gas in front of the emitters: light, transmittance, (distance, 1) x opacity
  var Lb = vec3f(0.0); var Tb = 1.0; var Db = vec2f(0.0);     // and behind them
  var cut = false;
  var J = vec3f(0.0);
  var known = -1.0;   // up to where along the ray J holds
  var relief = vec4f(0.0);   // of the skin the ray is at, what the cells are too coarse for
  var entry = vec4f(0.0);    // and that by which the ray came in
  var under = false;         // whether the last step was under a skin
  // (The first step in gas one sees into is of a length of its own on every ray: even steps on all of them would stand in it as rings.)
  var first = vfxBlueNoise(vec2u(pix)).r;
  for (var i = 0.0; i < cu.lightB.w && t < t1; i += 1.0) {
    if (!cut && t >= tCut) {
      cut = true;
      out.frontNear = seen(in.uv, Lf, Tf, Df);
      out.backNear = seen(in.uv, Lb, Tb, Db);
    }
    let p = ro + rd * t;
    let cell = cellAt(p);
    let foot = max(pixel * t, 0.4 * metre);
    let least = foot * (1.0 + 0.04 * i);   // the shortest step: a ray that has skimmed along skins for long goes faster
    let uvw = cloudToUvw(p);
    let g = textureSampleLevel(gasTex, linearClamp, uvw, 0.0);
    // (The billows of the cell are asked for with it, not after it: most of a turn is waiting for reads.)
    let named = textureLoad(gasTex, vec3i(uvw * vec3f(${GAS_CELLS.map((n) => n.toFixed(1)).join(', ')})), 0).rb;
    let haze = max(g.g, 0.0);
    let clear = haze < 1e-4;
    // Through the empty air by what the cells know of the next skin and the next haze.
    if (clear && g.a < -0.5 * cell) { t += max(min(-0.95 * g.a, cell * max(wayOf(g.g), 1.2)), least); continue; }
    let here = lightAt(p);
    // What the cells are too coarse for: the rest of the relief of the billow whose skin this is, in its own axes, and of the one it
    // goes over into.
    let names = namesOf(named);
    let skins = skinsAt(names, p, cell);
    // (Once under a skin whose light is known, the relief by which the ray came in holds as long as that.)
    if (names.x == 0u) { relief = vec4f(0.0); } else if (t >= known || g.a < 0.0) {
      relief = skins.mine * fineOf(skins.a, p, foot, cell);
      if (skins.mine < 1.0) { relief += (1.0 - skins.mine) * fineOf(skins.b, p, foot, cell); }
    }
    // What is seen of a skin is its face: the relief goes over to that of the gas behind it only as the ray leaves. (Taken anew
    // where each step falls, rays beside each other had different lights for one skin.)
    entry = mix(relief, entry, select(0.0, smoothstep(0.0, 1.0, g.a / cell), under));
    let s = g.a + relief.w;
    let dense = s > 0.0;
    under = dense;
    let firm = here.b;
    // (The haze has the relief of the skin it was: thicker in a dome, thinner in a crease.)
    var sigma = haze * clamp(1.0 + 3.0 * relief.w / cell, 0.0, 2.0);
    var dt = 0.0;
    var look = 0.0;   // share of the skin in what is seen here
    var end = 0.04;   // of a ray no more is left than this: what it would still meet is the same gas
    if (dense) {
      // Nobody sees far into a dense billow, however dense: its look stays in its skin. The less firm that is, the softer it begins.
      // (All by the cell, none by the billow: where the next one begins it would show.)
      let soft = max(mix(2.0, 0.4, firm) * cell, 0.5 * metre);
      let skin = mix(1.0, 4.0, firm) / cell * firm * firm * smoothstep(0.0, soft, s);
      look = skin / max(skin + haze, 1e-9);
      sigma += skin;
      // (Never more than two cells: the light falls off in that, and rays with a step more or less would show as plates.)
      dt = clamp(1.1 / max(sigma, 1e-3), 0.8 * least, max(mix(2.0 * cell, 0.6 * soft + s, firm), least));
      dt = max(dt * mix(first, 1.0, firm), 0.2 * least);
      first = mix(1.0, first, firm);
      end = 0.05 + 0.15 * firm;
    } else {
      dt = max(-0.95 * s, least);
      if (!clear) {
        dt = max(min(dt, max(min(2.0 * cell, 0.6 / haze), least)) * first, 0.2 * least);
        first = 1.0;
      }
    }
    // A step ends at the nearer depth: what stands there in the gas has only the gas before it.
    let ends = !cut && t + dt > tCut;
    if (ends) { dt = tCut - t; }
    // (Of a step that ends in the ground only the part before it counts.)
    var stepT = exp(-sigma * min(dt, t1 - t));
    if (Tf * Tb * stepT < end) { stepT = 0.0; }
    // (The light is known by the cell: under a skin it is not asked for again within one, or a part of it where one is large to the eye.)
    if (stepT < 0.9999 && !(dense && t < known)) {
      // (And only of a skin that is nearly all there: what is seen through it is another light at each step.)
      known = select(-1.0, t + min(cell, 0.05 * t) * firm * firm, look > 0.95);
      let v = flamePoint(p) - p;
      let dist = max(length(v), 5.0);
      let u = v / dist;
      // A haze has the light of its cell; so has one with a mere trace of a skin.
      look = max(look - 0.1, 0.0) / 0.9;
      var tau = depthOf(here.r);
      var up = depthOf(here.a);
      var lit = here.g;
      var normal = vec3f(0.0);
      var open = 1.0;     // share of what is about it that the gas here sees past other gas
      if (look > 0.0) {
        // Which way the skin looks, by four points about this one: that of the cells, for where the light is asked (along the way a
        // floret looks they would answer with specks and slits).
        let h = 0.7 * cell;
        let k = vec2f(1.0, -1.0);
        let slope = k.xyy * depthAt(p + h * k.xyy) + k.yyx * depthAt(p + h * k.yyx) + k.yxy * depthAt(p + h * k.yxy) + k.xxx * depthAt(p + h * k.xxx);
        let away = -slope / max(length(slope), 1e-4);
        let outside = p + away * cell;
        let over = lightAt(outside + vec3f(0.0, 0.7 * cell, 0.0));
        // (A skin with haze before it is lit from all about, as that is.)
        look *= over.b;
        tau = mix(tau, depthOf(lightAt(outside + cu.sun.xyz * (1.2 * cell)).r), look);
        up = mix(up, depthOf(over.a), look);
        lit = mix(lit, lightAt(p + (away + u) * min(1.2 * cell, dist)).g, look);
        normal = away * look;
        // Creases: along 'away' the skin ought to fall behind as fast as one goes. The share of that which it does is the sine of
        // the cone that stands open, and its square the share of the light that falls in.
        let shut = saturate((depthAt(p + away * (3.0 * cell)) - g.a) / (3.0 * cell) + 1.0);
        open = mix(1.0, mix(0.25, 1.0, sq(1.0 - shut)), look);
      }
      if (names.x > 0u) {
        // The rest of the relief, for how it falls, in the haze as in the skin. What lies deep between the florets, or steep on one,
        // has the others before it. (The less firm a skin is the less: light comes from all sides in what one sees into.)
        normal -= firm * firm * entry.xyz;
        normal /= max(length(normal), max(1.0 - look, 1e-4));
        open /= 1.0 + firm * firm * (14.0 * max(-entry.w, 0.0) / min(mix(skins.b.at.w, skins.a.at.w, skins.mine), 4.0 * cell) + 0.6 * dot(entry.xyz, entry.xyz));
      }
      // The sun: what still goes its own way lights the faces that look at it, and of what has seeped in some comes out everywhere,
      // a little more on its side. Together, over the whole of a white cloud, that is about what fell in. (A haze has what a
      // skin has in the mean, more on its sunny half.)
      let toSun = dot(normal, cu.sun.xyz);
      let sunlit = 0.5 * (0.7 + 0.3 * phase) * exp(-0.15 * tau) * mix(0.625 * (1.0 + toSun), wrapped(toSun), look) + 0.25 * seeping(tau) * (1.0 + 0.5 * toSun);
      // The plume, a line of light: near it that falls with the way, not with its square. The white gas about it throws the
      // light to and fro: three times what comes straight. (Droplets throw light forwards: gas
      // between the eye and the flame glows more than gas beside it.)
      let ahead = saturate(dot(rd, u));
      let lobe = mix(0.7 + 0.9 * ahead * ahead, 0.12 + 0.9 * pow(ahead, 4.0), cu.sun.w);
      let flame = cu.lightColor.rgb * (3.0 * lit * lit * lit * lit * lobe / (dist * (dist + 0.3 * jet)));
      // The sky from above, the lit ground from below.
      var E = sunE * sunlit + sky * ((0.55 + 0.45 * normal.y) * (0.3 + 0.7 * seeping(up))) + bounced * (0.5 - 0.5 * normal.y);
      // (An eye in the gas sees no creases either.)
      let inside = cu.sun.w * exp(-t / (60.0 * metre));
      E = mix(E, (0.65 * sunE + sky) * white, inside);
      open = mix(open, 1.0, inside);
      E += flame * mix(1.0, 0.4 + 0.6 * wrapped(dot(normal, u)), look);
      // (Where no skin is near, as in the mean of all the gas.)
      let soot = select(cu.share.x, mix(sooty(skins.b), sooty(skins.a), skins.mine), names.x > 0u);
      let albedo = mix(cu.steam.rgb, cu.soot.rgb, soot);
      // What falls into a crease is thrown from side to side until it is out again, but for a fifth that goes on into the gas: in
      // white steam a crease is a little darker, in soot a good deal.
      J = E * albedo * (open / (1.0 - 0.8 * (1.0 - open) * albedo)) * (frame.exposure.x / PI);
    }
    if (stepT < 0.9999) {
      let a = 1.0 - stepT;
      if (t < tE) { Lf += J * (Tf * a); Df += vec2f(t, 1.0) * (Tf * a); Tf *= stepT; }
      else { Lb += J * (Tb * a); Db += vec2f(t, 1.0) * (Tb * a); Tb *= stepT; }
      if (Tf * Tb < 0.004) { break; }
    }
    t = select(t + dt, tCut, ends);
  }
  out.frontFar = seen(in.uv, Lf, Tf, Df);
  out.backFar = seen(in.uv, Lb, Tb, Db);
  if (!cut) {
    out.frontNear = out.frontFar;
    out.backNear = out.backFar;
  }
  out.aux.b = log2(max(Df.x / max(Df.y, 1e-6), 1e-3));
  return out;
}
`;

export const CLOUD_COMBINE_WGSL = /* wgsl */ `
#include "vfx_common"
${CLOUD_WGSL}
@group(2) @binding(1) var emitTex: texture_2d<f32>;
@group(2) @binding(2) var momentTex: texture_2d<f32>;
@group(2) @binding(3) var frontNearTex: texture_2d<f32>;
@group(2) @binding(4) var backNearTex: texture_2d<f32>;
@group(2) @binding(5) var frontFarTex: texture_2d<f32>;
@group(2) @binding(6) var backFarTex: texture_2d<f32>;
@group(2) @binding(7) var auxTex: texture_2d<f32>;

struct CombineOut {
  @location(0) color: vec4f,    // the half-resolution volume image: premultiplied pre-exposed radiance, a = opacity
  @location(1) moment: vec4f,   // r = weight x log2(distance), g = weight, of what the image shows
}

@fragment fn fs(in: FullscreenOut) -> CombineOut {
  let pix = vec2i(in.position.xy);
  var E = vec4f(0.0);
  var m = vec2f(0.0);
  if (cu.lightA.w > 0.5) {
    E = textureLoad(emitTex, pix, 0);
    m = textureLoad(momentTex, pix, 0).rg;
  }
  // The rays about this pixel, each with its two cuts: weighted by how well the cuts match the depth this pixel was meant to be
  // marched to (in the middle of its own 2 x 2, in the logarithm; beyond the far end of the cloud all depths are that end's).
  let dPix = textureLoad(sceneDepthHalfTex, pix, 0);
  let z = exp2(0.5 * (log2(min(viewZFromDepth(dPix.r), cu.soot.w)) + log2(min(viewZFromDepth(dPix.g), cu.soot.w))));
  let size = vec2i(textureDimensions(auxTex));
  let st = in.uv * vec2f(size) - 0.5;
  let base = floor(st);
  let f = st - base;
  // Each ray is composed with THIS pixel's emitters before the rays are mixed: mixed apart, the pixel darkens wherever
  // neighbours split their gas at different distances (a hairline along every plume inside the cloud).
  let TE = 1.0 - E.a;
  var C = vec4f(0.0);
  var M = vec2f(0.0);
  var wsum = 0.0;
  var S = 0.0;
  var S2 = 0.0;             // the mean of the opacity's square, and of its product with what is seen
  var CS = vec4f(0.0);
  var least = vec2f(1.0);   // of the opacities of the rays: x = what the outline leads between, y = whether there is one
  var most = vec2f(0.0);
  // Cubic B-spline weights over 4 x 4 rays: no diamonds or blocks of quarter-resolution pixels.
  let gx = 1.0 - f.x;
  let gy = 1.0 - f.y;
  let wx = vec4f(gx * gx * gx, 3.0 * f.x * f.x * f.x - 6.0 * f.x * f.x + 4.0, 3.0 * gx * gx * gx - 6.0 * gx * gx + 4.0, f.x * f.x * f.x) * (1.0 / 6.0);
  let wy = vec4f(gy * gy * gy, 3.0 * f.y * f.y * f.y - 6.0 * f.y * f.y + 4.0, 3.0 * gy * gy * gy - 6.0 * gy * gy + 4.0, f.y * f.y * f.y) * (1.0 / 6.0);
  for (var k = 0; k < 16; k++) {
    let o = vec2i(k & 3, k >> 2) - vec2i(1);
    let ip = clamp(vec2i(base) + o, vec2i(0), size - 1);
    let a = textureLoad(auxTex, ip, 0);
    let zn = exp2(a.r);
    let zf = exp2(a.g);
    let diff = min(min(abs(zn - z) / max(min(zn, z), 1e-3), abs(zf - z) / max(min(zf, z), 1e-3)), 1000.0);
    // (The two cuts are mixed by where this pixel's depth lies between them: the depths are drawn under the frame's jitter,
    // and a pixel half-way between the two would flip from one to the other with it.)
    let span = a.g - a.r;
    let s = select(0.0, saturate((log2(max(z, 1e-3)) - a.r) / span), span > 1e-4);
    let fr = mix(textureLoad(frontNearTex, ip, 0), textureLoad(frontFarTex, ip, 0), s);
    let bk = mix(textureLoad(backNearTex, ip, 0), textureLoad(backFarTex, ip, 0), s);
    let col = vec4f(fr.rgb + fr.a * (E.rgb + TE * bk.rgb), 1.0 - fr.a * TE * bk.a);
    // (The gas behind the emitters counts too, at their distance: without a distance the composite falls back on the scene's.)
    let behind = fr.a * TE * (1.0 - bk.a);
    let mom = vec2f((1.0 - fr.a) * a.b + fr.a * m.r + behind * (m.r / max(m.g, 1e-6)), (1.0 - fr.a) + fr.a * m.g + behind);
    // (A few per cent are the slope of the ground under the cloud, not an edge.)
    let w = wx[o.x + 1] * wy[o.y + 1] / (1.0 + sq(diff * 12.0));
    C += col * w;
    M += mom * w;
    wsum += w;
    let sk = 1.0 - fr.a * bk.a;
    S += sk * w;
    S2 += sk * sk * w;
    CS += col * (sk * w);
    // (A ray counts for the bounds as it comes into reach, not at once: the outline would stand in steps of a ray. That there is
    // an edge it tells sooner: the last of its ramp would be left as a thin line beside the outline.)
    let q = (1.0 - smoothstep(0.04, 0.08, diff)) * saturate(vec2f(40.0, 120.0) * (wx[o.x + 1] * wy[o.y + 1]));
    least = min(least, mix(vec2f(1.0), vec2f(sk), q));
    most = max(most, mix(vec2f(0.0), vec2f(sk), q));
  }
  let whole = 1.0 / max(wsum, 1e-30);
  C *= whole;
  M *= whole;
  S *= whole;
  // The outline. The rays stand four pixels apart: mixed smoothly, the edge of a dense billow is a ramp eight pixels wide, out
  // of focus beside the hull in front of it. Where the opacity changes steeply from ray to ray (an edge, not a haze) the ramp is
  // steepened between what it leads from and to: that moves nothing. And what is seen changes with the opacity as it does from
  // ray to ray: bright haze before a dark skin would show a line where its light grew with the skin's opacity.
  let step = most - least;
  if (step.y > 0.2) {
    let sharp = least.x + step.x * smoothstep(0.28, 0.72, (S - least.x) / max(step.x, 1e-3));
    C += (CS * whole - C * S) * ((sharp - S) * smoothstep(0.2, 0.7, step.y) / max(S2 * whole - S * S, 1e-4));
    C = vec4f(max(C.rgb, vec3f(0.0)), C.a);
  }
  var out: CombineOut;
  out.color = vec4f(writeHdr(C.rgb), saturate(C.a));
  out.moment = vec4f(M, 0.0, 0.0);
  return out;
}
`;

/** The cloud's shadow on whatever stands under it: opaque pixels are darkened by the sun's share of their light. */
export const CLOUD_SHADOW_WGSL = /* wgsl */ `
#include "vfx_common"
${CLOUD_WGSL}
@group(2) @binding(1) var lightTex: texture_3d<f32>;
@fragment fn fs(in: FullscreenOut) -> @location(0) vec4f {
  let d = textureLoad(sceneDepthTex, vec2i(in.position.xy), 0);
  let rel = positionFromDepth(in.uv, d) - cu.origin.xyz;
  let p = vec3f(dot(rel, cu.axisE.xyz), dot(rel, cu.axisU.xyz), dot(rel, cu.axisN.xyz));
  if (max(abs(p.x), abs(p.z)) > cu.grid.y || p.y > cu.grid.z || p.y < -40.0) { discard; }
  let T = exp(-depthOf(textureSampleLevel(lightTex, linearClamp, cloudToUvw(p), 0.0).r));
  let probe = vfxProbes[${PROBE_PAD}];
  let direct = probe.sun.rgb * max(cu.sun.y, 0.03);
  let share = direct / max(direct + vfxProbeAmbient(${PROBE_PAD}u), vec3f(1e-6));
  // (An eye in the cloud sees the ground through the gas that shades it: the gas is what is seen.)
  return vec4f(saturate3(vec3f(1.0) - share * ((1.0 - T) * cu.lightColor.w * (1.0 - 0.85 * cu.sun.w))), 1.0);
}
`;

/** Floats of `CloudU`. */
export const CLOUD_U_FLOATS = 52;

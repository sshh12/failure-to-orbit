/**
 * WGSL of the ground's paint: the paving, shoulders and markings of earthworks at a fragment, from the block of its
 * tile (../paint.ts holds the layout and says how a block is made). Distances are the ones the height authority
 * measures (src/terrain/earthworks.ts `locate`), so an edge is where the level ends and where the surface changes.
 */
import { PAINT_CELLS, PAINT_INDEX_ROW, PAINT_ROWS, PAINT_SEGMENT_ROW, PAINT_SEGMENT_ROWS } from '../paint';

/** The paint of a tile, for a shader that has `paintRow(i)`: where the rows lie is its renderer's own. */
export const PAINT_WGSL = /* wgsl */ `
struct Paint {
  shares: vec4f,       // of the pixel: concrete, asphalt, gravel, packed soil
  rock: f32,           // broken rock
  launch: f32,         // 1 on a slab that launches scorch
  slabQ: vec2f,        // place on the paving: to its left and along it, from its middle, m
  kerb: f32,           // signed distance to the paving's edge, m (negative on it)
  mark: vec4f,         // rgb = albedo of the markings, a = share of the pixel
}

/// Share of a pixel 'f' wide at x that a band about c of half width hw covers.
fn bandCover(x: f32, c: f32, hw: f32, f: f32) -> f32 {
  return saturate((min(x + 0.5 * f, c + hw) - max(x - 0.5 * f, c - hw)) / f);
}
/// The same for a band repeated every 'period'; from where a pixel spans a period, their mean.
fn dashCover(x: f32, period: f32, dash: f32, f: f32) -> f32 {
  let p = x - period * floor(x / period);
  let c = bandCover(p, 0.5 * dash, 0.5 * dash, f) + bandCover(p, period + 0.5 * dash, 0.5 * dash, f) + bandCover(p, 0.5 * dash - period, 0.5 * dash, f);
  return mix(min(c, 1.0), dash / period, smoothstep(0.5, 1.0, f / period));
}
/// A numeral of strokes, 'q' from its middle (right, up), 'size' (m).
fn numeralCover(digit: u32, q: vec2f, size: vec2f, f: vec2f) -> f32 {
  var strokes = array<u32, 10>(0x3fu, 0x06u, 0x5bu, 0x4fu, 0x66u, 0x6du, 0x7du, 0x07u, 0x7fu, 0x6fu);
  let m = strokes[min(digit, 9u)];
  let t = 0.055 * size.y;
  let h = 0.5 * size - vec2f(t);
  let across = bandCover(q.x, 0.0, 0.5 * size.x, f.x);
  let right = bandCover(q.x, h.x, t, f.x);
  let left = bandCover(q.x, -h.x, t, f.x);
  let upper = bandCover(q.y, 0.25 * size.y, 0.25 * size.y, f.y);
  let lower = bandCover(q.y, -0.25 * size.y, 0.25 * size.y, f.y);
  var c = 0.0;
  if ((m & 1u) != 0u) { c = max(c, across * bandCover(q.y, h.y, t, f.y)); }
  if ((m & 2u) != 0u) { c = max(c, right * upper); }
  if ((m & 4u) != 0u) { c = max(c, right * lower); }
  if ((m & 8u) != 0u) { c = max(c, across * bandCover(q.y, -h.y, t, f.y)); }
  if ((m & 16u) != 0u) { c = max(c, left * lower); }
  if ((m & 32u) != 0u) { c = max(c, left * upper); }
  if ((m & 64u) != 0u) { c = max(c, across * bandCover(q.y, 0.0, t, f.y)); }
  return c;
}

const MARK_WHITE = vec3f(0.62, 0.62, 0.59);
const MARK_YELLOW = vec3f(0.55, 0.33, 0.03);

/// Markings at 'across' (to the left) and 'along' a paving of half width 'half' and length 'whole'; f = the pixel's size across and along.
fn markingAt(kind: u32, across: f32, along: f32, half: f32, whole: f32, designators: u32, f: vec2f) -> vec4f {
  let side = abs(across);
  if (kind == 1u) {
    let edge = bandCover(side, half - 0.25, 0.06, f.x);
    let centre = bandCover(across, 0.0, 0.06, f.x) * dashCover(along, 12.0, 4.0, f.y);
    return vec4f(select(MARK_WHITE, MARK_YELLOW, centre > edge), max(edge, centre));
  }
  if (kind == 2u) {
    let edge = max(bandCover(side, half - 0.15, 0.075, f.x), bandCover(side, half - 0.45, 0.075, f.x));
    return vec4f(MARK_YELLOW, max(edge, bandCover(across, 0.0, 0.15, f.x)));
  }
  // A runway, as the pilot reads it who comes in over the nearer end.
  let far = along > 0.5 * whole;
  let d = min(along, whole - along);
  let right = select(-across, across, far);
  var c = bandCover(side, half - 0.75, 0.45, f.x);
  c = max(c, bandCover(across, 0.0, 0.3, f.x) * dashCover(d - 72.0, 50.0, 30.0, f.y) * step(72.0, d));
  if (d < 700.0) {
    let stripes = dashCover(side - 1.8, 3.6, 1.8, f.x) * bandCover(side, 0.5 * half, 0.5 * half - 2.5, f.x) * step(1.5, side);
    c = max(c, stripes * bandCover(d, 21.0, 15.0, f.y));
    let pair = select(designators >> 6u, designators & 63u, far);
    let digits = vec2f(5.0, 14.0);
    let up = d - 54.0;
    c = max(c, numeralCover(pair / 10u, vec2f(right + 3.6, up), digits, f));
    c = max(c, numeralCover(pair % 10u, vec2f(right - 3.6, up), digits, f));
    if (whole > 1200.0) {
      c = max(c, bandCover(side, 12.0, 3.0, f.x) * bandCover(d, 322.5, 22.5, f.y));
      // Touchdown zone: bars in threes, twos and ones either side.
      let bars = vec3f(bandCover(side, 9.9, 0.9, f.x), bandCover(side, 12.9, 0.9, f.x), bandCover(side, 15.9, 0.9, f.x));
      c = max(c, max(bars.x, max(bars.y, bars.z)) * bandCover(d, 161.0, 11.25, f.y));
      c = max(c, max(bars.x, bars.y) * bandCover(d, 461.0, 11.25, f.y));
      c = max(c, bars.x * bandCover(d, 611.0, 11.25, f.y));
    }
  }
  return vec4f(MARK_WHITE, c);
}

/// The paint of tile 'slot' at 'local' (body-fixed offset from its origin); dlx, dly = its screen derivatives,
/// 'ragged' = noise in -1 .. 1 that frays the edges of loose surfaces.
fn paintAt(slot: u32, local: vec3f, dlx: vec3f, dly: vec3f, footprint: f32, ragged: f32) -> Paint {
  var o: Paint;
  o.kerb = 1e6;
  let base = slot * ${PAINT_ROWS}u;
  let east = bitcast<vec4f>(paintRow(base)).xyz;
  let north = bitcast<vec4f>(paintRow(base + 1u)).xyz;
  let grid = bitcast<vec4f>(paintRow(base + 2u));
  let at = vec2f(dot(local, east), dot(local, north));
  let px = vec2f(dot(dlx, east), dot(dlx, north));
  let py = vec2f(dot(dly, east), dot(dly, north));
  let c = vec2u(clamp(floor((at - grid.xy) * grid.zw), vec2f(0.0), vec2f(${PAINT_CELLS - 1}.0)));
  let cell = c.y * ${PAINT_CELLS}u + c.x;
  let head = paintRow(base + 3u + cell / 4u)[cell % 4u];
  var paved = vec4f(0.0);
  var pavedRock = 0.0;
  var loose = vec4f(0.0);
  var looseRock = 0.0;
  let w = max(0.02, 0.75 * footprint);
  for (var i = 0u; i < (head & 255u); i++) {
    let entry = (head >> 8u) + i;
    let row = base + ${PAINT_SEGMENT_ROW}u + ${PAINT_SEGMENT_ROWS}u * paintRow(base + ${PAINT_INDEX_ROW}u + entry / 4u)[entry % 4u];
    let ends = bitcast<vec4f>(paintRow(row));
    let planes = bitcast<vec4f>(paintRow(row + 1u));
    let code = paintRow(row + 3u).x;
    let da = dot(at - ends.xy, planes.xy);
    let db = dot(ends.zw - at, planes.zw);
    // (A hair of overlap between segments: they share their planes only to the rounding.)
    if ((da < -1e-3 && (code & 0x1000u) == 0u) || (db < -1e-3 && (code & 0x2000u) == 0u) || da + db <= 0.0) { continue; }
    let size = bitcast<vec4f>(paintRow(row + 2u));
    let dir = normalize(ends.zw - ends.xy);
    let across = (at.y - ends.y) * dir.x - (at.x - ends.x) * dir.y;
    let over = max(max(-da, -db), 0.0);
    let side = abs(across);
    let outPaved = select(side - size.z, length(vec2f(over, max(0.0, side - size.z))), over > 0.0);
    let outEdge = select(side - size.w, length(vec2f(over, max(0.0, side - size.w))), over > 0.0);
    let shoulder = (code >> 4u) & 15u;
    if (shoulder > 0u) {
      let fray = min(4.0, 0.45 * (size.w - size.z));
      let soft = max(0.25, 0.75 * footprint);
      let b = 1.0 - smoothstep(-soft, soft, outEdge + fray * (0.5 + 0.5 * ragged));
      let one = select(vec4f(0.0), vec4f(1.0), vec4u(shoulder) == vec4u(1u, 2u, 3u, 4u));
      loose = mix(loose, one, b);
      looseRock = mix(looseRock, select(0.0, 1.0, shoulder == 5u), b);
    }
    let surface = code & 15u;
    if (surface > 0u) {
      // Loose beds fray, paving has an edge.
      let hard = surface < 3u;
      let soft = select(max(0.35, w), w, hard);
      let a = 1.0 - smoothstep(-soft, soft, outPaved + select(1.2 * (1.0 + ragged), 0.0, hard));
      let one = select(vec4f(0.0), vec4f(1.0), vec4u(surface) == vec4u(1u, 2u, 3u, 4u));
      paved = mix(paved, one, a);
      pavedRock = mix(pavedRock, select(0.0, 1.0, surface == 5u), a);
      let along = mix(size.x, size.y, saturate(da / (da + db)));
      let whole = bitcast<f32>(paintRow(row + 3u).y);
      let kind = (code >> 8u) & 15u;
      if (hard && (a > 0.5 || outPaved < o.kerb)) {
        o.kerb = outPaved;
        o.slabQ = vec2f(across, along - 0.5 * whole);
        if (surface == 1u) { o.launch = select(0.0, 1.0, kind == 4u); }
      }
      if (a > 0.0) {
        var m = vec4f(0.0);
        if (kind > 0u && kind < 4u) {
          let f = max(vec2f(abs(dot(px, vec2f(-dir.y, dir.x))) + abs(dot(py, vec2f(-dir.y, dir.x))), abs(dot(px, dir)) + abs(dot(py, dir))), vec2f(1e-3));
          m = markingAt(kind, across, along, size.z, whole, paintRow(row + 3u).z, f);
        }
        o.mark = vec4f(select(o.mark.rgb, m.rgb, m.a > 0.0), mix(o.mark.a, m.a, a));
      }
    }
  }
  let open = 1.0 - min(1.0, paved.x + paved.y + paved.z + paved.w + pavedRock);
  o.shares = paved + loose * open;
  o.rock = pavedRock + looseRock * open;
  return o;
}
`;

export const TERRAIN_PAINT_WGSL = /* wgsl */ `
@group(2) @binding(5) var<storage, read> paintRows: array<vec4u>;
fn paintRow(i: u32) -> vec4u { return paintRows[i]; }
${PAINT_WGSL}`;

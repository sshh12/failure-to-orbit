/**
 * WGSL of the volumetric clouds: the density model (chunk "atmosphere_cloud_density"), the quarter-area
 * ray march, the temporal checkerboard resolve, the near-field shadow map, and the one-off noise
 * generation.
 *
 * Density model. The baked global map gives, per column, a coverage c and a cloud-top altitude. From them:
 *   low layer    cumulus and stratocumulus above the shell bottom: single clouds that stand where they stand
 *                whoever looks (shaders/cloudField.ts); too far away to be drawn one by one, a share of the pixel;
 *   upper body   altostratus, nimbostratus and anvils under the map's cloud top: where and how thick comes from the
 *                sheets that the clouds are from orbit (shaders/sheetField.ts), so that nothing changes on the way up;
 *                the shape noise (a Perlin-Worley field already eroded by three Worley octaves, histogram-equalised)
 *                gives it its depth and its billows: cloud is where the noise exceeds a threshold that is lowest in
 *                the middle of the body. It reaches down to the low layer where its weather system is deep and closed.
 * Where a pixel is wider than billows and the eye is above them all, both are met once, as surfaces (shaders/cloudSheet.ts).
 * The map's c is an opacity as much as a cover: the low layer's extinction grows with it and is mottled at
 * the mesoscale.
 * The upper body's shape noise is sampled at the mip level of the PIXEL footprint (never of the step). What the mip chain
 * has averaged away is accounted for analytically as a cloud FRACTION (the share of the footprint above the
 * threshold), so the same function gives banks with edges from near by and the right partial cover from
 * afar. Past the mip level where next to nothing is left, the noise is replaced by its mean
 * exactly (the last levels of a tiling texture, sampled by a pixel lattice, show the tile as a stipple).
 *
 * Fractions along a ray are combined with maximum overlap (clouds are columns): the march tracks the
 * largest fraction met so far and the mean transmittance / radiance of that cloudy part of the footprint.
 */
import { ATMO_UNIFORM_WGSL } from '../uniforms';
import { CLOUD_SHEET_RAY_WGSL, CLOUD_SHEET_WGSL, CLOUD_SHEETS_WGSL } from './cloudSheet';
import {
  CLOUD_FIELD_BODY_WGSL,
  CLOUD_FIELD_CLUSTERS_WGSL,
  CLOUD_FIELD_COLUMNS_FS_WGSL,
  CLOUD_FIELD_FRAME_WGSL,
  CLOUD_FIELD_PLUMES_CS_WGSL,
  CLOUD_FIELD_UNIFORM_WGSL,
  CLOUD_FIELD_WEATHER_CS_WGSL,
  CLOUD_FIELD_WEATHER_WGSL,
  FAIR_MEAN,
  FIELD_WEATHER_RINGS,
  WARP_TILE,
} from './cloudField';

/**
 * Needs from the includer: `atmo` (AtmoU), `atmoCoverageTex: texture_2d<f32>` (r = coverage, g = cloud
 * top / 12750 m), `cloudBaseNoise: texture_3d<f32>`, what the sheets of the high clouds need (cloudSheet.ts), and chunk
 * "atmosphere_model". What a march asks (cloudColumnAt, cloudDensityAt) needs the field of the low clouds besides: CLOUD_LAYERS_WGSL.
 */
export const CLOUD_DENSITY_WGSL = /* wgsl */ `
struct CloudColumn {
  cLow: f32,       // cover of the low clouds, 0..1
  lowTop: f32,     // highest altitude (m) a low cloud of this column can reach
  dens: f32,       // multiplier of the low layer's extinction (thin cloud where the map's opacity is low, mottled at the mesoscale)
  depth: f32,      // how deep (m) the weather lets the low clouds grow
  near: f32,       // how much the single clouds of the field count here (0: too far away, only shares)
  small: f32,      // share of the pixel under clouds that are not drawn one by one
  smallTop: f32,   // and how high (m over the base) they reach
  amtUp: f32,      // amount of the upper body, 0..1
  upBase: f32,     // its bottom and top altitude (m)
  upTop: f32,
  extUp: f32,      // its extinction, 1 / m
  relief: f32,     // depth (m) of the relief of its top
  mean: f32,       // the cover of the low clouds in the weather around the column, before the clusters break it up
  run: f32,        // how far (m) the column speaks for the ones beside it
  bulk: f32,       // how high (m over the base) the low clouds reach in the mean
}

struct CloudDensity {
  sigma: f32,      // extinction of the cloudy part of the footprint, 1 / m
  frac: f32,       // share of the footprint that is cloudy, 0..1
  above: f32,      // optical depth of the cloud above the point (vertical), for the diffuse and ambient terms
  below: f32,      // the same below the point
  rest: f32,       // ... and in the same cloud alone, whose share of the footprint is 'frac'
  beneath: vec2f,  // cover and optical depth of the low clouds under an upper body
  layer: f32,      // share of the cloud here that is not resolved into shapes (a fraction of the footprint: no surface, no slope)
  flat: f32,       // 0 = a shape with sides, 1 = a level layer (a deck, the upper body, an unresolved field)
  gap: f32,        // where there is no cloud: how far (m) a ray can go on without meeting one,
  height: f32,     // and how far (m) above or below the point the nearest level layer lies
  deep: f32,       // how far (m) under the edge of a cloud whose depth is known (negative outside)
  gauged: f32,     // how much of the cloud here is of a kind whose depth is: 1 = all of it, or no cloud
  known: f32,      // and how much has a surface to be lit by as well (a veil has none)
  crease: f32,     // 0 on a billow .. 1 in the furrow between two
}

/// Distance the shape noise needs to rise by one, as a share of its tile: a point whose noise is x under the
/// threshold is at least x times this from the next cloud. (The noise as it is, in any direction: two in a
/// hundred lines cross their threshold sooner.)
const CLOUD_NOISE_RUN = 0.12;
/// The same in the mean.
const CLOUD_NOISE_REACH = 0.2;

/// How far a column speaks for the ones beside it, as a share of the tile of the mesoscale noise.
const CLOUD_COLUMN_RUN = 0.1;
/// Height (m at scale 1, over the base) of the shares that stand for plumes too small for the rings.
const CLOUD_FILM_TOP = 500.0;
/// A system has to be closed over so many metres for its upper body to reach down to the low clouds.
const CLOUD_DEEP_SPAN = 20000.0;

/// Share of the shape noise kept at mip level 'lod': 1 while the mip chain still holds a pattern, 0 from
/// the level at which its remaining texels would only show the period of the tile.
fn cloudNoiseKeep(lod: f32) -> f32 { return 1.0 - smoothstep(3.2, 4.7, lod); }

/// A camera-relative vector (ROOT axes) in the cloud noise frame: body-fixed axes turned about the spin
/// axis by the wind drift. For positions: relative to the camera.
fn cloudNoiseVec(bi: u32, v: vec3f) -> vec3f {
  let f = rootToFixed(bi, v);
  return vec3f(atmo.noiseRot.x * f.x + atmo.noiseRot.y * f.y, atmo.noiseRot.x * f.y - atmo.noiseRot.y * f.x, f.z);
}

/// Camera-relative ray through the centre of the pixel at 'uv' WITHOUT the sub-pixel TAA jitter (unit
/// component along the view axis). The cloud buffers are rendered and reprojected on this fixed lattice.
fn cloudViewRay(uv: vec2f) -> vec3f {
  return ndcRay(vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0));
}

/// Share of the shape-noise amplitude that the mip level 'lod' has averaged away (0 = none, 1 = all).
fn cloudNoiseFade(lod: f32) -> f32 {
  let table = array<f32, 8>(atmo.noiseFadeA.x, atmo.noiseFadeA.y, atmo.noiseFadeA.z, atmo.noiseFadeA.w, atmo.noiseFadeB.x, atmo.noiseFadeB.y, atmo.noiseFadeB.z, atmo.noiseFadeB.w);
  let l = clamp(lod, 0.0, 7.0);
  let i = u32(floor(l));
  return mix(table[i], table[min(i + 1u, 7u)], l - f32(i));
}

/// A fine-cell value of the base noise (channel a, equalised like the others: uniform over 0..1) as the
/// narrow bell around 0.45 that a sum of inverted Worley octaves is: for the terms that add it to others.
fn cloudCellBell(a: f32) -> f32 { return 0.45 + (a - 0.5) * 0.4; }

/// The coverage map at mip level 'level' through a cubic B-spline (four bilinear taps): continuous in value
/// and slope across texels.
fn cloudCoverageBspline(uv: vec2f, level: i32) -> vec4f {
  let size = vec2f(textureDimensions(atmoCoverageTex, level));
  let st = uv * size - 0.5;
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
  let h0 = (i - 0.5 + w1 / g0) / size;
  let h1 = (i + 1.5 + w3 / g1) / size;
  let lv = f32(level);
  let a = textureSampleLevel(atmoCoverageTex, linearRepeat, vec2f(h0.x, h0.y), lv);
  let b = textureSampleLevel(atmoCoverageTex, linearRepeat, vec2f(h1.x, h0.y), lv);
  let c = textureSampleLevel(atmoCoverageTex, linearRepeat, vec2f(h0.x, h1.y), lv);
  let d = textureSampleLevel(atmoCoverageTex, linearRepeat, vec2f(h1.x, h1.y), lv);
  return g0.y * (g0.x * a + g1.x * b) + g1.y * (g0.x * c + g1.x * d);
}

/// The map at a level between two of its mips, smooth across its texels.
fn cloudMapSmooth(uv: vec2f, lod: f32) -> vec2f {
  let top = f32(textureNumLevels(atmoCoverageTex) - 1);
  let l0 = min(floor(lod), top);
  let m = cloudCoverageBspline(uv, i32(l0)).rg;
  if (lod - l0 <= 0.01 || l0 >= top) { return m; }
  return mix(m, cloudCoverageBspline(uv, i32(l0) + 1).rg, saturate(lod - l0));
}
${CLOUD_SHEET_WGSL}
/// Cover of the small clouds of fair weather where the map shows 'c': 'large' = the weather-scale noise there.
fn cloudFairWeather(large: vec4f, c: f32, footprint: f32) -> f32 {
  let largeKeep = 1.0 - smoothstep(0.015, 0.07, footprint * atmo.noiseLarge.w);
  let cellKeep = 1.0 - smoothstep(0.008, 0.035, footprint * atmo.noiseLarge.w);
  // (Seen from far away - a pixel of several kilometres - the fields have no outlines: a patch of them
  // with an edge, repeated over an ocean, is a print of pale cells. There the amount varies continuously.)
  let farness = smoothstep(1500.0, 8000.0, footprint);
  let edge = mix(0.175, 0.5, farness);
  return atmo.cloudLow2.x * mix(${FAIR_MEAN}, smoothstep(0.625 - edge, 0.625 + edge, mix(0.5, large.b, largeKeep)) * mix(0.62, 0.25 + 1.5 * cloudCellBell(large.a) * large.g, cellKeep * (1.0 - 0.7 * farness)), largeKeep) * (1.0 - smoothstep(0.0, 0.3, c));
}

/// The map over a place for a pixel of a size (m): cover, cloud top (m); where on it that is, its texel (m), and the level that was read.
struct CloudMap { c: f32, top: f32, uv: vec2f, texel: f32, lod: f32 }
fn cloudMapAt(bi: u32, pos: vec3f, footprint: f32) -> CloudMap {
  let dfix = normalize(rootToFixed(bi, pos - frame.bodies[bi].center.xyz));
  let lon = atan2(dfix.y, dfix.x);
  let uv = vec2f(lon / TWO_PI + 0.5, clamp(acos(clamp(dfix.z, -1.0, 1.0)) / PI, 0.0005, 0.9995));
  let texel = TWO_PI * frame.bodies[bi].center.w / atmo.noiseRot.w;
  // (One level above the footprint's own once the pixel is larger than the map's texels: the smallest
  // feature of the map is then two pixels across, not one. A one-pixel gap in a cloud system, seen through
  // a jittered ray, is a dot that flickers.)
  let lod = log2(max(2.0 * footprint / texel, 1.0));
  var m = vec2f(0.0);
  // (Where a pixel is a sizeable part of a texel, the bilinear interpolation of the map draws its lattice:
  // a threshold of an interpolated cover follows the diamonds and stair steps of the bilinear weights. There
  // the map is read through a cubic B-spline, which is smooth across texels.)
  let smoothW = smoothstep(0.12, 0.3, footprint / texel);
  if (smoothW < 1.0) { m = textureSampleLevel(atmoCoverageTex, linearRepeat, uv, lod).rg; }
  if (smoothW > 0.0) { m = mix(m, cloudMapSmooth(uv, lod), smoothW); }
  return CloudMap(m.x, m.y * 12750.0, uv, texel, lod);
}
/// The weather-scale noise at a point of the noise frame relative to the camera. (A level above the footprint's own: its cell
/// channel has creases along the cell walls, which a lookup at the pixel's own level draws as hairlines.)
fn cloudLargeNoise(q: vec3f, footprint: f32) -> vec4f {
  return textureSampleLevel(cloudBaseNoise, linearRepeat, (atmo.noiseLarge.xyz + q) * atmo.noiseLarge.w, log2(max(footprint * atmo.noiseLarge.w * 128.0, 1.0)) + 1.0);
}
/// How deep (m) the low layer is: as the map's cloud top allows, up to one and a half times its nominal depth.
fn cloudLowDepth(top: f32) -> f32 { return clamp(top - atmo.cloudShell.z, 0.25 * atmo.cloudLow.x, 1.5 * atmo.cloudLow.x); }

/// Cover of the low clouds that the map shows where it has a cover and a cloud top (m). Under high sheets that close they step back: both
/// together cover as much as the map says.
fn cloudLowCover(c: f32, top: f32) -> f32 {
  return c * atmo.cloudLow.w * (1.0 - 0.85 * smoothstep(0.45, 0.8, c) * sheetRoom(sheetHighLevel(top, top, 0.0), top));
}

/// The mean of the noise that makes the inside of an upper body of a cover.
fn cloudUpperFill(amount: f32) -> f32 { return mix(0.6, 0.88, smoothstep(0.4, 0.85, amount)); }

/// The upper body of a column: a sheet of the weather map, as an eye far above sees it, and below its top as deep as it is dense. Well
/// inside a system it comes down to the low clouds, which reach up to 'lowTop': the map goes from clear to covered within a texel, and
/// there a base that follows it is a wall.
fn cloudUpperAt(col: ptr<function, CloudColumn>, bi: u32, pos: vec3f, map: CloudMap, footprint: f32, lowTop: f32) {
  let sheet = sheetHighAt(sheetPlaceLevel(bi, pos, max(footprint, 150.0 * sheetScale())), frame.bodies[bi].center.w);
  let room = sheetRoom(sheet.top, map.top);
  var inside = map.c;
  if (room > 0.0 && map.c > atmo.cloudHigh2.x) { inside = min(map.c, textureSampleLevel(atmoCoverageTex, linearRepeat, map.uv, max(log2(CLOUD_DEEP_SPAN / map.texel), map.lod)).r); }
  let deep = smoothstep(atmo.cloudHigh2.x, atmo.cloudHigh2.y, inside) * room;
  (*col).upTop = sheet.top;
  (*col).amtUp = sheet.frac * mix(0.74, 1.0, smoothstep(0.7, 1.0, sheet.frac));
  (*col).upBase = max(mix(sheet.top - sheetThick(sheet.tau), lowTop - 300.0, deep), atmo.cloudShell.z + 200.0);
  let thick = sheet.top - (*col).upBase;
  (*col).extUp = sheet.tau / (cloudUpperFill((*col).amtUp) * max(thick, 200.0));
  (*col).relief = min(atmo.cloudLight.z * mix(0.6, 1.6, deep), 0.6 * thick);
}

/// What the coverage map and the large noise scales say about the column through a point. 'q' = the point
/// in the noise frame relative to the camera, 'footprint' = size of the pixel there (m), 'hLow' = the lowest
/// altitude (m) the caller will ask this column about: above every cloud top the map allows there, the
/// column is returned empty without the noise lookups (most steps of a ray through clear upper air).
fn cloudWeatherAt(bi: u32, pos: vec3f, q: vec3f, footprint: f32, hLow: f32) -> CloudColumn {
  let map = cloudMapAt(bi, pos, footprint);
  let c = map.c;
  let ct = map.top;
  let uv = map.uv;
  let zb = atmo.cloudShell.z;
  let zt = atmo.cloudShell.w;
  var col: CloudColumn;
  col.run = CLOUD_COLUMN_RUN / atmo.noiseMeso.w;
  col.mean = c;
  let lowDepth = cloudLowDepth(ct);
  col.depth = lowDepth;
  // (A sheet stands as high as the weather round it, and its relief over that: sheetHighLevel.)
  let wide = textureSampleLevel(atmoCoverageTex, linearRepeat, uv, max(map.lod, 3.0)).rg;
  col.upTop = clamp(max(max(ct, wide.y * 12750.0), mix(zb, zt, 0.25)) + 2.1 * atmo.cloudLight.z, zb + 600.0, zt);
  if (hLow >= col.upTop && hLow >= zb + lowDepth * 1.2) {
    col.dens = 1.0;
    col.upBase = col.upTop - 200.0;
    // (A ray may yet come down to clouds that were not looked up here: the column holds for about as far as it lies under the point.)
    col.run = min(col.run, max(hLow - col.upTop, 300.0));
    return col;
  }
  let large = cloudLargeNoise(q, footprint);
  // (The mesoscale lookup is warped by the weather-scale one: the outlines of its cells wander.)
  let mesoWarp = (vec3f(large.g, large.b, large.r) - 0.5) * (0.35 / atmo.noiseMeso.w);
  let meso = textureSampleLevel(cloudBaseNoise, linearRepeat, (atmo.noiseMeso.xyz + q + mesoWarp) * atmo.noiseMeso.w, log2(max(footprint * atmo.noiseMeso.w * 128.0, 1.0)));
  // Every modulation averages out to nothing once the pixel is as large as its features: it is faded to its
  // mean there instead of being sampled from the last few texels of a mip chain.
  let mesoKeep = 1.0 - smoothstep(0.03, 0.12, footprint * atmo.noiseMeso.w);
  let mesoFineKeep = 1.0 - smoothstep(0.008, 0.035, footprint * atmo.noiseMeso.w);
  let largeKeep = 1.0 - smoothstep(0.015, 0.07, footprint * atmo.noiseLarge.w);
  let cellKeep = 1.0 - smoothstep(0.008, 0.035, footprint * atmo.noiseLarge.w);
  let nLarge = mix(0.5, large.b, largeKeep);

  // Fair-weather fields where the infrared map is clear, placed by the weather-scale noise and broken into
  // cells and streets by its finer octaves.
  let fair = cloudFairWeather(large, c, footprint);
  let c0 = saturate(cloudLowCover(c, ct) + fair);
  // How high the low clouds reach here, for an upper body that comes down to them: cells of ten kilometres and of a few.
  let blend = 0.36 * mix(0.5, cloudCellBell(large.a), cellKeep) + 0.64 * mix(0.5, meso.r, mesoKeep);
  let fine = 0.6 * (mix(0.5, cloudCellBell(meso.a), mesoFineKeep) - 0.5) + 0.4 * (mix(0.5, meso.g, mesoKeep) - 0.5);
  let calm = mix(0.5, meso.b, mesoKeep);
  let lowTop = min(zb + lowDepth * min(mix(0.45, 1.0, c0) * (0.62 + 0.3 * calm + 0.46 * blend + 0.3 * fine), 1.2), zt);
  // Extinction of the low layer: fair-weather cumulus are dense whatever the map says; cloud the map
  // itself shows is as thin as its opacity is low. Both are mottled at the mesoscale.
  let thin = mix(mix(atmo.cloudLow3.x, 1.0, smoothstep(0.0, 0.6, c)), 1.0, saturate(fair / max(c0, 1e-4)));
  col.dens = thin * exp2(((mix(0.5, meso.g, mesoKeep) - 0.5) + (nLarge - 0.5) * 0.8) * 2.0 * atmo.cloudLow3.y);

  col.upTop = zb;
  col.upBase = zb;
  if (wide.x > 0.004) { cloudUpperAt(&col, bi, pos, map, footprint, lowTop); }
  col.mean = c0;
  col.cLow = c0;
  return col;
}

/// The lowest altitude (m) at which an upper body between two altitudes can hold cloud (its base hangs lower under the
/// thick parts of a shape).
fn cloudUpperFloor(base: f32, top: f32) -> f32 { return base - 200.0 - 0.33 * min(top - base, 1500.0); }
/// No low cloud is higher than this (m).
fn cloudLowCeiling() -> f32 { return atmo.cloudLow3.w; }
/// 1 under a low sun, where the shadow map is marched wider and has to be read wider.
fn cloudLowSun() -> f32 { return 1.0 - smoothstep(0.2, 0.45, atmo.shadowV.w); }
`;

const CLOUD_LAYERS_WGSL = /* wgsl */ `
/// No low cloud is higher than this (m) where the weather lets them grow to a depth. (Their tops lie well under it.)
fn cloudLowRoof(depth: f32) -> f32 { return min(atmo.cloudShell.z + 1.2 * depth + fieldBillowReach(1.0) * field.look.x, cloudLowCeiling()); }
/// The low clouds of a sample.
struct CloudLow { sigma: f32, frac: f32, layer: f32, flat: f32, gap: f32, height: f32, above: f32, below: f32, deep: f32, known: f32, crease: f32 }
fn cloudLowAt(col: CloudColumn, h: f32, q: vec3f, footprint: f32, fine: bool) -> CloudLow {
  var o: CloudLow;
  let thick = atmo.cloudLow.y * max(col.dens, atmo.cloudLow3.x);
  let z = h - atmo.cloudShell.z;
  let mean = mix(0.6, 0.25, field.look.z);   // of the water in a cloud, where its inside is not seen: a veil is thin at its edges
  o.gap = 1.0e6;
  o.height = 1.0e6;
  var a = 0.0;       // share of the pixel that single clouds cover, and how dense they are
  var sigmaA = 0.0;
  let wide = smoothstep(80.0, 250.0, footprint);
  if (col.near > 0.0) {
    let f = fieldBody(q, h, footprint, fine);
    let half = 0.5 * footprint * wide;
    o.deep = -f.d;
    o.crease = f.crease * (1.0 - wide);
    o.known = col.near * (1.0 - wide);
    // (An estimate, for waves bend the body on the way to it: half of it is safe, more where a missed edge is lost in the
    // pixel, and more everywhere where steps are dear.)
    o.gap = max(mix(0.5, 0.7, smoothstep(4.0, 14.0, footprint)) * select(1.0, 1.42, cloudCoarse()) * (f.clear - half), 0.0);
    if (f.d < half) {
      // (Where a cloud is a few pixels across, a pixel at its edge holds a part of it: by the outline in plan where it is seen
      // from above, for flat clouds are wider than they are deep; by its depth where the edge is its top.)
      let part = max(0.5 + f.inside / footprint, 0.5 - f.d / min(footprint, max(f.top, 150.0)));
      a = col.near * mix(step(f.d, 0.0), saturate(part), wide);
      // (Some of a cloud's parts are firm and others fray: not so far that a thin one is gone.)
      let frayed = max(14.0, min(64.0 * field.look.x, 0.25 * f.top) * f.fray);
      let skin = max(clamp(2.5 * footprint, frayed, max(0.25 * max(f.top, 100.0), frayed)), 0.6 * field.look.z * f.top);
      sigmaA = thick * mix(saturate(-f.d / skin) * (0.08 + 0.92 * fieldWater(f.z)), mean, wide);
      let under = fieldWaterBelow(max(f.z, 0.0));
      o.above = thick * max(fieldWaterBelow(f.top) - under, 0.0);
      o.below = thick * under;
    }
  }
  // The clouds that are not drawn one by one: fewer of them the higher, none at the very base.
  var b = 0.0;
  if (col.small > 0.003) {
    let up = z / max(col.smallTop, 1.0);
    if (up < 1.0) { b = min(col.small * smoothstep(0.0, 0.3, up) * (1.0 - up * up) / 0.9, 1.0); } else { o.height = z - col.smallTop; }
  }
  // (Among them the next cluster may be nearer than another weather: a short way only. Over them 'height' says how far it is free.)
  if (col.smallTop > 0.0 && o.height > 1.0e5) {
    let over = z - col.smallTop;
    if (over > 500.0 * field.look.x) { o.height = 1.5 * over; } else { o.gap = min(o.gap, min(0.33 * col.run, 1500.0 * field.look.x)); }
  }
  let sigmaB = mean * thick;
  o.frac = 1.0 - (1.0 - a) * (1.0 - b);
  if (sigmaA * a + sigmaB * b <= 0.0) { o.frac = 1.0; return o; }
  o.sigma = (sigmaA * a + sigmaB * b) / (a + b);
  o.layer = (a * wide + b) / (a + b);
  o.above = mix(o.above, sigmaB * max(col.smallTop - z, 0.0), b / (a + b));
  o.below = mix(o.below, sigmaB * z, b / (a + b));
  o.flat = max(0.5 * smoothstep(0.6, 1.0, col.mean), o.layer * mix(0.6, 1.0, smoothstep(1000.0, 3000.0, footprint)));
  return o;
}

/// The column through a point: what the weather says there (from the field's rings within their reach), and how the
/// low clouds of the place are drawn. 'q', 'footprint', 'hLow' as for cloudWeatherAt. 'whole' = false: only what tells
/// where cloud is, not how dense.
fn cloudColumnAt(bi: u32, pos: vec3f, q: vec3f, footprint: f32, hLow: f32, whole: bool) -> CloudColumn {
  let zb = atmo.cloudShell.z;
  let ceiling = cloudLowCeiling();
  let xy = fieldPlace(q, hLow);
  let near = fieldNear(xy, footprint);
  var col: CloudColumn;
  // (Where the rings end the two ways to the weather are blended: the rings hold it at the size of their texels.)
  let away = fieldAway(xy) / field.weather[${FIELD_WEATHER_RINGS - 1}].w;
  // (Nor do they know a place behind the horizon of their plane from the one before it, on a small body.)
  let direct = select(max(max(smoothstep(0.92, 1.0, away), smoothstep(1800.0, 2400.0, footprint)), smoothstep(0.6, 0.75, length(xy) / field.at.w)), 1.0, field.size.y < 0.5);
  if (direct > 0.0) { col = cloudWeatherAt(bi, pos, q, footprint, hLow); }
  if (direct < 1.0) {
    var ring: CloudColumn;
    ring.dens = 1.0;
    ring.mean = 1.0;
    ring.lowTop = ceiling;
    // (Further out the rings hold the weather more coarsely.)
    ring.run = CLOUD_COLUMN_RUN / atmo.noiseMeso.w * max(away * ${2 ** (FIELD_WEATHER_RINGS - 1)}.0, 1.0);
    let up = fieldWeatherAt(xy, 1u);
    ring.amtUp = up.x;
    ring.upBase = up.y * 1000.0;
    ring.upTop = up.z * 1000.0;
    ring.extUp = up.w * 0.01;
    if (direct == 0.0 && hLow >= ceiling && (ring.amtUp <= 0.0 || hLow >= ring.upTop)) {
      // (Beside a high sheet the light asks how much cloud lies under this place.)
      if (whole && hLow < ring.upTop) {
        let low = fieldWeatherAt(xy, 0u);
        ring.cLow = max(low.x, 0.01);
        ring.bulk = 600.0 * low.z;
      }
      return ring;
    }
    if (whole || direct > 0.0 || near < 0.999 || ring.amtUp > 0.0 || hLow > mix(zb, ceiling, 0.4) || fieldMissing(xy, 0.5 * footprint) > 0.001) {
      let low = fieldWeatherAt(xy, 0u);
      ring.mean = low.x;
      ring.dens = low.y;
      ring.depth = low.z * 1000.0;
      ring.relief = low.w * 1000.0;
    }
    if (direct > 0.0) { col = cloudColumnMix(ring, col, direct); } else { col = ring; }
  }
  if (hLow >= max(ceiling, col.upTop)) { return col; }
  let sheet = select(0.0, smoothstep(0.65, 0.9, col.mean), hLow < ceiling);
  if (whole && sheet > 0.0) {
    // A low overcast is thicker and thinner in soft patches of all sizes, by five to one: an even one is a blank sheet.
    // (Not a part of the weather: its rings are too coarse for the patches that an eye above them sees. Read a level
    // above the pixel's own, or the creases of the noise are hairlines; pushed, or they stand in rows along the equator; and
    // gone before the last mips, where a tile is one dot.)
    let place = (atmo.noiseLarge.xyz + q) * atmo.noiseLarge.w;
    let p = place + 0.17 * (textureSampleLevel(fieldWarp, linearRepeat, place, 0.0).rgb - 0.5);
    let lod = log2(max(footprint * atmo.noiseLarge.w * 128.0, 1e-9)) + 1.0;
    let broad = textureSampleLevel(cloudBaseNoise, linearRepeat, p * 4.0, max(lod + 2.0, 1.0));
    let small = textureSampleLevel(cloudBaseNoise, linearRepeat, p * 11.0 + 0.3, max(lod + 3.5, 1.0)).r;
    let pixel = footprint * atmo.noiseLarge.w;
    let patches = (0.4 * (broad.r - 0.5) + 0.25 * (broad.g - 0.5)) * (1.0 - smoothstep(0.0075, 0.03, pixel)) + 0.35 * (small - 0.5) * (1.0 - smoothstep(0.0027, 0.011, pixel));
    let mottle = 0.85 * exp2(5.0 * patches);
    col.dens *= mix(1.0, mottle, sheet);
  }
  col.near = near;
  col.cLow = max(col.mean, 0.01);   // (a cloud leans out over clear places: the field says where it ends)
  col.lowTop = select(ceiling, cloudLowRoof(col.depth), col.depth > 0.0);
  col.bulk = 0.6 * col.depth;
  if (hLow >= ceiling) { return col; }
  var missing = 1.0 - col.near;
  if (col.near > 0.0) { missing += col.near * fieldMissing(xy, 0.5 * footprint); }
  if (missing > 0.001) {
    // (As high as shares reach anywhere in this weather, with the most that 'tall' and 'grown' come to: over that nobody asks
    // for them.)
    let most = mix(min(1.75 * CLOUD_FILM_TOP * field.look.x, 1.2 * col.depth), 1.2 * col.depth, 1.0 - col.near);
    if (hLow > zb + most + 400.0 * field.look.x) {
      col.smallTop = most;
      if (col.near <= 0.0) { col.lowTop = min(zb + most, ceiling); }
      return col;
    }
    if (col.mean > 0.003) {
      // (Clouds that are shares come in clusters too.)
      let c = fieldClusters(q, col.mean, footprint, 3);
      // (Every ring draws the closed deck itself: what it misses are plumes.)
      let closed = 0.2 * smoothstep(0.7, 0.95, col.mean);
      let deck = min(fieldDeck(c.x) + closed, 1.0);
      let drawn = min(fieldDeck(c.z) + closed, 1.0);
      let single = clamp((c.x - drawn) / max(1.0 - drawn, 1e-3), 0.0, 0.98);
      col.small = 1.0 - pow(1.0 - single, missing + col.near - 1.0) * pow(max(1.0 - max(c.x, deck), 1e-6), 1.0 - col.near);
      // (Seen from above a layer ends a little under its top, as high as the cells that the rings draw.)
      let grown = mix(col.depth * clamp((0.35 + 0.65 * saturate(c.x)) * c.y, 0.25, 1.2), 1.25 * fieldDeckDepth(col.depth), min(deck / max(c.x, 1e-3), 1.0));
      col.smallTop = mix(min(CLOUD_FILM_TOP * field.look.x * c.y, grown), grown, 1.0 - col.near);
      col.cLow = mix(max(c.x, 0.005), col.cLow, col.near);   // (never none: the next cluster is not far)
      col.bulk = mix(col.smallTop, col.bulk, col.near);
      if (col.near <= 0.0) { col.lowTop = min(zb + col.smallTop, ceiling); }
    }
  }
  return col;
}

/// The column a share t of the way from column a to column b.
fn cloudColumnMix(a: CloudColumn, b: CloudColumn, t: f32) -> CloudColumn {
  var c: CloudColumn;
  c.cLow = mix(a.cLow, b.cLow, t);
  c.lowTop = mix(a.lowTop, b.lowTop, t);
  c.dens = mix(a.dens, b.dens, t);
  c.amtUp = mix(a.amtUp, b.amtUp, t);
  c.upBase = mix(a.upBase, b.upBase, t);
  c.upTop = mix(a.upTop, b.upTop, t);
  c.extUp = mix(a.extUp, b.extUp, t);
  c.relief = mix(a.relief, b.relief, t);
  c.mean = mix(a.mean, b.mean, t);
  c.run = min(a.run, b.run);
  c.bulk = mix(a.bulk, b.bulk, t);
  c.depth = mix(a.depth, b.depth, t);
  c.near = min(a.near, b.near);
  c.small = mix(a.small, b.small, t);
  c.smallTop = mix(a.smallTop, b.smallTop, t);
  return c;
}

/// The upper body at a point before its top and its base are cut: banks and towers of several kilometres. x = how far
/// the noise stands over its threshold, y = the noise, z = how much of it the pixel no longer shows, w = its fine cells.
fn cloudUpperShape(col: CloudColumn, h: f32, q: vec3f, footprint: f32) -> vec4f {
  // (The wind grows with the height: shapes lean to the east of where they are; at a pole there is none.)
  let over = fieldUp(q, h);
  let p = (atmo.noiseHigh.xyz + q - vec3f(-over.y, over.x, 0.0) * (atmo.cloudWind.x * (h - atmo.cloudShell.z))) * atmo.noiseHigh.w;
  // The level of the pixel footprint, half a level up: the smallest features kept are a pixel and a half
  // across. (Of the pixel alone: a march coarser than the shapes is dithered and accumulated, not blurred.)
  let lod = log2(max(footprint * atmo.noiseHigh.w * 180.0, 1.0));
  let n = textureSampleLevel(cloudBaseNoise, linearRepeat, p + vec3f(0.37, 0.11, 0.73), lod);
  let keep = cloudNoiseKeep(lod);
  let shape = mix(0.5, n.r, keep);
  return vec4f(shape - (1.0 - 1.35 * col.amtUp), shape, mix(1.0, cloudNoiseFade(lod), keep), n.a);
}
/// The share of a ray that the clouds of a sample cover on a way of that length over the ground. One longer than the clusters
/// of a field are wide meets more than one of them; two at most: a ray that grazes their tops is not in them all the way.
/// (Never less than the sample's own: a closed deck stays closed.)
fn cloudShareOnWay(den: CloudDensity, near: f32, way: f32) -> f32 {
  return max(den.frac, 1.0 - pow(1.0 - min(den.frac, 0.98), mix(1.0, clamp(way / (600.0 * field.look.x), 1.0, 2.0), (1.0 - near) * den.layer)));
}
/// Where a smoothstep from 0 to 1 has the value y.
fn cloudUnstep(y: f32) -> f32 { return 0.5 - sin(asin(1.0 - 2.0 * saturate(y)) / 3.0); }
/// Over how much of the noise an edge of the upper body is spread where a part of it is blurred away.
fn cloudUpperSpread(faded: f32) -> f32 { return sqrt(max(1.0 - (1.0 - faded) * (1.0 - faded), 0.0)); }
/// How high (m) the upper body reaches at a place of that shape: where the noise meets the smoothstep that cuts its top,
/// at the outer end of the spread. (In its middle the light would come through half of the top, and a deck be grey there.)
fn cloudUpperTop(col: CloudColumn, upper: vec4f) -> f32 {
  return col.upTop - max(col.relief, 1.0) * (1.0 - cloudUnstep((upper.x + 0.5 * cloudUpperSpread(upper.z)) / 1.35)) * (1.0 - upper.z);
}
/// How much (m) its base hangs lower under the thick parts of a shape and rises under its edges, by up to a third of the
/// body's depth: a bank seen from the side has an underside, not a ruled line. 'n' = the noise.
fn cloudUpperLift(col: CloudColumn, n: f32, faded: f32) -> f32 {
  return (0.5 - n) * 0.66 * min(col.upTop - col.upBase, 1500.0) * (1.0 - faded);
}

/// Density at altitude h of a column. 'q' = the point in the noise frame, 'footprint' = size of what the
/// sample stands for (m). 'fine': with the billows of less than a hundred metres.
fn cloudDensityAt(col: CloudColumn, h: f32, q: vec3f, footprint: f32, fine: bool) -> CloudDensity {
  var out: CloudDensity;
  out.sigma = 0.0;
  out.frac = 1.0;
  out.above = 0.0;
  out.below = 0.0;
  out.rest = 0.0;
  out.beneath = vec2f(0.0);
  out.layer = 0.0;
  out.flat = 0.0;
  out.gap = 0.0;
  out.height = 1.0e6;
  out.deep = -1.0e3;
  out.known = 1.0;
  out.gauged = 1.0;
  out.crease = 0.0;
  let zb = atmo.cloudShell.z;
  // (Under their base single clouds still say how far off they are: the light takes the slope of a surface from there too.)
  if ((h <= zb && col.near <= 0.0) || h >= atmo.cloudShell.w) { return out; }
  let upFloor = cloudUpperFloor(col.upBase, col.upTop);
  let inLow = h < col.lowTop && col.cLow > 0.004;
  let inUp = col.amtUp > 0.0 && h > upFloor && h < col.upTop;
  // (No low cloud reaches out of its shell, and that is marched by itself.)
  // (A ray goes 'height' / (its slope + 0.5): a steep one down to what the weather allows and a little into it, for the tops
  // lie well under that; a level one three times as far as it is over it, for high tops stand well inside a system.)
  if (col.cLow > 0.004 && !inLow && h < cloudLowCeiling()) { out.height = select(h - col.lowTop, 1.5 * (h - col.lowTop) + 100.0 * field.look.x, col.near > 0.0); }
  if (col.amtUp > 0.0 && !inUp) { out.height = min(out.height, select(upFloor - h, h - col.upTop, h >= col.upTop)); }
  out.gap = 1.0e6;
  if (!(inLow || inUp)) { return out; }

  var sigmaLow = 0.0;
  var fracLow = 1.0;
  var layerLow = 0.0;
  var flatLow = 0.0;
  var knownLow = 0.0;
  var creaseLow = 0.0;
  if (inLow) {
    let c = cloudLowAt(col, h, q, footprint, fine);
    out.gap = c.gap;
    out.height = min(out.height, c.height);
    if (col.near > 0.0) { out.deep = c.deep; }
    if (h <= zb) { return out; }
    sigmaLow = c.sigma;
    fracLow = c.frac;
    layerLow = c.layer;
    flatLow = c.flat;
    out.above = c.above;
    out.below = c.below;
    out.rest = c.below;
    knownLow = c.known;
    creaseLow = c.crease;
  }
  var sigmaUp = 0.0;
  var fracUp = 1.0;
  var layerUp = 1.0;
  var flatUp = 1.0;
  var hard = 0.0;
  var creaseUp = 0.0;
  if (inUp) {
    let upper = cloudUpperShape(col, h, q, footprint);
    let n2 = upper.y;
    let fade2 = upper.z;
    let relief = max(col.relief, 1.0);
    let gT = 1.0 - smoothstep(col.upTop - relief, col.upTop, h);
    let baseLift = cloudUpperLift(col, n2, fade2);
    let gB = smoothstep(col.upBase - 200.0, col.upBase + 200.0, h - baseLift);
    let gU = gT * gB;
    var eU = upper.x;
    // A towering body has a surface, with the billows of the low clouds on it; a sheet has none.
    hard = smoothstep(0.8, 1.4, col.relief / max(atmo.cloudLight.z, 1.0)) * (1.0 - fade2) * (1.0 - smoothstep(80.0, 250.0, footprint));
    var clear = 0.0;   // about how far (m) the point lies from what such a body may reach
    // How fast (1 / m) the noise's margin over its threshold grows inwards: across the tile, and through top and base.
    let up = saturate((col.upTop - h) / relief);
    let down = saturate((h - baseLift - col.upBase + 200.0) / 400.0);
    let steep = atmo.noiseHigh.w / CLOUD_NOISE_REACH + 8.1 * (up * (1.0 - up) * gB / relief + down * (1.0 - down) * gT / 400.0);
    if (hard > 0.0) {
      let d = (1.35 * (1.0 - gU) - eU) / steep;
      clear = d - fieldBillowOften(1.0) * field.look.x;
      if (abs(d) < fieldBillowReach(1.0) * field.look.x) {
        let warp = textureSampleLevel(fieldWarp, linearRepeat, (field.eye.xyz + q) / (${WARP_TILE}.0 * field.look.x), 0.0);
        let b = fieldBillows(q, 344.0 * (warp.yzx - 0.5), 0.7 + 0.6 * smoothstep(0.3, 0.7, warp.a), 1.0, footprint / field.look.x, d / field.look.x, 1.0, 0.0, fine);
        eU += hard * b.x * field.look.x * steep;
        clear = (1.35 * (1.0 - gU) - eU) / steep;
        creaseUp = b.y * hard;
      }
    }
    let spread2 = cloudUpperSpread(fade2);
    let cut = 1.35 * (1.0 - mix(gU, step(col.upBase, h), fade2));
    fracUp = saturate((eU - cut) / (spread2 + 1e-3) + 0.5);
    // How far it is clear. As far as the noise needs to rise to its threshold. And over or under a cloud, where it must
    // rise by so much more for the cloud to reach this height: within the way it needs for most of that, no top is higher
    // and no base lower than they are where it has risen by as much. (A veil is far thinner than its patches are wide.)
    let runNoise = CLOUD_NOISE_RUN / atmo.noiseHigh.w;
    let rise = 0.7 * max(cut - upper.x - 0.5 * spread2, 0.0);
    let risen = upper + vec4f(rise, rise, 0.0, 0.0);
    let floorUp = col.upBase + (400.0 * cloudUnstep(1.0 - risen.x / 1.35) - 200.0) * (1.0 - fade2) + cloudUpperLift(col, risen.y, fade2);
    let run = max(max(-upper.x - 0.5 * spread2, 0.0) * runNoise, min(rise * runNoise, max(h - cloudUpperTop(col, risen), floorUp - h)));
    out.gap = min(out.gap, max(mix(run, 0.6 * clear, hard), 0.0));
    // (A cloud with a surface that stands in a veil is lit by its own.)
    if (sigmaLow <= 0.0 || hard > 0.0) { out.deep = max(out.deep, (eU - 1.35 * (1.0 - gU)) / max(steep, 1e-6)); }
    if (fracUp > 0.0) {
      var x = eU - 1.35 * (1.0 - gU);
      // Erosion by the fine Worley octaves of the shape lookup (fibres and lumps of a few hundred metres), faded with
      // the footprint.
      // (Weaker in a thin sheet: holes punched into a translucent veil are a stipple, not fibres.)
      let kU = 0.5 * atmo.cloudLow2.z * (1.0 - fade2) * (1.0 - smoothstep(atmo.cloudLow2.w, 4.0 * atmo.cloudLow2.w, footprint)) * mix(0.25, 1.0, smoothstep(0.3, 0.9, col.amtUp)) * (1.0 - hard);
      x -= kU * (cloudCellBell(upper.w) - 0.5) * 2.0 * (1.0 - 0.6 * saturate(x / 0.3));
      let softU = mix(2.5 * atmo.cloudLow.z, clamp(2.5 * footprint, 14.0, 200.0) * steep, hard);
      let shape = saturate(x / softU) * (0.35 + 0.65 * saturate(x / 0.3));
      let fill = col.extUp * cloudUpperFill(col.amtUp);
      sigmaUp = mix(col.extUp * shape, fill, fade2);
      out.rest += fill * max(h - col.upBase, 0.0);
      out.beneath = vec2f(saturate(col.cLow), atmo.cloudLow.y * col.dens * 0.3 * col.bulk);
      out.above += fill * col.amtUp * max(col.upTop - 0.5 * relief - h, 0.0);
      out.below += fill * col.amtUp * max(h - col.upBase, 0.0) + out.beneath.x * out.beneath.y;
      // (What a pixel no longer resolves is lit as a level layer, long before the shapes of a few kilometres are gone.)
      layerUp = max(fade2, smoothstep(20.0, 220.0, footprint));
      flatUp = mix(saturate(1.0 - relief / 900.0), 1.0, layerUp);
    }
  } else if (col.amtUp > 0.0 && h < col.upBase) {
    // Under the upper body: it is part of what lies above.
    out.above += col.extUp * cloudUpperFill(col.amtUp) * col.amtUp * (col.upTop - col.upBase);
  }
  let sl = sigmaLow * step(1e-6, fracLow);
  let su = sigmaUp * step(1e-6, fracUp);
  out.sigma = sl + su;
  if (out.sigma > 0.0) {
    out.frac = max((sl * fracLow + su * fracUp) / out.sigma, 1e-6);
    out.layer = (sl * layerLow + su * layerUp) / out.sigma;
    out.flat = (sl * flatLow + su * flatUp) / out.sigma;
    out.known = (sl * knownLow + su * hard) / out.sigma;
    out.gauged = (sl * knownLow + su * (1.0 - layerUp)) / out.sigma;
    out.crease = (sl * creaseLow + su * creaseUp) / out.sigma;
  }
  return out;
}

/// The parts of a camera ray inside the cloud shell, in order of distance, each as (start, end) in metres
/// from the start of the ray's path in the atmosphere, with its kind: 1 = the low shell (from the bottom of
/// the layer to the highest top a low cloud can have: where cumulus live, marched finely), 2 = the shell
/// above it (the upper body: larger shapes, marched coarsely), 0 = none.
struct CloudSpans {
  span: array<vec2f, 4>,
  kind: array<i32, 4>,
}

fn cloudSpans(ray: AtmoRay) -> CloudSpans {
  var s: CloudSpans;
  for (var i = 0; i < 4; i++) {
    s.span[i] = vec2f(0.0, -1.0);
    s.kind[i] = 0;
  }
  let r0 = ray.r;
  let h0 = ray.h;
  let mu = ray.mu;
  let zb = atmo.cloudShell.z;
  let zt = atmo.cloudShell.w;
  let zm = cloudLowCeiling();
  let top = atmoRaySphere(r0, h0 - zt, mu, atmo.cloudShell.y);
  if (top.y <= top.x || top.y <= 0.0) { return s; }
  let mid = atmoRaySphere(r0, h0 - zm, mu, atmo.cloudShell.x + (zm - zb));
  if (mid.y <= mid.x || mid.y <= 0.0) {
    s.span[0] = vec2f(max(top.x, 0.0), top.y);
    s.kind[0] = 2;
    return s;
  }
  s.span[0] = vec2f(max(top.x, 0.0), max(mid.x, 0.0));
  s.kind[0] = 2;
  let bot = atmoRaySphere(r0, h0 - zb, mu, atmo.cloudShell.x);
  if (bot.y <= bot.x || bot.y <= 0.0) {
    s.span[1] = vec2f(max(mid.x, 0.0), mid.y);
    s.kind[1] = 1;
  } else {
    s.span[1] = vec2f(max(mid.x, 0.0), max(bot.x, 0.0));
    s.kind[1] = 1;
    s.span[2] = vec2f(max(bot.y, 0.0), mid.y);
    s.kind[2] = 1;
  }
  s.span[3] = vec2f(mid.y, top.y);
  s.kind[3] = 2;
  return s;
}

/// Cloudy part of a footprint under maximum overlap: 'cover' = largest fraction met so far, 'T' =
/// mean transmittance of that part.
struct CloudStack {
  cover: f32,
  T: f32,
}

/// Irradiance (rgb, lux) on a level surface of the cloud body 'bi' (local vertical 'up') from what lights
/// its night: the airglow layers overhead, and the light of the other bodies (a moon), which the render core
/// hands to every receiver body as its planetshine lights, by its beams and by the sky ('star' = the star's own sky at the
/// radius r). A thin emitting shell of zenith luminance L0 has
/// the radiance L0 / cos(zenith angle) towards its horizon: 2 pi L0 over the hemisphere. (L0 of a layer = its
/// peak emission per metre x sigma sqrt(2 pi).)
fn cloudNightIrradiance(trans: texture_2d_array<f32>, sky: texture_2d_array<f32>, bi: u32, up: vec3f, r: f32, star: vec3f) -> vec3f {
  var geo = atmo.airglow0;
  var c0 = atmo.airglow0C0.rgb;
  var c1 = atmo.airglow0C1.rgb;
  if (atmo.bodies.y == atmo.bodies.z && atmo.bodies.x != atmo.bodies.z) {
    geo = atmo.airglow1;
    c0 = atmo.airglow1C0.rgb;
    c1 = atmo.airglow1C1.rgb;
  }
  let glow = (c0 * max(geo.y, 0.0) + c1 * max(geo.w, 0.0)) * (TWO_PI * 2.5066283);
  return glow + shineOnLevel(trans, bi, r, up, star) + skyShineIrradiance(sky, bi, r, up, star).e;
}

/// One march step through a layer of fraction 'frac' whose cloudy part has step transmittance 'seg'.
fn cloudStackStep(st: ptr<function, CloudStack>, frac: f32, seg: f32) {
  if (frac > (*st).cover) {
    // More of the footprint becomes cloud: the newcomers arrive untouched.
    (*st).T = ((*st).cover * (*st).T + (frac - (*st).cover)) / frac;
    (*st).cover = frac;
  }
  let share = frac / max((*st).cover, 1e-6);
  (*st).T *= 1.0 - share * (1.0 - seg);
}
`;

/**
 * A level of quality whose steps are at least half as long again: it also lights clouds with fewer samples and goes by
 * distances that are only likely. `coarse` = of a pipeline for such levels alone, or for the others alone: what it does not
 * do takes no registers from it then.
 */
const cloudCoarseWgsl = (coarse?: boolean): string => `fn cloudCoarse() -> bool { return ${coarse ?? 'atmo.cloudLow3.z > 1.5'}; }`;
const cloudHeader = (coarse?: boolean): string => /* wgsl */ `
#include "atmosphere_model"
${ATMO_UNIFORM_WGSL}
@group(1) @binding(0) var<uniform> atmo: AtmoU;
@group(1) @binding(1) var atmoCoverageTex: texture_2d<f32>;
@group(1) @binding(2) var cloudBaseNoise: texture_3d<f32>;
@group(1) @binding(9) var atmoCoverageWide: texture_2d<f32>;
@group(1) @binding(10) var<uniform> field: CloudFieldU;
@group(1) @binding(11) var fieldColumns: texture_2d_array<f32>;
@group(1) @binding(12) var fieldWeather: texture_2d_array<f32>;
@group(1) @binding(13) var fieldBillow: texture_3d<f32>;
@group(1) @binding(14) var fieldWarp: texture_3d<f32>;
@group(1) @binding(15) var windTile: texture_2d<f32>;
@group(1) @binding(16) var sheetSampler: sampler;
@group(1) @binding(17) var puffTile: texture_2d<f32>;
${CLOUD_FIELD_UNIFORM_WGSL}
${CLOUD_FIELD_FRAME_WGSL}
#include "atmosphere_cloud_density"
${cloudCoarseWgsl(coarse)}
${CLOUD_FIELD_WEATHER_WGSL}
${CLOUD_FIELD_CLUSTERS_WGSL}
${CLOUD_FIELD_BODY_WGSL}
${CLOUD_LAYERS_WGSL}
${CLOUD_SHEETS_WGSL}
`;

/** The passes that fill the field of the low clouds (cloudField.ts). Group 1: 0 = AtmoU, 1 = the coverage map, 2 = the shape noise, 9 = the wide coverage, 15, 16 = the tile of the sheets and its sampler. */
export const CLOUD_FIELD_MODULES = ((): Record<'weather' | 'plumes' | 'columns', string> => {
  const head = /* wgsl */ `
#include "atmosphere_model"
${ATMO_UNIFORM_WGSL}
@group(1) @binding(0) var<uniform> atmo: AtmoU;
@group(1) @binding(1) var atmoCoverageTex: texture_2d<f32>;
@group(1) @binding(2) var cloudBaseNoise: texture_3d<f32>;
@group(1) @binding(9) var atmoCoverageWide: texture_2d<f32>;
@group(1) @binding(15) var windTile: texture_2d<f32>;
@group(1) @binding(16) var sheetSampler: sampler;
${CLOUD_FIELD_UNIFORM_WGSL}
${CLOUD_FIELD_FRAME_WGSL}
#include "atmosphere_cloud_density"
`;
  const compute = `#include "frame"\n${head}`;
  return { weather: compute + CLOUD_FIELD_WEATHER_CS_WGSL, plumes: compute + CLOUD_FIELD_PLUMES_CS_WGSL, columns: head + CLOUD_FIELD_COLUMNS_FS_WGSL };
})();

/** The march of a cloud ray through what is near, and its light. */
const cloudNearWgsl = (coarse: boolean): string => /* wgsl */ `
@group(1) @binding(6) var atmoShadowTex: texture_2d<f32>;
#include "atmosphere_cloud_shadow"
// Cumulative fractions of the sun reach at which the six cone samples end.
const CLOUD_CONE = array<f32, 6>(0.02, 0.06, 0.14, 0.3, 0.6, 1.0);
// The same for the three samples away from the sun.
const CLOUD_AWAY = array<f32, 3>(0.05, 0.2, 0.6);

/// Optical depth of a way of 'ds' metres past a sample of which only its density speaks. (Through a field that covers a
/// fraction of the footprint the beam passes between the clouds: the mean transmittance, not that of the mean density.)
fn cloudTauPast(at: CloudDensity, ds: f32) -> f32 { return -log(max(1.0 - at.frac * (1.0 - exp(-at.sigma * ds)), 1e-6)); }
/// ... and of a way of 'len' metres between two samples of which it is known how deep each lies in its cloud: as much of it
/// is inside as the two depths say. (Counted whole or not at all, a way draws a contour where its sample leaves the cloud.)
fn cloudTauBetween(a: CloudDensity, b: CloudDensity, len: f32) -> f32 {
  let deeper = max(a.deep, b.deep);
  return max(a.sigma, b.sigma) * len * saturate(deeper / max(deeper - min(a.deep, b.deep), 1e-3));
}
/// ... and of the 'len' metres after the last of them: no more than twice as far as the last lies deep.
fn cloudTauAfter(last: CloudDensity, len: f32) -> f32 { return last.gauged * last.sigma * min(len, 2.0 * max(last.deep, 0.0)); }
/// How finely the light's samples see what lies 'ds' metres apart: not finer than those ways need, nor so coarsely that
/// a cloud has no surface any more.
fn cloudLightFootprint(footprint: f32, ds: f32) -> f32 { return max(footprint, min(0.3 * ds, 80.0)); }
/// A stretch of cloud along the ray that is lit as one.
struct CloudLit {
  w: f32,       // opacity that it adds to the pixel
  posW: f32,    // weight behind the sums below (all of w, but for what is lit with a stretch it does not touch)
  s: f32,       // sums, weighted by it: the distance,
  look: vec4f,  // and layer, flat, above, below of CloudDensity
  x: f32,       // optical depth along the ray
}

/// Radiance per unit of opacity of the cloud around distance s of the ray (from where it enters the
/// atmosphere), 'x' = optical depth of the stretch of cloud it stands for, 'look' = layer, flat, above, below
/// of CloudDensity there, 'phase' = the three octaves of the phase function, 'minor' = it is a small part of the pixel.
fn cloudLight(bi: u32, ray: AtmoRay, d: vec3f, s: f32, x: f32, look: vec4f, phase: vec3f, pixelAngle: f32, minor: bool) -> vec3f {
  let rb = frame.bodies[bi].center.w;
  let rt = frame.bodies[bi].prevCenter.w;
  let sunDir = frame.bodies[bi].sunDir.xyz;
  let sunNoise = cloudNoiseVec(bi, sunDir);
  let cosTheta = dot(d, sunDir);
  let layerIndex = i32(frame.bodies[bi].fixedX.w);
  let gain = atmo.cloudDeep.z;
  let kd = atmo.cloudLight.y;
  let layer = look.x;
  let flat = look.y;
  let above = look.z;
  let below = look.w;
  let seg = exp(-x);
  let hl = atmoRayAltitude(ray, s);
  let posL = d * (ray.t0 + s);
  let ql = cloudNoiseVec(bi, posL);
  let footprint = (ray.t0 + s) * pixelAngle;
  let col = cloudColumnAt(bi, posL, ql, footprint, hl, true);
  let up = normalize(posL - frame.bodies[bi].center.xyz);
  let r = rb + hl;
  let muS = dot(up, sunDir);
  var J = vec3f(0.0);
  // The slope of the cloud at the sample: how far it lies under the surface (where that is not known: the density) at
  // three more points, along the sun and in two directions across it.
  var grad = vec3f(0.0);
  var gl = 0.0;
  var facing = 0.0;   // how well the slope is known, for the sun (0 inside a uniform core)
  var open = 0.0;     // ... for the light from the sky and the ground
  var level = 0.0;    // the vertical part of the normal
  var furrow = 0.0;
  var across = cross(sunDir, up);
  if (dot(across, across) < 1e-6) { across = cross(sunDir, vec3f(0.0, 0.0, 1.0)); }
  across = normalize(across);
  let third = cross(sunDir, across);
  let dq = max(1.5 * footprint, mix(90.0, 45.0, col.near));
  var d0: CloudDensity;
  var dS: CloudDensity;
  if (layer < 0.98) {
    // (Of the shapes, over tens of metres: the slope of a billow - the heads of a cumulus have a lit and a
    // shaded side each - not of every wisp on it. The wisps are shaded by the cone samples.)
    let fq = max(footprint, 0.5 * dq);
    d0 = cloudDensityAt(col, hl, ql, fq, true);
    dS = cloudDensityAt(col, hl + muS * dq, ql + sunNoise * dq, fq, true);
    // (A coarse level knows the slope towards the sun alone.)
    var dA = d0;
    var dT = d0;
    if (!cloudCoarse()) {
      dA = cloudDensityAt(col, hl + dot(across, up) * dq, ql + cloudNoiseVec(bi, across) * dq, fq, true);
      dT = cloudDensityAt(col, hl + dot(third, up) * dq, ql + cloudNoiseVec(bi, third) * dq, fq, true);
    }
    let s0 = d0.sigma * d0.frac;
    grad = vec3f(dS.sigma * dS.frac - s0, dA.sigma * dA.frac - s0, dT.sigma * dT.frac - s0);
    let gs = length(grad);
    // (A density that is full a step under the skin has no slope: the surface has.)
    let own = d0.known * dS.known * dA.known * dT.known;
    grad = mix(grad / max(gs, 1e-9), clamp(vec3f(dS.deep - d0.deep, dA.deep - d0.deep, dT.deep - d0.deep) / dq, vec3f(-1.5), vec3f(1.5)), own);
    gl = length(grad);
    let skin = max(d0.deep, 0.0);
    facing = mix(0.6 * saturate(gs / (0.25 * s0 + 1e-7)), 0.85 * saturate(gl * 1.5) * exp(-skin / 150.0), own) * (1.0 - layer);
    open = own * saturate(gl * 1.5) * exp(-skin / 120.0) * (1.0 - layer);
    level = -(grad.x * muS + grad.y * dot(across, up) + grad.z * dot(third, up)) / max(gl, 1e-9);
    furrow = d0.crease * open;
  }
    let seen = atmoSunVisibility(posL, sunDir, bi);
    let vis = seen.x;
    if (vis > 0.0) {
      // Optical depth towards the sun: six cone samples, then the far term. The column at the far part
      // of the cone is read once and the columns in between are taken as the mix of the two: the cloud
      // tops around are not those of the sample's column (a taller cell towards the sun shades a lower one).
      let reach = max(atmo.cloudPhase.w, footprint * 3.0);
      let cFar = 0.6 * reach;
      let qFar = 2.0 * r * muS * cFar + cFar * cFar;
      let colSun = cloudColumnAt(bi, posL + sunDir * cFar, ql + sunNoise * cFar, max(footprint, 0.1 * reach), min(hl, hl + qFar / (sqrt(max(r * r + qFar, 1.0)) + r)), true);
      var tau = 0.0;
      var cPrev = 0.0;
      var last = d0;     // the sample before
      var cLast = 0.0;   // and where it lies
      if (layer < 0.98) {
        // (Two samples of the slope lie on this way: they speak for the first part of it. The first for no more than lies
        // over it: from far away that part is hundreds of metres long, and a deck lit just under its top would be grey.)
        tau = -log(max((1.0 - d0.frac * (1.0 - exp(-min(0.5 * dq * d0.sigma, (above + 0.2) / max(muS, 0.1))))) * (1.0 - dS.frac * (1.0 - exp(-0.5 * dq * dS.sigma))), 1e-6));
        cPrev = dq;
        last = dS;
        cLast = dq;
      }
      // (A layer - a deck or a field too far away for its shapes - has no billows for the near samples to
      // see: three samples over the same reach. So has a level of quality with steps half as long again, and what is a
      // small part of its pixel.)
      let coneStride = select(1, 2, layer > 0.98 || minor || cloudCoarse());
      for (var j = coneStride - 1; j < 6; j += coneStride) {
        let cNext = reach * CLOUD_CONE[j];
        if (cNext < 1.7 * cPrev && j < 5) { continue; }
        let cm = 0.5 * (cPrev + cNext);
        let qq = 2.0 * r * muS * cm + cm * cm;
        let hj = hl + qq / (sqrt(max(r * r + qq, 1.0)) + r);
        let ds = cNext - cPrev;
        // (The near samples see the billows the eye sees: what shades one side of a bump and not the other.)
        let dj = cloudDensityAt(cloudColumnMix(col, colSun, saturate(cm / cFar)), hj, ql + sunNoise * cm, cloudLightFootprint(footprint, ds), j < 3);
        tau += mix(cloudTauPast(dj, ds), cloudTauBetween(last, dj, cm - cLast), last.gauged * dj.gauged);
        cPrev = cNext;
        last = dj;
        cLast = cm;
      }
      tau += cloudTauAfter(last, cPrev - cLast);
      // And away from the sun, three samples: how much cloud lies behind the point (below it under a high
      // sun, beside it under a low one).
      var tauAway = 0.0;
      var aPrev = 0.0;
      last = d0;
      cLast = 0.0;
      let awayCount = select(3, 0, layer > 0.98);
      for (var j = 0; j < awayCount; j += coneStride) {
        let aNext = reach * CLOUD_AWAY[j];
        let am = 0.5 * (aPrev + aNext);
        let qq = am * am - 2.0 * r * muS * am;
        let hj = hl + qq / (sqrt(max(r * r + qq, 1.0)) + r);
        let dj = cloudDensityAt(col, hj, ql - sunNoise * am, cloudLightFootprint(footprint, aNext - aPrev), false);
        tauAway += mix(cloudTauPast(dj, aNext - aPrev), cloudTauBetween(last, dj, am - cLast), last.gauged * dj.gauged);
        aPrev = aNext;
        last = dj;
        cLast = am;
      }
      tauAway += cloudTauAfter(last, aPrev - cLast);
      // Beyond the reach: radius of the end point from the same stable form.
      let qe = 2.0 * r * muS * reach + reach * reach;
      let endR = r + qe / (sqrt(max(r * r + qe, 1.0)) + r);
      let endPos = posL + sunDir * reach;
      // (Read blurred, more so where a texel of the map is drawn out along the ground: the shadow of one
      // cloud on another is a gradient, not the map's lattice.)
      // (And another level under a low sun, where the map itself is marched that much wider.)
      tau += atmoCloudTauAt(endPos, bi, normalize(endPos - frame.bodies[bi].center.xyz), endR, muS, 1.0 + 0.5 * clamp(atmo.shadowFilter.w - 1.0, 0.0, 3.0) + cloudLowSun());
      let e = frame.sunIlluminance.rgb * atmosphereSunTransmittance(transLut, bi, r, muS) * vis;
      // The slope gives the cosine at which the sunlight meets the cloud's surface there (cosS: the flux on a
      // top under a low sun is small, on a flank that faces it full) and the cosine at which the eye looks at
      // it (cosV). Where the cloud is not
      // resolved into shapes it is a level layer: the vertical stands in for the normal.
      let mu0 = saturate(muS);
      let muV = saturate(-dot(d, up));
      // (A level layer is not quite level: its tops rise and fall from one column to the next. The slope
      // of the cloud mass towards the sun tilts the normal: the relief of a deck or of an unresolved field
      // seen from above.)
      let massHere = saturate(col.cLow) * col.bulk + col.amtUp * (col.upTop - atmo.cloudShell.z - col.bulk);
      let massSun = saturate(colSun.cLow) * colSun.bulk + colSun.amtUp * (colSun.upTop - atmo.cloudShell.z - colSun.bulk);
      let slope = clamp((massSun - massHere) / cFar, -1.5, 1.5);
      var cosS = saturate((mu0 - slope * sqrt(max(1.0 - mu0 * mu0, 0.0))) / sqrt(1.0 + slope * slope));
      var cosV = muV;
      if (layer < 0.98) {
        // (Outward normal = against the gradient; its components are along the sun, across, third.)
        let nSun = -grad.x / max(gl, 1e-9);
        let nView = -(grad.x * dot(sunDir, -d) + grad.y * dot(across, -d) + grad.z * dot(third, -d)) / max(gl, 1e-9);
        // (Wrapped: light diffuses round a billow; its terminator is a gradient, not an edge.)
        cosS = mix(cosS, saturate((nSun + 0.25) / 1.25), facing);
        cosV = mix(muV, saturate(nView), facing);
      }
      // The beam at the sample. On a surface that faces both the sun and the eye the lit skin is far
      // thinner than a step when the sun meets it at a low angle (its depth is cosS mean free paths):
      // there the mean of the beam over the step's opacity is taken in closed form (the single-scattering
      // integral of a slab, 1 / (1 + r) for a deep step, r = optical depth towards the sun gained per
      // unit towards the eye), times what the relief and other clouds add to the surface's own depth.
      // (Not on a surface that the wrapped cosine alone lights: the beam comes to it through the cloud.)
      let slab = step(1e-3, cosS) * step(1e-3, cosV) * max(layer, facing * smoothstep(0.0, 0.33, cosS));
      let rs = clamp(cosV / max(cosS, 1e-3), 0.0, 200.0);
      let extra = max(tau - 1.3 * x * cloudMeanDepth(x) * rs - 0.5, 0.0);
      var lowOrders = 0.0;
      var bk = 1.0;
      for (var j = 0; j < 3; j++) {
        let rj = rs * bk;
        let closed = (1.0 - exp(-(1.0 + rj) * x)) / ((1.0 + rj) * max(1.0 - seg, 1e-4)) * exp(-extra * bk);
        lowOrders += phase[j] * mix(exp(-tau * bk), closed, slab);
        bk *= gain;
      }
      // High orders: the two-stream field (see the header). The flux that feeds it is the sun's times the
      // cosine at the surface near the sample; deep inside, or where the surface faces away, it is the
      // flux on the boundary at large: the sun's zenith cosine for a level layer, about a quarter for a
      // body with sides (what a sphere intercepts, over its whole surface). Optical depths count across
      // a layer, along the beam through a body.
      let around = mix(0.3, mu0, flat);
      // (How deep the sample lies under the lit surface is counted along the surface's normal: under a
      // low sun the beam reaches a point one mean free path below a deck's top through six of them, and
      // that point is still the lit surface, with its slope: the relief of a deck under a low sun.)
      let deep = saturate((tau * max(cosS, 0.15) - 1.0) / 6.0);
      // (A surface that faces away from the sun still glows with the diffuse field inside the cloud, which
      // the lit surfaces around it feed: a floor under the flux of the surface's own slope. The shaded
      // side of a billow is dimmer than its lit side, not dark.)
      let muE = mix(max(cosS * atmoCloudPass(extra, extra), 0.45 * around), around, deep * (1.0 - layer));
      let across2 = mix(max(cosS, 0.3), mix(1.0, mu0, flat), deep);
      let tauNear = tau * across2;
      let tauFar = mix(tauAway * across2, below, layer);
      let tt = kd * (tauNear + tauFar);
      // The two streams of the diffuse field at the sample: the one that travels on from the lit boundary
      // (what an eye sees that looks towards that boundary: up at the base of a deck, into the sun through
      // a cumulus) and the one that comes back (what an eye sees that looks along the light: down on a
      // top). At the lit boundary both are the reflectance; inside, the returning one is the weaker by
      // the transmitted flux, which is why the inside of a cloud is lighter overhead.
      let onward = (1.0 + kd * tauFar) * tt / ((1.0 + tt) * (1.0 + tt));
      let back = kd * tauFar / (1.0 + tt);
      let litDir = mix(sunDir, up, flat);
      let stream = mix(back, onward, 0.5 + 0.5 * dot(d, litDir) / max(length(litDir), 1e-3));
      let highOrders = atmo.cloudLight.x * muE * stream / PI;
      J = e * (lowOrders + highOrders);
    }
    // Ambient: sky from above, the sunlit ground from below (what the clouds of the column leave of
    // it), each through the cloud in between.
    // (The sky as a surface in shade sees it: the half away from the sun, where the table has it. At
    // sunset that is the blue of the zenith and the far horizon, not the glow around the sun.)
    // (Deep in the night the table holds nothing, and what lights the clouds is the airglow overhead and
    // the moon.)
    let skyUv = skyIrradianceUvFromRMuS(r, muS, rb, rt);
    let starE = textureSampleLevel(irradianceLut, linearClamp, skyUv, layerIndex, 0.0).rgb * seen.y;
    let glowE = cloudNightIrradiance(transLut, irradianceLut, bi, up, r, starE);
    let skyAll = starE + glowE;
    let sky = textureSampleLevel(irradianceLut, linearClamp, skyUv, layerIndex + atmo.layers.z, 0.0).rgb * seen.y + glowE;
    let groundE = (skyAll + frame.sunIlluminance.rgb * atmosphereSunTransmittance(transLut, bi, rb, muS) * (max(muS, 0.0) * vis * (1.0 - 0.7 * saturate(col.cLow)))) * atmo.cloudDeep.x;
    let both = 1.0 + kd * (above + below);
    // (A cloud has sides: under a low sun those that face it see the bright band of the horizon, which the
    // irradiance on a level surface counts at a grazing cosine. The sides an eye sees that looks towards
    // the sun face the other way: they see the dark half of the sky.)
    let band = 0.6 * (1.0 - saturate(muS)) * saturate(0.5 - 0.5 * cosTheta);
    // (A surface that is known is lit by the half of the surroundings that it faces, and a furrow by less of it.)
    let fromSky = mix((1.0 + kd * below) / both, 0.5 + 0.5 * level, 0.8 * open) * (1.0 + band);
    let fromGround = mix((1.0 + kd * above) / both, 0.5 - 0.5 * level, 0.8 * open);
    J += (sky * fromSky + groundE * fromGround) * ((1.0 - 0.55 * furrow) * atmo.cloudDeep.y / PI);
  return J;
}

/// Where in a stretch of optical depth x its opacity sits: the weighted mean depth, as a share of the stretch
/// (one mean free path into a dense cloud, the middle of a thin one).
fn cloudMeanDepth(x: f32) -> f32 {
  if (x <= 0.05) { return 0.5 - x / 12.0; }
  let seg = exp(-x);
  return 1.0 / x - seg / (1.0 - seg);
}

/// Transmittance at which a cloud counts as opaque and its ray ends.
const CLOUD_OPAQUE = ${coarse ? 0.05 : 0.015};
/// Most stretches of cloud of a ray that are lit apart: the last one only of a near cloud. One alone at a coarse level: what else the
/// ray meets is a small part of its pixel.
const CLOUD_LIGHTS = ${coarse ? 1 : 3};
/// A cloud nearer than this, m, is large in the picture: half steps, and one lit stretch more.
const CLOUD_NEAR = 3000.0;

/// The march of a ray: unit direction d, up to distance tScene from the eye; 'xi' = position of the sample inside each step
/// through clear air (0..1), 'pixelAngle' = angle of the pixel the ray stands for (rad), 'phase' = cloudPhases of the ray,
/// 'tSheets' = how far from the eye clouds are sheets.
fn cloudMarchNear(bi: u32, d: vec3f, tScene: f32, xi: f32, pixelAngle: f32, phase: vec3f, tSheets: f32) -> CloudRay {
  var o: CloudRay;
  o.color = vec4f(0.0, 0.0, 0.0, 1.0);
  o.geom = vec3f(3.0e38);
  // Everything below is measured along the ray from where it enters the atmosphere shell (the eye when it
  // is inside): altitudes from the stable formula started there are exact to centimetres from any distance.
  let ray = atmoRay(bi, d);
  if (ray.len <= 0.0) { return o; }
  let sMax = min(ray.len, tScene - ray.t0);
  var spans = cloudSpans(ray);
  var total = 0.0;
  for (var k = 0; k < 4; k++) {
    spans.span[k].y = min(spans.span[k].y, sMax);
    total += max(spans.span[k].y - spans.span[k].x, 0.0);
  }
  if (total <= 0.0) { return o; }

  // Steps grow with the distance from the eye (never under the minimum step, capped far away): fine where a
  // cloud fills the view, coarse where it is a few pixels; three times longer in the shell above the low
  // layer, whose shapes are larger; longer at a lower quality level, every one of them. A ray keeps to that rule
  // until its budget is spent: the clouds it meets first are sampled as finely as they need, whatever lies
  // between them and the horizon. (All rays wait for the last: what a view costs is its longest ray.) Whatever it has
  // spent before, each of the two shells has a share of its own.
  let budget = atmo.steps.w;
  // (The quality scale lowers the step budget. Which clouds there are, and their light, are the same at every quality
  // scale; far away they are seen less sharply at a low one.)

  var st: CloudStack;
  st.cover = 0.0;
  st.T = 1.0;
  var wSum = 0.0;
  var relSum = 0.0;    // opacity-weighted sums of the distance behind the first cloud, of its square, of the step length
  var rel2Sum = 0.0;
  var dtSum = 0.0;
  var rest = 0.0;      // optical depth of the cloud's own body under the last step
  var beneath = vec2f(0.0); // ... and the low clouds under that: their cover and depth
  var tFront = 3.0e38;
  var tBack = 0.0;
  var turns = 0.0;       // what of the budget is spent
  var lit: array<CloudLit, CLOUD_LIGHTS>;
  var at = 0;
  var sLast = -1.0e30;   // end of the last step through cloud
  var merged = false;    // this stretch of cloud is lit with one that it does not touch
  var inCloud = false;   // the march is inside a cloud: stratified steps from its surface
  var halfSteps = false; // ... a cloud with a surface (resolved shapes): half steps
  var misses = 0;        // samples in a row that found nothing while inside
  var sClear = 0.0;      // last position known to be clear
  var deepClear = -1.0e3; // ... and 'deep' of CloudDensity there
  var bold = 0.0;        // length of the last step, where it went further than what was sure to be clear
  var sureBefore = 0.0;  // ... and that
  var sinceSurface = 0.0; // steps since the surface of the cloud
  var seek = 0;          // the surface of a cloud was crossed and is being looked for: samples left
  var sHit = 0.0;        // ... between sClear and here
  var deepHit = 0.0;
  var fineness = 0.0;    // ... to this length
  var col: CloudColumn;
  var sCol = -1.0e30;    // where the column was read, as long as it holds for the samples around
  var whole = false;     // ... with all that a cloud needs
  var k = -1;
  var s = 0.0;
  var sEnd = -1.0e30;
  var low = false;
  // (One loop with one sample a turn, whatever the ray is doing: rays that run side by side wait for each other in
  // every inner loop.)
  while (turns < 2.0 * budget + 24.0 && (st.T >= CLOUD_OPAQUE || st.cover < 0.98)) {
    turns += 1.0;
    if (s >= sEnd) {
      k += 1;
      while (k < 4 && spans.span[min(k, 3)].y <= spans.span[min(k, 3)].x) { k += 1; }
      if (k >= 4) { break; }
      s = spans.span[k].x;
      low = spans.kind[k] == 1;
      sCol = -1.0e30;
      turns = min(turns, select(0.4, 0.1, low) * budget);
      // (A span that begins where the one before it ended goes on in the same cloud: no seam at the altitude
      // where the two shells meet.)
      if (abs(s - sEnd) > 1.0) {
        inCloud = false;
        misses = 0;
        sClear = s;
        deepClear = -1.0e3;
        bold = 0.0;
      }
      sEnd = spans.span[k].y;
    }
    let t = ray.t0 + s;
    // Past the budget each step is longer than the last, so that the ray still reaches its end; and it looks less
    // sharply, or it would miss what lies between two steps.
    let late = max(turns - budget, 0.0);
    let longer = pow(select(1.15, 1.3, cloudCoarse()), late);
    let m = select(3.0, 1.0, low) * longer;
    // (From far away a pixel is wider than the whole layer is deep: a step of most of its footprint is all
    // the depth it can show.)
    // (And where a pixel is several hundred metres wide the cloud is a layer of fractions, integrated over
    // the altitudes of each step: steps up to twice as long carry it as well.)
    let wideStep = 1.0 + smoothstep(300.0, 1000.0, t * pixelAngle);
    // (Around the eye the steps are short whatever the quality level: a wisp of twenty metres is thick
    // enough to hide what is behind it, and a ray that steps over it is a hole in the cloud.)
    let away = saturate(t / 1000.0);
    var dt = mix(1.0, atmo.cloudLow3.z, away) * clamp(t * atmo.cloudMarch.x * m, atmo.cloudMarch.y * mix(0.3, 1.0, away), max(atmo.cloudMarch.z * wideStep, 0.8 * t * pixelAngle) * m);
    // (A steep ray does not step over a flat cloud: at most some sixty metres of altitude at a time, or
    // three fifths of what the pixel covers.)
    let hA = atmoRayAltitude(ray, s);
    dt = min(dt, atmo.cloudLow3.z * max(60.0, 0.6 * t * pixelAngle) * m * dt / max(abs(atmoRayAltitude(ray, s + dt) - hA), 1.0));
    if (inCloud && halfSteps) {
      if (t < CLOUD_NEAR) { dt *= 0.5; }
      // (From a surface on: short at first, or a cloud that is not deep would lie between two samples.)
      dt *= min(exp2(sinceSurface - 2.0), 1.0);
      // (And the longer the less of what lies behind is still seen.)
      dt *= 1.0 + 2.0 * st.cover * (1.0 - st.T);
      if (seek == 0) { sinceSurface += 1.0; }
    }
    dt = min(dt, max(sEnd - s, 1.0));
    // In clear air the sample sits at the pixel's own phase of the step; inside a cloud the steps are
    // counted from its surface and sampled at their middle: the same picture from every march.
    var ph = xi;
    if (inCloud) {
      ph = 0.5;
    } else if (low && field.size.y > 0.5 && t * pixelAngle < 150.0) {
      // (In clear air near single clouds a ray goes by its distance from them, see 'sure' below: a pixel's width is only the least.)
      dt = min(max(4.0, atmo.cloudLow3.z * t * pixelAngle) * longer, dt);
    }
    var ss = s + dt * ph;
    if (seek > 0) {
      // (By the depths under the surface at both ends where they are known, else by halves: so too after six samples,
      // for under a face that slopes with the ray one end would stay where it is.)
      ss = mix(sClear, sHit, select(0.5, clamp(deepClear / (deepClear - deepHit), 0.05, 0.95), seek > 6 && deepClear > -900.0 && deepHit > 0.0));
    }
    let footprint = max((ray.t0 + ss) * pixelAngle, 0.03 * min(late, 5.0) * dt);
    let pos = d * (ray.t0 + ss);
    let q = cloudNoiseVec(bi, pos);
    let hS = atmoRayAltitude(ray, ss);
    let hB = atmoRayAltitude(ray, s + dt);
    // (The weather changes over kilometres: near by it is read again only after some way, for the lowest point of that.)
    // (The upper body comes from the finest ring there: for a share of its texel.)
    let held = footprint < 60.0 && (low || field.size.y > 0.5);
    let dense = inCloud || late > 0.0;
    let way = select(0.15 * field.weather[0].z, select(800.0, 400.0, inCloud), low);
    if ((seek == 0 || !held || !low) && (!held || abs(ss - sCol) > way || (low && dense && !whole))) {
      whole = low && (dense || !held);
      let fall = abs(hB - hA) / dt;
      let lowest = select(max(hS - 1.5 * way * fall, cloudLowCeiling()), hS - 900.0 * fall, low);
      col = cloudColumnAt(bi, pos, q, footprint, select(min(min(hA, hB), hS), lowest, held), whole);
      sCol = select(-1.0e30, ss, held);
    }
    var den = cloudDensityAt(col, hS, q, footprint, true);
    let ground = sqrt(max(dt * dt - (hB - hA) * (hB - hA), 0.0));   // the step's way over the ground
    if (low && col.near < 1.0) { den.frac = cloudShareOnWay(den, col.near, ground); }
    if (seek > 0) {
      seek -= 1;
      let met = den.known > 0.99 && den.deep > -900.0 && abs(den.deep) < 0.4 * fineness;
      if (den.sigma > 0.0) { sHit = ss; deepHit = select(0.0, den.deep, den.known > 0.99); } else { sClear = ss; deepClear = den.deep; }
      if (seek == 0 || met || sHit - sClear < fineness) {
        seek = 0;
        s = max(select(sHit, ss, met) - 0.5 * fineness, s);
      }
      continue;
    }
    // A step that crosses much of a layer's depth (the long steps of a far pixel) does not point-sample
    // the layers: each of the two (the low layer, the upper body) is sampled twice inside the part of its
    // own altitude range that the step covers, and counts with that part's share of the step. A layer
    // thinner than the step is then neither missed nor counted for the whole step, whatever the phase. The low one
    // ends as low as its clouds do here, and is sampled where a layer of shares is densest and near its top; the upper one
    // ends where its own surface is: found by the samples alone, it would lie at one of a few heights, and the borders
    // between them be drawn on every deck.
    // (Every step of a field too far away to be resolved into shapes is taken this way: a point sample
    // that meets a thin layer in one pixel row and misses it in the next is a dash on a far horizon.)
    let longStep = abs(hB - hA) > select(500.0, 150.0, low) || (footprint > 1000.0 && abs(hB - hA) > 40.0);
    var sLit = 0.0;   // where a long step is lit: one mean free path below where it enters the cloud
    var through = !longStep;   // whether a long step comes through a layer at all
    if (longStep) {
      let hLo = min(hA, hB);
      let hHi = max(hA, hB);
      var sum = 0.0;
      var share = 0.0;
      var hEntry = hB;
      var found = false;
      var any = den;
      var lowTop = col.lowTop;
      if (col.near > 0.0) {
        let reach = fieldColumn(fieldPlace(q, hS), 0.5 * footprint).x + 180.0 * field.look.x * max(field.look.y, 1.0);
        lowTop = min(atmo.cloudShell.z + max(reach, select(0.0, col.smallTop, col.small > 0.003)), lowTop);
      }
      for (var part = 0; part < 2; part++) {
        var a0 = max(hLo, atmo.cloudShell.z);
        var a1 = min(hHi, lowTop);
        if (part == 1) {
          a0 = max(hLo, max(col.upBase - 200.0, lowTop));
          a1 = min(hHi, col.upTop);
          if (col.amtUp <= 0.0) { a1 = a0; }
          if (a1 > a0) { a1 = min(a1, cloudUpperTop(col, cloudUpperShape(col, hS, q, footprint))); }
        } else if (col.cLow <= 0.004) {
          a1 = a0;
        }
        if (a1 <= a0 + 1.0) { continue; }
        through = true;
        for (var i = 0; i < 2; i++) {
          let j = select(i, 1 - i, hB < hA);   // (in the order of the ray: the first is what it sees)
          var hj = mix(a0, a1, 0.25 + 0.5 * f32(j));
          if (part == 0) {
            // (Of a layer of shares only by the step that holds that level: each of the others would count what lies next to it.)
            let densest = mix(atmo.cloudShell.z, lowTop, 0.3);
            if (j == 0) { hj = clamp(densest, a0, a1); }
            if (densest < a0 || densest > a1) { hj = mix(0.5 * (a0 + a1), hj, col.near); }
          }
          let sj = s + dt * (hj - hA) / (hB - hA);
          var dj = cloudDensityAt(col, hj, cloudNoiseVec(bi, d * (ray.t0 + sj)), footprint, true);
          if (dj.sigma > 0.0) {
            if (part == 0 && col.near < 1.0) { dj.frac = cloudShareOnWay(dj, col.near, ground); }
            sum += dj.sigma * dj.frac * 0.5 * (a1 - a0) / (hHi - hLo);
            share = max(share, dj.frac);
            // (The part met first along the ray: the highest when the ray descends.)
            let edge = select(a0, a1, hB < hA);
            if (!found || (hB < hA && edge > hEntry)) {
              hEntry = edge;
              any = dj;
              // (It is lit just under its surface.)
              if (part == 1 && hB < hA && a1 < hHi) { any.above = min(any.above, 1.0); }
            }
            found = true;
          }
        }
      }
      den.sigma = 0.0;
      if (found) {
        den = any;
        den.frac = share;
        den.sigma = sum / share;
        let sEntry = s + dt * saturate((hEntry - hA) / (hB - hA));
        sLit = sEntry + min(1.0 / max(any.sigma, 1e-5), 0.5 * (s + dt - sEntry));
      }
    }
    if (den.sigma <= 0.0) {
      // (A layer rises and falls along the ray, by up to half of the way.)
      let drop = abs(hB - hA) / dt;
      var sure = select(max(dt, min(min(den.gap, den.height / (drop + 0.5)), col.run)), dt, longStep && through);
      // (Between the clusters of far fields a steep ray stays among them: it would be through the layer in one step.)
      let among = low && col.near < 1.0 && hS < atmo.cloudShell.z + col.smallTop;
      if (among) { sure = max(dt, min(sure, 400.0 * field.look.x / max(drop, 1.0e-3))); }
      if (bold > 0.0 && sure + sureBefore < bold) {
        // What is clear round this sample and round the one before does not meet: back to the end of the first.
        s -= bold - sureBefore;
        bold = 0.0;
        continue;
      }
      sClear = ss;
      deepClear = den.deep;
      if (inCloud) {
        misses += 1;
        if (misses >= 2 || sure > dt) { inCloud = false; }
      }
      // (Through clear air a ray goes further than what is sure to be clear; the next sample tells whether it may, which
      // must therefore lie in the same span.)
      bold = select(0.0, min(mix(1.0, 1.6, fieldTrust(footprint)) * sure, col.run), !inCloud && !longStep && !among && sure > 1.5 * dt);
      if (s + bold >= sEnd) { bold = 0.0; }
      sureBefore = sure;
      s += max(sure, bold);
      continue;
    }
    bold = 0.0;
    misses = 0;
    if (den.layer < 0.9) { halfSteps = true; }
    if (!inCloud) {
      // Cloud after clear air: its surface is looked for between the last clear position and this sample (to a
      // tenth of the step), and the march goes on from there. What the cloud returns
      // comes from its first mean free paths: steps that start on the surface split that layer the same
      // way for every ray.
      // (A field that is only a fraction of the footprint has an upper and a lower edge, which are found
      // the same way, but nothing that half steps would see better: whole steps from there.)
      inCloud = true;
      halfSteps = den.layer < 0.9;
      sinceSurface = 2.0;
      if (!longStep) {
        if (late == 0.0 && (footprint < 60.0 || ss - sClear > 2.0 * dt)) {
          s = sClear;
          sHit = ss;
          deepHit = select(0.0, den.deep, den.known > 0.99);
          fineness = 0.1 * dt;
          sinceSurface = 0.0;
          seek = 12;
          continue;
        }
        // (Not between two ordinary steps among clouds of a few pixels: a ray along the horizon meets dozens of edges.)
        s = max(ss - 0.5 * dt, sClear);
      }
    }
    let sIn = s;
    s += dt;
    // Light the step where its opacity sits: the opacity-weighted mean depth behind the step's start (one
    // mean free path into a dense cloud, the middle of a thin one).
    let x = den.sigma * dt;
    var sl = sIn + dt * cloudMeanDepth(x);
    if (longStep) { sl = sLit; }
    let before = st.cover * (1.0 - st.T);
    cloudStackStep(&st, den.frac, exp(-x));
    let w = st.cover * (1.0 - st.T) - before;
    // The stretch goes on unless it holds enough already (a layer of fractions looks the same throughout) or
    // clear air lies in between. (The last one takes what is left, lit with the first cloud in it that
    // outweighs all that can still come.)
    let lights = min(select(1, 2, tFront < CLOUD_NEAR), CLOUD_LIGHTS - 1);
    let apart = sIn - sLast > 1.0;
    if (apart) { merged = false; }
    sLast = s;
    if (lit[at].w > 0.0 && (apart || (lit[at].w > 0.3 && den.layer < 0.9))) {
      if (at < lights) { at += 1; } else if (apart && lit[at].posW < 1.0 - before) { lit[at] = CloudLit(lit[at].w, 0.0, 0.0, vec4f(0.0), 0.0); }
    }
    lit[at].w += w;
    if (apart && lit[at].posW > 0.0) { merged = true; }
    // (A layer of shares is lit by how far the ray has come into it: most of what it sees lies near the top, wherever the step's sample does.)
    let fall = saturate((atmoRayAltitude(ray, sIn) - atmoRayAltitude(ray, s)) / dt);
    let over = mix(den.above, min(den.above, (lit[at].x + x * cloudMeanDepth(x)) * fall), den.layer * smoothstep(0.0, 0.03, fall));
    if (!merged) {
      lit[at].posW += w;
      lit[at].s += w * sl;
      lit[at].look += w * vec4f(den.layer, den.flat, over, den.below + den.above - over);
      lit[at].x += x;
    }
    tFront = min(tFront, ray.t0 + sIn);
    tBack = ray.t0 + s;
    let rel = max(ray.t0 + sl - tFront, 0.0);
    wSum += w;
    relSum += w * rel;
    rel2Sum += w * rel * rel;
    dtSum += w * dt;
    rest = max(den.rest - 0.5 * x * fall, 0.0);
    beneath = den.beneath;
  }
  if (wSum <= 1e-5) { return o; }
  let front = max(tFront, 0.0);
  let meanRel = relSum / wSum;
  var T = 1.0 - st.cover * (1.0 - st.T);
  if (T < CLOUD_OPAQUE) { T = 0.0; }
  // (Seen from far above, as the sheets have it: cloudAhead. The march ends where the sun's beam would: there the rest of the cloud counts.)
  let aside = smoothstep(0.25, 0.8, (front + meanRel) / tSheets);
  if (aside > 0.0) {
    let cosV = max(-dot(normalize(d * (front + meanRel) - frame.bodies[bi].center.xyz), d), 0.05);
    let depth = select(0.0, rest / cosV, st.T < CLOUD_OPAQUE) - log(max(st.T, 1e-6));
    let under = select(1.0, 1.0 - beneath.x * (1.0 - exp(-cloudAhead() * beneath.y / cosV)), st.T < CLOUD_OPAQUE);
    T = mix(T, (1.0 - st.cover * (1.0 - exp(-cloudAhead() * depth))) * under, aside);
  }
  // (The light after the march: neighbouring rays do it together, whatever the step at which each met its cloud.)
  var radiance = vec3f(0.0);
  for (var i = 0; i <= at; i++) {
    let l = lit[i];
    if (l.posW <= 0.0) { continue; }
    radiance += l.w * cloudLight(bi, ray, d, l.s / l.posW, l.x, l.look / l.posW, phase, pixelAngle, l.w < 0.25);
  }
  o.color = vec4f(radiance * frame.exposure.x, T);
  // Where the cloud is, for whatever is drawn in front of it or behind it: the span that holds most of its
  // opacity (the mean distance of the opacity, two standard deviations and half a step either way), inside
  // the span from the first trace of cloud to the last. A wisp far in front of a cloud bank does not put
  // the bank's begin at the wisp (a plume in front of the bank would be dimmed by it), and thin cloud far
  // behind a dense one does not stretch its end (a plume behind the dense one would show through).
  let spread = 2.0 * sqrt(max(rel2Sum / wSum - meanRel * meanRel, 0.0)) + 0.5 * dtSum / wSum;
  o.geom = vec3f(front + max(meanRel - spread, 0.0), min(front + meanRel + spread, tBack), front + meanRel);
  return o;
}
`;

/**
 * The rays of a picture go to two marches: to one those that come as far as where clouds are sheets, to the other the rest. That one does
 * not hold the code of the sheets, and is the faster by a quarter for what its registers do not hold.
 */
const CLOUD_REACH_WGSL = /* wgsl */ `
/// How far from the eye (m) the clouds of a ray become sheets.
fn cloudSheetsFrom(xi: f32, pixelAngle: f32) -> f32 { return sheetFrom(pixelAngle) * mix(0.8, 1.25, xi); }
/// Where along the ray (m, from where it enters the air) the clouds' roof is over it.
fn cloudShellSpan(ray: AtmoRay) -> vec2f { return atmoRaySphere(ray.r, ray.h - atmo.cloudShell.w, ray.mu, atmo.cloudShell.y); }
/// Whether it comes as far, still under their roof.
fn cloudMeetsSheets(ray: AtmoRay, tFar: f32, tScene: f32) -> bool {
  let shell = cloudShellSpan(ray);
  return ray.len > 0.0 && shell.y > max(shell.x, 0.0) && tFar < min(ray.t0 + shell.y, tScene);
}
`;
const CLOUD_BOTH_WGSL = /* wgsl */ `
${CLOUD_REACH_WGSL}
fn cloudMine(ray: AtmoRay, tFar: f32, tScene: f32) -> bool { return cloudMeetsSheets(ray, tFar, tScene); }
/// The clouds of a ray: marched as far as their shapes can be seen, and as sheets from there on.
fn cloudMarchRay(bi: u32, d: vec3f, tScene: f32, xi: f32, pixelAngle: f32) -> CloudRay {
  let ray = atmoRay(bi, d);
  let tFar = cloudSheetsFrom(xi, pixelAngle);
  var near: CloudRay;
  near.color = vec4f(0.0, 0.0, 0.0, 1.0);
  near.geom = vec3f(3.0e38);
  let phase = cloudPhases(dot(d, frame.bodies[bi].sunDir.xyz));
  if (tFar > ray.t0 + cloudShellSpan(ray).x) { near = cloudMarchNear(bi, d, tFar, xi, pixelAngle, phase, sheetFrom(pixelAngle)); }
  if (near.color.a <= 0.0) { return near; }
  let far = cloudSheets(bi, d, ray, tFar, tScene, pixelAngle, phase);
  if (far.geom.z > 1.0e37) { return near; }
  if (near.geom.z > 1.0e37) { return far; }
  var o: CloudRay;
  let wn = 1.0 - near.color.a;
  let wf = near.color.a * (1.0 - far.color.a);
  o.color = vec4f(near.color.rgb + near.color.a * far.color.rgb, near.color.a * far.color.a);
  // (Their spans as those of one cloud: the mean distance and two standard deviations of both.)
  let mean = (wn * near.geom.z + wf * far.geom.z) / max(wn + wf, 1e-6);
  let wide = vec2f(near.geom.y - near.geom.x, far.geom.y - far.geom.x) * 0.25;
  let off = vec2f(near.geom.z, far.geom.z) - mean;
  let spread = 2.0 * sqrt(dot(vec2f(wn, wf), wide * wide + off * off) / max(wn + wf, 1e-6));
  o.geom = vec3f(max(near.geom.x, mean - spread), min(far.geom.y, mean + spread), mean);
  return o;
}
`;
const CLOUD_BODIES_WGSL = /* wgsl */ `
${CLOUD_REACH_WGSL}
/// (A hair more than the rest: no ray may fall between the two. The other march is drawn over this one.)
fn cloudMine(ray: AtmoRay, tFar: f32, tScene: f32) -> bool { return !cloudMeetsSheets(ray, 1.001 * tFar, tScene); }
fn cloudMarchRay(bi: u32, d: vec3f, tScene: f32, xi: f32, pixelAngle: f32) -> CloudRay {
  return cloudMarchNear(bi, d, tScene, xi, pixelAngle, cloudPhases(dot(d, frame.bodies[bi].sunDir.xyz)), sheetFrom(pixelAngle));
}
`;

/**
 * Cloud march, one ray per 2 x 2 block of the half-resolution target (the pixel of the block chosen by the
 * checkerboard phase). Bindings (group 1): 0 = AtmoU, 1 = coverage, 2 = base noise,
 * 4 = transmittance, 5 = sky irradiance (texture_2d_array), 6 = cloud shadow moments, 7 = 'scene.depthHalf',
 * 9 = the wide coverage, 10-14 = the field of the low clouds, 15-17 = the tiles of the far clouds and their sampler.
 * Targets: 0 = rgba16float (rgb = pre-exposed radiance, premultiplied; a = transmittance),
 * 1 = rgba32float cloud geometry along the ray: r = distance where the cloud begins, g = where it ends (or
 * becomes opaque), b = opacity-weighted mean distance. Without a cloud b = 3.0e38, and r = how far the ray looked
 * (3.0e38 in the tile targets).
 *
 * March. Steps grow with the distance from the eye. Clear air is passed by the distance to the next low cloud, which
 * the field knows, and by what the noise of the upper body leaves free around the sample; the first sample that finds cloud sends the ray back to the cloud's surface
 * (looked for between the last two samples), from which its steps are counted: every ray splits a cloud the same way, whatever its phase.
 * The phase (where in a step through clear air the sample sits) is a blue-noise value of the pixel advanced
 * by a golden-ratio sequence from one march of the pixel to the next, also in deterministic mode. Past the
 * budget each step is longer than the last, so that every ray reaches the end of its path.
 * The cloud a ray has met is lit after its march, in at most CLOUD_LIGHTS stretches: rays that light at
 * different steps of their march would wait for one another.
 *
 * Lighting of a stretch (per unit of opacity):
 *   sun, low orders   three octaves of the dual-lobe Henyey-Greenstein phase (each wider and weaker), each
 *                     attenuated by the optical depth towards the sun (six cone samples through the cloud,
 *                     then the shadow map / coverage map beyond their reach);
 *   sun, high orders  the diffuse field of the two-stream solution: of the flux that falls on the lit
 *                     boundary, a cloud of optical depth tau returns k tau / (1 + k tau) and passes the
 *                     rest, and the field at a point between the boundaries follows from the optical depth
 *                     towards the light (tauNear) and away from it (tauFar):
 *                       E mu / pi x (1 + k tauFar) x k tau / (1 + k tau)^2,   tau = tauNear + tauFar.
 *                     For a layer (a deck, a sheet, an unresolved field) mu is the sun's zenith cosine and
 *                     tauNear the vertical depth: its brightness falls with the sun. For a shape with sides mu
 *                     is the cosine at which the sun meets the slope near the lit surface, and 0.3 deep inside,
 *                     where the light comes from all round; tauNear is the depth towards the sun, near the
 *                     surface along its normal. Dark flat bases, bright tops and sunward flanks follow from it;
 *   ambient           sky irradiance from above and the sunlit ground from below, each through the cloud
 *                     in between (the same two-stream form).
 * The sun's colour is the transmittance table at the sample (red tops at the terminator).
 *
 * 'bodies' and 'sheets': the two marches that share the rays of a picture (CLOUD_REACH_WGSL).
 * 'far': up to four rays per FULL-resolution pixel of the rectangle `atmo.tile` (binding 7 =
 * 'scene.depth'; a rotated grid inside the pixel) into tile targets: the cloud layer of a planet seen from
 * afar (see marchFsWgsl), where every cloud is a sheet. No temporal filter stands behind this path, so the
 * pixel is anti-aliased here.
 */
export function cloudMarchFsWgsl(rays: 'bodies' | 'sheets' | 'far', coarse = false): string {
  const fine = rays === 'far';
  return /* wgsl */ `
${fine ? cloudHeader() : cloudHeader(coarse)}
@group(1) @binding(4) var transLut: texture_2d_array<f32>;
@group(1) @binding(5) var irradianceLut: texture_2d_array<f32>;
${fine ? '@group(1) @binding(7) var sceneDepthTex: texture_depth_2d;' : '@group(1) @binding(7) var depthHalfTex: texture_2d<f32>;'}

struct CloudMarchOut {
  @location(0) color: vec4f,
  @location(1) depth: vec4f,
}

const CLOUD_OFFSETS = array<vec2i, 4>(vec2i(0, 0), vec2i(1, 1), vec2i(1, 0), vec2i(0, 1));
// Sub-pixel positions of the rays of the full-resolution path (rotated grid).
const CLOUD_SUB = array<vec2f, 4>(vec2f(-0.125, -0.375), vec2f(0.375, -0.125), vec2f(-0.375, 0.125), vec2f(0.125, 0.375));

fn cloudHg(c: f32, g: f32) -> f32 {
  let g2 = g * g;
  return (1.0 - g2) / (4.0 * PI * pow(max(1.0 + g2 - 2.0 * g * c, 1e-4), 1.5));
}
/// Dual-lobe Henyey-Greenstein with both lobes narrowed by 'scale' (the multi-scatter octaves widen them).
fn cloudPhase(c: f32, scale: f32) -> f32 {
  return mix(cloudHg(c, atmo.cloudPhase.y * scale), cloudHg(c, atmo.cloudPhase.x * scale), atmo.cloudPhase.z);
}

/// The three octaves of the phase function.
fn cloudPhases(c: f32) -> vec3f {
  let gain = atmo.cloudDeep.z;
  return vec3f(cloudPhase(c, 1.0), cloudPhase(c, gain) * gain, cloudPhase(c, gain * gain) * gain * gain);
}

struct CloudRay {
  color: vec4f,   // rgb = pre-exposed premultiplied radiance, a = transmittance
  geom: vec3f,    // begin, end, opacity-weighted mean distance from the eye (3.0e38 = no cloud)
}

${rays === 'bodies' ? '' : CLOUD_SHEET_RAY_WGSL}
${fine ? '' : cloudNearWgsl(coarse)}
${fine ? '' : rays === 'bodies' ? CLOUD_BODIES_WGSL : CLOUD_BOTH_WGSL}
@fragment fn fs(in: FullscreenOut) -> CloudMarchOut {
  var o: CloudMarchOut;
  o.color = vec4f(0.0, 0.0, 0.0, 1.0);
  o.depth = vec4f(3.0e38, 3.0e38, 3.0e38, 0.0);
  let bi = u32(atmo.bodies.z);
${
  fine
    ? `  let hp = vec2i(in.position.xy) + vec2i(atmo.tile.xy);
  let sceneZ = viewZFromDepth(textureLoad(sceneDepthTex, hp, 0));
  var rgb = vec3f(0.0);
  var a = 0.0;
  var front = 3.0e38;
  var back = 0.0;
  var wSum = 0.0;
  var tSum = 0.0;
  // (Four rays; two when the governor has lowered the quality scale.)
  var count = 4;
  if (atmo.cloudLight.w < 0.85) { count = 2; }
  for (var k = 0; k < count; k++) {
    let rayDir = viewRay((vec2f(hp) + 0.5 + CLOUD_SUB[k * (4 / count)]) * frame.renderSize.zw);
    let len = length(rayDir);
    let d = rayDir / len;
    let ray = cloudSheets(bi, d, atmoRay(bi, d), 0.0, sceneZ * len, 0.5 * atmo.cloudMarch.w, cloudPhases(dot(d, frame.bodies[bi].sunDir.xyz)));
    rgb += ray.color.rgb / f32(count);
    a += ray.color.a / f32(count);
    if (ray.geom.b < 1.0e37) {
      let w = 1.0 - ray.color.a;
      front = min(front, ray.geom.r);
      back = max(back, ray.geom.g);
      wSum += w;
      tSum += w * ray.geom.b;
    }
  }
  o.color = vec4f(writeHdr(rgb), a);
  if (wSum > 1e-5) { o.depth = vec4f(front, back, tSum / wSum, 0.0); }`
    : `  let hp = min(vec2i(in.position.xy) * 2 + CLOUD_OFFSETS[atmo.layers.w], vec2i(atmo.halfSize.xy) - 1);
  let rayDir = cloudViewRay((vec2f(hp) + 0.5 + atmo.cloudJitter.xy) * atmo.halfSize.zw);
  let sceneZ = viewZFromDepth(textureLoad(depthHalfTex, hp, 0).r);
  let len = length(rayDir);
  // Step phase: blue noise over the marched pixels, advanced by the golden ratio with every march of a pixel. (The
  // tile stays where it is: moved from frame to frame, it would make a pixel's phases random numbers.)
  let xi = fract(textureLoad(blueNoiseTex, vec2i(in.position.xy) % 64, 0).y + atmo.cloudJitter.z + 0.25 * f32(atmo.layers.w));
  let d = rayDir / len;
  if (!cloudMine(atmoRay(bi, d), cloudSheetsFrom(xi, atmo.cloudMarch.w), sceneZ * len)) {
    discard;
    return o;
  }
  let ray = cloudMarchRay(bi, d, sceneZ * len, xi, atmo.cloudMarch.w);
  o.color = vec4f(writeHdr(ray.color.rgb), ray.color.a);
  // (Without a cloud: how far the ray looked.)
  o.depth = vec4f(ray.geom, 0.0);
  if (ray.geom.b > 1.0e37) { o.depth.r = min(sceneZ * len, 3.0e38); }`
}
  return o;
}
`;
}

/**
 * Temporal resolve to the half-resolution cloud buffers. Bindings (group 1): 0 = AtmoU, 1 = fresh radiance
 * (quarter area), 2 = fresh cloud geometry, 3 = history radiance, 4 = history geometry, 5 = 'scene.depthHalf'.
 * Targets: 0 = 'clouds.screen' (rgba16float), 1 = 'clouds.depth' (rg32float: where the cloud begins and
 * ends), 2 = cloud geometry (rgba32float: begin, end, mean distance; a = number of marches of the pixel
 * that its radiance averages; without a cloud, mean = 3.0e38 and begin = the distance of the scene there),
 * which the atmosphere march and the next frame's resolve read, 3 = the radiance again, into the history
 * target of the next frame (the geometry and history targets alternate between two textures each; nothing
 * is copied after the pass), 4 = 'clouds.motion' (rgba16float).
 *
 * A pixel is marched every fourth frame, each time through another point of its area and at another step
 * phase. Its radiance is the running mean of its marches (weight 1 / n, n up to `atmo.misc.z`), looked up
 * where the cloud stood in the previous frame: a cloud that moves over the screen keeps its marches. What
 * ends a history is that it is of something else, not that it moved:
 *   parallax   the cloud it holds lies at another distance, and would have come to another pixel by now;
 *   cover      the ray of then was cut short (a craft, a ridge) in front of what this one sees, or the
 *              cloud of then lies behind what now stands in this pixel;
 *   colour     it lies outside the spread of this frame's samples around the pixel (variance clip);
 *   light      the sun moved (time warp) or an eclipse began: `atmo.misc.w` bounds the weight from below.
 * A pixel without a history shows the mean of the samples around it until it has marches of its own.
 */
export const CLOUD_RESOLVE_FS_WGSL = /* wgsl */ `
${ATMO_UNIFORM_WGSL}
@group(1) @binding(0) var<uniform> atmo: AtmoU;
@group(1) @binding(1) var freshTex: texture_2d<f32>;
@group(1) @binding(2) var freshGeomTex: texture_2d<f32>;
@group(1) @binding(3) var historyTex: texture_2d<f32>;
@group(1) @binding(4) var historyGeomTex: texture_2d<f32>;
@group(1) @binding(5) var depthHalfTex: texture_2d<f32>;

const CLOUD_NO_MOTION = 1000.0;

struct ResolveOut {
  @location(0) color: vec4f,
  @location(1) depth: vec4f,
  @location(2) geom: vec4f,
  @location(3) history: vec4f,
  @location(4) motion: vec4f,
}

const CLOUD_OFFSETS = array<vec2i, 4>(vec2i(0, 0), vec2i(1, 1), vec2i(1, 0), vec2i(0, 1));

/// Where a point fixed to the clouds, relative to the eye, stood relative to the previous eye.
fn cloudPrevious(p: vec3f) -> vec3f {
  return p + vec3f(dot(atmo.reproj0.xyz, p), dot(atmo.reproj1.xyz, p), dot(atmo.reproj2.xyz, p)) + atmo.reprojT.xyz;
}
/// ... and on the previous frame's screen (uv; behind the eye: outside of it).
fn cloudPreviousUv(prev: vec3f) -> vec2f {
  let clip = frame.prevViewProj * vec4f(prev, 1.0);
  if (clip.w <= 0.0) { return vec2f(-1.0); }
  return vec2f(clip.x / clip.w * 0.5 + 0.5, 0.5 - clip.y / clip.w * 0.5);
}

/// Slope of the cubic at its neighbours. (-0.5 is the Catmull-Rom filter. Four lookups lie between two marches of a
/// pixel, and what that one takes from the detail each time adds up to a smear along the motion.)
const CLOUD_CUBIC = -0.6;

/// 1 if the history of a texel is of a ray that met a cloud or looked at least half as far as one that ends at 'tScene'.
fn cloudSaw(at: vec2i, tScene: f32) -> f32 {
  let g = textureLoad(historyGeomTex, clamp(at, vec2i(0), vec2i(atmo.halfSize.xy) - 1), 0);
  return select(0.0, 1.0, g.b < 1.0e37 || g.r >= 0.5 * tScene);
}
/// The history through a sharp cubic filter (five bilinear taps). Beside what hid the clouds in the previous frame and is
/// gone, from those of the four texels around that saw as far as this pixel does: the others hold no cloud, and nothing
/// would take that out again where a cloud has no parallax. 'whole' = how much of it such texels made up.
fn cloudHistory(uv: vec2f, tScene: f32, whole: ptr<function, f32>) -> vec4f {
  let size = atmo.halfSize.xy;
  let pos = uv * size;
  let c1 = floor(pos - 0.5) + 0.5;
  let f = pos - c1;
  let w0 = CLOUD_CUBIC * f * (1.0 - f) * (1.0 - f);
  let w1 = 1.0 + f * f * ((CLOUD_CUBIC + 2.0) * f - (CLOUD_CUBIC + 3.0));
  let w3 = CLOUD_CUBIC * f * f * (1.0 - f);
  let w2 = 1.0 - w0 - w1 - w3;
  let w12 = w1 + w2;
  let a = (c1 - 1.0) / size;
  let m = (c1 + w2 / w12) / size;
  let b = (c1 + 2.0) / size;
  let k = array<f32, 5>(w12.x * w0.y, w0.x * w12.y, w12.x * w12.y, w3.x * w12.y, w12.x * w3.y);
  let sum = textureSampleLevel(historyTex, linearClamp, vec2f(m.x, a.y), 0.0) * k[0]
          + textureSampleLevel(historyTex, linearClamp, vec2f(a.x, m.y), 0.0) * k[1]
          + textureSampleLevel(historyTex, linearClamp, m, 0.0) * k[2]
          + textureSampleLevel(historyTex, linearClamp, vec2f(b.x, m.y), 0.0) * k[3]
          + textureSampleLevel(historyTex, linearClamp, vec2f(m.x, b.y), 0.0) * k[4];
  // (Inside the range of the four texels around: the filter's dips beside a bright edge would add up to a dark line.)
  let i = vec2i(c1);
  let last = vec2i(size) - 1;
  let q0 = textureLoad(historyTex, clamp(i, vec2i(0), last), 0);
  let q1 = textureLoad(historyTex, clamp(i + vec2i(1, 0), vec2i(0), last), 0);
  let q2 = textureLoad(historyTex, clamp(i + vec2i(0, 1), vec2i(0), last), 0);
  let q3 = textureLoad(historyTex, clamp(i + vec2i(1, 1), vec2i(0), last), 0);
  var c = clamp(sum / (k[0] + k[1] + k[2] + k[3] + k[4]), min(min(q0, q1), min(q2, q3)), max(max(q0, q1), max(q2, q3)));
  let saw = vec4f(cloudSaw(i, tScene), cloudSaw(i + vec2i(1, 0), tScene), cloudSaw(i + vec2i(0, 1), tScene), cloudSaw(i + vec2i(1, 1), tScene));
  let g = saw * vec4f((1.0 - f.x) * (1.0 - f.y), f.x * (1.0 - f.y), (1.0 - f.x) * f.y, f.x * f.y);
  if (min(min(saw.x, saw.y), min(saw.z, saw.w)) < 0.5) { c = (q0 * g.x + q1 * g.y + q2 * g.z + q3 * g.w) / max(g.x + g.y + g.z + g.w, 1e-6); }
  *whole = g.x + g.y + g.z + g.w;
  return vec4f(c.rgb * atmo.misc.x, min(c.a, 1.0));
}

@fragment fn fs(in: FullscreenOut) -> ResolveOut {
  let hp = vec2i(in.position.xy);
  let off = CLOUD_OFFSETS[atmo.layers.w];
  let qsize = vec2i(textureDimensions(freshTex));
  let qp = min(hp >> vec2u(1u), qsize - 1);
  let uv = (vec2f(hp) + 0.5) * atmo.halfSize.zw;
  let ray = ndcRay(vec2f(uv.x * 2.0 - 1.0, 1.0 - uv.y * 2.0));
  let len = length(ray);
  let d = ray / len;
  let tScene = viewZFromDepth(textureLoad(depthHalfTex, hp, 0).r) * len;

  // This frame's samples around the pixel (two pixels apart), each as this pixel would see it: a cloud
  // behind what stands here is hidden, and a ray cut short by something nearer tells nothing.
  var wide = vec4f(0.0);   // their mean over the surroundings
  var wideW = 0.0;
  var near = vec4f(0.0);   // ... and over the pixel: a march counts for it by how close it passed
  var nearW = 0.0;
  var m1 = vec4f(0.0);
  var m2 = vec4f(0.0);
  var n = 0.0;
  var geom = vec3f(0.0);   // of the cloud in them: the mean, weighted by opacity
  var geomW = 0.0;
  var most = 0.0;          // largest opacity
  var seen: array<vec3f, 9>;   // of each: 1 / distance, by which a cloud moves over the screen; opacity; weight
  var seenN = 0;
  for (var y = -1; y <= 1; y++) {
    for (var x = -1; x <= 1; x++) {
      let ip = qp + vec2i(x, y);
      if (any(ip < vec2i(0)) || any(ip >= qsize)) { continue; }
      var c = textureLoad(freshTex, ip, 0);
      let g = textureLoad(freshGeomTex, ip, 0).rgb;
      if (g.b > 1.0e37) {
        if (g.r < 0.5 * tScene) { continue; }
      } else if (g.r > tScene) {
        c = vec4f(0.0, 0.0, 0.0, 1.0);
      }
      let at = vec2f(ip * 2 + off - hp) + atmo.cloudJitter.xy;
      let w = exp(-0.5 * dot(at, at));
      wide += c * w;
      wideW += w;
      let close = w * w * w * w;
      near += c * close;
      nearW += close;
      m1 += c;
      m2 += c * c;
      n += 1.0;
      if (c.a < 0.999) {
        let wc = (w + 1e-3) * (1.0 - c.a);
        geom += g * wc;
        geomW += wc;
        most = max(most, 1.0 - c.a);
        seen[seenN] = vec3f(1.0 / g.b, 1.0 - c.a, wc);
        seenN++;
      }
    }
  }
  var color = vec4f(0.0, 0.0, 0.0, 1.0);
  if (wideW > 0.0) {
    wide /= wideW;
    color = wide;
  }
  let weight = clamp(nearW, 1e-3, 1.0);
  // How far away the cloud is whose motion the pixel follows (without one: the direction alone counts): the nearest
  // that holds at least half as much of its pixel as the fullest. A mean over that one and a farther one moves like neither.
  var tMove = 2.0e7;
  if (geomW > 0.0) {
    geom /= geomW;
    var lead = 0.0;
    for (var i = 0; i < seenN; i++) { if (seen[i].y >= 0.5 * most) { lead = max(lead, seen[i].x); } }
    var sum = vec2f(0.0);
    for (var i = 0; i < seenN; i++) { if (seen[i].x >= 0.8 * lead && seen[i].x <= 1.25 * lead) { sum += vec2f(seen[i].x, 1.0) * seen[i].z; } }
    tMove = sum.y / sum.x;
  }
  var count = weight;
  var o: ResolveOut;
  o.motion = vec4f(0.0, 0.0, CLOUD_NO_MOTION, 0.0);

  if (atmo.misc.y > 0.5) {
    let prev = cloudPrevious(d * tMove);
    let uvPrev = cloudPreviousUv(prev);
    let hg = textureLoad(historyGeomTex, clamp(vec2i(uvPrev * atmo.halfSize.xy), vec2i(0), vec2i(atmo.halfSize.xy) - 1), 0);
    // Parallax: how far (pixels) the eye's own motion shifts the cloud, here or in the history, against what
    // lies far behind it.
    let nearer = cloudPreviousUv(cloudPrevious(d * min(tMove, hg.b)));
    let shift = length((cloudPreviousUv(cloudPrevious(d * 2.0e7)) - nearer) * atmo.halfSize.xy);
    var kept = min(hg.a, 1.0 / max(atmo.misc.w, 1e-3) - 1.0);
    if (hg.b < 1.0e37) {
      // How far apart (pixels) the cloud of the history and the one here have moved since.
      kept *= 1.0 - smoothstep(0.5, 2.0, length((cloudPreviousUv(cloudPrevious(d * hg.b)) - uvPrev) * atmo.halfSize.xy));
      if (hg.r > tScene) { kept = 0.0; }
      // A cloud that the eye passes shows another side of itself soon. (Two marches at least: a lone one is noise.)
      kept = min(kept, max(atmo.misc.z / (1.0 + shift), 2.0));
    } else if (hg.r < 0.5 * tScene) {
      kept = 0.0;
    }
    // (The pixels beside a cloud too: its outline moves with it. Not a veil: what is seen through that weighs more. The
    // sky has little to weigh, but its stars: there a thin edge counts, the faintest does not.)
    if (most > select(0.3, 0.1, tScene > 1.0e8)) { o.motion = vec4f(uv - uvPrev, log2(tMove), 0.0); }
    if (all(uvPrev > vec2f(0.0)) && all(uvPrev < vec2f(1.0))) {
      var part = 1.0;
      var hist = cloudHistory(uvPrev, tScene, &part);
      kept *= part;
      if (n > 1.0) {
        // (What changes a cloud's place in the picture without a parallax is known. Then the samples, one pixel in
        // four, say less than the history: they miss a far cloud one pixel high every other frame.)
        let known = exp2(-3.0 * shift);
        let mean = m1 / n;
        let sigma = sqrt(max(m2 / n - mean * mean, vec4f(0.0)));
        let off = hist - mean;
        let unit = abs(off) / (1.25 * sigma + vec4f(2e-3));
        let k = max(max(max(unit.x, unit.y), max(unit.z, unit.w)), 1.0);
        hist = mix(mean + off / k, hist, known);
        kept *= mix(1.0 / k, 1.0, known);
      }
      // (A pixel shows what its marches found once it has some: a lone one is a dot.)
      let mine = mix(wide, near / max(nearW, 1e-6), saturate(kept));
      color = mix(hist, mine, weight / (kept + weight));
      count = min(kept + weight, atmo.misc.z);
      // The distances are averaged the same way (weighted by opacity as well), brought to the new eye.
      if (hg.b < 1.0e37 && kept > 0.0) {
        let held = hg.rgb + vec3f(tMove - length(prev));
        let wh = kept * (1.0 - hist.a) + 1e-4;
        let wn = weight * (1.0 - color.a) * geomW;
        geom = mix(held, geom, saturate(wn / (wh + wn)));
        geomW = 1.0;
      }
    }
  }
  o.color = vec4f(writeHdr(color.rgb), saturate(color.a));
  if (o.color.a > 0.9995 || geomW <= 0.0) {
    // No cloud: no radiance either (the two buffers never disagree about whether there is one).
    o.color = vec4f(0.0, 0.0, 0.0, 1.0);
    o.geom = vec4f(min(tScene, 3.0e38), 3.0e38, 3.0e38, count);
    o.depth = vec4f(3.0e38, 3.0e38, 0.0, 0.0);
  } else {
    o.geom = vec4f(geom, count);
    o.depth = vec4f(geom.r, max(geom.g, geom.r), 0.0, 0.0);
  }
  o.history = o.color;
  return o;
}
`;

/**
 * Whose turn it is in the shadow map: one texel of every 4 x 4 block of its lattice a frame, in an order that spreads
 * successive frames over the block; with a longer period, only in every second or third ... block (diagonals) a round.
 */
const SHADOW_TURN_WGSL = /* wgsl */ `
const SHADOW_TURN = array<i32, 16>(0, 10, 2, 8, 5, 15, 7, 13, 1, 11, 3, 9, 4, 14, 6, 12);
/// Where the first texel of the map lies on the lattice (modulo the pattern).
fn shadowTurnFrom() -> vec2i { return vec2i(i32(atmo.shadowMap.w) & 63, i32(atmo.shadowMap.w) >> 6u); }
/// The texel of the map whose turn it is that lies at 'at' in the scratch target. (At the edges some lie beside the map.)
fn shadowTurnTexel(at: vec2i) -> vec2i {
  let phase = i32(atmo.shadowMap.x);
  let rounds = i32(atmo.shadowMap.y);
  let inBlock = SHADOW_TURN[phase & 15];
  let row = at.y + (shadowTurnFrom().y >> 2u);
  let first = (((phase >> 4u) - row) % rounds + rounds) % rounds;
  return vec2i(4 * (at.x * rounds + first) + (inBlock & 3), 4 * row + (inBlock >> 2u)) - shadowTurnFrom();
}
`;

/**
 * Near-field cloud shadow map: orthographic along the projection direction (the sun's, kept a few degrees
 * above the horizon of the map centre). Two targets per texel, for the line through it:
 *   0 ('clouds.shadowMap', the render core's deferred lighting):
 *       r = optical depth of the whole cloud layer along the line AS THE GROUND SEES IT: of the light a
 *           cloud takes out of the direct beam, part comes down diffusely; r is -log of the share of the
 *           sun's illuminance that arrives either way (two-stream), so that the ground under an overcast
 *           is dim, not black;
 *       g = distance along the line (from the map plane, towards the sun) where the cloud begins,
 *       b = r / depth of the cloud along the line (1 / m),
 *       a = the direct beam's own optical depth divided by r (>= 1).
 *     A point at distance s along its line has  tau = clamp((g - s) b, 0, r)  between it and the sun.
 *   1 (the package's own lookups: clouds, air, aerial volume): moments of the extinction over altitude,
 *       r = optical depth of the direct beam, g = r x mean altitude, b = r x mean squared altitude
 *       (altitudes as fractions of the cloud shell), a = r x the depth that the diffuse light has to cross (that of
 *       the clouds themselves, whatever gaps the beam finds). Unlike a front distance these interpolate: a bilinear
 *       lookup between a cloudy and a clear texel is a thinner cloud at the same height, not a ramp.
 * The line is marched in two parts (the low shell with two thirds of the steps, the shell above it with the
 * rest); the number of steps grows as the sun gets low and the share of texels refreshed per frame falls
 * with it and with the governor's quality scale (1/32 to 1/192 of them every second frame; 1/16 to 1/96 every frame in a
 * time warp). `packed` = true: those texels, side by side in the
 * corner of a scratch target, from where CLOUD_SHADOW_PLACE_FS_WGSL takes each to its place (marched where they lie,
 * one here and one there, a GPU would run them in groups that are all but empty); false: every texel of the maps that
 * is drawn over (all of them, or what has come into reach).
 * Bindings (group 1): 0 = AtmoU, 1 = coverage, 2 = base noise, 9 = the wide coverage, 10-14 = the field of the low clouds,
 * 15-17 = the tiles of the far clouds and their sampler.
 */
export function cloudShadowFsWgsl(packed: boolean): string {
  return /* wgsl */ `
${cloudHeader()}
${SHADOW_TURN_WGSL}

struct ShadowOut {
  @location(0) core: vec4f,
  @location(1) moments: vec4f,
}

@fragment fn fs(in: FullscreenOut) -> ShadowOut {
  let n = i32(atmo.shadowMap.z);
  let pix = ${packed ? 'shadowTurnTexel(vec2i(in.position.xy))' : 'vec2i(in.position.xy)'};
  var o: ShadowOut;
  let bi = u32(atmo.bodies.z);
  let he = atmo.shadowOrigin.w;
  let texel = 2.0 * he / f32(n);
  // (The map is narrower along v than along u by shadowFilter.y: see CloudSystem.placeShadow.)
  let vScale = atmo.shadowFilter.y;
  let qm = ((vec2f(pix) + 0.5) / f32(n) * 2.0 - 1.0) * vec2f(he, he * vScale);
  let dir = atmo.shadowL.xyz;
  let p0 = atmo.shadowOrigin.xyz + atmo.shadowU.xyz * qm.x + atmo.shadowV.xyz * qm.y;
  let pc = p0 - frame.bodies[bi].center.xyz;
  let dist = length(pc);
  let b = dot(pc, dir);
  let zb = atmo.cloudShell.z;
  let zt = atmo.cloudShell.w;
  let rTop = atmo.cloudShell.y;
  let rBot = atmo.cloudShell.x;
  let rMid = rBot + cloudLowCeiling() - zb;
  o.core = vec4f(0.0, -3.0e30, 0.0, 1.0);
  o.moments = vec4f(0.0);
  let discTop = b * b - (dist - rTop) * (dist + rTop);
  if (discTop <= 0.0) { return o; }
  let sTop = -b + sqrt(discTop);
  // The sun-side crossing of the layer: from where the line leaves the bottom sphere (or from its perigee
  // when it passes above the bottom) to where it leaves the top; the low shell ends at the middle sphere.
  let discBot = b * b - (dist - rBot) * (dist + rBot);
  var sBot = -b;
  if (discBot > 0.0) { sBot = -b + sqrt(discBot); }
  let discMid = b * b - (dist - rMid) * (dist + rMid);
  var sMid = sBot;
  if (discMid > 0.0) { sMid = clamp(-b + sqrt(discMid), sBot, sTop); }
  let count = max(i32(atmo.shadowU.w), 6);
  var nLow = (count * 2) / 3;
  if (sMid <= sBot + 1.0) { nLow = 0; }
  let nUp = count - nLow;
  let rb = frame.bodies[bi].center.w;
  var tau = 0.0;
  var m1 = 0.0;
  var m2 = 0.0;
  var sFront = sBot;
  var sBack = sTop;
  var found = false;
  var closed = 0.0;   // optical-depth-weighted: how closed the cover around the line's clouds is
  var filled = 0.0;   // optical depth of the clouds in it, in the mean over the texel
  var col: CloudColumn;
  var sCol = 0.0;
  let along = sqrt(max(1.0 - atmo.shadowV.w * atmo.shadowV.w, 0.0));
  // (Where the eye sees sheets, their shade: each kind where the line meets its surface.)
  let sheets = length(p0 + dir * sMid) > sheetFrom(atmo.shadowL.w) * mix(0.8, 1.25, blueNoise(vec2u(pix)).x);
  for (var kind = 0; kind < select(0, 2, sheets); kind++) {
    var s = select(sMid, sTop, kind == 0);
    var at: SheetAt;
    for (var i = 0; i < 3; i++) {
      at = sheetPlaceLevel(bi, p0 + dir * s, max(texel, atmo.shadowFilter.x));
      let r = rb + clamp(sheetTop(at, kind, rb), zb, zt);
      s = -b + sqrt(max(b * b - (dist - r) * (dist + r), 0.0));
    }
    let c = sheetCloud(at, kind, rb);
    if (c.frac * c.tau <= 0.0) { continue; }
    let x = c.tau / max(dot(normalize(p0 + dir * s - frame.bodies[bi].center.xyz), dir), 0.05);
    let dtau = -log(max(1.0 - c.frac * (1.0 - exp(-x)), 1e-9));
    let hn = saturate((length(p0 + dir * s - frame.bodies[bi].center.xyz) - rb - zb) / (zt - zb));
    tau += dtau;
    m1 += dtau * hn;
    m2 += dtau * hn * hn;
    closed += dtau * cloudClosed(max(c.cover, select(0.0, c.frac, kind == 0)));
    filled += c.frac * x;
    if (!found) { sFront = s; found = true; }
    sBack = s - 800.0;
  }
  for (var i = select(0, count, sheets); i < count; i++) {
    // From the sun side downwards: first the upper shell, then the low one.
    var ds = (sTop - sMid) / f32(max(nUp, 1));
    var s = sTop - (f32(i) + 0.5) * ds;
    if (i >= nUp) {
      ds = (sMid - sBot) / f32(max(nLow, 1));
      s = sMid - (f32(i - nUp) + 0.5) * ds;
    }
    let pos = p0 + dir * s;
    let h = length(pos - frame.bodies[bi].center.xyz) - rb;
    let q = cloudNoiseVec(bi, pos);
    // (Band-limited to what the screen resolves and to what the steps can carry: a map finer than the
    // pixels that read it, or than its own sampling along the line, would alias.)
    // (Where a texel is still drawn out along the ground under a low sun - near the ground, where the
    // layer's height takes most of the map's extent along v - the density is read as wide as the texel is
    // long there, up to four times: a cloud edge sharp from one texel row to the next would be a comb.)
    // (And under a low sun two and a half texels wide, and as wide as a whole step is long: a line then runs tens of
    // kilometres through the layer in steps of kilometres, and whatever is finer than a step is met by one line and
    // missed by the next: a comb of lanes one texel wide behind every cloud.)
    let lowSun = cloudLowSun();
    let fp = max(max(texel * max(clamp(atmo.shadowFilter.w, 1.0, 4.0), 1.0 + 1.5 * lowSun), atmo.shadowFilter.x), mix(0.3, 1.0, lowSun) * ds);
    // (The weather changes over kilometres: it is read again only where the line has come some way over the ground.)
    if (i == 0 || i == nUp || abs(s - sCol) * along > max(400.0, 0.5 * fp)) {
      col = cloudColumnAt(bi, pos, q, fp, select(zb, cloudLowCeiling(), i < nUp), true);
      sCol = s;
    }
    let den = cloudDensityAt(col, h, q, fp, false);
    if (den.sigma > 0.0) {
      // The footprint's mean transmittance over the step (fractional cover included), as an optical depth.
      let dtau = -log(max(1.0 - den.frac * (1.0 - exp(-den.sigma * ds)), 1e-9));
      let hn = saturate((h - zb) / (zt - zb));
      tau += dtau;
      m1 += dtau * hn;
      m2 += dtau * hn * hn;
      closed += dtau * cloudClosed(max(col.mean, col.amtUp));
      filled += den.frac * den.sigma * ds;
      if (!found) { sFront = s + 0.5 * ds; found = true; }
      sBack = s - 0.5 * ds;
    }
  }
  // (Clear: no extinction. The front distance of such a texel only matters when a lookup interpolates it
  // with a cloudy neighbour: the top of the layer stands in for it, which keeps that blend smooth.)
  o.core = vec4f(0.0, sTop / vScale, 0.0, 1.0);
  if (!found) { return o; }
  tau = min(tau, 400.0);
  // What reaches the ground in a cloud's shadow: the diffusely transmitted light (two-stream), and what the
  // lit sides of the clouds around send into it (CLOUD_FILL of the sun's illuminance: the diffuse light under
  // a sky with clouds is brighter and whiter than under a clear one).
  let kd = atmo.cloudLight.y;
  let direct = exp(-tau);
  // (The diffuse light crosses the clouds, not the mean of clouds and gaps that the beam meets: where a line under a
  // low sun runs in wide steps, that mean of a closed deck is a thin cloud.)
  let depth = max(filled / max(1.0 - direct, 1e-4), tau);
  let passes = cloudBaseShare(closed / max(tau, 1e-6)) / (1.0 + kd * depth);
  let total = min(direct + (1.0 - direct) * (passes + CLOUD_FILL), 1.0);
  let tauGround = -log(max(total, 1e-9));
  // (The beam's optical depth as the map hands it on is capped where a texel is drawn out along the
  // ground: a beam that goes from all to nothing inside one interpolated texel draws the texel lattice as
  // saw teeth. A cap of 2.5 leaves a shadow's core 8 % of the beam and lets its edge fall off over the texel.)
  let beamCap = mix(2.5, 400.0, 1.0 - smoothstep(1.5, 4.0, atmo.shadowFilter.w));
  // (Distances along the line in the render core's units: its projection axis is cross(u, v) with v
  // longer than unit by 1 / vScale.)
  o.core = vec4f(tauGround, sFront / vScale, tauGround * vScale / max(sFront - sBack, 50.0), max(min(tau, beamCap) / max(tauGround, 1e-6), 1.0));
  let scale = min(tau, 60.0) / max(tau, 1e-6);
  // (As the depth of a slab that passes as much; from a hundred on it is dark whatever the depth.)
  o.moments = vec4f(tau, m1, m2, tau * min((1.0 / max(passes, 1e-3) - 1.0) / max(kd, 1e-3), 100.0)) * scale;
  return o;
}
`;
}

/**
 * The map the render core reads ('clouds.shadowMap'), filtered from the marched one. Bindings (group 1):
 * 0 = AtmoU, 1 = the marched map (r, g, b, a as cloudShadowFsWgsl writes them).
 *
 * The core interpolates one bilinear tap and takes exp() of what it reads. A map that goes from no cloud
 * to an optical depth of tens within one texel therefore draws the texel lattice: the edge of a shadow
 * lies where the interpolated depth crosses about one, a fraction of a texel from the cloudy texel, and
 * follows the hyperbolas of the bilinear weights (staircases from orbit, combs and saw teeth under a low
 * sun, where a texel is drawn out along the ground). Here every texel becomes the mean TRANSMITTANCE over a
 * tent around it (beam and total separately: the shadow's penumbra, which is what a sun of finite size and
 * the light scattered forward around a cloud give), wider across the sun's azimuth when the sun is low.
 * Neighbouring texels then differ little and the core's interpolation of them is smooth. The depth
 * channels follow: the front distance and the cloud's depth along the line are the means over the cloudy
 * taps, weighted by their optical depth, and b = r / depth again, so that `clamp((g - s) b, 0, r)` still
 * gives the whole r below the cloud and a share of it inside.
 */
export const CLOUD_SHADOW_FILTER_FS_WGSL = /* wgsl */ `
${ATMO_UNIFORM_WGSL}
@group(1) @binding(0) var<uniform> atmo: AtmoU;
@group(1) @binding(1) var rawTex: texture_2d<f32>;

@fragment fn fs(in: FullscreenOut) -> @location(0) vec4f {
  let p = vec2i(in.position.xy);
  let n = i32(atmo.shadowMap.z);
  let hu = i32(atmo.shadowBlur.x);
  let hv = i32(atmo.shadowBlur.y);
  var wSum = 0.0;
  var total = 0.0;
  var beam = 0.0;
  var wCloud = 0.0;
  var front = 0.0;
  var depth = 0.0;
  for (var dy = -hv; dy <= hv; dy++) {
    for (var dx = -hu; dx <= hu; dx++) {
      let w = (1.0 - f32(abs(dx)) / f32(hu + 1)) * (1.0 - f32(abs(dy)) / f32(hv + 1));
      let m = textureLoad(rawTex, clamp(p + vec2i(dx, dy), vec2i(0), vec2i(n - 1)), 0);
      wSum += w;
      total += w * exp(-m.r);
      beam += w * exp(-m.r * max(m.a, 1.0));
      if (m.r > 1e-6 && m.b > 0.0) {
        let wc = w * m.r;
        wCloud += wc;
        front += wc * m.g;
        depth += wc * (m.r / m.b);
      }
    }
  }
  let own = textureLoad(rawTex, p, 0);
  let r = -log(max(total / wSum, 1e-9));
  if (r < 1e-6 || wCloud <= 0.0) { return vec4f(0.0, own.g, 0.0, 1.0); }
  let a = max(-log(max(beam / wSum, 1e-30)) / r, 1.0);
  return vec4f(r, front / wCloud, r / max(depth / wCloud, 1.0), a);
}
`;

/** Takes the texels marched into the corner of the scratch targets to their places in the maps. Bindings (group 1): 0 = AtmoU, 1, 2 = scratch. */
export const CLOUD_SHADOW_PLACE_FS_WGSL = /* wgsl */ `
${ATMO_UNIFORM_WGSL}
@group(1) @binding(0) var<uniform> atmo: AtmoU;
@group(1) @binding(1) var srcTex: texture_2d<f32>;
@group(1) @binding(2) var srcMomentTex: texture_2d<f32>;
${SHADOW_TURN_WGSL}
struct PlaceOut {
  @location(0) core: vec4f,
  @location(1) moments: vec4f,
}
@fragment fn fs(in: FullscreenOut) -> PlaceOut {
  let pix = vec2i(in.position.xy);
  let block = (pix + shadowTurnFrom()) >> vec2u(2u);
  let at = vec2i(block.x / i32(atmo.shadowMap.y), block.y - (shadowTurnFrom().y >> 2u));
  if (any(shadowTurnTexel(at) != pix)) { discard; }
  return PlaceOut(textureLoad(srcTex, at, 0), textureLoad(srcMomentTex, at, 0));
}
`;

/**
 * One level of the moment map from the level before it: of 2 x 2 texels the depth that passes the mean of their light (half
 * open is half the light, not half the depth), and the moments for it. Binding (group 1): 0 = that level.
 */
export const CLOUD_SHADOW_MIP_FS_WGSL = /* wgsl */ `
@group(1) @binding(0) var srcTex: texture_2d<f32>;
@fragment fn fs(in: FullscreenOut) -> @location(0) vec4f {
  let at = 2 * vec2i(in.position.xy);
  let m = array<vec4f, 4>(textureLoad(srcTex, at, 0), textureLoad(srcTex, at + vec2i(1, 0), 0), textureLoad(srcTex, at + vec2i(0, 1), 0), textureLoad(srcTex, at + vec2i(1, 1), 0));
  let sum = m[0] + m[1] + m[2] + m[3];
  if (sum.r < 1e-4) { return vec4f(0.0); }
  let least = min(min(m[0].r, m[1].r), min(m[2].r, m[3].r));
  let depth = least - log(0.25 * (exp(least - m[0].r) + exp(least - m[1].r) + exp(least - m[2].r) + exp(least - m[3].r)));
  return sum * (depth / sum.r);
}
`;

/**
 * One-off noise generation (compute). Group 0: binding 0 = output (texture_storage_3d rgba16float),
 * binding 1 = uniform (x = resolution, y = 0 base / 1 billows / 2 waves).
 *   base (128^3):  r = the shape noise: Perlin-Worley (a Perlin fBm dilated by Worley cells) eroded by a
 *                      Worley fBm of three higher octaves: connected billowing bodies,
 *                  g = Worley fBm, 4 / 8 / 16 cells per tile (mesoscale cells),
 *                  b = smooth Perlin fBm (weather scale, warp),
 *                  a = Worley fBm, 10 / 20 / 40 cells per tile (fine cells, fibres)
 *   billows (128^3): Worley noise of 4, 8, 16, 32 cells per tile
 *   waves (64^3):  rgb = a smooth vector, a = a slow scalar
 * All channels tile seamlessly; lattice values come from the engine's integer hash, so the textures are
 * the same on every run.
 */
export const CLOUD_NOISE_COMPUTE_WGSL = /* wgsl */ `
#include "hash"
struct NoiseU { size: vec4u }
@group(0) @binding(0) var outTex: texture_storage_3d<rgba16float, write>;
@group(0) @binding(1) var<uniform> gen: NoiseU;

fn wrapCell(c: vec3i, period: i32) -> vec3i { return ((c % period) + period) % period; }

fn cellPoint(c: vec3i, period: i32, seed: i32) -> vec3f {
  let w = wrapCell(c, period);
  let h1 = hash4(w.x, w.y, w.z, seed);
  let h2 = hash_u32(h1);
  let h3 = hash_u32(h2);
  return vec3f(hash_to_unit(h1), hash_to_unit(h2), hash_to_unit(h3));
}

/// Inverted Worley noise (1 at a feature point, 0 one cell away), periodic over 'period' cells.
fn worley(p: vec3f, period: i32, seed: i32) -> f32 {
  let ci = vec3i(floor(p));
  let f = fract(p);
  var dmin = 10.0;
  for (var z = -1; z <= 1; z++) {
    for (var y = -1; y <= 1; y++) {
      for (var x = -1; x <= 1; x++) {
        let o = vec3i(x, y, z);
        let pt = cellPoint(ci + o, period, seed) + vec3f(o) - f;
        dmin = min(dmin, dot(pt, pt));
      }
    }
  }
  return 1.0 - min(sqrt(dmin), 1.0);
}
fn worleyFbm(p: vec3f, freq: i32, seed: i32) -> f32 {
  return worley(p * f32(freq), freq, seed) * 0.625 + worley(p * f32(freq * 2), freq * 2, seed + 1) * 0.25 + worley(p * f32(freq * 4), freq * 4, seed + 2) * 0.125;
}

fn gradient(c: vec3i, period: i32, seed: i32) -> vec3f {
  let w = wrapCell(c, period);
  let h = hash4(w.x, w.y, w.z, seed);
  let z = hash_to_unit(h) * 2.0 - 1.0;
  let a = hash_to_unit(hash_u32(h)) * 6.28318530718;
  let r = sqrt(max(1.0 - z * z, 0.0));
  return vec3f(r * cos(a), r * sin(a), z);
}
/// Gradient noise in about [-1, 1], periodic over 'period' cells.
fn perlin(p: vec3f, period: i32, seed: i32) -> f32 {
  let i = vec3i(floor(p));
  let f = fract(p);
  let u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  var n: array<f32, 8>;
  for (var k = 0; k < 8; k++) {
    let o = vec3i(k & 1, (k >> 1) & 1, (k >> 2) & 1);
    n[k] = dot(gradient(i + o, period, seed), f - vec3f(o));
  }
  let x0 = mix(n[0], n[1], u.x);
  let x1 = mix(n[2], n[3], u.x);
  let x2 = mix(n[4], n[5], u.x);
  let x3 = mix(n[6], n[7], u.x);
  return mix(mix(x0, x1, u.y), mix(x2, x3, u.y), u.z) * 1.6;
}
fn perlinFbm(p: vec3f, freq: i32, octaves: i32, seed: i32) -> f32 {
  var s = 0.0;
  var a = 0.5;
  var fq = freq;
  for (var o = 0; o < octaves; o++) {
    s += a * perlin(p * f32(fq), fq, seed + o);
    fq *= 2;
    a *= 0.5;
  }
  return s;
}

@compute @workgroup_size(4, 4, 4)
fn main(@builtin(global_invocation_id) id: vec3u) {
  let n = gen.size.x;
  if (any(id >= vec3u(n))) { return; }
  let p = (vec3f(id) + 0.5) / f32(n);
  var v = vec4f(0.0);
  if (gen.size.y == 0u) {
    let pf = saturate(perlinFbm(p, 3, 5, 11) * 0.75 + 0.5);
    let wf = worleyFbm(p, 3, 31);
    // Perlin-Worley: the Perlin field dilated by the inverted Worley cells (billows that stay connected),
    // then eroded by three higher Worley octaves (the cauliflower).
    let pw = saturate((pf - (wf - 1.0)) / (2.0 - wf));
    let hf = worleyFbm(p, 6, 211) * 0.6 + worleyFbm(p, 12, 223) * 0.4;
    v.r = saturate((pw - (1.0 - hf) * 0.55) / (1.0 - (1.0 - hf) * 0.55));
    v.g = worleyFbm(p, 4, 57);
    v.b = saturate(perlinFbm(p, 3, 4, 83) * 0.8 + 0.5);
    v.a = worleyFbm(p, 10, 101);
  } else if (gen.size.y == 1u) {
    v = vec4f(worley(p * 4.0, 4, 301), worley(p * 8.0, 8, 302), worley(p * 16.0, 16, 303), worley(p * 32.0, 32, 304));
  } else {
    // (Nothing finer than eight texels: between two of them the lookup is a straight line, and a wall bent by it a saw.)
    for (var c = 0; c < 3; c++) { v[c] = 0.5 + 0.3875 * (perlin(p * 4.0, 4, 401 + c) + 0.45 * perlin(p * 8.0, 8, 411 + c)); }
    v.a = saturate(0.5 + 0.7 * perlin(p * 2.0, 2, 431) + 0.35 * perlin(p * 5.0, 5, 433));
  }
  textureStore(outTex, id, v);
}
`;

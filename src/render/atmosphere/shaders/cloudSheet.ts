/**
 * Clouds seen from so far above that a pixel is wider than their billows: each of the two kinds (the sheets of the
 * weather map, the small clouds under them) is a surface with an optical depth and a cover, met once by a ray, in place
 * of a march. Everything is a function of the place, the map and the size of the pixel there.
 */
import { SHEET_HIGH_WGSL, SHEET_LOW_WGSL } from './sheetField';

/**
 * The high clouds at a place. Needs the frame, `atmo`, the coverage map, `atmoCoverageWide` (per block of 8 x 8 texels of it and its
 * mips: r = mean coverage, g = mean of coverage^2, b = mean of coverage x cloud top; CloudSystem.buildCoverageWide), `windTile` and
 * `sheetSampler`.
 */
export const CLOUD_SHEET_WGSL = /* wgsl */ `
/// One kind of cloud at a place.
struct SheetCloud {
  tau: f32,    // vertical optical depth of the covered part
  top: f32,    // altitude of its surface (m)
  frac: f32,   // share of the pixel that is covered
  cover: f32,  // cover of the low clouds in the weather around it
}
/// A place on the shell and what a pixel covers there.
struct SheetAt {
  n: vec3f,        // direction from the body's centre, noise frame
  q: vec3f,        // the place relative to the eye, noise frame (m)
  ax: vec3f,       // the pixel across and along the line of sight (m), noise frame
  ay: vec3f,
  across: f32,     // their lengths
  along: f32,
}
/// ... on one chart of the body: metres along it, the pixel there, and its axes on the ground (noise frame; x is the east, but for a turn of
/// up to 60 degrees near the poles). The charts are the faces of a cube, and of the two at the poles each quarter with its own east.
struct SheetPlane { p: vec2f, dx: vec2f, dy: vec2f, ex: vec3f, ey: vec3f }

/// A direction in the axes of a chart, z out of its face.
fn sheetInto(v: vec3f, chart: i32, turn: f32) -> vec3f {
  switch chart {
    case 0: { return v.yzx; }
    case 1: { return vec3f(-v.x, v.z, v.y); }
    case 2: { return vec3f(turn * v.y, -turn * v.x, v.z); }
    default: { return vec3f(-turn * v.x, -turn * v.y, v.z); }
  }
}
fn sheetOut(v: vec3f, chart: i32, turn: f32) -> vec3f {
  switch chart {
    case 0: { return v.zxy; }
    case 1: { return vec3f(-v.x, v.z, v.y); }
    case 2: { return vec3f(-turn * v.y, turn * v.x, v.z); }
    default: { return vec3f(-turn * v.x, -turn * v.y, v.z); }
  }
}
fn sheetPlane(at: SheetAt, chart: i32, rb: f32) -> SheetPlane {
  let side = select(at.n.x, at.n.y, chart == 3);
  let turn = select(-1.0, 1.0, side * at.n.z >= 0.0);
  let c = sheetInto(at.n, chart, turn);
  let x = sheetInto(at.ax, chart, turn);
  let y = sheetInto(at.ay, chart, turn);
  let w = 1.0 / (c.z * c.z + c.xy * c.xy);
  var o: SheetPlane;
  // (Equal angles: patterns are up to a third narrower one way towards the edges of a face. No two charts show the same clouds.)
  o.p = rb * (atan(c.xy / c.z) + vec2f(f32(chart) * 1.7 + select(0.0, 0.9, chart > 1 && side < 0.0), select(0.0, 2.3, c.z < 0.0)));
  o.dx = (c.z * x.xy - c.xy * x.z) * w;
  o.dy = (c.z * y.xy - c.xy * y.z) * w;
  let up = normalize(c);
  let ex = normalize(vec3f(up.z, 0.0, -up.x));
  o.ex = sheetOut(ex, chart, turn);
  o.ey = sheetOut(cross(up, ex) * sign(up.z), chart, turn);
  return o;
}
/// A tile of patterns, 'size' metres wide, turned by (cos, sin).
fn sheetTex(tile: texture_2d<f32>, f: SheetPlane, size: f32, turn: vec2f, shift: vec2f, sharp: f32) -> vec4f {
  let m = mat2x2f(turn.x, turn.y, -turn.y, turn.x) * (1.0 / size);
  return textureSampleGrad(tile, sheetSampler, m * f.p + shift, m * f.dx * sharp, m * f.dy * sharp);
}
/// The weather map there or 'way' (m, noise frame, level) beside it, at the size of the pixel, from a mip level on: cover, cloud
/// top (m), and the share of the pixel that this is. (A pixel of many texels sees clear sky and weather systems together, and their
/// mean is a middling cover that exists nowhere: thin where the systems are thick, low where they are tall. What counts is the
/// cloudy part of it.)
fn sheetMap(at: SheetAt, way: vec3f, least: f32) -> vec3f {
  let n = normalize(at.n + way / frame.bodies[u32(atmo.bodies.z)].center.w);
  let fixed = vec3f(atmo.noiseRot.x * n.x - atmo.noiseRot.y * n.y, atmo.noiseRot.x * n.y + atmo.noiseRot.y * n.x, n.z);
  let uv = vec2f(atan2(fixed.y, fixed.x) / TWO_PI + 0.5, clamp(acos(clamp(fixed.z, -1.0, 1.0)) / PI, 0.0005, 0.9995));
  let texel = TWO_PI * frame.bodies[u32(atmo.bodies.z)].center.w / atmo.noiseRot.w;
  let own = log2(max(sqrt(at.across * at.along) / texel, 1.0));
  let m = cloudMapSmooth(uv, clamp(own, least, 5.0));
  var o = vec3f(m, 1.0);
  let part = saturate(own - 2.0);
  if (part > 0.0) {
    let w = textureSampleLevel(atmoCoverageWide, linearRepeat, uv, max(own - 3.0, 0.0));
    let mean = mix(m.x, w.r, part);
    o = vec3f(mean, m.y, 1.0);
    if (w.r > 0.004) {
      o.x = max(mix(m.x, clamp(w.g / w.r, w.r, 1.0), part), 1e-4);
      o = vec3f(o.x, mix(m.y, clamp(w.b / w.r, m.y, 1.0), part), mean / o.x);
    }
  }
  return vec3f(o.x, o.y * 12750.0, o.z);
}
/// How much each chart counts at a place: one alone, but for a band along the edges. Their patterns are blended there before they become
/// clouds, and keep their strength: two clouds half seen through each other would be a pale lane across the sky.
fn sheetCharts(n: vec3f) -> vec4f {
  let a = abs(n);
  let w = saturate((a / max(a.x, max(a.y, a.z)) - 0.93) / 0.07);
  let q = saturate((a.xy / max(max(a.x, a.y), 1e-6) - 0.93) / 0.07);
  return vec4f(w.xy, w.z * q / max(q.x + q.y, 1e-6)) / (w.x + w.y + w.z);
}
${SHEET_HIGH_WGSL}
/// A place as wide as long, seen from nowhere.
fn sheetPlaceLevel(bi: u32, pos: vec3f, width: f32) -> SheetAt {
  var o: SheetAt;
  let up = normalize(pos - frame.bodies[bi].center.xyz);
  let side = normalize(cross(up, select(vec3f(0.0, 0.0, 1.0), vec3f(1.0, 0.0, 0.0), abs(up.z) > 0.7)));
  o.n = cloudNoiseVec(bi, up);
  o.q = cloudNoiseVec(bi, pos);
  o.across = width;
  o.along = width;
  o.ax = cloudNoiseVec(bi, side) * width;
  o.ay = cloudNoiseVec(bi, cross(up, side)) * width;
  return o;
}
`;

/** Both kinds of far cloud at a place, as an eye above them sees it. Needs the above and the field of the low clouds. */
export const CLOUD_SHEETS_WGSL = /* wgsl */ `
${SHEET_LOW_WGSL}
/// How high (m) the clouds of a kind reach at a place, without their smaller relief: 0 = the sheets of the weather map, 1 = the small ones.
fn sheetTop(at: SheetAt, kind: i32, rb: f32) -> f32 {
  if (kind == 1) { return sheetLowTop(at); }
  return sheetHighTop(at, rb);
}
fn sheetCloud(at: SheetAt, kind: i32, rb: f32) -> SheetCloud {
  if (kind == 0) { return sheetHighAt(at, rb); }
  return sheetLowAt(at, rb);
}
fn sheetPlaceAt(bi: u32, pos: vec3f, d: vec3f, width: f32) -> SheetAt {
  var o: SheetAt;
  let up = normalize(pos - frame.bodies[bi].center.xyz);
  let mv = clamp(-dot(up, d), 0.02, 1.0);
  let level = normalize(d + up * mv + vec3f(1e-6));
  o.n = cloudNoiseVec(bi, up);
  o.q = cloudNoiseVec(bi, pos);
  o.across = width;
  o.along = width / mv;
  o.ax = cloudNoiseVec(bi, cross(level, up)) * o.across;
  o.ay = cloudNoiseVec(bi, level) * o.along;
  return o;
}
/// Width (m) of a pixel from which on clouds of the scale 1 are sheets.
const SHEET_PIXEL = 220.0;
/// How far from the eye (m) clouds are sheets: where a pixel is wider than their billows, and the further the less the eye is above them all.
fn sheetFrom(bi: u32, pixelAngle: f32) -> f32 {
  let over = select(frame.bodies[bi].sunDir.w, atmo.shapeAlt[bi], atmoShaped(bi)) - atmo.cloudShell.w;
  return select(SHEET_PIXEL * max(sheetScale(), field.look.x) / pixelAngle * max(40000.0 * sheetScale() / max(over, 1.0), 1.0), 1.0e30, over <= 0.0);
}
/// Of the light that drops throw out of its way most goes on ahead, by less than a pixel from here: what lies under a cloud is seen
/// through this share of its optical depth.
fn cloudAhead() -> f32 {
  let turned = atmo.cloudLight.y / 0.75;   // (1 - g; and 1 - g^2 of the light is turned out of its way)
  return turned * (2.0 - turned);
}
/// The same a way 'e' (m, noise frame, level) further.
fn sheetMoved(at: SheetAt, e: vec3f, rb: f32) -> SheetAt {
  var o = at;
  o.n = normalize(at.n + e / rb);
  o.q = at.q + e;
  return o;
}
`;

/** The clouds of a ray as sheets. Needs the above and the tables of the light. */
export const CLOUD_SHEET_RAY_WGSL = /* wgsl */ `
/// Most steps of height in which a ray looks for the surface of a kind of cloud.
const SHEET_TURNS = vec2f(6.0, 12.0);
const SHEET_SHADES = 3;
const SHEET_WAYS = array<f32, 3>(2.5, 6.0, 14.0);
/// Radiance per unit of opacity of a level layer whose surface rises by 'slope' towards the sun and has 'shadow' of the sun's light.
fn sheetLight(bi: u32, pos: vec3f, up: vec3f, d: vec3f, c: SheetCloud, slope: f32, shadow: f32, phase: vec3f) -> vec3f {
  let rb = frame.bodies[bi].center.w;
  let h = clamp(c.top, 0.0, atmo.cloudShell.w);
  let sunDir = frame.bodies[bi].sunDir.xyz;
  let muS = dot(up, sunDir);
  let mu0 = saturate(muS);
  let tau = max(c.tau, 1e-3);
  let kd = atmo.cloudLight.y;
  let cosS = saturate((mu0 - slope * sqrt(max(1.0 - mu0 * mu0, 0.0))) / sqrt(1.0 + slope * slope));
  let cosV = clamp(-dot(up, d), 0.05, 1.0);
  let x = tau / cosV;
  let seg = max(1.0 - exp(-x), 1e-4);
  let refl = kd * tau / (1.0 + kd * tau) / seg;
  let seen = atmoSunVisibility(pos, sunDir, bi);
  var J = vec3f(0.0);
  if (seen.x > 0.0) {
    let rs = clamp(cosV / max(cosS, 1e-3), 0.0, 200.0);
    var low = 0.0;
    var bk = 1.0;
    for (var j = 0; j < 3; j++) {
      let rj = rs * bk;
      low += phase[j] * (1.0 - exp(-(1.0 + rj) * x)) / ((1.0 + rj) * seg);
      bk *= atmo.cloudDeep.z;
    }
    low *= step(1e-3, cosS) * mix(0.3, 1.0, shadow);
    let high = atmo.cloudLight.x * max(cosS * shadow, 0.12 * mu0) * refl / PI;
    J = frame.sunIlluminance.rgb * atmosphereSunTransmittance(transLut, bi, rb + h, muS) * (seen.x * (low + high));
  }
  // (From the sky and the ground, each through the cloud in between: a mean free path of it for the one.)
  let skyUv = skyIrradianceUvFromRMuS(rb + h, muS, rb, frame.bodies[bi].prevCenter.w);
  let layer = i32(frame.bodies[bi].fixedX.w);
  let star = textureSampleLevel(irradianceLut, linearClamp, skyUv, layer, 0.0).rgb * seen.y;
  let night = cloudNightIrradiance(transLut, irradianceLut, bi, up, rb + h, star);
  let all = star + night;
  let shade = textureSampleLevel(irradianceLut, linearClamp, skyUv, layer + atmo.layers.z, 0.0).rgb * seen.y + night;
  let ground = (all + frame.sunIlluminance.rgb * atmosphereSunTransmittance(transLut, bi, rb, muS) * (mu0 * seen.x * (1.0 - 0.7 * c.cover))) * atmo.cloudDeep.x;
  let band = 0.6 * (1.0 - mu0) * saturate(0.5 - 0.5 * dot(d, sunDir));
  let under = max(tau - min(1.0, 0.5 * tau), 0.0);
  return J + (shade * ((1.0 + kd * under) * (1.0 + band)) + ground * (1.0 + kd * (tau - under))) * (atmo.cloudDeep.y / (PI * (1.0 + kd * tau)));
}

/// The way of a ray down to a height, or to its lowest point.
fn sheetWayDown(ray: AtmoRay, rb: f32, h: f32, lowest: f32) -> f32 {
  let m = atmoRaySphere(ray.r, ray.h - h, ray.mu, rb + h);
  return select(lowest, max(m.x, 0.0), m.y > m.x);
}
/// How high the clouds of a kind reach where it comes to that height.
fn sheetTopOnRay(bi: u32, d: vec3f, ray: AtmoRay, kind: i32, pixelAngle: f32, h: f32, lowest: f32) -> f32 {
  let rb = frame.bodies[bi].center.w;
  let t = ray.t0 + sheetWayDown(ray, rb, h, lowest);
  return sheetTop(sheetPlaceAt(bi, d * t, d, t * pixelAngle), kind, rb);
}
/// Where a ray, which has to come from above, first meets the surface of a kind of cloud: the way from its start, or < 0. Down from the
/// roof in steps of height to the first that ends under the clouds there, and then between that one and the one before.
fn sheetMeet(bi: u32, d: vec3f, ray: AtmoRay, kind: i32, pixelAngle: f32) -> f32 {
  let rb = frame.bodies[bi].center.w;
  let roof = select(cloudLowCeiling(), atmo.cloudShell.w, kind == 0);
  let least = select(atmo.cloudShell.z, sheetHighFloor(), kind == 0);
  let meets = atmoRaySphere(ray.r, ray.h - roof, ray.mu, rb + roof);
  if (meets.y <= meets.x || meets.y <= 0.0 || ray.mu >= 0.0) { return -1.0; }
  let side = ray.r * sqrt(max(1.0 - ray.mu * ray.mu, 0.0));
  let lowest = -ray.r * ray.mu;   // (the way to the ray's lowest point, which may lie over the clouds or in the ground)
  let bottom = max(least, side - rb);
  let level = side / (rb + roof);
  let turns = clamp(floor(1.5 / max(sqrt(max(1.0 - level * level, 0.0)), 0.05)), 2.0, SHEET_TURNS[kind]);
  var h = roof;
  var over = -1.0;
  for (var i = 1.0; i <= turns; i += 1.0) {
    let next = mix(roof, bottom, i / turns);
    let top = sheetTopOnRay(bi, d, ray, kind, pixelAngle, next, lowest);
    if (top >= next) {
      if (over < 0.0) { over = max(roof - top, 0.0); }
      var hit = mix(h, next, over / max(over + top - next, 1e-3));
      if (kind == 1) {
        // (Small clouds stand side by side like towers: between two heights their tops are no slope.)
        hit = next;
        for (var k = 0; k < 3; k++) {
          let half = 0.5 * (h + hit);
          if (sheetTopOnRay(bi, d, ray, kind, pixelAngle, half, lowest) >= half) { hit = half; } else { h = half; }
        }
      }
      return sheetWayDown(ray, rb, hit, lowest);
    }
    over = next - top;
    h = next;
  }
  return -1.0;
}

/// The clouds of a ray beyond distance tFrom from the eye, seen from above them all.
fn cloudSheets(bi: u32, d: vec3f, ray: AtmoRay, tFrom: f32, tScene: f32, pixelAngle: f32, phase: vec3f) -> CloudRay {
  var o: CloudRay;
  o.color = vec4f(0.0, 0.0, 0.0, 1.0);
  o.geom = vec3f(3.0e38);
  if (ray.len <= 0.0) { return o; }
  let rb = frame.bodies[bi].center.w;
  let sunDir = frame.bodies[bi].sunDir.xyz;
  let ahead = cloudAhead();
  // (The altitude of what stands behind the clouds: ground, a craft; far down where there is nothing.)
  let behind = tScene - ray.t0;
  if (behind <= 0.0) { return o; }
  var scene = -1.0e9;
  if (behind < 1.001 * ray.len) { scene = atmoRayAltitude(ray, behind); }
  var first = -1.0;
  var last = 0.0;
  var sum = vec3f(0.0);   // opacity, and weighted by it the way behind the first cloud and its square
  // Each kind where the ray comes down into it, and then once more at the ray's lowest point: along the limb a ray that has found
  // little runs on through what stands further on, and there is most of that.
  let lowest = -ray.r * ray.mu;
  var met = array<f32, 2>(-1.0, -1.0);
  for (var i = 0; i < 4 && o.color.a > 0.01; i++) {
    let kind = i & 1;
    let deepest = i > 1;
    if (!deepest) { met[kind] = sheetMeet(bi, d, ray, kind, pixelAngle); }
    if (met[kind] < 0.0 || ray.t0 + select(met[kind], lowest, deepest) < tFrom) { continue; }
    if (deepest && (lowest <= met[kind] + 10000.0 || lowest >= behind || atmoRayAltitude(ray, lowest) <= 0.0)) { continue; }
    let s = select(min(met[kind], behind), lowest, deepest);
    let pos = d * (ray.t0 + s);
    let at = sheetPlaceAt(bi, pos, d, (ray.t0 + s) * pixelAngle);
    let c = sheetCloud(at, kind, rb);
    if (deepest && c.top < atmoRayAltitude(ray, lowest)) { continue; }
    let up = normalize(pos - frame.bodies[bi].center.xyz);
    let cosV = max(-dot(up, d), 0.05);
    // (A mountain that stands in the cloud hides what lies under its slopes, not all of it at one height.)
    let thick = select(atmo.cloudHigh.y, sheetThick(c.tau), kind == 0);
    let clear = saturate((c.top - scene) / clamp(c.top - atmo.cloudShell.z, 200.0, thick));
    let way = clear * max(c.tau, 0.0) / cosV;
    let lit = c.frac * (1.0 - exp(-way));
    if (lit <= 0.002) { continue; }
    let mu0 = max(dot(up, sunDir), 0.02);
    let along = normalize(sunDir - up * dot(up, sunDir) + vec3f(1e-6));
    let e = cloudNoiseVec(bi, along);
    let tan = max(sqrt(max(1.0 - mu0 * mu0, 0.0)) / mu0, 1e-3);
    let ds = max(1.2 * sqrt(at.across * at.along), 150.0);
    let c1 = sheetCloud(sheetMoved(at, e * ds, rb), kind, rb);
    let slope = clamp((select(c.top - 300.0, c1.top, c1.frac > 0.02) - c.top) / ds, -1.5, 1.5);
    var shadow = 1.0;
    for (var k = 0; k < SHEET_SHADES; k++) {
      let run = ds * SHEET_WAYS[k];
      let ck = sheetCloud(sheetMoved(at, e * run, rb), kind, rb);
      let over = ck.top - (c.top + run / tan);
      shadow *= 1.0 - 0.75 * saturate(over / max(0.6 * ds / tan, 60.0) + 0.5) * ck.frac * (1.0 - exp(-0.5 * ck.tau));
    }
    // (Low clouds shade themselves and each other, with sides, hollows and gaps that a surface does not have.)
    let own = select(1.0, mix(0.7, 0.85, mu0), kind == 1);
    let light = sheetLight(bi, pos, up, d, c, slope, shadow * own, phase);
    let w = o.color.a * c.frac * (1.0 - exp(-ahead * way));
    o.color = vec4f(o.color.rgb + o.color.a * lit * light, o.color.a - w);
    if (first < 0.0) { first = ray.t0 + s; }
    last = max(last, ray.t0 + s);
    sum += w * vec3f(1.0, last - first, (last - first) * (last - first));
  }
  if (sum.x <= 1e-5) { return o; }
  // (The span that holds most of the opacity, as the march has it: a veil far over a deck does not put the deck's begin at the veil.)
  let mean = sum.y / sum.x;
  let spread = 2.0 * sqrt(max(sum.z / sum.x - mean * mean, 0.0)) + 250.0;
  o.geom = vec3f(first + max(mean - spread, 0.0), min(first + mean + spread, last + 500.0), first + mean);
  o.color = vec4f(o.color.rgb * frame.exposure.x, o.color.a);
  return o;
}
`;

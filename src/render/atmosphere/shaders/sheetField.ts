import { WARP_TILE } from './cloudField';

/** The sheets of the weather map: their optical depth, height and cover at a place (see cloudSheet.ts). */
export const SHEET_HIGH_WGSL = /* wgsl */ `
/// A tile's value, which is spread evenly over 0..1, with zero mean and unit deviation.
fn sheetUnit(v: vec4f) -> vec4f { return (v - 0.5) * 3.46; }
/// Domes of nearly one thickness, parted by narrow thin lanes.
fn sheetLane(v: f32) -> f32 { let q = 1.0 - v; return 1.6 * (0.25 - q * q * q); }
/// Size of the weather's patterns: 1 where its largest noise is 350 km wide, the scale that the lengths (m) here are written for.
fn sheetScale() -> f32 { return 1.0 / (350000.0 * atmo.noiseLarge.w); }
/// The plane with all lengths divided by 'scale'.
fn sheetScaled(f: SheetPlane, scale: f32) -> SheetPlane { return SheetPlane(f.p / scale, f.dx / scale, f.dy / scale, f.ex, f.ey); }

/// What the tile says of a place, in four sizes (each value spread evenly over 0..1), from the largest of them how high and how thick the
/// sheets are there in the large, and how far the folds carry the map's edges (m, noise frame).
struct SheetNoise { form: f32, a: vec4f, b: vec4f, k: vec4f, c: vec4f, fold: vec3f }
/// The largest lookup, bent by slow waves that no tile repeats; the waves also mix its channels differently from place to place.
fn sheetLarge(f: SheetPlane) -> SheetNoise {
  let p = sin(f.p.x / 331000.0 + 1.7 * sin(f.p.y / 517000.0 + 0.4));
  let q = sin(f.p.y / 289000.0 + 1.9 * sin(f.p.x / 443000.0 + 2.0));
  var g = f;
  g.p += 70000.0 * vec2f(q, p);
  var o: SheetNoise;
  o.a = sheetTex(windTile, g, 640000.0, vec2f(0.939, 0.343), vec2f(0.0), 1.0);
  let n = sheetUnit(o.a);
  o.form = 0.85 * n.x + 0.38 * p * n.z + 0.55 * q * n.w;
  return o;
}
/// All four, where the wind has carried the heights by 'aloft' and drawn them out by 'pull'.
fn sheetNoise(f: SheetPlane, aloft: f32, pull: f32) -> SheetNoise {
  var o = sheetLarge(f);
  let bend = (o.a.w - 0.5) * 70000.0;
  var g = f;
  g.p = f.p + vec2f(0.35 * bend + aloft, 0.25 * bend - 0.3 * aloft);
  o.b = sheetTex(windTile, g, 151000.0, vec2f(0.8776, 0.4794), vec2f(0.37, 0.0), pull);
  let sway = o.b.w - 0.5;
  g.p = f.p + vec2f(0.3 * bend + 1300.0 * sway, 2300.0 * sway - 0.2 * bend);
  o.k = sheetTex(windTile, g, 190000.0, vec2f(0.4085, 0.9128), vec2f(0.0), 0.75);
  g.p = f.p + vec2f(0.15 * bend + 1300.0 * sway + 0.2 * aloft, 2300.0 * (o.k.w - 0.5) - 0.06 * aloft);
  o.c = sheetTex(windTile, g, 41000.0, vec2f(0.9801, 0.1987), vec2f(0.0, 0.21), 0.55 + 0.2 * pull);
  let fold = (o.b.x - 0.5) * 12000.0;
  o.fold = f.ex * (0.94 * fold + 9000.0 * sway) + f.ey * ((o.a.z - 0.5) * 9000.0 - 0.34 * fold);
  return o;
}
/// No sheet stands lower than this (m).
fn sheetHighFloor() -> f32 { return max(mix(atmo.cloudShell.z, atmo.cloudShell.w, 0.25) - 2.0 * atmo.cloudLight.z, atmo.cloudShell.z); }
/// How high (m) the sheets reach, but for their small relief: 'wide' = the top of the weather without the map's own small steps.
fn sheetHighLevel(wide: f32, top: f32, form: f32) -> f32 {
  return max(wide + 0.2 * (top - wide), atmo.cloudShell.z + 0.25 * (atmo.cloudShell.w - atmo.cloudShell.z)) + 0.5 * atmo.cloudLight.z * form;
}
fn sheetHighTop(at: SheetAt, rb: f32) -> f32 {
  let w = sheetCharts(at.n);
  let even = 1.0 / length(w);
  var form = 0.0;
  for (var i = 0; i < 4; i++) { if (w[i] > 0.0) { form += even * w[i] * sheetLarge(sheetScaled(sheetPlane(at, i, rb), sheetScale())).form; } }
  return sheetHighLevel(sheetMap(at, vec3f(0.0), 2.0).y, sheetMap(at, vec3f(0.0), 0.0).y, form);
}
/// How far a sheet with its top at 'top' (m) has room over the low clouds, where the map's own top is 'map': without it these are the cloud.
fn sheetRoom(top: f32, map: f32) -> f32 {
  return smoothstep(0.8 * atmo.cloudHigh.x, max(0.8 * atmo.cloudHigh.y, 0.8 * atmo.cloudHigh.x + 200.0), top - atmo.cloudShell.z - cloudLowDepth(map));
}
/// How thick (m) a sheet of an optical depth is.
fn sheetThick(tau: f32) -> f32 { return mix(atmo.cloudHigh.x, atmo.cloudHigh.y, saturate(0.4 * tau / atmo.cloudHigh.z)); }
/// The sheets of the weather map: what the winds have drawn out and folded (x of the tile), heads on heads (y), fibres (z), in
/// several sizes. The folds carry the map's edges along: sharp where the wind comes from, veils where it goes.
fn sheetHighAt(at: SheetAt, rb: f32) -> SheetCloud {
  let scale = sheetScale();
  let depth = atmo.cloudShell.w - atmo.cloudShell.z;
  let wide = sheetMap(at, vec3f(0.0), 2.0);
  let east = vec3f(-at.n.y, at.n.x, 0.0) / max(length(at.n.xy), 1e-3);
  // (How much further a cloud has been carried for each metre that it reaches higher, and which way the weather goes. The wind is
  // stronger aloft: sixty times what the clouds lean by, for they have been on their way for hours.)
  let shear = 62.5 * atmo.cloudWind.x / scale;
  let blow = clamp(atmo.cloudWind.x / 0.12, -1.0, 1.0);
  let before = sheetMap(at, scale * blow * (4800.0 * clamp(4.0 * at.n.z, -1.0, 1.0) * cross(at.n, east) - 13200.0 * east), 2.0);
  let wind = clamp((wide.x - before.x) * 7.0, -1.0, 1.0);   // > 0: the side that the wind comes from
  let aloft = shear * (wide.y - atmo.cloudShell.z - 0.5 * depth);
  let rise = shear * (wide.y - before.y) / 14000.0;
  let pull = sqrt(1.0 + rise * rise);   // (along the slopes of the map what it has carried is drawn out)
  var v = SheetNoise(0.0, vec4f(0.5), vec4f(0.5), vec4f(0.5), vec4f(0.5), vec3f(0.0));
  let w = sheetCharts(at.n);
  for (var i = 0; i < 4; i++) {
    if (w[i] <= 0.0) { continue; }
    let n = sheetNoise(sheetScaled(sheetPlane(at, i, rb), scale), aloft, pull);
    let even = w[i] / length(w);
    v.form += even * n.form;
    v.a += even * (n.a - 0.5);
    v.b += even * (n.b - 0.5);
    v.k += even * (n.k - 0.5);
    v.c += even * (n.c - 0.5);
    v.fold += even * n.fold;
  }
  let a = v.a;
  let k = saturate(v.k);
  let c = saturate(v.c);
  let m = sheetMap(at, scale * v.fold, 0.0);
  let bn = sheetUnit(v.b);
  let cn = sheetUnit(c);
  let heads = sheetUnit(k).y;
  let order = smoothstep(0.25, 0.75, 0.7 * a.w + 0.3 * a.z);   // of the place: 0 = fibres, 1 = heads
  let tall = saturate((m.y - atmo.cloudShell.z - 0.628 * depth) / (0.319 * depth));
  let over = m.x - atmo.cloudHigh.w;
  let steep = select(select(9.0 + 4.0 * wind, 9.0, over < 0.0), 9.0 + 13.0 * wind, wind > 0.0);
  // (Where a pixel is wider than the map's texels the map shows the clouds itself, and what stands for its missing detail steps back.)
  let size = sqrt(at.across * at.along);
  let own = 1.0 - 0.65 * smoothstep(0.5, 2.5, size * atmo.noiseRot.w / (TWO_PI * rb));
  // (The large sizes make the thick parts and the thin, and heads stand on the thick. The small ones only roughen them:
  // stronger, they cut thin parts into strokes.)
  let e = -0.04 + min(steep * over, 1.6) + pow(tall, 1.3)
        + own * (1.2 * v.form + 1.1 * (order - 0.5) + (0.4 - 0.25 * order) * bn.x + (0.1 + 0.5 * order) * sheetLane(k.y) + (0.1 + 0.3 * order) * sheetLane(c.y)
        + 0.45 * order * heads + 0.2 * order * cn.y + (0.3 - 0.25 * order) * bn.z + (0.15 - 0.12 * order) * cn.z);
  // The edge. What the mips have averaged away softens it by as much, so that the cloud keeps its share of the pixel.
  let least = 0.35 + 0.4 * clamp(wind, -0.8, 1.0);
  let soft = 0.02 + 0.12 * clamp(log2(size / (500.0 * scale)), 0.0, 6.0) + 0.6 * (1.0 - own);
  let z = max((e - log(least / 1.15)) / soft, -40.0);
  let inside = soft * (max(z, 0.0) + log(1.0 + exp(-abs(z)))) * (1.0 + exp(-z));
  let thick = min(least * (exp(min(inside, 10.0)) - 1.0), 90.0);
  let closed = saturate(thick / 0.05) * (1.0 - 0.45 * exp(-thick / 1.6)) / (1.0 + exp(0.6 - z));   // (thin parts have gaps smaller than a pixel)
  // Veils where the map has little.
  let veil = 0.27 * (1.0 - exp(-0.55 * smoothstep(0.08, 0.6, m.x) * (1.0 - saturate(3.0 * wind)) * exp(0.5 * bn.z + 0.25 * cn.z + 0.35 * bn.x + 0.5 * v.form + 0.15 * heads)));
  let open = saturate(veil / 0.02) * (1.0 - closed);
  let tau = (closed * thick + open * veil) / max(closed + open, 1e-4);
  let relief = atmo.cloudLight.z / 600.0 * (30.0 * bn.x + (60.0 + 70.0 * order) * heads + (15.0 + 15.0 * order) * cn.y);
  // (Towards the top of the air that holds clouds their heads are pressed flat.)
  let give = min(atmo.cloudLight.z, 0.2 * depth) + 1.0;
  let raw = sheetHighLevel(wide.y, m.y, v.form) + relief - 500.0 * saturate(-0.5 * e);
  let top = select(raw, atmo.cloudShell.w - give * exp(min((atmo.cloudShell.w - give - raw) / give, 0.0)), raw > atmo.cloudShell.w - give);
  // (The depths here are written for a middle one of 12.4.)
  return SheetCloud(tau * atmo.cloudHigh.z / 12.4, top, (closed + open) * m.z * sheetRoom(top, m.y), cloudLowCover(m.x, m.y));
}
`;

/** The same of the small clouds of fair weather. Needs the field of the low clouds besides. */
export const SHEET_LOW_WGSL = /* wgsl */ `
/// Share of a normal distribution under a.
fn sheetPhi(a: f32) -> f32 { return 1.0 / (1.0 + exp(-1.702 * clamp(a, -12.0, 12.0))); }
/// The value over which a share p of it lies.
fn sheetOver(p: f32) -> f32 {
  let t = sqrt(-2.0 * log(clamp(min(p, 1.0 - p), 1e-6, 0.5)));
  return sign(0.5 - p) * (t - (2.30753 + 0.27061 * t) / (1.0 + 0.99229 * t + 0.04481 * t * t));
}
/// Slow waves over hundreds of kilometres, each about -1..1, that no two places share for long.
fn sheetSlow(p: vec2f) -> vec3f {
  let q = p * 1.0e-5;
  let a = sin(q.x * 3.1 + 1.3 * sin(q.y * 3.7 + 0.7)) + sin(q.y * 2.6 + 1.1 * sin(q.x * 4.3 + 2.0));
  let b = sin(q.y * 3.9 + 1.5 * sin(q.x * 2.8 + 0.4) + 2.0) + sin(q.x * 3.3 - 1.2 * sin(q.y * 4.1));
  let e = sin(q.x * 2.2 + 1.7 * b) + sin(q.y * 2.4 - 1.5 * a + 0.6);
  return 0.5 * vec3f(a, b, e);
}
/// Cover of a normally distributed field z (what the mips have left of its variance: 'kept') that is to cover a share p, through a
/// threshold as soft as what they have averaged away, and how far in the mean what is covered stands over it. The share stays.
fn sheetShare(z: f32, p: f32, kept: f32, soft: f32) -> vec2f {
  let s = sqrt(soft * soft + 0.5 * (1.0 - kept));
  let g = sqrt(kept + s * s);
  let a = (z - g * sheetOver(max(p, 1e-5))) / s;
  let share = sheetPhi(a);
  return vec2f(share, s / g * log(1.0 + exp(min(1.702 * a, 30.0))) / 1.702 / max(share, 1e-4));
}
/// What is left of the variance of a pattern of wavelength 'size' (m) under a pixel.
fn sheetKept(pixel: f32, size: f32) -> f32 { return 1.0 / (1.0 + pow(pixel / size, 1.3)); }

/// What their tile says of a place: the puffs in the order that they stand in there (rows, open cells, lumps), the order at large, and their
/// rims (x, y, z: zero mean, unit deviation), and how much of an order it is (w).
fn sheetPuff(f: SheetPlane) -> vec4f {
  let slow = sheetSlow(f.p);
  var g = f;
  g.p += 6000.0 * slow.xy;
  let near = sheetTex(puffTile, g, 86000.0, vec2f(0.906, -0.423), vec2f(0.0), 0.65) * 6.0 - 3.0;
  let wide = sheetTex(puffTile, g, 470000.0, vec2f(0.559, 0.829), vec2f(0.37, 0.11), 1.0) * 6.0 - 3.0;
  let rows = smoothstep(-0.16, 0.16, slow.z);
  let cells = (1.0 - rows) * smoothstep(-0.1, 0.16, slow.x);
  let w = vec3f(rows, cells, 1.0 - rows - cells);
  return vec4f(dot(w, near.xyz) / length(w), 0.8 * wide.y + 0.6 * wide.z, near.w, max(rows, 0.8 * cells));
}
/// Share in which the single clouds of the rings are drawn at a place, for a pixel of a size (m).
fn sheetSingle(xy: vec2f, size: f32) -> f32 { return fieldNear(xy, size) * (1.0 - smoothstep(1400.0, 4200.0, size)); }
/// A place of the field, moved as the bodies of its clouds are bent.
fn sheetWarped(at: SheetAt, xy: vec2f) -> vec2f {
  let warp = textureSampleLevel(fieldWarp, linearRepeat, (field.eye.xyz + at.q) / (${WARP_TILE}.0 * field.look.x), 0.0);
  return xy + fieldAlong((warp.rgb - 0.5) * 860.0, xy).xy * field.look.x;
}
/// How high (m) the small clouds reach there, but for their smaller relief.
fn sheetLowTop(at: SheetAt) -> f32 {
  let size = sqrt(at.across * at.along);
  let xy = fieldPlace(at.q, atmo.cloudShell.z + 500.0);
  let single = sheetSingle(xy, size);
  var high = 0.2 * atmo.cloudLow.x;
  if (single > 0.0) {
    let c = fieldColumn(sheetWarped(at, xy), size);
    let top = max(c.x, 60.0);
    high = max(high, single * top * (0.25 + 0.75 * smoothstep(-120.0, 0.75 * top + 150.0, c.y)) * sheetPhi((c.y + 100.0) / (100.0 + 0.34 * size)));
  }
  return atmo.cloudShell.z + high;
}
/// The small clouds of fair weather: puffs in rows, round open cells or in lumps, and the same large as the order that they
/// stand in; and the single clouds that are drawn one by one near by, which wear them as their rim.
fn sheetLowAt(at: SheetAt, rb: f32) -> SheetCloud {
  let scale = field.look.x;
  let weather = sheetMap(at, vec3f(0.0), 0.0);
  let m = weather.x * weather.z;
  let size = sqrt(at.across * at.along);
  let large = cloudLargeNoise(at.q, size);
  let shown = weather.z * cloudLowCover(weather.x, weather.y);
  let cover = saturate(shown + cloudFairWeather(large, m, size));
  if (cover <= 0.0005) { return SheetCloud(0.0, atmo.cloudShell.z + 60.0, 0.0, 0.0); }
  var v = vec4f(0.0);
  let w = sheetCharts(at.n);
  for (var i = 0; i < 4; i++) {
    if (w[i] > 0.0) { v += w[i] * sheetPuff(sheetScaled(sheetPlane(at, i, rb), scale)) * vec4f(vec3f(1.0 / length(w)), 1.0); }
  }
  let zf = v.x;
  let zg = v.y;
  let rim = v.z;
  let ordered = v.w;
  let own = 0.21 + 0.215 * ordered * ordered;   // (an order holds its clouds together: less is left to the one at large)
  let z = sqrt(own) * zf + sqrt(1.0 - own) * zg;
  // The single clouds, as far as the rings know them. Beyond that they are part of the small ones' cover.
  let xy = fieldPlace(at.q, atmo.cloudShell.z + 500.0);
  let single = sheetSingle(xy, size);
  var body = 0.0;
  var bodyTau = 0.0;
  var bodyHigh = 0.0;
  var round = 0.0;
  if (single > 0.0) {
    let c = fieldColumn(sheetWarped(at, xy), size);
    let top = max(c.x, 60.0);
    let blur = 0.34 * size;
    let edge = min(70.0 + 0.3 * top, 650.0);
    let d = c.y + edge * (0.8 * zf + 0.15 * zg + 0.4 * rim - 0.25);
    let reach = 1.35 * top + 150.0;
    let seen = (1.0 - exp(-reach * reach / (2.0 * blur * blur + 1.0))) / sheetPhi(reach / max(blur, 1.0));
    body = single * sheetPhi(d / sqrt(0.04 * edge * edge + blur * blur)) * min(seen, 1.0);
    let q = smoothstep(-120.0, 0.75 * top + 150.0, c.y + edge * (0.2 * rim + 0.25 * zf));
    bodyHigh = top * (0.25 + 0.75 * q) * clamp(0.82 + 0.17 * rim + 0.06 * zf, 0.35, 1.35);
    // (As deep as the body of the field is there, a dome on a stem, and its billows; of that .6 is cloud.)
    let r = max(0.75 * top, 60.0);
    let u = max(r - c.y, 0.0);
    let deep = top - r + sqrt(max(r * r - u * u, 0.0)) + 20.0 + 0.07 * field.look.y * min(800.0, 0.9 * top);
    bodyTau = 0.042 * deep * exp(0.4 * rim + 0.5 * zf - 0.2);
    round = single * exp(min(c.y, 0.0) / (150.0 + 0.25 * top)) * min(top / 900.0, 1.0);
  }
  let kn = sheetKept(size / scale, 2020.0);
  let kw = sheetKept(size / scale, 11000.0);
  let share = (0.18 * cover + 0.022 * smoothstep(0.0, 0.06, cover)) * (1.0 + 0.7 * ordered) + (0.4 - 0.25 * ordered) * round;
  let small = sheetShare(z, share + 0.82 * cover * (1.0 - single), mix(kw, kn, own), 0.12 + 0.8 * smoothstep(3000.0, 12000.0, size / scale));
  let smallHigh = 130.0 + 700.0 * min(small.y, 1.6);
  let smallTau = (0.15 + 0.042 * 700.0 * min(small.y, 1.6)) * exp(0.4 * rim);   // (a metre of them is as deep as one of the single clouds)
  // One layer of the two: the cover of both, the depth that is as bright in the mean, the height of what stands highest.
  let a1 = small.x * (1.0 - body);
  let frac = body + a1;
  let kd = atmo.cloudLight.y;
  // (The depths and heights here are written for clouds that grow to 1900 m and take .07 of the light a metre.)
  let tall = min(scale, atmo.cloudLow.x / 1900.0);
  let solid = smoothstep(0.0, 0.6, weather.x);   // (... and whose thinnest take .4 of that)
  let fair = saturate(1.0 - shown / cover);
  let thinnest = mix(atmo.cloudLow3.x, 1.0, solid);
  let density = mix(vec2f(thinnest, thinnest / mix(0.4, 1.0, solid)), vec2f(1.0), fair) * mix(1.0, 0.42, field.look.z);
  let t = kd * atmo.cloudLow.y / 0.07 * vec2f(density.x * bodyTau, density.y * tall * smallTau);
  let refl = min(dot(vec2f(body, a1), t / (1.0 + t)) / max(frac, 1e-5), 0.99);
  let high = (body * bodyHigh + tall * a1 * smallHigh * min(small.x * 9.0, 1.0)) / max(frac, 1e-5);
  return SheetCloud(refl / (1.0 - refl) / kd, atmo.cloudShell.z + clamp(high, 60.0, 2500.0 * tall), frac, cover);
}
`;

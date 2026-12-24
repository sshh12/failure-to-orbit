/**
 * The WGSL of the lite renderer, inside WebGPU's compatibility-mode rules: no storage buffer in a vertex stage, no read of a
 * depth texture but by comparison, flat values `either`, no fine derivatives, uniform bindings under 16 KB, one colour target.
 * Colours are pre-exposed. `ENC` (made by pipelines.ts) is true where the scene target is rgb10a2unorm, gamma 2 over 0..4.
 */
import { PAINT_ROWS } from '../terrain/paint';
import { PAINT_WGSL } from '../terrain/shaders/paint';

/** Local lights a frame carries, and materials the table of the meshes holds. */
export const LITE_LIGHTS = 8;
export const LITE_MATERIALS = 256;

/** The frame uniform, a vec4 a name (the matrices four): the same list writes it (frame.ts) and reads it here. */
export const FRAME_FIELDS = [
  ['viewProj', 4], // camera-relative root axes -> clip, reversed z
  ['shadowVP', 4],
  ['right', 1], // half the picture's width at distance 1; w = seconds
  ['upv', 1], // half its height; w = the eye's height over the body with air
  ['fwd', 1], // the picture's middle; w = that body's radius
  ['zen', 1], // that body's vertical at the eye; w = 1: there is air
  ['vert', 1], // the vertical ambient light goes by; w = 0..1: seen from afar
  ['sun', 1], // direction; w = unhindered illuminance, pre-exposed
  ['sunLit', 1], // sunlight on what the camera looks at, over pi; w = the same unhindered
  ['ambUp', 1], // ambient light from above, the horizon, below; w of the first = fill light
  ['ambHor', 1], // w = the Sun's angular radius
  ['ambDown', 1],
  ['rayleigh', 1], // per metre at the datum; w = scale height
  ['mie', 1], // scattering, extinction, scale height, g
  ['ozone', 1], // w = top of the air
  ['layer', 1], // the absorber's height and half width; the cloud deck's height (0 none); the seconds of its drift
  ['body0', 1], // root -> body-fixed rows of that body; w = the eye, body-fixed
  ['body1', 1],
  ['body2', 1],
  ['px', 1], // picture size and one over it
  ['misc', 1], // exposure; stars' gain; lights; bloom
  ['page', 1], // the canvas's pixels to one of the display's; a cabin's reach round the eye, metres (0: seen from outside); how much of the Sun the eye sees, 0..1
  ['lights', LITE_LIGHTS * 3],
] as const;

const MATRICES = new Set(['viewProj', 'shadowVP']);
const COMMON = /* wgsl */ `
const PI = 3.14159265;
struct Frame { ${FRAME_FIELDS.map(([n, rows]) => `${n}: ${MATRICES.has(n) ? 'mat4x4f' : rows > 1 ? `array<vec4f, ${rows}>` : 'vec4f'}`).join(', ')} }
@group(0) @binding(0) var<uniform> F: Frame;
@group(0) @binding(1) var samp: sampler;
@group(0) @binding(2) var clampS: sampler;
@group(0) @binding(3) var transTex: texture_2d<f32>;
@group(0) @binding(4) var skyTex: texture_2d<f32>;
@group(0) @binding(5) var noiseTex: texture_2d<f32>;
@group(0) @binding(6) var coverTex: texture_2d<f32>;
@group(0) @binding(7) var shadowTex: texture_depth_2d;
@group(0) @binding(8) var shadowS: sampler_comparison;
fn enc(c: vec3f) -> vec3f { let v = max(c, vec3f(0.0)); if (ENC) { return sqrt(min(v, vec3f(4.0)) * 0.25); } return min(v, vec3f(60000.0)); }
fn dec(c: vec3f) -> vec3f { if (ENC) { return c * c * 4.0; } return c; }
fn noise(p: vec2f, lod: f32) -> f32 { return textureSampleLevel(noiseTex, samp, p, lod).r; }
fn fixedDir(d: vec3f) -> vec3f { return vec3f(dot(F.body0.xyz, d), dot(F.body1.xyz, d), dot(F.body2.xyz, d)); }
fn eyeFixed() -> vec3f { return vec3f(F.body0.w, F.body1.w, F.body2.w); }
fn mapUv(b: vec3f) -> vec2f { return vec2f(atan2(b.y, b.x) / (2.0 * PI) + 0.5, 0.5 - asin(clamp(b.z, -1.0, 1.0)) / PI); }
fn trans(h: f32, mu: f32) -> vec3f {
  let u = clamp(0.5 * (atan(max(mu, -0.1975) * 5.3496) / 1.1 + 0.74), 0.0, 1.0);
  return textureSampleLevel(transTex, clampS, vec2f(u * 0.9921875 + 0.00390625, sqrt(clamp(h / F.ozone.w, 0.0, 1.0)) * 0.96875 + 0.015625), 0.0).rgb;
}
fn sunThrough(h: f32, mu: f32) -> vec3f { if (F.zen.w == 0.0) { return vec3f(smoothstep(-0.004, 0.006, mu)); } return trans(max(h, 0.0), mu); }
fn horizonAngle() -> f32 { return PI - asin(min(F.fwd.w / (F.fwd.w + max(F.upv.w, 0.0)), 1.0)); }
fn airAngle() -> f32 { let r = F.fwd.w + max(F.upv.w, 0.0); return select(0.0, PI - asin(min((F.fwd.w + F.ozone.w) / r, 1.0)), F.upv.w > F.ozone.w); }
fn skyAt(dir: vec3f) -> vec3f {
  if (F.zen.w == 0.0) { return vec3f(0.0); }
  let z = F.zen.xyz; let th = acos(clamp(dot(dir, z), -1.0, 1.0)); let hor = horizonAngle(); let top = airAngle();
  let a = dir - z * dot(dir, z); let b = F.sun.xyz - z * dot(F.sun.xyz, z);
  let az = acos(clamp(dot(a, b) / max(length(a) * length(b), 1e-6), -1.0, 1.0)) / PI;
  if (th < top) { return vec3f(0.0); }
  var v: f32;
  if (th < hor) { v = (31.5 - sqrt((hor - th) / max(hor - top, 1e-6)) * 31.0) / 64.0; } else { v = (32.5 + sqrt((th - hor) / (PI - hor)) * 31.0) / 64.0; }
  return textureSampleLevel(skyTex, clampS, vec2f(az * 0.984375 + 0.0078125, v), 0.0).rgb;
}
struct Air { T: vec3f, L: vec3f }
fn column(h0: f32, h1: f32, H: f32) -> f32 { let a = exp(-max(h0, 0.0) / H); let b = exp(-max(h1, 0.0) / H); let d = h1 - h0; if (abs(d) < 1.0) { return a; } return (a - b) * H / d; }
fn through(rel: vec3f) -> vec3f {
  let d = max(length(rel), 1e-3); let h0 = F.upv.w; let mu = dot(rel, F.zen.xyz) / d; let h1 = h0 + d * mu + 0.5 * d * d * (1.0 - mu * mu) / (F.fwd.w + h0);
  return exp(-(F.rayleigh.rgb * (column(h0, h1, F.rayleigh.w) * d) + vec3f(F.mie.y * column(h0, h1, F.mie.z) * d)));
}
fn aerial(rel: vec3f) -> Air {
  if (F.zen.w == 0.0) { return Air(vec3f(1.0), vec3f(0.0)); }
  let d = max(length(rel), 1e-3); let dir = rel / d; let h0 = F.upv.w; let mu = dot(dir, F.zen.xyz);
  let T = through(rel);
  let D = max(select(60000.0, min(h0 / max(-mu, 1e-4), 200000.0), mu < 0.0), d); let h2 = h0 + D * mu;
  let whole = F.rayleigh.rgb * (column(h0, h2, F.rayleigh.w) * D) + vec3f(F.mie.y * column(h0, h2, F.mie.z) * D);
  return Air(T, skyAt(dir) * min((vec3f(1.0) - T) / max(vec3f(1.0) - exp(-whole), vec3f(1e-4)), vec3f(1.0)));
}
fn aerialFar(rel: vec3f, up: vec3f, h: f32) -> Air {
  let near = aerial(rel); if (F.vert.w == 0.0 || F.zen.w == 0.0) { return near; }
  let dir = normalize(rel); let nv = max(-dot(up, dir), 0.01); let out = trans(max(h, 0.0), nv);
  let T = select(min(out / max(trans(F.upv.w, -dot(dir, F.zen.xyz)), vec3f(0.01)), vec3f(1.0)), out, F.upv.w > F.ozone.w);
  return Air(mix(near.T, T, F.vert.w), mix(near.L, skyAt(dir), F.vert.w));
}
fn shadowAt(rel: vec3f, nl: f32) -> f32 {
  let p = F.shadowVP * vec4f(rel, 1.0); let uv = p.xy * vec2f(0.5, -0.5) + 0.5; let z = p.z - 0.0006 - 0.0012 * (1.0 - nl); let t = 1.0 / 1024.0;
  let s = textureSampleCompareLevel(shadowTex, shadowS, uv + vec2f(-0.4, -0.9) * t, z) + textureSampleCompareLevel(shadowTex, shadowS, uv + vec2f(0.9, -0.4) * t, z)
    + textureSampleCompareLevel(shadowTex, shadowS, uv + vec2f(0.4, 0.9) * t, z) + textureSampleCompareLevel(shadowTex, shadowS, uv + vec2f(-0.9, 0.4) * t, z);
  let e = max(abs(uv.x - 0.5), abs(uv.y - 0.5)) * 2.0; let inside = e < 0.996 && p.z > 0.0 && p.z < 1.0;
  return select(1.0, mix(s * 0.25, 1.0, smoothstep(0.9, 0.99, e)), inside);
}
fn cloudCover(b: vec3f, lod: f32) -> f32 { return textureSampleLevel(coverTex, samp, mapUv(b), lod).r; }
fn ambient(n: vec3f) -> vec3f { let k = dot(n, F.vert.xyz); return mix(F.ambHor.rgb, select(F.ambDown.rgb, F.ambUp.rgb, k > 0.0), abs(k)) + vec3f(F.ambUp.w); }
fn lamps(rel: vec3f, n: vec3f) -> vec3f {
  var sum = vec3f(0.0); let count = i32(F.misc.z);
  // (What burns outside a cabin does not light its inside: its walls cast no shadow here.)
  let inside = dot(rel, rel) < F.page.y * F.page.y;
  for (var i = 0; i < count; i++) {
    let p = F.lights[i * 3]; if (inside && length(p.xyz) > F.page.y) { continue; }
    let c = F.lights[i * 3 + 1]; let k = F.lights[i * 3 + 2]; var at = p.xyz;
    if (k.w > 1.5) { let s = k.xyz - p.xyz; at = p.xyz + s * clamp(dot(rel - p.xyz, s) / max(dot(s, s), 1e-4), 0.0, 1.0); }
    let to = at - rel; let d2 = dot(to, to); let l = to / sqrt(max(d2, 1e-4)); let fade = clamp(1.0 - d2 / (p.w * p.w), 0.0, 1.0);
    var beam = 1.0; if (k.w <= 1.0 && k.w > -1.0) { beam = smoothstep(k.w, mix(k.w, 1.0, 0.45), dot(-l, k.xyz)); }
    sum += c.rgb * (max(dot(n, l) * 0.85 + 0.15, 0.0) * beam * fade * fade / max(d2, c.w));
  }
  return sum;
}
fn shade(rel: vec3f, n: vec3f, albedo: vec3f, metal: f32, rough: f32, ao: f32, sunVis: f32) -> vec3f {
  let V = -normalize(rel); let L = F.sun.xyz; let H = normalize(L + V); let nl = max(dot(n, L), 0.0); let nv = max(dot(n, V), 0.02); let nh = max(dot(n, H), 0.0); let vh = max(dot(V, H), 0.0);
  let f0 = mix(vec3f(0.04), albedo, metal); let a = max(rough * rough, 0.004); let a2 = a * a; let q = nh * nh * (a2 - 1.0) + 1.0;
  let D = a2 / (PI * q * q); let G = 0.5 / max(mix(2.0 * nl * nv, nl + nv, a), 1e-4); let fr = f0 + (1.0 - f0) * pow(1.0 - vh, 5.0);
  let diff = albedo * (1.0 - metal); let c = (diff + min(D * G, 200.0) * fr * PI) * nl * sunVis * F.sunLit.rgb;
  let R = reflect(-V, n); let env = mix(mix(F.ambDown.rgb, skyAt(R), smoothstep(-rough, rough + 0.001, dot(R, F.vert.xyz))), ambient(R), clamp(rough * 1.3, 0.0, 1.0));
  let e = vec4f(-1.0, -0.0275, -0.572, 0.022) * rough + vec4f(1.0, 0.0425, 1.04, -0.04); let g = min(e.x * e.x, exp2(-9.28 * nv)) * e.x + e.y; let ab = vec2f(-1.04, 1.04) * g + e.zw;
  return c + (diff * ambient(n) + env * (f0 * ab.x + ab.y)) * ao + (diff + f0 * 0.5) * lamps(rel, n);
}
`;
const INST = /* wgsl */ `
struct Inst { @location(3) m0: vec4f, @location(4) m1: vec4f, @location(5) m2: vec4f, @location(6) box: vec4f, @location(7) x: vec4f }
fn place(i: Inst, p: vec3f) -> vec3f { let q = vec4f(p, 1.0); return vec3f(dot(i.m0, q), dot(i.m1, q), dot(i.m2, q)); }
fn turn(i: Inst, n: vec3f) -> vec3f { return vec3f(dot(i.m0.xyz, n), dot(i.m1.xyz, n), dot(i.m2.xyz, n)); }
`;
const FULL = /* wgsl */ `
struct Tri { @builtin(position) p: vec4f, @location(0) uv: vec2f }
fn tri(i: u32, z: f32) -> Tri { let c = vec2f(f32((i << 1u) & 2u), f32(i & 2u)); return Tri(vec4f(c * 2.0 - 1.0, z, 1.0), vec2f(c.x, 1.0 - c.y)); }
fn rayOf(uv: vec2f) -> vec3f { let s = uv * 2.0 - 1.0; return normalize(F.fwd.xyz + F.right.xyz * s.x - F.upv.xyz * s.y); }
`;

export const LITE_WGSL = {
  /** The sky by direction, 128 x 64: twenty steps a texel, once a frame. From above the air the upper half is the rim alone. */
  'sky.lut': COMMON + FULL + /* wgsl */ `
@vertex fn vs(@builtin(vertex_index) i: u32) -> Tri { return tri(i, 0.5); }
@fragment fn fs(t: Tri) -> @location(0) vec4f {
  if (F.zen.w == 0.0) { return vec4f(0.0); }
  let hor = horizonAngle(); let top = airAngle(); let row = floor(t.uv.y * 64.0); let az = clamp((t.uv.x - 0.0078125) / 0.984375, 0.0, 1.0) * PI;
  var th: f32; if (row < 32.0) { let s = (31.0 - row) / 31.0; th = hor - (hor - top) * s * s; } else { let s = (row - 32.0) / 31.0; th = hor + (PI - hor) * s * s; }
  let R = F.fwd.w; let Ht = F.ozone.w; let cs = clamp(dot(F.sun.xyz, F.zen.xyz), -1.0, 1.0); let sun = vec3f(sqrt(1.0 - cs * cs), cs, 0.0); let dir = vec3f(sin(th) * cos(az), cos(th), sin(th) * sin(az));
  let h = max(F.upv.w, 1.0); let r = R + h; let b = r * dir.y; let cTop = (h - Ht) * (r + R + Ht); let dTop = b * b - cTop; if (dTop < 0.0) { return vec4f(0.0); }
  var t0 = 0.0; if (h > Ht) { t0 = -b - sqrt(dTop); if (t0 < 0.0) { return vec4f(0.0); } } var t1 = -b + sqrt(dTop);
  let cG = h * (r + R); let dG = b * b - cG; if (row >= 32.0) { t1 = select(-b, cG / (-b + sqrt(max(dG, 0.0))), dG > 0.0); }
  let m = dot(dir, sun); let pr = 0.0596831 * (1.0 + m * m); let g = F.mie.w; let pm = 0.0795775 * (1.0 - g * g) / pow(1.0 + g * g - 2.0 * g * m, 1.5);
  var L = vec3f(0.0); var T = vec3f(1.0); var last = t0; let entry = sqrt(max(r * r + t0 * t0 + 2.0 * r * t0 * dir.y, 0.0));
  for (var k = 0.0; k < 20.0; k += 1.0) {
    let e = (k + 1.0) / 20.0; let next = t0 + (t1 - t0) * select(e, e * e, h < Ht); let dt = next - last; let s = last + dt * 0.5; last = next;
    let along = s - t0; let grow = 2.0 * along * (b + t0) + along * along; let hh = max(entry - R + grow / (sqrt(max(entry * entry + grow, 0.0)) + entry), 0.0);
    let ms = (r * cs + s * m) / (R + hh); let dr = exp(-hh / F.rayleigh.w); let dm = exp(-hh / F.mie.z); let oz = max(1.0 - abs(hh - F.layer.x) / max(F.layer.y, 1.0), 0.0);
    let sr = F.rayleigh.rgb * dr; let sm = F.mie.x * dm; let ext = sr + vec3f(F.mie.y * dm) + F.ozone.rgb * oz;
    let multi = textureSampleLevel(transTex, clampS, vec2f((ms * 0.5 + 0.5) * 0.9921875 + 0.00390625, 1.0), 0.0).a * exp(-hh / 12000.0);
    let S = (sr * pr + vec3f(sm * pm)) * trans(hh, ms) + (sr + vec3f(sm)) * multi * vec3f(0.55, 0.75, 1.0);
    let step = exp(-ext * dt); L += T * S * (vec3f(1.0) - step) / max(ext, vec3f(1e-12)); T *= step;
  }
  return vec4f(L * F.sun.w, dot(T, vec3f(0.3333)));
}`,
  /** The sky behind everything: the air's light and the Sun's disc. */
  sky: COMMON + FULL + /* wgsl */ `
@vertex fn vs(@builtin(vertex_index) i: u32) -> Tri { return tri(i, 0.0); }
@fragment fn fs(t: Tri) -> @location(0) vec4f {
  let dir = rayOf(t.uv); let h = F.upv.w; let r = length(dir - F.sun.xyz) / max(F.ambHor.w, 1e-7); var T = vec3f(1.0);
  if (F.zen.w > 0.0) {
    let mu = dot(dir, F.zen.xyz);
    if (h < F.ozone.w) { T = trans(h, mu); } else if (mu < 0.0) { let c = (F.fwd.w + h) * sqrt(max(1.0 - mu * mu, 0.0)) - F.fwd.w; if (c < F.ozone.w) { let x = trans(max(c, 0.0), 0.0); T = x * x; } }
  }
  let disc = smoothstep(1.0, 0.85, r) + (0.002 * exp(-r * 0.2) + 0.0003 * exp(-r * 0.03)) * F.page.z; // (a Sun behind a body has no glow)
  return vec4f(enc(skyAt(dir) + T * disc * F.sunLit.w * 60.0), 1.0);
}`,
  /** A body without tiles: one ray against its ellipsoid and its map; or (box.z = 1) its rings, one ray against their plane. */
  globe: COMMON + FULL + INST + /* wgsl */ `
@group(1) @binding(0) var mapTex: texture_2d<f32>;
@group(1) @binding(1) var ringTex: texture_2d<f32>;
struct V { @builtin(position) p: vec4f, @location(0) ray: vec3f, @location(1) @interpolate(flat, either) m0: vec4f, @location(2) @interpolate(flat, either) m1: vec4f, @location(3) @interpolate(flat, either) m2: vec4f, @location(4) @interpolate(flat, either) box: vec4f, @location(5) @interpolate(flat, either) x: vec4f }
@vertex fn vs(@builtin(vertex_index) k: u32, i: Inst) -> V {
  let q = vec2f(f32(k & 1u), f32((k >> 1u) & 1u)) * 2.0 - 1.0; let R = i.box.x; let reach = select(1.0, i.box.w, i.box.z > 0.5);
  let c = -(i.m0.xyz * i.m0.w + i.m1.xyz * i.m1.w + i.m2.xyz * i.m2.w); let d = length(c); var at = F.fwd.xyz + F.right.xyz * q.x + F.upv.xyz * q.y;
  if (d > reach * 1.1) { let f = c / d; let a = normalize(cross(f, F.upv.xyz)); let b = cross(a, f); at = f + (a * q.x + b * q.y) * (reach / sqrt(d * d - reach * reach) * 1.01); }
  let p = F.viewProj * vec4f(at, 0.0); return V(vec4f(p.xy, 0.5 * p.w, p.w), at, i.m0, i.m1, i.m2, i.box, i.x);
}
struct O { @location(0) c: vec4f, @builtin(frag_depth) z: f32 }
fn ringAt(x: f32, a: f32, b: f32) -> vec4f { return textureSampleLevel(ringTex, clampS, vec2f((x - a) / (b - a), 0.5), 0.0) * step(a, x) * step(x, b); }
@fragment fn fs(v: V) -> O {
  let R = v.box.x; let sq = R / v.box.y; let dir = normalize(v.ray); let d = vec3f(dot(v.m0.xyz, dir), dot(v.m1.xyz, dir), dot(v.m2.xyz, dir)); let o = vec3f(v.m0.w, v.m1.w, v.m2.w);
  let L = vec3f(dot(v.m0.xyz, F.sun.xyz), dot(v.m1.xyz, F.sun.xyz), dot(v.m2.xyz, F.sun.xyz)); let S = vec3f(1.0, 1.0, sq); let inner = v.x.w; let outer = v.box.w / R; let e = o * S; let f = d * S; let aa = dot(f, f); let b = dot(e, f); let disc = b * b - aa * (dot(e, e) - 1.0); let soft = max(fwidth(disc), 1e-9); var t: f32; var c: vec3f; var a: f32;
  if (v.box.z > 0.5) {
    t = -o.z / select(d.z, 1e-6, abs(d.z) < 1e-6); let p = o + d * t; let r = length(p.xy); let s = ringAt(r, inner, outer); if (t <= 0.0 || s.a <= 0.0) { discard; }
    let g = p * S; let l = L * S; let k = dot(g, l); let hit = k * k - dot(l, l) * (dot(g, g) - 1.0); let lit = select(1.0, 0.0, k < 0.0 && hit > 0.0); let same = select(0.35, 1.0, d.z * L.z < 0.0);
    a = 1.0 - pow(1.0 - min(s.a, 0.999), 1.0 / max(abs(d.z), 0.15)); c = s.rgb * (lit * same * F.sunLit.w * 0.9);
  } else {
    a = clamp(disc / soft + 0.5, 0.0, 1.0); if (b >= 0.0 || a <= 0.0) { discard; }
    t = (-b - sqrt(max(disc, 0.0))) / aa; let p = e + f * t; let n = normalize(p * S); let nl = dot(n, L); let nv = max(-dot(n, d), 0.02); let lod = clamp(log2(t * length(F.upv.xyz) * 2.0 * F.px.w / sqrt(nv) * 1024.0 / 6.2832), 0.0, 8.0);
    var shade = 1.0; if (outer > 0.0) { let w = -p.z / select(L.z, 1e-5, abs(L.z) < 1e-5); let g = (p / S + L * w).xy; if (w > 0.0) { shade = 1.0 - ringAt(length(g), inner, outer).a * 0.85; } }
    let limb = pow(nv, 0.25); c = textureSampleLevel(mapTex, samp, mapUv(normalize(p)), lod).rgb * v.x.rgb * (max(nl, 0.0) * smoothstep(-0.02, 0.12, nl) * limb * shade * F.sunLit.w + vec3f(F.ambUp.w));
  }
  let at = F.viewProj * vec4f(dir * (t * R), 1.0); return O(vec4f(enc(c) * a, a), at.z / at.w);
}`,
  /** Ground and sea of a tile: imagery, relief from its normal map, detail from the noise, waves, the lights of the night. */
  ground: COMMON + /* wgsl */ `
@group(1) @binding(0) var albT: texture_2d_array<f32>;
@group(1) @binding(1) var norT: texture_2d_array<f32>;
@group(1) @binding(2) var auxT: texture_2d_array<f32>;
@group(1) @binding(3) var nightT: texture_2d_array<f32>;
@group(1) @binding(4) var paintT: texture_2d<u32>;
fn paintRow(i: u32) -> vec4u { return textureLoad(paintT, vec2u(i % ${PAINT_ROWS}u, i / ${PAINT_ROWS}u), 0); }
${PAINT_WGSL}
@group(1) @binding(5) var vtx: texture_2d<u32>;
struct Tile { @location(4) m0: vec4f, @location(5) m1: vec4f, @location(6) m2: vec4f, @location(7) img: vec4f, @location(8) nit: vec4f, @location(9) det: vec4f, @location(10) ta: vec4f, @location(11) tb: vec4f, @location(12) c: vec4f, @location(13) s: vec4f }
struct V { @builtin(position) p: vec4f, @location(0) rel: vec3f, @location(1) uv: vec4f, @location(2) up: vec3f, @location(3) k: vec4f, @location(4) @interpolate(flat, either) ly: vec4f, @location(5) @interpolate(flat, either) ta: vec3f, @location(6) @interpolate(flat, either) tb: vec3f, @location(7) @interpolate(flat, either) s: vec4f, @location(8) t: vec2f, @location(9) at: vec3f }
fn put(i: Tile, p: vec3f) -> vec3f { let q = vec4f(p, 1.0); return vec3f(dot(i.m0, q), dot(i.m1, q), dot(i.m2, q)); }
@vertex fn vs(@builtin(vertex_index) n: u32, i: Tile) -> V {
  let o = vec2u(n * 2u, u32(i.det.w)); let a = textureLoad(vtx, o, 0); let b = textureLoad(vtx, o + vec2u(1, 0), 0); let p = bitcast<vec3f>(a.xyz); let d = bitcast<vec3f>(vec3u(a.w, b.xy)); let uv = unpack2x16unorm(b.z); let hw = unpack2x16float(b.w);
  let k = max(clamp((length(put(i, p)) * i.ta.w - i.s.z) / (i.s.w - i.s.z), 0.0, 1.0), i.tb.w); let w = put(i, p + d * k);
  return V(F.viewProj * vec4f(w, 1.0), w, vec4f(i.img.xy + uv * i.img.z, i.nit.xy + uv * i.nit.z), w - i.c.xyz, vec4f(i.det.xy + uv * i.det.z, hw), vec4f(i.img.w, i.det.w, i.nit.w, i.c.w), i.ta.xyz, i.tb.xyz, i.s, uv, p + d * k);
}
fn bump(p: vec2f, lod: f32) -> vec2f { let e = exp2(max(lod, 0.0)) / 128.0; let c = noise(p, lod); return vec2f(noise(p + vec2f(e, 0.0), lod) - c, noise(p + vec2f(0.0, e), lod) - c) * (1.0 - smoothstep(3.0, 6.0, lod)); }
// (Waves by lattices turned against each other, so that no row of the noise's period shows. In 64ths: the detail's place wraps at 64.
// They fade before their period is small on the screen; from there on the roughness stands for them.)
fn swell(q: vec2f, turn: vec2f, drift: f32, lod: f32) -> vec2f { let m = turn / 64.0; let l = length(m); let k = lod + log2(l); let g = bump(vec2f(m.x * q.x + m.y * q.y, m.x * q.y - m.y * q.x) + drift, k) * (1.0 - smoothstep(0.0, 3.0, k)); return vec2f(m.x * g.x - m.y * g.y, m.y * g.x + m.x * g.y) / l; }
@fragment fn fs(v: V) -> @location(0) vec4f {
  let dlx = dpdx(v.at); let dly = dpdy(v.at); let raw = textureSample(albT, clampS, v.uv.xy, i32(v.ly.x)).rgb; let nt = textureSample(norT, clampS, v.t, i32(v.ly.y)); let ax = textureSample(auxT, clampS, v.uv.xy, i32(max(v.ly.x, 0.0))).r; let nightL = textureSample(nightT, clampS, v.uv.zw, i32(max(v.ly.z, 0.0))).r;
  let foot = max(length(dpdx(v.k.xy)), length(dpdy(v.k.xy))); let lod = log2(max(foot * 128.0, 1e-4)); let d = length(v.rel); let dir = v.rel / d; let up = normalize(v.up); let L = F.sun.xyz; let air = v.ly.w; let far = F.vert.w;
  let T = normalize(v.ta - up * dot(v.ta, up)); let B = normalize(v.tb - up * dot(v.tb, up)); let slope = atanh(clamp(nt.rg * 2.0 - 1.0, vec2f(-0.996), vec2f(0.996))) * v.s.x;
  let mu = dot(up, L); let h = v.k.z; var sunT = vec3f(smoothstep(-0.004, 0.006, mu)); if (air > 0.5) { sunT = trans(max(h, 0.0), mu); }
  var sky = ambient(up); if (air > 0.5) { sky = mix(sky, F.sunLit.w * vec3f(0.05, 0.075, 0.11) * smoothstep(-0.08, 0.35, mu), far); }
  let near = shadowAt(v.rel, max(mu, 0.0)); var open = near; if (air > 0.5 && F.layer.z > 0.0) { open *= 1.0 - 0.6 * smoothstep(0.12, 0.8, cloudCover(normalize(fixedDir(up) + fixedDir(L) * (F.layer.z / F.fwd.w / max(mu, 0.15))), 1.0)); }
  let wet = smoothstep(0.35, 0.65, ax) * step(0.0, v.k.w); var c: vec3f;
  let V = -dir; let nv = max(dot(up, V), 0.02);
  if (wet < 1.0) {
    let close = 1.0 - smoothstep(2.0, 6.0, lod); let q = v.k.xy; var tone = 1.0 + (noise(q, lod) - 0.5) * 0.5 * close + (noise(q * 0.125, lod - 3.0) - 0.5) * 0.35 * (1.0 - smoothstep(4.0, 9.0, lod)) + (noise(q * 4.0, lod + 2.0) - 0.5) * 0.35 * (1.0 - smoothstep(-1.0, 3.0, lod));
    var g = bump(q, lod) * 1.1 + bump(q * 4.0, lod + 2.0) * 0.5 + bump(q * 0.125, lod - 3.0) * 0.5; var alb = raw * mix(1.0, tone, 0.8);
    if (v.s.y > 0.5) {
      // Earthworks. Their stone and soil are the place's own, greyer and paler than what grows on it; asphalt and concrete are what they are anywhere.
      let p = paintAt(u32(v.ly.y), v.at, dlx, dly, max(d * length(F.upv.xyz) * 2.0 * F.px.w, 1e-4), clamp(noise(q, lod) * 3.0 - 1.5, -1.0, 1.0)); let own = dot(raw, vec3f(0.2126, 0.7152, 0.0722)); let worn = mix(1.0, tone, 0.35);
      alb = mix(alb, mix(vec3f(own), raw, 0.3) * 1.3 * tone, min(p.shares.z + p.rock, 1.0)); alb = mix(alb, own * vec3f(1.9, 1.65, 1.33) * worn, p.shares.w); alb = mix(alb, vec3f(0.058, 0.057, 0.055) * worn, p.shares.y);
      alb = mix(alb, vec3f(0.3, 0.293, 0.276) * worn * (1.0 - 0.5 * p.launch * (1.0 - smoothstep(10.0, 46.0, length(p.slabQ)))), p.shares.x); alb = mix(alb, p.mark.rgb, p.mark.a * 0.8); g *= 1.0 - 0.8 * min(p.shares.x + p.shares.y, 1.0) - 0.5 * p.shares.w;
    }
    let n = normalize(up - T * (slope.x + g.x) - B * (slope.y + g.y)); let nl = max(dot(n, L), 0.0);
    let ao = mix(1.0, nt.b, 0.7); let dusty = mix(nl, nl / max(nl + max(dot(n, V), 0.02), 1e-3) * 1.5, select(0.7, 0.0, air > 0.5));
    c = alb * (dusty * sunT * F.sunLit.w * open + sky * ao + vec3f(F.ambUp.w) * (0.3 + 0.7 * nv) + lamps(v.rel, n));
  }
  if (wet > 0.0) {
    let q = v.k.xy; let time = F.right.w; let s = (swell(q, vec2f(7.0, 3.0), time * 0.004, lod) + swell(q, vec2f(5.0, -11.0), time * -0.006, lod) + swell(q, vec2f(-29.0, 17.0), time * 0.02, lod) * 0.9 + swell(q, vec2f(101.0, 83.0), time * 0.06, lod) * 0.7) * (0.55 + 0.9 * noise(q * vec2f(1.0, 2.0) / 64.0, lod - 5.0));
    var n = normalize(up - T * s.x - B * s.y); n = normalize(n + V * max(0.0, 0.03 - dot(n, V))); let wv = max(dot(n, V), 0.03); let nl = max(mu, 0.0);
    let H = normalize(L + V); let nh = max(dot(n, H), 0.0); let rough = clamp(0.06 + 0.025 * max(lod, 0.0), 0.06, 0.24); let a2 = rough * rough; let k = nh * nh * (a2 - 1.0) + 1.0; let fr = 0.02 + 0.98 * pow(1.0 - wv, 5.0) * (1.0 - 0.6 * rough);
    let R = reflect(dir, n); let env = mix(skyAt(normalize(R + up * max(0.0, 0.02 - dot(R, up)))), sky, max(far, smoothstep(0.1, 0.24, rough) * 0.5)); let shallow = exp(-max(v.k.w, 0.0) * 0.12) * (1.0 - far);
    let body = mix(vec3f(0.0035, 0.013, 0.026), vec3f(0.05, 0.14, 0.13), shallow) * (nl * sunT * F.sunLit.w * (0.3 + 0.7 * open) + sky); let surf = smoothstep(2.0, 0.1, v.k.w + (noise(q + time * 0.02, lod) - 0.5) * 3.0) * 0.5 * (1.0 - smoothstep(1.0, 5.0, lod));
    let sea = env * fr + body * (1.0 - fr) + sunT * F.sunLit.w * min(a2 / (k * k) * fr * 0.25 / max(wv, 0.1), 60.0) * open * nl + vec3f(0.7) * (nl * sunT * F.sunLit.w + sky) * surf + vec3f(0.05) * lamps(v.rel, up); c = mix(c, sea, wet);
  }
  if (v.ly.z >= 0.0) { c += vec3f(1.0, 0.72, 0.42) * (nightL * nightL * 6.0 * F.misc.x * smoothstep(0.03, -0.12, mu)); }
  if (air > 0.5) { let A = aerialFar(v.rel, up, h); c = c * A.T + A.L; } else { let A = aerial(v.rel); if (F.upv.w < F.ozone.w) { c = c * A.T + A.L; } }
  return vec4f(enc(c), 1.0);
}`,
  /** The cloud deck as one shell, from under it and from over it. */
  clouds: COMMON + FULL + /* wgsl */ `
struct O { @location(0) c: vec4f, @builtin(frag_depth) z: f32 }
@vertex fn vs(@builtin(vertex_index) i: u32) -> Tri { return tri(i, 0.5); }
fn density(b: vec3f, lod: f32) -> f32 {
  let uv = mapUv(b); let cover = textureSampleLevel(coverTex, samp, uv, max(lod - 1.0, 0.0)).r; let q = uv * vec2f(256.0, 128.0) + F.layer.w;
  let broad = noise(q, lod + 4.0) * (1.0 - smoothstep(-1.5, 0.5, lod)) + 0.5 * smoothstep(-1.5, 0.5, lod);
  let n = broad * 0.4 + noise(q * 4.0, lod + 6.0) * 0.3 + noise(q * 16.0, lod + 8.0) * 0.2 + noise(q * 64.0, lod + 10.0) * 0.1; return smoothstep(0.66 - cover * 0.6, 1.1 - cover * 0.3, n) * smoothstep(0.0, 0.06, cover);
}
@fragment fn fs(t: Tri) -> O {
  let dir = rayOf(t.uv); let R = F.fwd.w; let h = F.upv.w; let H = F.layer.z; let r = R + h; let mu = dot(dir, F.zen.xyz); let b = r * mu; let c0 = (H - h) * (H + h + 2.0 * R); let disc = b * b + c0;
  if (disc <= 0.0 || F.zen.w == 0.0) { discard; } let s = sqrt(disc); let below = h < H; let d = select(-c0 / (-b + s), select(c0 / (b + s), -b + s, b < 0.0), below); if (d <= 0.0 || (!below && mu >= 0.0) || (below && mu < 0.0 && b * b > h * (r + R))) { discard; }
  let rel = dir * d; let n = normalize(F.zen.xyz * r + rel); let slant = max(abs(dot(n, dir)), 0.02); let lod = log2(max(d * length(F.upv.xyz) * 2.0 * F.px.w / sqrt(slant) * 2048.0 / (6.2832 * R), 1e-6)); let f = fixedDir(n); let dens = density(f, max(lod, -8.0)); if (dens <= 0.002) { discard; }
  let mus = dot(n, F.sun.xyz); let L = fixedDir(F.sun.xyz - n * mus); let thick = dens * dens; let behind = density(normalize(f + L * (1500.0 / R)), max(lod, -8.0)); let sunT = sunThrough(H, mus) * F.sunLit.w; let sky = F.sunLit.w * vec3f(0.06, 0.085, 0.12) * smoothstep(-0.1, 0.35, mus) + vec3f(F.ambUp.w);
  var c: vec3f; if (below) { let m = max(dot(dir, F.sun.xyz), 0.0); c = sunT * (0.62 * exp(-thick * 1.5) * exp(-behind * 0.7) + 0.5 * pow(m, 24.0) * (1.0 - thick)) + F.ambUp.rgb * 0.9 + F.ambHor.rgb * 0.25; }
  else { c = sunT * 0.8 * (max(mus * 0.85 + 0.15, 0.0)) * (0.55 + 0.3 * dens + 0.3 * exp(-(behind - dens) * 1.7 - behind * 0.5)) + sky; }
  let A = aerialFar(rel, n, H); let a = (1.0 - exp(-dens * 4.5)) * select(0.98, 0.92 * smoothstep(0.015, 0.09, abs(mu)), below) * smoothstep(0.0, 900.0, abs(H - h)); let at = F.viewProj * vec4f(rel, 1.0); return O(vec4f(enc(c * A.T + A.L) * a, a), at.z / at.w);
}`,
  /** Every solid thing: craft, structures, cloth, cabins. One draw a mesh, its places from a vertex buffer. */
  mesh: COMMON + INST + /* wgsl */ `
struct Mat { c: vec4f, k: vec4f, e: vec4f, t: vec4f }
@group(1) @binding(0) var<uniform> mats: array<Mat, ${LITE_MATERIALS}>;
@group(1) @binding(1) var alb: texture_2d_array<f32>;
@group(1) @binding(2) var nor: texture_2d_array<f32>;
struct V { @builtin(position) p: vec4f, @location(0) rel: vec3f, @location(1) n: vec4f, @location(2) uv: vec2f, @location(3) @interpolate(flat, either) m: f32, @location(4) @interpolate(flat, either) x: vec4f, @location(5) wear: vec2f, @location(6) @interpolate(flat, either) tint: vec4f }
@vertex fn vs(@location(0) p: vec4f, @location(1) n: vec4f, @location(2) uv: vec2f, i: Inst, @location(8) tint: vec4f) -> V {
  let w = place(i, i.box.xyz + p.xyz * i.box.w); let k = u32(p.w * 65535.0 + 0.5); // the material's row, and in the bits over it the soot and the frost the vertex takes
  return V(F.viewProj * vec4f(w, 1.0), w, vec4f(turn(i, n.xyz), n.w), uv, f32(k & 255u), i.x, vec2f(f32((k >> 8u) & 15u), f32(k >> 12u)) / 15.0, tint);
}
@fragment fn fs(v: V, @builtin(front_facing) front: bool) -> @location(0) vec4f {
  let m = mats[u32(v.m)]; let uv = v.uv * m.t.x; let a = textureSample(alb, samp, uv, i32(max(m.k.x, 0.0))); let t = textureSample(nor, samp, uv, i32(max(m.k.y, 0.0))); let p1 = dpdx(v.rel); let p2 = dpdy(v.rel); let u1 = dpdx(uv); let u2 = dpdy(uv);
  let hash = fract(52.9829189 * fract(dot(v.p.xy, vec2f(0.06711056, 0.00583715)))); if (hash >= v.x.y || (m.k.x >= 0.0 && a.a < m.e.w)) { discard; }
  let N = normalize(v.n.xyz) * select(-1.0, 1.0, front); var n = N; let c1 = cross(p2, n); let c2 = cross(n, p1); let T = c1 * u1.x + c2 * u2.x; let B = c1 * u1.y + c2 * u2.y; let s = 1.0 / sqrt(max(max(dot(T, T), dot(B, B)), 1e-20));
  let bumpy = m.k.y >= 0.0; if (bumpy) { n = normalize(n + (T * (t.r - 0.502) + B * (t.g - 0.502)) * s * 1.8); }
  let frost = fract(v.x.w) * v.wear.y; let soot = floor(v.x.w) / 16.0 * v.wear.x; var c = m.c.rgb * select(vec3f(1.0), a.rgb, m.k.x >= 0.0) * mix(vec3f(1.0), v.tint.rgb, v.tint.a * m.t.y); c = mix(c, vec3f(0.85, 0.88, 0.9), frost * 0.6) * (1.0 - 0.7 * soot); let rough = clamp(m.k.z * select(1.0, t.b, bumpy), 0.05, 1.0);
  let ao = clamp(v.n.w, 0.0, 1.0) * select(1.0, mix(1.0, t.a, 0.7), bumpy); let sun = shadowAt(v.rel, max(dot(N, F.sun.xyz), 0.0)); var o = shade(v.rel, n, c, m.c.a * (1.0 - frost), rough, ao * ao, sun); let V = -normalize(v.rel); let nv = max(dot(n, V), 0.0); let R = reflect(-V, n);
  let coat = m.k.w * (1.0 - frost); if (coat > 0.0) { o = o * (1.0 - 0.04 * coat) + coat * (0.04 + 0.96 * pow(1.0 - nv, 5.0)) * select(F.ambDown.rgb, skyAt(R), dot(R, F.vert.xyz) > 0.0) * ao * 0.7; }
  o += vec3f(1.0, 0.3, 0.07) * v.x.x + m.e.rgb * v.x.z; let A = aerial(v.rel); return vec4f(enc(o * A.T + A.L), 1.0);
}`,
  'mesh.shadow': COMMON + INST + /* wgsl */ `
@vertex fn vs(@location(0) p: vec4f, @location(1) n: vec4f, @location(2) uv: vec2f, i: Inst) -> @builtin(position) vec4f { let q = F.shadowVP * vec4f(place(i, i.box.xyz + p.xyz * i.box.w), 1.0); return vec4f(q.xy, clamp(q.z, 0.0, 1.0), 1.0); }`,
  /** An engine's flame: one quad along its axis, the jet's boundary, its core, its shock cells and its burning edge in closed form. */
  plume: COMMON + INST + /* wgsl */ `
struct V { @builtin(position) p: vec4f, @location(0) uv: vec2f, @location(1) @interpolate(flat, either) a: vec4f, @location(2) @interpolate(flat, either) core: vec4f, @location(3) @interpolate(flat, either) burn: vec4f, @location(4) @interpolate(flat, either) x: vec4f }
fn edge(re: f32, x: vec4f, z: f32) -> f32 { return min(re + x.x * x.y * (1.0 - exp(-z / x.x)) + x.z * z, 2.0 * re + 0.8 * z); }
@vertex fn vs(@builtin(vertex_index) i: u32, k: Inst) -> V {
  let c = vec2f(f32(i & 1u), f32((i >> 1u) & 1u)); let len = length(k.m1.xyz); let ax = k.m1.xyz / len; let z = c.y * len; let wide = max(edge(k.m0.w, k.x, z) * 1.5, k.m0.w * 1.2); let eye = normalize(k.m0.xyz + k.m1.xyz * 0.3); let across = cross(ax, eye); let side = across / max(length(across), 0.05);
  let q = (c.x * 2.0 - 1.0) * wide; return V(F.viewProj * vec4f(k.m0.xyz + ax * z + side * q, 1.0), vec2f(q, z), vec4f(k.m0.w, len, k.m1.w, length(across)), k.m2, k.box, k.x);
}
@fragment fn fs(v: V) -> @location(0) vec4f {
  let z = v.uv.y; let re = v.a.x; let w = edge(re, v.x, z); let r = abs(v.uv.x) / w; let q = v.uv / re; let time = F.right.w; let thin = re / w;
  let n = noise(vec2f(q.x * 0.12, q.y * 0.035 - time * 2.6), 0.0) + noise(vec2f(q.x * 0.3 + 0.4, q.y * 0.09 - time * 4.1), 0.0); let tip = smoothstep(v.a.y, v.a.y * 0.6, z);
  let core = exp(-r * r * 5.0) * exp(-z / v.core.w) * thin; let cells = pow(max(cos(3.14159 * z / v.x.w), 0.0), 6.0) * exp(-r * r * 14.0) * exp(-z / (v.x.w * 4.0)) * v.a.z;
  let burn = exp(-r * r * 2.2) * exp(-z * 1.6 / v.burn.w) * smoothstep(0.35, 1.35, n + (1.0 - r) * 0.6); let c = (v.core.rgb * (core + cells * 2.0) + v.burn.rgb * burn) * tip * smoothstep(1.5, 0.8, r) * smoothstep(0.03, 0.3, v.a.w); return vec4f(enc(c), 0.0);
}`,
  /** Everything that is a point or a puff. k.x: 0 a star, 1 smoke, 2 a glow. */
  sprites: COMMON + /* wgsl */ `
struct V { @builtin(position) p: vec4f, @location(0) uv: vec2f, @location(1) @interpolate(flat, either) c: vec4f, @location(2) @interpolate(flat, either) k: vec4f, @location(3) rel: vec3f }
@vertex fn vs(@builtin(vertex_index) i: u32, @location(0) a: vec4f, @location(1) c: vec4f, @location(2) k: vec4f) -> V {
  let q = vec2f(f32(i & 1u), f32((i >> 1u) & 1u)) * 2.0 - 1.0;
  if (k.x < 0.5) { let p = F.viewProj * vec4f(a.xyz, 0.0); var T = 1.0; if (F.zen.w > 0.0 && F.upv.w < F.ozone.w) { T = trans(F.upv.w, dot(a.xyz, F.zen.xyz)).g; } return V(vec4f(p.xy + q * F.px.zw * 2.0 * p.w * a.w, 0.0, p.w), q, vec4f(c.rgb, c.a * F.misc.y * T), k, a.xyz); }
  let R = normalize(F.right.xyz); let U = normalize(F.upv.xyz); let s = sin(k.y); let t = cos(k.y); let o = vec2f(q.x * t - q.y * s, q.x * s + q.y * t); let w = a.xyz + (R * o.x + U * o.y) * a.w; var l = c; if (k.x > 1.5 && F.zen.w > 0.0) { l = vec4f(c.rgb * through(a.xyz), c.a); } return V(F.viewProj * vec4f(w, 1.0), q, l, k, w);
}
@fragment fn fs(v: V) -> @location(0) vec4f {
  let r2 = dot(v.uv, v.uv); if (r2 > 1.0) { discard; }
  if (v.k.x < 0.5) { return vec4f(enc(v.c.rgb * (exp(-r2 * 3.5) * v.c.a)), 0.0); } if (v.k.x > 1.5) { let g = exp(-r2 * 5.0) - 0.0067; return vec4f(enc(v.c.rgb * (g * v.c.a)), 0.0); }
  let n = noise(v.uv * 0.31 + v.k.zz, 0.0) * 0.65 + noise(v.uv * 0.9 + v.k.zy, 0.0) * 0.35; let a = clamp((1.0 - sqrt(r2)) * 1.6 * smoothstep(0.18, 0.75, n + 0.25 * (1.0 - r2)), 0.0, 1.0) * v.c.a;
  let nrm = normalize(normalize(F.right.xyz) * v.uv.x + normalize(F.upv.xyz) * v.uv.y - normalize(F.fwd.xyz) * sqrt(max(1.0 - r2, 0.0))); let c = v.c.rgb * ((dot(nrm, F.sun.xyz) * 0.35 + 0.5) * F.sunLit.rgb + F.ambUp.rgb * 0.8 + vec3f(F.ambUp.w) + lamps(v.rel, -normalize(v.rel)) * 0.4 + vec3f(1.0, 0.45, 0.15) * v.k.w);
  let A = aerial(v.rel); return vec4f(enc(c * A.T + A.L) * a, a);
}`,
  /** A lit picture on a flat face (a cockpit's displays and its ball). x.w: 1 the picture is premultiplied, in sRGB, and round. */
  screen: COMMON + /* wgsl */ `
@group(1) @binding(0) var src: texture_2d<f32>;
struct V { @builtin(position) p: vec4f, @location(0) uv: vec2f, @location(1) @interpolate(flat, either) k: vec2f }
@vertex fn vs(@builtin(vertex_index) i: u32, @location(0) o: vec4f, @location(1) x: vec4f, @location(2) y: vec4f) -> V {
  let q = vec2f(f32(i & 1u), f32((i >> 1u) & 1u)); let c = q * 2.0 - 1.0;
  return V(F.viewProj * vec4f(o.xyz + x.xyz * c.x + y.xyz * c.y, 1.0), vec2f(q.x, 1.0 - q.y), vec2f(o.w, x.w));
}
@fragment fn fs(v: V) -> @location(0) vec4f {
  let t = textureSampleLevel(src, clampS, v.uv, 0.0); if (v.k.y > 0.5 && t.a < 0.5) { discard; }
  return vec4f(enc(select(t.rgb, pow(t.rgb, vec3f(2.2)), v.k.y > 0.5) * v.k.x), 1.0);
}`,
  /** The glow round bright things: down by halves (instance 0), back up over them (instance 1). */
  bloom: COMMON + FULL + /* wgsl */ `
@group(1) @binding(0) var src: texture_2d<f32>;
struct V { @builtin(position) p: vec4f, @location(0) uv: vec2f, @location(1) @interpolate(flat, either) back: f32 }
@vertex fn vs(@builtin(vertex_index) i: u32, @builtin(instance_index) k: u32) -> V { let t = tri(i, 0.5); return V(t.p, t.uv, f32(k)); }
@fragment fn fs(t: V) -> @location(0) vec4f {
  let e = 1.0 / vec2f(textureDimensions(src)); var c = vec3f(0.0);
  for (var i = 0; i < 4; i++) { let o = vec2f(f32(i & 1), f32(i >> 1)) * 2.0 - 1.0; let s = dec(textureSampleLevel(src, clampS, t.uv + o * e, 0.0).rgb); c += s / (1.0 + max(s.r, max(s.g, s.b)) * 0.02 * (1.0 - t.back)); }
  return vec4f(enc(c * 0.25), 1.0 - 0.4 * t.back);
}`,
  /** To the canvas: the glow, AgX, a little sharpening of the upscale, the blurred backdrop of the panels, dither. */
  final: COMMON + FULL + /* wgsl */ `
@group(1) @binding(0) var src: texture_2d<f32>;
@group(1) @binding(1) var glow: texture_2d<f32>;
@group(1) @binding(2) var wide: texture_2d<f32>;
struct Scrim { n: vec4f, r: array<vec4f, SCRIM_ROWS> }
@group(1) @binding(3) var<uniform> S: Scrim;
@vertex fn vs(@builtin(vertex_index) i: u32) -> Tri { return tri(i, 0.5); }
fn agx(x: vec3f) -> vec3f {
  let m = mat3x3f(vec3f(0.842479, 0.0423283, 0.0423757), vec3f(0.0784336, 0.878469, 0.0784336), vec3f(0.0792237, 0.0791661, 0.879143)) * x; let v = clamp((log2(max(m, vec3f(1e-10))) + 12.47393) / 16.5, vec3f(0.0), vec3f(1.0)); let v2 = v * v; let v4 = v2 * v2;
  let c = max(15.5 * v4 * v2 - 40.14 * v4 * v + 31.96 * v4 - 6.868 * v2 * v + 0.4298 * v2 + 0.1191 * v - 0.00232, vec3f(0.0)); let p = pow(c, vec3f(1.12)); let l = dot(p, vec3f(0.2126, 0.7152, 0.0722)); let s = max(mix(vec3f(l), p, 1.18), vec3f(0.0));
  return clamp(mat3x3f(vec3f(1.19688, -0.0528969, -0.0529716), vec3f(-0.0980209, 1.1519, -0.0980435), vec3f(-0.0990297, -0.0989612, 1.15107)) * s, vec3f(0.0), vec3f(1.0));
}
@fragment fn fs(t: Tri) -> @location(0) vec4f {
  let e = 1.0 / vec2f(textureDimensions(src)); let c = dec(textureSampleLevel(src, clampS, t.uv, 0.0).rgb);
  let n = dec(textureSampleLevel(src, clampS, t.uv + vec2f(0.0, -e.y), 0.0).rgb) + dec(textureSampleLevel(src, clampS, t.uv + vec2f(0.0, e.y), 0.0).rgb) + dec(textureSampleLevel(src, clampS, t.uv + vec2f(-e.x, 0.0), 0.0).rgb) + dec(textureSampleLevel(src, clampS, t.uv + vec2f(e.x, 0.0), 0.0).rgb);
  let g = dec(textureSampleLevel(glow, clampS, t.uv, 0.0).rgb); var o = mix(clamp(c + (c - n * 0.25) * 0.35, c * 0.7, c * 1.35), g, F.misc.w); let back = dec(textureSampleLevel(wide, clampS, t.uv, 0.0).rgb);
  for (var i = 0; i < i32(S.n.x); i++) { let r = S.r[i * 2] * F.page.x; let k = S.r[i * 2 + 1]; let half = (r.zw - r.xy) * 0.5; let round = min(k.x * F.page.x, min(half.x, half.y)); let q = abs(t.p.xy - (r.xy + r.zw) * 0.5) - half + round; let sd = length(max(q, vec2f(0.0))) + min(max(q.x, q.y), 0.0) - round; o = mix(o, back * k.z, clamp(0.5 - sd, 0.0, 1.0) * k.w); }
  let d = fract(52.9829189 * fract(dot(t.p.xy, vec2f(0.06711056, 0.00583715)))) - 0.5; return vec4f(agx(o) + vec3f(d / 255.0), 1.0);
}`,
  /** One mip level of one layer from the level above it (the layer is the instance). */
  mip: /* wgsl */ `
@group(0) @binding(0) var src: texture_2d_array<f32>;
@group(0) @binding(1) var clampS: sampler;
struct V { @builtin(position) p: vec4f, @location(0) uv: vec2f, @location(1) @interpolate(flat, either) layer: u32 }
@vertex fn vs(@builtin(vertex_index) i: u32, @builtin(instance_index) k: u32) -> V { let c = vec2f(f32((i << 1u) & 2u), f32(i & 2u)); return V(vec4f(c * 2.0 - 1.0, 0.5, 1.0), vec2f(c.x, 1.0 - c.y), k); }
@fragment fn fs(v: V) -> @location(0) vec4f { return textureSampleLevel(src, clampS, v.uv, i32(v.layer), 0.0); }`,
} as const;

export type LitePipelineName = keyof typeof LITE_WGSL;

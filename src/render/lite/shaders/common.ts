/**
 * What the shaders of the lite renderer have in common. All of them keep inside WebGPU's compatibility-mode rules: no storage
 * buffer in a vertex stage, no read of a depth texture but by comparison, flat values `either`, no fine derivatives, uniform
 * bindings under 16 KB, one colour target. Colours are pre-exposed. `ENC` (made by pipelines.ts) is true where the scene target is
 * rgb10a2unorm, gamma 2 over 0..4.
 */
/** Local lights a frame carries, and materials the table of the meshes holds. */
export const LITE_LIGHTS = 8;
export const LITE_MATERIALS = 256;
/** Rooms a frame shows, the open among them, and the lamps of all of them together. */
export const LITE_ROOMS = 64;
export const LITE_ROOM_LAMPS = 64;
/** Floats of one room and of one lamp in the table of the rooms: two and three vec4. */
export const ROOM_FLOATS = 8;
export const LAMP_FLOATS = 12;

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
export const COMMON = /* wgsl */ `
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
// How much of the Sun comes to a place; 'beyond': the answer for what the map does not hold.
fn sunTo(rel: vec3f, nl: f32, beyond: f32) -> f32 {
  let p = F.shadowVP * vec4f(rel, 1.0); let uv = p.xy * vec2f(0.5, -0.5) + 0.5; let z = p.z - 0.0006 - 0.0012 * (1.0 - nl); let t = 1.0 / f32(textureDimensions(shadowTex).x);
  let s = textureSampleCompareLevel(shadowTex, shadowS, uv + vec2f(-0.4, -0.9) * t, z) + textureSampleCompareLevel(shadowTex, shadowS, uv + vec2f(0.9, -0.4) * t, z)
    + textureSampleCompareLevel(shadowTex, shadowS, uv + vec2f(0.4, 0.9) * t, z) + textureSampleCompareLevel(shadowTex, shadowS, uv + vec2f(-0.9, 0.4) * t, z);
  let e = max(abs(uv.x - 0.5), abs(uv.y - 0.5)) * 2.0; let inside = e < 0.996 && p.z > 0.0 && p.z < 1.0;
  return select(beyond, mix(s * 0.25, beyond, smoothstep(0.9, 0.99, e)), inside);
}
fn shadowAt(rel: vec3f, nl: f32) -> f32 { return sunTo(rel, nl, 1.0); }
fn cloudCover(b: vec3f, lod: f32) -> f32 { return textureSampleLevel(coverTex, samp, mapUv(b), lod).r; }
fn ambient(n: vec3f) -> vec3f { let k = dot(n, F.vert.xyz); return mix(F.ambHor.rgb, select(F.ambDown.rgb, F.ambUp.rgb, k > 0.0), abs(k)) + vec3f(F.ambUp.w); }
fn lampAt(p: vec4f, c: vec4f, k: vec4f, rel: vec3f, n: vec3f) -> vec3f {
  var at = p.xyz;
  if (k.w > 1.5) { let s = k.xyz - p.xyz; at = p.xyz + s * clamp(dot(rel - p.xyz, s) / max(dot(s, s), 1e-4), 0.0, 1.0); }
  let to = at - rel; let d2 = dot(to, to); let l = to / sqrt(max(d2, 1e-4)); let fade = clamp(1.0 - d2 / (p.w * p.w), 0.0, 1.0);
  var beam = 1.0; if (k.w <= 1.0 && k.w > -1.0) { beam = smoothstep(k.w, mix(k.w, 1.0, 0.45), dot(-l, k.xyz)); }
  return c.rgb * (max(dot(n, l) * 0.85 + 0.15, 0.0) * beam * fade * fade / max(d2, c.w));
}
fn lamps(rel: vec3f, n: vec3f) -> vec3f {
  var sum = vec3f(0.0); let count = i32(F.misc.z);
  // (What burns outside a cabin does not light its inside: its walls cast no shadow here.)
  let inside = dot(rel, rel) < F.page.y * F.page.y;
  for (var i = 0; i < count; i++) {
    let p = F.lights[i * 3]; if (inside && length(p.xyz) > F.page.y) { continue; }
    sum += lampAt(p, F.lights[i * 3 + 1], F.lights[i * 3 + 2], rel, n);
  }
  return sum;
}
`;
export const INST = /* wgsl */ `
struct Inst { @location(3) m0: vec4f, @location(4) m1: vec4f, @location(5) m2: vec4f, @location(6) box: vec4f, @location(7) x: vec4f }
fn place(i: Inst, p: vec3f) -> vec3f { let q = vec4f(p, 1.0); return vec3f(dot(i.m0, q), dot(i.m1, q), dot(i.m2, q)); }
fn turn(i: Inst, n: vec3f) -> vec3f { return vec3f(dot(i.m0.xyz, n), dot(i.m1.xyz, n), dot(i.m2.xyz, n)); }
`;
export const FULL = /* wgsl */ `
struct Tri { @builtin(position) p: vec4f, @location(0) uv: vec2f }
fn tri(i: u32, z: f32) -> Tri { let c = vec2f(f32((i << 1u) & 2u), f32(i & 2u)); return Tri(vec4f(c * 2.0 - 1.0, z, 1.0), vec2f(c.x, 1.0 - c.y)); }
fn rayOf(uv: vec2f) -> vec3f { let s = uv * 2.0 - 1.0; return normalize(F.fwd.xyz + F.right.xyz * s.x - F.upv.xyz * s.y); }
`;

/** The WGSL of the lite renderer's pipelines, by their names. What all of them have in common is ./common.ts. */
import { GROUND_WGSL } from '../ground/shader';
import { COMMON, FULL, INST } from './common';
import { MESH_WGSL } from './mesh';

export { FRAME_FIELDS, LAMP_FLOATS, LITE_LIGHTS, LITE_MATERIALS, LITE_ROOM_LAMPS, LITE_ROOMS, ROOM_FLOATS } from './common';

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
  ground: COMMON + GROUND_WGSL,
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
  mesh: MESH_WGSL,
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

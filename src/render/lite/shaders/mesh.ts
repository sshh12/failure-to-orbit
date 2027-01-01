import { COMMON, INST, LITE_MATERIALS } from './common';

const SHADE = /* wgsl */ `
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

/** Every solid thing: craft, structures, cloth, cabins. One draw a mesh, its places from a vertex buffer. */
export const MESH_WGSL = COMMON + SHADE + INST + /* wgsl */ `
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
}`;

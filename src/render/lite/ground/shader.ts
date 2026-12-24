/** The WGSL of ground and sea (what stands before it: COMMON in ../shaders.ts, whose rules hold here too). */
import { PAINT_ROWS } from '../../terrain/paint';
import { PAINT_WGSL } from '../../terrain/shaders/paint';
import { CALMS, WAVES } from './waves';

/** Tiles held: the vertices of each are a row of a texture, and the row after them holds the waves. */
export const TILE_SLOTS = 256;

const WGSL = /* wgsl */ `
@group(1) @binding(0) var albT: texture_2d_array<f32>;
@group(1) @binding(1) var norT: texture_2d_array<f32>;
@group(1) @binding(2) var auxT: texture_2d_array<f32>;
@group(1) @binding(3) var nightT: texture_2d_array<f32>;
@group(1) @binding(4) var paintT: texture_2d<u32>;
fn paintRow(i: u32) -> vec4u { return textureLoad(paintT, vec2u(i % ${PAINT_ROWS}u, i / ${PAINT_ROWS}u), 0); }
${PAINT_WGSL}
@group(1) @binding(5) var vtx: texture_2d<u32>;
struct Tile { @location(4) m0: vec4f, @location(5) m1: vec4f, @location(6) m2: vec4f, @location(7) img: vec4f, @location(8) nit: vec4f, @location(9) det: vec4f, @location(10) ta: vec4f, @location(11) tb: vec4f, @location(12) c: vec4f, @location(13) s: vec4f }
struct V { @builtin(position) p: vec4f, @location(0) rel: vec3f, @location(1) uv: vec4f, @location(2) up: vec3f, @location(3) k: vec4f, @location(4) @interpolate(flat, either) ly: vec4f, @location(5) @interpolate(flat, either) ta: vec3f, @location(6) @interpolate(flat, either) tb: vec3f, @location(7) @interpolate(flat, either) s: vec4f, @location(8) t: vec3f, @location(9) at: vec3f, @location(10) lean: vec3f, @location(11) @interpolate(perspective, centroid) deep: vec2f }
fn put(i: Tile, p: vec3f) -> vec3f { let q = vec4f(p, 1.0); return vec3f(dot(i.m0, q), dot(i.m1, q), dot(i.m2, q)); }
// The sea at a place: how it leans, and w = its height. A wave the mesh is too coarse for is left out: 'quad' = its cells' size.
fn sea(rel: vec3f, up: vec3f, quad: f32, depth: f32) -> vec4f {
  var o = vec4f(0.0); var calm = clamp(depth * 0.25, 0.0, 1.0);
  for (var i = 0u; i < ${WAVES}u; i++) {
    let r = textureLoad(vtx, vec2u(i, ${TILE_SLOTS}u), 0); let k = bitcast<vec3f>(r.xyz); let g = unpack2x16float(r.w); let a = dot(k, rel) + g.y;
    let h = g.x * smoothstep(3.0, 6.0, 2.0 * PI / max(length(k) * quad, 1e-6)); o += vec4f((k - up * dot(k, up)) * -sin(a), cos(a)) * h;
  }
  for (var i = 0u; i < ${CALMS}u; i++) {
    let at = bitcast<vec4f>(textureLoad(vtx, vec2u(${WAVES}u + 2u * i, ${TILE_SLOTS}u), 0)); let r = bitcast<vec2f>(textureLoad(vtx, vec2u(${WAVES + 1}u + 2u * i, ${TILE_SLOTS}u), 0).xy);
    if (at.w > 0.0) { calm *= 1.0 - at.w * (1.0 - smoothstep(r.x, r.y, distance(rel, at.xyz))); }
  }
  return o * calm;
}
@vertex fn vs(@builtin(vertex_index) n: u32, i: Tile) -> V {
  let o = vec2u(n * 2u, u32(i.det.w)); let a = textureLoad(vtx, o, 0); let b = textureLoad(vtx, o + vec2u(1, 0), 0); let p = bitcast<vec3f>(a.xyz); let d = bitcast<vec3f>(vec3u(a.w, b.xy)); let uv = unpack2x16unorm(b.z); let hw = unpack2x16float(b.w);
  let k = max(clamp((length(put(i, p)) * i.ta.w - i.s.z) / (i.s.w - i.s.z), 0.0, 1.0), i.tb.w); var w = put(i, p + d * k); let up = normalize(w - i.c.xyz);
  var e = vec4f(0.0); if (i.c.w > 1.5 && hw.y > 0.0) { e = sea(w, up, i.det.z * (1.0 + k), hw.y); w += up * e.w; }
  return V(F.viewProj * vec4f(w, 1.0), w, vec4f(i.img.xy + uv * i.img.z, i.nit.xy + uv * i.nit.z), w - i.c.xyz, vec4f(i.det.xy + uv * i.det.z, hw), vec4f(i.img.w, i.det.w, i.nit.w, i.c.w), i.ta.xyz, i.tb.xyz, vec4f(i.s.xy, i.det.z, log2(i.img.z) + 3.0), vec3f(uv, k), p + d * k, e.xyz, vec2f(hw.y, step(0.0, hw.y)));
}
fn bump(p: vec2f, lod: f32) -> vec2f { let e = exp2(max(lod, 0.0)) / 128.0; let c = noise(p, lod); return vec2f(noise(p + vec2f(e, 0.0), lod) - c, noise(p + vec2f(0.0, e), lod) - c); }
// (Grain and waves by lattices turned against each other, so that no row of the noise's period shows. In 64ths: the detail's place
// wraps at 64. Each fades before its period is small on the screen; from there on a wave's roughness stands for it.)
fn onto(q: vec2f, m: vec2f) -> vec2f { return vec2f(m.x * q.x + m.y * q.y, m.x * q.y - m.y * q.x) / 64.0; }
fn seen(m: vec2f, lod: f32) -> f32 { return lod + log2(length(m) / 64.0); }
fn swell(q: vec2f, m: vec2f, drift: f32, lod: f32) -> vec2f { let k = seen(m, lod); let g = bump(onto(q, m) + drift, k) * (1.0 - smoothstep(0.0, 3.0, k)); return vec2f(m.x * g.x - m.y * g.y, m.y * g.x + m.x * g.y) / length(m); }
fn grain(q: vec2f, m: vec2f, lod: f32) -> f32 { let k = seen(m, lod); return (noise(onto(q, m), k) - 0.5) * (1.0 - smoothstep(0.0, 2.5, k)); }
@fragment fn fs(v: V) -> @location(0) vec4f {
  let dlx = dpdx(v.at); let dly = dpdy(v.at); var raw = textureSample(albT, clampS, v.uv.xy, i32(v.ly.x)).rgb; let nt = textureSample(norT, clampS, v.t.xy, i32(v.ly.y)); let layer = i32(max(v.ly.x, 0.0)); let ax = textureSample(auxT, clampS, v.uv.xy, layer).r; let nightL = textureSample(nightT, clampS, v.uv.zw, i32(max(v.ly.z, 0.0))).r;
  let foot = max(length(dpdx(v.k.xy)), length(dpdy(v.k.xy))); let lod = log2(max(foot * 128.0, 1e-4)); let d = length(v.rel); let dir = v.rel / d; let up = normalize(v.up); let L = F.sun.xyz; let air = v.ly.w; let far = F.vert.w;
  let T = normalize(v.ta - up * dot(v.ta, up)); let B = normalize(v.tb - up * dot(v.tb, up)); let slope = atanh(clamp(nt.rg * 2.0 - 1.0, vec2f(-0.996), vec2f(0.996))) * v.s.x;
  let mu = dot(up, L); let h = v.k.z; var sunT = vec3f(smoothstep(-0.004, 0.006, mu)); if (air > 0.5) { sunT = trans(max(h, 0.0), mu); }
  var sky = ambient(up); if (air > 0.5) { sky = mix(sky, F.sunLit.w * vec3f(0.05, 0.075, 0.11) * smoothstep(-0.08, 0.35, mu), far); }
  let near = shadowAt(v.rel, max(mu, 0.0)); var open = near; if (air > 0.5 && F.layer.z > 0.0) { open *= 1.0 - 0.6 * smoothstep(0.12, 0.8, cloudCover(normalize(fixedDir(up) + fixedDir(L) * (F.layer.z / F.fwd.w / max(mu, 0.15))), 1.0)); }
  // The shore: where the mesh is coarser than the picture of the water, that picture; where it is finer, the height itself. Water
  // of the picture that lies high over the sea is a lake whose bed the wheels are on: ground, unless seen from so far that nothing is.
  // (A ridge seen along its side falls by metres within a pixel. So the depth is taken where the pixel has the triangle, one with three
  // dry corners is dry, and the line is no softer than a quarter of a metre: else drops of sea stand along the ridge.)
  let shore = clamp(v.s.w + v.t.z, 0.0, 1.0); let deep = v.deep.x; let broad = clamp((ax - 0.5) / max(fwidth(ax), 0.05) + 0.5, 0.0, 1.0) * (1.0 - smoothstep(1.0, 2.0, -deep / (v.s.z * (1.0 + v.t.z))));
  let exact = clamp(deep / clamp(fwidth(v.k.w), 1e-3, 0.25) + 0.5, 0.0, 1.0) * step(1e-3, v.deep.y) * step(0.02, textureSampleLevel(auxT, clampS, v.uv.xy, layer, 5.0).r); let wet = mix(exact, broad, shore); var c: vec3f;
  let V = -dir; let nv = max(dot(up, V), 0.02);
  if (wet < 1.0) {
    // (The picture's sea reaches over the mesh's land: bare rock there.)
    raw = mix(raw, vec3f(0.12, 0.105, 0.085), smoothstep(0.2, 0.7, ax) * (1.0 - shore));
    let q = v.k.xy; let wide = grain(q, vec2f(-9.0, 5.0), lod); var tone = 1.0 + grain(q, vec2f(3.0, -2.0), lod) * 0.35 + wide * 0.35 + grain(q, vec2f(61.0, -17.0), lod) * (0.45 + 0.8 * wide) + grain(q, vec2f(173.0, 131.0), lod) * 0.35 + grain(q, vec2f(-613.0, 419.0), lod) * 0.45;
    var g = swell(q, vec2f(61.0, -17.0), 0.0, lod) * 1.1 + swell(q, vec2f(173.0, 131.0), 0.0, lod) * 0.5 + swell(q, vec2f(-9.0, 5.0), 0.0, lod) * 0.5 + swell(q, vec2f(-613.0, 419.0), 0.0, lod) * 0.4; var alb = raw * mix(1.0, tone, 0.8);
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
    let q = v.k.xy; let time = F.right.w; let s = (swell(q, vec2f(7.0, 3.0), time * 0.004, lod) + swell(q, vec2f(5.0, -11.0), time * -0.006, lod) + swell(q, vec2f(-29.0, 17.0), time * 0.02, lod) * 0.9 + swell(q, vec2f(101.0, 83.0), time * 0.06, lod) * 0.7 + swell(q, vec2f(-331.0, 253.0), time * 0.17, lod) * 0.5) * (0.55 + 0.9 * noise(q * vec2f(1.0, 2.0) / 64.0, lod - 5.0));
    var n = normalize(up - v.lean - T * s.x - B * s.y); n = normalize(n + V * max(0.0, 0.03 - dot(n, V))); let wv = max(dot(n, V), 0.03); let nl = max(mu, 0.0);
    let H = normalize(L + V); let nh = max(dot(n, H), 0.0); let rough = clamp(0.06 + 0.025 * max(lod, 0.0), 0.06, 0.24); let a2 = rough * rough; let k = nh * nh * (a2 - 1.0) + 1.0; let fr = 0.02 + 0.98 * pow(1.0 - wv, 5.0) * (1.0 - 0.6 * rough);
    let R = reflect(dir, n); let env = mix(skyAt(normalize(R + up * max(0.0, 0.02 - dot(R, up)))), sky, max(far, smoothstep(0.1, 0.24, rough) * 0.5)); let shallow = exp(-max(deep, 0.0) * 0.12) * (1.0 - far);
    let body = mix(vec3f(0.0035, 0.013, 0.026), vec3f(0.05, 0.14, 0.13), shallow) * (nl * sunT * F.sunLit.w * (0.3 + 0.7 * open) + sky); let surf = smoothstep(1.4, 0.0, deep + (noise(q + time * 0.02, lod) - 0.5) * 3.0) * smoothstep(0.3, 0.75, noise(onto(q, vec2f(-331.0, 253.0)) - time * 0.05, seen(vec2f(-331.0, 253.0), lod)) + 0.25 * smoothstep(0.8, 0.0, deep)) * 0.6 * (1.0 - smoothstep(1.0, 5.0, lod));
    let water = env * fr + body * (1.0 - fr) + sunT * F.sunLit.w * min(a2 / (k * k) * fr * 0.25 / max(wv, 0.1), 60.0) * open * nl + vec3f(0.7) * (nl * sunT * F.sunLit.w + sky) * surf + vec3f(0.05) * lamps(v.rel, up); c = mix(c, water, wet);
  }
  if (v.ly.z >= 0.0) { c += vec3f(1.0, 0.72, 0.42) * (nightL * nightL * 6.0 * F.misc.x * smoothstep(0.03, -0.12, mu)); }
  if (air > 0.5) { let A = aerialFar(v.rel, up, h); c = c * A.T + A.L; } else { let A = aerial(v.rel); if (F.upv.w < F.ozone.w) { c = c * A.T + A.L; } }
  return vec4f(enc(c), 1.0);
}`;

/** As a phone's compiler is given it: without the comments, a tenth of its length. */
export const GROUND_WGSL = WGSL.replace(/^\s*\/\/.*\n/gm, '').replace(/^ +/gm, '');

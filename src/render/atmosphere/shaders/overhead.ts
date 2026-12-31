/**
 * The clouds over a path through the air for light that comes from high above them: a moon's, and the glow of the sky once
 * the sun is set. Nothing of that has shafts anybody could see, so the cover overhead at the two ends of the path does.
 * (Along the line to a sun under the horizon there are clouds too, but those of a country thousands of kilometres away.)
 */
export const OVERHEAD_WGSL = /* wgsl */ `
struct AtmoOverhead {
  passed: vec2f,   // what the clouds leave of such a light, at the two ends of the path
  down: vec2f,     // how far the sun is set there, 0..1
}
/// ... for the first sEnd metres of the path of 'ray' (camera ray d).
fn atmoOverhead(bi: u32, d: vec3f, ray: AtmoRay, sEnd: f32) -> AtmoOverhead {
  var o = AtmoOverhead(vec2f(1.0), vec2f(0.0));
  if (i32(bi) != atmo.bodies.z || atmo.far.w <= 0.5) { return o; }
  var n: array<vec3f, 2>;
  for (var e = 0; e < 2; e++) {
    n[e] = normalize(d * (ray.t0 + f32(e) * sEnd) - frame.bodies[bi].center.xyz);
    o.down[e] = smoothstep(0.0, 0.035, -dot(n[e], frame.bodies[bi].sunDir.xyz));
  }
  if (max(o.down.x, o.down.y) <= 0.0) { return o; }
  for (var e = 0; e < 2; e++) {
    let q = rootToFixed(bi, n[e]);
    let uv = vec2f(fract((atan2(q.y, q.x) + atmo.far.z) / TWO_PI + 0.5), acos(clamp(q.z, -1.0, 1.0)) / PI);
    let c = textureSampleLevel(atmoCoverageWide, linearClamp, uv, 0.0).r;
    o.passed[e] = atmoCloudPass(c * (1.0 + 7.0 * c) * atmo.far.y).y;
  }
  return o;
}
/// What the air at the distance s of that path scatters towards the eye. 'sj' = where the sun's cloud shadow is looked up.
fn atmoOverheadSource(over: AtmoOverhead, bi: u32, d: vec3f, ray: AtmoRay, sj: f32, s: f32, sEnd: f32, o: AtmoSample) -> vec3f {
  if (max(over.down.x, over.down.y) <= 0.0) { return atmoCloudedSource(o.direct, o.multi, atmoCloudPassOnRay(bi, d, ray, sj)); }
  let f = saturate(s / sEnd);
  let under = saturate((atmo.far.x - frame.bodies[bi].center.w - atmoRayAltitude(ray, s)) / 600.0);
  let passed = vec2f(mix(1.0, mix(over.passed.x, over.passed.y, f), under));
  let down = mix(over.down.x, over.down.y, f);
  if (down >= 1.0) { return atmoCloudedSource(o.direct, o.multi, passed); }
  return atmoCloudedSource(o.direct, o.multi, mix(atmoCloudPassOnRay(bi, d, ray, sj), passed, down));
}
`;

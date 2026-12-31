/**
 * The shared water shading function: registered as the overridable chunk "brdf_water", so the deferred
 * lighting of the far sea-level sheet and the ocean's forward near-field pass evaluate the SAME code with the
 * same inputs. Fixed signatures: brdfWaterDirect(s, l), brdfWaterAmbient(s, a),
 * plus waterAlpha(s) and waterBodyColor(s).
 *
 * Model
 *  - Specular, F0 = 0.02. The slope variance not carried by the shading normal is unresolved and goes into the
 *    lobe: sigma^2_unresolved = (1 - resolved fraction) x (0.003 + 0.00512 U10) (Cox-Munk mean square slope) x the
 *    roughness field. The sun and the other lights are mirrored with the Gaussian slope distribution of that
 *    variance itself (Beckmann, Smith shadowing); the sky reflection's lobe is a GGX alpha = GGX_KAPPA x sigma of
 *    the same half-maximum width. One formula for the broad glint from orbit and the glitter path at the surface.
 *  - Glitter: the lobe is the EXPECTATION of the sun's image in the unresolved facets. A cell of the sea that
 *    holds N facets (its area / glintFacetSizeM^2) has on average k = N x P(slope) (n.h) Omega_sun / (4 l.h) of
 *    them mirroring the sun (P = the sea's Gaussian slope distribution); the lobe is multiplied by a factor of
 *    expectation 1 drawn per cell, (1 + k) / k x u^(1/k) for u uniform in (0, 1): for k << 1 nearly every cell is
 *    dark and a few carry the whole energy (a sparkle of up to the sun's own radiance on one facet), for k >> 1
 *    every cell is near the mean. Continuous in k, so two shadings of one point that differ a little (the forward
 *    and the deferred pass at the hand-over) differ a little. Cells are sea-anchored squares no larger than the
 *    pixel (two levels of 2^k / 64 m, blended), re-drawn about 14 times a second, cell by cell; cells of more than
 *    a few metres hold so many facets that one sparkle is below the sea's own radiance: there the lobe is smooth.
 *    From orbit and from 10 km the glint is a sheen; from a parachute it is sparkles on dark water.
 *  - Far waves: where the surface it is handed is the flat sheet (or the near field fading out), the shading
 *    normal is tilted by the far-wave bank (farWaves.ts), each component band-limited by the pixel footprint along
 *    its own direction, its variance taken out of the lobe.
 *  - Roughness field (fieldModel.ts): wind, slicks, gusts and wind rows in the planet-fixed wind chart.
 *  - Sky reflection: mean Fresnel of the visible facets (a fit to the integral over a Gaussian sea: 0.44 at the
 *    horizon at 7 m/s) x the sky along the mean direction those facets mirror (up to 2 sigma above a flat sea's at
 *    the horizon, below it from 20 degrees up), from the sky-view table near the camera (by night the environment
 *    probe, kept above the horizon), the local sky irradiance / pi far away; where that ray meets a cloud (chunk
 *    "cloud_shadow", looked up where the ray crosses the layer) the cloud's under-side with the sky behind it by
 *    the share the cloud lets through: the sky the camera would see there.
 *  - The imagery colour and the bed count over a shelf only (they fade out between 60 and 150 m of depth): deep
 *    water takes nothing from the fragment under it.
 *  - Body colour: the shallow-water remote-sensing reflectance of Lee et al. (1998/1999) with per-channel
 *    absorption a (BodyDef.render.ocean.absorption) and backscatter bb (params), single scattering of the
 *    water column (rrs_deep = (0.084 + 0.17 u) u, u = bb / (a + bb)) attenuated along the refracted sun and
 *    view paths, and the bottom seen through the column: rrs = rrs_deep (1 - e^-(1/muW + Du/muV) K H) +
 *    (rho_b / pi) e^-(1/muW + Db/muV) K H, Rrs = 0.5 rrs / (1 - 1.5 rrs). H = decodeWaterDepth(s.param); the
 *    bottom albedo rho_b is the imagery colour (s.albedo: turquoise over shelves), whose chroma also tints the
 *    deep term (regional colour: plankton, sediment). Fresnel transmission at grazing sun and view angles.
 *  - Foam: the forward pass hands its resolved foam in (below) and the share of the pixel that breaking crests make
 *    white beside it (waterWhite); the far sheet has the mean of both, the body's whitecap coverage (params.ts). Foam is
 *    a diffuse layer lit on the wave's own slope; it hides the specular and the body under it.
 *
 * Surface fields for MATERIAL_WATER (what the far sheet writes leaves the extras 0):
 *   n         shading normal (the sheet's normal, or the resolved wave normal)
 *   roughness FRACTION of the Cox-Munk slope variance already carried by n (0 = none, the far sheet)
 *   albedo    imagery colour of the water;  param = encodeWaterDepth(depth below the sea surface)
 *   metallic  resolved foam coverage x opacity, clearcoat the albedo of that foam relative to the body's foam albedo;
 *             clearcoatRoughness 0 = a pass without foam of its own, 1 = with, above 1 by the surf's share of it
 *   t         where clearcoatRoughness is set (the forward pass): the normal of the foam's own relief
 *
 * Private inputs a forward pass may set before calling (the deferred pass leaves the defaults):
 *   waterAnchor    xyz = a camera-relative point, w = how far (0..1) it replaces the point brdf_water looks its
 *                  planet-fixed lattices up at (glitter cells, far waves, field: by default where the eye ray
 *                  meets the sea-level sphere); the near field passes its surface point and its wave detail
 *   waterFarWeight amplitude of the far-wave bank (default 1; the near field passes sqrt(1 - detail^2))
 *   waterFieldValue / waterFieldBaked (variant "ocean_water_forward" only) the roughness field from the pass's
 *                  baked texture and how far it replaces the evaluated field (1 = wholly)
 */
import { MAX_BODIES } from '@/render/core';
import { FAR_WAVE_COUNT, type FarWave } from '../farWaves';
import { FIELD } from '../fieldModel';
import type { OceanTunables } from '../params';
import { WATER_IMAGERY_DEPTH } from '../brdfModel';
import { GGX_KAPPA, whitecapCoverage } from '../params';

const f = (x: number): string => (Number.isInteger(x) ? `${x}.0` : String(x));

/** What the chunk compiles in per body with an ocean. */
export interface WaterBody {
  tunables: OceanTunables;
  /** Mean of the raw roughness field (fieldModel.fieldMean): the shader divides by it. */
  fieldMean: number;
  /** The far-wave bank (FAR_WAVE_COUNT components). */
  farWaves: readonly FarWave[];
}

/**
 * The wind chart, its noise and the roughness field (the WGSL of fieldModel.ts). Needs the chunk "frame" (PI,
 * TWO_PI, sq). Included by the brdf chunk and by the bake of the field texture (fieldWgsl.ts).
 */
export const WATER_FIELD_WGSL = /* wgsl */ `
// true = the shipped field; false = slick filaments on the bare streamlines, without their meander (a perf probe
// of OceanDebug.setFieldMeander: what the meander's two noise lookups cost a pass by being in its shader).
const WATER_FIELD_MEANDER = true;
/// A point in the wind chart of a body (a Mercator chart of its sea-level sphere, x along the compass direction the
/// wind blows toward, y across it to the right; metres at the equator), split so that float32 keeps it exact: the
/// coordinates of an ORIGIN near the point (large; the same for every pixel of a frame) and the offset of the point
/// from it (small, formed without cancellation).
struct WaterChart {
  base: vec2f,
  d: vec2f,
  cosLat: f32,    // surface metres per chart metre at the point
  seam: f32,      // 0 = this chart alone .. 1 = the chart cut on the other side of the planet alone
}

fn waterAtanh(x: f32) -> f32 {
  if (abs(x) < 0.1) {
    let x2 = x * x;
    return x * (1.0 + x2 * (0.33333333 + x2 * (0.2 + x2 * 0.14285714)));
  }
  return 0.5 * log((1.0 + x) / (1.0 - x));
}

/// c = body-fixed position of the origin (m from the body's centre: the camera, or a bake's reference point),
/// dlt = body-fixed offset of the point from it, radius = sea-level radius, wind = (sin, cos) of the compass
/// direction the wind blows toward. variant 0 = the chart cut along the +-180 deg meridian, 1 = the same chart cut
/// along the prime meridian (used, blended over 'seam', within 12 deg of the +-180 deg meridian).
fn waterChartOf(c: vec3f, dlt: vec3f, radius: f32, wind: vec2f, variant: f32) -> WaterChart {
  let p = c + dlt;
  let rc = max(length(c), 1.0);
  let rp = max(length(p), 1.0);
  var lonC = atan2(c.y, c.x);
  let dLon = atan2(c.x * dlt.y - c.y * dlt.x, c.x * c.x + c.y * c.y + c.x * dlt.x + c.y * dlt.y);
  let lonP = lonC + dLon;
  var o: WaterChart;
  o.seam = smoothstep(2.94, 3.04, abs(lonP - TWO_PI * floor(lonP / TWO_PI + 0.5)));
  if (variant > 0.5) { lonC -= select(-PI, PI, lonC >= 0.0); }
  let lonBase = lonC - TWO_PI * floor((lonC + dLon) / TWO_PI + 0.5);
  let uC = clamp(c.z / rc, -0.9995, 0.9995);
  let dr = (2.0 * dot(c, dlt) + dot(dlt, dlt)) / (rp + rc);
  let dU = (dlt.z * rc - c.z * dr) / (rc * rp);
  let uP = clamp(uC + dU, -0.9995, 0.9995);
  let dPsi = waterAtanh(dU / (1.0 - uP * uC));
  let xb = radius * lonBase;
  let yb = radius * 0.5 * log((1.0 + uC) / (1.0 - uC));
  let xd = radius * dLon;
  let yd = radius * dPsi;
  o.base = vec2f(xb * wind.x + yb * wind.y, xb * wind.y - yb * wind.x);
  o.d = vec2f(xd * wind.x + yd * wind.y, xd * wind.y - yd * wind.x);
  o.cosLat = sqrt(max(1.0 - uP * uP, 1e-6));
  return o;
}

fn waterHash(i: vec2i, seed: i32) -> u32 {
  var h = (u32(i.x) * 0x8da6b343u) ^ (u32(i.y) * 0xd8163841u) ^ (u32(seed) * 0xcb1ab31fu);
  h = (h ^ (h >> 16u)) * 0x7feb352du;
  h = (h ^ (h >> 15u)) * 0x846ca68bu;
  return h ^ (h >> 16u);
}
fn waterGradVec(i: vec2i, seed: i32) -> vec2f {
  let hb = waterHash(i, seed) & 7u;
  let sx = select(1.0, -1.0, (hb & 1u) != 0u);
  let sy = select(1.0, -1.0, (hb & 2u) != 0u);
  let axis = select(vec2f(sy, 0.0), vec2f(0.0, sy), (hb & 1u) != 0u);
  return select(axis, vec2f(0.70710678 * sx, 0.70710678 * sy), hb < 4u);
}
/// 2-D gradient noise (fieldNoise2G) at the lattice coordinate cell + off: 'cell' is the large part (its integer
/// part and its fraction are taken exactly), 'off' the small precise part. x = the value, yz = its gradient per
/// lattice unit.
fn waterNoise2G(cell: vec2f, off: vec2f, seed: i32) -> vec3f {
  let cb = floor(cell);
  let x = (cell - cb) + off;
  let xf = floor(x);
  let i = vec2i(cb) + vec2i(xf);
  let t = x - xf;
  let u = t * t * t * (t * (t * 6.0 - 15.0) + 10.0);
  let du = 30.0 * t * t * (t * (t - 2.0) + 1.0);
  let ga = waterGradVec(i, seed);
  let gb = waterGradVec(i + vec2i(1, 0), seed);
  let gc = waterGradVec(i + vec2i(0, 1), seed);
  let gd = waterGradVec(i + vec2i(1, 1), seed);
  let a = dot(ga, t);
  let b = dot(gb, t - vec2f(1.0, 0.0));
  let c = dot(gc, t - vec2f(0.0, 1.0));
  let d = dot(gd, t - vec2f(1.0, 1.0));
  let ab = mix(a, b, u.x);
  let cd = mix(c, d, u.x);
  let g = mix(mix(ga, gb, u.x), mix(gc, gd, u.x), u.y) + vec2f(du.x * mix(b - a, d - c, u.y), du.y * (cd - ab));
  return vec3f(mix(ab, cd, u.y), g) * ${f(FIELD.noiseScale)};
}
/// The same, the value alone.
fn waterNoise2(cell: vec2f, off: vec2f, seed: i32) -> f32 {
  let cb = floor(cell);
  let x = (cell - cb) + off;
  let xf = floor(x);
  let i = vec2i(cb) + vec2i(xf);
  let t = x - xf;
  let u = t * t * t * (t * (t * 6.0 - 15.0) + 10.0);
  let a = dot(waterGradVec(i, seed), t);
  let b = dot(waterGradVec(i + vec2i(1, 0), seed), t - vec2f(1.0, 0.0));
  let c = dot(waterGradVec(i + vec2i(0, 1), seed), t - vec2f(0.0, 1.0));
  let d = dot(waterGradVec(i + vec2i(1, 1), seed), t - vec2f(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y) * ${f(FIELD.noiseScale)};
}
/// Noise of the chart point, lattice period 'scale' (along, across), lattice offset 'o'.
fn waterChartNoise(ch: WaterChart, scale: vec2f, o: vec2f, seed: i32) -> f32 {
  return waterNoise2(ch.base / scale, ch.d / scale + o, seed);
}
/// Weight of a noise octave of period 'scale' (m) seen with 'footprint' (m): 1 well resolved, 0 below about two pixels.
fn waterOctave(footprint: f32, scale: f32) -> f32 { return 1.0 - smoothstep(0.25, 0.6, footprint / scale); }
/// Fraction of a footprint 'fp' (noise units) centred 'dist' from a line that lies within 'hw' of the line (the
/// line's edges soft even where the footprint is sharp: full on the line itself, half at hw, nothing from 2 hw).
fn waterLineCover(dist: f32, hw: f32, fp: f32) -> f32 {
  let w = max(max(fp, 2.0 * hw), 1e-9);
  return saturate((min(dist + 0.5 * w, hw) - max(dist - 0.5 * w, -hw)) / w);
}

/// The stream function of the surface currents at chart point 'ch' (fieldStream): psi, and its gradient per chart
/// metre. Its level sets are the streamlines that slick filaments and fronts lie along.
struct WaterStream { psi: f32, g: vec2f }
fn waterStream(ch: WaterChart, footprint: f32) -> WaterStream {
  let z0 = waterNoise2G(ch.base / ${f(FIELD.psi0)}, ch.d / ${f(FIELD.psi0)} + vec2f(3.1, 7.7), 13);
  let z1 = waterNoise2G(ch.base / ${f(FIELD.psi1)}, ch.d / ${f(FIELD.psi1)} + vec2f(4.4, 2.9), 22);
  var s: WaterStream;
  s.psi = z0.x + ${f(FIELD.psiA1)} * z1.x;
  s.g = z0.yz / ${f(FIELD.psi0)} + z1.yz * ${f(FIELD.psiA1 / FIELD.psi1)};
  let o2 = waterOctave(footprint, ${f(FIELD.psi2)});
  if (o2 > 0.0) {
    let z2 = waterNoise2G(ch.base / ${f(FIELD.psi2)}, ch.d / ${f(FIELD.psi2)} + vec2f(6.3, 8.1), 23);
    s.psi += ${f(FIELD.psiA2)} * o2 * z2.x;
    s.g += z2.yz * (${f(FIELD.psiA2 / FIELD.psi2)} * o2);
  }
  return s;
}

/// The roughness field before normalisation (fieldModel.fieldRaw) at chart point 'ch'. The footprint it is seen with
/// is an ellipse on the sea (surface m): fpS.x across the view, fpS.y along the unit direction 'vh' of the view in
/// the chart's axes. q = (wind variability, front strength, gust variability, filament strength), u10 the sea's wind.
fn waterFieldRaw(ch: WaterChart, q: vec4f, u10: f32, fpS: vec2f, vh: vec2f) -> f32 {
  let fp = fpS.x / ch.cosLat;
  let fpM = max(fpS.x, fpS.y) / ch.cosLat;
  let n0 = waterChartNoise(ch, vec2f(${f(FIELD.wind)}), vec2f(0.0), 11);
  var n1 = 0.0;
  let ow = waterOctave(fpM, ${f(FIELD.wind2)});
  if (ow > 0.0) { n1 = waterChartNoise(ch, vec2f(${f(FIELD.wind2)}), vec2f(1.9, 5.3), 12) * ow; }
  let wind = exp(1.3 * q.x * (n0 + 0.5 * n1));
  // Films survive a light wind only (FIELD.filmWind0); the field's wind term is the local wind over the sea's.
  let films = 1.0 - smoothstep(${f(FIELD.filmWind0)}, ${f(FIELD.filmWind1)}, u10 * wind);
  let st = waterStream(ch, fpM);
  var slick = 0.0;
  var front = 0.0;
  if (films > 0.0) {
    // The function the filaments are level sets of: the stream function with the meander (a film does not lie on
    // a streamline to the metre; without it the bundles were exactly parallel, evenly spaced contour lines).
    // An octave of it fades out where the footprint no longer resolves it: the filament is then drawn on the
    // streamline itself, spread over the band it wanders in (blur: the variance, in psi^2, of what has faded).
    var psiL = st.psi;
    var gL = st.g;
    let om0 = select(0.0, waterOctave(fpM, ${f(FIELD.meander0)}), WATER_FIELD_MEANDER);
    let om1 = select(0.0, waterOctave(fpM, ${f(FIELD.meander1)}), WATER_FIELD_MEANDER);
    if (om0 > 0.0) {
      let m0 = waterNoise2G(ch.base / ${f(FIELD.meander0)}, ch.d / ${f(FIELD.meander0)} + vec2f(8.3, 1.7), 31);
      psiL += ${f(FIELD.meanderA0)} * om0 * m0.x;
      gL += m0.yz * (${f(FIELD.meanderA0 / FIELD.meander0)} * om0);
    }
    if (om1 > 0.0) {
      let m1 = waterNoise2G(ch.base / ${f(FIELD.meander1)}, ch.d / ${f(FIELD.meander1)} + vec2f(2.2, 9.4), 32);
      psiL += ${f(FIELD.meanderA1)} * om1 * m1.x;
      gL += m1.yz * (${f(FIELD.meanderA1 / FIELD.meander1)} * om1);
    }
    let blur = 0.168 * (${f(FIELD.meanderA0 * FIELD.meanderA0)} * (1.0 - om0 * om0) + ${f(FIELD.meanderA1 * FIELD.meanderA1)} * (1.0 - om1 * om1));
    let gl = length(gL);
    // The footprint's extent across the filaments (along the gradient of that function).
    var al = 0.0;
    if (gl > 0.0) { al = abs(dot(gL, vh)) / gl; }
    let fpd = sqrt(sq(fpM * al) + sq(fp) * (1.0 - al * al));
    {
      // Filaments: one line per cell of psi x lines, in the cells that hold one; where it lies in its cell, how
      // wide it is, how strong and where along its length it shows are the cell's own, its width on the sea its
      // width in psi over the gradient. The cells on either side are looked at too (a footprint that reaches
      // across a cell boundary sees the neighbour's line).
      let g = ${f(FIELD.lines)} * gl;
      let v = psiL * ${f(FIELD.lines)};
      let ci = floor(v);
      let fpv = fpd * g;
      let gate = waterChartNoise(ch, vec2f(${f(FIELD.lineGate)}), vec2f(0.0), 16);
      // (Named 'stretch': 'patch' is a reserved word of WGSL.)
      let stretch = waterChartNoise(ch, vec2f(${f(FIELD.linePatch)}), vec2f(3.7, 0.9), 33);
      var cov = 0.0;
      for (var j = -1; j <= 1; j++) {
        let cj = ci + f32(j);
        let h = waterHash(vec2i(i32(cj), 7), 41);
        // (Filaments come in bundles: runs of cells, dense or nearly empty.)
        let dense = f32(waterHash(vec2i(i32(floor(cj / ${f(FIELD.lineBundle)})), 9), 47) & 1023u) / 1024.0 < ${f(FIELD.lineDense)};
        if (f32(h & 1023u) / 1024.0 >= select(${f(FIELD.lineOutside)}, ${f(FIELD.lineInBundle)}, dense)) { continue; }
        let r2 = f32((h >> 10u) & 1023u) / 1024.0;
        let r3 = f32((h >> 20u) & 1023u) / 1024.0;
        let r4 = f32(waterHash(vec2i(i32(cj), 11), 53) & 1023u) / 1024.0;
        let shown = smoothstep(-0.35, 0.25, gate + (r2 - 0.5) * 0.9);
        let hw = min((${f(FIELD.lineHalfMin)} + ${f(FIELD.lineHalfMax - FIELD.lineHalfMin)} * r3) * shown, ${f(FIELD.lineHalfCap)} * g);
        // (Its own strength, and stretches where it is faint.)
        let strength = (0.55 + 0.45 * r4) * smoothstep(-0.35, 0.35, stretch + (r4 - 0.5) * 0.8);
        // (The meander the footprint does not resolve: the same film spread over the band it wanders in.)
        let wide = sqrt(hw * hw + ${f(2 * FIELD.lines * FIELD.lines)} * blur);
        cov += waterLineCover(abs(v - (cj + 0.2 + 0.6 * r2)), wide, fpv) * strength * (hw / max(wide, 1e-9));
      }
      // (Where the CURRENT is slow, whatever the meander adds to the gradient.)
      slick = mix(min(cov, 1.0), ${f(FIELD.lineMean)}, smoothstep(0.8, 1.6, fpv)) * films * smoothstep(${f(FIELD.lineSlow0)}, ${f(FIELD.lineSlow1)}, length(st.g));
    }
  }
  if (films > 0.0) {
    // Fronts: one long line (a level set of a slow noise, bent by the currents), calm right behind it, the open
    // sea's roughness again some kilometres further on. Distances from the function's value over its gradient.
    let zf = waterNoise2G(ch.base / ${f(FIELD.front)}, ch.d / ${f(FIELD.front)} + vec2f(2.7, 6.1), 18);
    let phi = zf.x - ${f(FIELD.frontLevel)} + ${f(FIELD.frontBend)} * st.psi;
    let gp = zf.yz / ${f(FIELD.front)} + ${f(FIELD.frontBend)} * st.g;
    let pl = max(length(gp), 1e-12);
    let d = phi / pl;
    let ax = abs(dot(gp, vh)) / pl;
    let edge = max(sqrt(sq(fpM * ax) + sq(fp) * (1.0 - ax * ax)), ${f(FIELD.frontEdge)});
    front = smoothstep(-edge, edge, d) * exp(-max(d, 0.0) / ${f(FIELD.frontTail)}) * films;
  }
  // Gusts (cat's paws): broad and weak.
  var gust = 0.0;
  let og = waterOctave(fpM, ${f(FIELD.gust0Across)});
  if (og > 0.0) {
    gust = waterChartNoise(ch, vec2f(${f(FIELD.gust0Along)}, ${f(FIELD.gust0Across)}), vec2f(0.0), 20) * og;
    let o1 = waterOctave(fpM, ${f(FIELD.gust1)});
    // (Turned by atan(0.6 / 0.8) against the first octave's lattice.)
    if (o1 > 0.0) {
      let rb = vec2f(0.8 * ch.base.x + 0.6 * ch.base.y, 0.8 * ch.base.y - 0.6 * ch.base.x);
      let rd = vec2f(0.8 * ch.d.x + 0.6 * ch.d.y, 0.8 * ch.d.y - 0.6 * ch.d.x);
      gust += 0.6 * waterNoise2(rb / ${f(FIELD.gust1)}, rd / ${f(FIELD.gust1)}, 24) * o1;
    }
  }
  // Internal-wave packets in a few places: narrow rough bands (where the wave's convergence crosses) 1.3 km apart,
  // bent by the currents, on calmer water between them.
  var iw = 0.0;
  let oi = waterOctave(fpM, ${f(0.5 * FIELD.internalWave)});
  if (oi > 0.0) {
    let packet = smoothstep(0.45, 0.6, waterChartNoise(ch, vec2f(${f(FIELD.internalPatch)}), vec2f(5.5, 2.5), 21));
    if (packet > 0.0) {
      let xw = ch.d.x + ${f(FIELD.internalBend)} * st.psi;
      let crest = pow(0.5 + 0.5 * sin(TWO_PI * (fract(ch.base.x / ${f(FIELD.internalWave)}) + xw / ${f(FIELD.internalWave)})), 6.0);
      // Trains of eight crests, the leading one strongest (a soliton packet), not an endless grating.
      let train = exp(-3.0 * fract(fract(ch.base.x / ${f(8 * FIELD.internalWave)}) + xw / ${f(8 * FIELD.internalWave)}));
      iw = (crest - 0.2256) * 1.5 * packet * oi * train;
    }
  }
  return wind * exp(1.5 * q.z * gust) * (1.0 + 0.18 * iw) * (1.0 - 0.9 * q.w * slick) * (1.0 - 0.55 * q.y * front);
}
/// The roughness field (mean 1) at the chart point of variant 0 'ch'; 'c', 'dlt', 'radius', 'wind' as it was made
/// from (the other cut of the chart is blended in near the +-180 deg meridian). invMean = 1 / fieldMean.
fn waterField(ch: WaterChart, c: vec3f, dlt: vec3f, radius: f32, wind: vec2f, q: vec4f, u10: f32, invMean: f32, fpS: vec2f, vh: vec2f) -> f32 {
  var m = waterFieldRaw(ch, q, u10, fpS, vh);
  if (ch.seam > 0.0) { m = mix(m, waterFieldRaw(waterChartOf(c, dlt, radius, wind, 1.0), q, u10, fpS, vh), ch.seam); }
  return m * invMean;
}
`;

// Deferred path: the field per shaded point (evaluated once per point by waterPoint).
const FIELD_PER_PIXEL = /* wgsl */ `
fn waterFieldOf(ch: WaterChart, c: vec3f, dlt: vec3f, radius: f32, wind: vec2f, q: vec4f, u10: f32, invMean: f32, fpS: vec2f, vh: vec2f) -> f32 {
  return waterField(ch, c, dlt, radius, wind, q, u10, invMean, fpS, vh);
}`;

// Forward near field: the pass sets waterFieldValue from its baked field texture before lighting (the noise
// itself cost that pass 0.15 ms at 1440p), and waterFieldBaked to how far that value is used: towards fadeStart
// (and for the sheet's own pixels in the band) the pass asks for the field as the deferred pass evaluates it, so
// the two passes shade the same field where they meet.
const FIELD_FROM_PASS = /* wgsl */ `
var<private> waterFieldValue: f32 = 1.0;
var<private> waterFieldBaked: f32 = 1.0;
fn waterFieldOf(ch: WaterChart, c: vec3f, dlt: vec3f, radius: f32, wind: vec2f, q: vec4f, u10: f32, invMean: f32, fpS: vec2f, vh: vec2f) -> f32 {
  if (WATER_PROBE_LEAN || waterFieldBaked >= 1.0) { return waterFieldValue; }
  return mix(waterField(ch, c, dlt, radius, wind, q, u10, invMean, fpS, vh), waterFieldValue, waterFieldBaked);
}`;

/**
 * Where the sea as a whole mirrors the eye into the cloud layer, and how closed the cover is over the region: the
 * two questions the mirror under cloud asks of the scene's lighting, as functions of a water point (Surface: pos,
 * up, v, bodyIndex). Part of the chunk "brdf_water" (the deferred pass asks them per pixel) and, with a Surface of
 * its own, of the near field's cloud grid (shaders/cloudGridWgsl.ts), which asks them once per screen cell for
 * the forward pass. Needs the chunk "frame".
 */
export const WATER_CLOUD_LOOK_WGSL = /* wgsl */ `
fn waterWind(s: Surface) -> f32 { return frame.bodies[max(s.bodyIndex, 0)].ocean.a; }
fn waterCoxMunk(s: Surface) -> f32 { return 0.003 + 0.00512 * waterWind(s); }
/// Where to ask the lighting's cloud light (cloudLight) for the cloud that the sea around the water point 's'
/// (distance 'r' from the body's centre) mirrors the eye into: xyz = the point from which the sun is seen through
/// the place where the mirrored ray crosses the cloud layer's mid-height (cloudLight follows the sun's ray from the
/// point it is given up to the layer: from this one it arrives where the mirrored ray does); w = the power that
/// turns the beam's share there into the share of the sky behind the cloud that shows along the ray (the optical
/// depth the beam met, taken along the ray instead: mu_sun / mu_ray, with cloudLight's own floor on mu_sun).
/// The ray is that of the sea as a WHOLE: the flat sea's mirror ray turned by all of the sea's slopes (waterMirror's
/// turn with the full Cox-Munk variance), not the ray of the pixel's own wave face: the clouds stand in the water
/// as the blurred image a rough sea gives, and a wave face does not fetch a cloud kilometres from its neighbour's
/// (tried first: patches with the outlines of the facets). A ray lower than 4.6 degrees counts as that high: the
/// layer is met within 12.5 times its height (25 km for a base of 2 km: inside the near shadow map or its coverage
/// map, and near enough for the layer to be flat). A body without a cloud layer, or water above it: the water point.
fn waterCloudLook(s: Surface, r: f32, sunDir: vec3f) -> vec4f { return waterCloudLookTurned(s, r, sunDir, 0.0); }
/// The same for a ray of the sea's image other than its mean: 'turn' (rad) more towards the zenith. The facets a
/// viewer sees do not all tilt alike, and each turns the mirrored ray by twice its tilt: the image of the sky in a
/// rough sea is the sky smeared along the vertical by waterCloudSpread(s) (one standard deviation).
fn waterCloudLookTurned(s: Surface, r: f32, sunDir: vec3f, turn: f32) -> vec4f {
  let muF = max(dot(s.up, sunDir), 0.05);
  let sigma = sqrt(0.5 * waterCoxMunk(s));
  let x = max(dot(s.v, s.up), 1e-4) / sigma;
  let mirror = reflect(-s.v, s.up);
  let dir = normalize(mirror + (s.up - mirror * dot(mirror, s.up)) * (sigma * 2.0 * (1.0 - x / 1.7) / (1.0 + 0.25 * x * x) + turn));
  let du = dot(dir, s.up);
  let muD = max(du, 0.08);
  if (i32(frame.cloudFar.x) != s.bodyIndex || frame.cloudFar.y <= r) { return vec4f(s.pos, muF / muD); }
  let rise = frame.cloudFar.y - r;
  let q = s.pos + (dir - s.up * du) * (rise / muD) + s.up * rise;
  return vec4f(q - sunDir * (rise / muF), muF / muD);
}
/// One standard deviation (rad) of the mirrored ray's elevation about its mean, for the eye at the water point 's':
/// twice that of the tilt of the facets it sees along its line of sight - all of the sea's facets from high up
/// (2 sigma), at the horizon only those tilted towards the eye, which lie closer together (a Rayleigh law's 0.655
/// sigma: 1.3 sigma).
fn waterCloudSpread(s: Surface) -> f32 {
  let sigma = sqrt(0.5 * waterCoxMunk(s));
  let x = max(dot(s.v, s.up), 1e-4) / sigma;
  return sigma * (1.3 + 0.7 * x * x / (1.0 + x * x));
}
/// How closed the cloud cover is over the region of the water point: 0 = an open or broken sky (to 0.4 of cover) ..
/// 1 = a deck (from 0.7). The coverage map of the lighting's far cloud term, read at the level whose texels are a
/// four-hundredth of the globe's girth wide (100 km on the Earth; the published view begins at a level of the
/// clouds' choosing, so the level is worked out from its width): what decides whether the clouds about are sunlit heaps, which the
/// published sky holds as its own model draws them, or a deck seen from under its shade. NOT the sun's share on the
/// water itself (the mirror of visual round 3; tried again in this round's second form): the sea in a cumulus's
/// shadow mirrors the same sky as the sea beside it (round 3's "dark smear band" in shoreline; in the second form
/// a dark blob on the dawn sea wherever a cloud's shadow fell).
fn waterCloudClosed(s: Surface) -> f32 {
  if (s.bodyIndex < 0 || i32(frame.cloudFar.x) != s.bodyIndex) { return 0.0; }
  let d = normalize(rootToFixed(u32(s.bodyIndex), s.pos - frame.bodies[s.bodyIndex].center.xyz));
  let lon = atan2(d.y, d.x) + frame.cloudFar.w;
  let uv = vec2f(fract(lon / TWO_PI + 0.5), acos(clamp(d.z, -1.0, 1.0)) / PI);
  let level = max(log2(f32(textureDimensions(cloudCoverageMapTex, 0).x) / 400.0), 0.0);
  return smoothstep(0.4, 0.7, textureSampleLevel(cloudCoverageMapTex, linearClamp, uv, level).r);
}
`;

/**
 * What the two variants of the chunk know about the pixel and the cloud its mirrored ray meets. The deferred pass
 * (and whoever includes "brdf_water") works everything out from the surface point; the forward near-field pass
 * ("ocean_water_forward") has the pixel, the sun and the sky at hand and sets them, and its variant holds the one
 * cloud lookup alone (a lookup behind a switch that is never taken was still paid for: 0.03 ms of the near pass
 * in the first run of round 3).
 */
const PIXEL_AND_CLOUD_PER_PIXEL = /* wgsl */ `
/// The eye ray through the centre of the pixel that shows the surface point (unit, camera-relative).
fn waterPixelRay(s: Surface) -> vec3f {
  let pu = projectToUv(s.pos);
  let pixUv = (floor((pu.xy + vec2f(0.5, -0.5) * frame.jitter.zw) * frame.renderSize.xy) + 0.5) * frame.renderSize.zw;
  return normalize(viewRay(pixUv));
}
/// What a water surface mirrors under cloud (see waterSkyRadiance): a = the share of the published sky, rgb = what
/// it mirrors besides (cd/m^2). How closed the cover is over the region, and under a deck the cloud the sea's
/// mirrored ray meets, both from the lighting of the scene (chunk "cloud_shadow"); nothing is looked up along the
/// ray under an open or broken sky.
fn waterCloudAlong(s: Surface) -> vec4f {
  let closed = waterCloudClosed(s);
  if (closed <= 0.0) { return vec4f(0.0, 0.0, 0.0, 1.0); }
  let b = frame.bodies[s.bodyIndex];
  let sunDir = b.sunDir.xyz;
  let r = b.center.w + s.altitude;
  let look = waterCloudLook(s, r, sunDir);
  let cl = cloudLight(look.xyz, s.bodyIndex, s.up, length(look.xyz - b.center.xyz), sunDir);
  let muS = dot(s.up, sunDir);
  var sunE = vec3f(0.0);
  if (muS > 0.0) { sunE = frame.sunIlluminance.rgb * atmosphereSunTransmittance(transmittanceLut, u32(s.bodyIndex), r, muS) * sunVisibility(s.pos, sunDir); }
  var skyE = vec3f(0.0);
  let layer = i32(b.fixedX.w);
  if (layer >= 0 && r < b.prevCenter.w) {
    skyE = textureSampleLevel(skyIrradianceLut, linearClamp, skyIrradianceUvFromRMuS(max(r, b.center.w), muS, b.center.w, b.prevCenter.w), layer, 0.0).rgb;
  }
  return waterCloudMirror(closed, cl, look.w, sunE, muS, skyE);
}`;
const PIXEL_AND_CLOUD_FROM_PASS = /* wgsl */ `
// Set by the pass: the uv of the pixel's centre, and the two factors of the sky's mirror under cloud, which the
// pass works out ONCE per pixel (waterCloudFromGrid) before it lights the surface. Not looked up by waterCloudAlong
// itself: waterSkyRadiance is inlined at every place the pass calls it (the ambient term, each tap of a hull's
// image, the debug view), and the cloud lookup with it; in the first runs of this round that cost the near pass
// 0.32 ms at the splashdown and 0.38 ms at the coast under a CLEAR sky, where it is never taken (the profile's
// probe "the mirror without its cloud terms"), and the budget table's splashdown row 0.44 ms.
var<private> waterPixelUv: vec2f = vec2f(0.5);
var<private> waterCloudIn: vec4f = vec4f(0.0, 0.0, 0.0, 1.0);
fn waterPixelRay(s: Surface) -> vec3f { return normalize(viewRay(waterPixelUv)); }
fn waterCloudAlong(s: Surface) -> vec4f { return waterCloudIn; }
/// What the pass sets waterCloudIn to: the deferred variant's waterCloudAlong, from one tap of the near field's
/// cloud grid (shaders/cloudGridWgsl.ts) and the pass's own sun (its illuminance at the water after the air and the
/// eclipses, before the clouds), the sun's zenith cosine and sky (the clear sky's irradiance of a horizontal face).
/// g = closed, and the three factors of waterCloudMirror that the clouds decide, each the MEAN over the rays of the
/// sea's image through the screen cell: y = the share of the clear sky's mean luminance (a veil: (1 - clear) show),
/// z = the share of the sun's illuminance that the cloud base passes on (cl.y - cl.x), w = the share of the
/// published sky (clear show). The lookups themselves, and the arithmetic that leads to them (the regional cover's
/// direction with its atan2 and acos, the mirrored rays), are the grid's: in this pass they cost 0.08 ms under ANY
/// sky (the waiver of 2026-12-02). Exactly (0, 0, 0, 1) where no deck is.
fn waterCloudFromGrid(g: vec4f, sunE: vec3f, muS: f32, skyE: vec3f) -> vec4f {
  if (g.x <= 0.0) { return vec4f(0.0, 0.0, 0.0, 1.0); }
  let deck = saturate(g.x);
  var under = vec3f(0.0);
  if (g.z > 0.0 && muS > 0.0) {
    // (waterCloudTerms: as much light as the cloud base passes on, in the colour of what falls on the cloud.)
    let beam = sunE * muS;
    let whole = beam + skyE;
    under = whole * (luminance(beam) * g.z / max(luminance(whole), 1e-9));
  }
  return vec4f((skyE * g.y + under) * (deck / PI), 1.0 - deck + deck * g.w);
}`;

/** Rows of WATER_BODY per frame body. */
const BODY_ROWS = 4;

/**
 * WGSL of the chunk with the per-body constants of the frame body list `bodies` (index = frame body index;
 * null = no ocean). `fieldFromPass`: the variant of the forward near-field pass ("ocean_water_forward"), which
 * reads the roughness field from the private `waterFieldValue` its fragment shader sets.
 */
export function buildWaterBrdfWgsl(bodies: readonly (WaterBody | null)[], options: { directSpecular?: boolean; fieldFromPass?: boolean; cloudMirror?: boolean; probeLean?: boolean; meander?: boolean } = {}): string {
  // (A perf probe: the field without the filaments' meander. The bake of the field texture keeps it.)
  const fieldWgsl = options.meander === false ? WATER_FIELD_WGSL.replace('const WATER_FIELD_MEANDER = true;', 'const WATER_FIELD_MEANDER = false;') : WATER_FIELD_WGSL;
  const rows: string[] = [];
  const white: string[] = [];
  const farA: string[] = [];
  const farB: string[] = [];
  for (let i = 0; i < MAX_BODIES; i++) {
    const b = bodies[i] ?? null;
    white.push(f(b ? whitecapCoverage(b.tunables) : 0));
    if (b) {
      const t = b.tunables;
      rows.push(
        `vec4f(${f(t.backscatter[0])}, ${f(t.backscatter[1])}, ${f(t.backscatter[2])}, ${f(t.imageryTint)})`,
        `vec4f(${f(t.foamAlbedo)}, ${f(Math.sin(t.windDir))}, ${f(Math.cos(t.windDir))}, ${f(1 / b.fieldMean)})`,
        `vec4f(${f(t.windVariability)}, ${f(t.slickStrength)}, ${f(t.gustVariability)}, ${f(t.filamentStrength)})`,
        `vec4f(${f(t.glintFacetSize * t.glintFacetSize)}, ${f(Math.max(t.unresolvedFloor, 1e-6))}, ${f((t.glintFacetSize / t.glintLargeFacetSize) ** 2)}, ${f(t.glintLargeShare)})`,
      );
      if (b.farWaves.length !== FAR_WAVE_COUNT) throw new Error(`ocean: the far-wave bank of ${t.bodyId} has ${b.farWaves.length} components, expected ${FAR_WAVE_COUNT}`);
      for (const w of b.farWaves) {
        const k = Math.hypot(w.kAlong, w.kAcross);
        farA.push(`vec4f(${f(w.kAlong)}, ${f(w.kAcross)}, ${f(w.slope)}, ${f(w.omega)})`);
        farB.push(`vec4f(${f(w.kAlong / k)}, ${f(w.kAcross / k)}, ${f(k)}, ${f(w.phase)})`);
      }
    } else {
      rows.push('vec4f(0.002, 0.003, 0.0045, 0.0)', 'vec4f(0.7, 0.0, 1.0, 1.0)', 'vec4f(0.0)', 'vec4f(0.0025, 0.001, 0.0, 0.0)');
      for (let k = 0; k < FAR_WAVE_COUNT; k++) {
        farA.push('vec4f(0.0)');
        farB.push('vec4f(1.0, 0.0, 1.0, 0.0)');
      }
    }
  }
  return /* wgsl */ `
// OVERRIDABLE chunk "brdf_water", provided by the ocean package (src/render/ocean/shaders/waterBrdf.ts).
// Needs in scope: chunks frame, gbuffer, brdf, cloud_shadow (cloudLight) and the sun's terms of the lighting
// (sunVisibility, atmosphereSunTransmittance); skyViewLut, skyIrradianceLut, transmittanceLut (set
// 'atmosphereLuts'), envProbeCube, envSh9 (set 'env'). See the module comment for the meaning of the Surface fields.
const WATER_IOR = 1.34;
const WATER_GGX_KAPPA = ${GGX_KAPPA};
// Depth (m) from which the imagery colour of the fragment under the water begins to count for less, and from
// which it counts for nothing (waterOptics; under the 200 m the far sheet's depth code ends at).
const WATER_IMAGERY_DEPTH0 = ${f(WATER_IMAGERY_DEPTH[0])};
const WATER_IMAGERY_DEPTH1 = ${f(WATER_IMAGERY_DEPTH[1])};
// 1 = normal; 0 isolates the direct specular for tests (debug hook of the ocean feature).
const WATER_DIRECT_SPECULAR = ${options.directSpecular === false ? '0.0' : '1.0'};
// 1 = the sky the water mirrors is the sky the clouds leave (waterSkyRadiance); 0 = the published sky tables as
// they are, whatever stands over the water (the state before visual round 3; debug hook, for the A/B of a spec).
const WATER_CLOUD_MIRROR = ${options.cloudMirror === false ? '0.0' : '1.0'};
// true = a perf probe (OceanDebug.setForwardProbe): the paths a pixel of the near field with its waves at full
// strength never takes (the evaluated roughness field, the far-wave bank) are compiled out, to measure what they
// cost such a pixel by being there. The picture towards fadeStart is wrong with it.
const WATER_PROBE_LEAN = ${options.probeLean ? 'true' : 'false'};
// Per frame body: (backscatter rgb per m, imagery tint), (foam albedo, sin / cos of the compass direction the wind
// blows toward, 1 / mean of the raw roughness field), (wind variability, slick strength, gust variability,
// filament strength), (area of a glitter facet in m^2, slope variance left to the lobe below every wave layer,
// large glints per facet of that area = (facet / large glint)^2, share of the lobe's energy in the large glints).
const WATER_BODY = array<vec4f, ${MAX_BODIES * BODY_ROWS}>(${rows.join(', ')});
// Per frame body: the share of the open sea that whitecaps make white.
const WATER_WHITE = array<f32, ${MAX_BODIES}>(${white.join(', ')});
// The far-wave bank per frame body: (k along the wind, k across it (rad per chart m), slope amplitude, omega) and
// (unit direction along / across, |k|, phase at t = 0).
const WATER_FAR_N = ${FAR_WAVE_COUNT}u;
const WATER_FAR_A = array<vec4f, ${MAX_BODIES * FAR_WAVE_COUNT}>(${farA.join(', ')});
const WATER_FAR_B = array<vec4f, ${MAX_BODIES * FAR_WAVE_COUNT}>(${farB.join(', ')});
// Glitter cells of level k are 2^(k - 6) m wide (the finest about one facet: a facet seen closer than that is a
// round glint of the source's own radiance).
const WATER_GLINT_BASE = 0.015625;
// Re-draws of a glitter cell per second.
const WATER_GLINT_RATE = 14.0;

var<private> waterAnchor: vec4f = vec4f(0.0);
var<private> waterFarWeight: f32 = 1.0;
// Share of the pixel that whitecaps make white beside the foam the pass hands in, where the pass knows the waves the
// pixel sees; below zero: the body's mean.
var<private> waterWhite: f32 = -1.0;
// Factor on the weight of the drawn glitter (1; a forward pass's profiling switch sets 0).
var<private> waterGlintScale: f32 = 1.0;
// Factor on the tint the imagery colour gives the water column (waterOptics; 1 = the body's imageryTint). The near
// field's pass sets it where the colour it hands in is a BED the terrain drew, not the colour of
// water: there the bed is seen through the column by the bottom term, and the column takes nothing of its colour.
var<private> waterTintScale: f32 = 1.0;

/// The cloud terms of the sky a water surface mirrors, from the cloud light of the scene's lighting (cl = cloudLight:
/// the share of the sun's illuminance in the direct beam, and the share that arrives at all), the sun's illuminance
/// at the point after the air and the eclipses and before the clouds, the sun's zenith cosine there and the clear
/// sky's irradiance of a horizontal face: rgb = the light of the cloud base on a horizontal face (lux), a = the beam
/// share. As MUCH light as the deferred pass lights the scene with from the cloud base (sunE muS (cl.y - cl.x)), in
/// the COLOUR of what falls on the cloud, the beam and the sky together: a cloud scatters all of it many times,
/// and its base is near white, not the colour of a beam that has come down through the air to the sea (with the
/// beam's colour alone the sea under a deck was a warm brown under a grey sky). Exactly (0, 0, 0, 1) under a clear sky.
fn waterCloudTerms(cl: vec2f, sunE: vec3f, muS: f32, skyE: vec3f) -> vec4f {
  let share = cl.y - cl.x;
  if (share <= 0.0 || muS <= 0.0) { return vec4f(0.0, 0.0, 0.0, cl.x); }
  let beam = sunE * muS;
  let whole = beam + skyE;
  return vec4f(whole * (luminance(beam) * share / max(luminance(whole), 1e-9)), cl.x);
}
${WATER_CLOUD_LOOK_WGSL}
/// The sky a water surface mirrors under cloud, as two factors (waterSkyRadiance): a = the share of the published
/// sky, rgb = what it mirrors besides (cd/m^2). 'closed' = waterCloudClosed; 'cl' = the cloud light where the sea's
/// mirrored ray meets the layer, 'power' = waterCloudLook().w; the sun's illuminance at the water before the
/// clouds, its zenith cosine, the clear sky's irradiance of a horizontal face.
///  - Under an open or broken sky the published sky is the sky: its clouds are sunlit ones, as the table's own
///    model draws them.
///  - Under a deck the clouds are seen from under their shade. The ray's cloud shows its under-side: a diffuse
///    sheet that sends down what the lighting says the cloud passes on, E / pi in every direction, in the colour
///    of what falls on it (waterCloudTerms). The sky behind it shows by the beam's share taken along the ray
///    ('show'): the published sky where the ray is clear or nearly so (from 0.6 of it), and the clear sky's MEAN
///    luminance through thinner veils, where the published table holds a bright cloud of its own model in that
///    direction, which would be mirrored a second time.
fn waterCloudMirror(closed: f32, cl: vec2f, power: f32, sunE: vec3f, muS: f32, skyE: vec3f) -> vec4f {
  let deck = saturate(closed);
  let show = pow(clamp(cl.x, 0.0, 1.0), power);
  let clear = smoothstep(0.6, 1.0, show);
  let under = waterCloudTerms(cl, sunE, muS, skyE).rgb / PI;
  return vec4f((skyE * ((1.0 - clear) * show / PI) + under) * deck, 1.0 - deck + deck * clear * show);
}
${options.fieldFromPass ? PIXEL_AND_CLOUD_FROM_PASS : PIXEL_AND_CLOUD_PER_PIXEL}

fn waterBodyParam(s: Surface, k: u32) -> vec4f { return WATER_BODY[u32(max(s.bodyIndex, 0)) * ${BODY_ROWS}u + k]; }

${fieldWgsl}
${options.fieldFromPass ? FIELD_FROM_PASS : FIELD_PER_PIXEL}

/// What is evaluated once per shaded point and shared by every light and the ambient term.
struct WaterPoint {
  key: vec4f,       // s.pos and s.bodyIndex + 1 of the point it was made for
  n: vec3f,         // shading normal: s.n tilted by the far waves, turned into the visible hemisphere
  resolved: f32,    // fraction of the Cox-Munk slope variance carried by n
  field: f32,       // roughness field (mean 1)
  glintU: vec2f,    // uniform random numbers of the pixel's glitter cells at the two levels
  glintV: vec2f,    // a second, independent pair (the large glints' draw)
  glintN: vec2f,    // facets per cell at the two levels
  glintT: f32,      // blend from the finer level to the coarser
  glintW: f32,      // weight of the drawn factor (0 = the smooth lobe: the pixel resolves the facets)
  nk: vec3f,        // the normal the facet COUNT is taken about (see waterPoint)
}
var<private> waterPt: WaterPoint;

/// Two independent uniform random numbers of glitter cell 'idx' of a level at the time 'tk' (in re-draws): each
/// cell is re-drawn at its own instants. x draws the fine facets, y the large glints.
fn waterGlintDraw(idx: vec2i, level: i32, tk: f32) -> vec2f {
  let h = waterHash(idx, level + 301);
  let ti = i32(floor(tk + f32(h & 1023u) / 1024.0));
  let h2 = waterHash(vec2i(i32(h >> 10u), ti), 977);
  var h3 = h2 * 0x9e3779b1u;
  h3 = h3 ^ (h3 >> 15u);
  return (vec2f(f32(h2 >> 8u), f32(h3 >> 8u)) + 0.5) / 16777216.0;
}

fn waterPoint(s: Surface) -> WaterPoint {
  let key = vec4f(s.pos, f32(s.bodyIndex) + 1.0);
  if (all(key == waterPt.key)) { return waterPt; }
  var pt: WaterPoint;
  pt.key = key;
  pt.n = s.n;
  pt.resolved = clamp(s.roughness, 0.0, 1.0);
  pt.field = 1.0;
  pt.glintU = vec2f(0.5);
  pt.glintV = vec2f(0.5);
  pt.glintN = vec2f(1.0);
  pt.glintT = 0.0;
  pt.glintW = 0.0;
  pt.nk = s.n;
  if (s.bodyIndex >= 0) {
    let bi = u32(s.bodyIndex);
    let b = frame.bodies[bi];
    let wb = waterBodyParam(s, 1u);
    let wind = wb.yz;
    let radius = select(b.center.w, b.fixedY.w, b.fixedY.w > 0.0);
    // The point whose planet-fixed position the field, the far waves and the glitter cells are looked up at. For
    // water at sea level it is where the pixel's eye ray meets the sea-level SPHERE, not the surface point itself:
    // the same point whichever pass shades the pixel and however its geometry sits on the sphere (the far sheet's
    // tessellation sags centimetres below it, the forward surface is lifted centimetres above; at a grazing angle
    // those are metres along the ray). Water away from sea level (a lake, a wave seen against the horizon) keeps
    // its own point, and so does the near field while it draws waves (waterAnchor: weight = wave detail).
    // The eye ray is that of the PIXEL's centre, worked out from the pixel itself, not from the surface point: the
    // two passes hand in points a little apart on that ray and beside it (an interpolated position, a position
    // from the depth buffer), and a glitter cell whose border runs between the two would be another cell's draw in
    // one of them. The pixel is the same in both, and so, to the last bit, is everything looked up from it.
    var cp = s.pos;
    let r0 = b.cameraUp.w;
    let hs = b.sunDir.w - (radius - b.center.w);
    let ray = waterPixelRay(s);
    let mu = dot(b.cameraUp.xyz, ray);
    let disc = sq(r0 * mu) - hs * (r0 + radius);
    if (mu < 0.0 && hs > 0.0 && disc > 0.0) {
      let t = hs * (r0 + radius) / (-r0 * mu + sqrt(disc));
      if (abs(t - s.viewDist) < 0.003 * s.viewDist + 3.0) { cp = ray * t; }
    }
    cp = mix(cp, waterAnchor.xyz, waterAnchor.w);
    // The chart point: camera position (coarse) + that point's offset from it (precise), body-fixed.
    let cF = rootToFixed(bi, -b.center.xyz);
    let dF = rootToFixed(bi, cp);
    let ch = waterChartOf(cF, dF, radius, wind, 0.0);
    // Footprint of the pixel on the sea: across the view, and along it (longer by 1 / sin of the grazing angle).
    let fpMinor = s.viewDist * 2.0 * frame.cameraUp.w * frame.renderSize.w;
    let sinG = max(dot(s.v, s.up), 0.02);
    let fpMajor = fpMinor / sinG;
    // The wind axes on the surface (the chart's axes), and the direction of the view in them.
    var east = cross(b.fixedZ.xyz, s.up);
    if (dot(east, east) < 1e-10) { east = b.fixedX.xyz; }
    east = normalize(east);
    let north = cross(s.up, east);
    let along = east * wind.x + north * wind.y;
    let across = east * wind.y - north * wind.x;
    var vh = vec2f(dot(s.v, along), dot(s.v, across));
    vh = vh / max(length(vh), 1e-4);
    pt.field = waterFieldOf(ch, cF, dF, radius, wind, waterBodyParam(s, 2u), waterWind(s), wb.w, vec2f(fpMinor, fpMajor), vh);

    // Far waves: the bank's slopes in the wind axes. A component is drawn where the pixel resolves it in EVERY
    // direction: the footprint's long axis counts whatever the wave's heading. (Band-limited along its own heading
    // only, a wave that crosses the view survives to the horizon while its neighbours along the view are gone, and
    // the sea is combed into lines that fan out from the camera; a sea of real heights shows the opposite.)
    let fpe = sqrt(0.5 * (fpMinor * fpMinor + fpMajor * fpMajor));
    var tilt = vec3f(0.0);
    if (!WATER_PROBE_LEAN && waterFarWeight > 0.0 && fpe < 110.0) {
      var g = vec2f(0.0);
      var variance = 0.0;
      let time = frame.time.x;
      for (var k = 0u; k < 2u; k++) {
        var c2 = ch;
        var wgt = 1.0 - ch.seam;
        if (k == 1u) {
          if (ch.seam <= 0.0) { break; }
          c2 = waterChartOf(cF, dF, radius, wind, 1.0);
          wgt = ch.seam;
        }
        if (wgt <= 0.0) { continue; }
        for (var i = 0u; i < WATER_FAR_N; i++) {
          let wa = WATER_FAR_A[bi * WATER_FAR_N + i];
          let wd = WATER_FAR_B[bi * WATER_FAR_N + i];
          let band = exp(-0.5 * sq(1.3 * wd.z / c2.cosLat * fpe));
          if (band < 0.01) { continue; }
          let ph = TWO_PI * fract(dot(wa.xy, c2.base) / TWO_PI) + dot(wa.xy, c2.d) + wd.w - wa.w * time;
          let a = wa.z * band * wgt;
          g -= a * sin(ph) * wd.xy;
          variance += 0.5 * a * a;
        }
      }
      let fw = waterFarWeight;
      tilt = (along * g.x + across * g.y) * fw;
      pt.n = normalize(pt.n - tilt);
      pt.resolved = clamp(pt.resolved + variance * fw * fw / waterCoxMunk(s), 0.0, 1.0);
    }

    // The normal the mean number of lit facets is taken about. Where the surface is the flat sea (the far sheet, the
    // near field from where its waves have faded) it is the sphere's own up, tilted by the far waves: the SAME
    // vector in the deferred and the forward pass, whose own normals differ in the fourth digit (the G-buffer's
    // normal is quantised). The sparkle statistics amplify a difference of their mean; the lobe itself, taken about
    // the shading normal, does not. Where the near field draws waves (waterAnchor.w = wave detail) it is the shading
    // normal: the sparkles sit on the wave faces that mirror the sun.
    pt.nk = normalize(mix(normalize(s.up - tilt), pt.n, waterAnchor.w));

    // Glitter cells: two levels of sea-anchored cells about as wide as the pixel is on the sea (half of it to all
    // of it for the finer level). At grazing angles a cell is up to three times wider than the pixel and many times
    // shorter than the pixel's footprint is long, so a sparkle of a distant sun path is a short dash across the view.
    let fpGeo = fpMinor * sqrt(min(fpMajor / fpMinor, 9.0));
    let lv = max(log2(fpGeo / WATER_GLINT_BASE) - 1.0, 0.0);
    let l0 = floor(lv);
    pt.glintT = lv - l0;
    let gp = waterBodyParam(s, 3u);
    let facet = max(gp.x, 1e-6);
    // Glitter is drawn where the pixel does NOT resolve the slopes that mirror the light: where the shading normal
    // carries all but the capillary remainder of them (close to the eye) the lobe on that normal is the glint
    // itself, a filled highlight on each ripple; from where the unresolved slopes are a few times that remainder,
    // they are facets inside the pixel, and the lobe is their expectation.
    pt.glintW = smoothstep(1.6, 4.0, waterCoxMunk(s) * pt.field * (1.0 - pt.resolved) / gp.y) * waterGlintScale;
    if (pt.glintW > 0.0) {
      let tk = frame.time.x * WATER_GLINT_RATE;
      for (var k = 0u; k < 2u; k++) {
        let level = l0 + f32(k);
        let cs = WATER_GLINT_BASE * exp2(level);
        // Powers of two: the division of the coarse coordinate is exact, so the lattice is fixed to the planet.
        let cb = ch.base / cs;
        let x = (cb - floor(cb)) + ch.d / cs;
        let xf = floor(x);
        let idx = vec2i(floor(cb)) + vec2i(xf);
        let u = waterGlintDraw(idx, i32(level), tk);
        // (One draw per cell, constant over it. The two passes of the hand-over look the cell up from the same
        // pixel's ray, above: the same cell in both. Round 2 let the draw run into the neighbours' near a cell's
        // border, because the passes then placed the point centimetres apart; that cost 0.04 ms of every near pixel.)
        pt.glintU[k] = u.x;
        pt.glintV[k] = u.y;
        // The facets the pixel integrates: those of its whole footprint on the sea (at a grazing angle many cells
        // long), or of the cell where the pixel is smaller than one. The cell's draw stands for the pixel.
        // (At least four: slopes a pixel does not resolve vary within it.)
        pt.glintN[k] = max(max(cs * cs, fpMinor * fpMajor) / facet, 4.0);
      }
    }
  }
  // A shading normal facing away from the eye (a wave face seen from behind at a grazing angle) is turned to the
  // silhouette: nothing behind it is visible.
  let nv = dot(pt.n, s.v);
  if (nv < 0.02) { pt.n = normalize(pt.n + s.v * (0.02 - nv)); }
  waterPt = pt;
  return pt;
}

/// GGX alpha of the slopes the shading normal does not carry (without the light's own angular size).
fn waterAlphaOf(s: Surface, pt: WaterPoint) -> f32 {
  let unresolved = waterCoxMunk(s) * pt.field * (1.0 - pt.resolved);
  return sqrt(WATER_GGX_KAPPA * WATER_GGX_KAPPA * unresolved + 1e-6);
}
fn waterAlpha(s: Surface) -> f32 { return waterAlphaOf(s, waterPoint(s)); }

/// The glitter factor of one cell that holds on average 'mean' facets mirroring the source, for the cell's uniform
/// random number u: (1 + 2 / k) u^(2 / k), expectation 1, variance 4 / (k (k + 4)) (a Poisson count's 1 / k up to
/// about k = 1). Few facets: most cells show the dark water (the share above half the peak is 0.35 k) and a few a
/// sparkle of up to 1 + 2 / k times the lobe; many: a grain, then a sheen. Its logarithm is smooth in k: two
/// shadings of one point whose inputs differ in the fourth digit (the forward and the deferred pass at the
/// hand-over) differ in the fourth digit. (A drawn COUNT of facets, tried in round 2, turns such a difference into a
/// whole facet in the pixels that sit on a step of the count: 3-7 % at the hand-over.) k below 1/16 is drawn as
/// 1/16: a sparkle is at most 33 times the lobe, so far out on the flanks the sparkles fade with the lobe instead
/// of standing alone as stray stars.
fn waterGlintCell(u: f32, mean: f32) -> f32 {
  let k = max(mean, 0.0625);
  let draw = (1.0 + 2.0 / k) * pow(u, 2.0 / k);
  // The glints of a real sea are not equal: beside the few bright ones a footprint holds many faint ones, a sheen
  // whose share grows with their number (a dense path is bright between its sparkles, not holed).
  return mix(draw, 1.0, k / (k + 6.0));
}
/// The same for the LARGE glints: the sun's images on the smooth faces of the short gravity waves, strips
/// decimetres wide and a metre or more long. The glints of a sea are far from equal, and the variance of what a
/// footprint holds is that of its few large ones (for sizes spread evenly over the logarithm from a centimetre to a
/// metre, the facet that gives the same variance is a third of a metre, not the size of the many). They carry a
/// share of the lobe's energy and are counted on their own: a footprint of some hundred square metres (a pixel
/// from 3 km) still holds less than one of them on average, and a few pixels of the path stand far above white
/// while the fine facets have long become a sheen. From about two per footprint on they are a sheen as well.
fn waterGlintLarge(u: f32, mean: f32) -> f32 {
  // (Drawn down to a 64th of one per footprint: a single large glint is up to 129 times its share of the lobe,
  // which is what stands above white after the temporal resolve and the tone curve; rarer ones fade with the lobe.)
  let k = max(mean, 0.015625);
  return mix((1.0 + 2.0 / k) * pow(u, 2.0 / k), 1.0, smoothstep(0.5, 2.5, k));
}
/// The glitter factor of the lobe for a source that one facet mirrors with probability 'pFacet'; large = (large
/// glints per facet, their share of the energy).
fn waterGlint(pt: WaterPoint, pFacet: f32, large: vec2f) -> f32 {
  if (pt.glintW <= 0.0) { return 1.0; }
  var f0 = waterGlintCell(pt.glintU.x, pFacet * pt.glintN.x);
  var f1 = waterGlintCell(pt.glintU.y, pFacet * pt.glintN.y);
  if (large.y > 0.0) {
    f0 = mix(f0, waterGlintLarge(pt.glintV.x, pFacet * pt.glintN.x * large.x), large.y);
    f1 = mix(f1, waterGlintLarge(pt.glintV.y, pFacet * pt.glintN.y * large.x), large.y);
  }
  return mix(1.0, mix(f0, f1, pt.glintT), pt.glintW);
}

fn waterFoamCoverage(s: Surface) -> f32 {
  let white = select(waterWhite, WATER_WHITE[max(s.bodyIndex, 0)], waterWhite < 0.0);
  return 1.0 - (1.0 - saturate(s.metallic)) * (1.0 - white);
}
/// Albedo of the foam on this surface (the forward pass hands thin lace in greyer than fresh foam).
fn waterFoamAlbedo(s: Surface) -> f32 { return waterBodyParam(s, 1u).x * mix(1.0, s.clearcoat, min(s.clearcoatRoughness, 1.0)); }
/// How the foam takes the light from direction 'l' on its normal 'n': light spreads inside the bubbles, so the terminator
/// is soft (a quarter wrapped round). The SURF'S share of the foam (the forward pass hands it in as clearcoatRoughness
/// above 1) takes no more light than falls on it: the wrap goes with that share, so a layer of it
/// lying flat in a low sun is no brighter than a white card lying beside it, and never brighter than one square to
/// the sun.
fn waterFoamCos(s: Surface, n: vec3f, l: vec3f) -> f32 {
  if (s.clearcoatRoughness <= 1.0) { return saturate((dot(n, l) + 0.25) / 1.25); }
  let w = 0.25 * (2.0 - min(s.clearcoatRoughness, 2.0));
  return saturate((dot(n, l) + w) / (1.0 + w));
}

struct WaterOptics {
  kappa: vec3f,     // attenuation a + bb, 1/m
  u: vec3f,         // bb / (a + bb)
  rrsDeep: vec3f,   // subsurface remote-sensing reflectance of optically deep water, 1/sr (tinted)
  depth: f32,       // m
  shelf: f32,       // how far the imagery colour is the water's and its bed's: 1 over a shelf .. 0 over deep water
}
fn waterOptics(s: Surface) -> WaterOptics {
  var o: WaterOptics;
  let a = max(frame.bodies[max(s.bodyIndex, 0)].ocean.rgb, vec3f(1e-4));
  let p = waterBodyParam(s, 0u);
  let bb = p.xyz;
  o.kappa = a + bb;
  o.u = bb / o.kappa;
  o.depth = decodeWaterDepth(s.param);
  // The imagery colour (s.albedo) is the colour of water a satellite sees the bed or its sediment through: of a
  // shelf. Over deep water it says nothing about the water (the tile sets fill the open ocean with one colour, and a
  // coarse tile bleeds the land's into it), and in the near field it is the colour of whatever seabed fragment the
  // eye ray happens to meet kilometres off, in whatever level of detail the terrain holds that tile (request
  // lead-9: the far sea drawn in another state on one load in eight). So it fades out with the depth, and from
  // WATER_IMAGERY_DEPTH1 the water takes nothing from the fragment under it: neither tint nor bed.
  o.shelf = 1.0 - smoothstep(WATER_IMAGERY_DEPTH0, WATER_IMAGERY_DEPTH1, o.depth);
  var deep = (0.084 + 0.17 * o.u) * o.u;
  let li = luminance(s.albedo);
  if (li > 1e-4 && o.shelf > 0.0) {
    let tint = clamp((s.albedo / li) / (deep / max(luminance(deep), 1e-7)), vec3f(0.25), vec3f(4.0));
    deep *= mix(vec3f(1.0), tint, p.w * o.shelf * waterTintScale);
  }
  o.rrsDeep = deep;
  return o;
}
/// Cosine of the refracted (in-water) zenith angle for an above-water cosine mu.
fn waterRefractedCos(mu: f32) -> f32 { return sqrt(max(1.0 - (1.0 - mu * mu) / (WATER_IOR * WATER_IOR), 0.0)); }
fn waterFresnel(mu: f32) -> f32 { return 0.02 + 0.98 * pow5(1.0 - saturate(mu)); }

struct WaterRrs { total: vec3f, bottom: vec3f, bottomAttenuation: vec3f }
/// Above-surface remote-sensing reflectance (1/sr) for in-water sun / view cosines, split into the total and the
/// part due to the bottom; bottomAttenuation = the factor the column applies to light reflected by the bottom.
fn waterRrsOf(o: WaterOptics, bottomAlbedo: vec3f, muW: f32, muV: f32) -> WaterRrs {
  let du = 1.03 * sqrt(1.0 + 2.4 * o.u);
  let db = 1.04 * sqrt(1.0 + 5.4 * o.u);
  let mw = max(muW, 0.05);
  let mv = max(muV, 0.05);
  let tc = exp(-(1.0 / mw + du / mv) * o.kappa * o.depth);
  let tb = exp(-(1.0 / mw + db / mv) * o.kappa * o.depth);
  let column = o.rrsDeep * (1.0 - tc);
  let rrs = column + bottomAlbedo * (o.shelf * tb / PI);
  var r: WaterRrs;
  r.total = 0.5 * rrs / (1.0 - 1.5 * rrs);
  r.bottom = r.total - 0.5 * column / (1.0 - 1.5 * column);
  r.bottomAttenuation = tb * 0.5 / (1.0 - 1.5 * rrs);
  return r;
}

/// Diffuse-equivalent reflectance of the water body (pi Rrs) for overhead sun and view.
fn waterBodyColor(s: Surface) -> vec3f { return PI * waterRrsOf(waterOptics(s), s.albedo, 1.0, 1.0).total; }

/// Water-leaving body term per unit illuminance of a light along l (the bottom part separately): BRDF x NoL.
struct WaterBody { total: vec3f, bottom: vec3f, bottomAttenuation: vec3f }
fn waterBodyDirect(s: Surface, l: vec3f) -> WaterBody {
  var w: WaterBody;
  w.total = vec3f(0.0);
  w.bottom = vec3f(0.0);
  w.bottomAttenuation = vec3f(0.0);
  let NoL = dot(s.n, l);
  if (NoL <= 0.0) { return w; }
  let NoV = max(dot(s.n, s.v), 1e-4);
  let t = (1.0 - waterFresnel(NoL)) * (1.0 - waterFresnel(NoV)) / 0.9604;
  let r = waterRrsOf(waterOptics(s), s.albedo, waterRefractedCos(NoL), waterRefractedCos(NoV));
  w.total = r.total * (NoL * t);
  w.bottom = r.bottom * (NoL * t);
  w.bottomAttenuation = r.bottomAttenuation * t;
  return w;
}
fn waterBodyAmbient(s: Surface, a: AmbientInput) -> WaterBody {
  var w: WaterBody;
  let NoV = max(dot(s.n, s.v), 1e-4);
  // Diffuse sky light enters at a mean in-water cosine of about 0.86 (refraction squeezes it into the Snell cone).
  let t = (1.0 - 0.066) * (1.0 - waterFresnel(NoV)) / 0.9604;
  let r = waterRrsOf(waterOptics(s), s.albedo, 0.86, waterRefractedCos(NoV));
  w.total = r.total * a.skyIrradiance * t;
  w.bottom = r.bottom * a.skyIrradiance * t;
  w.bottomAttenuation = r.bottomAttenuation * t;
  return w;
}

/// The sky a water surface mirrors along 'dir' (cd/m^2), blurred over a GGX lobe of alpha 'alpha': the sky the
/// camera would see in that direction (lead decision of 2026-12-02), as near as what is published
/// allows (request ocean-14 asks the atmosphere for the drawn sky by direction). Where the sun reaches the water,
/// the published sky (waterSkyTable) as it is, sunlit clouds included. Where a cloud keeps the sun off the water
/// (waterCloudAlong, waterCloudMirror), the cloud that the sea's mirrored ray meets is looked up THERE, not over
/// the water point (a cumulus in the sun's beam shades the water and hides nothing of the sky the water mirrors;
/// one that stands in the mirrored direction does): its under-side, a diffuse sheet that sends down what the
/// lighting says the cloud passes on, E / pi in every direction (the cloud march draws a deck that even from
/// overhead to the horizon: 2,586 to 2,643 cd/m^2 in the splashdown under overcast; until this
/// round the mirror halved it towards the horizon, and the far sea stood at a sixth of its sky), with the sky
/// behind it by the share the cloud lets through along the ray. The published tables are not that sky under
/// cloud: they carry a cloud base of their own model and the SUNLIT air of a clear day in front of it; mirrored
/// as they are, a sea under an overcast came out 1.5 times brighter than the deck above it.
/// Energy: the mirrored field never holds more than the published sky and
/// the clear sky's mean and the light the cloud passes on together; it is the published sky to the bit where the
/// sun reaches the water, and the under-side alone under a closed deck; brdfWaterAmbient reflects the Fresnel
/// share of it.
fn waterSkyRadiance(s: Surface, dir: vec3f, alpha: f32) -> vec3f {
  let sky = waterSkyTable(s, dir, alpha);
  if (WATER_CLOUD_MIRROR == 0.0) { return sky; }
  let cl = waterCloudAlong(s);
  return sky * cl.a + cl.rgb;
}

/// The published sky along 'dir' seen by a water surface, blurred over a GGX lobe of alpha 'alpha' (cd/m^2).
fn waterSkyTable(s: Surface, dir: vec3f, alpha: f32) -> vec3f {
  if (s.bodyIndex < 0) { return vec3f(0.0); }
  let b = frame.bodies[s.bodyIndex];
  let sunDir = b.sunDir.xyz;
  var d = dir;
  var fold = 1.0;
  let du = dot(d, s.up);
  if (du < 0.0) {
    // Reflected below the horizon: the ray meets the sea again and, mostly by reflection, sees the sky near the horizon.
    // (The loss comes in over the first six degrees: the faces on either side of the horizon mirror one sky.)
    d = normalize(d - 2.0 * du * s.up);
    fold = 1.0 - 0.15 * min(-10.0 * du, 1.0);
  }
  var far = vec3f(0.0);
  let layer = i32(b.fixedX.w);
  let rb = b.center.w;
  let r = rb + s.altitude;
  // (Within a kilometre the sky itself is the whole of it; the far term comes in from there to 50 km.)
  let near = saturate((1.0 - s.viewDist / 50000.0) / 0.98);
  let muS = dot(s.up, sunDir);
  if (near < 1.0 && layer >= 0 && r < b.prevCenter.w) {
    let uv = skyIrradianceUvFromRMuS(max(r, rb), muS, rb, b.prevCenter.w);
    far = textureSampleLevel(skyIrradianceLut, linearClamp, uv, layer, 0.0).rgb / PI;
  }
  var nearL = vec3f(0.0);
  if (near > 0.0) {
    // Under a lit sky the water mirrors the sky table: it holds the clouds as the scene has them, where the probe
    // lays a second layer of them over it, which turns the sea away from the sun beige. The table has no stars: the
    // probe comes in between the end of civil and of nautical twilight (sun 6 to 12 degrees down), while the sky
    // falls to a hundredth, so that nobody sees it come; and it serves a world without air.
    let c0 = envSh9.c[0].rgb;
    var probe = 0.0;
    if (c0.r + c0.g + c0.b > 0.0) { probe = select(1.0, 1.0 - smoothstep(-0.208, -0.105, muS), layer >= 0); }
    if (probe > 0.0) {
      let mips = f32(textureNumLevels(envProbeCube)) - 1.0;
      let mip = sqrt(clamp(alpha, 0.0, 1.0)) * mips;
      // The filter of that level reaches about a texel to each side. The lower half of the probe is the ground or
      // the sea itself, which a wave facet near the horizon does not mirror: the lookup stays that far above it.
      let reach = min(1.5708 * exp2(mip) / f32(textureDimensions(envProbeCube).x), 1.2);
      let dd = normalize(d + s.up * max(sin(reach) - dot(d, s.up), 0.0));
      nearL = textureSampleLevel(envProbeCube, linearClamp, dd, mip).rgb * probe;
    }
    if (probe < 1.0) {
      // The lobe's blur, by two taps one above the other: the sky changes with the elevation, over a lobe's width
      // hardly with the azimuth.
      let uv = skyViewUv(d, b.cameraUp.xyz, sunDir);
      let el = 2.0 * PI * sq(0.5 - uv.y);
      let turn = min(0.41 * alpha, 0.35);
      let v = 0.5 - 0.5 * sqrt(min(vec2f(el + turn, abs(el - turn)) / (0.5 * PI), vec2f(1.0)));
      nearL += (textureSampleLevel(skyViewLut, linearClamp, vec2f(uv.x, v.x), 0.0).rgb + textureSampleLevel(skyViewLut, linearClamp, vec2f(uv.x, v.y), 0.0).rgb) * (0.5 * (1.0 - probe));
    }
  }
  return mix(far, nearL, near) * fold;
}

/// What the water mirrors of its surroundings: xyz = the direction the facets a viewer sees reflect the eye into on
/// average (weighted by what each reflects), w = their mean Fresnel reflectance. Both are fits to the integral
/// over a Gaussian sea (each facet weighted by the area it shows the viewer; brdfModel.ts has the fit and
/// tests/unit/ocean/brdf.test.ts the integral), with sigma = the root mean square of ONE component of the slopes
/// the shading normal does not carry (the lobe's alpha is that of both components together: until this round the
/// formula took the two for one and gave a sea of 7 m/s 0.30 of its sky at the horizon, where the integral gives
/// 0.44 and photographs 0.45).
///  - At grazing angles the facets seen are the ones tilted towards the viewer: their incidence cosine does not
///    fall below about 1.2 sigma, and the mean reflectance tends to 0.44 at 7 m/s (a flat sea: 1), 0.68 on a sea
///    with a fifth of that slope variance. Further up (20 to 30 degrees) a rough sea mirrors MORE than a flat one
///    (the second term: Fresnel is convex).
///  - The direction: those facets turn the ray up by twice their tilt, 2 sigma at the horizon (16 degrees at
///    7 m/s: the far sea mirrors the sky that high, not the band on the horizon); from about 1.7 sigma above the
///    plane the brightest facets are the ones tilted AWAY, and the mean ray lies lower than a flat sea's.
fn waterMirror(s: Surface, pt: WaterPoint, alpha: f32) -> vec4f {
  let sigma = max(alpha / (WATER_GGX_KAPPA * 1.41421356), 1e-4);
  let NoV = max(dot(pt.n, s.v), 1e-4);
  let om = 1.0 - saturate(sqrt(NoV * NoV + sq(1.2 * sigma)));
  let fresnel = 0.02 + 0.98 * (pow5(om) + 10.0 * om * om * om * sigma * sigma * (NoV * NoV / (NoV * NoV + 9.0 * sigma * sigma)));
  let x = NoV / sigma;
  let lift = sigma * 2.0 * (1.0 - x / 1.7) / (1.0 + 0.25 * x * x);
  let refl = reflect(-s.v, pt.n);
  return vec4f(normalize(refl + (pt.n - refl * dot(refl, pt.n)) * lift), min(fresnel, 1.0));
}

/// Smith Lambda of a Gaussian (Beckmann) slope distribution of mean square slope sig2 for a direction at cosine c
/// to the mean normal (Walter et al. 2007, rational fit).
fn waterLambda(c: f32, sig2: f32) -> f32 {
  let cc = clamp(c, 1e-4, 1.0);
  let a = cc / sqrt(max(sig2 * (1.0 - cc * cc), 1e-12));
  if (a >= 1.6) { return 0.0; }
  return (1.0 - 1.259 * a + 0.396 * a * a) / (3.535 * a + 2.181 * a * a);
}

fn brdfWaterDirect(s: Surface, l: vec3f) -> vec3f {
  let pt = waterPoint(s);
  let NoL = dot(pt.n, l);
  var spec = 0.0;
  if (NoL > 0.0) {
    let h = normalize(s.v + l);
    let NoV = max(dot(pt.n, s.v), 1e-4);
    let NoH = saturate(dot(pt.n, h));
    let LoH = saturate(dot(l, h));
    let a = sqrt(sq(waterAlphaOf(s, pt)) + sq(s.lightAlpha));
    let fr = 0.02 + 0.98 * pow5(1.0 - LoH);
    // The sun and the other lights are mirrored by the facets themselves, whose slopes are Gaussian (Cox and
    // Munk): the lobe is the Gaussian slope distribution of the same variance as the GGX alpha above (same
    // half-maximum width), with its Smith shadowing. GGX's long tail would be a sheen of the sun far outside the
    // path (a sun 60 deg behind the camera on steep faces, a grey halo around a moon path), which a real sea
    // never shows: the sun's radiance makes even a tail of 1e-4 of the peak visible.
    let sig2 = max(a * a / (WATER_GGX_KAPPA * WATER_GGX_KAPPA), 1e-7);
    let nh2 = max(NoH * NoH, 1e-6);
    let dFacet = exp(-(1.0 - nh2) / (nh2 * sig2)) / (PI * sig2 * nh2 * nh2);
    let G = 1.0 / (1.0 + waterLambda(NoV, sig2) + waterLambda(NoL, sig2));
    spec = dFacet * G / (4.0 * NoV) * fr * WATER_DIRECT_SPECULAR;
    if (spec > 0.0) {
      // Probability that one facet mirrors the source into the eye: the facet normals that do fill the solid angle
      // of the source / (4 l.h) around h. Sources without a stated size (planetshine, lamps) count as a lunar disc.
      let rl = max(s.lightAlpha / 0.6, 0.0046);
      let nhk2 = max(sq(saturate(dot(pt.nk, h))), 1e-6);
      let dCount = exp(-(1.0 - nhk2) / (nhk2 * sig2)) / (PI * sig2 * nhk2 * nhk2);
      spec *= waterGlint(pt, dCount * sqrt(nhk2) * PI * rl * rl / (4.0 * max(LoH, 0.05)), waterBodyParam(s, 3u).zw);
    }
  }
  let body = waterBodyDirect(s, l).total;
  let c = waterFoamCoverage(s);
  // Foam: a diffuse layer of bubbles, lit on the slope of the wave it rides or, where the pass hands it in, on its
  // own relief; light spreads inside it, so its terminator is soft.
  var nFoam = normalize(pt.n + s.up);
  if (s.clearcoatRoughness > 0.5) { nFoam = s.t; }
  let foam = waterFoamAlbedo(s) / PI * waterFoamCos(s, nFoam, l);
  return (vec3f(spec) + body) * (1.0 - c) + vec3f(foam * c);
}

fn brdfWaterAmbient(s: Surface, a: AmbientInput) -> vec3f {
  let pt = waterPoint(s);
  let alpha = waterAlphaOf(s, pt);
  let m = waterMirror(s, pt, alpha);
  let spec = waterSkyRadiance(s, m.xyz, alpha) * m.w;
  let body = waterBodyAmbient(s, a).total;
  let c = waterFoamCoverage(s);
  let foam = a.skyIrradiance * (waterFoamAlbedo(s) / PI);
  return (spec + body) * (1.0 - c) + foam * c;
}
`;
}

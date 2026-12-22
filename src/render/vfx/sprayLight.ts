/**
 * THE LIGHT OF SPRAY (the law the ocean's foam was rebuilt to, round terrain-sea 3): the crown's sheet,
 * the mist it leaves in the air and the drops of its rim are translucent water lit by the sky and the sun - thin sheets
 * and droplets, grey-blue where the sky lights them, warm only where a low sun shines through them from behind, NEVER
 * BRIGHTER THAN A WHITE CARD IN THE SAME LIGHT.
 *
 * A sample of spray sends the eye (its source radiance, cd/m^2, not exposed):
 *
 *     J = albedo / pi x ( E_sun x reach x share(theta) + E_around ),   and never more than the card's L_card
 *
 *  - E_sun: the sun's beam at the probe (lux; atmosphere and eclipses applied); `reach` what of it the water between
 *    the sample and the sun lets through.
 *  - share(theta) = min(1, max(p(theta) / 4, R)): the drops' phase function (Henyey-Greenstein, asymmetry g: water drops
 *    throw light forward) as a radiance against the card's - p / 4 is J / L_card for single scattering of the beam -
 *    and, where the water is thick enough to scatter the light about inside it, the share a conservative slab of that
 *    optical depth sends back (two-stream: R = k / (1 + k), k = 0.75 (1 - g) tau across). Against the sun (theta 0)
 *    thin spray glows as bright as the card and no brighter; across and down-sun it is the sky's (grey-blue).
 *  - E_around: the mean irradiance of the surroundings over every direction (lux), the sky above and the sea below:
 *    the environment probe's own mean ('env.sh9', which holds the sky already), else - on a page without the sky
 *    package's probe - half the sky's horizontal irradiance. (`vfxProbeAmbient` adds both and counts the sky twice:
 *    the effects' other users keep it; the spray does not.)
 *  - L_card: a white Lambertian card square to the sun in this light: (E_sun + the environment's irradiance on a
 *    surface facing the sun) / pi. The ocean's lit white reference is the same card.
 *
 * The drops' asymmetry g: the sheet's from `splash.crown.asymmetry` (CrownU), the fine spray's and the drops' from
 * `splash.crown.sprayAsymmetry` (VfxGlobals.spray.y).
 *
 * MEASURING VIEWS (VfxGlobals.spray.x, VfxDebug.setSprayView): 0 the picture; 1 the white card, 2 the spray's own
 * radiance (what the pixel shows where the spray covers it, its opacity divided out), 3 its coverage (1 = opaque),
 * 4 the ratio of the two in one frame (SPRAY_RATIO_MARK) -
 * each drawn opaque wherever the spray covers the pixel by more than SPRAY_VIEW_MIN, without the aerial perspective,
 * and the particles of the spray drawn in none of them (the drops obey the cap by construction).
 */

export type SprayView = 'none' | 'whiteCard' | 'radiance' | 'coverage' | 'ratio';
export const SPRAY_VIEWS: Record<SprayView, number> = { none: 0, whiteCard: 1, radiance: 2, coverage: 3, ratio: 4 };
/**
 * The 'ratio' view in one frame (no view against another frame's jitter): red = the spray's luminance over the
 * card's, green = its coverage, blue = this mark, so that a pixel of spray is told from the scene to the bit.
 */
export const SPRAY_RATIO_MARK = 1234;
/** A pixel is the spray's in the measuring views where its coverage is over this. */
export const SPRAY_VIEW_MIN = 0.02;

/** WGSL (needs the chunk 'vfx_common'): the functions of the law above. */
export const SPRAY_LIGHT_WGSL = /* wgsl */ `
const SPRAY_VIEW_MIN = ${SPRAY_VIEW_MIN};
/// Irradiance (lux) of the environment probe on a surface facing 'n' (ROOT axes): the sky package's SH 'env.sh9'.
fn sprayEnvIrradiance(n: vec3f) -> vec3f {
  let c = envSh9.c;
  let e = c[0].rgb * 0.282095
    + c[1].rgb * (0.488603 * n.y) + c[2].rgb * (0.488603 * n.z) + c[3].rgb * (0.488603 * n.x)
    + c[4].rgb * (1.092548 * n.x * n.y) + c[5].rgb * (1.092548 * n.y * n.z)
    + c[6].rgb * (0.315392 * (3.0 * n.z * n.z - 1.0)) + c[7].rgb * (1.092548 * n.x * n.z)
    + c[8].rgb * (0.546274 * (n.x * n.x - n.y * n.y));
  return max(e, vec3f(0.0));
}
/// The page has the sky package's environment probe.
fn sprayHasEnv() -> bool { return luminance(envSh9.c[0].rgb) > 1e-3; }
/// The spray's surroundings: the mean irradiance over every direction (lux).
fn sprayAround() -> vec3f {
  return select(vfxProbes[0].sky.rgb * 0.5, envSh9.c[0].rgb * 0.282095, sprayHasEnv());
}
/// The lit white reference: a white Lambertian card square to the sun in this light (cd/m^2, not exposed).
fn sprayCard() -> vec3f {
  let probe = vfxProbes[0];
  let sky = select(probe.sky.rgb, sprayEnvIrradiance(frame.sunDir.xyz), sprayHasEnv());
  return (probe.sun.rgb + sky) * (1.0 / PI);
}
/// The share of the card's sun term a sample of spray gives the eye; cosT = cosine between the eye's ray (from the
/// eye) and the direction to the sun; g = the drops' asymmetry; across = optical depth of the water across the sheet.
fn sprayShare(cosT: f32, g: f32, across: f32) -> f32 {
  let hg = (1.0 - g * g) / pow(max(1.0 + g * g - 2.0 * g * cosT, 1e-4), 1.5);
  let k = 0.75 * (1.0 - g) * max(across, 0.0);
  return min(1.0, max(0.25 * hg, k / (1.0 + k)));
}
/// The source radiance of spray (cd/m^2, not exposed), under the card: 'reach' = the sun's beam that gets to it (0..1),
/// 'lamps' = illuminance of the frame's local lights on it (lux).
fn spraySource(albedo: vec3f, cosT: f32, g: f32, across: f32, reach: f32, lamps: vec3f) -> vec3f {
  let J = albedo * (vfxProbes[0].sun.rgb * (reach * sprayShare(cosT, g, across)) + sprayAround() + lamps) * (1.0 / PI);
  return min(J, sprayCard());
}
/// What a measuring view shows of spray that covers the pixel by 'coverage' with the premultiplied radiance 'L'
/// (cd/m^2, not exposed); the card when 'mode' is 1.
fn sprayViewValue(mode: u32, L: vec3f, coverage: f32) -> vec3f {
  if (mode == 1u) { return sprayCard(); }
  if (mode == 2u) { return L / max(coverage, 1e-6); }
  let e = max(frame.exposure.x, 1e-30);
  if (mode == 4u) {
    let ratio = luminance(L / max(coverage, 1e-6)) / max(luminance(sprayCard()), 1e-30);
    return vec3f(ratio, coverage, ${SPRAY_RATIO_MARK}.0) / e;
  }
  return vec3f(coverage) / e;
}
`;

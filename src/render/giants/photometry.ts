/**
 * The deck's albedo (planet-render round 4; the lead's request planet-render-2, ruling 1, which replaces round 2's knee):
 * THE MAP IS A PRINT AND IS UN-PRINTED, NOT SQUEEZED. A cloud-top map is a mosaic stretched for the eye; the deck's
 * albedo is made from it at load by ONE TRANSFORM PER CHANNEL,
 *
 *   albedo_c = k_c x s_c ^ gamma_c          s_c = the map's linear value in channel c ('rgb': the map's channels are
 *                                            a print of the planet's colours) or its luminance in every channel
 *                                            ('luminance': a false-colour composite, whose colour is not the light's)
 *
 * fitted to three things at once:
 *   - THE LIGHT: the planet's I/F at the disc's centre at full phase - the deck seen through its shell, plane-parallel at
 *     mu = mu0 = 1 (`centreTerms`), its albedo the mean over the equatorial band |planetocentric latitude| <=
 *     CENTRE_BAND_DEG (the disc's centre seen from the equatorial plane, averaged over the rotation) - is the deck
 *     data's published `discCentreIF`: in each band, or, where the data name the zones' hue (`zoneRedOverGreen`: the
 *     brightest row's I/F red over green, through the shell), in luminance and in blue over green, the red then set by
 *     the zones' hue. The shell's light in the model is its single scattering plus what the renderer is measured to
 *     draw beyond it (`multipleScatteringIF`, the picture's centre less the model's);
 *   - THE CONTRAST: on the zonal means within 0.6 of the radius of the disc's centre (UNPRINT_SCAN_DEG), smoothed over
 *     UNPRINT_SMOOTH_RAD of latitude (review 1's central-meridian scan, as the acceptance spec takes it on the picture),
 *     the darkest row over the brightest (by luminance, seen through the shell) is the data's `beltZone` in each channel
 *     (the true-colour photograph's, measured the same way) - or, where the ceiling does not let it come so far, the
 *     aim FLATTENED TOGETHER, ratio_c = beltZone_c x f with one f >= 1 for the three channels, the smallest the
 *     ceiling allows (`contrastShare`: the belts' hue against the zones' and the order of the planet's contrast kept);
 *     no `beltZone`: the map's own (gamma 1), unless the ceiling flattens a channel;
 *   - THE CEILING: the deck's albedo is under `albedoCeiling` (< 1: the deck returns no more light than falls on it).
 *     The fit holds the area-weighted UNPRINT_TOP_QUANTILE of each channel at the ceiling; the texels above it (the
 *     map's single specks, UNPRINT_TOP_QUANTILE of the area at most) are scaled down by their brightest channel to the
 *     ceiling (their hue kept), and the fit says how many (`clippedShare`).
 * The worker measures the map into row histograms (`MapHistograms`), the fit runs on them, and the worker writes the
 * deck's albedo as the texture the shader reads (mapWorker.ts): the shader multiplies nothing.
 *
 * What the model of the light leaves out, measured instead on the picture: the multiple
 * scattering in the shell and between shell and deck, the sphericity of the shell, and that the renderer's view path
 * carries the deck's light by the direct beam and the march's multiple scattering, not by the single-scattered
 * forward share that `up` counts. Pure float64, unit-tested.
 */
import type { AtmosphereRenderDef, DeckRenderDef } from '@/core/contracts/defs';

export const LUMA: readonly [number, number, number] = [0.2126, 0.7152, 0.0722];
/** Half width (deg of planetocentric latitude) of the equatorial band that stands for the disc's centre. */
export const CENTRE_BAND_DEG = 15;
/** The latitudes the belt-to-zone ratio is taken over: within 0.6 of the radius of the disc's centre (deg). */
export const UNPRINT_SCAN_DEG = (Math.asin(0.6) * 180) / Math.PI;
/** The zonal rows' running mean for the belt-to-zone ratio: 2 % of the radius (rad of latitude), review 1's. */
export const UNPRINT_SMOOTH_RAD = 0.02;
/** The quantile of each channel (by area) that the fit holds at the ceiling; above it texels are scaled to it. */
export const UNPRINT_TOP_QUANTILE = 0.9999;

export type Rgb = [number, number, number];

export interface ShellColumns {
  /** Vertical optical depth of the Rayleigh scatterers per channel. */
  rayleigh: Rgb;
  /** Vertical optical depth of the Mie scatterers (grey). */
  mie: number;
  /** Vertical optical depth of the scatterers (Rayleigh + Mie) per channel. */
  scattering: Rgb;
  /** Vertical optical depth of the absorbers (Mie absorption + the absorbing layer) per channel. */
  absorption: Rgb;
  /** Phase function x single-scattering share at 180 degrees, per channel and steradian: (sum sigma_k P_k / 4 pi) / sigma_scattering. */
  backscatterPerSr: Rgb;
  /** Henyey-Greenstein asymmetry of the Mie scatterers. */
  mieG: number;
}

/** Column (m) of the tent profile max(0, 1 - |h - centre| / halfWidth) above h = 0. */
export function tentColumn(centre: number, halfWidth: number): number {
  // (The shaders floor the half width at 1 m.) The tent's area is w; below h = 0 lies its integral up to 0.
  const w = Math.max(halfWidth, 1);
  const upTo = (x: number): number => {
    if (x <= centre - w) return 0;
    if (x <= centre) return (x - centre + w) ** 2 / (2 * w);
    if (x <= centre + w) return w - (centre + w - x) ** 2 / (2 * w);
    return w;
  };
  return w - upTo(0);
}

/** Rayleigh and Cornette-Shanks phase functions (1 / sr), as the atmosphere's shaders have them. */
const phaseR = (c: number): number => 0.0596831037 * (1 + c * c);
const phaseM = (c: number, g: number): number => (0.1193662073 * (1 - g * g) * (1 + c * c)) / ((2 + g * g) * Math.pow(Math.max(1 + g * g - 2 * g * c, 1e-4), 1.5));

/** Share of a Henyey-Greenstein scatterer's light that goes into the forward hemisphere of a beam (1/2 at g = 0). */
export function hgForwardShare(g: number): number {
  if (Math.abs(g) < 1e-6) return 0.5;
  return (1 + g) / (2 * g) - (1 - g * g) / (2 * g * Math.sqrt(1 + g * g));
}

/** The vertical optical depths of a shell and its backscatter, from its render data. */
export function shellColumns(atm: AtmosphereRenderDef): ShellColumns {
  const mieS = atm.mieScattering * atm.mieScaleHeight;
  const mieA = atm.mieAbsorption * atm.mieScaleHeight;
  const tent = tentColumn(atm.absorberCenterAltitude, atm.absorberHalfWidth);
  const rayleigh: Rgb = [0, 0, 0];
  const scattering: Rgb = [0, 0, 0];
  const absorption: Rgb = [0, 0, 0];
  const back: Rgb = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const ray = atm.rayleighScattering[c]! * atm.rayleighScaleHeight;
    const sc = ray + mieS;
    rayleigh[c] = ray;
    scattering[c] = sc;
    absorption[c] = mieA + atm.absorberAbsorption[c]! * tent;
    back[c] = sc > 0 ? (ray * phaseR(-1) + mieS * phaseM(-1, atm.miePhaseG)) / sc : 0;
  }
  return { rayleigh, mie: mieS, scattering, absorption, backscatterPerSr: back, mieG: atm.miePhaseG };
}

/** A shell with nothing in it (a body without an atmosphere). */
export const EMPTY_SHELL: ShellColumns = { rayleigh: [0, 0, 0], mie: 0, scattering: [0, 0, 0], absorption: [0, 0, 0], backscatterPerSr: [0, 0, 0], mieG: 0 };

export interface CentreTerms {
  /** Transmission of the sunlight down to the deck at normal incidence (direct beam + forward-scattered share). */
  down: Rgb;
  /** The same for the deck's light on its way up to the eye. */
  up: Rgb;
  /** The shell's own single-scattering I/F at mu = mu0 = 1. */
  shell: Rgb;
}

/** The shell at the disc's centre at full phase (plane-parallel, single scattering; see the file's header). */
export function centreTerms(cols: ShellColumns): CentreTerms {
  const down: Rgb = [0, 0, 0];
  const shell: Rgb = [0, 0, 0];
  const fMie = hgForwardShare(cols.mieG);
  for (let c = 0; c < 3; c++) {
    const sc = cols.scattering[c]!;
    const tau = sc + cols.absorption[c]!;
    const t = Math.exp(-tau);
    const scattered = tau > 0 ? ((1 - t) * (cols.rayleigh[c]! * 0.5 + cols.mie * fMie)) / tau : 0;
    down[c] = t + scattered;
    const omega = tau > 0 ? sc / tau : 0;
    // Single scattering of a plane-parallel layer at mu = mu0 = 1: pi omega p(180) (mu0 / (mu + mu0)) (1 - exp(-2 tau)).
    shell[c] = Math.PI * omega * cols.backscatterPerSr[c]! * 0.5 * (1 - Math.exp(-2 * tau));
  }
  return { down, up: [...down] as Rgb, shell };
}

/** What the fit is given of the deck data (DeckRenderDef.photometry). */
export type UnprintSpec = DeckRenderDef['photometry'];

/**
 * A map measured for the fit (mapWorker.ts): `sources` channels (3: the map's red, green and blue; 1: its luminance),
 * each value quantised into `bins` bins whose linear values are `values` (`sources` x `bins`); `bands` latitude bands of
 * equal height from the north pole, each with its texel count per source and bin (`counts`, band-major:
 * counts[(band x sources + source) x bins + bin]) and its planetocentric latitude at its middle (`latRad`); every band
 * holds the same number of texels (`perBand`).
 */
export interface MapHistograms {
  sources: 1 | 3;
  bins: number;
  values: Float64Array;
  bands: number;
  latRad: Float64Array;
  counts: Float64Array;
  perBand: number;
}

export interface Unprint {
  /** The transform: albedo_c = k_c s_c ^ gamma_c. */
  gamma: Rgb;
  k: Rgb;
  /** The data's targets and the model's disc-centre I/F with the transform (per band). */
  targetIF: Rgb;
  modelIF: Rgb;
  /** The darkest over the brightest zonal row as the scan takes them (through the shell): the map as it is, the deck, and the data's aim. */
  mapRatio: Rgb;
  deckRatio: Rgb;
  beltZone: Rgb | null;
  /** True per channel where the ceiling held the contrast short of the aim. */
  ceilingBound: [boolean, boolean, boolean];
  /** With an aim: f, the factor (>= 1, the same for the three channels) the aim's ratios are taken up by to fit under the ceiling; 1 = the aim. */
  contrastShare: number;
  /** True per channel where even a flat deck could not carry the light under the ceiling: the light is short there (modelIF says by how much). */
  short: [boolean, boolean, boolean];
  /** The deck's albedo of the brightest (zone) and the darkest (belt) row of the scan, and their latitudes (deg). */
  zone: Rgb;
  belt: Rgb;
  zoneLatDeg: number;
  beltLatDeg: number;
  /** The deck's mean albedo over the disc's centre. */
  centreAlbedo: Rgb;
  /** The deck's largest albedo of any texel (every channel; under the ceiling) and the area share scaled down to it. */
  maxAlbedo: number;
  clippedShare: number;
  ceiling: number;
}

const luma = (c: readonly number[]): number => LUMA[0] * c[0]! + LUMA[1] * c[1]! + LUMA[2] * c[2]!;

/**
 * THE FIT (see the file's header). `spec` the deck data's photometry, `hist` the map's histograms, `terms` the shell at
 * the disc's centre (`centreTerms`).
 */
export function unprintFit(spec: UnprintSpec, hist: MapHistograms, terms: CentreTerms): Unprint {
  const { discCentreIF: target, albedoCeiling: ceiling } = spec;
  const { beltZone, zoneRedOverGreen, channels } = spec.unprint;
  if (!(ceiling > 0 && ceiling < 1)) throw new Error(`deck photometry: the albedo's ceiling must lie in (0, 1), not ${ceiling}`);
  if ((channels === 'rgb') !== (hist.sources === 3)) throw new Error(`deck photometry: the fit for '${channels}' needs ${channels === 'rgb' ? 3 : 1} source channels, the map's histograms have ${hist.sources}`);
  const { bins, bands, values, counts, latRad, perBand } = hist;
  const src = (c: number): number => (hist.sources === 3 ? c : 0);
  const T: Rgb = [0, 1, 2].map((c) => terms.down[c]! * terms.up[c]!) as Rgb;
  // The shell's light: its single scattering (the model) and what the renderer draws beyond it, measured (the data's
  // multipleScatteringIF: the picture's disc-centre I/F less the model's).
  const S: Rgb = [0, 1, 2].map((c) => terms.shell[c]! + spec.multipleScatteringIF[c]!) as Rgb;
  // Weights: the centre's bands (area) and the whole map's (for the quantile).
  const centre = CENTRE_BAND_DEG * (Math.PI / 180);
  const scan = UNPRINT_SCAN_DEG * (Math.PI / 180);
  const bandRad = Math.PI / bands;
  const half = Math.max(0, Math.round(UNPRINT_SMOOTH_RAD / 2 / bandRad));
  let centreW = 0;
  for (let j = 0; j < bands; j++) if (Math.abs(latRad[j]!) <= centre) centreW += Math.cos(latRad[j]!);
  // Each source channel's area-weighted quantile (the fit's top) and the whole map's histogram by area.
  const topOf = (s: number): number => {
    const w = new Float64Array(bins);
    let total = 0;
    for (let j = 0; j < bands; j++) {
      const a = Math.cos(latRad[j]!);
      const o = (j * hist.sources + s) * bins;
      for (let b = 0; b < bins; b++) {
        w[b]! += counts[o + b]! * a;
        total += counts[o + b]! * a;
      }
    }
    let acc = 0;
    for (let b = 0; b < bins; b++) {
      acc += w[b]!;
      if (acc >= UNPRINT_TOP_QUANTILE * total) return values[s * bins + b]!;
    }
    return values[s * bins + bins - 1]!;
  };
  const top = [0, 1, 2].map((c) => topOf(src(c)));
  // Only the scanned bands (with the smoothing's margin) take part in the fit; the centre's lie inside them.
  const used: number[] = [];
  for (let j = 0; j < bands; j++) if (Math.abs(latRad[j]!) <= scan + (half + 1) * bandRad) used.push(j);
  // A channel's band means of s^gamma over the used bands, and its mean over the disc's centre.
  const channelRows = (c: number, g: number): { rows: Float64Array; centreMean: number } => {
    const s = src(c);
    const rows = new Float64Array(bands);
    let cm = 0;
    for (const j of used) {
      const o = (j * hist.sources + s) * bins;
      let sum = 0;
      for (let b = 0; b < bins; b++) {
        const n = counts[o + b]!;
        if (n > 0) sum += n * Math.pow(Math.max(values[s * bins + b]!, 1e-6), g);
      }
      rows[j] = sum / perBand;
      if (Math.abs(latRad[j]!) <= centre) cm += rows[j]! * Math.cos(latRad[j]!);
    }
    return { rows, centreMean: cm / centreW };
  };
  const state = (g: Rgb): { rows: Float64Array[]; centreMean: Rgb } => {
    const ch = [0, 1, 2].map((c) => channelRows(c, g[c]!));
    return { rows: ch.map((x) => x.rows), centreMean: ch.map((x) => x.centreMean) as Rgb };
  };
  // The scan's brightest and darkest smoothed rows by the luminance seen through the shell.
  const extremes = (rows: Float64Array[], k: Rgb): { hi: Rgb; lo: Rgb; hiLat: number; loLat: number } => {
    let hi: Rgb = [0, 0, 0];
    let lo: Rgb = [0, 0, 0];
    let hiL = -Infinity;
    let loL = Infinity;
    let hiLat = 0;
    let loLat = 0;
    for (const j of used) {
      if (Math.abs(latRad[j]!) > scan) continue;
      const v: Rgb = [0, 0, 0];
      let n = 0;
      for (let q = Math.max(0, j - half); q <= Math.min(bands - 1, j + half); q++) {
        for (let c = 0; c < 3; c++) v[c]! += rows[c]![q]!;
        n++;
      }
      for (let c = 0; c < 3; c++) v[c] = (v[c]! / n) * k[c]!;
      const l = luma(v.map((x, c) => x * T[c]! + S[c]!));
      if (l > hiL) {
        hiL = l;
        hi = v;
        hiLat = latRad[j]!;
      }
      if (l < loL) {
        loL = l;
        lo = v;
        loLat = latRad[j]!;
      }
    }
    return { hi, lo, hiLat, loLat };
  };
  // k for a state: per band from the table, or (the zones' hue named) the centre's luminance and blue over green from
  // the table and the red from the zones' red over green; a SHORT channel's k holds its top at the ceiling.
  const short: [boolean, boolean, boolean] = [false, false, false];
  const kOf = (st: { rows: Float64Array[]; centreMean: Rgb }, g?: Rgb): Rgb => {
    const k = [0, 1, 2].map((c) => Math.max(target[c]! - S[c]!, 1e-4) / (T[c]! * st.centreMean[c]!)) as Rgb;
    const clamp = (): Rgb => {
      if (g) for (let c = 0; c < 3; c++) if (short[c]) k[c] = Math.min(k[c]!, ceiling / Math.pow(top[c]!, g[c]!));
      return k;
    };
    if (zoneRedOverGreen === null) return clamp();
    const goal = luma(target);
    for (let it = 0; it < 12; it++) {
      // The zone's I/F (through the shell) red over green as named.
      const x = extremes(st.rows, k);
      const rawR = x.hi[0] / k[0];
      const rawG = x.hi[1] / k[1];
      k[0] = Math.max(zoneRedOverGreen * (k[1] * rawG * T[1] + S[1]) - S[0], 1e-6) / (rawR * T[0]);
      const iF = [0, 1, 2].map((c) => k[c]! * st.centreMean[c]! * T[c]! + S[c]!);
      // Blue over green at the centre as the table's.
      k[2] *= ((target[2] / target[1]) * iF[1]! - S[2]) / Math.max(iF[2]! - S[2], 1e-9);
      const iF2 = [0, 1, 2].map((c) => k[c]! * st.centreMean[c]! * T[c]! + S[c]!);
      const f = (goal - luma(S)) / Math.max(luma(iF2) - luma(S), 1e-9);
      for (let c = 0; c < 3; c++) k[c]! *= f;
    }
    return clamp();
  };
  const ratioOf = (x: { hi: Rgb; lo: Rgb }): Rgb => [0, 1, 2].map((c) => (x.lo[c]! * T[c]! + S[c]!) / (x.hi[c]! * T[c]! + S[c]!)) as Rgb;
  // The map as it is.
  const own = state([1, 1, 1]);
  const mapRatio = ratioOf(extremes(own.rows, kOf(own)));
  // The fit: per channel the gamma that gives the aim, else the steepest under the ceiling; the channels are coupled
  // through k (the zones' hue, the luminance), so the pass is repeated until it settles.
  const gamma: Rgb = [1, 1, 1];
  const bound: [boolean, boolean, boolean] = [false, false, false];
  const cur = state(gamma);
  let contrastShare = 1;
  if (beltZone) {
    // THE AIM, FLATTENED TOGETHER: the ratios rho_c = aim_c x f, one f >= 1 for the three channels (the belts' colour
    // against the zones' - their hue - and the order of the planet's contrast kept), the smallest f whose transform keeps
    // every channel's top under the ceiling.
    const gammaFor = (c: number, ratio: number): number => {
      let a = 0.02;
      let b = 6;
      for (let i = 0; i < 22; i++) {
        const mid = 0.5 * (a + b);
        const one = channelRows(c, mid);
        const rows = cur.rows.map((r, j) => (j === c ? one.rows : r));
        const centreMean = cur.centreMean.map((v, j) => (j === c ? one.centreMean : v)) as Rgb;
        if (ratioOf(extremes(rows, kOf({ rows, centreMean })))[c]! > ratio) a = mid;
        else b = mid;
      }
      return 0.5 * (a + b);
    };
    const fFlat = 1 / Math.min(beltZone[0], beltZone[1], beltZone[2]);
    const tryBeta = (beta: number): boolean => {
      // beta in [0, 1]: f = fFlat ^ (1 - beta), from 1 (the aim) at beta 1 to the flat deck at beta 0.
      const f = Math.pow(fFlat, 1 - beta);
      for (let pass = 0; pass < 2; pass++) {
        for (let c = 0; c < 3; c++) {
          const g = gammaFor(c, Math.min(0.999, beltZone[c]! * f));
          gamma[c] = g;
          const one = channelRows(c, g);
          cur.rows[c] = one.rows;
          cur.centreMean[c] = one.centreMean;
        }
      }
      const k = kOf(cur);
      return [0, 1, 2].every((c) => k[c]! * Math.pow(top[c]!, gamma[c]!) <= ceiling);
    };
    let lo = 0;
    let hi = 1;
    if (tryBeta(1)) lo = 1;
    else {
      for (let i = 0; i < 12; i++) {
        const mid = 0.5 * (lo + hi);
        if (tryBeta(mid)) lo = mid;
        else hi = mid;
      }
      // (Not even a flat deck: the channels over the ceiling are short, their light what the ceiling lets through.)
      if (!tryBeta(lo)) {
        const k = kOf(cur);
        for (let c = 0; c < 3; c++) short[c] = k[c]! * Math.pow(top[c]!, gamma[c]!) > ceiling;
      }
      bound.fill(true);
    }
    contrastShare = Math.pow(fFlat, 1 - lo);
  }
  for (let pass = 0; pass < (beltZone ? 0 : 4); pass++) {
    for (let c = 0; c < 3; c++) {
      const at = (g: number): { ratio: number; over: boolean } => {
        const one = channelRows(c, g);
        const rows = cur.rows.map((r, i) => (i === c ? one.rows : r));
        const centreMean = cur.centreMean.map((v, i) => (i === c ? one.centreMean : v)) as Rgb;
        const k = kOf({ rows, centreMean });
        return { ratio: ratioOf(extremes(rows, k))[c]!, over: k[c]! * Math.pow(top[c]!, g) > ceiling };
      };
      // The steepest gamma under the ceiling (the top's albedo grows with gamma). A channel whose light even a nearly
      // flat deck cannot carry under the ceiling is SHORT: flat, its light what the ceiling lets through (kOf below
      // holds its top at the ceiling; the fit says how short).
      let lo = 0.02;
      let hi = 6;
      short[c] = at(lo).over;
      for (let i = 0; i < 22 && !short[c]; i++) {
        const mid = 0.5 * (lo + hi);
        if (at(mid).over) hi = mid;
        else lo = mid;
      }
      const gMax = lo;
      let g = 1;
      if (beltZone) {
        // The gamma of the aim (the ratio falls as gamma grows).
        let a = 0.02;
        let b = 6;
        for (let i = 0; i < 22; i++) {
          const mid = 0.5 * (a + b);
          if (at(mid).ratio > beltZone[c]!) a = mid;
          else b = mid;
        }
        g = 0.5 * (a + b);
      }
      bound[c] = !short[c] && g > gMax;
      // (A short channel is as bright as the ceiling lets it be: flat, every texel near the ceiling.)
      gamma[c] = short[c] ? lo : Math.min(g, gMax);
      const one = channelRows(c, gamma[c]!);
      cur.rows[c] = one.rows;
      cur.centreMean[c] = one.centreMean;
    }
  }
  const st = cur;
  const k = kOf(st, gamma);
  const x = extremes(st.rows, k);
  // The texels over the ceiling: the area above each channel's top (they are scaled down by their brightest channel).
  let clipped = 0;
  let total = 0;
  for (let j = 0; j < bands; j++) {
    const a = Math.cos(latRad[j]!);
    for (let s = 0; s < hist.sources; s++) {
      const o = (j * hist.sources + s) * bins;
      for (let b = 0; b < bins; b++) {
        const n = counts[o + b]! * a;
        if (s === 0) total += n;
        const v = values[s * bins + b]!;
        const over = hist.sources === 3 ? k[s]! * Math.pow(v, gamma[s]!) > ceiling : [0, 1, 2].some((c) => k[c]! * Math.pow(v, gamma[c]!) > ceiling);
        if (over) clipped += n;
      }
    }
  }
  let maxAlbedo = 0;
  for (let c = 0; c < 3; c++) {
    const s = src(c);
    for (let b = bins - 1; b >= 0; b--) {
      let any = false;
      for (let j = 0; j < bands && !any; j++) any = counts[(j * hist.sources + s) * bins + b]! > 0;
      if (any) {
        maxAlbedo = Math.max(maxAlbedo, Math.min(ceiling, k[c]! * Math.pow(values[s * bins + b]!, gamma[c]!)));
        break;
      }
    }
  }
  return {
    gamma,
    k,
    targetIF: [...target] as Rgb,
    modelIF: [0, 1, 2].map((c) => k[c]! * st.centreMean[c]! * T[c]! + S[c]!) as Rgb,
    mapRatio,
    deckRatio: ratioOf(x),
    beltZone: beltZone ? ([...beltZone] as Rgb) : null,
    ceilingBound: bound,
    contrastShare,
    short,
    zone: x.hi,
    belt: x.lo,
    zoneLatDeg: (x.hiLat * 180) / Math.PI,
    beltLatDeg: (x.loLat * 180) / Math.PI,
    centreAlbedo: [0, 1, 2].map((c) => k[c]! * st.centreMean[c]!) as Rgb,
    maxAlbedo,
    clippedShare: total > 0 ? clipped / total : 0,
    ceiling,
  };
}

/**
 * The deck's albedo of one texel by the fit: the source values `s` (rgb: the texel's three linear channels; luminance:
 * its luminance thrice), each channel k s^gamma, a texel over the ceiling scaled down by its brightest channel.
 */
export function unprintTexel(fit: Pick<Unprint, 'gamma' | 'k' | 'ceiling'>, s: readonly [number, number, number]): Rgb {
  const a = [0, 1, 2].map((c) => fit.k[c]! * Math.pow(Math.max(s[c]!, 0), fit.gamma[c]!)) as Rgb;
  const m = Math.max(a[0], a[1], a[2]);
  if (m <= fit.ceiling) return a;
  const f = fit.ceiling / m;
  return [a[0] * f, a[1] * f, a[2] * f];
}

/**
 * THE MAP's LOCAL LIGHT-DARK AXIS (round 5; the lead's request planet-render-3, ruling D - the relief's colour moves along
 * it). The deck's albedo is summed in blocks (AXIS_WIDTH across, the map's aspect down); over each block and its eight
 * neighbours the axis is Cov(albedo, L) / sigma_L per channel (L the luminance): the colour one standard deviation of the
 * local luminance lighter, less the mean - for a neighbourhood of two colours in equal parts, half their difference, from
 * the darker toward the lighter. Nil where the map is flat. Its colours are the map's own (no hue of its own).
 */
export const AXIS_WIDTH = 512;
/** Sums a block holds: n, r, g, b, L, rL, gL, bL, LL. */
export const AXIS_SUMS = 9;

/** The block sums' array for a map of width w and height h (blocks of w / AXIS_WIDTH texels). */
export function axisBlocks(w: number, h: number): { sums: Float64Array; aw: number; ah: number; block: number } {
  const aw = Math.min(AXIS_WIDTH, w);
  const block = w / aw;
  if (!Number.isInteger(block) || h % block !== 0) throw new Error(`a ${w} x ${h} map does not split into ${aw} blocks across`);
  const ah = h / block;
  return { sums: new Float64Array(aw * ah * AXIS_SUMS), aw, ah, block };
}

/** Add a texel's linear albedo to its block. */
export function addToBlock(sums: Float64Array, i: number, r: number, g: number, b: number): void {
  const l = LUMA[0] * r + LUMA[1] * g + LUMA[2] * b;
  const o = i * AXIS_SUMS;
  sums[o]! += 1;
  sums[o + 1]! += r;
  sums[o + 2]! += g;
  sums[o + 3]! += b;
  sums[o + 4]! += l;
  sums[o + 5]! += r * l;
  sums[o + 6]! += g * l;
  sums[o + 7]! += b * l;
  sums[o + 8]! += l * l;
}

/** The axis per block (rgba: the axis' three channels, its luminance sigma_L), longitude wrapping, latitude clamped. */
export function axisOfBlocks(sums: Float64Array, aw: number, ah: number): Float32Array<ArrayBuffer> {
  const out = new Float32Array(aw * ah * 4);
  const s = new Float64Array(AXIS_SUMS);
  for (let y = 0; y < ah; y++) {
    for (let x = 0; x < aw; x++) {
      s.fill(0);
      for (let dy = -1; dy <= 1; dy++) {
        const yy = Math.min(Math.max(y + dy, 0), ah - 1);
        for (let dx = -1; dx <= 1; dx++) {
          const o = (yy * aw + ((x + dx + aw) % aw)) * AXIS_SUMS;
          for (let k = 0; k < AXIS_SUMS; k++) s[k]! += sums[o + k]!;
        }
      }
      const n = Math.max(s[0]!, 1);
      const lm = s[4]! / n;
      const varL = Math.max(s[8]! / n - lm * lm, 0);
      const sd = Math.sqrt(varL);
      const o = (y * aw + x) * 4;
      for (let c = 0; c < 3; c++) out[o + c] = sd > 1e-6 ? (s[5 + c]! / n - (s[1 + c]! / n) * lm) / sd : 0;
      out[o + 3] = sd;
    }
  }
  return out;
}

/**
 * Final pass to the canvas: RCAS sharpening of the resolved image, bloom mix, AgX tonemap with a mild
 * "punchy" look and a linear, hue-preserving toe, sRGB OETF and triangular blue-noise dither. The LDR overlay
 * hooks draw into the same canvas attachment afterwards.
 *
 * The UI scrim step (scrim.ts) is part of this pass: inside the rectangles of
 * 'ui.scrimRects' the scene, before the display transform, is cross-faded to a blurred and dimmed copy of
 * itself read from the bloom's down chain.
 *
 * The pass has two shaders (finding 12 of the presentation sweep's review). TONEMAP_BASE_WGSL is the pass
 * without the scrim, the text it had before the scrim existed: no scrim binding, no scrim branch. It is drawn
 * over the whole frame. TONEMAP_WGSL is the same text with the scrim step in it (the one draw of the pass as
 * the sweep made it); it is drawn afterwards, with the same triangle, inside the scissor rectangles of the
 * published rectangles only (scrim.ts `scrimScissors`), where it writes the pixel anew. So with no rectangle
 * the pass is the pass before the scrim, and a rectangle costs by its area. See `Tonemap.draw` for when the
 * pass falls back to the one draw over the whole frame.
 */
import { UI_SCRIM_BYTES, UI_SCRIM_SLOTS, type RenderContext } from '@/core/contracts/render';
import type { CoreShaderLibrary, Tracked } from '../shaders/library';
import { SCRIM_LEVELS, scrimRectsOf, scrimScissors, type ScrimLevels, type ScrimScissor } from './scrim';

// --------------------------------------------------------------------------- the display transform on the CPU
// The same arithmetic as the WGSL below, for the unit tests and for the constant of the toe.

type Rgb = readonly [number, number, number];
const AGX_INSET: readonly Rgb[] = [
  [0.842479062253094, 0.0784335999999992, 0.0792237451477643],
  [0.0423282422610123, 0.878468636469772, 0.0791661274605434],
  [0.0423756549057051, 0.0784336, 0.879142973793104],
];
const AGX_OUTSET: readonly Rgb[] = [
  [1.19687900512017, -0.0980208811401368, -0.0990297440797205],
  [-0.0528968517574562, 1.15190312990417, -0.0989611768448433],
  [-0.0529716355144438, -0.0980434501171241, 1.15107367264116],
];
const AGX_MIN_EV = -12.47393;
const AGX_MAX_EV = 4.026069;
const mul = (m: readonly Rgb[], v: Rgb): [number, number, number] => [m[0]![0] * v[0] + m[0]![1] * v[1] + m[0]![2] * v[2], m[1]![0] * v[0] + m[1]![1] * v[1] + m[1]![2] * v[2], m[2]![0] * v[0] + m[2]![1] * v[1] + m[2]![2] * v[2]];
const agxContrast = (x: number): number => {
  const x2 = x * x;
  const x4 = x2 * x2;
  return 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232;
};
const luma = (c: Rgb): number => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];

/**
 * Which display curve (the one switch of request ocean-10 and ocean-13, RendererOptions.look): 1 = the curve
 * as it was before 2026-11-24; 2 = the camera curve above mid-grey (below) and, in the meter, the bounds of
 * exposure.ts; 3 = look 2 at and under sunlit white and a long shoulder above it (LONG_SHOULDER); 4 = look 3 under
 * a knee at 0.7 pre-exposed and above it the hue-true shoulder (HUE_SHOULDER; round picture-stability 4, item 1; the game's
 * from e19f04d5 to round 7's flip); 11 = the member 10b of round picture-stability 7's family (SaturationFamily: the
 * brightest channel's shoulder and the schedule by which saturation is given up), THE GAME'S. (5 and 6 were round 4's
 * rejected candidates; 7, 8, 9 round 6's and 10, 12, 13 - the members 10a, 10c, 10d - round 7's: none is reused.)
 */
export type Look = 1 | 2 | 3 | 4 | 11;
/** The look of the hue-true shoulder (HUE_SHOULDER). */
export type HueShoulderLook = 4;
export const isHueShoulderLook = (look: Look): look is HueShoulderLook => look === 4;
/** The look of round picture-stability 7's family the lead took: the member 10b (FAMILY_10B). */
export type FamilyLook = 11;
export const isFamilyLook = (look: Look): look is FamilyLook => look === 11;
/**
 * The game's look: LOOK 11, THE MEMBER 10b OF ROUND picture-stability 7's FAMILY, since the lead's choice of 2026-12-15 (on the
 * six-up sheets out/screens/picture-stability-7/j1-family/ and curve/): look 3 to the bit while no inset channel is over
 * the knee (0.7 pre-exposed); above it the brightest channel's shoulder with look 4's range gives the brightness, and the
 * colour gives up its saturation along OKLab's hue by 6 % at sunlit white, 25 % at twice, 55 % at four times, 85 % at
 * eight, all at sixteen, its hue kept by 0.6 (`FAMILY_10B`). Every grey is look 4's. ITS ONE FAULT, ACCEPTED: the sunset
 * clouds are flatter than look 3's - an apricot-gold mass where look 3 has gold with relief (the cost of holding four
 * stops over white in three tenths of the display's range). The meter's rules are look 2's and do not follow this
 * constant. Look 4 (the game's from e19f04d5 to this flip) and look 3 are reachable on a measurement page only
 * (`corelook=4&coredebug=1` or `=3`, `__core.setLook(4)`: the BEFORE of a pair); looks 2 and 1 as before
 * (`RendererOptions.look`, `corelook=2` or `=1`, VITE_CORE_LOOK).
 */
export const DEFAULT_LOOK: Look = 11;

/**
 * The camera curve (look 2; lead decision in docs/requests/ocean-10.md). The present curve shows sunlit white
 * paper at sunny 16 (0.93 pre-exposed) at 0.54 of display-linear white (193 of 255) and reaches 250 of 255
 * only at ten times that: a daylight photograph has sunlit white at 235 to 245 and clips two to three times
 * above it. Look 2 keeps the present curve from one stop under mid-grey down (shadows, the toe, every dark
 * scene) and mid-grey itself where it is, and above it follows the SCENE: display-linear = scene-linear
 * (through mid-grey: x CAMERA_GAIN) up to CAMERA_SHOULDER_FROM of display white, then a shoulder that reaches
 * white at CAMERA_WHITE with no slope left (no hard clip). Sunlit white lands at 0.88 (241 of 255), 1.4
 * times sunlit white at 0.98 (253), twice at white.
 *
 * It is applied where AgX applies its own curve: per channel, on the inset (desaturated) primaries, before
 * the look and the outset. So greys follow the numbers above exactly, and a bright saturated colour still
 * goes to white the way AgX takes it there (channel by channel, through the inset), not along a hue-true
 * clip. Between CAMERA_BLEND_FROM and CAMERA_BLEND_TO stops about mid-grey the two curves are mixed by a
 * smoothstep on the channel's own value; the present curve's log-log slope is 1 half a stop under mid-grey,
 * the line's is 1 everywhere, so the join has no kink, and the mix is monotone (the line is above the
 * present curve on both sides of mid-grey).
 */
export const CAMERA_WHITE = 2.33;
export const CAMERA_SHOULDER_FROM = 0.75;
export const CAMERA_BLEND_FROM = -1;
export const CAMERA_BLEND_TO = 0;
/** What the look does to a grey's display-linear value: (curve ^ 1.12) ^ 2.2. */
const AGX_GREY_POWER = 1.12 * 2.2;
const agxCurve = (x: number): number => agxContrast((Math.min(Math.max(Math.log2(Math.max(x, 1e-10)), AGX_MIN_EV), AGX_MAX_EV) - AGX_MIN_EV) / (AGX_MAX_EV - AGX_MIN_EV));
/** Display-linear over scene-linear of the present curve at mid-grey (0.989): the line of look 2 goes through it. */
export const CAMERA_GAIN = Math.max(agxCurve(0.18), 0) ** AGX_GREY_POWER / 0.18;
const CAMERA_SHOULDER_X = CAMERA_SHOULDER_FROM / CAMERA_GAIN;
/** Exponent of the shoulder: its slope where it leaves the line is the line's. */
const CAMERA_SHOULDER_POWER = (CAMERA_GAIN * (CAMERA_WHITE - CAMERA_SHOULDER_X)) / (1 - CAMERA_SHOULDER_FROM);
/** The camera curve's display-linear value of a grey (before the mix with the present curve). */
export const cameraGrey = (x: number): number =>
  x <= CAMERA_SHOULDER_X ? CAMERA_GAIN * x : 1 - (1 - CAMERA_SHOULDER_FROM) * (1 - Math.min((x - CAMERA_SHOULDER_X) / (CAMERA_WHITE - CAMERA_SHOULDER_X), 1)) ** CAMERA_SHOULDER_POWER;
/** How far a channel is on the camera curve (0 under one stop below mid-grey, 1 from mid-grey up). */
const cameraMix = (x: number): number => {
  const u = Math.min(Math.max((Math.log2(Math.max(x, 1e-10) / 0.18) - CAMERA_BLEND_FROM) / (CAMERA_BLEND_TO - CAMERA_BLEND_FROM), 0), 1);
  return u * u * (3 - 2 * u);
};
/** One channel through the curve of look 1 or 2 (the value AgX's look and outset then take). */
const channelCurve = (x: number, look: 1 | 2 | 3): number => {
  const present = agxCurve(x);
  if (look === 1) return present;
  return present + (cameraGrey(x) ** (1 / AGX_GREY_POWER) - present) * cameraMix(x);
};

/**
 * THE LONG SHOULDER OF LOOK 3 (lead decision of 2026-12-01). Look 2 is white at CAMERA_WHITE (2.33
 * pre-exposed, 1.2 stops over sunlit white): a sunset sky, cloud tops, a cabin window and a sheath's core
 * all stand over it and came out blank. Look 3 is look 2, the same arithmetic, for every channel at or under
 * `knee` (sunlit white, 1.0 pre-exposed, 245 of 255), and above it:
 *   - PER CHANNEL, the long shoulder: 1 - (1 - grey(knee)) x (1 - t)^power, t = the stops over the knee /
 *     the stops from the knee to `white` (16: four stops over sunlit white). A bright saturated light goes to
 *     white as it gets brighter, because its channels saturate one after the other: a flame keeps a white core
 *     in an orange edge.
 *   - mixed with `hue` (four tenths) of the colour HELD ON ITS HUE: look 2's picture of the same colour at
 *     the knee's brightness (the colour scaled down until its brightest channel on the inset primaries stands
 *     at the knee, through look 2's own lines), lifted by what a grey gains on the shoulder and mixed towards
 *     the brightest channel's level by t^desaturate. Both values are look 2 at the knee and both rise along a
 *     colour's ray, so there is no step and no fall; a sunset sky keeps its warm side, and a blue sky does not
 *     turn cyan on its way up.
 * What was looked at and rejected on the way (sheets under out/screens/core-support/curve-ab/shoulder-held/
 * and shoulder-*.png): the colour held on its hue alone (a
 * plume lost its white core, canopies in a dawn sun turned salmon), a knee where look 2's own shoulder
 * begins (look 1's flatness came back), and the shoulder per channel without the held share (a sunset sky
 * came out cream). They are no longer in the code.
 */
export interface LongShoulder {
  knee: number;
  white: number;
  power: number;
  desaturate: number;
  /** The share of the hue-held value mixed in above the knee. */
  hue: number;
}
export const LONG_SHOULDER: LongShoulder = { knee: 1, white: 16, power: 2, desaturate: 1.5, hue: 0.4 };
/** A grey's display-linear value on look 3's curve (look 2's up to the knee). */
export const longShoulderGrey = (x: number, s: LongShoulder = LONG_SHOULDER): number =>
  x <= s.knee ? cameraGrey(x) : 1 - (1 - cameraGrey(s.knee)) * (1 - Math.min(Math.max(Math.log2(x / s.knee) / Math.log2(s.white / s.knee), 0), 1)) ** s.power;

/**
 * THE HUE-TRUE SHOULDER (round picture-stability 4, item 1; the lead's decision of 2026-12-08: "the display curve
 * gets a shoulder, and nothing under the knee moves"). Look 3 stands at 245, 249 and 253 of 255 for one, two and four
 * times sunlit white (1.0 pre-exposed), each channel by itself: everything over white is one flat white within eight
 * levels, and an emitter three stops over the scene is a white ball whatever the meter does. Look 4 (the game's since
 * the lead accepted it on 2026-12-15):
 *   - AT AND UNDER THE KNEE, on the largest channel of the inset primaries (`m`), the pixel is look 3's to the bit:
 *     the same statements of the shader run, and nothing else does. The knee is 0.7 pre-exposed (display-linear
 *     0.692, 217 of 255 for a grey): of the 33 reference images' pixels 3.4 % stand at or over that level
 *     (out/scratch/picture-stability-4/kneeHist.mjs), and its level is in the lead's 0.6 to 0.7 of display white.
 *   - ABOVE IT THE GREY of the brightest channel, d(m) (display-linear), leaves look 2's line with its value and its
 *     slope (CAMERA_GAIN: C1 at the knee) and rises towards white without reaching it:
 *       d(m) = 1 - r (1 + (m - knee) CAMERA_GAIN / (power r))^-power,   r = 1 - d(knee)
 *     (1 - d falls as a power of the scene's value: by half every 1 / power stops far above the knee). `power` sets
 *     the shoulder's length: 0.4 puts 1, 2, 4, 8 and 16 pre-exposed at 233, 242, 246, 248 and 250 of 255
 *     (`hueShoulderGrey`; the candidates 0.7, shorter, and 0.28, longer, were shown and not taken).
 *   - THE COLOUR: the pixel's colour at the knee's brightness (its inset primaries scaled until the brightest stands
 *     at the knee, through look 2's lines: what look 3 shows of it at 217) is lifted along its own ray, every channel
 *     by d(m) / d(knee), so its ratios, and with them its hue through the look and the outset, are the knee's; and it
 *     is mixed towards the grey d(m) by w = ((d(m) - d(knee)) / r)^desaturate, the share of the way from the knee to
 *     white the brightness has gone (0 with no slope at the knee, 1 only at white). An orange plume core goes
 *     orange, pale orange, white; no channel stops by itself at white on the way and none turns another hue.
 * The meter's rules do not follow the look (the bounds of exposure.ts are look 2's, as for look 3).
 */
export interface HueShoulder {
  /** The knee on the largest inset channel, pre-exposed; under CAMERA_SHOULDER_X (look 2's line). */
  knee: number;
  /** The tail's power: 1 - d falls as (1 + ...)^-power; smaller is longer. */
  power: number;
  /** The exponent of the desaturation on the share of the way from the knee to white. */
  desaturate: number;
}
export const HUE_SHOULDER: Readonly<HueShoulder> = { knee: 0.7, power: 0.4, desaturate: 2 };
/** A grey's display-linear value under a hue-true shoulder (look 2's line up to the knee). */
export const hueShoulderGrey = (x: number, s: HueShoulder): number => {
  if (x <= s.knee) return cameraGrey(x);
  const r = 1 - cameraGrey(s.knee);
  return 1 - r * (1 + ((x - s.knee) * CAMERA_GAIN) / (s.power * r)) ** -s.power;
};

/** OKLab (Ottosson) of display-linear sRGB, and back. */
export const toOklab = (c: Rgb): [number, number, number] => {
  const l = Math.cbrt(0.4122214708 * c[0] + 0.5363325363 * c[1] + 0.0514459929 * c[2]);
  const m = Math.cbrt(0.2119034982 * c[0] + 0.6806995451 * c[1] + 0.1073969566 * c[2]);
  const s = Math.cbrt(0.0883024619 * c[0] + 0.2817188376 * c[1] + 0.6299787005 * c[2]);
  return [0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s, 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s, 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s];
};
export const fromOklab = (c: Rgb): [number, number, number] => {
  const l = (c[0] + 0.3963377774 * c[1] + 0.2158037573 * c[2]) ** 3;
  const m = (c[0] - 0.1055613458 * c[1] - 0.0638541728 * c[2]) ** 3;
  const s = (c[0] - 0.0894841775 * c[1] - 1.291485548 * c[2]) ** 3;
  return [4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, -0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s];
};
/**
 * Out of the display's gamut by more than GAMUT_SLACK (the OKLab round trip's own error is 1e-8, a float's 1e-6: a colour on
 * the gamut's edge must not count as outside by them; what is within the slack the final clamp takes, 0.03 of a level).
 */
const GAMUT_SLACK = 1e-4;
const outOfGamut = (c: Rgb): boolean => Math.max(c[0], c[1], c[2]) > 1 + GAMUT_SLACK || Math.min(c[0], c[1], c[2]) < -GAMUT_SLACK;

/**
 * THE FAMILY OF ROUND picture-stability 7 (the lead's design after looks 4, 7, 8 and 9; the members 10a to 10d were flown;
 * THE LEAD TOOK 10b, look 11, THE GAME'S since the flip of round 7). What looks 4, 7, 8 and 9 showed together: the brightness is right taken from the BRIGHTEST
 * CHANNEL's shoulder (looks 4 and 7: no wash, no clip); the hue's path must be the eye's (OKLab: looks 7 and 8); and what was
 * still unfound is the SCHEDULE by which saturation is given up - slower than look 4's at the start (a pure red gives up 27 %
 * of its saturation at 1 x sunlit white, 60 % at 2 x, 75 % at 4 x), faster than look 7's (2 % at 1.3 x, 10 % at 2 x: too
 * little, too late for a colour at the gamut's edge to gain any brightness). One form, the schedule its parameter:
 *   - AT AND UNDER THE KNEE (no inset channel over `knee`): look 3 to the bit (the same statements of the shader, nothing else).
 *   - THE BRIGHTNESS: the knee's colour K (the colour scaled until its brightest inset channel stands at the knee, through
 *     look 3 there; display-linear) scaled, ALL THREE CHANNELS BY ONE FACTOR, so that its brightest display channel follows
 *     a shoulder from its value at the knee, with its slope there, toward 1 at infinity: 1 - r (1 + (m - knee) slope /
 *     (power r))^-power, r = 1 - kMax. The slope is look 3's below the knee (a central difference of the knee's colour over
 *     FAMILY_SLOPE_STEP of the knee): the brightest channel is C1 at the knee for every colour. For a grey this is the
 *     member's grey, `familyGrey` (10a's and 10b's are look 4's).
 *   - THE SATURATION: the colour moved toward the achromatic axis ALONG CONSTANT OKLab HUE - its saturation, OKLab chroma over
 *     lightness (which a scale of all three channels leaves alone), is the knee's times 1 - w, its brightest display channel
 *     held at the shoulder's value: a colour at the gamut's edge brightens exactly as it gives up saturation. w is the share
 *     of the knee's saturation given up, a function of the stops the brightest inset channel stands over the knee through
 *     the member's points (`given`): 0 at the knee with no slope (C1), 1 at the last point and beyond, a monotone cubic
 *     between (Fritsch-Carlson's slopes, none at either end; `familyKnots`): every point is met.
 *   - THE HUE: the knee colour's OKLab hue, turned 1 - hueKeep of the way toward the hue the per-channel shoulder gives (each
 *     inset channel through the member's grey shoulder, then AgX's look and outset: look 8's per-channel result), the
 *     shorter way round. Where the turned hue leaves the display's gamut at that saturation, saturation alone is taken
 *     (`fitSteps` halvings; with hueKeep 1 the hue is the knee colour's and the mix stays in the gamut).
 * The meter's rules do not follow the look; the white card of the incident bound stands where it stands (0.93 pre-exposed).
 */
export interface SaturationFamily {
  /** The knee on the largest inset channel, pre-exposed. */
  knee: number;
  /** The shoulder's tail power: 1 - the brightest display channel halves every 1 / power stops far over the knee. */
  power: number;
  /**
   * The saturation given up, the member's points: [m, w], m pre-exposed on the brightest inset channel (times sunlit white),
   * w the share of the knee colour's saturation given up there; both increasing, every m over the knee, the last w 1.
   */
  given: readonly (readonly [number, number])[];
  /** The share of the knee colour's hue kept (1: wholly; 0: the per-channel shoulder's own hue). */
  hueKeep: number;
  /** Halvings of the saturation where a turned hue leaves the gamut. */
  fitSteps: number;
}
/**
 * 10b, THE GAME'S (look 11): look 4's knee (0.7) and shoulder (power 0.4: every grey look 4's - 1, 2, 4, 8, 16 x at 233,
 * 242, 246, 248, 250 of 255; the white card of the incident bound at 0.93 where it stands, 231); 6 % of the saturation given
 * up at 1 x sunlit white, 25 % at 2 x, 55 % at 4 x, 85 % at 8 x, all at 16 x; six tenths of the hue kept. (10a was the same
 * at hueKeep 1; 10c and 10d a knee at 0.8 with a shorter shoulder: not taken - round 7's hand-off has their numbers.)
 */
export const FAMILY_10B: Readonly<SaturationFamily> = { knee: 0.7, power: 0.4, given: [[1, 0.06], [2, 0.25], [4, 0.55], [8, 0.85], [16, 1]], hueKeep: 0.6, fitSteps: 12 };
export const familyOf = (_look: FamilyLook): Readonly<SaturationFamily> => FAMILY_10B;
/** The central difference that gives the knee colour's slope: the colour at the knee times 1 -/+ this. */
export const FAMILY_SLOPE_STEP = 1 / 128;
/** The slope of look 2's grey (`cameraGrey`) at `x`: the line's gain, then the shoulder's. */
const cameraSlope = (x: number): number =>
  x <= CAMERA_SHOULDER_X ? CAMERA_GAIN : CAMERA_GAIN * (1 - Math.min((x - CAMERA_SHOULDER_X) / (CAMERA_WHITE - CAMERA_SHOULDER_X), 1)) ** (CAMERA_SHOULDER_POWER - 1);
/** A member's grey (in look 2's grey terms, before AgX's look and outset): look 2 up to the knee, the shoulder over it, C1 at the knee. */
export const familyGrey = (x: number, s: Readonly<SaturationFamily>): number => {
  if (x <= s.knee) return cameraGrey(x);
  const r = 1 - cameraGrey(s.knee);
  return 1 - r * (1 + ((x - s.knee) * cameraSlope(s.knee)) / (s.power * r)) ** -s.power;
};
/** The schedule's knots: u the stops over the knee, w the saturation given up, d the slopes (per stop). */
export interface FamilyKnots {
  u: readonly number[];
  w: readonly number[];
  d: readonly number[];
}
/** The knots of a member's schedule: (0, 0) at the knee, then its points; Fritsch-Carlson's slopes, none at either end. */
export function familyKnots(s: Readonly<SaturationFamily>): FamilyKnots {
  const u = [0, ...s.given.map(([m]) => Math.log2(m / s.knee))];
  const w = [0, ...s.given.map(([, v]) => v)];
  const h = u.slice(1).map((x, i) => x - u[i]!);
  const delta = h.map((hk, i) => (w[i + 1]! - w[i]!) / hk);
  const d = u.map(() => 0);
  for (let k = 1; k < u.length - 1; k++) {
    if (!(delta[k - 1]! * delta[k]! > 0)) continue;
    const w1 = 2 * h[k]! + h[k - 1]!;
    const w2 = h[k]! + 2 * h[k - 1]!;
    d[k] = (w1 + w2) / (w1 / delta[k - 1]! + w2 / delta[k]!);
  }
  return { u, w, d };
}
/** The cubic Hermite between two knots. */
const hermite = (x: number, u0: number, h: number, w0: number, w1: number, d0: number, d1: number): number => {
  const t = (x - u0) / h;
  const t2 = t * t;
  const t3 = t2 * t;
  return (2 * t3 - 3 * t2 + 1) * w0 + (t3 - 2 * t2 + t) * h * d0 + (3 * t2 - 2 * t3) * w1 + (t3 - t2) * h * d1;
};
/** The share of the knee colour's saturation a member gives up at `m` pre-exposed on the brightest inset channel. */
export function familyWeight(m: number, s: Readonly<SaturationFamily>): number {
  const { u, w, d } = familyKnots(s);
  const x = Math.log2(m / s.knee);
  if (!(x > 0)) return 0;
  for (let k = 0; k < u.length - 1; k++) if (x < u[k + 1]!) return hermite(x, u[k]!, u[k + 1]! - u[k]!, w[k]!, w[k + 1]!, d[k]!, d[k + 1]!);
  return 1;
}

/** AgX with the pass's look: pre-exposed scene-linear sRGB -> display-linear sRGB (before the OETF). */
export function agxDisplayLinear(c: Rgb, look: Look = DEFAULT_LOOK): [number, number, number] {
  if (isHueShoulderLook(look)) return agxHueShoulder(c, HUE_SHOULDER);
  if (isFamilyLook(look)) return agxFamily(c, familyOf(look));
  return agxLook(c, look);
}

/** Round 7's family: look 3 while no inset channel is over the knee; above, the brightest channel's shoulder and the schedule. */
export function agxFamily(c: Rgb, s: Readonly<SaturationFamily>): [number, number, number] {
  const lin0 = mul(AGX_INSET, [Math.max(c[0], 0), Math.max(c[1], 0), Math.max(c[2], 0)]);
  const m = Math.max(lin0[0], lin0[1], lin0[2]);
  if (m <= s.knee) return agxLook(c, 3);
  // The brightness: the knee's colour, its brightest display channel on a shoulder from its value and slope at the knee.
  const at = (k: number): [number, number, number] => agxLookAndOutset(lin0.map((x) => channelCurve(x * (k / m), 2)));
  const top = (v: readonly number[]): number => Math.max(v[0]!, v[1]!, v[2]!);
  const k = at(s.knee);
  const kMax = top(k);
  const slope = Math.max(top(at(s.knee * (1 + FAMILY_SLOPE_STEP))) - top(at(s.knee * (1 - FAMILY_SLOPE_STEP))), 0) / (2 * FAMILY_SLOPE_STEP * s.knee);
  const r = 1 - kMax;
  const b = r > 0 ? 1 - r * (1 + ((m - s.knee) * slope) / (s.power * r)) ** -s.power : 1;
  // The saturation: the knee's times 1 - w.
  const lk = toOklab(k);
  const sat = (Math.hypot(lk[1], lk[2]) / Math.max(lk[0], 1e-6)) * (1 - familyWeight(m, s));
  if (!(sat > 1e-7)) return [b, b, b];
  // The hue: the knee's, turned 1 - hueKeep of the way toward the per-channel shoulder's.
  let h = Math.atan2(lk[2], lk[1]);
  if (s.hueKeep < 1) {
    const p = agxLookAndOutset(lin0.map((x) => (x <= s.knee ? channelCurve(x, 2) : Math.max(familyGrey(x, s), 0) ** (1 / AGX_GREY_POWER))));
    const lp = toOklab(p);
    if (Math.hypot(lp[1], lp[2]) > 1e-6) {
      let d = Math.atan2(lp[2], lp[1]) - h;
      if (d > Math.PI) d -= 2 * Math.PI;
      else if (d < -Math.PI) d += 2 * Math.PI;
      h += d * (1 - s.hueKeep);
    }
  }
  // The colour of that hue and saturation with its brightest channel at b; saturation alone taken where it leaves the gamut.
  const shown = (f: number): [number, number, number] => {
    const o = fromOklab([1, f * sat * Math.cos(h), f * sat * Math.sin(h)]);
    const t = b / top(o);
    return [o[0] * t, o[1] * t, o[2] * t];
  };
  let o = shown(1);
  if (outOfGamut(o)) {
    let lo = 0;
    let hi = 1;
    for (let i = 0; i < s.fitSteps; i++) {
      const mid = 0.5 * (lo + hi);
      if (outOfGamut(shown(mid))) hi = mid;
      else lo = mid;
    }
    o = shown(lo);
  }
  return o.map((x) => Math.min(Math.max(x, 0), 1)) as [number, number, number];
}

/** The looks of the hue-true shoulder: look 3 while the brightest inset channel is at or under the knee, the shoulder above. */
function agxHueShoulder(c: Rgb, s: HueShoulder): [number, number, number] {
  const lin0 = mul(AGX_INSET, [Math.max(c[0], 0), Math.max(c[1], 0), Math.max(c[2], 0)]);
  const m = Math.max(lin0[0], lin0[1], lin0[2]);
  if (m <= s.knee) return agxLook(c, 3);
  const dKnee = cameraGrey(s.knee);
  const d = hueShoulderGrey(m, s);
  const lift = d / dKnee;
  const w = ((d - dKnee) / (1 - dKnee)) ** s.desaturate;
  const p = lin0.map((x) => {
    const atKnee = Math.max(channelCurve(x * (s.knee / m), 2), 0) ** AGX_GREY_POWER * lift;
    return (atKnee + (d - atKnee) * w) ** (1 / AGX_GREY_POWER);
  }) as [number, number, number];
  return agxLookAndOutset(p);
}

/** The punchy look and the outset of AgX on the curve's values, clamped and to display-linear. */
function agxLookAndOutset(v: readonly number[]): [number, number, number] {
  let p = v.map((x) => Math.max(x, 0) ** 1.12) as [number, number, number];
  const lp = luma(p);
  p = mul(AGX_OUTSET, [lp + 1.15 * (p[0] - lp), lp + 1.15 * (p[1] - lp), lp + 1.15 * (p[2] - lp)]);
  return p.map((x) => Math.min(Math.max(x, 0), 1) ** 2.2) as [number, number, number];
}

/** Looks 1 to 3. */
function agxLook(c: Rgb, look: 1 | 2 | 3): [number, number, number] {
  const lin0 = mul(AGX_INSET, [Math.max(c[0], 0), Math.max(c[1], 0), Math.max(c[2], 0)]);
  let p: [number, number, number];
  if (look === 3) {
    const s = LONG_SHOULDER;
    const m = Math.max(lin0[0], lin0[1], lin0[2]);
    // Every channel through the long shoulder by itself (look 2's expression with the curve extended) ...
    p = lin0.map((x) => {
      const present = agxCurve(x);
      return present + (Math.max(longShoulderGrey(x, s), 0) ** (1 / AGX_GREY_POWER) - present) * cameraMix(x);
    }) as [number, number, number];
    // ... and above the knee a share of the colour held on its hue.
    if (m > s.knee) {
      const tm = Math.min(Math.log2(m / s.knee) / Math.log2(s.white / s.knee), 1);
      const dm = longShoulderGrey(m, s);
      const lift = dm / cameraGrey(s.knee);
      const white = tm ** s.desaturate;
      p = p.map((x, i) => {
        const g = Math.max(channelCurve(lin0[i]! * (s.knee / m), 2), 0) ** AGX_GREY_POWER * lift;
        return x + ((g + (dm - g) * white) ** (1 / AGX_GREY_POWER) - x) * s.hue;
      }) as [number, number, number];
    }
  } else {
    p = lin0.map((x) => channelCurve(x, look)) as [number, number, number];
  }
  return agxLookAndOutset(p);
}

/**
 * The toe of the display transform. From TOE_START_STOPS under mid-grey upwards the
 * image is AgX alone. From TOE_FULL_STOPS downwards the display follows the scene: display-linear =
 * TOE_GAIN x scene-linear, applied to the colour as a whole, so a dim colour keeps its hue and a smooth
 * falloff never meets black at a visible slope (the sigmoid's foot falls 26 times while the scene falls 5.7
 * times between 3.5 and 6 stops under mid-grey, and it does so per channel: a warm grey turns rust-brown
 * as it dims). Between the two, by the scene's luminance, a smoothstep in stops. TOE_GAIN is what AgX gives
 * a grey in the middle of that span, so the two branches cross there and the blend stays monotonic.
 *
 * The span is five stops wide. AgX's log-log slope at the join is 1.5 to 1.9 and
 * the toe's is 1: joined over one stop (-3 to -4, as first built) the display contrast of every smooth
 * gradient fell by 40 % within half a stop, always at the same display level (21 -> 16.5 of 255), and a
 * glare, a terminator or a twilight sky that crossed that level showed a contour there. Over five stops the
 * slope changes by 0.12 per quarter stop at most. The middle of the span, and with it TOE_GAIN and the
 * toe's line, are where they were (-3.5 stops); a grey moves by 1.8 of 255 at most.
 */
export const TOE_START_STOPS = -1;
export const TOE_FULL_STOPS = -6;
const TOE_MID_GREY = 0.18;
const toeJoin = TOE_MID_GREY * 2 ** (0.5 * (TOE_START_STOPS + TOE_FULL_STOPS));
export const TOE_GAIN = agxDisplayLinear([toeJoin, toeJoin, toeJoin], 1)[1] / toeJoin;

/** The whole display transform of the tonemap pass: pre-exposed scene-linear sRGB -> display-linear sRGB. */
export function displayLinear(c: Rgb, look: Look = DEFAULT_LOOK): [number, number, number] {
  const p: Rgb = [Math.max(c[0], 0), Math.max(c[1], 0), Math.max(c[2], 0)];
  const a = agxDisplayLinear(p, look);
  const stops = Math.log2(Math.max(luma(p), 1e-10) / TOE_MID_GREY);
  const t = Math.min(Math.max((stops - TOE_FULL_STOPS) / (TOE_START_STOPS - TOE_FULL_STOPS), 0), 1);
  const w = 1 - t * t * (3 - 2 * t);
  return [a[0] + (TOE_GAIN * p[0] - a[0]) * w, a[1] + (TOE_GAIN * p[1] - a[1]) * w, a[2] + (TOE_GAIN * p[2] - a[2]) * w];
}

/** sRGB OETF of one channel, 0..1. */
export const srgbEncode = (x: number): number => (x <= 0.0031308 ? x * 12.92 : 1.055 * x ** (1 / 2.4) - 0.055);

/** Bindings of the scrim's levels in group 1: SCRIM_LEVEL_BINDING + i for scrim level i. */
const SCRIM_LEVEL_BINDING = 4;
const scrimLevels = Array.from({ length: SCRIM_LEVELS }, (_, i) => i);

// The shader text in pieces: the pass without the scrim is the pieces that are not the scrim's, in order.
const WGSL_HEAD = /* wgsl */ `
#include "frame"
#include "fullscreen"
struct TonemapUniforms {
  // x = bloom mix (fraction of energy), y = RCAS sharpness (0 = off, 1 = maximum), z = dither amplitude in LSB, w = unused
  params: vec4f,
}
@group(1) @binding(0) var<uniform> tm: TonemapUniforms;
@group(1) @binding(1) var sceneTex: texture_2d<f32>;
@group(1) @binding(2) var bloomTex: texture_2d<f32>;
`;
const WGSL_SCRIM_BINDINGS = /* wgsl */ `// The UI scrim ('ui.scrimRects', layout in the render contract): rect = x0, y0, x1, y1 in device pixels of the
// canvas (origin top-left); look = corner radius (px), blur 0..1, dim 0..1, opacity 0..1.
struct ScrimRect { rect: vec4f, look: vec4f }
struct ScrimUniforms {
  header: vec4f,   // x = rectangles in use
  rects: array<ScrimRect, ${UI_SCRIM_SLOTS}>,
}
@group(1) @binding(3) var<uniform> scrim: ScrimUniforms;
${scrimLevels.map((i) => `@group(1) @binding(${SCRIM_LEVEL_BINDING + i}) var scrimLevel${i}: texture_2d<f32>;`).join('\n')}
`;
const WGSL_DISPLAY = /* wgsl */ `
fn agxContrast(x: vec3f) -> vec3f {
  let x2 = x * x;
  let x4 = x2 * x2;
  return 15.5 * x4 * x2 - 40.14 * x4 * x + 31.96 * x4 - 6.868 * x2 * x + 0.4298 * x2 + 0.1191 * x - 0.00232;
}
/// AgX (Troy Sobotka; Wrensch's minimal fit): scene-linear sRGB -> display-linear sRGB.
fn agx(c: vec3f) -> vec3f {
  let inset = mat3x3f(0.842479062253094, 0.0423282422610123, 0.0423756549057051,
                      0.0784335999999992, 0.878468636469772, 0.0784336,
                      0.0792237451477643, 0.0791661274605434, 0.879142973793104);
  let outset = mat3x3f(1.19687900512017, -0.0528968517574562, -0.0529716355144438,
                       -0.0980208811401368, 1.15190312990417, -0.0980434501171241,
                       -0.0990297440797205, -0.0989611768448433, 1.15107367264116);
  let minEv = -12.47393;
  let maxEv = 4.026069;
  var v = inset * max(c, vec3f(0.0));
  v = (clamp(log2(max(v, vec3f(1e-10))), vec3f(minEv), vec3f(maxEv)) - minEv) / (maxEv - minEv);
  v = agxContrast(v);
  // Mild punchy look: a little more contrast and saturation than the base rendering.
  v = pow(max(v, vec3f(0.0)), vec3f(1.12));
  let l = dot(v, vec3f(0.2126, 0.7152, 0.0722));
  v = vec3f(l) + 1.15 * (v - vec3f(l));
  v = outset * v;
  return pow(clamp(v, vec3f(0.0), vec3f(1.0)), vec3f(2.2));
}
/// AgX from ${-TOE_START_STOPS} stops under mid-grey upwards; from ${-TOE_FULL_STOPS} stops under it downwards the display follows the
/// scene (one gain on the whole colour: hue kept, no foot); a smoothstep in stops of scene luminance between.
fn displayTransform(c: vec3f) -> vec3f {
  let p = max(c, vec3f(0.0));
  let a = agx(p);
  let stops = log2(max(dot(p, vec3f(0.2126, 0.7152, 0.0722)), 1e-10) / ${TOE_MID_GREY});
  let w = 1.0 - smoothstep(${TOE_FULL_STOPS.toFixed(1)}, ${TOE_START_STOPS.toFixed(1)}, stops);
  return mix(a, ${TOE_GAIN.toFixed(9)} * p, w);
}
fn srgbOetf(c: vec3f) -> vec3f {
  return select(1.055 * pow(c, vec3f(1.0 / 2.4)) - 0.055, c * 12.92, c <= vec3f(0.0031308));
}
fn compress(c: vec3f) -> vec3f { return c / (1.0 + max(c.r, max(c.g, c.b))); }
fn expand(c: vec3f) -> vec3f { return c / max(1.0 - max(c.r, max(c.g, c.b)), 1e-4); }
`;
const WGSL_SCRIM_FUNCTIONS = /* wgsl */ `
/// One level of the bloom's down chain at 'uv' through a four-tap tent (half a texel each way): the texel
/// grid of a level a few dozen texels across does not show in the backdrop.
fn scrimTent(level: texture_2d<f32>, uv: vec2f) -> vec3f {
  let o = 0.5 / vec2f(textureDimensions(level));
  return 0.25 * (textureSampleLevel(level, linearClamp, uv + vec2f(-o.x, -o.y), 0.0).rgb + textureSampleLevel(level, linearClamp, uv + vec2f(o.x, -o.y), 0.0).rgb
    + textureSampleLevel(level, linearClamp, uv + vec2f(-o.x, o.y), 0.0).rgb + textureSampleLevel(level, linearClamp, uv + vec2f(o.x, o.y), 0.0).rgb);
}
fn scrimTap(level: i32, uv: vec2f) -> vec3f {
  switch level {
${scrimLevels.slice(0, -1).map((i) => `    case ${i} { return scrimTent(scrimLevel${i}, uv); }`).join('\n')}
    default { return scrimTent(scrimLevel${SCRIM_LEVELS - 1}, uv); }
  }
}
/// The scene blurred as wide as 'blur' asks (0 = the finest scrim level, 1 = the widest level of the bloom
/// chain): the two nearest levels, mixed.
fn scrimBackdrop(uv: vec2f, blur: f32) -> vec3f {
  let l = clamp(blur, 0.0, 1.0) * ${(SCRIM_LEVELS - 1).toFixed(1)};
  let lo = min(i32(l), ${SCRIM_LEVELS - 1});
  let f = l - f32(lo);
  let a = scrimTap(lo, uv);
  if (f <= 0.0) { return a; }
  return mix(a, scrimTap(min(lo + 1, ${SCRIM_LEVELS - 1}), uv), f);
}
/// Share of the pixel centred at 'px' that a rectangle's scrim covers (scrim.ts scrimCoverage): one inside,
/// a one-pixel ramp across the edge of the rounded rectangle.
fn scrimCover(r: ScrimRect, px: vec2f) -> f32 {
  let half = 0.5 * (r.rect.zw - r.rect.xy);
  // A rectangle without an area covers nothing (not a hairline along its edge).
  if (min(half.x, half.y) <= 0.0) { return 0.0; }
  let radius = min(max(r.look.x, 0.0), min(half.x, half.y));
  let q = abs(px - 0.5 * (r.rect.xy + r.rect.zw)) - half + vec2f(radius);
  let sd = length(max(q, vec2f(0.0))) + min(max(q.x, q.y), 0.0) - radius;
  return clamp(0.5 - sd, 0.0, 1.0);
}
`;
const WGSL_FS_HEAD = /* wgsl */ `
@fragment fn fs(in: FullscreenOut) -> @location(0) vec4f {
  let size = vec2i(textureDimensions(sceneTex));
  let ip = clamp(vec2i(in.uv * vec2f(size)), vec2i(0), size - 1);
  var c = textureLoad(sceneTex, ip, 0).rgb;
  if (tm.params.y > 0.0) {
    // RCAS (FSR 1) on a reversibly compressed signal.
    let e = compress(c);
    let b = compress(textureLoad(sceneTex, clamp(ip + vec2i(0, -1), vec2i(0), size - 1), 0).rgb);
    let d = compress(textureLoad(sceneTex, clamp(ip + vec2i(-1, 0), vec2i(0), size - 1), 0).rgb);
    let f = compress(textureLoad(sceneTex, clamp(ip + vec2i(1, 0), vec2i(0), size - 1), 0).rgb);
    let h = compress(textureLoad(sceneTex, clamp(ip + vec2i(0, 1), vec2i(0), size - 1), 0).rgb);
    let mn = min(min(b, d), min(f, h));
    let mx = max(max(b, d), max(f, h));
    let hitMin = mn / max(4.0 * mx, vec3f(1e-5));
    let hitMax = (vec3f(1.0) - mx) / min(4.0 * mn - 4.0, vec3f(-1e-5));
    let lobeRgb = max(-hitMin, hitMax);
    // A pixel that stands out of all four of its neighbours is noise as often as detail: it is sharpened half as much (RCAS's
    // own noise term), or what is left of a flicker would be drawn two or three times as strong. Not in a picture drawn at
    // half the size, which needs all of it.
    let lb = luminance(b); let ld = luminance(d); let lf = luminance(f); let lh = luminance(h); let le = luminance(e);
    let spread = max(max(max(lb, ld), max(lf, lh)), le) - min(min(min(lb, ld), min(lf, lh)), le);
    let noise = saturate(abs(0.25 * (lb + ld + lf + lh) - le) / max(spread, 1e-6)) * smoothstep(0.5, 0.7, frame.renderSize.x / frame.displaySize.x);
    let lobe = max(-0.1875, min(max(lobeRgb.r, max(lobeRgb.g, lobeRgb.b)), 0.0)) * tm.params.y * (1.0 - 0.5 * noise);
    c = expand(clamp((lobe * (b + d + f + h) + e) / (4.0 * lobe + 1.0), vec3f(0.0), vec3f(0.9999)));
  }
  let bloom = textureSampleLevel(bloomTex, linearClamp, in.uv, 0.0).rgb;
  c = mix(c, bloom, tm.params.x);
`;
const WGSL_SCRIM_STEP = /* wgsl */ `  // The UI scrim: scene-linear, before the display transform, so a panel's backdrop is toned like the scene.
  let scrimCount = min(u32(scrim.header.x), ${UI_SCRIM_SLOTS}u);
  if (scrimCount > 0u) {
    for (var i = 0u; i < scrimCount; i++) {
      let r = scrim.rects[i];
      let cover = scrimCover(r, in.position.xy) * clamp(r.look.w, 0.0, 1.0);
      if (cover > 0.0) {
        c = mix(c, scrimBackdrop(in.uv, r.look.y) * clamp(r.look.z, 0.0, 1.0), cover);
      }
    }
  }
`;
const WGSL_FS_TAIL = /* wgsl */ `  var o = srgbOetf(displayTransform(c));
  let n = blueNoise(vec2u(in.position.xy));
  o += vec3f((n.x + n.y - 1.0) * tm.params.z / 255.0);
  return vec4f(o, 1.0);
}
`;

/**
 * The pass with its scrim step, in one shader. The tonemap pass draws it inside the scissors of the published
 * rectangles.
 */
export const TONEMAP_WGSL = WGSL_HEAD + WGSL_SCRIM_BINDINGS + WGSL_DISPLAY + WGSL_SCRIM_FUNCTIONS + WGSL_FS_HEAD + WGSL_SCRIM_STEP + WGSL_FS_TAIL;

/**
 * The pass without the scrim: no scrim binding, no scrim function, no scrim branch. It is TONEMAP_WGSL
 * without its scrim pieces: RCAS, the bloom mix, the display transform, the OETF and the dither, the same
 * statements in the same order.
 */
export const TONEMAP_BASE_WGSL = WGSL_HEAD + WGSL_DISPLAY + WGSL_FS_HEAD + WGSL_FS_TAIL;

/**
 * A text of the pass under a look: the three lines of `agx` that apply its curve replaced by the camera curve
 * (look 2) or by the camera curve with the long shoulder (look 3, which also adds a function before `agx`).
 * With look 1 the text is returned as it is. Throws if the lines are not there (a unit test holds it).
 */
function withLook(text: string, look: Look): string {
  if (look === 1) return text;
  const from = `  var v = inset * max(c, vec3f(0.0));
  v = (clamp(log2(max(v, vec3f(1e-10))), vec3f(minEv), vec3f(maxEv)) - minEv) / (maxEv - minEv);
  v = agxContrast(v);
`;
  const to = `  let lin = inset * max(c, vec3f(0.0));
  var v = (clamp(log2(max(lin, vec3f(1e-10))), vec3f(minEv), vec3f(maxEv)) - minEv) / (maxEv - minEv);
  v = agxContrast(v);
  // The camera curve above mid-grey (look 2; tonemap.ts, CAMERA_*): the scene's own line up to the shoulder,
  // white at CAMERA_WHITE, mixed with the present curve over the stop under mid-grey, per channel.
  let camU = clamp((lin - vec3f(${CAMERA_SHOULDER_X.toFixed(9)})) / ${(CAMERA_WHITE - CAMERA_SHOULDER_X).toFixed(9)}, vec3f(0.0), vec3f(1.0));
  let camGrey = select(vec3f(1.0) - ${(1 - CAMERA_SHOULDER_FROM).toFixed(9)} * pow(vec3f(1.0) - camU, vec3f(${CAMERA_SHOULDER_POWER.toFixed(9)})), ${CAMERA_GAIN.toFixed(9)} * lin, lin <= vec3f(${CAMERA_SHOULDER_X.toFixed(9)}));
  let camMix = smoothstep(vec3f(${CAMERA_BLEND_FROM.toFixed(1)}), vec3f(${CAMERA_BLEND_TO.toFixed(1)}), log2(max(lin, vec3f(1e-10)) / 0.18));
  v = mix(v, pow(max(camGrey, vec3f(0.0)), vec3f(${(1 / AGX_GREY_POWER).toFixed(9)})), camMix);
`;
  if (text.split(from).length !== 2) throw new Error('tonemap: the lines of agx() that look 2 replaces are not in the shader text');
  if (look === 2) return text.replace(from, to);
  // Look 3 (LONG_SHOULDER): look 2's lines with the curve of each channel extended above the knee (a channel
  // at or under it selects look 2's own value), and above the knee a share of the colour held on its hue.
  const s = LONG_SHOULDER;
  const f = (x: number): string => x.toFixed(9);
  const span = Math.log2(s.white / s.knee);
  const rest = 1 - cameraGrey(s.knee);
  const held = `  let camM = max(lin.r, max(lin.g, lin.b));
  if (camM > ${f(s.knee)}) {
    // A share of the colour held on its hue: look 2's value at the knee's brightness, lifted along the shoulder and towards white.
    let camTm = clamp(log2(camM / ${f(s.knee)}) / ${f(span)}, 0.0, 1.0);
    let camDm = 1.0 - ${f(rest)} * pow(1.0 - camTm, ${f(s.power)});
    let camAtKnee = camLook2(lin * (${f(s.knee)} / camM));
    let camLifted = pow(mix(pow(max(camAtKnee, vec3f(0.0)), vec3f(${f(AGX_GREY_POWER)})) * (camDm / ${f(1 - rest)}), vec3f(camDm), pow(camTm, ${f(s.desaturate)})), vec3f(${f(1 / AGX_GREY_POWER)}));
    v = mix(v, camLifted, ${f(s.hue)});
  }
`;
  // (Look 3 runs look 2's lines a second time, on the colour at the knee: as a function of their own.)
  const helper = `/// Look 2's value of a colour on the inset primaries, before the look and the outset (tonemap.ts, look 3).
fn camLook2(lin: vec3f) -> vec3f {
  var v = (clamp(log2(max(lin, vec3f(1e-10))), vec3f(${AGX_MIN_EV}), vec3f(${AGX_MAX_EV})) - (${AGX_MIN_EV})) / (${AGX_MAX_EV} - (${AGX_MIN_EV}));
  v = agxContrast(v);
  let camU = clamp((lin - vec3f(${f(CAMERA_SHOULDER_X)})) / ${f(CAMERA_WHITE - CAMERA_SHOULDER_X)}, vec3f(0.0), vec3f(1.0));
  let camGrey = select(vec3f(1.0) - ${f(1 - CAMERA_SHOULDER_FROM)} * pow(vec3f(1.0) - camU, vec3f(${f(CAMERA_SHOULDER_POWER)})), ${f(CAMERA_GAIN)} * lin, lin <= vec3f(${f(CAMERA_SHOULDER_X)}));
  let camMix = smoothstep(vec3f(${CAMERA_BLEND_FROM.toFixed(1)}), vec3f(${CAMERA_BLEND_TO.toFixed(1)}), log2(max(lin, vec3f(1e-10)) / 0.18));
  return mix(v, pow(max(camGrey, vec3f(0.0)), vec3f(${f(1 / AGX_GREY_POWER)})), camMix);
}
`;
  const agxHead = '/// AgX (Troy Sobotka';
  if (text.split(agxHead).length !== 2) throw new Error('tonemap: the head of agx() is not in the shader text once');
  const toPer = `  let lin = inset * max(c, vec3f(0.0));
  var v = (clamp(log2(max(lin, vec3f(1e-10))), vec3f(minEv), vec3f(maxEv)) - minEv) / (maxEv - minEv);
  v = agxContrast(v);
  let camU = clamp((lin - vec3f(${f(CAMERA_SHOULDER_X)})) / ${f(CAMERA_WHITE - CAMERA_SHOULDER_X)}, vec3f(0.0), vec3f(1.0));
  let camGrey2 = select(vec3f(1.0) - ${f(1 - CAMERA_SHOULDER_FROM)} * pow(vec3f(1.0) - camU, vec3f(${f(CAMERA_SHOULDER_POWER)})), ${f(CAMERA_GAIN)} * lin, lin <= vec3f(${f(CAMERA_SHOULDER_X)}));
  // The long shoulder per channel (tonemap.ts, LONG_SHOULDER): above the knee each channel's own way to white at ${s.white}.
  let camT = clamp(log2(max(lin, vec3f(${f(s.knee)})) / ${f(s.knee)}) / ${f(span)}, vec3f(0.0), vec3f(1.0));
  let camGrey = select(vec3f(1.0) - ${f(rest)} * pow(vec3f(1.0) - camT, vec3f(${f(s.power)})), camGrey2, lin <= vec3f(${f(s.knee)}));
  let camMix = smoothstep(vec3f(${CAMERA_BLEND_FROM.toFixed(1)}), vec3f(${CAMERA_BLEND_TO.toFixed(1)}), log2(max(lin, vec3f(1e-10)) / 0.18));
  v = mix(v, pow(max(camGrey, vec3f(0.0)), vec3f(${f(1 / AGX_GREY_POWER)})), camMix);
${held}`;
  if (look === 3) return text.replace(from, toPer).replace(agxHead, helper + agxHead);
  // AgX's tail and OKLab, for looks 7, 8 and 9 (the text look 7 was flown with).
  const oklabHelpers = `/// AgX's punchy look and outset on the curve's values, to display-linear (the tail of agx(); tonemap.ts, look 7).
fn agxTail(c: vec3f) -> vec3f {
  let outset = mat3x3f(1.19687900512017, -0.0528968517574562, -0.0529716355144438,
                       -0.0980208811401368, 1.15190312990417, -0.0980434501171241,
                       -0.0990297440797205, -0.0989611768448433, 1.15107367264116);
  var v = pow(max(c, vec3f(0.0)), vec3f(1.12));
  let l = dot(v, vec3f(0.2126, 0.7152, 0.0722));
  v = vec3f(l) + 1.15 * (v - vec3f(l));
  v = outset * v;
  return pow(clamp(v, vec3f(0.0), vec3f(1.0)), vec3f(2.2));
}
/// OKLab (Ottosson) of display-linear sRGB, and back.
fn toOklab(c: vec3f) -> vec3f {
  let lms = pow(max(mat3x3f(0.4122214708, 0.2119034982, 0.0883024619, 0.5363325363, 0.6806995451, 0.2817188376, 0.0514459929, 0.1073969566, 0.6299787005) * c, vec3f(0.0)), vec3f(1.0 / 3.0));
  return mat3x3f(0.2104542553, 1.9779984951, 0.0259040371, 0.793617785, -2.428592205, 0.7827717662, -0.0040720468, 0.4505937099, -0.808675766) * lms;
}
fn fromOklab(c: vec3f) -> vec3f {
  let lms = mat3x3f(1.0, 1.0, 1.0, 0.3963377774, -0.1055613458, -0.0894841775, 0.2158037573, -0.0638541728, -1.291485548) * c;
  return mat3x3f(4.0767416621, -1.2684380046, -0.0041960863, -3.3077115913, 2.6097574011, -0.7034186147, 0.2309699292, -0.3413193965, 1.707614701) * (lms * lms * lms);
}
fn outOfGamut(c: vec3f) -> bool { return max(c.r, max(c.g, c.b)) > ${1 + GAMUT_SLACK} || min(c.r, min(c.g, c.b)) < ${-GAMUT_SLACK}; }
`;
  if (isFamilyLook(look)) {
    // Round 7's family (SaturationFamily): look 3's statements as they are, then, over the member's knee only, the brightest
    // channel's shoulder and the saturation's schedule along OKLab's hue, display-linear: agx() returns it.
    const q = familyOf(look);
    const kn = familyKnots(q);
    const rg = 1 - cameraGrey(q.knee);
    const segments = kn.u
      .slice(0, -1)
      .map((u0, k) => `  if (u < ${f(kn.u[k + 1]!)}) { return familyHermite(u, ${f(u0)}, ${f(kn.u[k + 1]! - u0)}, ${f(kn.w[k]!)}, ${f(kn.w[k + 1]!)}, ${f(kn.d[k]!)}, ${f(kn.d[k + 1]!)}); }`)
      .join('\n');
    const turn =
      q.hueKeep < 1
        ? `  // The hue turned ${f(1 - q.hueKeep)} of the way toward the per-channel shoulder's (each inset channel on the member's grey shoulder).
  let dGrey = vec3f(1.0) - ${f(rg)} * pow(vec3f(1.0) + max(lin - vec3f(${f(q.knee)}), vec3f(0.0)) * ${f(cameraSlope(q.knee) / (q.power * rg))}, vec3f(${f(-q.power)}));
  let lp = toOklab(agxTail(select(camLook2(lin), pow(max(dGrey, vec3f(0.0)), vec3f(${f(1 / AGX_GREY_POWER)})), lin > vec3f(${f(q.knee)}))));
  if (length(lp.yz) > 1e-6) {
    var dh = atan2(lp.z, lp.y) - h;
    if (dh > 3.141592654) { dh -= 6.283185307; } else if (dh < -3.141592654) { dh += 6.283185307; }
    h += dh * ${f(1 - q.hueKeep)};
  }
`
        : '';
    const familyBlock = `  if (camM > ${f(q.knee)}) {
    // Round 7's family, member 10b (tonemap.ts, SaturationFamily): the brightest channel's shoulder, the saturation's schedule.
    return familyForm(lin, camM);
  }
`;
    const familyHelpers = `${oklabHelpers}/// The cubic Hermite between two knots of the saturation's schedule (tonemap.ts, familyWeight).
fn familyHermite(u: f32, u0: f32, h: f32, w0: f32, w1: f32, d0: f32, d1: f32) -> f32 {
  let t = (u - u0) / h;
  let t2 = t * t;
  let t3 = t2 * t;
  return (2.0 * t3 - 3.0 * t2 + 1.0) * w0 + (t3 - 2.0 * t2 + t) * h * d0 + (3.0 * t2 - 2.0 * t3) * w1 + (t3 - t2) * h * d1;
}
/// The share of the knee colour's saturation given up 'u' stops over the knee (member 10b): a monotone cubic through its points.
fn familyWeight(u: f32) -> f32 {
  if (u <= 0.0) { return 0.0; }
${segments}
  return 1.0;
}
fn familyTop(c: vec3f) -> f32 { return max(c.r, max(c.g, c.b)); }
/// Round 7's family over the knee (tonemap.ts, member 10b), display-linear: 'lin' on the inset primaries, 'm' its largest.
fn familyForm(lin: vec3f, m: f32) -> vec3f {
  // The brightness: the knee's colour, all three channels by one factor, its brightest display channel on a shoulder from
  // its value and its slope at the knee (a central difference of look 3 there) toward 1.
  let k = agxTail(camLook2(lin * (${f(q.knee)} / m)));
  let kMax = familyTop(k);
  let slope = max(familyTop(agxTail(camLook2(lin * (${f(q.knee * (1 + FAMILY_SLOPE_STEP))} / m)))) - familyTop(agxTail(camLook2(lin * (${f(q.knee * (1 - FAMILY_SLOPE_STEP))} / m)))), 0.0) / ${f(2 * FAMILY_SLOPE_STEP * q.knee)};
  let r = 1.0 - kMax;
  var b = 1.0;
  if (r > 0.0) {
    b = 1.0 - r * pow(1.0 + (m - ${f(q.knee)}) * slope / (${f(q.power)} * r), ${f(-q.power)});
  }
  // The saturation (OKLab chroma over lightness): the knee's, less the share the schedule gives up.
  let lk = toOklab(k);
  let sat = length(lk.yz) / max(lk.x, 1e-6) * (1.0 - familyWeight(log2(m / ${f(q.knee)})));
  if (sat <= 1e-7) { return vec3f(b); }
  var h = atan2(lk.z, lk.y);
${turn}  // That hue and saturation with the brightest channel at b; saturation alone taken where it leaves the gamut.
  let ab = sat * vec2f(cos(h), sin(h));
  let c = fromOklab(vec3f(1.0, ab));
  var o = c * (b / familyTop(c));
  if (outOfGamut(o)) {
    var lo = 0.0;
    var hi = 1.0;
    for (var i = 0; i < ${q.fitSteps}; i++) {
      let mid = 0.5 * (lo + hi);
      let cm = fromOklab(vec3f(1.0, ab * mid));
      if (outOfGamut(cm * (b / familyTop(cm)))) { hi = mid; } else { lo = mid; }
    }
    let cl = fromOklab(vec3f(1.0, ab * lo));
    o = cl * (b / familyTop(cl));
  }
  return clamp(o, vec3f(0.0), vec3f(1.0));
}
`;
    return text.replace(from, toPer + familyBlock).replace(agxHead, helper + familyHelpers + agxHead);
  }
  // Look 4 (HUE_SHOULDER): look 3's statements as they are, then, over the knee only, the hue-true shoulder in place
  // of what they gave: the colour at the knee lifted along its ray and mixed towards the grey of the shoulder.
  const h = HUE_SHOULDER;
  const r = 1 - cameraGrey(h.knee);
  const hueTrue = `  if (camM > ${f(h.knee)}) {
    // The hue-true shoulder (tonemap.ts, HUE_SHOULDER): the brightest channel's grey, C1 with look 2's line at the knee, white only at infinity.
    let hsD = 1.0 - ${f(r)} * pow(1.0 + (camM - ${f(h.knee)}) * ${f(CAMERA_GAIN / (h.power * r))}, ${f(-h.power)});
    let hsAtKnee = pow(max(camLook2(lin * (${f(h.knee)} / camM)), vec3f(0.0)), vec3f(${f(AGX_GREY_POWER)})) * (hsD / ${f(1 - r)});
    let hsW = pow(max(hsD - ${f(1 - r)}, 0.0) / ${f(r)}, ${f(h.desaturate)});
    v = pow(max(mix(hsAtKnee, vec3f(hsD), hsW), vec3f(0.0)), vec3f(${f(1 / AGX_GREY_POWER)}));
  }
`;
  return text.replace(from, toPer + hueTrue).replace(agxHead, helper + agxHead);
}

/**
 * The pass's shader with its scrim step under a look: look 1 is TONEMAP_WGSL itself, look 2 the camera
 * curve, look 3 the camera curve with the long shoulder, look 4 (the game's) look 3 with the hue-true shoulder.
 */
export function tonemapWgsl(look: Look): string {
  return withLook(TONEMAP_WGSL, look);
}

/** The pass's shader without the scrim under a look: look 1 is TONEMAP_BASE_WGSL itself. */
export function tonemapBaseWgsl(look: Look): string {
  return withLook(TONEMAP_BASE_WGSL, look);
}

/**
 * How the pass is drawn.
 *   'auto'    the pass as it runs (`Tonemap.draw`)
 *   'split'   as 'auto', but never the one draw on account of the rectangles' area
 *   'single'  TONEMAP_WGSL in one draw over the whole frame: the pass as the presentation sweep made it
 *   'base'    TONEMAP_BASE_WGSL alone, whatever is published: the pass before the scrim existed
 * Everything but 'auto' is for tests and measurements (LabApp.setTonemapPath).
 */
export type TonemapPath = 'auto' | 'split' | 'single' | 'base';

/** What the last draw of the pass did. */
export interface TonemapDrawInfo {
  /**
   * 'base': the pass without the scrim alone; 'split': that, then the scrim shader inside the scissors;
   * 'single': the scrim shader over the whole frame.
   */
  drawn: 'base' | 'split' | 'single';
  /** The scissor rectangles the scrim shader was drawn in ('split'), and the pixels inside them. */
  scissors: number;
  scissorPixels: number;
  look: Look;
}

/** The switch of tests and measurements, for every Tonemap of the page, and what the last draw did. */
export const tonemapDebug: { path: TonemapPath; last: TonemapDrawInfo | null } = { path: 'auto', last: null };

/**
 * Above this share of the frame inside the scissors the pass is the one draw of the scrim shader again:
 * inside a scissor a pixel is shaded twice (by the pass without the scrim, then by the scrim shader), so a
 * scrim over most of the frame is cheaper in one draw. The picture is the same either way.
 *
 * As measured (RTX 5090, 2560 x 1440, p50 of
 * `core.tonemap`): the pass without the scrim 0.032 ms; the one draw 0.104 to 0.110 ms with any rectangle;
 * with scissors 0.038 ms at 5 % of the frame, 0.082 at 40 %, 0.100 at 57 % (four panels), 0.101 at 60 %
 * (the one draw: 0.106) and 0.138 at 100 % (0.106). At 60 % the scissors are still the cheaper way; where
 * between 60 % and 100 % the two cross was not measured.
 */
export const SCRIM_SPLIT_MAX_SHARE = 0.6;

export class Tonemap {
  private readonly baseLayout: GPUBindGroupLayout;
  private readonly scrimLayout: GPUBindGroupLayout;
  private basePipeline!: Tracked<GPURenderPipeline>;
  private scrimPipeline!: Tracked<GPURenderPipeline>;
  private readonly build: (look: Look) => void;
  private readonly uniform: GPUBuffer;
  private baseGroup: GPUBindGroup | null = null;
  private scrimGroup: GPUBindGroup | null = null;
  private scene: GPUTextureView | null = null;
  private bloom: GPUTextureView | null = null;
  private scrimRects: GPUBuffer | null = null;
  private scrimViews: readonly GPUTextureView[] = [];
  /** The scissors of the rectangles last seen (null: over the whole frame), and what they were made from. */
  private scissors: readonly ScrimScissor[] | null = null;
  private scissorPixels = 0;
  private scissorsOf: Float32Array | null = null;
  private scissorsWidth = 0;
  private scissorsHeight = 0;
  private readonly info: TonemapDrawInfo;

  constructor(
    private readonly ctx: RenderContext,
    shaders: CoreShaderLibrary,
    /** The display curve (RendererOptions.look): 1 = as it is, 2 = the camera curve. */
    look: Look = DEFAULT_LOOK,
  ) {
    const device = ctx.device;
    this.info = { drawn: 'base', scissors: 0, scissorPixels: 0, look };
    const baseEntries: GPUBindGroupLayoutEntry[] = [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
    ];
    this.baseLayout = device.createBindGroupLayout({ label: 'tonemap', entries: baseEntries });
    this.scrimLayout = device.createBindGroupLayout({
      label: 'tonemap.scrim',
      entries: [
        ...baseEntries,
        { binding: 3, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform', minBindingSize: UI_SCRIM_BYTES } },
        ...scrimLevels.map((i): GPUBindGroupLayoutEntry => ({ binding: SCRIM_LEVEL_BINDING + i, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } })),
      ],
    });
    this.uniform = device.createBuffer({ label: 'tonemap', size: 16, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const pipeline = (label: string, wgsl: string, layout: GPUBindGroupLayout): Tracked<GPURenderPipeline> =>
      shaders.tracked(() => {
        const module = shaders.createModule(label, wgsl);
        return device.createRenderPipeline({
          label,
          layout: device.createPipelineLayout({ bindGroupLayouts: [ctx.frameBindGroupLayout, layout] }),
          vertex: { module, entryPoint: 'fullscreenVs' },
          fragment: { module, entryPoint: 'fs', targets: [{ format: ctx.canvasFormat }] },
        });
      });
    // Both under the same look: the display transform of a pixel is the same whichever of them shades it.
    this.build = (l) => {
      this.basePipeline = pipeline('core.tonemap', tonemapBaseWgsl(l), this.baseLayout);
      this.scrimPipeline = pipeline('core.tonemap.scrim', tonemapWgsl(l), this.scrimLayout);
    };
    this.build(look);
  }

  /**
   * The pass under another display curve, from the next frame on (measurement pages only: the A/B of a curve
   * on one and the same frame; the meter's rules are not touched). The pipelines of the curve before stay
   * with the shader library.
   */
  setLook(look: Look): void {
    if (look === this.info.look) return;
    this.build(look);
    this.info.look = look;
  }

  /** The stage's tracked pipelines, for `shaders.warm`: both, so the first frame of a menu compiles nothing. */
  pipelines(): Tracked<unknown>[] {
    return [this.basePipeline, this.scrimPipeline];
  }

  /**
   * `scene`: pre-exposed linear image at any resolution; `bloom`: blurred image to mix in (or a black texture);
   * `scrim`: the buffer published as 'ui.scrimRects' and the levels of the bloom's down chain the scrim reads
   * with the size of the canvas (PostOutputs.scrimLevels).
   *
   * What is drawn:
   * - The core knows what is in the buffer (its own default, or a buffer written through `writeScrimRects`):
   *   the pass without the scrim over the whole frame; then, if a rectangle can change a pixel, the scrim
   *   shader with the same triangle inside the scissors of the rectangles (`scrimScissors`), where it writes
   *   the pixel anew from the same inputs. No rectangle, rectangles without an area, of opacity 0 or off the
   *   canvas: the pass without the scrim and nothing else. The scissor is the whole canvas again afterwards
   *   (the overlays are drawn in this pass).
   * - The core does not know what is in the buffer (written with `queue.writeBuffer` directly), or the
   *   scissors hold more than SCRIM_SPLIT_MAX_SHARE of the frame: the scrim shader in one draw over the whole
   *   frame, the pass as the presentation sweep made it.
   * The picture is the same in every case: inside a scissor a pixel is what the scrim shader makes of it,
   * outside it no rectangle covers it and the two shaders do the same arithmetic.
   */
  draw(
    pass: GPURenderPassEncoder,
    scene: GPUTextureView,
    bloom: GPUTextureView,
    params: { bloomMix: number; sharpness: number; dither: number },
    scrim: { rects: GPUBuffer; levels: ScrimLevels },
  ): void {
    const device = this.ctx.device;
    const levels = scrim.levels;
    if (levels.views.length !== SCRIM_LEVELS) throw new Error(`tonemap: ${levels.views.length} scrim levels, the pass binds ${SCRIM_LEVELS}`);
    device.queue.writeBuffer(this.uniform, 0, new Float32Array([params.bloomMix, params.sharpness, params.dither, 0]));
    if (this.scene !== scene || this.bloom !== bloom) {
      this.scene = scene;
      this.bloom = bloom;
      this.baseGroup = null;
      this.scrimGroup = null;
    }
    if (this.scrimRects !== scrim.rects || levels.views.some((v, i) => v !== this.scrimViews[i])) {
      this.scrimRects = scrim.rects;
      this.scrimViews = [...levels.views];
      this.scrimGroup = null;
    }

    const path = tonemapDebug.path;
    const scissors = path === 'single' ? null : path === 'base' ? [] : this.scissorsFor(scrim.rects, levels, path === 'auto');
    const info = this.info;
    tonemapDebug.last = info;
    info.scissors = 0;
    info.scissorPixels = 0;
    if (scissors === null) {
      info.drawn = 'single';
      pass.setPipeline(this.scrimPipeline.get());
      pass.setBindGroup(1, this.scrimBindGroup());
      pass.draw(3);
      return;
    }
    info.drawn = 'base';
    pass.setPipeline(this.basePipeline.get());
    pass.setBindGroup(1, this.baseBindGroup());
    pass.draw(3);
    if (scissors.length === 0) return;
    info.drawn = 'split';
    info.scissors = scissors.length;
    info.scissorPixels = this.scissorPixels;
    pass.setPipeline(this.scrimPipeline.get());
    pass.setBindGroup(1, this.scrimBindGroup());
    for (const s of scissors) {
      pass.setScissorRect(s.x, s.y, s.width, s.height);
      pass.draw(3);
    }
    pass.setScissorRect(0, 0, levels.width, levels.height);
  }

  /**
   * The scissors of the rectangles in `rects`, or null when the scrim shader is to be drawn over the whole
   * frame: the contents or the canvas size are not known here, or (`bounded`) the scissors hold too much of
   * the frame.
   */
  private scissorsFor(rects: GPUBuffer, levels: ScrimLevels, bounded: boolean): readonly ScrimScissor[] | null {
    const packed = scrimRectsOf(rects);
    if (!packed || !(levels.width > 0 && levels.height > 0)) return null;
    if (packed !== this.scissorsOf || levels.width !== this.scissorsWidth || levels.height !== this.scissorsHeight) {
      this.scissorsOf = packed;
      this.scissorsWidth = levels.width;
      this.scissorsHeight = levels.height;
      this.scissors = scrimScissors(packed, levels.width, levels.height);
      this.scissorPixels = (this.scissors ?? []).reduce((a, s) => a + s.width * s.height, 0);
    }
    if (bounded && this.scissorPixels > SCRIM_SPLIT_MAX_SHARE * levels.width * levels.height) return null;
    return this.scissors;
  }

  private baseBindGroup(): GPUBindGroup {
    this.baseGroup ??= this.ctx.device.createBindGroup({
      label: 'tonemap',
      layout: this.baseLayout,
      entries: [
        { binding: 0, resource: { buffer: this.uniform } },
        { binding: 1, resource: this.scene! },
        { binding: 2, resource: this.bloom! },
      ],
    });
    return this.baseGroup;
  }

  private scrimBindGroup(): GPUBindGroup {
    this.scrimGroup ??= this.ctx.device.createBindGroup({
      label: 'tonemap.scrim',
      layout: this.scrimLayout,
      entries: [
        { binding: 0, resource: { buffer: this.uniform } },
        { binding: 1, resource: this.scene! },
        { binding: 2, resource: this.bloom! },
        { binding: 3, resource: { buffer: this.scrimRects! } },
        ...this.scrimViews.map((view, i): GPUBindGroupEntry => ({ binding: SCRIM_LEVEL_BINDING + i, resource: view })),
      ],
    });
    return this.scrimGroup;
  }
}

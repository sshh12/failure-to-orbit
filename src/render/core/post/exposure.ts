/**
 * Auto-exposure metering rules, CPU side. Pure functions: unit-tested in vitest.
 *
 * The GPU builds two 256-bin log-luminance histograms of ABSOLUTE luminance (cd/m^2) over geometry pixels
 * only (depth != 0) above an absolute floor: every such pixel, and those within INTERIOR_RANGE of the eye
 * (interior metering); and a third over the sky pixels between the floor and SKY_METER_MAX (what an interior
 * view sees of the daylight sky through its windows; never metered as lit geometry). This module turns the
 * histograms into a target EV100.
 */
import type { ViewKind } from '@/core/contracts/render';
import { EXPOSURE_K, exposureFromEv100 } from './exposureScale';
import { DEFAULT_LOOK } from './tonemap';

export { EXPOSURE_K, exposureFromEv100 };

export const HISTOGRAM_BINS = 256;
/** log2(cd/m^2) of the lower edge of bin 0 and the span covered by the histogram (8 bins per EV). */
export const HISTOGRAM_MIN_LOG2 = -12;
export const HISTOGRAM_RANGE_LOG2 = 32;
/** Pixels darker than this (cd/m^2) are never metered: unlit sides, deep shadow in vacuum. */
export const LUMINANCE_FLOOR = 0.008;
/**
 * Sky pixels brighter than this (cd/m^2) are not in the sky histogram: the solar disc and its glare, which no
 * exposure holds (sunlit cloud tops and the brightest daylight sky are a fifth of it).
 */
export const SKY_METER_MAX = 200000;
/** Pixels more than this many EV below the brightest lit pixels are not part of the lit range either. */
export const LIT_RANGE_EV = 10;
/** Geometry nearer than this (m) is "interior" for CameraState.kind === 'interior'. */
export const INTERIOR_RANGE = 8;
export const MID_GREY = 0.18;
/** Lower bound of EV100 after exposure compensation: one stop of room under the dark floor. */
export const EV_MIN = -7;
export const EV_MAX = 16.5;
/**
 * Dark-adapted floor: the exposure of a frame with nothing lit in it and no emitter metered. At EV -6 the
 * Milky Way (5e-4 to 1e-3 cd/m^2) lies 1.7 to 2.7 stops under mid-grey, as in night photographs from orbit
 * (it was -3, which left the night sky a black frame with a few dozen dots).
 */
export const EV_DARK_FLOOR = -6;
/**
 * Below this EV100 the eye's (and the camera operator's) dark adaptation is slow: the exposure falls at
 * ADAPT_DARK EV per second, 25 s for the three stops down to the floor. Everything above it, and the way
 * back up, keeps the ordinary rates: one lit pixel brings the exposure back at once.
 */
export const DARK_ADAPT_EV = -3;
export const ADAPT_DARK = 0.12;
/**
 * The histogram's weight against the photometric prior (`MeterResult.histogramWeight`, `histogramWeightOf`), by the
 * lit share of the frame. SUNLIT GROUND BRIGHTER THAN THE PRIOR COUNTS BY ITS SHARE, IN DECADES (round
 * picture-stability 2, lead decision of 2026-12-08, B07; corrected by the lead for round 3: THE WEIGHT IS FOR
 * GEOMETRY THE SUN LIGHTS AND FOR NOTHING ELSE): where the sun does not light the scene, the share of the frame that
 * is sunlit surface (`MeterInput.sunLitFraction`, the lighting's, never a luminance) counts from LIT_FROM, a decade
 * under LIT_PRIOR_ONLY, and alone from LIT_FULL_BRIGHT, smoothly in the LOGARITHM of the share between
 * (`shareWeight`). Until round 2 the prior was used alone under LIT_PRIOR_ONLY (half a per cent of the frame) and
 * the weight rose linearly in the lit share from there: at a lunar sunrise from orbit the sunlit peaks beyond the
 * terminator (0.42 % of the frame, EV 11.6) counted for nothing, the meter sat at its dark floor with the camera in
 * the shadow, the frame was white for ten seconds, and when the mean sphere let the sun up the exposure moved 13 EV
 * in a second. Sunlit ground that the prior would burn, however little, pulls the exposure towards itself in
 * proportion to its share (in decades): 0.05 % nothing, 0.42 % three fifths of the way, 2 % whole.
 * EVERY OTHER LIT AREA keeps the weight it had before round 2 (from LIT_PRIOR_ONLY, linearly in the lit share, to
 * LIT_FULL_BRIGHT): round 2 weighed every small bright lit area so, and the city lights of the night side from
 * orbit (0.82 % of the frame at 0.28 cd/m^2) took the night views from EV -5.06 to 0.75 - the stars, the Milky Way
 * and the airglow gone under them - and the flame-lit apron of a night lift-off took the target to EV 15 (a black
 * frame). Emitters and what they light are judged by the rules they had: the prior's emitter term, rules 3, 4 and 7.
 * A lit area DIMMER than the prior asks for keeps its ramp from LIT_PRIOR_ONLY to LIT_FULL, linear in the share
 * (a few sparse pixels dimmer than the prior may not open the exposure; a sunlit crescent of under
 * a per cent stays within half a stop of sunny 16): the prior shows it darker than mid-grey, nothing of it clips
 * or washes the frame, and the ramp is smooth (no phase of the jitter flips it). THE LOG WEIGHT IS ON THE BRIGHT
 * SIDE ONLY (round 2's deviation, kept: the dim side's linear ramp is request vfx-3's and the crescent's unit case).
 * Unchanged therefore: every frame whose lit area is dimmer than the prior, every one whose brighter lit area covers
 * LIT_FULL_BRIGHT of it or more (a daylight frame is either), every frame the sun lights (the rules under the sun),
 * and every frame without sunlit ground; only sunlit ground brighter than the prior under that share counts more.
 */
export const LIT_PRIOR_ONLY = 0.005;
export const LIT_FROM = LIT_PRIOR_ONLY / 10;
export const LIT_FULL = 0.1;
/**
 * The same for a lit area that is BRIGHTER than the prior asks for (a plume and the cloud it lights at
 * night, a floodlit patch in a dark frame): the histogram alone from this fraction. Highlight protection
 * must not wait for a tenth of the frame; a few sparse pixels dimmer than the prior still may not open
 * the exposure (they keep the slow ramp to LIT_FULL). Request vfx-3.
 */
export const LIT_FULL_BRIGHT = 0.02;
/**
 * Lit geometry (fraction of the frame) at which "something lit is in view" for the prior is whole: the prior is
 * sunny 16 of the sun at the camera rather than the dark floor, and the rules under the sun may hold. Until round
 * picture-stability 2 a switch at this share (a jitter phase that moved the lit share across it moved the prior
 * by up to 21 EV); now a weight over the decade under it, in the logarithm of the share (`shareWeight`).
 */
export const LIT_PRESENT = 0.0002;
/**
 * A weight, 0..1, that rises smoothly with the LOGARITHM of a share of the frame: 0 at and under `from`, 1 at and
 * over `full` (a smoothstep in log(share)). The meter's rules that act by a share of the frame weigh by it
 * (round picture-stability 2): a decade of the share is as wide as any other decade.
 */
export function shareWeight(share: number, from: number, full: number): number {
  if (!(share > from)) return 0;
  if (share >= full) return 1;
  const t = Math.log(share / from) / Math.log(full / from);
  return t * t * (3 - 2 * t);
}

/**
 * The histogram's weight against the prior for a lit share of the frame (LIT_FROM, LIT_PRIOR_ONLY, LIT_FULL,
 * LIT_FULL_BRIGHT): a lit area dimmer than the prior asks for, from half a per cent linearly to LIT_FULL; one
 * brighter, from half a per cent linearly to LIT_FULL_BRIGHT (the weight before round picture-stability 2) - or, where
 * that is more, by the SUNLIT share of the frame (`sunLitFraction`, the lighting's; at most the lit share) from a
 * twentieth of a per cent in the logarithm of the share (METER2 rule 8 (b)). `asBefore` (0..1) is the share of the
 * weight as it was before round 2: the weight of the rules under the sun, and 1 in a cabin. UNDER THE SUN THE PRIOR
 * IS SUNNY 16, the exposure of what the sun lights, and a small sunlit thing brighter than it is held by the bounds
 * under the sun in any case: by day nothing changes (the image gate's sweep-rails-warp, the craft on 0.18 % of the
 * frame, moved 0.11 EV to the incident bound when the weight held by day too). Where the sun does not light the scene
 * (the camera in a shadow, at night, behind the limb's air) the prior is the dark floor and the SUNLIT ground the
 * prior would burn counts by its share; lit ground that the sun does not light (city lights, the ground a flame
 * lights) by the weight before round 2.
 */
export function histogramWeightOf(litFraction: number, brighterThanPrior: boolean, asBefore = 0, sunLitFraction = 0): number {
  if (!brighterThanPrior) return smooth(LIT_PRIOR_ONLY, LIT_FULL, litFraction);
  const before = smooth(LIT_PRIOR_ONLY, LIT_FULL_BRIGHT, litFraction);
  if (asBefore >= 1) return before;
  const sunlit = shareWeight(Math.min(Math.max(0, sunLitFraction), litFraction), LIT_FROM, LIT_FULL_BRIGHT);
  return sunlit > before ? before + (sunlit - before) * (1 - Math.max(0, asBefore)) : before;
}
/** The 99th percentile of lit pixels is kept below this multiple of mid-grey (highlight protection). */
export const HIGHLIGHT_CAP = 4;
/**
 * While the sun lights the scene, the metered pixels and the emitters may raise the target to at most this
 * many EV above sunny 16: sunlit white (albedo 0.9) sits at 0.9 of white there, and half a stop covers snow,
 * cloud tops and a white hull. Whatever is brighter than that by day (a flame, the ground it lights)
 * clips and blooms, as in every daylight launch photograph, instead of turning noon into dusk.
 * A frame full of sunlit cloud or snow is therefore shown at half to two thirds of white, not at
 * the mid-grey a mean alone would give it. The bound comes in between SUNLIT_VISIBILITY_MIN and
 * SUNLIT_VISIBILITY_FULL of the solar disc: under a sliver of sun, in an eclipse and at night the
 * protection is whole.
 */
export const SUNLIT_HIGHLIGHT_MAX_EV = 0.5;
export const SUNLIT_VISIBILITY_MIN = 0.05;
export const SUNLIT_VISIBILITY_FULL = 0.3;
/**
 * The same bound from BELOW: while the sun lights the scene, a daylight exterior frame is
 * exposed at no less than sunny 16 minus this many EV, whatever the opaque scene holds. When the lit pad
 * leaves the frame of a lift-off and the camera looks at the vehicle over dark ground, a meter alone opens up
 * by more than a stop and the sky pumps; a photographer's daylight exposure stays where it is. Dark things
 * stay dark by day (a sea of albedo 0.06 beside a white hull, a basalt plain, a shaded flank).
 *
 * "The sun lights the scene" needs more here than the solar disc at the camera, because opening up is what
 * a camera rightly does when it does not:
 *  - sunlit surfaces must be in the frame: pixels at or above SUNLIT_SURFACE times the luminance of a white
 *    Lambert surface square to the sun, on SUNLIT_EVIDENCE_FROM to SUNLIT_EVIDENCE_FULL of the frame. Under
 *    an overcast, on the shadow side of a hull, over the night side seen from a sunlit orbit nothing is that
 *    bright, and the meter exposes for what it sees, as before;
 *  - the sun must stand well above the horizon of the ground under the camera (MeterInput.sunElevationSin
 *    from SUNLIT_ELEVATION_MIN to SUNLIT_ELEVATION_FULL, 10 to 25 degrees): at a low sun the ground takes a
 *    fraction of the light a hull facing the sun takes (a lunar landing under an 8 degree sun, dawn at the
 *    splashdown), and every exposure guide opens up for it.
 * Exterior and map views only; never without the elevation (a caller that cannot tell gives none).
 */
export const SUNLIT_SHADOW_MIN_EV = 0.5;
/**
 * What is brighter than anything the sun can light: ground under a flame, a glint, a flame's
 * own hint. A daylight exposure is set for what the sun lights, and those clip as the flame does. Pixels and
 * emitters above SUNLIT_OVER_WHITE times the luminance of a white Lambert surface square to the sun (sunlit
 * white with its share of sky light stays under it) may raise the exterior target by at most
 * SUNLIT_SPOT_MAX_EV over what the frame without them asks for, under the same visibility gate as the other
 * sunlit bounds. The same bound holds for the highlight term as such: the brightest per cent of a sunlit
 * frame (a white mount, the apron in the outer light of a flame, a hull: at or under sunlit white, so not
 * told from it by their luminance) raises the target by SUNLIT_SPOT_MAX_EV at most over what the frame's mean
 * and the prior ask for. A frame that is bright as a whole (sunlit cloud tops, snow) keeps its half stop
 * (SUNLIT_HIGHLIGHT_MAX_EV) through its mean; the pad under the flame of a daylight lift-off no longer holds
 * the meter on that bound until it leaves the frame.
 */
export const SUNLIT_OVER_WHITE = 1.5;
export const SUNLIT_SPOT_MAX_EV = 0.25;
export const SUNLIT_SURFACE = 0.25;
export const SUNLIT_EVIDENCE_FROM = 0.0002;
export const SUNLIT_EVIDENCE_FULL = 0.002;
export const SUNLIT_ELEVATION_MIN = 0.1736;
export const SUNLIT_ELEVATION_FULL = 0.4226;
/**
 * Interior metering. A dim cabin IN THE DARK is displayed dim: the target is
 * this many EV darker than the log-average alone asks for when the near log-mean is at or below
 * INTERIOR_NIGHT_LOW cd/m^2, not at all from INTERIOR_NIGHT_HIGH up, and in proportion to the part of the
 * solar disc that is hidden at the camera (the Earth's shadow, the pad at night). A cabin that is as dim
 * by day, behind small windows, keeps the plain log-average: the level alone cannot tell the two apart.
 */
export const INTERIOR_NIGHT_KEY_EV = 1.5;
export const INTERIOR_NIGHT_LOW = 4;
export const INTERIOR_NIGHT_HIGH = 64;
/**
 * The 99th percentile of the cabin is kept below this multiple of mid-grey (exterior: HIGHLIGHT_CAP), but
 * the highlights may stop the camera down by at most INTERIOR_HIGHLIGHT_MAX_EV: the cabin stays readable,
 * a stop to two under mid-grey, when the sun falls into it.
 */
export const INTERIOR_HIGHLIGHT_CAP = 48;
export const INTERIOR_HIGHLIGHT_MAX_EV = 1.25;
/**
 * Bright areas in an interior view. Lit pixels more than INTERIOR_BRIGHT_RATIO times
 * the cabin's log-mean, near (a sun patch on the console) or beyond INTERIOR_RANGE (the Earth in a window),
 * are counted; as their share of the frame grows from INTERIOR_BRIGHT_FROM to INTERIOR_BRIGHT_FULL the
 * highlight cap tightens from INTERIOR_HIGHLIGHT_CAP to INTERIOR_BRIGHT_CAP times mid-grey (log-linearly),
 * the brightest of them all take part in it, and the bound on the stop-down grows from
 * INTERIOR_HIGHLIGHT_MAX_EV to INTERIOR_BRIGHT_MAX_EV: a patch or a window of a few per cent of the frame
 * is brought into the tone curve's shoulder, as a photographer bracketing for it would, and the cabin goes a
 * stop or two darker. Under a per cent nothing changes.
 */
export const INTERIOR_BRIGHT_RATIO = 16;
export const INTERIOR_BRIGHT_FROM = 0.01;
export const INTERIOR_BRIGHT_FULL = 0.08;
export const INTERIOR_BRIGHT_CAP = 12;
export const INTERIOR_BRIGHT_MAX_EV = 3;
/** Highlights still this far (EV) over the cap after the largest stop-down get none of it (smoothly from 0). */
export const INTERIOR_BRIGHT_HOPELESS_EV = 3;
/**
 * What fills the frame through the windows. The lit geometry BEYOND INTERIOR_RANGE (the
 * Earth, the Moon, the pad: `histogram` minus `histogramNear`) is metered as an exterior camera would meter
 * it, and stops the interior exposure down towards that value by a weight that goes from 0 at
 * INTERIOR_WINDOW_FROM to 1 at INTERIOR_WINDOW_FULL of the frame. It never opens the exposure (a night
 * side in the window leaves a lit cabin alone), and the seat's normal view (windows 5-8 % of the frame)
 * is metered on the cabin alone: there the windows blow out.
 */
export const INTERIOR_WINDOW_FROM = 0.1;
export const INTERIOR_WINDOW_FULL = 0.4;
/**
 * The world in the windows of the seat's view. From the seat the windows are 2-8 % of
 * the frame and the sunlit Earth, the lunar ground or the pad in them stand nine to ten stops over a cabin
 * keyed to mid-grey: no single exposure and no tone curve shows both, and a photograph taken in a cabin does
 * two things about it. It keys the cabin low (Apollo 7 and LM interiors: the cabin two to two and a half
 * stops under mid-grey), and its film holds the window on the shoulder. Here:
 * "The outside" here is what the view shows beyond the cabin: lit geometry beyond INTERIOR_RANGE and the sky
 * (the third histogram: a daylight sky, not black space, not the solar disc).
 *  - the key: the cabin's target is raised by up to INTERIOR_OUTSIDE_KEY_EV as the outside takes
 *    INTERIOR_OUTSIDE_FROM to INTERIOR_OUTSIDE_FULL of the frame and its log-average stands
 *    INTERIOR_OUTSIDE_OVER_FROM to INTERIOR_OUTSIDE_OVER_FULL stops over the cabin's. A window onto the
 *    night side or onto black space changes nothing; the other interior rules only ever ask for more (the
 *    larger stop-down counts).
 *  - the outside's own exposure: it is shown with its brightest tenth (the 90th percentile) at
 *    INTERIOR_FAR_STOPS over mid-grey, just under the tone curve's white: cloud tops and a noon sky bright,
 *    sea and land in the mid-tones, the limb against black. By a gain under 1 on the pixels beyond
 *    INTERIOR_RANGE, before the resolve and the bloom (`interiorFarGain`; the render core's pass
 *    'core.interiorFar'). It is the exposure a second frame for the window would have, with the depth buffer
 *    as its mask: local, without the halo of a blurred mask. Once the windows fill the frame the exposure
 *    itself is the outside's (INTERIOR_WINDOW_FROM / _FULL) and the gain is back at 1.
 */
export const INTERIOR_OUTSIDE_FROM = 0.002;
export const INTERIOR_OUTSIDE_FULL = 0.008;
export const INTERIOR_OUTSIDE_OVER_FROM = 3;
export const INTERIOR_OUTSIDE_OVER_FULL = 6;
export const INTERIOR_OUTSIDE_KEY_EV = 2.25;
export const INTERIOR_FAR_STOPS = 3;
/**
 * RULE 9 OF THE METER: THE CABIN'S BRIGHTEST TENTH IS HELD AT OR UNDER INTERIOR_TENTH_MAX PRE-EXPOSED (round
 * picture-stability 5; the lead's decision of 2026-12-15 on round 4's proposal). The cabin is keyed by the log-mean of
 * the geometry within INTERIOR_RANGE, and a cabin by day holds many near-black pixels - the displays' backgrounds, the
 * recesses - that pull the log-mean down: in the parking orbit (`sweep-cockpit-leo`) the camera opened to EV 3.92, the
 * cabin's 90th percentile stood at 0.85 pre-exposed, the sunlit panel face at 237 of 255, the walls at 217 to 225 and the
 * displays pale. A camera in a sunlit cabin keys the light: the lit paint a light mid-tone under the display curve's
 * knee (0.7 pre-exposed), the window's world allowed over. So the target is raised until the cabin's
 * INTERIOR_TENTH_PERCENTILE (the near histogram's samples, every one above the floor; the quantile interpolated in the
 * logarithm within its bin, `histogramQuantile`, so that it moves with the counts and not by the bin's eighth of a stop)
 * stands at INTERIOR_TENTH_MAX pre-exposed. A FLOOR ON THE EV, SMOOTH (`cabinTenthLift`: none while the tenth stands
 * INTERIOR_TENTH_SOFT_EV or more under the line, all of it from as much over, C1 between): it only stops down, never
 * opens the camera, and a cabin whose brightest tenth is under the line keeps its exposure to the bit. It acts on the
 * target the cabin's other rules have set (the key, the highlights, the bright areas, the window), before the camera's
 * own compensation and floor. On the recorded inputs of the three cabin checkpoints: `sweep-cockpit-leo` 3.92 -> 4.41,
 * `sweep-app-cockpit` (its tenth at 0.18) and `lunar-surface-cockpit` (0.10) unchanged; the far pixels' gain
 * (`interiorFarGain`) puts the window's world where it was. Exterior and map views do not know it. A meter input states
 * it (`MeterInput.cabinTenth`): one without the member is the meter without the rule.
 */
export const INTERIOR_TENTH_PERCENTILE = 0.9;
export const INTERIOR_TENTH_MAX = 0.6;
export const INTERIOR_TENTH_SOFT_EV = 0.25;
/** The `q` quantile (by count) of a histogram's samples, cd/m^2, interpolated in the logarithm within its bin; 0 for an empty histogram. */
export function histogramQuantile(h: ArrayLike<number>, q: number): number {
  let total = 0;
  for (let i = 0; i < HISTOGRAM_BINS; i++) total += h[i]!;
  if (!(total > 0)) return 0;
  const want = total * Math.max(0, Math.min(1, q));
  let acc = 0;
  for (let i = 0; i < HISTOGRAM_BINS; i++) {
    const n = h[i]!;
    if (!(n > 0)) continue;
    if (acc + n >= want) return 2 ** (HISTOGRAM_MIN_LOG2 + ((i + Math.max(0, Math.min(1, (want - acc) / n))) / HISTOGRAM_BINS) * HISTOGRAM_RANGE_LOG2);
    acc += n;
  }
  return binLuminance(HISTOGRAM_BINS - 1);
}
/** Rule 9's soft floor: the EV the target is raised by when the cabin's brightest tenth asks for `over` EV more than it has (0 from INTERIOR_TENTH_SOFT_EV under, `over` from as much over; C1, never negative). */
export function cabinTenthLift(over: number): number {
  const k = INTERIOR_TENTH_SOFT_EV;
  if (over <= -k) return 0;
  if (over >= k) return over;
  return ((over + k) * (over + k)) / (4 * k);
}
/**
 * The sun in the frame, seen from space. The histogram holds lit geometry only, so a
 * frame that is mostly night side with the sun and its lit limb arc over the sky pixels was exposed for the
 * night side, the arc burned white and the sun's glare flooded the frame. A camera exposes such a frame for
 * the light it looks into: the target is at least sunny 16 of the sun's illuminance at the camera after the
 * air on the way (the limb's air at sunrise: a few per cent), less this margin. Exterior views only.
 */
export const SUN_IN_FRAME_MARGIN_EV = 1;
/**
 * The sun as a camera INSIDE an atmosphere has it. The photometric prior and
 * the bounds under the sun are sunny 16 of the sun's illuminance at the camera. Above every atmosphere that
 * is the illuminance after the air on the way. Inside one it was the illuminance
 * outside the air, which is right for a high sun and four to six stops too much at sunrise: a frame of dawn
 * sky, with no lit geometry to correct it, was exposed for full sunlight. Now the air counts there too, but
 * only what it takes beyond a clear air mass under a high sun: the transmittance towards the sun from the
 * camera (luminance-weighted) divided by SUN_AIR_CLEAR and capped at 1. With the sun 35 degrees up and more
 * over clear air nothing changes (pad, ascent: the daylight rules were tuned on those frames); at 10 degrees
 * the prior is 0.8 EV lower, at 1 degree from 7 km 1.6, on the ground at sunrise five (the luminance-weighted
 * transmittance of the Earth's air towards the sun: 0.85 at the zenith, 0.76 at 35 degrees, 0.73 at the 31
 * degrees of the mission's launch, 0.42 at 10 degrees and 0.02 at 1 degree from the ground; 0.24 at 1 degree
 * from 7 km).
 */
export const SUN_AIR_CLEAR = 0.75;
export function sunThroughAir(illuminance: number, transmittance: number, aboveTheAir: boolean): number {
  const t = Math.max(0, Math.min(1, transmittance));
  return illuminance * (aboveTheAir ? t : Math.min(1, t / SUN_AIR_CLEAR));
}
/** Adaptation speed, EV per second: fast when the scene gets brighter, slower when it gets darker. */
export const ADAPT_UP = 2.5;
export const ADAPT_DOWN = 0.8;
/**
 * A cut between views. When `CameraState.kind` changes (chase to cockpit, flight to map) the exposure is the new
 * shot's, not an eye's that adapts: for CUT_SECONDS it stands on the metered target, up and down and through the dark
 * range, because the view manager's blend is still carrying the eye through the hull. The cabin and what lies outside it
 * have no light in common, so between those two the last picture stays on the screen until the light of the new view's
 * first one has been counted: two frames or three, and CUT_HOLD_SECONDS at most if the counts do not come.
 */
export const CUT_SECONDS = 0.75;
export const CUT_HOLD_SECONDS = 0.25;

/** EV100 that renders luminance L (cd/m^2) at mid-grey. */
export const ev100ForMidGrey = (luminance: number): number => Math.log2(Math.max(luminance, 1e-9) / (MID_GREY * EXPOSURE_K));
/**
 * Sunny-16 for an illuminance E (lux): the EV100 at which a sunlit 18 % Lambert surface renders at 0.18.
 * 128,000 lux -> EV 15.05; 100,000 lux at the ground -> EV 14.7.
 */
export const sunny16Ev = (illuminance: number): number => Math.log2(Math.max(illuminance, 1e-9) / (Math.PI * EXPOSURE_K));

export const binLuminance = (bin: number): number => 2 ** (HISTOGRAM_MIN_LOG2 + ((bin + 0.5) / HISTOGRAM_BINS) * HISTOGRAM_RANGE_LOG2);
export const luminanceBin = (l: number): number =>
  Math.max(0, Math.min(HISTOGRAM_BINS - 1, Math.floor(((Math.log2(Math.max(l, 1e-12)) - HISTOGRAM_MIN_LOG2) / HISTOGRAM_RANGE_LOG2) * HISTOGRAM_BINS)));

export interface HistogramStats {
  /** Lit pixels (inside the lit range) / all sampled pixels. */
  litFraction: number;
  /** Arithmetic mean and 99th percentile luminance of the lit range, cd/m^2 (0 when nothing is lit). */
  mean: number;
  p99: number;
  /** Log-average (geometric mean) luminance of the lit range, cd/m^2: a few very bright pixels barely move it. */
  logMean: number;
}

function percentileBin(h: ArrayLike<number>, lo: number, total: number, p: number): number {
  let acc = 0;
  const want = total * p;
  for (let i = lo; i < HISTOGRAM_BINS; i++) {
    acc += h[i]!;
    if (acc >= want) return i;
  }
  return HISTOGRAM_BINS - 1;
}

/**
 * Statistics of the lit range of a histogram of `sampleCount` sampled pixels (sky and dark pixels are not in
 * the bins). The lit range is everything within `litRangeEv` of the brightest pixels (Infinity: every bin).
 */
export function histogramStats(h: ArrayLike<number>, sampleCount: number, litRangeEv = LIT_RANGE_EV): HistogramStats {
  let total = 0;
  for (let i = 0; i < HISTOGRAM_BINS; i++) total += h[i]!;
  if (total <= 0 || sampleCount <= 0) return { litFraction: 0, mean: 0, p99: 0, logMean: 0 };
  const binsPerEv = HISTOGRAM_BINS / HISTOGRAM_RANGE_LOG2;
  const top = percentileBin(h, 0, total, 0.995);
  const lo = Number.isFinite(litRangeEv) ? Math.max(0, Math.floor(top - litRangeEv * binsPerEv)) : 0;
  let lit = 0;
  let sum = 0;
  let sumLog = 0;
  for (let i = lo; i < HISTOGRAM_BINS; i++) {
    lit += h[i]!;
    sum += h[i]! * binLuminance(i);
    sumLog += h[i]! * (HISTOGRAM_MIN_LOG2 + ((i + 0.5) / HISTOGRAM_BINS) * HISTOGRAM_RANGE_LOG2);
  }
  if (lit <= 0) return { litFraction: 0, mean: 0, p99: 0, logMean: 0 };
  return { litFraction: lit / sampleCount, mean: sum / lit, p99: binLuminance(percentileBin(h, lo, lit, 0.99)), logMean: 2 ** (sumLog / lit) };
}

/** "Keeps night dark and day bright": bright scenes are rendered above mid-grey, dim ones below. */
export const exposureCompensationCurve = (evMean: number): number => Math.max(-1, Math.min(0.8, (evMean - 4) * 0.08));

/**
 * A bright emitter drawn over SKY pixels (depth 0), which the histogram never sees: an engine plume, a reentry
 * trail or a fireball against space or the night sky. Features report it per frame through
 * `coreOf(ctx).addEmissiveHint`.
 */
export interface EmissiveHint {
  /** Representative luminance of its visible part, cd/m^2. */
  luminance: number;
  /** Fraction of the frame it covers over pixels with no geometry behind it, 0..1. */
  coverage: number;
  /**
   * The hint is for an INTERIOR view: an emitter seen through the cabin's windows (an
   * entry sheath, a plume passing the panes), as the frame drew it there (`panesHints`): `luminance` is what the
   * panes show of it, `coverage` its share of the frame. It counts as part of the outside seen through the windows
   * (the far level, the cabin's key, the far gain), and exterior and map views ignore it. Without the flag a hint is
   * for exterior and map views, and an interior view ignores it: its provider does not know the windows.
   */
  inside?: boolean;
  /**
   * The part of the frame the emitter's drawing covers (0..1 of the frame's width and height from the top left; an
   * exterior hint only): the meter measures what is drawn there (`MeterInput.histogramDrawn`, round picture-stability 3).
   */
  region?: { x0: number; y0: number; x1: number; y1: number };
  /**
   * The emitter LIGHTS THE SCENE around it (rule 11, round picture-stability 7: a plume's flame with the local lights it
   * puts on the steam, the stack and the ground; an exterior hint only): by night, where what it lights is the only lit
   * thing in view, its hint may hold the exposure only two stops more openly (`EMITTER_LIGHTS_STOPS`). Absent: an emitter
   * that is the subject and lights nothing (the entry's sheath), metered as before.
   */
  lights?: boolean;
}
/**
 * A SUNLIT TRANSPARENT (round picture-stability 6): a surface the sun lights that is drawn in the
 * transparent pass, after the histogram (a ring system, a sunlit veil), and that the meter must count as the lit geometry
 * it is - not as an emitter. Features report it per frame through `coreOf(ctx).addLitHint`. The meter adds its pixels to
 * the histogram of lit geometry at their luminance (in an interior view to what lies beyond the cabin: the near histogram
 * does not take them) and its coverage to the sunlit share of the frame (`sunLitFraction`), so every rule reads it as a
 * sunlit surface: the lit share, the prior's "something lit is in view", the rules under the sun, the evidence of
 * surfaces in the beam for the bound from below and the incident-light bound. It does NOT raise the prior as an emitter
 * does, and the rules of emitters (3, 4, 7) do not see it. Where it is drawn over geometry, both are counted.
 */
export interface LitHint {
  /** Mean luminance of its visible lit pixels, cd/m^2 (before the exposure). */
  luminance: number;
  /** Fraction of the frame it covers, 0..1. */
  coverage: number;
  /**
   * The told surface is OPAQUE GEOMETRY the histogram already holds (round picture-stability 9: a giant's
   * cloud deck, its lit disc): it is told for rule 10 alone - the evidence of a told surface in the beam and its seat -
   * and adds no pixel to the histogram and no sunlit share (the lighting has counted both).
   */
  geometry?: boolean;
}
/** The meter's input with its lit hints in the histogram and the sunlit share (`MeterInput.lit`); the input itself when it has none. */
export function withLitHints(m: MeterInput): MeterInput {
  const hints = (m.lit ?? []).filter((h) => h.luminance >= LUMINANCE_FLOOR && h.coverage > 0 && h.geometry !== true);
  if (hints.length === 0 || !(m.sampleCount > 0)) return m;
  const histogram = Float64Array.from(m.histogram);
  const histogramScene = Float64Array.from(m.histogramScene ?? m.histogram);
  let share = 0;
  for (const h of hints) {
    const coverage = Math.min(1, h.coverage);
    const bin = luminanceBin(h.luminance);
    histogram[bin] = histogram[bin]! + coverage * m.sampleCount;
    histogramScene[bin] = histogramScene[bin]! + coverage * m.sampleCount;
    share += coverage;
  }
  return { ...m, histogram, histogramScene, sunLitFraction: Math.min(1, (m.sunLitFraction ?? 0) + share) };
}
/** Emitter coverage from which the prior exposes fully for the emitter (below it: in proportion). */
export const EMISSIVE_FULL = 0.01;
/**
 * WHAT IS DRAWN (round picture-stability 3, B09 by day; the lead's word: an emitter's extent and luminance for the meter
 * are those of what is drawn, and rule 7's share is that drawn share). `MeterInput.histogramDrawn` holds the sampled
 * pixels of the largest told emitter's region that the transparent pass made brighter by exposureMeter.ts DRAWN_GAIN
 * and more, by their luminance as shown. The emitter's LEVEL is their luminance-weighted mean (where its light is), its
 * SHARE of the frame the part of them within DRAWN_RANGE_STOPS of that level (the faint wake and the glow far under it
 * are not the emitter the eye sees). Where that share is more than the largest hint's coverage, METER2 rules 4 and 7
 * take the drawn share and the drawn level in place of the hint's (`drawnEmitter`).
 */
export const DRAWN_RANGE_STOPS = 4;
export function drawnEmitter(histogramDrawn: ArrayLike<number> | undefined, sampleCount: number): { share: number; level: number } | null {
  if (!histogramDrawn || !(sampleCount > 0)) return null;
  let s1 = 0;
  let s2 = 0;
  for (let i = 0; i < HISTOGRAM_BINS; i++) {
    const n = histogramDrawn[i]!;
    if (!(n > 0)) continue;
    const l = binLuminance(i);
    s1 += n * l;
    s2 += n * l * l;
  }
  if (!(s1 > 0)) return null;
  const level = s2 / s1;
  const floor = level / 2 ** DRAWN_RANGE_STOPS;
  let n = 0;
  for (let i = 0; i < HISTOGRAM_BINS; i++) if (binLuminance(i) >= floor) n += histogramDrawn[i]!;
  return { share: n / sampleCount, level };
}

/**
 * The brightest of what a cabin's panes show that says nothing of an emitter's level there, as a share of the frame, and
 * at most as a share of the panes' own pixels: the sparks of an ablating shield and a thruster's core cover next to
 * nothing and are a hundred times as bright as the glow they stand in.
 */
export const PANES_SPARKS = 0.005;
const PANES_SPARKS_OF_PANES = 0.1;

/** The level of an emitter in a cabin's panes, cd/m^2, from what the frame drew beyond the cabin (0: none). */
export function panesLevel(histogramDrawn: ArrayLike<number> | undefined, sampleCount: number): number {
  if (!histogramDrawn) return 0;
  const h = Float64Array.from(histogramDrawn);
  const most = Math.min(PANES_SPARKS * sampleCount, PANES_SPARKS_OF_PANES * h.reduce((a, b) => a + b, 0));
  for (let i = h.length - 1, left = most; i >= 0 && left > 0; i--) {
    const sparks = Math.min(left, h[i]!);
    h[i]! -= sparks;
    left -= sparks;
  }
  return drawnEmitter(h, sampleCount)?.level ?? 0;
}

/** The hint of an INTERIOR view, an emitter of `level` in its panes: its share of the frame is what is drawn from DRAWN_RANGE_STOPS under that level up. */
export function panesHints(histogramDrawn: ArrayLike<number> | undefined, sampleCount: number, level = panesLevel(histogramDrawn, sampleCount)): EmissiveHint[] {
  if (!histogramDrawn || !(level > 0)) return [];
  let drawn = 0;
  for (let i = 0; i < HISTOGRAM_BINS; i++) if (binLuminance(i) >= level / 2 ** DRAWN_RANGE_STOPS) drawn += histogramDrawn[i]!;
  return [{ luminance: level, coverage: drawn / sampleCount, inside: true }];
}

/**
 * RULE 7 UNDER THE HUE-TRUE SHOULDER (round picture-stability 4, item 3; the lead's judgement of round 2's night entry:
 * readable and too cautious, the sheath's brightest part a light grey-pink at about 210 of 255 and the whole a mist). With
 * the shoulder a large emitter's hottest part belongs at display white with its structure under it. BY NIGHT - as far
 * as the rules under the sun do not hold (1 - their weight) - rule 7 no longer only floors the exposure: it AIMS it so
 * that the EMITTER_AIM_PERCENTILE of the emitter's DRAWN luminance (the drawn histogram's samples within
 * DRAWN_RANGE_STOPS of its level: the emitter as the eye sees it) stands at EMITTER_AIM_PRE_EXPOSED (on look 4's shoulder
 * 4 times sunlit white, 246 of 255: two per cent of the sheath at the shoulder's top, the rest with its gradation
 * under it), by a weight in the logarithm of the DRAWN share of the frame from EMITTER_AIM_SHARE_FROM to _FULL (the
 * night entry's sheath is drawn over 2.9 % of the frame at 16 m and 0.2 % at 60 m, where its hint, the body's ellipse,
 * says 10 % and 1.1 %: rule 7's own weight, from 10 % of the frame, would not see it). BY DAY the scene's exposure
 * stands (the weight of the rules under the sun takes the aim away) and the shoulder carries the sheath; at first light
 * the one goes over into the other as the light arrives, and the aim is never under what that light asks for. Off unless the
 * meter's input asks for it (`MeterInput.emitterAim`); the renderer asks for it in the game since round picture-stability
 * 5 (the lead's acceptance of 2026-12-15). It needs the drawn histogram, which only an emitter that tells its region has
 * (today the entry's sheath: vfx/plasma.ts; a plume tells none). (First built at 8 pre-exposed by rule 7's weight: on the night
 * entry it moved nothing, 19.63 -> 19.61 at 16 m.)
 */
export const EMITTER_AIM_PERCENTILE = 0.98;
export const EMITTER_AIM_PRE_EXPOSED = 4;
export const EMITTER_AIM_SHARE_FROM = 0.0005;
export const EMITTER_AIM_SHARE_FULL = 0.01;

/**
 * RULE 11: AN EMITTER THAT LIGHTS A SCENE MAY CLIP BY TWO STOPS (the lead's decision of 2026-12-15 on round picture-stability
 * 6's sheet of the night lift-off, j3-night/sheet-night-stops.png: from the ground at 2.8 km the frame two stops more open
 * is the one - the stack, the towers and the steam read in the flame's light and the steam keeps its billows; as metered the
 * launch is a spark in black, at four stops the steam's core is gone). WHERE IT APPLIES, by a weight that is the product of:
 *   - an emitter of the frame says it lights the scene (`EmissiveHint.lights`: its feature puts its light on what is around
 *     it - the plume's flame on the steam, the stack, the towers; an exterior hint). SINCE ROUND picture-stability 9 (the
 *     lead's choice (b)) EVERY EXTERIOR HINT OF SUCH A FRAME is dimmed, not only the one that says it: the flame and what
 *     glows with it (its steam, its cloud: the steam's hint is the one that held the night lift-off's exposure);
 *   - no sun lights the view: 1 - the sun's weight at the camera (`SUNLIT_VISIBILITY_MIN` to `_FULL` of its visible
 *     disc, the same ramp as the rules under the sun) times 1 - the evidence of sunlit surfaces in the frame (the lighting's
 *     `sunLitFraction` from `SUNLIT_EVIDENCE_FROM` to `_FULL`: a sunlit body or hull in view is a lit thing the emitter
 *     does not light);
 *   - the emitter is not the scene: 1 - rule 4's weight on its own coverage (`METER2_EMITTER_SCENE_FROM` to `_FULL`).
 * WHAT IT DOES: the hint is metered as if it were 2^(`EMITTER_LIGHTS_STOPS` x weight) times dimmer - in the histogram, the
 * prior's emitter term and rule 3 alike - so where the hint holds the frame's exposure (it stops the camera down from what
 * the frame asks without it) it holds it two stops more openly, and the flame goes to white through the shoulder; where it
 * does not hold it, the frame is metered by what it lights as before. Where such an emitter tells its region, rule 7's aim
 * by night aims its hottest part the same two stops higher (`EMITTER_AIM_PRE_EXPOSED` x 4 at full weight).
 * WHERE IT DOES NOT APPLY: by day (the sun at the camera: the weight is 0 exactly, nothing moves); an emitter that does
 * not say it lights the scene - the entry's sheath, the subject, which lights nothing, keeps rule 7's aim of round 5; an
 * emitter that fills the frame (rule 4); an interior view (its hints are the panes', `inside`). The renderer asks for the
 * rule by its stage `meterEmitterLights` (`MeterInput.emitterLights`; on in the game).
 */
export const EMITTER_LIGHTS_STOPS = 2;
/**
 * Rule 11's weight for one exterior hint (0..1). THE LEAD's CHOICE (b) OF ROUND picture-stability 8's TWO (2026-12-15, round
 * 9): IN A FRAME IN WHICH ONE HINT SAYS IT LIGHTS THE SCENE, EVERY EXTERIOR EMITTER's HINT IS DIMMED - the flame and what
 * glows with it, its steam and its cloud - not only the hint that says so (round 8 found the hint that holds the night
 * lift-off's exposure to be the steam's, 26,770 cd/m^2 with no word of its own, while the flame's, capped at 1,500, is
 * counted as glare). So: some exterior hint of the frame says it lights the scene, no sun lights the view, and THIS hint
 * is not the scene (rule 4 on its own coverage). By day 0 exactly; an interior hint never.
 */
export function emitterLightsWeight(m: Pick<MeterInput, 'sunVisibility' | 'sunLitFraction' | 'emissive'>, e: EmissiveHint): number {
  if (e.inside === true || !(e.coverage > 0)) return 0;
  if (!(m.emissive ?? []).some((h) => h.lights === true && h.inside !== true && h.coverage > 0)) return 0;
  const sun = smooth(SUNLIT_VISIBILITY_MIN, SUNLIT_VISIBILITY_FULL, m.sunVisibility);
  const sunlit = smooth(SUNLIT_EVIDENCE_FROM, SUNLIT_EVIDENCE_FULL, m.sunLitFraction ?? 0);
  return (1 - sun) * (1 - sunlit) * (1 - smooth(METER2_EMITTER_SCENE_FROM, METER2_EMITTER_SCENE_FULL, Math.min(1, e.coverage)));
}
/** The meter's input with rule 11 applied to its hints (`emitterLights`: every exterior hint of a frame in which one says it lights); without the rule or a hint that lights, the input. */
export function withEmitterLights(m: MeterInput): MeterInput {
  if (m.emitterLights !== true || m.kind === 'interior' || !m.emissive?.some((e) => e.lights === true && e.inside !== true)) return m;
  return { ...m, emissive: m.emissive.map((e) => {
    const w = emitterLightsWeight(m, e);
    return w > 0 ? { ...e, luminance: e.luminance * 2 ** (-EMITTER_LIGHTS_STOPS * w) } : e;
  }) };
}
/** The `q` quantile (by count) of the drawn emitter's samples within DRAWN_RANGE_STOPS of its level, cd/m^2 (null: nothing drawn). */
export function drawnPercentile(histogramDrawn: ArrayLike<number> | undefined, sampleCount: number, q: number): number | null {
  const drawn = drawnEmitter(histogramDrawn, sampleCount);
  if (!drawn || !histogramDrawn) return null;
  const floor = drawn.level / 2 ** DRAWN_RANGE_STOPS;
  const from = luminanceBin(floor);
  let total = 0;
  for (let i = from; i < HISTOGRAM_BINS; i++) total += histogramDrawn[i]!;
  if (!(total > 0)) return null;
  return binLuminance(percentileBin(histogramDrawn, from, total, q));
}

export interface MeterInput {
  /** Histogram of all lit geometry and of geometry within INTERIOR_RANGE. */
  histogram: ArrayLike<number>;
  histogramNear: ArrayLike<number>;
  /**
   * The same pixels, water without what its waves mirror of the sun and of the bodies that shine: what an exterior frame is
   * METERED by, so that the sun's path on the sea burns out. `histogram`, as shown, stays the evidence that the sun lights
   * the frame: over a bare sea nothing else is as bright as a surface in its beam. Absent: `histogram`.
   */
  histogramScene?: ArrayLike<number>;
  /**
   * Histogram of the sky pixels between LUMINANCE_FLOOR and SKY_METER_MAX (absent: none): what an interior
   * view sees of the sky through its windows, and what lights an exterior frame at twilight (`skyInAir`).
   */
  histogramSky?: ArrayLike<number>;
  /**
   * How deep the camera is in an atmosphere, 0..1 (0 above every atmosphere, 1 in its lower half), and the
   * share of the star's light that reaches the camera directly (the air's transmittance towards it x the
   * visible share of its disc): with them the sky counts in an exterior or map view when the direct sun is
   * nearly gone (`twilightSkyWeight`). Absent: 0 and 1 (the sky does not count).
   */
  skyInAir?: number;
  sunDirectShare?: number;
  /**
   * The light of the bodies that shine on the air here (lux, square to their beams, as it arrives at the camera) and how much
   * of the picture is that air, 0..1: what the air scatters of it is there where nothing else is lit, and would be a grey
   * sheet at the dark floor. Exterior and map views. Absent: no such light.
   */
  shine?: { illuminance: number; share: number };
  /**
   * The rules in use (RendererOptions.look): 2 or absent (DEFAULT_LOOK) = with the bounds on small bright
   * subjects and under a low sun (METER2_*, below); 1 = the meter as it was before them.
   */
  look?: 1 | 2;
  /**
   * The bound by the incident light (INCIDENT_MARGIN_EV; look 2's rules only). A meter input STATES it: absent
   * or false is the meter without the bound. The renderer asks for it by default since 2026-12-02
   * (INCIDENT_BOUND_DEFAULT, incidentBoundAsked).
   */
  incidentBound?: boolean;
  /**
   * How long a small emitter (METER2, rule 3) has stood in the frame, s: what it has earned by lasting.
   * Kept by the ExposureMeter; absent = 0 (a pulse).
   */
  emitterHeldSeconds?: number;
  /** Number of pixels the GPU sampled (lit or not). */
  sampleCount: number;
  /**
   * The share of the frame (of the sampled pixels) that is SUNLIT SURFACE, as the LIGHTING says (round
   * picture-stability 3; METER2 rule 8 (b)): each metered geometry pixel counts by the share of its light that the
   * sun's beam gives it (after the air, the eclipse, the cloud, the cascades and the contact shadow; lighting/
   * deferred.ts SUN_LIT_FORMAT, counted by the histogram pass). Emitters and what they light count nothing: city
   * lights, lamps, a flame and the ground it lights, a plasma sheath. Absent: 0 (nothing is known to be sunlit).
   */
  sunLitFraction?: number;
  /**
   * What the effects drew in the region of the largest emitter told to the meter (`EmissiveHint.region`), in an interior
   * view beyond the cabin: the sampled pixels there that the transparent pass made brighter by exposureMeter.ts
   * DRAWN_GAIN and more, binned by their luminance as shown (`drawnEmitter`). Absent or empty: nothing measured.
   */
  histogramDrawn?: ArrayLike<number>;
  /**
   * Rule 7 AIMS a large emitter's drawn light at the hue-true shoulder's top by night (EMITTER_AIM_*; round
   * picture-stability 4, item 3). Absent or false: rule 7 as before (a floor). The renderer states it from its stage
   * `meterEmitterAim`, ON in the game since round picture-stability 5 (the lead's acceptance of the night entry under
   * look 4 with the aim, 2026-12-15).
   */
  emitterAim?: boolean;
  /**
   * Rule 11: an emitter that lights the scene (`EmissiveHint.lights`) may clip by two stops by night (EMITTER_LIGHTS_STOPS;
   * round picture-stability 7). Absent or false: the meter without the rule (every recorded input as it was). The renderer
   * states it from its stage `meterEmitterLights`, on in the game.
   */
  emitterLights?: boolean;
  /**
   * Rule 9: an interior view's brightest tenth held at or under INTERIOR_TENTH_MAX pre-exposed (round picture-stability
   * 5). Absent or false: the cabin's metering without it. The renderer states it from its stage `meterCabinTenth`, on in
   * the game.
   */
  cabinTenth?: boolean;
  /**
   * Illuminance of the star at the camera (lux) and the fraction of its disc visible there. The renderer gives the
   * illuminance AFTER THE AIR on the way (`atmosphereTransmittanceAlong`, `sunThroughAir`), which is 0 where a solid body
   * stands between the camera and the star - a camera in a planet's shadow has no sun here.
   */
  sunIlluminance: number;
  sunVisibility: number;
  /**
   * THE SUN THAT LIGHTS A TOLD SURFACE (rule 10; request core-21, round picture-stability 8): the star's illuminance at the
   * camera's distance from it with nothing in the way - no body, no air - lux. A told sunlit surface outside every
   * atmosphere (Saturn's rings) is lit by it wherever the camera stands, in a planet's shadow too. The renderer states it
   * in a frame with a told surface (`lit`) only. Absent: `sunIlluminance` (round 6's rule 10 and every recorded input).
   */
  sunUnoccluded?: number;
  /** True when a sunlit body or vessel is inside the view frustum (from the snapshot, CPU). */
  litObjectInView: boolean;
  /**
   * RULE 12 (round picture-stability 9, item 4): a sunlit BODY (by its phase), the solar disc or a told sunlit surface is in
   * view - `litObjectInView` less the vessels, which count as lit whenever they stand in the sun, the side the camera sees
   * or not. Absent: as `litObjectInView` (every recorded input as it was).
   */
  litBodyInView?: boolean;
  /**
   * RULE 12: where nothing in the frame stands in the sun's beam (no lit body, disc or told surface: `litBodyInView` false;
   * no geometry at SUNLIT_SURFACE of a white card in that sun over SUNLIT_EVIDENCE_FROM to _FULL of the frame) and the sun
   * is at the camera, a vessel in the sun is a lit object only by what of it the frame shows lit, and a lit area dimmer than
   * the prior (a hull in its own shadow) counts by its share in the logarithm (LIT_FROM to LIT_FULL_BRIGHT): the exposure
   * opens for it, and with it the stars come out. Absent or false: without the rule. The renderer states it from its stage
   * `meterShadowOpens` (on in the game).
   */
  shadowOpens?: boolean;
  kind: ViewKind;
  /** CameraState.exposureCompensation (EV, positive = brighter image) and CameraState.minEv100. */
  exposureCompensation: number;
  minEv100: number | null;
  /**
   * TWO EXPOSURES IN AN INTERIOR VIEW (round picture-stability 9; `meterTwoExposures`): the number of
   * sampled pixels that are the CABIN's (G-buffer MATERIAL_ID.interior; every one, those under the luminance floor too),
   * with `histogramNear` the cabin's histogram at the cabin's true luminance (the meter's pass divides a cabin sample by
   * the cabin's exposure) and `histogram` every lit sample. Present in an interior view: the outside and the cabin are
   * metered apart (`outsideMeterInput`, `cabinMeterInput`; MeterResult.cabin). Absent, and in every other view: one
   * exposure, as before.
   */
  cabinSamples?: number;
  /** Emitters this frame: over sky pixels for exterior and map views; those marked `inside` for an interior view. */
  emissive?: readonly EmissiveHint[];
  /** Sunlit transparents this frame (`LitHint`, `withLitHints`): counted as lit geometry. Absent: none. */
  lit?: readonly LitHint[];
  /**
   * Illuminance (lux) of the sun at the camera AFTER the air it crosses, when its disc is in the frame and the
   * camera is above every atmosphere; absent otherwise. See SUN_IN_FRAME_MARGIN_EV.
   */
  sunInFrame?: number;
  /**
   * Sine of the sun's elevation above the horizon of the point under the camera on the nearest body (the dot
   * product of the local vertical there and the direction to the sun). Gates the bound from below under the
   * sun (SUNLIT_SHADOW_MIN_EV); absent: no such bound.
   */
  sunElevationSin?: number;
}

export interface MeterResult {
  targetEv100: number;
  litFraction: number;
  /** Weight of the histogram against the photometric prior, 0..1. */
  histogramWeight: number;
  evHistogram: number;
  evPrior: number;
  /**
   * Interior views: the part of the frame that is lit geometry beyond INTERIOR_RANGE, the EV100 an exterior
   * camera would choose for it, and the weight with which it stops the cabin's exposure down (0 elsewhere).
   */
  outsideFraction: number;
  evOutside: number;
  outsideWeight: number;
  /** Weight of the bound from below under the sun (SUNLIT_SHADOW_MIN_EV), 0..1; 0 in interior views. */
  sunlitFloor: number;
  /**
   * Interior views: the 90th percentile luminance of what the view shows beyond the
   * cabin (lit geometry beyond INTERIOR_RANGE and the sky), cd/m^2 (0 = none), and the weight, 0..1, with
   * which that counts as a bright outside seen through the windows (its share of the frame and how far it
   * stands over the cabin): the cabin's key and `interiorFarGain` follow it. Both 0 in exterior and map views.
   */
  farLevel: number;
  farWeight: number;
  /**
   * The bound by the incident light: its weight, 0..1 (0 with the switch off, in a cabin, at night,
   * with nothing in the sun's beam), and how far it moved the target, EV (0 or negative: a brighter frame).
   */
  incident: number;
  incidentEv: number;
  /**
   * TWO EXPOSURES (MeterInput.cabinSamples): the result itself is the OUTSIDE's (the frame's exposure),
   * `cabin` the cabin's own metering (its target the cabin's exposure), `outsideShare` the outside's share of the sampled
   * pixels. Absent with one exposure.
   */
  cabin?: MeterResult;
  outsideShare?: number;
}

/**
 * THE OUTSIDE OF AN INTERIOR VIEW WITH TWO EXPOSURES (round picture-stability 9; the lead's law of
 * 2026-12-15: in the cockpit the eye sees both - the world through the windows exposed as the chase view of the same
 * moment exposes it, the cabin as rule 9 exposes it, meeting at the window's frame). The exterior meter's input of what
 * is not the cabin: every lit sample less the cabin's (`histogram` - `histogramNear`), the sky as it is, every share
 * counted against THE OUTSIDE's samples (the sampled pixels less the cabin's): the hints the panes tell (`inside`) as
 * exterior hints with their coverage over those samples, a told sunlit surface the same way, the sunlit share the same
 * way. An unmarked exterior hint is not the interior view's (its provider does not know the windows). "Something lit is
 * in view" is the frame's (a sunlit vessel in the frustum, the one the eye sits in too: the chase view's own prior).
 * With no outside sample the prior alone.
 */
export function outsideMeterInput(m: MeterInput): MeterInput {
  const sampled = Math.max(0, m.sampleCount);
  const samples = Math.max(1, sampled - Math.max(0, Math.min(sampled, m.cabinSamples ?? 0)));
  const scale = sampled > samples ? sampled / samples : 1;
  const outside = (all: ArrayLike<number>): Float64Array => Float64Array.from({ length: HISTOGRAM_BINS }, (_, i) => Math.max(0, (all[i] ?? 0) - (m.histogramNear[i] ?? 0)));
  const { cabinSamples: _cabin, cabinTenth: _tenth, histogramDrawn: _panes, lit, emissive, ...rest } = m;
  return {
    ...rest,
    kind: 'external',
    histogram: outside(m.histogram),
    ...(m.histogramScene ? { histogramScene: outside(m.histogramScene) } : {}),
    histogramNear: new Float64Array(HISTOGRAM_BINS),
    sampleCount: samples,
    sunLitFraction: Math.min(1, (m.sunLitFraction ?? 0) * scale),
    emissive: outsideHints(emissive, scale),
    ...(lit ? { lit: lit.map((h) => ({ ...h, coverage: Math.min(1, h.coverage * scale) })) } : {}),
  };
}

/** The hints the panes tell (`inside`), as exterior hints of the outside: coverage x `scale` (sampled / outside samples), at most 1. */
export function outsideHints(emissive: readonly EmissiveHint[] | undefined, scale = 1): EmissiveHint[] {
  return (emissive ?? []).filter((e) => e.inside === true).map((e) => ({ luminance: e.luminance, coverage: Math.min(1, e.coverage * scale) }));
}

/**
 * THE CABIN OF AN INTERIOR VIEW WITH TWO EXPOSURES: the interior rules - the log-average key, the night
 * key, the highlight term, the bright areas (their shares against the frame's samples, as with one exposure), rule 9 -
 * over the cabin's samples alone, at their true luminance. Nothing of the outside: no far histogram, no sky, no hint, so
 * the terms the outside drove through the one exposure (cockpit-7's window stop-down, cockpit-16's key and the far gain)
 * have nothing to act on. `minEv100` is the frame's, not the cabin's.
 */
export function cabinMeterInput(m: MeterInput): MeterInput {
  const { cabinSamples: _cabin, histogramSky: _sky, histogramDrawn: _drawn, lit: _lit, ...rest } = m;
  return { ...rest, kind: 'interior', histogram: m.histogramNear, emissive: [], minEv100: null };
}

/** The sky counts in an exterior view from the end of nautical twilight (the sun 12 degrees under the horizon) and fully from the end of civil twilight (6 degrees). */
/**
 * The meter's rules of look 2 (the switch RendererOptions.look), for exterior
 * and map views. With look 1 none of them is evaluated; the cabin's metering has none.
 *
 * 1. THE SKY'S BULK IS HELD, BY ONE STOP AT MOST (lead decision of 2026-11-30; until then the
 *    sky was held whatever it cost: three stops over an overcast sea and at sunset, the sea and the ground
 *    near black). Inside an atmosphere the target is raised towards the exposure at which the sky's
 *    METER2_BULK_PERCENTILE (its 90th percentile: the glow about the sun is the rest) is shown at
 *    METER2_SKY_MAX pre-exposed (0.7: 217 of 255 with the camera curve), by how much of the frame is sky
 *    (none under METER2_SKY_SHARE_FROM, full from _FULL), within three bounds:
 *    (a) METER2_SKY_HOLD_MAX_EV (one stop) at most over the target the frame has without the rule: at
 *        sunset and at dawn the sky is held by its stop, as a photographer holds it, and what it would
 *        need beyond that (three there) runs to white. UNDER AN OVERCAST (as read in c) the stop is
 *        counted from what the frame asks for WITHOUT ITS HIGHLIGHTS (its mean and the prior; `evMeanOnly`
 *        below): nothing in such a frame is sunlit, what stands over its mean is the sea mirroring the
 *        bright band under the deck, the sky's own image, and that has already taken 0.8 of a stop from
 *        200 m up; a camera exposes for the sea there, and the sea is the same sea from 2 m and from
 *        200 m (0.079 and 0.078 pre-exposed; a full stop over the target would put the second at 0.045).
 *        Under a low sun what stands over the mean is the subject in the sun (a stack, two canopies) and
 *        has its own bound (rule 2); the sky's stop comes on top of it.
 *    (b) never over the daylight bound for that sun (sunny 16 of the sun as it arrives + SUNLIT_HIGHLIGHT_
 *        MAX_EV, while the rules under the sun hold): the frame without its sky is never shown darker than
 *        the darkest the meter shows it by day.
 *    (c) under an overcast the sky's bulk may stand at METER2_SKY_MAX_OVERCAST (0.95: 243 of 255) before
 *        the rule acts at all: a camera exposes for the sea and the ground there and lets the sky run to
 *        near white. The meter is not told of the clouds; it reads an overcast from the frame: the sun
 *        stands well up (the elevations of the bound from below, SUNLIT_ELEVATION_*), no geometry in the
 *        frame is as bright as a surface in its beam (SUNLIT_SURFACE and SUNLIT_EVIDENCE_*, the evidence
 *        of that bound), and the sky is dim for that sun: its median under METER2_OVERCAST_SKY_FULL of a
 *        white card on the ground in the beam (the game's overcasts: 0.08 to 0.14; a clear sky with its
 *        horizon in the frame: 0.19 to 0.23), none from METER2_OVERCAST_SKY_NONE.
 *    By day it never binds (a clear sky's bulk stands at 0.3 to 0.4 at the daylight exposure).
 * 2. UNDER A LOW SUN, A SMALL BRIGHT SUBJECT DOES NOT SET THE EXPOSURE. By day the highlight term is held
 *    to a quarter stop over the frame's mean and the prior (SUNLIT_SPOT_MAX_EV), and the prior is the frame
 *    (sunny 16). Under a low sun the prior is still sunny 16 for THAT sun, three stops over a sea that the
 *    sky lights: two sunlit canopies, one per cent of the frame, took the target there (8.9 -> 12.5, the
 *    sea black for eight seconds). And where the sky counts (twilight) the rules under the sun are off
 *    altogether. So, inside an atmosphere, with the sun between METER2_LOW_SUN (full under 10 degrees, none
 *    from 25: where the bound from below, SUNLIT_ELEVATION_*, takes over) and the end of twilight, and
 *    wherever the sky counts: what stands more than METER2_SUBJECT_STOPS over the METER2_SUBJECT_PERCENTILE
 *    of the metered pixels (their 75th percentile: the canopies were 13 % of the lit pixels) counts at that
 *    level in the mean, and the highlight term may raise the target by
 *    METER2_HIGHLIGHT_MAX_EV at most over what the mean and the prior ask for (their blend by the
 *    histogram's weight). What is brighter clips, as it does by day. It holds for a frame that is a scene
 *    (lit pixels over METER2_SCENE_LIT_FROM to _FULL of it: the sea, the ground), not for a lit subject in
 *    a dark frame (a capsule against the night: its bright part is what the picture is of).
 * 3. A SMALL EMITTER DOES NOT SET THE EXPOSURE EITHER. An emitter hint that covers up to
 *    METER2_EMITTER_SMALL of the frame (a thruster's flash is told with its glare, 1.1 to 1.8 %) may raise the
 *    target by METER2_EMITTER_SMALL_EV over what the frame without emitters asks for; from
 *    METER2_EMITTER_FREE it is not bounded (a flame beside the camera, a plasma sheath). The frame without
 *    the emitter counts as no darker than METER2_EMITTER_DARK_EV there (2: where a hull stands in its own
 *    faint light; a frame that is dark but for a pulse is not exposed for starlight while the pulse is in
 *    it, and no longer for the pulse either: 4, not 11.8). An emitter that LASTS earns its exposure: the
 *    bound rises by METER2_EMITTER_FOLLOW_EV_PER_S for every second it has stood in the frame and falls at
 *    the same rate while it is gone (MeterInput.emitterHeldSeconds, kept by the ExposureMeter), so a
 *    distant flame that burns for seconds is exposed for, and a train of pulses earns nothing. Before,
 *    each thruster pulse of a night entry took the target from 1.7 to 11.8 and back.
 * 4. AN EMITTER THAT FILLS THE FRAME IS THE SCENE, whatever the sun. The rules under the sun (the cap half
 *    a stop over sunny 16, the quarter stop for what is over white) assume that nothing in the frame is
 *    brighter than what the sun lights. From METER2_EMITTER_SCENE_FROM to _FULL of the frame covered by one
 *    emitter they let go: a sheath a quarter of the frame wide under a sun that has just come over the limb
 *    (3,000 lux) is exposed for, not held at that sun's sunny 16, ten stops too open.
 * 6. THE SUN BEHIND THE LIMB'S AIR DOES NOT LIGHT THE FRAME (round picture-stability, request core-12, B08).
 *    The rules under the sun (the highlight cap over sunny 16, the bound from below, the incident-light bound)
 *    held from the solar disc's visible share alone (`sunVisibility`: the mean sphere, no air). Above every
 *    atmosphere, at an orbital sunrise, the disc crosses the geometric limb while its light is still taken by
 *    the limb's air: the illuminance after the air (`sunIlluminance`, the transmittance along the disc's centre
 *    ray) is 0 or a few thousandths of the sun's, and the rules bound the exposure at sunny 16 of THAT light -
 *    the target fell to EV_MIN for the three seconds of the crossing and the frame went white (EV 5.2 to -2.3
 *    in the measure's sunrise from 400 km; then back to 6 in one step). Above the air the rules now hold by the
 *    share of the star's light that arrives (`sunDirectShare`: the visible share x the transmittance), with the
 *    weights the sky's rule has for the same light inside an atmosphere (SKY_SUN_FULL to SKY_SUN_NONE: none
 *    under half a per cent, whole from five): through the crossing the frame is metered as it was before it
 *    (as without a sun), and the rules come in as the light clears the air. With the air out of the way
 *    (the transmittance 1: the sun high over the limb, the Moon, a far camera) the share is the visible share,
 *    and nothing changes there (the rules start at SUNLIT_VISIBILITY_MIN = 0.05 of the disc, where this weight
 *    is already whole). Inside an atmosphere the sky's weight lets them go (twilightSkyWeight), and high up, where
 *    that weight is small, they go with the last of the star's light (sunArrivesWeight). Beside an emitter they come
 *    in with the light itself: the first rim of the sun lights next to nothing, and a glow far outshines it.
 * 7. A LARGE EMITTER IS NEVER EXPOSED MORE OPENLY THAN ITS OWN LIGHT ALLOWS (round picture-stability, request
 *    core-12, B09). Whatever else the frame holds (a sun just over the limb and the bounds under it, a dark
 *    hull, the night), the target is at least the emitter's own exposure - the one that puts its luminance at
 *    the highlight cap (HIGHLIGHT_CAP x mid-grey), as the prior's emitter term does - less
 *    METER2_EMITTER_OWN_STOPS, by the share of the frame it covers: none under METER2_EMITTER_SCENE_FROM (where
 *    rule 4 begins to call it the scene; a daylight flame of a few per cent of the frame still clips),
 * whole from METER2_EMITTER_OWN_FULL. Between the two, rule 4 lets the bounds under the sun go
 *    by half while they still pulled the target half way down to that sun's sunny 16: the trailer's sunrise
 *    entry (c22) fell by about seven stops while the sheath covered a tenth of the frame and more, and the sheath
 *    was a white fireball from 16 to 120 m. It is a floor: it only stops down, and the top of the scale
 *    (METER2_EV_MAX) still holds. THE SHARE AND THE LUMINANCE ARE THOSE OF WHAT IS DRAWN (round picture-stability 3,
 *    the lead's word; `drawnEmitter`, DRAWN_RANGE_STOPS): where the frame draws the emitter wider than its hint says
 *    (the transparent pass against the histogram pass, in the emitter's region), its share of the frame here and in
 *    rule 4 is the drawn share, and its luminance the drawn level.
 * 8. THE SHARES THAT SWITCHED ARE WEIGHTS (round picture-stability 2, lead decision of 2026-12-08; B07). Two parts
 *    of the meter switched at a share of the frame, and both now weigh by it, in the logarithm of the share
 *    (`shareWeight`), so that lit ground, however little, pulls the exposure in proportion and no phase of the
 *    jitter can flip a rule from one frame to the next:
 *    (a) "something lit is in view" (LIT_PRESENT, 0.02 %): a switch between the dark floor and sunny 16 for the
 *        prior, and on or off for the rules under the sun; now a weight over the decade under it.
 *    (b) the histogram against the prior for a lit area BRIGHTER than the prior asks for (LIT_PRIOR_ONLY, 0.5 %):
 *        nothing under it, then linear in the share to LIT_FULL_BRIGHT (2 %); now, FOR SUNLIT GROUND, from LIT_FROM
 *        (0.05 %) to 2 % in the logarithm of the share (`histogramWeightOf`) WHERE THE SUN DOES NOT LIGHT THE SCENE
 *        (by the weight of the rules under the sun: by day, where the prior is sunny 16, and in a cabin, as before).
 *        THE SHARE THAT ENTERS THE LOG WEIGHT IS THE SHARE OF THE FRAME THAT IS SUNLIT SURFACE, AS THE LIGHTING SAYS
 *        (`MeterInput.sunLitFraction`: each metered geometry pixel by the share of its light the sun's beam gives
 *        it; round 3, the lead's corrected decision): the weight is for geometry the sun lights and for nothing
 *        else. Emitters and what they light - city lights, lamps, a plume and the ground it lights, a plasma
 *        sheath - keep the weight they had before round 2 (the linear ramp from 0.5 %) and the rules they had (the
 *        prior's emitter term, rules 3, 4 and 7). Round 2 took the lit share whatever lit it: the night side's
 *        city lights from orbit (0.82 % of the frame) took leo-night from EV -5.06 to 0.75 and the reference's
 *        stars, Milky Way and airglow under black; a night lift-off's flame-lit apron took the target to EV 15.
 *        THE LOG WEIGHT IS ON THE BRIGHT SIDE ONLY (round 2's deviation from the decision's words, kept and said
 *        here): a lit area dimmer than the prior keeps its linear ramp from 0.5 % (the crescent's
 *        unit case: a dim sparse area must not open the exposure, it is shown dark, never washed).
 *    (c) THE METER'S SUN IS THE PICTURE'S DISC SHARE WHERE THE DISC IS IN THE FRAME (round 2's second deviation,
 *        kept and said here; renderer.ts `meterSunVisibility`, exposureMeter.ts `discVisibility`, summed over the
 *        jitter's cycle, DISC_CYCLE): not the larger of the picture's and the reference spheres' shares (round 1's).
 *        Where no point of the disc is in the frame, or only behind something near, the spheres' exact share decides. Its two cases are the two lunar
 *        sunrises from orbit of the measure (pictureStability.spec.ts): f-sunrise-moon, the terrain HIGHER than the
 *        sphere (the sphere let a sun up the picture did not show for 0.65 deg: a near-black frame, then 13 EV in a
 *        second), and f-sunrise-moon-low, the terrain LOWER (Mare Smythii's limb: the picture shows the disc 0.6 deg
 *        before the sphere; the meter follows the picture, no white frame).
 *    Not changed, each already a smooth weight over its span or not a share of lit ground: the ramp of a lit area
 *    dimmer than the prior (0.5 to 10 %, linear: see LIT_FULL), the evidence of sunlit surfaces for the bounds
 *    under the sun (SUNLIT_EVIDENCE_*, a decade), the emitter's share in the prior (EMISSIVE_FULL), rules 1 (the
 *    sky's share), 2 (the scene's lit share), 3 and 4 (the emitter's), 7, the cabin's (INTERIOR_*), and the lit
 *    range (LIT_RANGE_EV under the brightest half per cent of the metered pixels). Lowering their starts would
 *    undo what each was made for (a daylight flame of a few per cent would release the bounds under the sun, a
 *    thruster's flash would set the exposure, a sea's glints would drop the sunlit sea from the lit range), and
 *    every daylight frame would move.
 * 9. THE CABIN'S BRIGHTEST TENTH IS HELD AT OR UNDER 0.6 PRE-EXPOSED (round picture-stability 5, the lead's decision of
 *    2026-12-15): the one rule of this list for INTERIOR views, of every look; INTERIOR_TENTH_* above, where it is said
 *    in full. A smooth floor on the cabin's target: it never opens the camera.
 * 10. A TOLD SUNLIT SURFACE BRINGS THE INCIDENT-LIGHT BOUND OF THE SUN THAT LIGHTS IT (round picture-stability 6, request
 *    core-17, the lead's decision of 2026-12-15; `MeterInput.lit`, `LitHint`). The incident-light bound holds by the sun
 *    AT THE CAMERA; a sunlit transparent told with `addLitHint` (Saturn's rings) is lit by the unoccluded sun wherever the
 *    camera stands. So, where the meter's input asks for the incident-light bound, the told surfaces in that sun's beam
 *    (luminance at SUNLIT_SURFACE of a white card in it and more, over SUNLIT_EVIDENCE_FROM to _FULL of the frame) hold
 *    the exterior target no darker than sunny 16 of the unoccluded sun + INCIDENT_MARGIN_EV - also from inside a planet's
 *    shadow, where the bound at the camera has no weight (the rings alone: EV 9.54 -> 8.63, as with the camera in the sun).
 *    THE UNOCCLUDED SUN IS THE SUN AT THE SURFACE, NOT THE LIGHT AT THE CAMERA (round picture-stability 8;
 *    `MeterInput.sunUnoccluded`): the star's illuminance at the camera's distance with no body and no air in the way - for
 *    the rings within 0.3 % of the sun at the rings from 37 radii (0.5 % from Iapetus's orbit); for a told surface inside an air it
 *    would stand too high, which makes the bound weaker, never wrong. Round 6 took `sunIlluminance`, which the renderer
 *    gives after the solid body: 0 lux in a planet's shadow, so every told surface was "in the beam" of no sun and the
 *    bound was sunny 16 of nothing - the rule itself sent the target to EV_MIN and the rings burned white with the stars
 *    up. No sun at all (0 lux): no rule. Not at twilight where the sky counts, not where one emitter fills the frame (rule
 *    4), never in a cabin; without a told surface nothing changes. SINCE ROUND picture-stability 9 (the
 *    lead's ruling): THE SEAT IS TOLD_SEAT_EV (a white card at 0.59 pre-exposed, sunny 16 + 0.767), and it SETS the target by
 *    the rule's weight from either side (until then a bound at + INCIDENT_MARGIN_EV that only brightened: a giant's disc
 *    stood at the cap under the sun or the general bound, its zones in the shoulder); a giant's deck tells its lit disc
 *    (`LitHint.geometry`: evidence and seat only, no pixel added).
 * 12. WITH NOTHING IN THE SUN'S BEAM, A HULL IN ITS OWN SHADOW OPENS THE EXPOSURE (round picture-stability 9, item 4;
 *    `MeterInput.litBodyInView`, `shadowOpens`, where they are said in full): no sunlit body, disc, told surface or
 *    geometry in the beam in the frame, the sun at the camera: a vessel is a lit object only by what of it the frame shows
 *    lit, and a lit area dimmer than the prior counts by its share in the logarithm. The stars come out with it.
 */
export const METER2_EMITTER_OWN_STOPS = 1;
export const METER2_EMITTER_OWN_FULL = 0.15;
export const METER2_BULK_PERCENTILE = 0.9;
export const METER2_SKY_MAX = 0.7;
export const METER2_SKY_MAX_OVERCAST = 0.95;
export const METER2_SKY_HOLD_MAX_EV = 1;
export const METER2_OVERCAST_SKY_FULL = 0.15;
export const METER2_OVERCAST_SKY_NONE = 0.2;
export const METER2_SKY_SHARE_FROM = 0.02;
export const METER2_SKY_SHARE_FULL = 0.1;
export const METER2_SUBJECT_PERCENTILE = 0.75;
export const METER2_SUBJECT_STOPS = 2;
export const METER2_HIGHLIGHT_MAX_EV = 1;
export const METER2_EMITTER_SMALL = 0.02;
export const METER2_EMITTER_FREE = 0.06;
export const METER2_EMITTER_SMALL_EV = 2;
export const METER2_EMITTER_DARK_EV = 2;
export const METER2_EMITTER_FOLLOW_EV_PER_S = 4;
export const METER2_SCENE_LIT_FROM = 0.1;
export const METER2_SCENE_LIT_FULL = 0.3;
export const METER2_EMITTER_SCENE_FROM = 0.1;
/**
 * The top of the scale with look 2: WHAT THE BRIGHTEST EMITTER OF THE GAME NEEDS, WITH A STOP OF MARGIN (round
 * picture-stability 2, lead decision of 2026-12-08; B09). The brightest emitter is the entry's plasma sheath: its
 * luminance goes with the heat flux to the power 1.3 (plumes.json `reentry`), 9.0e5 cd/m^2 at the flux its data
 * is stated for (3 MW/m^2; the lunar return's peak, qa-entry, is 2.52 MW/m^2 and 7.2e5 cd/m^2). Its hint is
 * half of that (one stop: the layer seen square on), and a frame filled by it, the chase camera at 16 m, asks
 * for the hint's own exposure (the highlight cap) and the histogram's mean term about one stop over it: EV
 * 19.63 at the lunar return's peak (measured, round 1), 19.96 at the stated flux. One stop over the latter: 21.
 * Until then the top was 18 (between the curve A/B's two pictures, out/screens/core-support/curve-ab/
 * 10-entry.png): from 72 km on the night entry's target sat there and the sheath was a white ball at 16 m. The
 * emitters are not dimmed to fit; METER2 rule 7 floors a large emitter's exposure at its own less a stop.
 * Nothing by day reaches the old top (no emitter is reported to the meter in daylight, and the rules under the
 * sun hold every lit frame within half a stop of sunny 16, 15.05 at the Earth's distance from the sun).
 */
export const METER2_EV_MAX = 21;

/**
 * THE INCIDENT-LIGHT BOUND (`MeterInput.incidentBound`). THE RENDERER ASKS FOR IT BY DEFAULT since 2026-12-02
 * (lead decision; INCIDENT_BOUND_DEFAULT below). It is turned OFF, which is the meter as it was until then
 * and is kept for one round, by RendererOptions.incidentBound: false, by `coreincident=0` in a page's
 * address or by VITE_CORE_INCIDENT=0 in the env of the page's server. The meter reads
 * reflected light, and a frame that is mostly a sunlit white subject (a cloud deck from orbit, snow, the
 * Moon's surface) drags that subject towards the middle: the rules under the sun let the highlight term stop
 * a daylight frame down to sunny 16 + SUNLIT_HIGHLIGHT_MAX_EV, where a perfect white diffuser square to the
 * sun stands at 0.71 pre-exposed and a cloud top at light grey. A camera operator there meters the INCIDENT
 * light: nothing diffuse can be brighter than a white surface in full sun, and that surface belongs at
 * sunlit white. So, while the sun directly lights what is in the frame, the exposure is never darker than
 *
 *   EV100 = sunny16Ev(the sun's illuminance at the camera) + INCIDENT_MARGIN_EV
 *
 * which is where a perfect white diffuser square to that sun stands at 2^-margin (0.93) pre-exposed, a tenth
 * of a stop under sunlit white (1.0, where the display curve's long shoulder begins): the margin keeps a
 * real white (albedo 0.9) off the shoulder. It is a bound on one side: it only ever makes a frame brighter.
 *   - The illuminance is the one the meter already has (`sunIlluminance x sunVisibility`): the star's at the
 *     camera's distance from it (at Mars the bound is 1.2 stops lower with the light), times the visible
 *     share of its disc (an eclipse, a limb), after the air on the way (a camera in space: all of it; inside
 *     an atmosphere: what it takes beyond a clear air mass under a high sun, `sunThroughAir`). It is the
 *     light AT THE CAMERA, not at each subject, and the meter is not told of clouds: under a cloud that
 *     dims the direct sun the bound stands too high by the cloud's transmittance, which makes it weaker,
 *     never wrong (it cannot brighten a frame beyond what the unclouded sun would allow).
 *   - "The sun directly lights what is in the frame" is read from the frame as the bound from below reads
 *     it: geometry at SUNLIT_SURFACE of a white card in that sun and more, over SUNLIT_EVIDENCE_FROM to
 *     SUNLIT_EVIDENCE_FULL of the frame. Under an overcast, in a shadow and at night nothing is in the
 *     beam and there is no bound.
 *   - Its weight is the weight of the rules under the sun (`sunlit`): none in a cabin, none at twilight
 *     where the sky is what lights the frame, none where one emitter fills the frame (METER2 rule 4: a
 *     sheath is the scene). Emitters, the sun's disc and glints are not its subjects: they do not move it,
 *     and what of them stands over white clips or rolls off on the shoulder.
 * It acts on the target after the sky rule (which may stop a frame down for its sky by one stop: under
 * the bound that stop ends at the incident exposure too) and before the camera's own compensation and floor.
 */
export const INCIDENT_MARGIN_EV = 0.1;
/**
 * RULE 10's SEAT (the lead's ruling of 2026-12-15 on the giants' round 5 sheet: its third column, "two
 * thirds of a stop less light"): a told sunlit surface's incident reading puts a white card under that sun at
 * 2^-0.767 = 0.59 pre-exposed - sunny 16 + 0.767 (Jupiter 11.06, Saturn 9.31 on the sheet's pages) - not at the general
 * bound's 0.93: a photographer exposes a sunlit world for its brightest ground under white; what is whiter than the knee
 * is in the shoulder by the scene's own doing (a glint, an ice cap), never by the seat. The general bound (frames without
 * a told surface: every Earth and Moon view) keeps INCIDENT_MARGIN_EV.
 */
export const TOLD_SEAT_EV = 0.767;

/** The renderer's default for the incident-light bound: on (lead decision of 2026-12-02; it was a candidate, off, for a day). */
export const INCIDENT_BOUND_DEFAULT = true;

/**
 * Whether a renderer asks its meter for the incident-light bound: the option when it is given
 * (RendererOptions.incidentBound), else the switch (`coreincident` in the page's address, VITE_CORE_INCIDENT
 * in the env of the page's server: '0' is off, '1' is on), else the default. Anything else the switch says
 * is the default.
 */
export function incidentBoundAsked(option: boolean | undefined, switchValue: string | null | undefined): boolean {
  if (option !== undefined) return option;
  if (switchValue === '0') return false;
  if (switchValue === '1') return true;
  return INCIDENT_BOUND_DEFAULT;
}

/** True when the meter is told of an emitter outside a cabin and the largest of them is small (METER2, rule 3). */
export function smallEmitterInFrame(emissive: readonly EmissiveHint[] | undefined): boolean {
  let largest = 0;
  for (const e of emissive ?? []) if (!e.inside && e.luminance >= LUMINANCE_FLOOR && e.coverage > 0) largest = Math.max(largest, Math.min(1, e.coverage));
  return largest > 0 && largest < METER2_EMITTER_FREE;
}
export const METER2_EMITTER_SCENE_FULL = 0.2;

export const TWILIGHT_SKY_FROM = Math.sin((-12 * Math.PI) / 180);
export const TWILIGHT_SKY_FULL = Math.sin((-6 * Math.PI) / 180);

/**
 * The sky counts in an exterior view once less than this share of the star's clear light reaches the camera
 * directly, and fully from the lower one. Over the Earth's ground (the game's air, luminance-weighted: 0.076
 * of the sun at 2.3 degrees, 0.062 at 2, 0.041 at 1.5, 0.023 at 1, 0.010 at a half, 0.003 on the horizon)
 * that is the sun between 1.6 degrees and half a degree over the horizon: the frames with the sun 2 degrees
 * up and more are metered as before. From 7 km up 0.16 of it still arrives with the sun on the horizon: there
 * the sky comes in as the disc sets.
 */
export const SKY_SUN_FULL = 0.005;
export const SKY_SUN_NONE = 0.05;

/**
 * Weight, 0..1, with which the sky's pixels (`histogramSky`) count as lit pixels of an exterior or map view
 * and the rules under the sun let go: the camera's depth in an atmosphere
 * (`skyInAir`) x how little of the star's light still arrives directly (`sunDirectShare`: the sun on the
 * horizon behind forty air masses, its disc under it, a mountain or the Moon in front of it) x twilight
 * (the sun less than 6 degrees under the horizon; nothing from 12 degrees: the night sky, its stars and the
 * night floor are not touched). 0 without a sky histogram, the direct share or the sun's elevation.
 */
export function twilightSkyWeight(m: Pick<MeterInput, 'histogramSky' | 'skyInAir' | 'sunDirectShare' | 'sunElevationSin'>): number {
  if (!m.histogramSky || m.sunElevationSin === undefined || m.sunDirectShare === undefined) return 0;
  const inAir = Math.max(0, Math.min(1, m.skyInAir ?? 0));
  if (inAir === 0) return 0;
  const weakSun = 1 - smooth(SKY_SUN_FULL, SKY_SUN_NONE, m.sunDirectShare);
  return inAir * weakSun * smooth(TWILIGHT_SKY_FROM, TWILIGHT_SKY_FULL, m.sunElevationSin);
}

/**
 * METER2, rule 6: the weight, 0..1, with which the rules under the sun hold: how much of the star's light arrives
 * directly (`sunDirectShare`). Above every atmosphere between SKY_SUN_FULL (none) and SKY_SUN_NONE (whole); inside one
 * the sky's weight lets the rules go over that range, and here they go where next to nothing arrives, however thin the
 * air round the camera: a bound at what the sun gives is then a bound at nothing. 1 without the share and with look 1.
 * `emitter`: the weight, 0..1, with which an emitter counts in the frame. The rules hold the exposure at the sunlit scene,
 * and beside an emitter there is such a scene only as far as the light has come: they hold in proportion to it, up to the
 * light of clear air (SUN_AIR_CLEAR). In proportion, because sunny 16 falls with the logarithm of the light: so the
 * target goes from the emitter's to the sunlit scene's with no more than half a stop under both, however far apart they are.
 */
export function sunArrivesWeight(m: Pick<MeterInput, 'skyInAir' | 'sunDirectShare' | 'look'>, emitter = 0): number {
  if ((m.look ?? DEFAULT_LOOK) === 1 || m.sunDirectShare === undefined) return 1;
  const arrives = (m.skyInAir ?? 0) > 0 ? smooth(SKY_SUN_FULL / 5, SKY_SUN_FULL, m.sunDirectShare) : smooth(SKY_SUN_FULL, SKY_SUN_NONE, m.sunDirectShare);
  return arrives * (1 - emitter * (1 - Math.min(1, m.sunDirectShare / SUN_AIR_CLEAR)));
}

/** Scratch: the far histogram of an interior view, the same with the sky, and an exterior frame without what is brighter than sunlit white. */
const FAR = new Float64Array(HISTOGRAM_BINS);
const SEEN = new Float64Array(HISTOGRAM_BINS);
const SUNLIT = new Float64Array(HISTOGRAM_BINS);

const smooth = (a: number, b: number, x: number): number => {
  const t = Math.max(0, Math.min(1, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

/**
 * Target EV100 for one frame (before temporal adaptation).
 *
 * Exterior and map views meter the arithmetic mean of the lit range (a lit object on black must not be
 * rendered grey) and protect highlights. An interior view meters the geometry within INTERIOR_RANGE by its
 * LOG-AVERAGE over everything above the luminance floor: a sun patch that comes through a window is several
 * hundred times brighter than the cabin it falls into, and an arithmetic mean would expose for the patch
 * and leave the cabin black. On top of the log-average (docs/requests/
 * cockpit-5.md, cockpit-6.md): a dim cabin out of the sun gets a darker key (night is displayed as night), and the cabin's highlights
 * count with a cap twelve times looser than outside and a bound on how far they may stop the camera down,
 * so that the cabin is exposed between its shade and its sun patch, as a photograph taken inside is. The
 * windows are farther than the range and blow out, until what is seen through them fills a tenth of the
 * frame and more: then the exposure is stopped down towards what an exterior camera would choose for it
 * (INTERIOR_WINDOW_FROM / _FULL), and the window frame goes to a silhouette.
 *
 * The histogram is taken BEFORE the transparent pass: it holds what is lit (terrain, water,
 * clouds, hulls, and whatever a plume lights), not what emits in front of it. A flame, a splash crown or a
 * fireball drawn over geometry reaches the meter the same way as one over the sky: through a hint.
 *
 * Emitters (`emissive`) are not in the histogram, which holds geometry only. In an exterior or
 * map view they are added to it as if they were lit pixels of their luminance and coverage (so a plume is
 * metered alike in front of the ground and in front of space), and they raise the prior: an emitter that
 * covers EMISSIVE_FULL of the frame is exposed so that it stays below the highlight cap, a smaller one in
 * proportion. Without that a trail or a fireball against a night sky is rendered at the dark-adapted
 * exposure, saturates and blooms over the whole frame.
 *
 * Under the sun the exterior target is bounded on both sides of sunny 16: from above by
 * SUNLIT_HIGHLIGHT_MAX_EV, from below by SUNLIT_SHADOW_MIN_EV while sunlit surfaces are in
 * the frame and the sun stands well above the horizon; and what is brighter than the sun can
 * light anything (flame-lit ground, glints, emitters) moves it by SUNLIT_SPOT_MAX_EV at most.
 *
 * Twilight: where the direct sun is nearly gone inside an atmosphere, an
 * exterior or map view is metered twice, as above and with the sky's pixels counted and the rules under the
 * sun let go, and the two targets are mixed by `twilightSkyWeight`.
 */
export function meterExposure(input: MeterInput): MeterResult {
  // (Two exposures in an interior view, request core-22: the outside by the exterior rules over its own samples - the
  // frame's exposure - and the cabin by the interior rules over its own.)
  if (input.kind === 'interior' && input.cabinSamples !== undefined) {
    const outside = meterExposure(outsideMeterInput(input));
    const sampled = Math.max(0, input.sampleCount);
    const outsideShare = sampled > 0 ? Math.max(0, sampled - Math.min(sampled, Math.max(0, input.cabinSamples))) / sampled : 0;
    return { ...outside, cabin: meterExposure(cabinMeterInput(input)), outsideShare };
  }
  // (Sunlit transparents are lit geometry to every rule. Rule 11: an emitter that lights the scene is
  // metered two stops dimmer by night. Without them the input is the input.)
  const m = withEmitterLights(withLitHints(input));
  const weight = m.kind === 'interior' ? 0 : twilightSkyWeight(m);
  if (weight <= 0) return meterOnce(m, false);
  const sky = meterOnce(m, true);
  if (weight >= 1) return sky;
  const base = meterOnce(m, false);
  const mix = (a: number, b: number): number => a + (b - a) * weight;
  return {
    ...base,
    targetEv100: mix(base.targetEv100, sky.targetEv100),
    litFraction: mix(base.litFraction, sky.litFraction),
    histogramWeight: mix(base.histogramWeight, sky.histogramWeight),
    evHistogram: mix(base.evHistogram, sky.evHistogram),
    evPrior: mix(base.evPrior, sky.evPrior),
    sunlitFloor: mix(base.sunlitFloor, sky.sunlitFloor),
    incident: mix(base.incident, sky.incident),
    incidentEv: mix(base.incidentEv, sky.incidentEv),
  };
}

/** One metering: `withSky` counts the sky's pixels as lit ones and lets the rules under the sun go (exterior and map views at twilight). */
function meterOnce(m: MeterInput, withSky: boolean): MeterResult {
  if ((m.look ?? DEFAULT_LOOK) !== 1 && m.kind !== 'interior') {
    // Look 2, rule 3: a small emitter may raise the target by METER2_EMITTER_SMALL_EV over the frame without emitters.
    let largest = 0;
    for (const e of m.emissive ?? []) if (!e.inside && e.luminance >= LUMINANCE_FLOOR && e.coverage > 0) largest = Math.max(largest, Math.min(1, e.coverage));
    const free = smooth(METER2_EMITTER_SMALL, METER2_EMITTER_FREE, largest);
    if (largest > 0 && free < 1) {
      const all = meterFrame(m, withSky);
      const none = meterFrame({ ...m, emissive: (m.emissive ?? []).filter((e) => e.inside) }, withSky);
      // (Towards "not bounded" over the range of the scale: 24 stops.) The frame without the emitter counts
      // as no darker than METER2_EMITTER_DARK_EV (a frame that is dark but for the emitter is not exposed
      // for starlight while the emitter is in it), and an emitter that lasts earns its exposure.
      const bound = Math.max(none.targetEv100, METER2_EMITTER_DARK_EV) + METER2_EMITTER_SMALL_EV + METER2_EMITTER_FOLLOW_EV_PER_S * Math.max(0, m.emitterHeldSeconds ?? 0) + free * (EV_MAX - EV_MIN);
      return all.targetEv100 > bound ? { ...all, targetEv100: bound } : all;
    }
  }
  return meterFrame(m, withSky);
}

function meterFrame(m: MeterInput, withSky: boolean): MeterResult {
  const interior = m.kind === 'interior';
  // Interior: what lies beyond the cabin (the far histogram), for the key, the far exposure and the window rule.
  let far: HistogramStats | null = null;
  let seen: HistogramStats | null = null;
  let farLevel = 0;
  let farWeight = 0;
  if (interior) {
    let total = 0;
    for (let i = 0; i < HISTOGRAM_BINS; i++) {
      FAR[i] = Math.max(0, m.histogram[i]! - m.histogramNear[i]!);
      SEEN[i] = FAR[i]! + (m.histogramSky ? m.histogramSky[i]! : 0);
      total += SEEN[i]!;
    }
    // Emitters the panes show are part of what is seen beyond the cabin: the histogram
    // is taken before the transparent pass and does not hold them.
    for (const e of m.emissive ?? []) {
      if (!e.inside || !(e.luminance >= LUMINANCE_FLOOR) || !(e.coverage > 0)) continue;
      const pixels = Math.min(1, e.coverage) * m.sampleCount;
      const bin = luminanceBin(e.luminance);
      SEEN[bin] = SEEN[bin]! + pixels;
      total += pixels;
    }
    far = histogramStats(FAR, m.sampleCount);
    seen = histogramStats(SEEN, m.sampleCount);
    if (total > 0) farLevel = binLuminance(percentileBin(SEEN, 0, total, 0.9));
  }
  let histogram = interior ? m.histogram : (m.histogramScene ?? m.histogram);
  let emitterCoverage = 0;
  let emitterLargest = 0;
  let emitterLuminance = 0;
  // (METER2, rule 7: the luminance of the emitter that covers the most of the frame.)
  let largestLuminance = 0;
  if (!interior && m.emissive && m.emissive.length > 0) {
    const h = Float64Array.from(histogram);
    for (const e of m.emissive) {
      if (e.inside || !(e.luminance >= LUMINANCE_FLOOR) || !(e.coverage > 0)) continue;
      const coverage = Math.min(1, e.coverage);
      h[luminanceBin(e.luminance)] = h[luminanceBin(e.luminance)]! + coverage * m.sampleCount;
      emitterCoverage += coverage;
      if (coverage > emitterLargest) largestLuminance = e.luminance;
      emitterLargest = Math.max(emitterLargest, coverage);
      emitterLuminance = Math.max(emitterLuminance, e.luminance);
    }
    histogram = h;
  }
  // (METER2 rules 4 and 7: the largest emitter's share of the frame and its level as DRAWN, where the drawing covers
  // more than its hint says: round picture-stability 3.)
  let emitterShare = emitterLargest;
  if (!interior && (m.look ?? DEFAULT_LOOK) !== 1 && emitterLargest > 0) {
    const drawn = drawnEmitter(m.histogramDrawn, m.sampleCount);
    if (drawn && drawn.share > emitterShare) {
      emitterShare = Math.min(1, drawn.share);
      largestLuminance = drawn.level;
    }
  }
  // Twilight. Inside an atmosphere, once the direct sun is nearly gone (on
  // the horizon, under it, behind a mountain), what lights the frame is the sky, and the sky is an order of
  // magnitude brighter than the ground it lights: metered on the ground alone the frame goes to mid-grey
  // ground under a white sky, and the rules under the sun, which hold the picture while the sun is up, die
  // with the sun's light through forty air masses while the sky has lost a stop. So the sky's pixels count
  // as the lit pixels they are and the rules under the sun let go (`withSky`; meterExposure mixes this
  // metering with the one without by the weight, which is 1 before the disc reaches the horizon: no step
  // there). What is brighter than the sky's 90th percentile (the glow about the sun, which a photograph of
  // a sunset lets clip) counts at that level.
  const skyWeight = withSky && !interior ? 1 : 0;
  if (skyWeight > 0 && m.histogramSky) {
    let skyPixels = 0;
    for (let i = 0; i < HISTOGRAM_BINS; i++) skyPixels += m.histogramSky[i]!;
    if (skyPixels > 0) {
      const top = percentileBin(m.histogramSky, 0, skyPixels, 0.9);
      const h = Float64Array.from(histogram);
      for (let i = 0; i < HISTOGRAM_BINS; i++) h[Math.min(i, top)] = h[Math.min(i, top)]! + m.histogramSky[i]!;
      histogram = h;
    }
  }
  const stats = interior ? histogramStats(m.histogramNear, m.sampleCount, Infinity) : histogramStats(histogram, m.sampleCount);
  // Look 2, rule 2: under a low sun and where the sky counts, the frame's bulk (what stands far over it counts at a bound).
  // (Every look but 1 has look 2's rules: the default may be a later curve.)
  const look2 = (m.look ?? DEFAULT_LOOK) !== 1 && !interior;
  // (METER2 rule 8 (b): the share of the frame the sun's beam lights, the lighting's.)
  const sunLitShare = m.sunLitFraction ?? 0;
  let bulkWeight = 0;
  let bulk: HistogramStats | null = null;
  if (look2) {
    const lowSun = m.sunElevationSin === undefined ? 0 : Math.min(1, m.skyInAir ?? 0) * (1 - smooth(SUNLIT_ELEVATION_MIN, SUNLIT_ELEVATION_FULL, m.sunElevationSin)) * smooth(TWILIGHT_SKY_FROM, TWILIGHT_SKY_FULL, m.sunElevationSin);
    bulkWeight = Math.max(skyWeight, lowSun) * smooth(METER2_SCENE_LIT_FROM, METER2_SCENE_LIT_FULL, stats.litFraction) * (1 - smooth(METER2_EMITTER_SCENE_FROM, METER2_EMITTER_SCENE_FULL, emitterShare));
    let counted = 0;
    for (let i = 0; i < HISTOGRAM_BINS; i++) counted += histogram[i]!;
    if (bulkWeight > 0 && counted > 0) {
      const top = Math.min(HISTOGRAM_BINS - 1, percentileBin(histogram, 0, counted, METER2_SUBJECT_PERCENTILE) + Math.round((METER2_SUBJECT_STOPS * HISTOGRAM_BINS) / HISTOGRAM_RANGE_LOG2));
      const h = new Float64Array(HISTOGRAM_BINS);
      for (let i = 0; i < HISTOGRAM_BINS; i++) h[Math.min(i, top)] = h[Math.min(i, top)]! + histogram[i]!;
      bulk = histogramStats(h, m.sampleCount);
    }
  }
  const all = interior ? histogramStats(m.histogram, m.sampleCount) : stats;

  // Rule 12 (round picture-stability 9, item 4): a frame in which nothing stands in the sun's beam - no sunlit body, disc or
  // told surface in view, no geometry at SUNLIT_SURFACE of a white card in that sun - is not exposed for the sun: a vessel in
  // the sun is a lit object only by what of it the frame shows lit, and a hull in its own shadow opens the exposure by its
  // share (`shade`: the rule's weight; MeterInput.shadowOpens). No sun at the camera: no rule (the prior is the floor).
  let shade = 0;
  const shadeSun = m.sunIlluminance * m.sunVisibility;
  if (look2 && m.shadowOpens === true && m.litBodyInView === false && shadeSun > 0) {
    let inBeam = 0;
    for (let i = luminanceBin((SUNLIT_SURFACE * shadeSun) / Math.PI); i < HISTOGRAM_BINS; i++) inBeam += m.histogram[i]!;
    shade = (1 - smooth(SUNLIT_EVIDENCE_FROM, SUNLIT_EVIDENCE_FULL, inBeam / Math.max(1, m.sampleCount))) * (1 - skyWeight);
  }
  // Photometric prior: sunny-16 scaled by the sun's visibility as far as something lit is in view (a lit body or
  // vessel in the frustum: whole; lit geometry: by its share over the decade under LIT_PRESENT), else the dark
  // floor; raised towards the exposure that keeps an emitter under the highlight cap, by its coverage. (Rule 12: a vessel
  // by what of it the frame shows in the beam.)
  const somethingLit = Math.max(m.litObjectInView ? 1 - shade : 0, shareWeight(all.litFraction, LIT_PRESENT / 10, LIT_PRESENT));
  const evSun = sunny16Ev(m.sunIlluminance * m.sunVisibility);
  // Highlight protection under the sun ends half a stop above sunny 16 (not in a cabin, not without the sun;
  // above the air not while the limb's air takes the sun's light: METER2, rule 6).
  // (An emitter counts here and in the prior by its coverage.)
  const emitterCounts = smooth(LIT_PRESENT, EMISSIVE_FULL, emitterCoverage);
  const sunlitOutside = somethingLit * smooth(SUNLIT_VISIBILITY_MIN, SUNLIT_VISIBILITY_FULL, m.sunVisibility) * sunArrivesWeight(m, emitterCounts);
  // (Look 2, rule 4: not where one emitter fills the frame.)
  const sunlit = interior ? 0 : sunlitOutside * (1 - skyWeight) * (1 - (look2 ? smooth(METER2_EMITTER_SCENE_FROM, METER2_EMITTER_SCENE_FULL, emitterShare) : 0));
  const evSunlitMax = evSun + SUNLIT_HIGHLIGHT_MAX_EV;
  const underTheSun = (evHighlight: number, weight = sunlit): number => (weight > 0 && evHighlight > evSunlitMax ? evHighlight + (evSunlitMax - evHighlight) * weight : evHighlight);
  // (By night the floor is sunny 16 of what shines on the air, as far as air is what the picture shows.)
  const evNight = interior || !m.shine ? EV_DARK_FLOOR : EV_DARK_FLOOR + Math.max(0, sunny16Ev(m.shine.illuminance) - EV_DARK_FLOOR) * m.shine.share;
  let evPrior = somethingLit >= 1 ? Math.max(evNight, evSun) : evNight + (Math.max(evNight, evSun) - evNight) * somethingLit;
  // (Sunny 16 of the light that arrives, as far as anything is seen in the frame.)
  const evScene = evPrior;
  // Under the sun, what is brighter than anything it lights raises the target by a quarter stop at most.
  const overWhite = (SUNLIT_OVER_WHITE * m.sunIlluminance * m.sunVisibility) / Math.PI;
  // (Beside an emitter the bound comes and goes with the stop the emitter stands over that white, not at a bin of the histogram.)
  const emitterOver = emitterLuminance > overWhite ? Math.min(1, Math.log2(emitterLuminance / overWhite)) : 0;
  const spot = (evWith: number, evWithout: number): number => (sunlit > 0 && evWith > evWithout + SUNLIT_SPOT_MAX_EV ? evWith + (evWithout + SUNLIT_SPOT_MAX_EV - evWith) * sunlit : evWith);
  if (emitterCoverage > 0) {
    let evEmitter = underTheSun(Math.log2(emitterLuminance / (HIGHLIGHT_CAP * MID_GREY * EXPOSURE_K)));
    evEmitter += (spot(evEmitter, evPrior) - evEmitter) * emitterOver;
    if (evEmitter > evPrior) evPrior += (evEmitter - evPrior) * emitterCounts;
  }

  let evHistogram = evPrior;
  // Exterior and map views: what the frame asks for without its highlight term (look 2, rule 1, bound a).
  let evMeanOnly = evPrior;
  let w = 0;
  if (stats.mean > 0) {
    const evMean = ev100ForMidGrey(interior ? stats.logMean : stats.mean);
    evHistogram = evMean - exposureCompensationCurve(evMean);
    if (interior) {
      const dark = m.sunIlluminance > 0 ? 1 - Math.max(0, Math.min(1, m.sunVisibility)) : 1;
      const keyEv = INTERIOR_NIGHT_KEY_EV * (1 - smooth(Math.log2(INTERIOR_NIGHT_LOW), Math.log2(INTERIOR_NIGHT_HIGH), Math.log2(stats.logMean))) * dark;
      const evBase = evHistogram + keyEv;
      const evHigh = Math.log2(stats.p99 / (INTERIOR_HIGHLIGHT_CAP * MID_GREY * EXPOSURE_K));
      evHistogram = Math.min(Math.max(evBase, evHigh), evBase + INTERIOR_HIGHLIGHT_MAX_EV);
      // A bright world in the windows keys the cabin low, as a photograph taken in it is.
      if (seen && seen.logMean > 0) {
        farWeight = smooth(INTERIOR_OUTSIDE_FROM, INTERIOR_OUTSIDE_FULL, seen.litFraction) * smooth(INTERIOR_OUTSIDE_OVER_FROM, INTERIOR_OUTSIDE_OVER_FULL, Math.log2(seen.logMean / stats.logMean));
        evHistogram = Math.max(evHistogram, evBase + INTERIOR_OUTSIDE_KEY_EV * farWeight);
      }
      // Bright areas, near and far: their share of the frame tightens the cap and
      // loosens the bound, and the 99th percentile of every lit pixel takes part. Only where that brings them
      // into the shoulder: highlights that would still stand more than INTERIOR_BRIGHT_HOPELESS_EV over the
      // cap blow out either way (direct sun on white paint, a window 1,000 times the cabin), and stopping down
      // for them would only cost the cabin.
      const brightFrom = luminanceBin(INTERIOR_BRIGHT_RATIO * stats.logMean) + 1;
      let bright = 0;
      for (let i = brightFrom; i < HISTOGRAM_BINS; i++) bright += m.histogram[i]!;
      const s = smooth(INTERIOR_BRIGHT_FROM, INTERIOR_BRIGHT_FULL, bright / m.sampleCount);
      if (s > 0) {
        const cap = INTERIOR_HIGHLIGHT_CAP * (INTERIOR_BRIGHT_CAP / INTERIOR_HIGHLIGHT_CAP) ** s;
        const p99 = Math.max(stats.p99, histogramStats(m.histogram, m.sampleCount, Infinity).p99);
        const evBright = Math.log2(p99 / (cap * MID_GREY * EXPOSURE_K));
        const bound = evBase + INTERIOR_HIGHLIGHT_MAX_EV + (INTERIOR_BRIGHT_MAX_EV - INTERIOR_HIGHLIGHT_MAX_EV) * s;
        // Hopeless or not by the bright area's median against the strongest rule (cap INTERIOR_BRIGHT_CAP,
        // bound INTERIOR_BRIGHT_MAX_EV): it does not depend on the share, so the target grows with the share.
        const median = binLuminance(percentileBin(m.histogram, brightFrom, bright, 0.5));
        const excess = Math.log2(median / (INTERIOR_BRIGHT_CAP * MID_GREY * EXPOSURE_K)) - (evBase + INTERIOR_BRIGHT_MAX_EV);
        const useful = 1 - smooth(0, INTERIOR_BRIGHT_HOPELESS_EV, excess);
        const evNew = Math.min(Math.max(evBase, evBright), bound);
        if (evNew > evHistogram) evHistogram += (evNew - evHistogram) * useful;
      }
    } else {
      // The bound holds for the mean as well as for the 99th percentile: a few per cent of the frame at a
      // hundred times sunlit white move the arithmetic mean by stops. And under the sun the highlight term
      // alone (a few per cent of the frame near white: a white launch mount, the apron round a flame, a hull)
      // may raise the target by SUNLIT_SPOT_MAX_EV over what the frame's mean and the prior ask for; only a
      // frame that is bright as a whole (cloud tops, snow) takes the whole half stop.
      let evMeanTerm = evHistogram;
      let evHighlight = Math.log2(stats.p99 / (HIGHLIGHT_CAP * MID_GREY * EXPOSURE_K));
      if (bulk && bulk.mean > 0) {
        const evBulkMean = ev100ForMidGrey(bulk.mean);
        const evBulk = evBulkMean - exposureCompensationCurve(evBulkMean);
        const evBase = evPrior + (evBulk - evPrior) * histogramWeightOf(stats.litFraction, evBulk > evPrior, interior ? 1 : sunlit, sunLitShare);
        const evBulkHighlight = Math.min(Math.log2(bulk.p99 / (HIGHLIGHT_CAP * MID_GREY * EXPOSURE_K)), evBase + METER2_HIGHLIGHT_MAX_EV);
        evMeanTerm += (evBulk - evMeanTerm) * bulkWeight;
        evHighlight += (evBulkHighlight - evHighlight) * bulkWeight;
      }
      evHistogram = underTheSun(Math.max(evMeanTerm, spot(evHighlight, Math.max(evMeanTerm, evPrior))));
      evMeanOnly = underTheSun(evMeanTerm);
      // The same frame without what is brighter than the sun can make it: it sets the level, the rest clips. An emitter
      // leaves the level over the stop it rises above that white, not at a bin of the histogram: once with, once without it.
      const first = luminanceBin(overWhite) + 1;
      const emitters = (m.emissive ?? []).filter((e) => !e.inside && e.coverage > 0 && e.luminance > overWhite).map((e) => ({ bin: luminanceBin(e.luminance), pixels: Math.min(1, e.coverage) * m.sampleCount }));
      const boundTo = (withEmitters: boolean): number => {
        for (let i = 0; i < HISTOGRAM_BINS; i++) SUNLIT[i] = i < first ? histogram[i]! : 0;
        for (const { bin, pixels } of emitters) if (bin >= first === withEmitters) SUNLIT[bin]! += withEmitters ? pixels : -pixels;
        const lit = histogramStats(SUNLIT, m.sampleCount);
        const evBase = withEmitters && emitterCoverage > 0 ? Math.max(evSun, evPrior) : evSun;
        let evLit = evBase;
        if (lit.mean > 0) {
          const evMean = ev100ForMidGrey(lit.mean);
          const evLitMean = evMean - exposureCompensationCurve(evMean);
          evLit = underTheSun(Math.max(evLitMean, spot(Math.log2(lit.p99 / (HIGHLIGHT_CAP * MID_GREY * EXPOSURE_K)), Math.max(evLitMean, evBase))));
        }
        return spot(evHistogram, evLit);
      };
      let over = 0;
      if (sunlit > 0) for (let i = first; i < HISTOGRAM_BINS; i++) over += histogram[i]!;
      for (const { bin, pixels } of emitters) if (bin >= first) over -= pixels;
      const evGround = over > 0.5 ? boundTo(true) : evHistogram;
      evHistogram = emitterOver > 0 ? evGround + (boundTo(false) - evGround) * emitterOver : evGround;
      evMeanOnly = Math.min(evMeanOnly, evHistogram);
    }
    // (Look 2: lit pixels that carry no light say "dark", not 25 stops under the dark floor.)
    if (look2 && evHistogram < EV_DARK_FLOOR) evHistogram = EV_DARK_FLOOR;
    w = histogramWeightOf(stats.litFraction, evHistogram > evPrior, interior ? 1 : sunlit, sunLitShare);
    // Rule 12: with nothing in the sun's beam, a lit area dimmer than the prior (a hull in its own shadow, lit by a planet's
    // shine or its own lamps) counts by its share in the logarithm, as sunlit ground brighter than the prior does.
    if (shade > 0 && !(evHistogram > evPrior)) {
      const open = shareWeight(stats.litFraction, LIT_FROM, LIT_FULL_BRIGHT);
      if (open > w) w += (open - w) * shade;
    }
    if (look2) {
      evMeanOnly = Math.max(evMeanOnly, EV_DARK_FLOOR);
      evMeanOnly = evPrior + (evMeanOnly - evPrior) * histogramWeightOf(stats.litFraction, evMeanOnly > evPrior, interior ? 1 : sunlit, sunLitShare);
    }
  }
  let ev = evPrior + (evHistogram - evPrior) * w;

  // Bounded from below as well while the sun lights what is in the frame.
  let sunlitFloor = 0;
  if (sunlit > 0 && m.sunElevationSin !== undefined) {
    const high = smooth(SUNLIT_ELEVATION_MIN, SUNLIT_ELEVATION_FULL, m.sunElevationSin);
    if (high > 0) {
      // Geometry only (m.histogram, not the emitters): a flame is not a sunlit surface.
      let bright = 0;
      for (let i = luminanceBin((SUNLIT_SURFACE * m.sunIlluminance * m.sunVisibility) / Math.PI); i < HISTOGRAM_BINS; i++) bright += m.histogram[i]!;
      sunlitFloor = sunlit * high * smooth(SUNLIT_EVIDENCE_FROM, SUNLIT_EVIDENCE_FULL, bright / m.sampleCount);
      const evMin = evSun - SUNLIT_SHADOW_MIN_EV;
      if (ev < evMin) ev += (evMin - ev) * sunlitFloor;
      if (evMeanOnly < evMin) evMeanOnly += (evMin - evMeanOnly) * sunlitFloor;
    }
  }

  // Look 2: the sky's bulk is held, by one stop at most (METER2, rule 1).
  if (look2 && m.histogramSky && (m.skyInAir ?? 0) > 0) {
    let skyPixels = 0;
    for (let i = 0; i < HISTOGRAM_BINS; i++) skyPixels += m.histogramSky[i]!;
    const share = smooth(METER2_SKY_SHARE_FROM, METER2_SKY_SHARE_FULL, skyPixels / Math.max(1, m.sampleCount)) * Math.min(1, m.skyInAir ?? 0);
    if (share > 0) {
      // (c) An overcast, read from the frame: the sun stands well up, nothing in the frame is in its beam, the sky is dim for it.
      let overcast = 0;
      const sunLux = m.sunIlluminance * m.sunVisibility;
      const high = m.sunElevationSin === undefined ? 0 : smooth(SUNLIT_ELEVATION_MIN, SUNLIT_ELEVATION_FULL, m.sunElevationSin);
      if (sunlitOutside > 0 && sunLux > 0 && high > 0) {
        const card = (sunLux * m.sunElevationSin!) / Math.PI;
        let inBeam = 0;
        for (let i = luminanceBin((SUNLIT_SURFACE * sunLux) / Math.PI); i < HISTOGRAM_BINS; i++) inBeam += m.histogram[i]!;
        const skyMedian = binLuminance(percentileBin(m.histogramSky, 0, skyPixels, 0.5));
        overcast = sunlitOutside * high * (1 - smooth(SUNLIT_EVIDENCE_FROM, SUNLIT_EVIDENCE_FULL, inBeam / m.sampleCount)) * (1 - smooth(METER2_OVERCAST_SKY_FULL, METER2_OVERCAST_SKY_NONE, skyMedian / card));
      }
      const skyMax = METER2_SKY_MAX + (METER2_SKY_MAX_OVERCAST - METER2_SKY_MAX) * overcast;
      const evSky = Math.log2(binLuminance(percentileBin(m.histogramSky, 0, skyPixels, METER2_BULK_PERCENTILE)) / (skyMax * EXPOSURE_K));
      // (a) One stop over the frame's own target, under an overcast over what its mean and the prior ask
      // for (exactly that at full weight); (b) not over the daylight bound for this sun.
      const evFromMean = Math.min(ev, evMeanOnly);
      const evFrom = overcast >= 1 ? evFromMean : overcast <= 0 ? ev : ev + (evFromMean - ev) * overcast;
      let evBound = evFrom + METER2_SKY_HOLD_MAX_EV;
      if (sunlit > 0 && evBound > evSunlitMax) evBound += (evSunlitMax - evBound) * sunlit;
      const evHeld = Math.min(ev + (evSky - ev) * share, evBound);
      if (evHeld > ev) ev = evHeld;
    }
  }

  // The incident-light bound (INCIDENT_MARGIN_EV): never darker than the incident-light exposure while the sun lights what is in the frame.
  let incident = 0;
  let incidentEv = 0;
  if (m.incidentBound === true && look2 && sunlit > 0) {
    // Geometry only (m.histogram, not the emitters), as the bound from below reads it.
    let inBeam = 0;
    for (let i = luminanceBin((SUNLIT_SURFACE * m.sunIlluminance * m.sunVisibility) / Math.PI); i < HISTOGRAM_BINS; i++) inBeam += m.histogram[i]!;
    incident = sunlit * smooth(SUNLIT_EVIDENCE_FROM, SUNLIT_EVIDENCE_FULL, inBeam / m.sampleCount);
    const evMax = evSun + INCIDENT_MARGIN_EV;
    if (ev > evMax) {
      incidentEv = (evMax - ev) * incident;
      ev += incidentEv;
    }
  }

  // Rule 10 (the lead's decision of 2026-12-15): a told sunlit surface brings the incident-light bound of
  // the sun that lights it - the unoccluded sun at the surface (`sunUnoccluded`: request core-21, round 8) - whatever light
  // stands at the camera (from inside a planet's shadow its lit rings are held as they are with the camera in the sun).
  // Where no sun lights it (0 lux) there is no bound: until round 8 the renderer's sun after the solid body, 0 lux in a
  // planet's shadow, put every told surface "in the beam" of no sun and the bound at sunny 16 of nothing (EV_MIN).
  // SINCE ROUND picture-stability 9 (the lead's ruling): THE TOLD SURFACE's INCIDENT READING SEATS A WHITE CARD
  // AT 2^-TOLD_SEAT_EV (0.59) PRE-EXPOSED - the sheet's third column - and it SETS the exposure by its weight, from either
  // side, as an incident-light meter sets it: a told sunlit world (a giant's deck, its rings) is exposed for the light that
  // falls on it, its brightest ground under the display curve's knee, whatever the reflected-light rules had asked.
  const litSun = m.sunUnoccluded ?? m.sunIlluminance;
  if (m.incidentBound === true && look2 && m.lit && m.lit.length > 0 && litSun > 0) {
    const card = litSun / Math.PI;
    let inBeam = 0;
    for (const h of m.lit) if (h.luminance >= SUNLIT_SURFACE * card && h.coverage > 0) inBeam += Math.min(1, h.coverage);
    const weight = smooth(SUNLIT_EVIDENCE_FROM, SUNLIT_EVIDENCE_FULL, inBeam) * (1 - skyWeight) * (1 - smooth(METER2_EMITTER_SCENE_FROM, METER2_EMITTER_SCENE_FULL, emitterShare));
    const evSeat = sunny16Ev(litSun) + TOLD_SEAT_EV;
    if (weight > 0 && ev !== evSeat) {
      const by = (evSeat - ev) * weight;
      ev += by;
      incidentEv += by;
      incident = Math.max(incident, weight);
    }
  }

  // What fills the frame through the windows stops the cabin's exposure down.
  let outsideFraction = 0;
  let evOutside = ev;
  let outsideWeight = 0;
  if (far) {
    outsideFraction = far.litFraction;
    outsideWeight = far.mean > 0 ? smooth(INTERIOR_WINDOW_FROM, INTERIOR_WINDOW_FULL, far.litFraction) : 0;
    if (outsideWeight > 0) {
      // The exterior rule on the far pixels alone (from a tenth of the frame up the histogram decides by
      // itself there): arithmetic mean to mid-grey with the compensation curve, the highlight cap, the
      // bound under the sun.
      const evMean = ev100ForMidGrey(far.mean);
      evOutside = underTheSun(Math.max(evMean - exposureCompensationCurve(evMean), Math.log2(far.p99 / (HIGHLIGHT_CAP * MID_GREY * EXPOSURE_K))), sunlitOutside);
      if (evOutside > ev) ev += (evOutside - ev) * outsideWeight;
    }
  }

  // Rule 9: the cabin's brightest tenth at or under INTERIOR_TENTH_MAX pre-exposed (a smooth floor: it only stops down).
  if (interior && m.cabinTenth === true) {
    const tenth = histogramQuantile(m.histogramNear, INTERIOR_TENTH_PERCENTILE);
    if (tenth > 0) ev += cabinTenthLift(Math.log2(tenth / (EXPOSURE_K * INTERIOR_TENTH_MAX)) - ev);
  }

  // The sun in the frame from space.
  if (m.kind === 'external' && m.sunInFrame !== undefined && m.sunInFrame > 0) ev = Math.max(ev, sunny16Ev(m.sunInFrame) - SUN_IN_FRAME_MARGIN_EV);

  // Look 2: a large emitter is never exposed more openly than its own light allows (METER2, rule 7).
  if (look2 && emitterLargest > 0) {
    const own = Math.log2(largestLuminance / (HIGHLIGHT_CAP * MID_GREY * EXPOSURE_K)) - METER2_EMITTER_OWN_STOPS;
    const large = smooth(METER2_EMITTER_SCENE_FROM, METER2_EMITTER_OWN_FULL, emitterShare);
    if (ev < own) ev += (own - ev) * large;
    // (Round picture-stability 4, item 3: by night the drawn emitter's hottest part aimed at the shoulder's top.)
    const night = 1 - sunlitOutside;
    if (m.emitterAim === true && night > 0) {
      const drawn = drawnEmitter(m.histogramDrawn, m.sampleCount);
      const hot = drawnPercentile(m.histogramDrawn, m.sampleCount, EMITTER_AIM_PERCENTILE);
      // (Rule 11: the largest told emitter lights the scene - its drawn histogram is its region's - aimed that much higher.)
      let largestHint: EmissiveHint | null = null;
      for (const e of m.emissive ?? []) if (!e.inside && e.region && (!largestHint || e.coverage > largestHint.coverage)) largestHint = e;
      const lightsStops = m.emitterLights === true && largestHint ? EMITTER_LIGHTS_STOPS * emitterLightsWeight(m, largestHint) : 0;
      if (drawn && hot !== null) ev += (Math.max(evScene, Math.log2(hot / (EXPOSURE_K * EMITTER_AIM_PRE_EXPOSED * 2 ** lightsStops))) - ev) * shareWeight(drawn.share, EMITTER_AIM_SHARE_FROM, EMITTER_AIM_SHARE_FULL) * night;
    }
  }

  ev -= m.exposureCompensation;
  ev = Math.max(EV_MIN, Math.min(look2 ? METER2_EV_MAX : EV_MAX, ev));
  if (m.minEv100 !== null) ev = Math.max(ev, m.minEv100);
  return { targetEv100: ev, litFraction: stats.litFraction, histogramWeight: w, evHistogram, evPrior, outsideFraction, evOutside, outsideWeight, sunlitFloor, farLevel, farWeight, incident, incidentEv };
}

/**
 * The gain on what an interior view sees beyond INTERIOR_RANGE (`MeterResult.farLevel`
 * and `farWeight`, the exposure the frame is rendered with): at full weight the brightest tenth of the
 * outside is displayed INTERIOR_FAR_STOPS over mid-grey. Never above 1: a dim outside is left as the cabin's
 * exposure shows it.
 */
export function interiorFarGain(farLevel: number, ev100: number, weight: number): number {
  if (!(farLevel > 0) || !(weight > 0)) return 1;
  const over = Math.log2((farLevel * exposureFromEv100(ev100)) / MID_GREY) - INTERIOR_FAR_STOPS;
  return over > 0 ? 2 ** (-over * Math.min(1, weight)) : 1;
}

/**
 * Eye-like temporal adaptation: EV rises quickly when the scene gets brighter and falls more slowly, and
 * below DARK_ADAPT_EV it falls at the slow, constant rate of dark adaptation.
 */
export function adaptEv100(current: number, target: number, dt: number): number {
  if (target < current && current <= DARK_ADAPT_EV) return current - Math.min(current - target, ADAPT_DARK * dt);
  // A fall that would cross DARK_ADAPT_EV ends there for this step; the slow rate takes over from the next.
  const goal = target < current ? Math.max(target, DARK_ADAPT_EV) : target;
  const d = goal - current;
  const rate = d > 0 ? ADAPT_UP : ADAPT_DOWN;
  // Exponential approach far from the target, constant-rate cap so large jumps take visible time.
  const step = Math.min(Math.abs(d), Math.max(rate * dt, Math.abs(d) * (1 - Math.exp(-dt * rate))));
  return current + Math.sign(d) * step;
}

/**
 * The exposure hint of a camera rig (CameraState.exposureHint), or null when the scene is
 * metered: absent, null, a target that is not a finite number, or a rate that is negative or not a number
 * (a rate of 0 holds the exposure where it is; an infinite one is a cut to the target).
 */
export function exposureHintOf(camera: { exposureHint?: { targetEv100: number; rateEvPerS: number } | null }): { targetEv100: number; rateEvPerS: number } | null {
  const h = camera.exposureHint;
  if (!h || !Number.isFinite(h.targetEv100) || !(h.rateEvPerS >= 0)) return null;
  return h;
}

/**
 * One step of an exposure that follows a rig's hint: towards `targetEv100` by `rateEvPerS * dt` at most, and
 * exactly onto it when it is that near. Linear in EV, unlike the eye's adaptation: the rig states the rate.
 */
export function followExposureHint(current: number, targetEv100: number, rateEvPerS: number, dt: number): number {
  const d = targetEv100 - current;
  const step = rateEvPerS === Infinity ? Infinity : rateEvPerS * Math.max(0, dt);
  return Math.abs(d) <= step ? targetEv100 : current + Math.sign(d) * step;
}

/**
 * METER2, rule 5: THE METER STOPS DOWN SLOWLY (lead decision of 2026-12-01), in exterior and map views with
 * look 2. `adaptEv100` follows a brighter frame with 2.5 EV per second at least and exponentially beyond
 * (92 % of any jump within a second): the splash crown of the dawn splashdown, a quarter of the lit pixels
 * at ten times the sea for one second, took the exposure from 9.55 to 11.69 and the sea two stops down, and
 * a second later it was gone. A camera operator's auto-iris does not chase that: the exposure RISES by
 * METER2_STOP_DOWN_EV_PER_S (half a stop a second) while the frame is under METER2_STOP_DOWN_GAP_EV (three
 * stops) over its exposure. Opening up is as it was, and so are a cut between views, a frame-exact capture
 * and the first frame (none of them comes through here), and a state that has converged.
 * Two things it does not slow, because they are not a subject coming into the frame:
 *  - a frame more than the gap over-exposed is not a picture (mid-grey at three stops over is white with the
 *    camera curve): the part beyond the gap is taken at the present rate, the last three stops slowly;
 *  - THE LIGHT ITSELF: while the meter's prior rises (the sun's light at the camera: a sunrise, the end of
 *    an eclipse, a lit body coming into a dark frame; an emitter the effects announce: an ignition, a
 *    sheath) the present law holds. `lightRises` keeps the prior's value of about a second ago
 *    (METER2_LIGHT_TAU) and says so while the prior stands more than METER2_LIGHT_RISE_EV over it. Without
 *    it a lift-off at night (4 -> 12.5) would be a white frame for the first seconds of the flame.
 */
export const METER2_STOP_DOWN_EV_PER_S = 0.5;
export const METER2_STOP_DOWN_GAP_EV = 3;
export const METER2_LIGHT_TAU = 1;
export const METER2_LIGHT_RISE_EV = 0.1;

/** `adaptEv100` with the rise bounded (METER2, rule 5): the present law down to the gap, half a stop a second inside it. */
export function adaptEv100StoppingDownSlowly(current: number, target: number, dt: number): number {
  const fast = adaptEv100(current, target, dt);
  if (!(target > current)) return fast;
  const slow = Math.min(target, current + METER2_STOP_DOWN_EV_PER_S * Math.max(0, dt));
  return Math.max(slow, Math.min(fast, target - METER2_STOP_DOWN_GAP_EV));
}

/**
 * Whether the light itself is rising (METER2, rule 5): `slow` is the meter's prior of about a second ago
 * (null before the first frame and after a restart), `evPrior` the prior now. Returns the value to keep and
 * whether the prior stands over it.
 */
export function lightRises(slow: number | null, evPrior: number, dt: number): { slow: number; rising: boolean } {
  const kept = slow === null ? evPrior : slow + (evPrior - slow) * (1 - Math.exp(-Math.max(0, dt) / METER2_LIGHT_TAU));
  return { slow: kept, rising: evPrior - kept > METER2_LIGHT_RISE_EV };
}

/** `lightRises` for the star alone, by the illuminance (lux) it gives at the eye. */
export function starRises(slow: number | null, lux: number, dt: number): { slow: number; rising: boolean } {
  return lightRises(slow, Math.max(EV_DARK_FLOOR, sunny16Ev(lux)), dt);
}

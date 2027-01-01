/**
 * THE EXPOSURE OF A PICTURE from what lights its subject: the Sun, the sky, the ground, other bodies and lamps, all known from the
 * definitions, so that nothing has to be read back from a picture. What two renderers would show at the same moment they show
 * equally bright.
 */

/** exposure = 1 / (EXPOSURE_K * 2^EV100). */
export const EXPOSURE_K = 1.2;
export const exposureFromEv100 = (ev100: number): number => 1 / (EXPOSURE_K * 2 ** ev100);

/** Light no eye gets used to, lux: under it the picture stays dark. */
export const DARKEST_LUX = 0.12;
/** A sunlit white surface lies this far under the display's white. */
const HEADROOM = 0.52;
/** Seconds of the eye's getting used to more and to less light. */
const ADAPT_BRIGHTER = 0.25;
const ADAPT_DARKER = 0.9;
/** And to another room, whichever is brighter: most of it in the first step. */
export const ADAPT_ROOM = 0.44;
/** What the eye is not used to is shown at most this far off from how it would be by itself, EV. */
const APART = 3;
/** Room lamps light a wall this well against the open: the rest of them falls elsewhere. */
const LAMPS = 0.7;

type Rgb = readonly number[];
const peak = (c: Rgb): number => Math.max(c[0]!, c[1]!, c[2]!);
const smooth = (a: number, b: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};

export interface LightOnSubject {
  /** Illuminance of the Sun before anything is in its way, lux; the share of it that arrives, by colour; the sine of its height. */
  sun: { lux: number; share: Rgb; height: number };
  /** Height of the subject over the ground, m: high up there is no ground for the Sun to stand low over. */
  altitude: number;
  /** Radiance of the sky overhead and of the ground below, as shares of the Sun's illuminance. */
  sky: Rgb;
  ground: Rgb;
  /** Radiance that comes from everywhere: other bodies, and what a camera adds. cd/m^2 */
  fill: number;
  /** Lamps on the subject, lux. */
  lamps: number;
  /** Illuminance of the sunlit bodies that are in the picture, over the share of it they cover, lux. */
  inView: number;
}

/** Something that shines by itself: its luminance, cd/m^2, and the share of the picture it covers. */
export interface EmitterHint {
  luminance: number;
  coverage: number;
}

/** Light on the subject, lux. */
export function luxOn(l: LightOnSubject): number {
  const { lux, share, height } = l.sun;
  const direct = lux * peak(share) * (0.45 + 0.55 * Math.min(1, Math.max(height, 0) * 3 + smooth(2e4, 1.5e5, l.altitude)));
  const around = (lux * (peak(l.sky) + peak(l.ground)) + l.fill) * Math.PI;
  return Math.max(direct + around + l.lamps * LAMPS, l.inView, DARKEST_LUX);
}

/** The EV100 at which that light shows as day, and nothing that shines burns out. */
export function evFor(lux: number, emitters: readonly EmitterHint[]): number {
  let ev = Math.log2((HEADROOM * lux) / (Math.PI * EXPOSURE_K));
  for (const e of emitters) ev = Math.max(ev, Math.log2((e.luminance * Math.min(1, Math.sqrt(e.coverage * 4))) / (8 * EXPOSURE_K)));
  return ev;
}

/** The EV100 a place is shown at to an eye that is used to `eye`, when by itself it shows as day at `own`. */
export const shownAt = (eye: number, own: number): number => Math.min(own + APART, Math.max(own - APART, eye));

/** What a camera asks of the exposure. */
export interface ExposureWish {
  minEv100: number | null;
  exposureCompensation: number;
  /** Heads for a value at a rate, whatever the light is. */
  exposureHint?: { targetEv100: number; rateEvPerS: number } | null;
}

/** An eye that gets used to the light. */
export class Eye {
  /** EV100 in force, and the one it heads for: the difference says whether it has settled. */
  ev = 14;
  target = 14;

  get exposure(): number {
    return exposureFromEv100(this.ev);
  }

  /** `cut`: another shot, to which the eye is used at once. `held`: the value it is held at. `pace`: seconds of its getting used to it. */
  see(ev: number, wish: ExposureWish, dt: number, cut: boolean, held: number | null = null, pace: number | null = null): void {
    if (held !== null) {
      this.ev = this.target = held;
      return;
    }
    const time = Math.max(dt, 0);
    const hint = wish.exposureHint;
    if (hint && Number.isFinite(hint.targetEv100)) {
      this.target = hint.targetEv100;
      const step = hint.rateEvPerS * time;
      this.ev += Math.min(step, Math.max(-step, this.target - this.ev));
      return;
    }
    this.target = Math.max(ev, wish.minEv100 ?? -Infinity) - wish.exposureCompensation;
    this.ev = cut ? this.target : this.ev + (this.target - this.ev) * (1 - Math.exp(-time / (pace ?? (this.target > this.ev ? ADAPT_BRIGHTER : ADAPT_DARKER))));
  }
}

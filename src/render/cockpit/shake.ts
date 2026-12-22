/**
 * THE CABIN'S SHAKE AS THE DISPLAY CAN SHOW IT. The structure-borne vibration of the layout
 * (`experience.vibration`: a few sines, 7.3 to 17.6 Hz for the Kestrel, up to 4 mm) moves the cabin against the
 * crew's head. Sampled at the frame rate, a component near half of it is not a shake but a strobe: the 17.6 Hz
 * term has 3.4 frames a period at 60 Hz, so the cabin stands on one side of its rest in one frame and on the other
 * in the next, and every edge of the cabin is lit in single frames (at the entry's peak heating 18,234 blink
 * pixels a frame: tests/browser/render-core/pictureStability.spec.ts, c-cockpit-entry). The motion itself was
 * never the resolve's problem: the cabin's previous transform carries the previous frame's offset, so its
 * velocity vectors hold the shake and the history follows it (feature.ts `prevOrigin`); what blinks is the
 * picture's own turnarounds.
 *
 * So the shake is shown band-limited and bounded, at the frame rate the frames are actually drawn at:
 *   - each component's gain falls from 1 at `passShare` of the Nyquist rate to 0 at `stopShare` of it (a raised
 *     cosine between): at 60 Hz (Nyquist 30 Hz) with the Kestrel's 0.4 and 0.55 the 7.3 and 11.9 Hz terms pass
 *     whole and the 17.6 Hz term is gone; at 120 Hz all three pass;
 *   - the components that remain share the amplitude as all of them did (the sum is normalised by the root of
 *     the sum of the squared gains, as the full sum is by the root of the count): the shake keeps its strength;
 *   - the frame-to-frame TURN of the offset (its second difference, the overshoot that lights an edge for one
 *     frame) is bounded on the display: at most `maxTurnPixels` pixels of the frame for a surface
 *     `referenceDistance` metres from the eye (the console from the seat); a larger shake is scaled down to it.
 */

/** How the layout's shake is shown (kestrel.json `experience.vibration.display`). */
export interface ShakeDisplay {
  /** Share of the Nyquist rate (half the frame rate) up to which a component passes whole. */
  passShare: number;
  /** Share of the Nyquist rate from which a component is not shown at all. */
  stopShare: number;
  /** The largest turn of the offset from one frame to the next, pixels of the frame at `referenceDistance`. */
  maxTurnPixels: number;
  /** Distance from the eye of the surface the pixel bound is stated for, m. */
  referenceDistance: number;
}

/** A component's gain at a frame rate: 1 up to passShare of the Nyquist rate, 0 from stopShare, a raised cosine between. */
export function shakeGain(frequency: number, fps: number, d: ShakeDisplay): number {
  const r = frequency / (fps / 2);
  if (r <= d.passShare) return 1;
  if (r >= d.stopShare) return 0;
  return 0.5 + 0.5 * Math.cos((Math.PI * (r - d.passShare)) / (d.stopShare - d.passShare));
}

/** The shake as it will be shown this frame: each component's weight (gain over the normalisation) and the amplitude's scale. */
export interface ShakePlan {
  /** Weight of each component in the sum (0 for a component that is not shown). */
  weights: number[];
  /** The amplitude's factor from the pixel bound (1 when the shake is within it). */
  scale: number;
  /** The largest turn of the offset from frame to frame, pixels at the reference distance, after the bound. */
  turnPixels: number;
}

/**
 * The plan for a frame: `amplitude` the layout's displacement amplitude (m), `fps` the frame rate the frames are
 * drawn at, `pixelsPerMetre` the frame's pixels per metre of displacement at the reference distance.
 */
export function shakePlan(frequencies: readonly number[], amplitude: number, fps: number, pixelsPerMetre: number, d: ShakeDisplay): ShakePlan {
  const gains = frequencies.map((f) => shakeGain(f, fps, d));
  const norm = Math.sqrt(gains.reduce((s, g) => s + g * g, 0));
  const weights = gains.map((g) => (norm > 0 ? g / norm : 0));
  // The second difference of A sin(2 pi f t) sampled at 1 / fps has the amplitude A 4 sin^2(pi f / fps); the
  // components' worst case is the sum.
  const turn = amplitude * pixelsPerMetre * frequencies.reduce((s, f, k) => s + weights[k]! * 4 * Math.sin((Math.PI * f) / fps) ** 2, 0);
  const scale = turn > d.maxTurnPixels ? d.maxTurnPixels / turn : 1;
  return { weights, scale, turnPixels: turn * scale };
}

/** The offset along one axis at time t (s): the plan's components with their phases (`seed` picks the axis's). */
export function shakeAxis(frequencies: readonly number[], plan: ShakePlan, amplitude: number, t: number, seed: number): number {
  let s = 0;
  frequencies.forEach((f, k) => {
    const w = plan.weights[k]!;
    if (w > 0) s += Math.sin(2 * Math.PI * f * t + seed * (k + 1) * 2.399) * w;
  });
  return amplitude * plan.scale * s;
}

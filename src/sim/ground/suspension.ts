/** The strut of a wheel: a spring and a damper in line with the tyre's own give, between the chassis and the ground. */
import type { WheelDef } from '@/core/contracts/machines';

export type StrutDef = Pick<WheelDef, 'spring' | 'stroke' | 'compress' | 'rebound' | 'preload' | 'antiRoll'>;

/** What the strut still gives past its end, over what it would without one. */
const BUMP = 0.1;

/**
 * Compression of the strut at the end of a sub-step of `h` s that began with `was`. `overlap` is how far the unloaded tyre would
 * reach into the ground with the strut at full droop, m; 0 = clear of it. `pairWas` is the compression of the axle's other wheel at the
 * start of the same sub-step. The tyre only pushes: an answer of `overlap` or more says that it has left the ground.
 *
 * The hub weighs nothing: it stands where strut, tyre and anti-roll bar balance at the END of the sub-step. So no spring is too stiff
 * for the step, and a strut has no state but this one length. What is lost is the hop of the wheel itself, over 10 Hz.
 */
export function strutTravel(strut: StrutDef, tyreStiffness: number, overlap: number, was: number, pairWas: number, h: number): number {
  const bar = strut.antiRoll ?? 0;
  const t = balance(strut, strut.spring + bar + tyreStiffness, tyreStiffness * overlap + bar * pairWas - (strut.preload ?? 0), was, h);
  return Math.max(0, t > strut.stroke ? strut.stroke + BUMP * (t - strut.stroke) : t);
}

function balance(strut: StrutDef, stiffness: number, push: number, was: number, h: number): number {
  const down = strut.compress / h;
  const t = (push + down * was) / (stiffness + down);
  if (t >= was) return t;
  const back = strut.rebound / h;
  return (push + back * was) / (stiffness + back);
}

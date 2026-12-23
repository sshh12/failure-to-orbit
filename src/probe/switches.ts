import type { Held } from './device';
import type { Switches } from './run';

/** The whole of `?step=4&mp=0.7&minutes=2&nohdr&compat&auto`. */
export interface Asked extends Switches, Held {
  /** Begin without a tap. */
  auto: boolean;
}

export function readSwitches(search: string): Asked {
  const q = new URLSearchParams(search);
  const number = (name: string, usual: number, least: number, most: number): number => {
    const n = Number(q.get(name) ?? NaN);
    return Number.isFinite(n) && n > 0 ? Math.min(most, Math.max(least, n)) : usual;
  };
  const step = Math.round(number('step', 0, 1, 5));
  return { step: step === 0 ? null : step, megapixels: number('mp', 0.9, 0.2, 2.2), minutes: number('minutes', 10, 0.05, 60), hdr: !q.has('nohdr'), compat: q.has('compat'), auto: q.has('auto') };
}

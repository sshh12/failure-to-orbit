/**
 * Propeller blades as every machine with a propeller has them: a tone at the shaft's speed times the blades. How loud it is
 * hangs almost alone on how near the tips come to the speed of sound, and so do its overtones.
 */
import { gainOf } from './kind';
import type { Node, PatchBuilder } from './patch';

export interface Blades {
  blades: number;
  /** How much weaker each overtone is than the one below, dB. */
  fall: number;
}

/** The tip's speed over that of sound at which a source's level holds. */
export const FULL_TIP = 0.8;

export function buildBlades(p: Blades, b: PatchBuilder): { out: Node; drive: (rpm: number, tip: number, doppler: number, set: Float64Array) => void } {
  const tone = b.wave([0, ...Array.from({ length: 24 }, (_, i) => gainOf(-p.fall * i))]);
  const soft = b.filter('low', 1000, tone);
  const out = b.gain(0, [soft]);
  return {
    out,
    drive(rpm, tip, doppler, set) {
      const hz = (rpm / 60) * p.blades * doppler;
      set[tone] = hz;
      set[soft] = hz * (2 + 20 * tip ** 3);
      set[out] = rpm > 0 ? (Math.max(0, tip) / FULL_TIP) ** 3 : 0;
    },
  };
}

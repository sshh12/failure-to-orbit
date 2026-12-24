/** Gas turbine that turns a propeller: the blades' tone, the thin whine of the small fast shaft, and the exhaust. */
import { clamp01, orders, readOrders, type MachineKind } from './kind';
import { buildBlades, FULL_TIP } from './propeller';

interface TurbineParams {
  /** The propeller: blades, its speed at full, how much weaker each overtone is, dB. */
  blades: number;
  rpm: number;
  fall: number;
  /** The gas generator's speed at full, turns a second, and the multiples of it that whine. */
  shaftHz: number;
  whine: number[][];
  /** Middle of the exhaust's noise at full, Hz, and its share. */
  exhaustHz: number;
  exhaust: number;
}

/** The gas generator turns this fast without load, over its speed at full. */
const IDLE = 0.62;

export const turbine: MachineKind<TurbineParams> = {
  channels: { rpm: 0, load: 0.2, tip: 0.6 },
  read: (n) => ({
    blades: n.get('blades').num({ min: 2, max: 8, int: true }),
    rpm: n.get('rpm').num({ gt: 0 }),
    fall: n.get('fall').num({ min: 1, max: 20 }),
    shaftHz: n.get('shaftHz').num({ gt: 0, max: 2000 }),
    whine: readOrders(n.get('whine')),
    exhaustHz: n.get('exhaustHz').num({ gt: 0 }),
    exhaust: n.get('exhaust').num({ min: 0, max: 10 }),
  }),
  full: (p) => ({ rpm: p.rpm, load: 1, tip: FULL_TIP }),
  build(p, b) {
    const blades = buildBlades(p, b);
    const whine = b.wave(orders(p.whine), 17);
    const whineGain = b.gain(0, [whine]);
    const noise = b.noise('pink', 0.35);
    const low = b.steepLow(p.exhaustHz, noise);
    const exhaust = b.gain(0, [low[1]]);
    b.gain(1, [b.gain(0.35, [blades.out]), whineGain, exhaust]);
    return (c, { doppler }, set) => {
      const rpm = Math.max(0, c['rpm']!);
      const load = clamp01(c['load']!);
      // Starting, the small shaft comes up with the propeller; running, it follows the load.
      const shaft = Math.min(1, (3 * rpm) / p.rpm) * (IDLE + (1 - IDLE) * load);
      blades.drive(rpm, c['tip']!, doppler, set);
      set[whine] = p.shaftHz * shaft * doppler;
      set[whineGain] = 0.05 * shaft ** 2;
      set[noise] = doppler;
      set[low[0]] = set[low[1]] = p.exhaustHz * shaft * doppler;
      set[exhaust] = p.exhaust * shaft ** 3;
    };
  },
};

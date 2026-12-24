/** What runs all day: transformers, fans, pumps, machinery behind a wall. When its power goes the note runs down with it. */
import { clamp01, orders, readOrders, type MachineKind } from './kind';

interface HumParams {
  hz: number;
  /** [multiple, strength]. */
  orders: number[][];
  /** A second machine beside the first, a little off its note, Hz: the two beat. */
  beside: number;
  /** The air it moves: share, highest Hz. */
  air: number[];
  /** How far the note runs down with the power: 0 for the mains, 1 for a fan. */
  follow: number;
}

export const hum: MachineKind<HumParams> = {
  channels: { power: 1 },
  read: (n) => ({
    hz: n.get('hz').num({ gt: 0, max: 5000 }),
    orders: readOrders(n.get('orders')),
    beside: n.opt('beside')?.num({ min: 0, max: 20 }) ?? 0,
    air: n.opt('air')?.tuple([{ min: 0, max: 20 }, { gt: 0, max: 16000 }]) ?? [],
    follow: n.get('follow').num({ min: 0, max: 1 }),
  }),
  full: () => ({ power: 1 }),
  build(p, b) {
    const wave = orders(p.orders);
    const first = b.wave(wave, 37);
    const second = p.beside > 0 ? b.wave(wave, 41) : null;
    const tone = b.gain(0, second === null ? [first] : [first, second]);
    const noise = p.air.length > 0 ? b.noise('pink', 0.65) : null;
    const soft = noise === null ? null : b.steepLow(p.air[1]!, noise);
    const air = soft === null ? null : b.gain(0, [soft[1]]);
    b.gain(1, air === null ? [tone] : [tone, air]);
    return (c, { doppler }, set) => {
      const power = clamp01(c['power']!);
      const turn = 1 - p.follow * (1 - power);
      set[first] = p.hz * turn * doppler;
      if (second !== null) set[second] = (p.hz * turn + p.beside) * doppler;
      set[tone] = 0.05 * power;
      if (noise !== null && soft !== null && air !== null) {
        set[noise] = doppler;
        set[soft[0]] = set[soft[1]] = p.air[1]! * (0.3 + 0.7 * turn) * doppler;
        set[air] = p.air[0]! * power * turn;
      }
    };
  },
};

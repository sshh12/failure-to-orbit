/** Electric motor and its gears, as the frame carries them: tones at multiples of the shaft's speed, the drive's own fixed tone, bearings. */
import { clamp01, orders, readOrders, type MachineKind } from './kind';

interface ElectricParams {
  /** What channel `rpm` reads at full (a motor's rpm; 1 where it is a share), and the shaft's turns a second then. */
  rpm: number;
  hz: number;
  /** Poles, gear teeth: [multiple, strength]. */
  orders: number[][];
  /** Tone of the drive's pulses, Hz, and its share. */
  drive: number[];
  /** Rolling of bearings, rails, chain: share. */
  grind: number;
  /** What the housing lets through, Hz. */
  muffleHz: number;
}

export const electric: MachineKind<ElectricParams> = {
  channels: { rpm: 0, load: 0.5 },
  read: (n) => ({
    rpm: n.get('rpm').num({ gt: 0 }),
    hz: n.get('hz').num({ gt: 0, max: 1000 }),
    orders: readOrders(n.get('orders')),
    drive: n.opt('drive')?.tuple([{ gt: 0, max: 16000 }, { min: 0, max: 4 }]) ?? [],
    grind: n.opt('grind')?.num({ min: 0, max: 20 }) ?? 0,
    muffleHz: n.get('muffleHz').num({ gt: 0, max: 20000 }),
  }),
  full: (p) => ({ rpm: p.rpm, load: 1 }),
  build(p, b) {
    const shaft = b.wave(orders(p.orders), 19);
    const shaftGain = b.gain(0, [shaft]);
    const pulses = p.drive.length > 0 ? b.wave([0, 1, 0.3], 23) : null;
    const pulsesGain = pulses === null ? null : b.gain(0, [pulses]);
    const rolling = b.noise('brown', 0.45);
    const rollingGain = b.gain(0, [rolling]);
    const sum = b.gain(1, pulsesGain === null ? [shaftGain, rollingGain] : [shaftGain, pulsesGain, rollingGain]);
    b.steepLow(p.muffleHz, sum);
    return (c, { doppler }, set) => {
      const turn = Math.min(1.5, Math.abs(c['rpm']!) / p.rpm);
      const load = Math.max(Math.abs(c['load']!), 0);
      const moves = Math.min(1, 20 * turn);
      set[shaft] = p.hz * turn * doppler;
      set[shaftGain] = 0.25 * moves * (0.15 + 0.85 * clamp01(load)) * (0.4 + 0.6 * turn);
      if (pulses !== null && pulsesGain !== null) {
        set[pulses] = p.drive[0]! * doppler;
        set[pulsesGain] = 0.05 * p.drive[1]! * clamp01(load);
      }
      set[rolling] = (0.4 + 1.2 * turn) * doppler;
      set[rollingGain] = (0.3 + p.grind) * turn;
    };
  },
};

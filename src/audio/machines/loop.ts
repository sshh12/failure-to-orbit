/** A recorded loop, louder and faster by its channels: what no formula makes well enough. */
import { clamp01, type MachineKind } from './kind';

interface LoopParams {
  /** Rate, and highest frequency Hz, at channel `rate` 0 and 1. */
  rate: number[];
  cutoffHz: number[];
}

export const loop: MachineKind<LoopParams> = {
  channels: { gain: 0, rate: 0.5 },
  read: (n) => ({ rate: [...n.get('rate').range({ gt: 0, max: 4 })], cutoffHz: [...n.get('cutoffHz').range({ gt: 0, max: 20000 })] }),
  full: () => ({ gain: 1, rate: 1 }),
  build(p, b, { asset }) {
    const file = b.loop({ from: 'asset', ...asset! });
    const low = b.filter('low', p.cutoffHz[1]!, file);
    const out = b.gain(0, [low]);
    return (c, { doppler }, set) => {
      const rate = clamp01(c['rate']!);
      set[file] = (p.rate[0]! + (p.rate[1]! - p.rate[0]!) * rate) * doppler;
      set[low] = p.cutoffHz[0]! * (p.cutoffHz[1]! / p.cutoffHz[0]!) ** rate;
      set[out] = clamp01(c['gain']!);
    };
  },
};

/** One thing dragged over another: noise whose pitch follows the speed, as strong as the friction's power, ringing in the thing's own tones. */
import { clamp01, type MachineKind } from './kind';

interface ScrapeParams {
  /** Speed at full, m/s. */
  speed: number;
  /** Ridges a metre: pitch per speed. */
  grit: number;
  /** The thing's own tones, Hz. */
  modes: number[];
  ring: number;
  muffleHz: number;
}

export const scrape: MachineKind<ScrapeParams> = {
  channels: { speed: 0, force: 1 },
  read: (n) => ({
    speed: n.get('speed').num({ gt: 0 }),
    grit: n.get('grit').num({ gt: 0 }),
    modes: n.get('modes').arr(1).map((m) => m.num({ gt: 0, max: 16000 })),
    ring: n.get('ring').num({ min: 0, max: 30 }),
    muffleHz: n.get('muffleHz').num({ gt: 0, max: 20000 }),
  }),
  full: (p) => ({ speed: p.speed, force: 1 }),
  build(p, b) {
    const noise = b.noise('pink', 0.3);
    const grains = b.noise('grains', 0.8);
    const low = b.filter('band', 400, noise, 3);
    const high = b.filter('band', 900, noise, 6);
    const g = { low: b.gain(0, [low]), high: b.gain(0, [high]), grains: b.gain(0, [grains]) };
    let body = b.gain(1, [g.low, g.high, g.grains]);
    for (const hz of p.modes) body = b.filter('peak', hz, body, 20, p.ring);
    b.filter('low', p.muffleHz, body);
    return (c, { doppler }, set) => {
      const v = Math.abs(c['speed']!);
      const power = Math.sqrt((v / p.speed) * clamp01(c['force']!));
      set[noise] = doppler;
      set[grains] = Math.min(4, 0.3 + v / 6) * doppler;
      set[low] = Math.max(30, p.grit * v) * doppler;
      set[high] = Math.max(60, 2.3 * p.grit * v) * doppler;
      set[g.low] = 3 * power;
      set[g.high] = 1.2 * power;
      set[g.grains] = 0.5 * power;
    };
  },
};

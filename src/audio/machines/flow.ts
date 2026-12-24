/** Air or water that moves: wind at an ear, over a hull, through a vent, along a pipe. Louder and brighter the faster it goes. */
import { clamp01, type MachineKind } from './kind';
import type { Node } from './patch';

interface FlowParams {
  /** What channel `speed` reads at full: m/s, or 1 where it is a share. */
  speed: number;
  /** Lowest and highest of the noise at full, Hz. */
  band: number[];
  /** Pressure goes with this power of the speed. */
  rise: number;
  /** How far the band comes down with the speed: 0 = stays, 1 = in proportion. */
  follow: number;
  /** Share of low push: brown noise under the band. */
  push: number;
  /** Gusts, or waves going by: depth 0..1 and how often a second. */
  gust: number[];
  /** Drops, bubbles: share, middle Hz. */
  drops: number[];
  /** A whistle or a pump's tone: Hz at full, q, share. */
  whistle: number[];
}

export const flow: MachineKind<FlowParams> = {
  channels: { speed: 0 },
  read: (n) => ({
    speed: n.get('speed').num({ gt: 0 }),
    band: [...n.get('band').range({ gt: 0, max: 20000 })],
    rise: n.get('rise').num({ gt: 0, max: 4 }),
    follow: n.get('follow').num({ min: 0, max: 1.5 }),
    push: n.opt('push')?.num({ min: 0, max: 10 }) ?? 0,
    gust: n.opt('gust')?.tuple([{ min: 0, max: 1 }, { gt: 0, max: 5 }]) ?? [],
    drops: n.opt('drops')?.tuple([{ gt: 0, max: 10 }, { gt: 0, max: 16000 }]) ?? [],
    whistle: n.opt('whistle')?.tuple([{ gt: 0, max: 16000 }, { gt: 0, max: 200 }, { gt: 0, max: 20 }]) ?? [],
  }),
  full: (p) => ({ speed: p.speed }),
  build(p, b) {
    const pink = b.noise('pink', 0.15);
    const low = b.filter('high', p.band[0]!, pink);
    const high = b.filter('low', p.band[1]!, low);
    const parts: Node[] = [high];
    const brown = p.push > 0 ? b.noise('brown', 0.55) : null;
    if (brown !== null) parts.push(b.gain(p.push, [brown]));
    const whistle = p.whistle.length > 0 ? b.filter('band', p.whistle[0]!, pink, p.whistle[1]) : null;
    if (whistle !== null) parts.push(b.gain(p.whistle[2]!, [whistle]));
    if (p.drops.length > 0) parts.push(b.gain(p.drops[0]!, [b.filter('band', p.drops[1]!, b.noise('grains', 0.25), 1.5)]));
    const steady = b.gain(1, parts);
    // Slow noise: brown noise played so slowly that its lumps come as often as gusts do.
    const slow = p.gust.length > 0 ? b.noise('brown', 0.8) : null;
    const depth = slow === null ? null : b.gain(0, [slow]);
    const out = b.gain(0, [steady], depth === null ? [] : [depth]);
    return (c, { doppler }, set) => {
      const share = Math.abs(c['speed']!) / p.speed;
      const level = Math.min(4, share ** p.rise);
      const pitch = Math.max(0.05, share) ** p.follow * doppler;
      set[pink] = doppler;
      set[low] = p.band[0]! * pitch;
      set[high] = p.band[1]! * pitch;
      if (whistle !== null) set[whistle] = p.whistle[0]! * pitch;
      if (slow !== null && depth !== null) {
        set[slow] = p.gust[1]! / 100;
        // The noise is 0.1 strong: ten times that is the depth, and three times the usual swing must not turn it over.
        set[depth] = 3.3 * clamp01(p.gust[0]!) * level;
      }
      set[out] = level;
    };
  },
};

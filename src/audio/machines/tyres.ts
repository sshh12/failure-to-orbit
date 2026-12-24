/** Tyres of one axle or one vehicle on whatever they roll over: tread noise, stones, rumble, and the squeal of a sliding one. */
import type { SurfaceSoundDef } from '@/core/contracts/sound';
import { clamp01, dbOf, gainOf, type MachineKind } from './kind';

interface TyreParams {
  radius: number;
  /** Blocks of the tread around the wheel, and their share. */
  blocks: number;
  tread: number;
  /** A tyre's own share of stones and rumble: a coarse or a metal wheel has more. */
  grain: number;
  /** The highest frequency it passes on, Hz: air hears all of it, a seat hardly any. */
  muffleHz: number;
}

/** Speed at which a source's level holds, m/s, on the first class of data/defs/surfaces.json. */
const FULL_SPEED = 20;

export const tyres: MachineKind<TyreParams> = {
  channels: { speed: 0, slip: 0, load: 1, surface: -1 },
  read: (n) => ({
    radius: n.get('radius').num({ gt: 0, max: 5 }),
    blocks: n.get('blocks').num({ min: 1, max: 400, int: true }),
    tread: n.get('tread').num({ min: 0, max: 4 }),
    grain: n.get('grain').num({ min: 0, max: 4 }),
    muffleHz: n.get('muffleHz').num({ gt: 0, max: 20000 }),
  }),
  full: () => ({ speed: FULL_SPEED, slip: 0, load: 1, surface: 0 }),
  build(p, b, { surfaces, ground: usual }) {
    const rolling = b.filter('band', 900, b.noise('white', 0.2), 0.7);
    const stones = b.noise('grains', 0.6);
    const patter = b.filter('band', 1800, stones, 0.6);
    const uneven = b.noise('brown', 0.1);
    const rumble = b.filter('low', 120, uneven);
    const tread = b.wave([0, 1, 0.3], 29);
    // A sliding tyre does not hold its note: slow noise pulls at it.
    const slow = b.noise('brown', 0.9);
    const pull = b.gain(900, [slow]);
    const squeal = b.wave([0, 1, 0.45, 0.3, 0.12, 0.08], 31, [pull]);
    const g = { rolling: b.gain(0, [rolling]), patter: b.gain(0, [patter]), rumble: b.gain(0, [rumble]), tread: b.gain(0, [tread]), squeal: b.gain(0, [squeal]) };
    b.filter('low', p.muffleHz, b.gain(1, [g.rolling, g.patter, g.rumble, g.tread, g.squeal]));
    return (c, { doppler }, set) => {
      const v = Math.abs(c['speed']!);
      const slip = clamp01(Math.abs(c['slip']!));
      const load = Math.sqrt(clamp01(c['load']!));
      const s: SurfaceSoundDef = surfaces[c['surface']!] ?? usual;
      const loud = v > 0.05 ? load * gainOf(2 * dbOf(v / FULL_SPEED, 0.025)) : 0;
      set[slow] = 0.02;
      set[rolling] = s.peak * doppler;
      set[stones] = Math.min(4, 0.25 + v / 12) * doppler;
      set[patter] = s.grainHz * doppler;
      set[uneven] = Math.min(3, 0.3 + v / 15) * doppler;
      set[tread] = (v / (2 * Math.PI * p.radius)) * p.blocks * doppler;
      set[squeal] = (780 + 160 * (1 - slip)) * doppler;
      set[g.rolling] = s.road * loud;
      set[g.patter] = load * s.grain * p.grain * Math.min(1.5, Math.sqrt(v / 8));
      set[g.rumble] = load * s.rumble * p.grain * Math.min(1.5, v / 10);
      set[g.tread] = 0.03 * p.tread * s.road * loud;
      // Slip while standing is a spinning wheel, and that squeals too.
      set[g.squeal] = 0.25 * load * s.squeal * slip ** 1.5;
    };
  },
};

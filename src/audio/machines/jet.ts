/**
 * Turbofan or turbojet. Two sounds in one: the fan, a whine at its blade tone that turns into a buzz-saw at every multiple
 * of the shaft's speed once the blade tips pass the speed of sound, heard ahead; and the jet, noise that is deeper the
 * larger and slower it is, heard behind, with the crackle of reheat. So a machine flying past changes from whine to roar.
 */
import { clamp01, dbOf, gainOf, orders, type MachineKind } from './kind';
import type { Node } from './patch';

interface JetParams {
  /** Fan: blades, tip diameter m, shaft speeds at full, rpm. */
  blades: number;
  fan: number;
  rpm1: number;
  rpm2: number;
  /** Jet: nozzle diameter m, speed of the dry jet at full thrust m/s. */
  nozzle: number;
  jetSpeed: number;
  /** Share of each in this source, dB; one left out is not played at all. */
  fanDb: number | null;
  jetDb: number | null;
}

/** Speed of sound where fans turn, m/s. */
const SOUND = 340;

/** A steady strength for a multiple of the shaft's speed: every fan has its own uneven blades. */
const uneven = (n: number): number => {
  const x = Math.sin(n * 127.1) * 43758.5453;
  return x - Math.floor(x);
};

function fanWaves(blades: number): { whine: number[]; saw: number[] } {
  const whine: number[][] = [];
  const saw: number[][] = [];
  for (let n = 1; n <= Math.min(250, 3 * blades); n++) {
    saw.push([n, 0.2 * (0.35 + uneven(n)) * Math.exp(-((n / blades - 0.45) ** 2) / 0.35)]);
    whine.push([n, n % blades === 0 ? (n / blades) ** -1.5 : 0.015 * uneven(n + 500)]);
  }
  return { whine: orders(whine), saw: orders(saw) };
}

export const jet: MachineKind<JetParams> = {
  channels: { n1: 0, n2: 0, thrust: 0, reheat: 0 },
  read: (n) => ({
    blades: n.get('blades').num({ min: 5, max: 80, int: true }),
    fan: n.get('fan').num({ gt: 0, max: 5 }),
    rpm1: n.get('rpm1').num({ gt: 0 }),
    rpm2: n.get('rpm2').num({ gt: 0 }),
    nozzle: n.get('nozzle').num({ gt: 0, max: 5 }),
    jetSpeed: n.get('jetSpeed').num({ gt: 0, max: 2000 }),
    fanDb: n.opt('fanDb')?.num({ min: -60, max: 20 }) ?? null,
    jetDb: n.opt('jetDb')?.num({ min: -60, max: 20 }) ?? null,
  }),
  full: () => ({ n1: 1, n2: 1, thrust: 1, reheat: 1 }),
  build(p, b) {
    const heard: Node[] = [];
    const fan = p.fanDb === null ? null : gainOf(p.fanDb);
    const roar = p.jetDb === null ? null : gainOf(p.jetDb);
    const f =
      fan === null
        ? null
        : (() => {
            const waves = fanWaves(p.blades);
            const whine = b.wave(waves.whine, 11);
            const saw = b.wave(waves.saw, 12);
            const core = b.wave(orders([14, 20, 25, 33, 49].map((n) => [n, 0.4])), 13);
            const g = { whine: b.gain(0, [whine]), saw: b.gain(0, [saw]), core: b.gain(0, [core]) };
            heard.push(g.whine, g.saw, g.core);
            return { whine, saw, core, g };
          })();
    const j =
      roar === null
        ? null
        : (() => {
            const pink = b.noise('pink', 0.1);
            const white = b.noise('white', 0.4);
            const brown = b.noise('brown', 0.7);
            const grains = b.noise('grains', 0.2);
            const low = b.steepLow(200, pink);
            const mid = b.filter('band', 500, white, 0.5);
            const hiss = b.filter('high', 2500, white);
            const rumble = b.filter('low', 90, brown);
            const crackle = b.filter('high', 350, grains);
            const g = { low: b.gain(0, [low[1]]), mid: b.gain(0, [mid]), hiss: b.gain(0, [hiss]), rumble: b.gain(0, [rumble]), crackle: b.gain(0, [crackle]) };
            heard.push(g.low, g.mid, g.hiss, g.rumble, g.crackle);
            return { pink, white, grains, low, mid, rumble, g };
          })();
    b.gain(1, heard);
    return (c, { doppler, aft }, set) => {
      const n1 = clamp01(c['n1']!);
      const thrust = clamp01(c['thrust']!);
      const reheat = clamp01(c['reheat']!);
      if (f && fan !== null) {
        const turn = (n1 * p.rpm1) / 60;
        const saw = clamp01(((Math.PI * p.fan * turn) / SOUND - 0.95) / 0.25);
        const level = n1 > 0 ? fan * gainOf(-9 + dbOf(n1) - 10 * aft) : 0;
        set[f.whine] = turn * doppler;
        set[f.saw] = turn * doppler;
        set[f.core] = ((clamp01(c['n2']!) * p.rpm2) / 60) * doppler;
        set[f.g.whine] = 0.16 * level * (1 - 0.6 * saw);
        set[f.g.saw] = 0.3 * level * saw;
        set[f.g.core] = 0.05 * fan * gainOf(-4 - 6 * aft) * Math.min(1, 1.4 * clamp01(c['n2']!));
      }
      if (j && roar !== null) {
        // The middle of a jet's noise lies at 0.2 of its speed over its width; ahead of it one hears the finer noise at the nozzle.
        const middle = ((0.2 * p.jetSpeed * Math.sqrt(Math.max(1e-4, thrust)) * (1 + 0.55 * reheat)) / p.nozzle) * doppler * (1 + 2 * (1 - aft));
        const level = roar * thrust ** 2 * gainOf(9 * reheat - 12 * (1 - aft));
        set[j.pink] = set[j.white] = set[j.grains] = doppler;
        set[j.low[0]] = set[j.low[1]] = 2.2 * middle;
        set[j.mid] = 2.5 * middle;
        set[j.rumble] = Math.max(40, 0.35 * middle);
        set[j.g.low] = 3.4 * level;
        set[j.g.mid] = 3 * gainOf(-2) * level;
        set[j.g.hiss] = 0.5 * gainOf(-8) * level;
        set[j.g.rumble] = 2.4 * level;
        set[j.g.crackle] = 1.6 * gainOf(-4) * level * reheat * aft;
      }
    };
  },
};

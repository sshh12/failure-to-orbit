/**
 * Piston engine, with a propeller if it has one. The firing is a loop of many different cycles, made on the device: one hard
 * and even for full load, one soft and uneven for none. Only the loop's rate follows the shaft; the pipe and the body are
 * filters that stay where they are, so an engine that turns faster does not sound like a smaller one.
 */
import { clamp01, type MachineKind } from './kind';
import { buildBlades, FULL_TIP } from './propeller';

interface PistonParams {
  cylinders: number;
  /** Speed the firing loop is made at, and the highest one, rpm. */
  refRpm: number;
  redline: number;
  /** How sudden each stroke is, 0..1, and how far every second one comes late (a V engine's burble), in strokes. */
  sharp: number;
  uneven: number;
  /** Resonances of pipe, silencer and body: [Hz, q, dB]. */
  pipes: number[][];
  intakeHz: number;
  /** Tappets and injectors. */
  clatter: number;
  /** [blades, fall of an overtone in dB, share]; empty = no propeller. */
  propeller: number[];
}

/** A loop is no longer than this, s. */
const LONGEST = 2.5;

/** Strokes of a four-stroke engine before any pipe, wrapped around so that the loop has no seam. */
export function firing(p: Pick<PistonParams, 'cylinders' | 'refRpm' | 'uneven'> & { sharp: number; rough: number; seed: number }, sampleRate: number): Float32Array {
  const cycle = (120 / p.refRpm) * sampleRate;
  const cycles = Math.max(8, Math.min(48, Math.floor((LONGEST * sampleRate) / cycle)));
  const n = Math.round(cycle * cycles);
  const out = new Float32Array(n);
  let s = p.seed;
  const random = (): number => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
  const own = Array.from({ length: p.cylinders }, () => 1 + 0.25 * (random() - 0.5));
  const late = Array.from({ length: p.cylinders }, (_, i) => (i % 2 ? p.uneven : 0) + 0.01 * (random() - 0.5));
  const width = (cycle / p.cylinders) * (1 - 0.8 * p.sharp);
  for (let c = 0; c < cycles; c++) {
    for (let k = 0; k < p.cylinders; k++) {
      const at = Math.round((c + (k + late[k]!) / p.cylinders) * cycle) + n;
      const strength = own[k]! * (1 + p.rough * (2 * random() - 1));
      for (let i = 0; i < 3 * width; i++) {
        const t = i / width;
        const pulse = t < 0.12 ? t / 0.12 : Math.exp(-3.2 * (t - 0.12));
        const j = (at + i) % n;
        out[j] = out[j]! + strength * pulse * (1 + 0.35 * p.sharp * (2 * random() - 1));
      }
    }
  }
  let mean = 0;
  for (const v of out) mean += v / n;
  let power = 0;
  for (const v of out) power += (v - mean) ** 2 / n;
  const g = 0.1 / Math.sqrt(power);
  for (let i = 0; i < n; i++) out[i] = (out[i]! - mean) * g;
  return out;
}

export const piston: MachineKind<PistonParams> = {
  channels: { rpm: 0, load: 0.3, tip: FULL_TIP },
  read: (n) => ({
    cylinders: n.get('cylinders').num({ min: 1, max: 24, int: true }),
    refRpm: n.get('refRpm').num({ min: 100, max: 20000 }),
    redline: n.get('redline').num({ min: 100, max: 20000 }),
    sharp: n.get('sharp').num({ min: 0, max: 1 }),
    uneven: n.opt('uneven')?.num({ min: 0, max: 0.5 }) ?? 0,
    pipes: n.get('pipes').arr(1).map((row) => row.tuple([{ gt: 0 }, { gt: 0 }, { min: -24, max: 24 }])),
    intakeHz: n.get('intakeHz').num({ gt: 0 }),
    clatter: n.get('clatter').num({ min: 0, max: 4 }),
    propeller: n.opt('propeller')?.tuple([{ min: 2, max: 8, int: true }, { min: 1, max: 20 }, { gt: 0, max: 4 }]) ?? [],
  }),
  full: (p) => ({ rpm: p.redline, load: 1, tip: FULL_TIP }),
  build(p, b) {
    const loop = (name: string, sharp: number, rough: number, seed: number) => ({ from: 'made' as const, key: `firing/${name}/${JSON.stringify([p.cylinders, p.refRpm, p.uneven, sharp])}`, make: (sampleRate: number) => firing({ ...p, sharp, rough, seed }, sampleRate) });
    const hard = b.loop(loop('hard', p.sharp, 0.1, 5), 0);
    const soft = b.loop(loop('soft', 0.1, 0.5, 9), 0.3);
    const hardGain = b.gain(0, [hard]);
    const softGain = b.gain(0, [soft]);
    let body = b.gain(1, [hardGain, softGain]);
    for (const [hz, q, dB] of p.pipes) body = b.filter('peak', hz!, body, q, dB);
    const open = b.filter('low', 3000, body);
    const pipe = b.gain(0, [open]);
    const air = b.gain(0, [b.filter('band', p.intakeHz, b.noise('pink', 0.5), 1.2)]);
    const tappets = b.noise('grains', 0.5);
    const clatter = b.gain(0, [b.filter('band', 2600, tappets, 0.8)]);
    const blades = p.propeller.length > 0 ? buildBlades({ blades: p.propeller[0]!, fall: p.propeller[1]! }, b) : null;
    b.gain(1, blades ? [pipe, air, clatter, b.gain(0.35 * p.propeller[2]!, [blades.out])] : [pipe, air, clatter]);
    return (c, { doppler }, set) => {
      const rpm = Math.max(0, c['rpm']!);
      const load = clamp01(c['load']!);
      const turn = Math.min(1.2, rpm / p.redline);
      const runs = rpm > 0 ? 1 : 0;
      set[hard] = set[soft] = set[tappets] = (rpm / p.refRpm) * doppler;
      set[hardGain] = 2.2 * Math.sqrt(load + 0.05);
      set[softGain] = 1.6 * Math.sqrt(1 - 0.8 * load);
      set[open] = 700 + 5200 * (0.35 + 0.65 * load) * turn;
      // With the throttle shut the strokes hardly push: the same engine is half as strong.
      set[pipe] = runs * 0.6 * (0.4 + turn) * (0.5 + 0.5 * load);
      set[air] = 1.6 * load * turn;
      set[clatter] = runs * p.clatter * (0.3 + 0.7 * turn);
      blades?.drive(rpm, c['tip']!, doppler, set);
    };
  },
};

/** Horns, sirens and alarms: patterns of tones, each a loop made on the device, of which the machine's state picks one. */
import { orders, readOrders, type MachineKind } from './kind';

interface TonesParams {
  /**
   * One row a pattern, played over and over while channel `state` is its number (1 for the first): [Hz at the start, Hz at the end,
   * seconds] for each stretch, one after another; 0 Hz is a pause.
   */
  patterns: number[][];
  /** Multiples of the note and their strength. */
  orders: number[][];
  /** Notes sounding together, over the first: a horn's chord. */
  chord: number[];
}

/** Samples of one turn of the note: summing its multiples afresh for every sample would hold a frame up. */
const TURN = 2048;

function turnOf(amps: readonly number[], highestHz: number, sampleRate: number): Float32Array {
  const out = new Float32Array(TURN + 1);
  for (let m = 1; m < amps.length; m++) {
    if (amps[m]! === 0 || m * highestHz > 0.45 * sampleRate) continue;
    for (let i = 0; i <= TURN; i++) out[i] = out[i]! + amps[m]! * Math.sin((2 * Math.PI * m * i) / TURN + m * m);
  }
  return out;
}

/** Rise and fall at the edges of a tone, s: without them every one clicks. */
const EDGE = 0.004;

export function patternLoop(row: readonly number[], amps: readonly number[], chord: readonly number[], sampleRate: number): Float32Array {
  const stretches = Array.from({ length: row.length / 3 }, (_, i) => ({ from: row[3 * i]!, to: row[3 * i + 1]!, n: Math.round(row[3 * i + 2]! * sampleRate) }));
  const out = new Float32Array(stretches.reduce((s, x) => s + x.n, 0));
  const endless = stretches.every((s) => s.from > 0);
  for (const over of chord) {
    // A pattern without a pause comes back to where it began: its notes are bent until the turns of the whole loop are whole.
    const turns = stretches.reduce((s, x) => s + ((x.from + x.to) / 2) * over * (x.n / sampleRate), 0);
    const bend = endless ? Math.max(1, Math.round(turns)) / turns : 1;
    let phase = 0;
    let at = 0;
    stretches.forEach((s, k) => {
      const before = stretches[(k + stretches.length - 1) % stretches.length]!;
      const after = stretches[(k + 1) % stretches.length]!;
      const turn = turnOf(amps, Math.max(s.from, s.to) * over * bend, sampleRate);
      for (let i = 0; i < s.n; i++) {
        const hz = (s.from + (s.to - s.from) * (i / s.n)) * over * bend;
        phase += hz / sampleRate;
        if (hz === 0) continue;
        const rise = before.from === 0 ? Math.min(1, i / (EDGE * sampleRate)) : 1;
        const fall = after.from === 0 ? Math.min(1, (s.n - 1 - i) / (EDGE * sampleRate)) : 1;
        const place = (phase % 1) * TURN;
        const j = Math.floor(place);
        const v = turn[j]! + (turn[j + 1]! - turn[j]!) * (place - j);
        out[at + i] = out[at + i]! + 0.1 * v * rise * fall;
      }
      at += s.n;
    });
  }
  return out;
}

export const tones: MachineKind<TonesParams> = {
  channels: { state: 0 },
  read: (n) => ({
    patterns: n.get('patterns').arr(1).map((row) => {
      const values = row.arr(3).map((x) => x.num({ min: 0, max: 16000 }));
      if (values.length % 3 !== 0) row.fail('is [Hz at the start, Hz at the end, seconds] for each stretch');
      if (values.every((v, i) => i % 3 === 2 || v === 0)) row.fail('has no tone in it');
      return values;
    }),
    orders: readOrders(n.get('orders')),
    chord: n.opt('chord')?.arr(1).map((x) => x.num({ gt: 0, max: 8 })) ?? [1],
  }),
  full: () => ({ state: 1 }),
  build(p, b) {
    const amps = orders(p.orders);
    const loops = p.patterns.map((row) => b.loop({ from: 'made', key: `tones/${JSON.stringify([row, p.orders, p.chord])}`, make: (sampleRate) => patternLoop(row, amps, p.chord, sampleRate) }));
    const gains = loops.map((loop) => b.gain(0, [loop]));
    b.gain(1, gains);
    return (c, { doppler }, set) => {
      const state = Math.round(c['state']!);
      loops.forEach((loop, i) => {
        set[loop] = doppler;
        set[gains[i]!] = state === i + 1 ? 1 : 0;
      });
    };
  },
};

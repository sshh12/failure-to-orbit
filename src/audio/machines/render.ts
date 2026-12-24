/**
 * A machine without a page: the same patch worked out sample by sample, block by block of 128 as a browser does it. For
 * measuring sources (tools/audio/sources.ts) and for tests; the page plays voice.ts.
 */
import type { Channels, Sense } from './kind';
import { GLIDE, phasesOf, type PatchNode } from './patch';
import { madeKey, makeSamples, startOf } from './samples';
import type { SoundSource } from './source';

export const BLOCK = 128;

/** Samples of a sound file's loop, by asset id; null = it is missing. */
export type LoopSamples = (id: string) => Float32Array | null;

type Unit = (value: Float64Array, inputs: readonly Float32Array[], out: Float32Array) => void;

const made = new Map<string, Float32Array>();

function loopUnit(node: PatchNode & { kind: 'loop' }, sampleRate: number, seed: number, files: LoopSamples): Unit {
  const s = node.samples;
  let samples: Float32Array | null;
  if (s.from === 'asset') samples = files(s.id);
  else {
    const key = `${sampleRate}/${madeKey(s)}`;
    samples = made.get(key) ?? makeSamples(s, sampleRate);
    made.set(key, samples);
  }
  if (!samples) return (_, __, out) => void out.fill(0);
  const x = samples;
  let at = Math.floor(startOf(node.start, seed) * x.length);
  return (rate, _, out) => {
    for (let i = 0; i < BLOCK; i++) {
      const k = Math.floor(at);
      const a = x[k]!;
      out[i] = a + (x[k + 1 < x.length ? k + 1 : 0]! - a) * (at - k);
      at += Math.max(0, rate[i]!);
      while (at >= x.length) at -= x.length;
    }
  };
}

const TABLE = 4096;

/** One turn of the wave for each of a few pitches, without the multiples that would lie beyond what the rate can carry. */
function waveUnit(node: PatchNode & { kind: 'wave' }, sampleRate: number): Unit {
  const phases = phasesOf(node.amps, node.seed);
  const tables: { most: number; turn: Float32Array }[] = [];
  const sum = new Float32Array(TABLE);
  let done = 0;
  for (let most = 1; done < node.amps.length - 1; most *= 2) {
    for (let n = done + 1; n <= Math.min(most, node.amps.length - 1); n++) {
      const a = node.amps[n]!;
      if (a !== 0) for (let i = 0; i < TABLE; i++) sum[i] = sum[i]! + a * Math.sin((2 * Math.PI * n * i) / TABLE + phases[n]!);
    }
    done = Math.min(most, node.amps.length - 1);
    tables.push({ most: done, turn: sum.slice() });
  }
  let at = 0;
  return (hz, _, out) => {
    const room = (0.5 * sampleRate) / Math.max(1, Math.abs(hz[0]!));
    let turn = tables[0]!.turn;
    for (const t of tables) if (t.most <= room) turn = t.turn;
    if (room < 1) return void out.fill(0);
    for (let i = 0; i < BLOCK; i++) {
      const k = Math.floor(at);
      out[i] = turn[k]! + (turn[(k + 1) % TABLE]! - turn[k]!) * (at - k);
      at += (Math.max(0, hz[i]!) * TABLE) / sampleRate;
      while (at >= TABLE) at -= TABLE;
    }
  };
}

const sumInto = (inputs: readonly Float32Array[], out: Float32Array): void => {
  out.fill(0);
  for (const x of inputs) for (let i = 0; i < BLOCK; i++) out[i] = out[i]! + x[i]!;
};

/** The biquads of the Web Audio specification. */
function filterUnit(node: PatchNode & { kind: 'filter' }, sampleRate: number): Unit {
  let x1 = 0;
  let x2 = 0;
  let y1 = 0;
  let y2 = 0;
  return (hz, inputs, out) => {
    sumInto(inputs, out);
    const w = (2 * Math.PI * Math.min(0.45 * sampleRate, Math.max(1, hz[0]!))) / sampleRate;
    const c = Math.cos(w);
    const alpha = Math.sin(w) / (2 * node.q);
    const A = 10 ** (node.peakDb / 40);
    let b0: number;
    let b1 = -2 * c;
    let b2: number;
    let a0 = 1 + alpha;
    let a2 = 1 - alpha;
    if (node.shape === 'low') {
      b1 = 1 - c;
      b0 = b2 = b1 / 2;
    } else if (node.shape === 'high') {
      b1 = -(1 + c);
      b0 = b2 = -b1 / 2;
    } else if (node.shape === 'band') {
      b0 = alpha;
      b1 = 0;
      b2 = -alpha;
    } else {
      b0 = 1 + alpha * A;
      b2 = 1 - alpha * A;
      a0 = 1 + alpha / A;
      a2 = 1 - alpha / A;
    }
    for (let i = 0; i < BLOCK; i++) {
      const x = out[i]!;
      const y = (b0 * x + b1 * x1 + b2 * x2 + 2 * c * y1 - a2 * y2) / a0;
      x2 = x1;
      x1 = x;
      y2 = y1;
      y1 = y;
      out[i] = y;
    }
  };
}

const gainUnit: Unit = (gain, inputs, out) => {
  sumInto(inputs, out);
  for (let i = 0; i < BLOCK; i++) out[i] = out[i]! * gain[i]!;
};

export interface PlainVoice {
  /** The next 128 samples with the machine in this state. The array is used again by the next call. */
  block(channels: Channels, sense: Sense): Float32Array;
}

export function createPlainVoice(source: SoundSource, sampleRate: number, seed = 1, files: LoopSamples = () => null): PlainVoice {
  const { nodes, out } = source.patch;
  const set = Float64Array.from(nodes, (n) => n.at);
  const now = new Float64Array(nodes.length);
  const outs = nodes.map(() => new Float32Array(BLOCK));
  const inputs = nodes.map((n) => n.inputs.map((i) => outs[i]!));
  const units = nodes.map((n): Unit => (n.kind === 'loop' ? loopUnit(n, sampleRate, seed, files) : n.kind === 'wave' ? waveUnit(n, sampleRate) : n.kind === 'filter' ? filterUnit(n, sampleRate) : gainUnit));
  const value = new Float64Array(BLOCK);
  const result = new Float32Array(BLOCK);
  const share = 1 - Math.exp(-BLOCK / sampleRate / GLIDE);
  let first = true;
  return {
    block(channels, sense) {
      source.drive(channels, sense, set);
      for (let k = 0; k < nodes.length; k++) {
        const from = first ? set[k]! : now[k]!;
        const to = from + (set[k]! - from) * share;
        now[k] = to;
        for (let i = 0; i < BLOCK; i++) value[i] = from + ((to - from) * i) / BLOCK;
        for (const m of nodes[k]!.movedBy) for (let i = 0; i < BLOCK; i++) value[i] = value[i]! + outs[m]![i]!;
        units[k]!(value, inputs[k]!, outs[k]!);
      }
      first = false;
      for (let i = 0; i < BLOCK; i++) result[i] = outs[out]![i]! * source.gain;
      return result;
    },
  };
}

/** `seconds` of a source; `at` gives its channels and how it is heard at each time. */
export function renderSource(source: SoundSource, seconds: number, at: (t: number) => { channels: Channels; sense?: Sense }, o: { sampleRate?: number; seed?: number; files?: LoopSamples } = {}): Float32Array {
  const sampleRate = o.sampleRate ?? 48000;
  const voice = createPlainVoice(source, sampleRate, o.seed, o.files);
  const blocks = Math.ceil((seconds * sampleRate) / BLOCK);
  const out = new Float32Array(blocks * BLOCK);
  for (let k = 0; k < blocks; k++) {
    const { channels, sense } = at((k * BLOCK) / sampleRate);
    out.set(voice.block(channels, sense ?? { doppler: 1, aft: 1 }), k * BLOCK);
  }
  return out;
}

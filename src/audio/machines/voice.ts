/** A machine in the page: its patch as Web Audio nodes of any context, live or offline. */
import type { AssetBank } from '../assets';
import type { Channels, Sense } from './kind';
import { GLIDE, phasesOf, type PatchNode } from './patch';
import { madeKey, makeSamples, startOf, type Made } from './samples';
import type { SoundSource } from './source';

const FADE = 0.02;
/** A value that has moved by less than this share is left alone: nobody hears it, and every change costs the audio thread. */
const SAME = 1e-3;

export interface MachineVoice {
  /** -20 dBFS at full (OUTPUT_AT_FULL), whatever the machine; mono. */
  readonly output: AudioNode;
  readonly nodeCount: number;
  /** Follows the machine. The first call starts it. */
  apply(channels: Channels, sense: Sense, time: number): void;
  /** Fades out and lets go of its nodes. */
  release(time: number): void;
}

const buffers = new Map<string, AudioBuffer>();

function bufferOf(ctx: BaseAudioContext, s: Made): AudioBuffer {
  const key = `${ctx.sampleRate}/${madeKey(s)}`;
  let buffer = buffers.get(key);
  if (!buffer) {
    const samples = makeSamples(s, ctx.sampleRate);
    buffer = new AudioBuffer({ length: samples.length, sampleRate: ctx.sampleRate, numberOfChannels: 1 });
    buffer.getChannelData(0).set(samples);
    buffers.set(key, buffer);
  }
  return buffer;
}

/**
 * Makes one of the loops a source still lacks, a few milliseconds of work each, and says whether it had them all. Called once
 * a frame before the source sounds, it keeps a voice's start out of the frame.
 */
export function prepareMachine(ctx: BaseAudioContext, source: SoundSource): boolean {
  for (const node of source.patch.nodes) {
    if (node.kind !== 'loop' || node.samples.from === 'asset' || buffers.has(`${ctx.sampleRate}/${madeKey(node.samples)}`)) continue;
    bufferOf(ctx, node.samples);
    return false;
  }
  return true;
}

const waves = new WeakMap<BaseAudioContext, Map<PatchNode, PeriodicWave>>();

function waveOf(ctx: BaseAudioContext, node: PatchNode & { kind: 'wave' }): PeriodicWave {
  let made = waves.get(ctx);
  if (!made) waves.set(ctx, (made = new Map()));
  let wave = made.get(node);
  if (!wave) {
    const phases = phasesOf(node.amps, node.seed);
    const real = Float32Array.from(node.amps, (a, n) => a * Math.sin(phases[n]!));
    const imag = Float32Array.from(node.amps, (a, n) => a * Math.cos(phases[n]!));
    wave = new PeriodicWave(ctx, { real, imag, disableNormalization: true });
    made.set(node, wave);
  }
  return wave;
}

const SHAPES = { low: 'lowpass', high: 'highpass', band: 'bandpass', peak: 'peaking' } as const;
/** Web Audio takes the q of a low-pass and a high-pass in dB, that of the others plain. */
const qOf = (node: PatchNode & { kind: 'filter' }): number => (node.shape === 'low' || node.shape === 'high' ? 20 * Math.log10(node.q) : node.q);

export function createMachineVoice(ctx: BaseAudioContext, source: SoundSource, bank: AssetBank, seed: number): MachineVoice {
  const nodes: AudioNode[] = [];
  const params: AudioParam[] = [];
  const sources: { node: AudioScheduledSourceNode; start: (time: number) => void; started: boolean }[] = [];
  let began: number | null = null;
  let released = false;

  for (const spec of source.patch.nodes) {
    let node: AudioNode;
    if (spec.kind === 'loop') {
      const s = spec.samples;
      const from = startOf(spec.start, seed);
      const loop = new AudioBufferSourceNode(ctx, { loop: true });
      const entry = { node: loop, started: false, start: (time: number) => loop.start(time, from * loop.buffer!.duration) };
      if (s.from === 'asset') {
        loop.loopStart = s.start;
        loop.loopEnd = s.start + s.seconds;
        entry.start = (time) => loop.start(time, s.start + from * s.seconds);
        // Silent until its file is here, and for good when it never comes; the rest of the machine plays.
        bank.whenHere(s.id, (buffer) => {
          if (released) return;
          loop.buffer = buffer;
          if (began !== null) begin(entry, began);
        });
      } else loop.buffer = bufferOf(ctx, s);
      sources.push(entry);
      params.push(loop.playbackRate);
      node = loop;
    } else if (spec.kind === 'wave') {
      const osc = new OscillatorNode(ctx, { type: 'custom', periodicWave: waveOf(ctx, spec), frequency: 0 });
      sources.push({ node: osc, started: false, start: (time) => osc.start(time) });
      params.push(osc.frequency);
      node = osc;
    } else if (spec.kind === 'filter') {
      const filter = new BiquadFilterNode(ctx, { type: SHAPES[spec.shape], Q: qOf(spec), gain: spec.peakDb, channelCount: 1, channelCountMode: 'explicit' });
      params.push(filter.frequency);
      node = filter;
    } else {
      const gain = new GainNode(ctx, { gain: 0, channelCount: 1, channelCountMode: 'explicit' });
      params.push(gain.gain);
      node = gain;
    }
    for (const i of spec.inputs) nodes[i]!.connect(node);
    const moved = params[params.length - 1]!;
    // Once a block is enough for a pitch that glides, and a filter then keeps its coefficients for the block.
    if ((spec.kind === 'filter' || spec.kind === 'wave') && spec.movedBy.length === 0) moved.automationRate = 'k-rate';
    for (const i of spec.movedBy) nodes[i]!.connect(moved);
    nodes.push(node);
  }
  const output = new GainNode(ctx, { gain: 0, channelCount: 1, channelCountMode: 'explicit' });
  nodes[source.patch.out]!.connect(output);

  const set = Float64Array.from(source.patch.nodes, (n) => n.at);
  const last = new Float64Array(set.length).fill(NaN);
  const top = 0.45 * ctx.sampleRate;

  function begin(s: (typeof sources)[number], time: number): void {
    if (s.started || (s.node instanceof AudioBufferSourceNode && !s.node.buffer)) return;
    s.started = true;
    s.start(Math.max(time, ctx.currentTime));
  }

  return {
    output,
    nodeCount: nodes.length + 1,
    apply(channels, sense, time) {
      if (released) return;
      source.drive(channels, sense, set);
      for (let i = 0; i < set.length; i++) {
        const kind = source.patch.nodes[i]!.kind;
        const v = kind === 'wave' || kind === 'filter' ? Math.min(top, set[i]!) : set[i]!;
        if (v === last[i] || (v !== 0 && Math.abs(v - last[i]!) < SAME * Math.abs(v))) continue;
        last[i] = v;
        // A target follows on from wherever the last one has come to: no need to hold the value first, which not every browser can.
        if (began === null) params[i]!.setValueAtTime(v, time);
        else params[i]!.setTargetAtTime(v, time, GLIDE);
      }
      if (began !== null) return;
      began = time;
      output.gain.setValueAtTime(0, time);
      output.gain.linearRampToValueAtTime(source.gain, time + FADE);
      for (const s of sources) begin(s, time);
    },
    release(time) {
      if (released) return;
      released = true;
      const letGo = (): void => {
        for (const n of nodes) n.disconnect();
        output.disconnect();
      };
      const sounding = sources.filter((s) => s.started);
      if (sounding.length === 0) return letGo();
      output.gain.setTargetAtTime(0, Math.max(time, (began ?? time) + FADE), FADE);
      for (const s of sounding) s.node.stop(time + 10 * FADE);
      sounding[0]!.node.onended = letGo;
    },
  };
}


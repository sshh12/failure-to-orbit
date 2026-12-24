/**
 * From a generated recording to the sounds that are shipped, and what is wrong with them: the one place that
 * process.mjs (which encodes them) and choose.mjs (which picks the best of several recordings) both ask.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { repoRoot } from './env.mjs';
import {
  SAMPLE_RATE,
  envelope,
  highpassZeroPhase,
  integratedLufs,
  loopSeam,
  makeLoop,
  maxMomentaryLufs,
  peak,
  quietStart,
  rms,
  scale,
  spectralCentroid,
  splitAtSilence,
  trimOneShot,
} from './dsp.mjs';

/** Raw take -> channel arrays at 48 kHz. ElevenLabs pcm_48000 output is interleaved stereo s16le. */
export function decodeRaw(rawFile, outputFormat) {
  const file = path.join(repoRoot, rawFile);
  if (!fs.existsSync(file)) throw new Error(`raw file missing: ${rawFile} (run tools/audio/generate.mjs)`);
  if (outputFormat.startsWith('pcm_')) {
    const rate = Number(outputFormat.split('_')[1]);
    if (rate !== SAMPLE_RATE) throw new Error(`${rawFile}: expected ${SAMPLE_RATE} Hz PCM, got ${rate}`);
    const pcm = fs.readFileSync(file);
    const n = pcm.length >> 2;
    const L = new Float64Array(n);
    const R = new Float64Array(n);
    for (let i = 0; i < n; i++) {
      L[i] = pcm.readInt16LE(i * 4) / 32768;
      R[i] = pcm.readInt16LE(i * 4 + 2) / 32768;
    }
    return [L, R];
  }
  const res = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-ac', '2', '-ar', String(SAMPLE_RATE), '-f', 'f32le', '-'], { maxBuffer: 1 << 28 });
  if (res.status !== 0) throw new Error(`ffmpeg decode of ${rawFile} failed: ${res.stderr}`);
  const buf = new Float32Array(res.stdout.buffer, res.stdout.byteOffset, res.stdout.length / 4);
  const n = buf.length >> 1;
  const L = new Float64Array(n);
  const R = new Float64Array(n);
  for (let i = 0; i < n; i++) {
    L[i] = buf[2 * i];
    R[i] = buf[2 * i + 1];
  }
  return [L, R];
}

export const mid = ([L, R]) => {
  const m = new Float64Array(L.length);
  for (let i = 0; i < L.length; i++) m[i] = 0.5 * (L[i] + R[i]);
  return m;
};

/** L/R correlation of a stereo take (1 = mono, 0 = decorrelated, < 0 = phase problems in a mono downmix). */
function correlation([L, R]) {
  let lr = 0;
  let ll = 0;
  let rr = 0;
  for (let i = 0; i < L.length; i++) {
    lr += L[i] * R[i];
    ll += L[i] * L[i];
    rr += R[i] * R[i];
  }
  return ll > 0 && rr > 0 ? lr / Math.sqrt(ll * rr) : 1;
}

function normalise(x, targetLufs, measure, peakDbfs) {
  let g = 10 ** ((targetLufs - measure(x)) / 20);
  const peakCap = 10 ** (peakDbfs / 20);
  const p = peak(x) * g;
  let limited = false;
  if (p > peakCap) {
    g *= peakCap / p;
    limited = true;
  }
  return { y: scale(x, g), gainDb: 20 * Math.log10(g), peakLimited: limited };
}

/** The sounds of one recording: [{ id, chans, extra }], levelled, not encoded. */
export function cut(sound, raw, prompts) {
  const targets = prompts.targets;
  const clean = raw.map((c) => highpassZeroPhase(c, sound.highpassHz ?? prompts.highpassHz));
  const stereo = (sound.channels ?? 1) === 2;
  if (stereo && sound.kind !== 'loop') throw new Error(`${sound.id}: only loops may be stereo`);
  const x = mid(clean);
  const results = [];
  // A blow is heard when it falls, not after what the recording has before it.
  const tight = sound.blow ? { startDb: -24, endDb: -48 } : {};
  const shot = (id, source, fades, extra) => {
    const n = normalise(trimOneShot(source, { ...fades, ...tight }), targets.oneshotLufs, maxMomentaryLufs, targets.peakDbfs);
    results.push({ id, chans: [n.y], extra: { kind: 'oneshot', channels: 1, ...extra, gainDb: +n.gainDb.toFixed(2), peakLimited: n.peakLimited } });
  };
  if (sound.kind === 'loop') {
    // A sound that comes and goes is joined where it is quietest: the recording is a loop itself, so it may begin anywhere.
    const turned = (c, by) => Float64Array.from({ length: c.length }, (_, i) => c[(i + by) % c.length]);
    const start = sound.quietSeam ? quietStart(x) : 0;
    const chans = (stereo ? clean : [x]).map((c) => makeLoop(start ? turned(c, start) : c, sound.crossfade, sound.quietSeam ? 0 : undefined));
    const lufs = stereo ? integratedLufs(mid(chans)) + 10 * Math.log10(2) : integratedLufs(chans[0]);
    let g = 10 ** ((targets.loopLufs - lufs) / 20);
    const p = Math.max(...chans.map(peak)) * g;
    const cap = 10 ** (targets.peakDbfs / 20);
    const limited = p > cap;
    if (limited) g *= cap / p;
    const out = chans.map((c) => scale(c, g));
    results.push({ id: sound.id, chans: out, extra: { kind: 'loop', channels: out.length, gainDb: +(20 * Math.log10(g)).toFixed(2), peakLimited: limited, seam: loopSeam(out.length === 2 ? mid(out) : out[0]) } });
  } else if (sound.kind === 'oneshot') {
    shot(sound.id, x, sound.fadeOut ? { fadeOut: sound.fadeOut } : {}, {});
  } else if (sound.kind === 'multi') {
    splitAtSilence(x, sound.split).forEach((p, i) => shot(`${sound.id}-${i + 1}`, p, { preRoll: 0.002, fadeIn: 0.001, fadeOut: 0.02 }, { splitFrom: sound.id }));
  } else throw new Error(`${sound.id}: unknown kind ${sound.kind}`);
  const corr = correlation(clean);
  for (const r of results) r.extra.sourceStereoCorrelation = +corr.toFixed(3);
  return results;
}

/** Below this a phone's loudspeaker gives next to nothing, Hz. */
const PHONE_HZ = 250;

/** What a listener would measure without ears. */
export function measure(x) {
  const all = rms(x);
  return {
    seconds: x.length / SAMPLE_RATE,
    centroidHz: spectralCentroid(x),
    /** What a phone's loudspeaker leaves of it, dB. */
    phoneDb: 20 * Math.log10(rms(highpassZeroPhase(x, PHONE_HZ)) / all),
    /** The level of the last 30 ms under the peak, dB: a sound that is cut off ends loud. */
    endDb: 20 * Math.log10((rms(x.subarray(Math.max(0, x.length - Math.round(0.06 * SAMPLE_RATE)), Math.max(1, x.length - Math.round(0.03 * SAMPLE_RATE)))) + 1e-9) / peak(x)),
    /** When it first comes near its full level, s. */
    onsetS: onset(x),
    /** The longest silence inside it, s, and how many times it rises out of one. */
    ...silences(x),
    /** The quietest tenth of a second under the usual one, dB: a loop that comes and goes is heard as one. */
    dipDb: dip(x),
    /** The longest run of samples at the very top: a clipped recording has flat tops. */
    flatTop: flatTop(x),
  };
}

function onset(x) {
  const env = envelope(x, 0.005);
  const near = peak(env) * 10 ** (-12 / 20);
  return env.findIndex((e) => e >= near) * 0.005;
}

function silences(x) {
  const win = 0.01;
  const env = envelope(x, win);
  const floor = peak(env) * 10 ** (-36 / 20);
  let run = 0;
  let holeS = 0;
  let rises = 0;
  let sounding = false;
  for (const e of env) {
    if (e < floor) {
      if (++run >= 5) sounding = false;
    } else {
      if (!sounding) {
        rises++;
        if (rises > 1) holeS = Math.max(holeS, run * win);
      }
      sounding = true;
      run = 0;
    }
  }
  return { holeS, rises };
}

function dip(x) {
  const env = Array.from(envelope(x, 0.1)).sort((a, b) => a - b);
  return 20 * Math.log10((env[0] + 1e-9) / env[env.length >> 1]);
}

function flatTop(x) {
  const top = peak(x) * 0.999;
  let run = 0;
  let most = 0;
  for (let i = 0; i < x.length; i++) {
    run = Math.abs(x[i]) >= top ? run + 1 : 0;
    if (run > most) most = run;
  }
  return most;
}

/** What is wrong with a finished sound against its prompt's `want`, in words. Empty = nothing that can be measured. */
export function faults(result, sound) {
  const want = sound.want;
  const x = result.chans.length === 2 ? mid(result.chans) : result.chans[0];
  const m = measure(x);
  const out = [];
  const between = (v, [lo, hi]) => v >= lo && v <= hi;
  if (!between(m.seconds, want.seconds)) out.push(`${m.seconds.toFixed(2)} s long, not ${want.seconds.join(' to ')}`);
  if (!between(m.centroidHz, want.centroidHz)) out.push(`centre at ${m.centroidHz.toFixed(0)} Hz, not ${want.centroidHz.join(' to ')}`);
  if (m.phoneDb < -14) out.push(`${m.phoneDb.toFixed(1)} dB on a phone`);
  if (m.flatTop > 8) out.push(`clipped (${m.flatTop} samples at the top)`);
  if (result.extra.gainDb > 30) out.push(`almost silent in the recording (${result.extra.gainDb.toFixed(0)} dB lifted)`);
  if (result.extra.kind === 'loop') {
    if (m.dipDb < -9 && !want.comesAndGoes) out.push(`falls ${m.dipDb.toFixed(0)} dB somewhere: not a steady loop`);
    if (result.extra.seam.jumpRatio > 4) out.push(`the loop's seam jumps ${result.extra.seam.jumpRatio.toFixed(1)} times the usual step`);
  } else {
    if (m.endDb > -24) out.push(`cut off at the end (${m.endDb.toFixed(0)} dB)`);
    if (m.holeS > 0.45) out.push(`a silence of ${m.holeS.toFixed(2)} s inside`);
    if (sound.blow && m.onsetS > 0.12) out.push(`falls only after ${m.onsetS.toFixed(2)} s`);
    if (want.single && m.rises > 1) out.push(`${m.rises} blows, not one`);
  }
  return { faults: out, m };
}

#!/usr/bin/env node
/**
 * Turns the generated source recordings (data/cache/audio/elevenlabs/, see generate.mjs) into the shipped
 * assets under public/assets/audio/ and writes tools/audio/assets-report.json with the measured numbers.
 *
 *   node tools/audio/process.mjs            process every take whose output is missing or out of date
 *   node tools/audio/process.mjs --all      re-process everything
 *
 * Every take is first high-passed at its own or the common highpassHz (zero-phase Butterworth: no infrasound, no DC).
 * Per kind (tools/audio/prompts.json):
 *   loop     edge trim, equal-power crossfade into a seamless loop, integrated loudness
 *            normalised to targets.loopLufs (BS.1770-4), sample peak capped at targets.peakDbfs
 *   oneshot  silence trim with short fades, maximum momentary loudness normalised to
 *            targets.oneshotLufs, peak cap
 *   multi    split at silences into <id>-1..n, each processed as a one-shot
 * `load` of a sound goes into data/defs/audio/assets.json: when the page fetches it (src/audio/assets.ts).
 * Output: Opus in WebM, 48 kHz, mono (stereo for loops marked channels: 2): decodeAudioData reads it in every browser
 * with WebGPU. A codec has no samples before the first and after the last, so a loop is written with WRAP_S of itself on
 * both sides, and data/defs/audio/assets.json says which part of the file is played.
 * Idempotent: an output is rebuilt only when its raw file's sha256 or the processing parameters change.
 */
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { cut, decodeRaw, mid } from './cut.mjs';
import { repoRoot } from './env.mjs';
import { readPrompts } from './prompts.mjs';
import { SAMPLE_RATE, integratedLufs, maxMomentaryLufs, peak, rms, spectralCentroid } from './dsp.mjs';

const PROCESS_VERSION = 6;
const EXT = 'webm';
/** A loop's margin on both sides, s: longer than what a codec's frames and its start-up smear. */
const WRAP_S = 0.1;
const BITRATE = { 1: '64k', 2: '96k' };
const prompts = readPrompts();
const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'tools', 'audio', 'manifest.json'), 'utf8'));
const outDir = path.join(repoRoot, 'public', 'assets', 'audio');
const defsFile = path.join(repoRoot, 'data', 'defs', 'audio', 'assets.json');
const defs = JSON.parse(fs.readFileSync(defsFile, 'utf8'));
const reportFile = path.join(repoRoot, 'tools', 'audio', 'assets-report.json');
const all = process.argv.includes('--all');
const report = fs.existsSync(reportFile) ? JSON.parse(fs.readFileSync(reportFile, 'utf8')) : { assets: {} };

/** Encode one or two channels (Float64Array each), with `wrap` samples of the loop before its start and after its end. */
function encodeOpus(channels, file, wrap) {
  const n = channels[0].length;
  const inter = new Float32Array((n + 2 * wrap) * channels.length);
  for (let c = 0; c < channels.length; c++) for (let i = 0; i < n + 2 * wrap; i++) inter[i * channels.length + c] = channels[c][(i - wrap + n) % n];
  const res = spawnSync(
    'ffmpeg',
    ['-v', 'error', '-y', '-f', 'f32le', '-ar', String(SAMPLE_RATE), '-ac', String(channels.length), '-i', '-', '-c:a', 'libopus', '-b:a', BITRATE[channels.length], '-map_metadata', '-1', '-fflags', '+bitexact', '-flags:a', '+bitexact', file],
    { input: Buffer.from(inter.buffer), maxBuffer: 1 << 28 },
  );
  if (res.status !== 0) throw new Error(`ffmpeg opus encode of ${file} failed: ${res.stderr}`);
}

function stats(y, extra) {
  const r = rms(y);
  return {
    durationS: +(y.length / SAMPLE_RATE).toFixed(3),
    peakDbfs: +(20 * Math.log10(peak(y))).toFixed(2),
    rmsDbfs: +(20 * Math.log10(r)).toFixed(2),
    integratedLufs: +integratedLufs(y).toFixed(2),
    maxMomentaryLufs: +maxMomentaryLufs(y).toFixed(2),
    spectralCentroidHz: Math.round(spectralCentroid(y)),
    ...extra,
  };
}

/** The sound's entry in data/defs/audio/assets.json. */
const asset = (id, sound, loop) => ({ file: `${id}.${EXT}`, ...(sound.load && { load: sound.load }), ...(loop && { loop }) });

fs.mkdirSync(outDir, { recursive: true });
let built = 0;
let skipped = 0;
for (const sound of prompts.sounds) {
  const take = manifest.takes[sound.id];
  if (!take) throw new Error(`${sound.id}: no take in manifest.json (run tools/audio/generate.mjs)`);
  const paramHash = crypto
    .createHash('sha256')
    .update(JSON.stringify({ v: PROCESS_VERSION, kind: sound.kind, channels: sound.channels ?? 1, crossfade: sound.crossfade, split: sound.split, quietSeam: sound.quietSeam, fadeOut: sound.fadeOut, blow: sound.blow, targets: prompts.targets, highpassHz: sound.highpassHz ?? prompts.highpassHz, raw: take.rawSha256 }))
    .digest('hex')
    .slice(0, 16);
  const outIds = sound.kind === 'multi' ? Array.from({ length: sound.split.count }, (_, i) => `${sound.id}-${i + 1}`) : [sound.id];
  const upToDate = outIds.every((id) => report.assets[id]?.paramHash === paramHash && fs.existsSync(path.join(outDir, `${id}.${EXT}`)));
  if (upToDate && !all) {
    for (const id of outIds) defs.assets[id] = asset(id, sound, defs.assets[id].loop);
    skipped++;
    continue;
  }
  const results = cut(sound, decodeRaw(take.rawFile, take.outputFormat), prompts);
  for (const r of results) {
    const file = path.join(outDir, `${r.id}.${EXT}`);
    const loop = r.extra.kind === 'loop';
    encodeOpus(r.chans, file, loop ? Math.round(WRAP_S * SAMPLE_RATE) : 0);
    defs.assets[r.id] = asset(r.id, sound, loop && { from: WRAP_S, seconds: r.chans[0].length / SAMPLE_RATE });
    const bytes = fs.statSync(file).size;
    report.assets[r.id] = {
      file: `${r.id}.${EXT}`,
      source: sound.id,
      prompt: take.prompt,
      rawSha256: take.rawSha256,
      paramHash,
      bytes,
      ...stats(r.chans.length === 2 ? mid(r.chans) : r.chans[0], r.extra),
    };
    console.log(`  ${r.id}: ${report.assets[r.id].durationS} s, ${(bytes / 1024).toFixed(0)} KiB, peak ${report.assets[r.id].peakDbfs} dBFS`);
    built++;
  }
}

/** The step at a shipped loop's seam, as the page plays it after the codec, over the usual step between two samples. */
function shippedSeam(file, channels, { from, seconds }) {
  const res = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'f32le', '-ar', String(SAMPLE_RATE), '-'], { maxBuffer: 1 << 28 });
  if (res.status !== 0) throw new Error(`ffmpeg decode of ${file} failed: ${res.stderr}`);
  const x = new Float32Array(res.stdout.buffer, res.stdout.byteOffset, res.stdout.length >> 2);
  const first = Math.round(from * SAMPLE_RATE);
  const n = Math.round(seconds * SAMPLE_RATE);
  let worst = 0;
  for (let c = 0; c < channels; c++) {
    const at = (i) => x[i * channels + c];
    let s = 0;
    for (let i = first; i < first + n; i++) s += (at(i + 1) - at(i)) ** 2;
    worst = Math.max(worst, Math.abs(at(first) - at(first + n - 1)) / Math.sqrt(s / n));
  }
  return worst;
}

const jumps = Object.entries(report.assets)
  .filter(([, a]) => a.kind === 'loop')
  .map(([id, a]) => ({ id, jump: shippedSeam(path.join(outDir, a.file), a.channels, defs.assets[id].loop) }));
const worst = jumps.reduce((a, b) => (b.jump > a.jump ? b : a));
console.log(`process: ${jumps.length} loops; the largest step at a seam is ${worst.jump.toFixed(1)} times the usual one (${worst.id})`);
if (worst.jump > 4) {
  console.error(`process: the loop ${worst.id} would click`);
  process.exitCode = 1;
}

const files = fs.readdirSync(outDir).filter((f) => f.endsWith(`.${EXT}`));
const known = new Set(Object.values(report.assets).map((a) => a.file));
for (const f of files) if (!known.has(f)) console.warn(`  note: ${f} in public/assets/audio is not produced by this pipeline`);
const totalBytes = files.reduce((s, f) => s + fs.statSync(path.join(outDir, f)).size, 0);
report.totalBytes = totalBytes;
report.totalMiB = +(totalBytes / 1048576).toFixed(2);
report.format = 'Opus in WebM, 48 kHz, 64 kbit/s mono, 96 kbit/s stereo (loops marked channels: 2)';
report.licence =
  'Generated with the ElevenLabs sound-effects API (eleven_text_to_sound_v2) on a paid plan; ElevenLabs terms grant the subscriber commercial use of generated sound effects. No third-party recordings are included.';
report.assets = Object.fromEntries(Object.entries(report.assets).sort(([a], [b]) => a.localeCompare(b)));
fs.writeFileSync(reportFile, `${JSON.stringify(report, null, 2)}\n`);
fs.writeFileSync(defsFile, `${JSON.stringify(defs, null, 2)}\n`);
console.log(`process: ${built} asset(s) built, ${skipped} source(s) up to date, total ${report.totalMiB} MiB in ${files.length} files`);
if (totalBytes > 40 * 1048576) {
  console.error('process: total asset size exceeds the 40 MB budget');
  process.exit(1);
}

/**
 * The lasting sounds of data/defs/audio/sources, worked out without a browser.
 *
 *   node tools/dev/heavy.mjs --class=cpu -- npx tsx tools/audio/sources.ts [--trim] [--wav=<dir>] [id ...]
 *
 * Prints for each source its level at full against the one it must have, its peak, its middle frequency and its cost.
 * --trim writes the trim that puts the level right into the source's file. --wav writes one file a source to listen to:
 * from nothing to full and back, 12 s.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { peakOf, spectralCentroid, toDb } from '@/audio/analysis';
import { parseAudioConfig } from '@/audio/config';
import { levelError } from '@/audio/machines/measure';
import { createPlainVoice, renderSource, type LoopSamples } from '@/audio/machines/render';
import type { SoundSource } from '@/audio/machines/source';
import { loadLibrary, repoRoot } from '../sim/realWorld';

const RATE = 48000;
const args = process.argv.slice(2);
const trim = args.includes('--trim');
const wavDir = args.find((a) => a.startsWith('--wav='))?.slice('--wav='.length);
const only = args.filter((a) => !a.startsWith('--'));

const config = parseAudioConfig(await loadLibrary());

const loops = new Map<string, Float32Array>();
const files: LoopSamples = (id) => {
  const known = loops.get(id);
  if (known) return known;
  const asset = config.assets[id]!;
  const file = path.join(repoRoot, 'public/assets/audio', asset.file);
  const res = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-ac', '1', '-ar', String(RATE), '-f', 'f32le', '-'], { maxBuffer: 1 << 28 });
  if (res.status !== 0) throw new Error(`ffmpeg decode of ${file} failed: ${String(res.stderr)}`);
  const all = new Float32Array(res.stdout.buffer.slice(res.stdout.byteOffset, res.stdout.byteOffset + res.stdout.byteLength));
  const at = Math.round(asset.loop!.from * RATE);
  const out = all.slice(at, at + Math.round(asset.loop!.seconds * RATE));
  loops.set(id, out);
  return out;
};

function writeWav(file: string, x: Float32Array): void {
  const out = Buffer.alloc(44 + 2 * x.length);
  out.write('RIFF', 0);
  out.writeUInt32LE(36 + 2 * x.length, 4);
  out.write('WAVEfmt ', 8);
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(RATE, 24);
  out.writeUInt32LE(2 * RATE, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write('data', 36);
  out.writeUInt32LE(2 * x.length, 40);
  x.forEach((v, i) => out.writeInt16LE(Math.round(32767 * Math.max(-1, Math.min(1, v))), 44 + 2 * i));
  fs.writeFileSync(file, out);
}

/** From nothing to full and back; what only switches stays switched. */
function demo(source: SoundSource): Float32Array {
  return renderSource(
    source,
    12,
    (t) => {
      const share = Math.max(0, Math.min(1, t / 5, (12 - t) / 4));
      return { channels: Object.fromEntries(Object.entries(source.full).map(([name, full]) => [name, name === 'state' || name === 'surface' ? full : full * share])) };
    },
    { files },
  );
}

if (wavDir) fs.mkdirSync(wavDir, { recursive: true });
console.log(`${'source'.padEnd(22)} ${'off dB'.padStart(7)} ${'peak dB'.padStart(8)} ${'middle Hz'.padStart(10)} ${'us/block'.padStart(9)} nodes`);
for (const source of Object.values(config.sources)) {
  if (only.length > 0 && !only.includes(source.id)) continue;
  const off = levelError(source, RATE, files);
  const x = renderSource(source, 3, () => ({ channels: source.full }), { files });
  const voice = createPlainVoice(source, RATE, 1, files);
  const sense = { doppler: 1, aft: 1 };
  const began = performance.now();
  for (let k = 0; k < 2000; k++) voice.block(source.full, sense);
  const cost = ((performance.now() - began) / 2000) * 1000;
  console.log(
    `${source.id.padEnd(22)} ${off.toFixed(2).padStart(7)} ${toDb(peakOf(x, 24000)).toFixed(1).padStart(8)} ${spectralCentroid(x, RATE, 24000).toFixed(0).padStart(10)} ${cost.toFixed(1).padStart(9)} ${source.patch.nodes.length}`,
  );
  if (trim) {
    const file = path.join(repoRoot, 'data/defs/audio/sources', `${source.id}.json`);
    const text = fs.readFileSync(file, 'utf8');
    const written = text.replace(/("trim": )-?[\d.]+/, `$1${+(source.level.trim - off).toFixed(1)}`);
    fs.writeFileSync(file, written);
  }
  if (wavDir) writeWav(path.join(wavDir, `${source.id}.wav`), demo(source));
}

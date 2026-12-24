#!/usr/bin/env node
/**
 * Picks the best try of every sound that states what it wants (prompts.json `want`: length and spectral centre of the
 * finished sound, `single`: one blow and no second), by measurement alone: nobody listens here. Writes the choice into tools/audio/manifest.json;
 * process.mjs then makes the shipped files of it.
 *
 *   node tools/audio/choose.mjs             choose, and list what is wrong with the best try of each
 *   node tools/audio/choose.mjs --only a,b  look at some sounds only, every try of them
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { cut, decodeRaw, faults } from './cut.mjs';
import { repoRoot } from './env.mjs';
import { readPrompts } from './prompts.mjs';

const manifestFile = path.join(repoRoot, 'tools', 'audio', 'manifest.json');
const rawDir = path.join(repoRoot, 'data', 'cache', 'audio', 'elevenlabs');
const prompts = readPrompts();
const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8'));
const at = process.argv.indexOf('--only');
const only = at >= 0 ? process.argv[at + 1].split(',') : null;

/** Tries of a sound that are here, the first one first. */
const triesOf = (id) =>
  fs.existsSync(rawDir)
    ? fs
        .readdirSync(rawDir)
        .filter((f) => f.startsWith(`${id}.`) && !f.endsWith('.prev'))
        .sort((a, b) => a.length - b.length || a.localeCompare(b))
    : [];

let bad = 0;
for (const sound of prompts.sounds) {
  if (!sound.want || (only && !only.includes(sound.id))) continue;
  const take = manifest.takes[sound.id];
  const tries = triesOf(sound.id).map((file) => {
    const rawFile = `data/cache/audio/elevenlabs/${file}`;
    let found;
    try {
      found = cut(sound, decodeRaw(rawFile, take.outputFormat), prompts).map((r) => ({ id: r.id, ...faults(r, sound) }));
    } catch (e) {
      found = [{ id: sound.id, faults: [e.message], m: null }];
    }
    // How far the centre lies from the middle of what is wanted, in octaves: among sounds without a fault the nearest is taken.
    const middle = Math.log2(Math.sqrt(sound.want.centroidHz[0] * sound.want.centroidHz[1]));
    const off = found.reduce((s, f) => s + (f.m ? Math.abs(Math.log2(f.m.centroidHz) - middle) : 9), 0) / found.length;
    return { file, rawFile, found, off, count: found.reduce((s, f) => s + f.faults.length, 0) + (found[0].m ? 0 : 100) };
  });
  if (tries.length === 0) continue;
  const best = tries.reduce((a, b) => (b.count < a.count || (b.count === a.count && b.off < a.off) ? b : a));
  for (const t of only ? tries : [best]) {
    if (t.count === 0 && !only) continue;
    console.log(`${t === best ? '*' : ' '} ${t.file}`);
    for (const f of t.found) {
      const m = f.m ? `${f.m.seconds.toFixed(2)} s, ${f.m.centroidHz.toFixed(0)} Hz, phone ${f.m.phoneDb.toFixed(1)} dB` : '';
      if (only || f.faults.length > 0) console.log(`    ${f.id}: ${m}${f.faults.length > 0 ? `  !! ${f.faults.join('; ')}` : ''}`);
    }
  }
  if (best.count > 0) bad++;
  const bytes = fs.readFileSync(path.join(repoRoot, best.rawFile));
  Object.assign(take, { rawFile: best.rawFile, rawBytes: bytes.length, rawSha256: crypto.createHash('sha256').update(bytes).digest('hex') });
}
const named = new Set(prompts.sounds.map((s) => s.id));
for (const id of Object.keys(manifest.takes)) if (!named.has(id)) delete manifest.takes[id];
fs.writeFileSync(manifestFile, `${JSON.stringify(manifest, null, 2)}\n`);
console.log(`choose: ${bad} sound(s) whose best try still has a fault`);
process.exitCode = bad > 0 ? 1 : 0;

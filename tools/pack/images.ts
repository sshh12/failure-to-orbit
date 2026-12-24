/** Pictures for packs, encoded by ./images.py (Pillow with AVIF and WebP). */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Content } from './writePack';

export type Layer = { colour: string } | { normal?: string; orm?: string } | { samples: Uint8Array; tiles: string[] };

export interface Picture {
  id: string;
  /** Side of a layer, px. */
  size: number;
  layers: Layer[];
  space: 'srgb' | 'linear';
  codec: 'avif' | 'webp';
  /** 0..100 */
  quality: number;
}

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), 'images.py');
const COLUMNS = 8;

export function imageContents(pictures: readonly Picture[]): Content[] {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pack-images-'));
  try {
    const jobs = pictures.map((p, i) => ({
      ...p,
      columns: Math.min(COLUMNS, p.layers.length),
      out: path.join(dir, `${i}.${p.codec}`),
      layers: p.layers.map((l, k) => {
        if (!('samples' in l)) return l;
        const file = path.join(dir, `${i}-${k}.points`);
        fs.writeFileSync(file, l.samples);
        return { samples: file, tiles: l.tiles };
      }),
    }));
    execFileSync('python', [SCRIPT], { input: JSON.stringify(jobs), stdio: ['pipe', 'inherit', 'inherit'] });
    return jobs.map((j): Content => ({ entry: { kind: 'image', id: j.id, w: j.size, h: j.size, layers: j.layers.length, columns: j.columns, space: j.space, codec: j.codec }, bytes: new Uint8Array(fs.readFileSync(j.out)) }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

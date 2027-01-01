/**
 * The levels of looks, kept in out/bake/looks under what they were made from: a bake makes only what has changed. Started as a
 * program of its own with ids, it makes those: that is how `warm` uses more than one core.
 */
import { fork } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DefLibrary } from '../../src/core/contracts/defs';
import { assembleVessel, vesselPartSnapshots } from '../../src/sim/vessel/public';
import { loadLibrary, repoRoot } from '../sim/realWorld';
import { levelsOf, partLook, printOf, structureLook, vehicleLook, type Look } from './look';
import { contentHashOf } from './packer';
import { meshContent, type Content } from './writePack';

const SELF = fileURLToPath(import.meta.url);
const HERE = path.dirname(SELF);
export const LOOKS_ROOT = path.join(repoRoot, 'out', 'bake', 'looks');
const MAKERS = ['look.ts', 'piece.ts', 'rooms.ts', 'shape.ts', 'simplify.ts', 'thing.ts', 'writePack.ts', '../../src/render/shared/paint.ts', '../../src/core/packs/format.ts', '../../src/core/packs/mesh.ts'];

/** What programs do, in a word: their text without the lines that are only comment. Paths from this directory. */
export const codePrint = (files: readonly string[]): string =>
  contentHashOf(Buffer.from(files.map((f) => fs.readFileSync(path.join(HERE, f), 'utf8').split(/\r?\n/).filter((line) => !/^\s*(\/\/|\/?\*|#|$)/.test(line)).join('\n')).join('\n'))).slice(0, 12);

export interface LevelsOfLook {
  print: string;
  /** Mesh entries, near to far. */
  levels: Content[];
}

export class LookStore {
  private readonly near = new Map<string, Look>();
  private readonly prints = new Map<string, string>();
  /** The programs that decide what comes out. */
  readonly makers = codePrint(MAKERS);

  constructor(readonly defs: DefLibrary) {}

  /** The near level. Those of parts are kept: vehicles are made of them. */
  look(id: string): Look {
    const had = this.near.get(id);
    if (had) return had;
    const structure = /^structure:([^/]+)\/([^/]+)\/(\d+)$/.exec(id);
    if (structure) return structureLook(this.defs, structure[1]!, structure[2]!, Number(structure[3]));
    if (id.startsWith('vehicle:')) return vehicleLook(this.defs, id.slice('vehicle:'.length), (part) => this.look(part));
    const look = partLook(this.defs, id);
    this.near.set(id, look);
    return look;
  }

  print(id: string): string {
    let print = this.prints.get(id);
    if (print !== undefined) return print;
    if (id.startsWith('vehicle:')) {
      // Of its parts, their colours and where they are: putting it together is slow.
      const parts = vesselPartSnapshots(assembleVessel(this.defs, id.slice('vehicle:'.length)));
      print = contentHashOf(Buffer.from(JSON.stringify(parts.map((p) => [this.print(p.def), this.defs.parts[p.def]!.look?.paint, p.localPos, p.localRot]))));
    } else print = printOf(this.look(id));
    this.prints.set(id, print);
    return print;
  }

  levels(id: string): LevelsOfLook {
    const print = this.print(id);
    const file = path.join(LOOKS_ROOT, `${print}-${this.makers}`);
    if (fs.existsSync(`${file}.json`)) {
      const bytes = fs.readFileSync(`${file}.bin`);
      let at = 0;
      const levels = (JSON.parse(fs.readFileSync(`${file}.json`, 'utf8')) as { entry: Content['entry']; bytes: number }[]).map(({ entry, bytes: n }) => {
        at += n;
        // Two things that look the same have each their own name.
        return { entry: { ...entry, id: `${id}@${(entry as { level: number }).level}`, look: id } as Content['entry'], bytes: bytes.subarray(at - n, at) };
      });
      return { print, levels };
    }
    const levels = levelsOf(this.look(id)).map(meshContent);
    fs.mkdirSync(LOOKS_ROOT, { recursive: true });
    fs.writeFileSync(`${file}.bin`, Buffer.concat(levels.map((l) => l.bytes)));
    const list = JSON.stringify(levels.map((l) => ({ entry: l.entry, bytes: l.bytes.length })));
    fs.writeFileSync(`${file}.json.${process.pid}`, list);
    fs.renameSync(`${file}.json.${process.pid}`, `${file}.json`);
    return { print, levels };
  }
}

/** Make what is missing, on `cores` cores. */
export async function warm(ids: readonly string[], cores: number): Promise<void> {
  const shares = Array.from({ length: Math.min(cores, ids.length) }, () => [] as string[]);
  // Whole vehicles last and spread: they take longest.
  [...ids].sort((a, b) => Number(a.startsWith('vehicle:')) - Number(b.startsWith('vehicle:'))).forEach((id, i) => shares[i % shares.length]!.push(id));
  await Promise.all(
    shares.map(
      (share) =>
        new Promise<void>((resolve, reject) => {
          const child = fork(SELF, share, { stdio: 'inherit' });
          child.on('error', reject);
          child.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`the levels of one of ${share.join(', ')} could not be made`))));
        }),
    ),
  );
}

if (process.argv[1] !== undefined && path.resolve(process.argv[1]) === SELF) {
  const store = new LookStore(await loadLibrary());
  for (const id of process.argv.slice(2)) store.levels(id);
}

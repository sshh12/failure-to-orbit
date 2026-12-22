/**
 * Files of a packed tile set that are DERIVED from the bake when the set is packed, and are not the bake's own.
 *
 * ONE KIND TODAY, THE REDUCED CLOUD COVER (atmosphere-clouds-14): a tile set
 * whose manifest names the global `cloudCoverage` (8192 x 4096, coverage and cloud top, 38 MB as baked) is
 * packed with a second picture of the same map, `globals/cloudCoverage-2048.png`: a quarter of the side, each
 * texel the mean of 4 x 4 texels of the baked map, the same two channels. The packed manifest names it as the
 * global `cloudCoverageCoarse`; the cloud layer loads it first and the full map in its place
 * (src/render/atmosphere/coverageSource.ts), and the boot pack carries it (deploy/boot-pack.json). No new data:
 * a re-encoding of the baked map, made here, by the tool, every time it is needed.
 *
 * WHY HERE AND NOT IN THE TILE SET. A tile set's `contentHash` is the hash of its manifest's body, `globals`
 * included (tools/bake/common/layout.py), and it is the set's IDENTITY: the proven terrain bounds, the pads'
 * record, the golden mission's tile lines and deploy/pack-sets.json are all keyed by it. A global added to
 * data/tiles/<set>/manifest.json would either change that identity or leave a manifest whose hash is not its
 * own. So the baked set is left as it is, to the byte, and what is derived lives in an OVERLAY directory
 * (data/cache/pack-derived/<set>/): the derived files and a manifest that is the bake's manifest plus the
 * derived globals, with the bake's `contentHash` unchanged (it says which bake the set was derived from).
 * The packer (`PackOptions.overlay`) and the boot pack read a file of the overlay in the place of the
 * source's; `tools/pack/verify.ts` holds the overlay to a fresh derivation, so an overlay of another bake is
 * refused like a pack of another bake.
 *
 * When the cloud cover becomes procedural the baked map goes, `REDUCED_GLOBALS` is empty, and no overlay is
 * made: the packed set is the baked set again.
 */
import fs from 'node:fs';
import path from 'node:path';
import { PNG } from 'pngjs';
import type { GlobalMapManifest, TileManifest } from '../../src/core/contracts/terrain';
import { COARSE_GLOBAL_SUFFIX } from '../../src/render/atmosphere/coverageSource';

/** The globals a reduced copy is derived of, and by how much each side is divided. */
export const REDUCED_GLOBALS: readonly { global: string; divisor: number }[] = [{ global: 'cloudCoverage', divisor: 4 }];

/** Where the overlay of a set lives, under the repository. */
export const DERIVED_ROOT = path.join('data', 'cache', 'pack-derived');

export interface DerivedFile {
  /** Path inside the set (`globals/cloudCoverage-2048.png`). */
  path: string;
  /** The manifest's entry: `globals[name]`. */
  name: string;
  global: GlobalMapManifest;
  bytes: number;
}

export interface DerivedSet {
  /** The overlay directory, or null when the set has nothing derived. */
  dir: string | null;
  files: DerivedFile[];
}

const STAMP = '.derived.json';

interface Stamp {
  /** One line per derived file: what it was made from. */
  made: Record<string, string>;
}

/** The name and the path of the reduced copy of a global. */
export function reducedNameOf(name: string, g: GlobalMapManifest, divisor: number): { name: string; path: string; width: number; height: number } {
  const width = g.width / divisor;
  const height = g.height / divisor;
  const at = g.path.lastIndexOf('.');
  return { name: `${name}${COARSE_GLOBAL_SUFFIX}`, path: `${g.path.slice(0, at)}-${width}${g.path.slice(at)}`, width, height };
}

/**
 * The box mean of `divisor` x `divisor` texels of a PNG, channel by channel as stored, encoded with the
 * source's colour type (grey + alpha stays grey + alpha: two channels).
 */
export function reducePng(bytes: Uint8Array, divisor: number): { png: Buffer; width: number; height: number } {
  const src = PNG.sync.read(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  if (src.width % divisor !== 0 || src.height % divisor !== 0) throw new Error(`reduce: ${src.width} x ${src.height} does not divide by ${divisor}`);
  const width = src.width / divisor;
  const height = src.height / divisor;
  const out = new PNG({ width, height });
  const n = divisor * divisor;
  const half = n >> 1;
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      let r = 0;
      let g = 0;
      let b = 0;
      let a = 0;
      for (let j = 0; j < divisor; j++) {
        let i = ((y * divisor + j) * src.width + x * divisor) * 4;
        for (let k = 0; k < divisor; k++, i += 4) {
          r += src.data[i]!;
          g += src.data[i + 1]!;
          b += src.data[i + 2]!;
          a += src.data[i + 3]!;
        }
      }
      const o = (y * width + x) * 4;
      out.data[o] = Math.floor((r + half) / n);
      out.data[o + 1] = Math.floor((g + half) / n);
      out.data[o + 2] = Math.floor((b + half) / n);
      out.data[o + 3] = Math.floor((a + half) / n);
    }
  }
  // IHDR's colour type (byte 25): 0 grey, 2 colour, 4 grey + alpha, 6 colour + alpha.
  const colorType = bytes[25] as 0 | 2 | 4 | 6;
  if (colorType !== 0 && colorType !== 2 && colorType !== 4 && colorType !== 6) throw new Error(`reduce: a PNG of colour type ${String(colorType)} is not reduced (grey, colour, with or without alpha)`);
  return { png: PNG.sync.write(out, { colorType, inputColorType: 6, inputHasAlpha: true, deflateLevel: 9 }), width, height };
}

function readManifest(dir: string): TileManifest {
  return JSON.parse(fs.readFileSync(path.join(dir, 'manifest.json'), 'utf8')) as TileManifest;
}

/** What a set's overlay holds, by its source: the derived globals of the source manifest. */
function planOf(source: TileManifest): { name: string; from: string; divisor: number; reduced: ReturnType<typeof reducedNameOf>; global: GlobalMapManifest }[] {
  const out: ReturnType<typeof planOf> = [];
  for (const r of REDUCED_GLOBALS) {
    const g = source.globals?.[r.global];
    if (!g) continue;
    const reduced = reducedNameOf(r.global, g, r.divisor);
    if (source.globals?.[reduced.name]) throw new Error(`derive: the baked manifest already names the global "${reduced.name}"`);
    out.push({ name: reduced.name, from: r.global, divisor: r.divisor, reduced, global: { ...g, path: reduced.path, width: reduced.width, height: reduced.height } });
  }
  return out;
}

/** The overlay's manifest: the bake's, plus the derived globals; the bake's contentHash as it is. */
function derivedManifest(source: TileManifest, plan: ReturnType<typeof planOf>): TileManifest {
  return { ...source, globals: { ...(source.globals ?? {}), ...Object.fromEntries(plan.map((p) => [p.name, p.global])) } };
}

const stampOf = (file: string, divisor: number): string => {
  const st = fs.statSync(file);
  return `${st.size}:${Math.round(st.mtimeMs)}:${divisor}`;
};

/**
 * Make (or refresh) the overlay of a tile set: `<derivedDir>` gets the derived files and the manifest that names
 * them. A derived file whose source has the size and time it was made from is not made again. A set with
 * nothing to derive has no overlay (an old one is removed) and `dir` is null.
 */
export function deriveTileSet(o: { sourceDir: string; derivedDir: string; log?: (line: string) => void }): DerivedSet {
  const source = readManifest(o.sourceDir);
  const plan = planOf(source);
  if (plan.length === 0) {
    fs.rmSync(o.derivedDir, { recursive: true, force: true });
    return { dir: null, files: [] };
  }
  fs.mkdirSync(o.derivedDir, { recursive: true });
  const stampFile = path.join(o.derivedDir, STAMP);
  const stamp: Stamp = fs.existsSync(stampFile) ? (JSON.parse(fs.readFileSync(stampFile, 'utf8')) as Stamp) : { made: {} };
  const files: DerivedFile[] = [];
  for (const p of plan) {
    const from = path.join(o.sourceDir, source.globals![p.from]!.path);
    const to = path.join(o.derivedDir, p.reduced.path);
    const made = stampOf(from, p.divisor);
    if (stamp.made[p.reduced.path] !== made || !fs.existsSync(to)) {
      const t0 = Date.now();
      const r = reducePng(fs.readFileSync(from), p.divisor);
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.writeFileSync(to, r.png);
      stamp.made[p.reduced.path] = made;
      o.log?.(`derived ${p.reduced.path}: ${r.width} x ${r.height}, ${(r.png.length / 1e6).toFixed(2)} MB from ${source.globals![p.from]!.path} (${(fs.statSync(from).size / 1e6).toFixed(2)} MB) in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
    }
    files.push({ path: p.reduced.path, name: p.name, global: p.global, bytes: fs.statSync(to).size });
  }
  // The manifest in the bake's own formatting (one space of indent), so that a set without derived globals
  // would pack to the bake's bytes.
  const text = `${JSON.stringify(derivedManifest(source, plan), null, 1)}\n`;
  const mf = path.join(o.derivedDir, 'manifest.json');
  if (!fs.existsSync(mf) || fs.readFileSync(mf, 'utf8') !== text) fs.writeFileSync(mf, text);
  fs.writeFileSync(stampFile, `${JSON.stringify(stamp, null, 1)}\n`);
  return { dir: o.derivedDir, files };
}

/**
 * What is wrong with a set's overlay against its source NOW, one line a finding (empty: the overlay is what a
 * fresh derivation gives): the manifest is the source's plus the derived globals, every derived file is the
 * reduction of its source file texel for texel, and the overlay holds nothing else.
 */
export function derivedProblems(o: { sourceDir: string; derivedDir: string | null }): string[] {
  const source = readManifest(o.sourceDir);
  const plan = planOf(source);
  const have = o.derivedDir && fs.existsSync(o.derivedDir) ? listOverlay(o.derivedDir) : [];
  if (plan.length === 0) return have.length > 0 ? [`overlay: the set has nothing derived and the overlay holds ${have.join(', ')}`] : [];
  if (!o.derivedDir) return [`overlay: the set has derived globals (${plan.map((p) => p.name).join(', ')}) and no overlay was given`];
  const problems: string[] = [];
  const mf = path.join(o.derivedDir, 'manifest.json');
  if (!fs.existsSync(mf)) problems.push('overlay: no manifest.json');
  else if (JSON.stringify(JSON.parse(fs.readFileSync(mf, 'utf8'))) !== JSON.stringify(derivedManifest(source, plan))) problems.push('overlay: manifest.json is not the source manifest plus the derived globals (the set was baked again: derive it again)');
  for (const p of plan) {
    const to = path.join(o.derivedDir, p.reduced.path);
    if (!fs.existsSync(to)) {
      problems.push(`overlay: ${p.reduced.path} is missing`);
      continue;
    }
    const want = PNG.sync.read(reducePng(fs.readFileSync(path.join(o.sourceDir, source.globals![p.from]!.path)), p.divisor).png);
    const got = PNG.sync.read(fs.readFileSync(to));
    if (got.width !== want.width || got.height !== want.height || !got.data.equals(want.data)) problems.push(`overlay: ${p.reduced.path} is not the reduction of ${source.globals![p.from]!.path} as it is now`);
  }
  const wanted = new Set(['manifest.json', ...plan.map((p) => p.reduced.path)]);
  for (const f of have) if (!wanted.has(f)) problems.push(`overlay: ${f} is not a derived file of this set`);
  return problems;
}

/** The files of an overlay as the packer takes them (forward slashes, no dot-names), sorted. */
export function listOverlay(dir: string): string[] {
  const out: string[] = [];
  const walk = (rel: string): void => {
    for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
      if (e.name.startsWith('.')) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) walk(r);
      else if (e.isFile()) out.push(r);
    }
  };
  walk('');
  return out.sort();
}

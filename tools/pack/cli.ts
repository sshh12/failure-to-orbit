/**
 * tools/pack: build and upload tile packs. Run through the heavy gate:
 *
 *   node tools/dev/heavy.mjs --class=bake -- npx tsx tools/pack/cli.ts tiles [--sets=earth,moon]
 *       every baked tile set under data/tiles (or the named ones) into data/packs/<set>/ (incremental), each
 *       with what is derived from it (tools/pack/derived.ts: the reduced cloud cover and the manifest that
 *       names it, made into data/cache/pack-derived/<set>/; the baked set itself is never written)
 *   node tools/dev/heavy.mjs --class=cpu -- npx tsx tools/pack/cli.ts derive [--sets=earth]
 *       only the derived files, no packing: prints them with their sizes and what a fresh check finds
 *   node tools/dev/heavy.mjs --class=cpu -- npx tsx tools/pack/cli.ts files [--sets=sky] [--build=data/stack/client/<hash>]
 *       the plain file sets: sky data (data/sky); with --build, the file set OF THAT CLIENT BUILD, named
 *       assets-<hash> and packed from the build's own assets/ directories (tools/pack/buildSet.ts: the material
 *       sets, the vehicle's textures, the cockpit's, the sound). The set `assets` of public/assets is no longer
 *       packed: it was of no build
 *   node tools/dev/heavy.mjs --class=cpu -- npx tsx tools/pack/cli.ts boot --build=<client build dir>
 *       the boot pack into data/packs/boot/<hash>.pack; prints its manifest (deploy/boot-manifest.json is
 *       written by `upload --boot`, once the object is in the bucket)
 *   node tools/dev/heavy.mjs --class=bake -- npx tsx tools/pack/cli.ts check [--sets=a,b]
 *       byte verification in whole-pack mode (tools/pack/verify.ts): every tile and file the current index
 *       promises against the source; writes data/packs/<set>/verified.json when clean. `upload` needs it.
 *   npx tsx tools/pack/cli.ts status            what is packed, sizes, free disk
 *   npx tsx tools/pack/cli.ts prune --sets=x    delete local packs the current index does not name
 *   npx tsx tools/pack/cli.ts upload [--sets=a,b] [--boot=<hash>]    to the packs bucket (PACKS_* from .env);
 *       refuses a set without a clean `check` of its current index, or a tile set packed from another
 *       contentHash than its manifest's now (the release check)
 *   npx tsx tools/pack/cli.ts verify            every object of deploy/pack-sets.json is in the bucket, and every
 *       tile set there has the contentHash of data/tiles/<set>/manifest.json, and the boot pack of
 *       deploy/boot-manifest.json is there and of the same tiles (exit 1 when not)
 *   npx tsx tools/pack/cli.ts cors --origins=https://a,https://b    let the pages of these origins read the bucket
 *       (`node deploy/railway/provision.mjs cors` calls it with the shell's domains)
 *   npx tsx tools/pack/cli.ts pull [--from=https://<shell domain>] [--sets=earth,moon]    the packs and the boot pack a
 *       deployment hands its players into data/packs (all of them: about 17 GB), what the local stack runs on; needs
 *       no credential, resumes, replaces nothing
 *
 *   node tools/dev/heavy.mjs --class=cpu -- npx tsx tools/pack/cli.ts places [--only=kit,place:<site>/<pad>] [--at=<name>:<body>:<lat>:<lon>] [--cores=6]
 *       the packs of things and places (src/core/packs) into out/bake/packs and their list, deploy/place-packs.json; `--at`
 *       adds a spot of one's own. With `--only`, those that lean on one that came out another are made too. Fails when one
 *       weighs more than it may. Looks that have not changed are not made again
 *   npx tsx tools/pack/cli.ts places --check    which of them are of other definitions, tiles or programs than today's, or lean on
 *       a pack that is no longer the one on the list (exit 1)
 *   npx tsx tools/pack/cli.ts upload --places   ... to the packs bucket; `verify` looks for them there too and fails
 *       on what `places --check` names
 *   npx tsx tools/pack/cli.ts facts --out=<assets directory of a build>    what the menu says of ships and places
 *
 * Disk: a pack is not written when it would leave less than 25 GB free; data/packs is
 * capped at 20 GB in total and the run stops before passing it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { bucketFromEnv, headSize, packKey, s3For } from '../../deploy/packs/bucket';
import { bootOfOtherTiles, PACK_SETS_FILE, readPackSetsFile } from '../../deploy/packs/packList';
import { missingPlacePacks, setPacksCors, uploadObject, uploadPlacePacks, uploadSets, verifySets } from '../../deploy/packs/upload';
import { buildBootPack, type BootConfig, type BootManifest } from './boot';
import { buildOfSet, buildSetName, isBuildData, pruneBuildSets } from './buildSet';
import { DERIVED_ROOT, derivedProblems, deriveTileSet } from './derived';
import { packedSets, packSet, pruneSet } from './packer';
import type { Spot } from './place';
import { pull } from './pull';
import { assertReleasable, sourceContentHash, verifySetBytes } from './verify';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const OUT = path.join(repoRoot, 'data', 'packs');
const MIN_FREE = 25e9;
const PACKS_CAP = 20e9;
/** The deployment `pull` reads from when none is named. */
const DEPLOYED = 'https://failure-to-orbit.up.railway.app';
const BOOT_MANIFEST = path.join(repoRoot, 'deploy', 'boot-manifest.json');

const [cmd, ...rest] = process.argv.slice(2);
const opts = Object.fromEntries(
  rest.map((a) => {
    const m = /^--([a-z-]+)(?:=(.*))?$/.exec(a);
    if (!m) throw new Error(`bad option ${a}`);
    return [m[1]!, m[2] ?? 'true'];
  }),
);
const log = (line: string): void => console.log(`${new Date().toISOString().slice(11, 19)} ${line}`);

/** PACKS_* from the tracked deploy/railway/buckets.json (not secret) and the git-ignored .env (the credential). */
function loadDotEnv(): void {
  const pub = path.join(repoRoot, 'deploy', 'railway', 'buckets.json');
  if (fs.existsSync(pub)) {
    const p = (JSON.parse(fs.readFileSync(pub, 'utf8')) as Record<string, { bucket: string; endpoint: string; region: string; pathStyle: boolean }>).packs;
    if (p) {
      process.env.PACKS_BUCKET ??= p.bucket;
      process.env.PACKS_ENDPOINT ??= p.endpoint;
      process.env.PACKS_REGION ??= p.region;
      process.env.PACKS_PATH_STYLE ??= p.pathStyle ? '1' : '0';
    }
  }
  const f = path.join(repoRoot, '.env');
  if (!fs.existsSync(f)) return;
  for (const line of fs.readFileSync(f, 'utf8').split(/\r?\n/)) {
    const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/.exec(line);
    if (m && process.env[m[1]!] === undefined) process.env[m[1]!] = m[2]!.replace(/^["']|["']$/g, '');
  }
}

function freeBytes(dir: string): number {
  fs.mkdirSync(dir, { recursive: true });
  const st = fs.statfsSync(dir);
  return st.bavail * st.bsize;
}

function packsBytes(): number {
  let n = 0;
  for (const s of packedSets(OUT)) {
    for (const f of fs.readdirSync(path.join(OUT, s.set))) if (/\.(pack|idx)$/.test(f)) n += fs.statSync(path.join(OUT, s.set, f)).size;
  }
  return n;
}

const tileSets = (): string[] =>
  fs
    .readdirSync(path.join(repoRoot, 'data', 'tiles'), { withFileTypes: true })
    .filter((e) => e.isDirectory() && fs.existsSync(path.join(repoRoot, 'data', 'tiles', e.name, 'manifest.json')))
    .map((e) => e.name)
    .sort();

/** The plain file sets that are packed from a directory of the repository. */
const FILE_SETS: Record<string, string> = { sky: 'data/sky' };
/**
 * The set `assets` of 2026-11-12, packed from public/assets of that day's working tree and named by no build.
 * It is not packed any more (`files --build=...` packs the build's own
 * set, ./buildSet.ts); its source is still known, so that `check --sets=assets` says how far it is from today's.
 */
const LEGACY_ASSETS = 'assets';
/** Where the client builds are (npm run stack:client). */
const CLIENT_BUILDS = path.join(repoRoot, 'data', 'stack', 'client');
const buildDirOf = (build: string): string => path.join(CLIENT_BUILDS, build);
/** A plain file set's source: its directory and which of its files belong to the set; null for a tile set. */
function fileSetSource(set: string): { dir: string; only?: (rel: string) => boolean } | null {
  const build = buildOfSet(set);
  if (build !== null) return { dir: path.join(buildDirOf(build), 'assets'), only: isBuildData };
  if (FILE_SETS[set]) return { dir: path.join(repoRoot, FILE_SETS[set]) };
  if (set === LEGACY_ASSETS) return { dir: path.join(repoRoot, 'public', 'assets') };
  return null;
}
/** The source directory a packed set was made from. */
const sourceDirOf = (set: string): string => fileSetSource(set)?.dir ?? path.join(repoRoot, 'data', 'tiles', set);
/** The overlay of what is derived from a tile set when it is packed (./derived.ts). */
const derivedDirOf = (set: string): string => path.join(repoRoot, DERIVED_ROOT, set);

/** `<name>:<body>:<lat>:<lon>`, degrees. */
function spotOf(text: string): Spot {
  const [id, body, lat, lon] = text.split(':');
  const [latDeg, lonDeg] = [Number(lat), Number(lon)];
  if (!id || !body || !Number.isFinite(latDeg) || !Number.isFinite(lonDeg) || Math.abs(latDeg) > 90) throw new Error(`places: --at=<name>:<body>:<lat>:<lon>, not "${text}"`);
  return { id, body, latDeg, lonDeg };
}

async function main(): Promise<void> {
  switch (cmd) {
    case 'tiles':
    case 'files': {
      let names = opts.sets ? opts.sets.split(',') : cmd === 'tiles' ? tileSets() : Object.keys(FILE_SETS);
      if (cmd === 'files' && opts.build) {
        // The file set of a client build, named by the build and packed from the build's own files.
        const buildDir = path.resolve(repoRoot, opts.build);
        if (path.resolve(buildDirOf(path.basename(buildDir))) !== buildDir) throw new Error(`files: --build must be a build under data/stack/client (npm run stack:client), not ${opts.build}`);
        names = opts.sets ? names : [];
        names.push(buildSetName(path.basename(buildDir)));
      }
      for (const set of names) {
        if (cmd === 'files' && set === LEGACY_ASSETS) throw new Error('files: the set "assets" is per build now: pass --build=data/stack/client/<hash> (it is packed as assets-<hash> from the build\'s own files)');
        const used = packsBytes();
        if (used > PACKS_CAP) throw new Error(`data/packs holds ${(used / 1e9).toFixed(1)} GB, over the 20 GB cap: stopped before ${set}`);
        log(`packing ${set}; free ${(freeBytes(OUT) / 1e9).toFixed(1)} GB, data/packs ${(used / 1e9).toFixed(2)} GB`);
        const source = cmd === 'files' ? fileSetSource(set) : null;
        if (cmd === 'files' && !source) throw new Error(`files: "${set}" is not a file set (${Object.keys(FILE_SETS).join(', ')}, or --build=<client build dir>)`);
        const dir = source ? source.dir : path.join(repoRoot, 'data', 'tiles', set);
        // A tile set is packed with what is derived from it (the reduced cloud cover: ./derived.ts).
        const overlay = cmd === 'tiles' ? deriveTileSet({ sourceDir: dir, derivedDir: derivedDirOf(set), log }).dir : null;
        const r = await packSet({ dir, overlay, set, type: cmd === 'tiles' ? 'tiles' : 'files', out: OUT, minFreeBytes: MIN_FREE, log, ...(source?.only ? { only: source.only } : {}) });
        console.log(JSON.stringify({ set: r.set, index: r.index, indexBytes: r.indexBytes, packs: r.packs.length, written: r.written.length, groups: r.groups, tiles: r.tiles, files: r.files, bytes: r.bytes, filesRead: r.filesRead, seconds: r.seconds }));
        // The local sets of builds that are no longer on disk go (data/stack keeps the two most recent builds).
        if (buildOfSet(set) !== null) {
          const onDisk = fs.existsSync(CLIENT_BUILDS) ? fs.readdirSync(CLIENT_BUILDS) : [];
          for (const gone of pruneBuildSets(OUT, onDisk)) log(`removed the local set ${gone}: its build is no longer under data/stack/client`);
        }
      }
      return;
    }
    case 'derive': {
      // Only what is derived from the tile sets (the reduced cloud cover), into data/cache/pack-derived:
      // nothing is packed and no pointer moves.
      for (const set of opts.sets ? opts.sets.split(',') : tileSets()) {
        const d = deriveTileSet({ sourceDir: sourceDirOf(set), derivedDir: derivedDirOf(set), log });
        const problems = derivedProblems({ sourceDir: sourceDirOf(set), derivedDir: d.dir });
        console.log(JSON.stringify({ set, overlay: d.dir ? path.relative(repoRoot, d.dir) : null, files: d.files.map((f) => ({ name: f.name, path: f.path, width: f.global.width, height: f.global.height, bytes: f.bytes })), problems }));
        if (problems.length > 0) process.exitCode = 1;
      }
      return;
    }
    case 'boot': {
      if (!opts.build) throw new Error('boot: --build=<client build dir> is required (npm run stack:client writes data/stack/client/<hash>/)');
      const config = JSON.parse(fs.readFileSync(path.join(repoRoot, 'deploy', 'boot-pack.json'), 'utf8')) as BootConfig;
      const buildDir = path.resolve(repoRoot, opts.build);
      // What is derived from the tile sets the list names is made first (the reduced cloud cover): the pack
      // holds the same derived manifest and files as the sets' packs.
      for (const [set, root] of Object.entries(config.roots)) if (fs.existsSync(path.join(repoRoot, root, 'manifest.json')) && fileSetSource(set) === null) deriveTileSet({ sourceDir: path.join(repoRoot, root), derivedDir: derivedDirOf(set), log });
      const m = buildBootPack({ repoRoot, config, buildDir, buildHash: path.basename(buildDir), out: OUT, derivedRoot: path.join(repoRoot, DERIVED_ROOT) });
      fs.writeFileSync(path.join(OUT, 'boot', `${m.hash}.manifest.json`), `${JSON.stringify(m, null, 1)}\n`);
      console.log(JSON.stringify(m, null, 1));
      return;
    }
    case 'check': {
      const names = opts.sets ? opts.sets.split(',') : packedSets(OUT).map((s) => s.set);
      let bad = 0;
      for (const set of names) {
        log(`checking ${set} in whole-pack mode against ${path.relative(repoRoot, sourceDirOf(set))}`);
        const source = fileSetSource(set);
        if (source && !fs.existsSync(source.dir)) throw new Error(`check ${set}: its source ${path.relative(repoRoot, source.dir)} is not on disk (the file set of a build is checked against that build)`);
        const v = await verifySetBytes({ packsDir: OUT, sourceDir: sourceDirOf(set), overlay: source === null ? derivedDirOf(set) : null, set, log, ...(source?.only ? { only: source.only } : {}) });
        console.log(JSON.stringify(v));
        if (v.mismatches.length > 0) bad++;
      }
      if (bad > 0) process.exitCode = 1;
      return;
    }
    case 'status': {
      for (const s of packedSets(OUT)) console.log(`${s.set.padEnd(14)} ${s.type.padEnd(6)} index ${s.index} packs ${s.packs.length} ${(s.packs.reduce((n, p) => n + p.bytes, 0) / 1e9).toFixed(3)} GB  packed ${s.packedAt}`);
      console.log(`data/packs ${(packsBytes() / 1e9).toFixed(2)} GB; free ${(freeBytes(OUT) / 1e9).toFixed(1)} GB`);
      return;
    }
    case 'prune': {
      for (const set of (opts.sets ?? '').split(',').filter(Boolean)) console.log(set, JSON.stringify(pruneSet(OUT, set)));
      return;
    }
    case 'places': {
      const { bakePlacePacks, stalePlacePacks } = await import('./placePacks');
      if (opts.check) {
        const stale = await stalePlacePacks();
        console.log(JSON.stringify({ stale }));
        if (stale.length > 0) process.exitCode = 1;
        return;
      }
      await bakePlacePacks({ ...(opts.only ? { only: opts.only.split(',') } : {}), extra: opts.at ? opts.at.split(',').map(spotOf) : [], cores: Number(opts.cores ?? 6), log });
      return;
    }
    case 'facts': {
      const { menuFacts, writeMenuFacts } = await import('./menuFacts');
      const { loadLibrary } = await import('../sim/realWorld');
      if (!opts.out) throw new Error('facts: --out=<assets directory of a build> is needed');
      console.log(writeMenuFacts(menuFacts(await loadLibrary()), path.resolve(repoRoot, opts.out)));
      return;
    }
    case 'pull': {
      console.log(JSON.stringify(await pull({ from: (opts.from ?? DEPLOYED).replace(/\/+$/, ''), sets: opts.sets ? opts.sets.split(',') : null, out: OUT, log })));
      return;
    }
    case 'upload':
    case 'verify':
    case 'cors': {
      loadDotEnv();
      const b = bucketFromEnv('PACKS');
      if (!b) throw new Error('PACKS_BUCKET, PACKS_ENDPOINT, PACKS_REGION, PACKS_ACCESS_KEY_ID and PACKS_SECRET_ACCESS_KEY are needed (the git-ignored .env)');
      const client = s3For(b);
      const setsFile = path.join(repoRoot, PACK_SETS_FILE);
      const { PLACE_PACKS_OUT, readPackList, stalePlacePacks } = await import('./placePacks');
      if (cmd === 'cors') {
        if (!opts.origins) throw new Error('cors: --origins=<https://...>[,...] is needed');
        console.log(JSON.stringify(await setPacksCors(client, b, opts.origins.split(','))));
        return;
      }
      if (cmd === 'verify') {
        const doc = readPackSetsFile(setsFile);
        const r = await verifySets(client, b, doc);
        // The release check of what is released: a tile set's contentHash is its manifest's in the tree.
        const stale = Object.entries(doc.sets)
          .filter(([, e]) => e.type === 'tiles')
          .map(([set, e]) => ({ set, released: e.contentHash, tree: sourceContentHash(sourceDirOf(set)) }))
          .filter((x) => x.released !== x.tree);
        // And of the boot pack: of other tiles, every client passes it over.
        const boot = JSON.parse(fs.readFileSync(BOOT_MANIFEST, 'utf8')) as BootManifest;
        if ((await headSize(client, b, packKey(boot.hash))) !== boot.bytes) r.missing.push(`${boot.hash} (the boot pack)`);
        r.missing.push(...(await missingPlacePacks(client, b, readPackList())));
        // And of the packs of things and places: a page stands on none of their ground when its tiles or sites are others.
        const stalePlaces = await stalePlacePacks();
        const staleBoot = bootOfOtherTiles(boot, doc);
        console.log(JSON.stringify({ ...r, stale, staleBoot, stalePlaces }));
        if (r.missing.length > 0 || stale.length > 0 || staleBoot.length > 0 || stalePlaces.length > 0) process.exitCode = 1;
        return;
      }
      if (opts.boot) {
        const mf = path.join(OUT, 'boot', `${opts.boot}.manifest.json`);
        const m = JSON.parse(fs.readFileSync(mf, 'utf8')) as BootManifest;
        const r = await uploadObject(client, b, m.hash, path.join(OUT, 'boot', `${m.hash}.pack`));
        log(`boot pack ${r.key} ${(r.bytes / 1e6).toFixed(2)} MB ${r.uploaded ? `uploaded in ${r.seconds.toFixed(1)} s` : 'present'}`);
        fs.writeFileSync(BOOT_MANIFEST, `${JSON.stringify(m, null, 1)}\n`);
      }
      if (opts.places) {
        const stale = await stalePlacePacks();
        if (stale.length > 0) throw new Error(`not of today's definitions, tiles and programs: ${stale.join(', ')} (bake them again: places)`);
        console.log(JSON.stringify(await uploadPlacePacks(client, b, readPackList(), PLACE_PACKS_OUT, log)));
      }
      if (opts.sets) {
        // The release check, for every set before the first byte goes up.
        for (const set of opts.sets.split(',')) assertReleasable(OUT, set, sourceDirOf(set));
        const r = await uploadSets({ client, bucket: b, packsDir: OUT, sets: opts.sets.split(','), setsFile, log });
        console.log(JSON.stringify(r));
      }
      return;
    }
    default:
      console.error('usage: tools/pack/cli.ts tiles|files|derive|check|boot|status|prune|upload|verify|cors|pull|places|facts [options]  (see the header of this file)');
      process.exitCode = 2;
  }
}

main().catch((e: unknown) => {
  console.error(`pack: ${(e as Error).message}`);
  process.exitCode = 1;
});

/**
 * Lazy per-body residency of the terrain provider on the baked
 * tile sets, and the rule of review 1, finding 1: AN UNLOADED BODY HAS NO HEIGHTS, ONLY BOUNDS.
 *  - a provider over the staged library (27 terrain bodies) with `preload: 'launchSystems'` costs what today's
 *    two-body provider costs: it READS THE SAME (manifests, tile files, plain files and their bytes, counted at
 *    the tile source, of the launch bodies alone) and holds a cache within 10 %, asserted always; the TIME
 *    within 10 % is asserted only with TERRAIN_PERF=1, in a run of this file by itself under the machine's
 *    gate, and printed otherwise (a wall-clock line is no line of a correctness gate: on 2026-12-03 it was
 *    the one red of a gate run beside six workers, a GPU batch and a fuzzer, and green alone three times);
 *  - on a body that is not loaded every surface query throws a `TerrainNotLoadedError` (never 0, never the
 *    datum), `elevationRange` answers from the definition, `bodyLoaded` and `residency` say what is there;
 *  - the stable surface is a function of the body, the direction and the band alone: the review's probe F3
 *    (200 directions on Mars and Iapetus, before and after `loadBody`) saw it move by 18 to 21 km with the load;
 *    here it throws before, answers after, throws again after the release and answers the same bits after a
 *    reload, with finer tiles resident, and in a provider that preloads the body;
 *  - a body is loaded by its first request and released after its last slot;
 *  - every staged body's small pyramid loads and answers inside its elevation range.
 * Skipped without the baked tiles.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '../../../src/core/contracts/defs';
import { TerrainNotLoadedError, type TileSource } from '../../../src/core/contracts/terrain';
import { fsDefSource } from '../../../src/core/defs/fsSource';
import { loadDefs } from '../../../src/core/defs/loader';
import { createFsTileSource } from '../../../src/terrain/fsTileSource';
import { AWAY_RESIDENT_LEVEL, createTerrainProvider } from '../../../src/terrain/provider';
import { v1LibrarySource } from '../../../tools/bodies/lib/v1Library';
import { REPO_ROOT } from './helpers';

const TILES = path.join(REPO_ROOT, 'data', 'tiles');
const HAS_ALL = ['earth', 'moon', 'mars', 'phobos', 'deimos', 'titan', 'callisto', 'iapetus'].every((id) => existsSync(path.join(TILES, id, 'manifest.json')));

let shipped: DefLibrary;
let staged: DefLibrary;

/** `n` directions of a Fibonacci lattice. */
function lattice(n: number): { x: number; y: number; z: number }[] {
  const golden = Math.PI * (3 - Math.sqrt(5));
  return Array.from({ length: n }, (_, i) => {
    const z = 1 - (2 * (i + 0.5)) / n;
    const r = Math.sqrt(1 - z * z);
    return { x: r * Math.cos(golden * i), y: r * Math.sin(golden * i), z };
  });
}

describe.skipIf(!HAS_ALL)('lazy per-body residency on the baked tile sets', () => {
  beforeAll(async () => {
    // the library of before the activation (three bodies; tools/bodies/lib/v1Library.ts): the two-body provider
    shipped = await loadDefs(v1LibrarySource(path.join(REPO_ROOT, 'data', 'defs')));
    // The live library, data/defs by itself (the name is of the time the 32 bodies stood under data/staged).
    staged = await loadDefs(fsDefSource(path.join(REPO_ROOT, 'data', 'defs')));
  });

  it("a provider with all 27 terrain bodies ('launchSystems') costs what today's two-body provider costs: the same reads and the cache within 10 % (always), the time within 10 % (TERRAIN_PERF=1)", async () => {
    const terrainBodies = Object.keys(staged.bodies).filter((id) => staged.bodies[id]!.terrain !== null);
    expect(terrainBodies.length).toBe(27);
    /** What a creation asks of its tile source: manifests, tile files and plain files, the bytes of the two last, and of which tile sets. */
    interface Reads {
      manifests: number;
      tiles: number;
      files: number;
      bytes: number;
      tilesets: string[];
    }
    interface Run {
      ms: number;
      bytes: number;
      heap: number;
      loaded: string[];
      reads: Reads;
      /** Bytes of lazy bodies' collision memos charged against the budget by the creation (none: no lazy body was asked for). */
      charged: number;
      /** Bodies the creation did not load whose residency is anything but unloaded, unheld and 0 bytes. */
      notEmpty: string[];
    }
    const measure = async (defs: DefLibrary, opts: Parameters<typeof createTerrainProvider>[2]): Promise<{ median: Run; runs: Run[] }> => {
      const runs: Run[] = [];
      for (let i = 0; i < 3; i++) {
        const fsSource = createFsTileSource(TILES);
        const reads: Reads = { manifests: 0, tiles: 0, files: 0, bytes: 0, tilesets: [] };
        const of = (tileset: string): void => void (reads.tilesets.includes(tileset) || reads.tilesets.push(tileset));
        const counting: TileSource = {
          manifest: (tileset) => (of(tileset), reads.manifests++, fsSource.manifest(tileset)),
          tile: async (tileset, layer, key) => {
            of(tileset);
            const b = await fsSource.tile(tileset, layer, key);
            reads.tiles++;
            reads.bytes += b?.length ?? 0;
            return b;
          },
          file: async (tileset, relPath) => {
            of(tileset);
            const b = await fsSource.file(tileset, relPath);
            reads.files++;
            reads.bytes += b.length;
            return b;
          },
        };
        const h0 = process.memoryUsage();
        const t0 = performance.now();
        const tp = await createTerrainProvider(defs, counting, opts);
        const ms = performance.now() - t0;
        const h1 = process.memoryUsage();
        reads.tilesets.sort();
        const d = tp.diagnostics();
        const loaded = tp.loadedBodies();
        const notEmpty = Object.keys(d.residency).filter((id) => !loaded.includes(id) && !(d.residency[id]!.state === 'unloaded' && d.residency[id]!.holders.length === 0 && d.residency[id]!.bytes === 0));
        runs.push({ ms, bytes: d.cache.bytes, heap: h1.heapUsed + h1.arrayBuffers - (h0.heapUsed + h0.arrayBuffers), loaded, reads, charged: d.cache.charged, notEmpty });
      }
      return { median: [...runs].sort((a, b) => a.ms - b.ms)[1]!, runs };
    };
    const { median: today, runs: todayRuns } = await measure(shipped, {});
    const { median: all27, runs: all27Runs } = await measure(staged, { preload: 'launchSystems' });
    const perf = process.env['TERRAIN_PERF'] === '1';
    const line = (name: string, r: Run): string =>
      `${name}: ${r.ms.toFixed(0)} ms, cache ${(r.bytes / 1048576).toFixed(1)} MiB, heap+buffers ${(r.heap / 1048576).toFixed(1)} MiB, loaded ${r.loaded.join(', ')}; read ${r.reads.manifests} manifests, ${r.reads.tiles} tiles and ${r.reads.files} files, ${r.reads.bytes} B, of ${r.reads.tilesets.join(', ')}`;
    console.log(
      `${line('two-body provider (the library of before the activation, default)', today)}\n${line("27-body provider (the Sun-rooted library, 'launchSystems')", all27)}\n` +
        `the time line (27 bodies within 10 % + 50 ms of two) is ${perf ? 'ASSERTED (TERRAIN_PERF=1)' : 'printed, not asserted: a wall-clock figure is judged alone under the lock (TERRAIN_PERF=1)'}`,
    );
    expect(all27.loaded).toEqual(['earth', 'moon']);
    expect(today.loaded).toEqual(['earth', 'moon']);
    // THE CAUSE A TIME LINE STANDS FOR, asserted always: a creation over 27 terrain bodies reads what a creation
    // over two reads, to the file and to the byte, and nothing of a body outside the launch systems; every
    // creation of either reads the same (it is no measurement: the three runs agree).
    for (const r of [...todayRuns, ...all27Runs]) expect(r.reads).toEqual(today.reads);
    expect(today.reads.tilesets).toEqual(['earth', 'moon']);
    expect(today.reads.tiles + today.reads.files).toBeGreaterThan(0);
    expect(all27.bytes).toBeLessThanOrEqual(today.bytes * 1.1);
    // WHAT IS COUNTABLE BESIDE THE READS (review 1 of bodies-activation, 9f: the
    // reads alone let a creation pass that kept memory for bodies nobody asked for): no creation charges a lazy
    // body's memo, and every body outside the launch systems is unloaded, held by nobody, with 0 bytes.
    for (const r of [...todayRuns, ...all27Runs]) {
      expect(r.charged).toBe(0);
      expect(r.notEmpty).toEqual([]);
    }
    // THE TIME (the median of three creations each): a wall-clock assertion is no line of a correctness gate:
    // asserted only in a perf run of this file by itself,
    //   TERRAIN_PERF=1 node tools/dev/heavy.mjs --class=cpu -- npx vitest run tests/unit/terrain-core/lazyResidency.test.ts
    // (add --silent=false to see the figures printed above). In ONE process the second set of creations runs on
    // the heap the first left behind (811 and 981 ms beside a GPU batch on 2026-12-03, the reads identical):
    // The measured line (tools/bodies/provider-cost.ts, a process a creation, the median of five; hand-off
    // bodies-activation, section 4): 684 ms on the library of three bodies, 683 ms on the library of 32.
    if (perf) expect(all27.ms).toBeLessThanOrEqual(today.ms * 1.1 + 50);
  });

  it('an unloaded body has no heights, only bounds: every surface query throws, the elevation range answers', async () => {
    const tp = await createTerrainProvider(staged, createFsTileSource(TILES), { preload: 'launchSystems' });
    const dir = { x: 0.3, y: 0.5, z: Math.sqrt(1 - 0.34) };
    const key = { face: 0 as const, level: 2, x: 1, y: 1 };
    expect(tp.bodyLoaded('mars')).toBe(false);
    expect(tp.bodyLoaded('earth')).toBe(true);
    const queries: [string, () => unknown][] = [
      ['heightAt', () => tp.heightAt('mars', dir, 1000)],
      ['heightAt', () => tp.heightAt('mars', dir)],
      ['stableHeightAt', () => tp.stableHeightAt('mars', dir, 1000)],
      ['pinnedBand', () => tp.pinnedBand('mars')],
      ['normalAt', () => tp.normalAt('mars', dir, 2)],
      ['surfaceKind', () => tp.surfaceKind('mars', dir)],
      ['prewarmCollision', () => tp.prewarmCollision('mars', dir, 30, 100)],
      ['rocksNear', () => tp.rocksNear('mars', dir, 30, 0.5)],
      ['heightParts', () => tp.heightParts('mars', dir, 1000)],
      ['bakeGeometry', () => tp.bakeGeometry('mars', key)],
      ['tileBounds', () => tp.tileBounds('mars', key)],
    ];
    for (const [name, q] of queries) {
      let thrown: unknown = null;
      try {
        q();
      } catch (e) {
        thrown = e;
      }
      expect(thrown, name).toBeInstanceOf(TerrainNotLoadedError);
      expect((thrown as TerrainNotLoadedError).bodyId, name).toBe('mars');
      expect((thrown as TerrainNotLoadedError).query, name).toBe(name);
    }
    expect(tp.diagnostics().unloadedQueries['mars']).toBe(queries.length);
    // what always answers: the bounds from the definition, and what is resident (nothing)
    expect(tp.elevationRange('mars')).toEqual({ min: staged.bodies['mars']!.terrain!.minElevation, max: staged.bodies['mars']!.terrain!.maxElevation });
    expect(tp.residency('mars', dir)).toEqual({ residentLevel: -1, availableLevel: -1, effectiveLevel: 0, complete: false });
    // a query never starts a load
    expect(tp.loadedBodies()).toEqual(['earth', 'moon']);
    expect(tp.diagnostics().residency['mars']).toEqual({ state: 'unloaded', holders: [], bytes: 0 });
    // while the load runs the body still has no heights; once it resolved it has
    const loading = tp.loadBody('mars', 'body:probe');
    expect(tp.bodyLoaded('mars')).toBe(false);
    expect(() => tp.stableHeightAt('mars', dir, 1000)).toThrow(TerrainNotLoadedError);
    expect(await loading).toEqual({ ok: true });
    expect(tp.bodyLoaded('mars')).toBe(true);
    const range = tp.elevationRange('mars');
    const h = tp.stableHeightAt('mars', dir, 1000);
    expect(h).toBeGreaterThanOrEqual(range.min);
    expect(h).toBeLessThanOrEqual(range.max);
    // a body the provider does not serve is another error
    expect(() => tp.heightAt('jupiter', dir, 1000)).toThrow(/not served/);
    expect(() => tp.bodyLoaded('jupiter')).toThrow(/not served/);
  }, 120_000);

  it('the stable surface is a function of body, direction and band alone (probe F3): throws before the load, the value after, the same value ever after', async () => {
    const tp = await createTerrainProvider(staged, createFsTileSource(TILES), { preload: 'launchSystems' });
    // the same bodies PRELOADED in a second provider: a home body keeps its level, an away body its own, whatever `preload` says
    const other = await createTerrainProvider(staged, createFsTileSource(TILES), { bodies: ['iapetus', 'mars'], preload: 'all' });
    const dirs = lattice(200);
    const band = 300;
    for (const id of ['mars', 'iapetus'] as const) {
      let refused = 0;
      for (const d of dirs) {
        try {
          tp.stableHeightAt(id, d, band);
        } catch (e) {
          if (e instanceof TerrainNotLoadedError) refused++;
        }
      }
      expect(refused, id).toBe(200);
      expect(await tp.loadBody(id, `body:${id}`)).toEqual({ ok: true });
      const first = dirs.map((d) => tp.stableHeightAt(id, d, band));
      // the heights are the body's relief, not the datum
      expect(Math.max(...first) - Math.min(...first), id).toBeGreaterThan(5000);
      // the pinned band is the away level's: lambda0 2^-R
      const lambda0 = (Math.PI * staged.bodies[id]!.radius) / 256;
      expect(tp.pinnedBand(id), id).toBeCloseTo(lambda0 * 2 ** -AWAY_RESIDENT_LEVEL, 6);
      expect(tp.residency(id, dirs[0]!).residentLevel, id).toBe(AWAY_RESIDENT_LEVEL);
      // finer tiles resident nearby (a lander's disc, a far wider one) do not move it; the plain band-limited query moves
      const plainBefore = dirs.slice(0, 40).map((d) => tp.heightAt(id, d, band));
      for (let k = 0; k < 40; k++) expect((await tp.loadDisc(id, dirs[k]!, 20000, `vessel:${k}`)).ok, id).toBe(true);
      expect(dirs.map((d) => tp.stableHeightAt(id, d, band)), id).toEqual(first);
      const plainAfter = dirs.slice(0, 40).map((d) => tp.heightAt(id, d, band));
      expect(plainAfter.filter((h, k) => h !== plainBefore[k]).length, id).toBeGreaterThan(0);
      for (let k = 0; k < 40; k++) tp.release(`vessel:${k}`);
      // released: no heights again; loaded again: the same bits
      tp.release(`body:${id}`);
      expect(tp.bodyLoaded(id), id).toBe(false);
      expect(() => tp.stableHeightAt(id, dirs[0]!, band), id).toThrow(TerrainNotLoadedError);
      expect(await tp.loadBody(id, 'body:again')).toEqual({ ok: true });
      expect(dirs.map((d) => tp.stableHeightAt(id, d, band)), id).toEqual(first);
      // and the same function in a provider that holds the body from its creation
      expect(dirs.map((d) => other.stableHeightAt(id, d, band)), id).toEqual(first);
      // at or above the pinned band it is the plain band-limited query
      expect(tp.stableHeightAt(id, dirs[7]!, 50000)).toBe(tp.heightAt(id, dirs[7]!, 50000));
    }
    // the home bodies keep the level of their manifests (the Moon's pinned band is 2,665.1 m)
    expect(tp.pinnedBand('moon')).toBeCloseTo((Math.PI * staged.bodies['moon']!.radius) / 256 / 8, 6);
  }, 240_000);

  it('a lazy body is loaded by its first request and released after its last slot', async () => {
    const tp = await createTerrainProvider(staged, createFsTileSource(TILES), { preload: 'launchSystems' });
    const base = tp.diagnostics().cache.bytes;
    const dir = { x: 0.3, y: 0.5, z: Math.sqrt(1 - 0.34) };
    expect(tp.loadedBodies()).not.toContain('mars');
    // a disc alone loads the body first (the v1 form of the request)
    await tp.ensureLoaded('mars', dir, 2000, 'vessel:a');
    expect(tp.loadedBodies()).toContain('mars');
    const state = tp.diagnostics().residency['mars']!;
    expect(state.state).toBe('loaded');
    expect(state.holders).toEqual(['vessel:a']);
    const h = tp.heightAt('mars', dir, 1000);
    const range = tp.elevationRange('mars');
    expect(h).toBeGreaterThanOrEqual(range.min);
    expect(h).toBeLessThanOrEqual(range.max);
    expect(tp.residency('mars', dir).complete).toBe(true);
    expect(tp.diagnostics().cache.bytes).toBeGreaterThan(base);
    // a second slot holds it too; moving the first away keeps it
    expect(await tp.loadDisc('mars', dir, 100, 'impact')).toEqual({ ok: true });
    expect(await tp.loadDisc('earth', { x: 1, y: 0, z: 0 }, 100, 'vessel:a')).toEqual({ ok: true });
    expect(tp.loadedBodies()).toContain('mars');
    expect(tp.diagnostics().residency['mars']!.holders).toEqual(['impact']);
    // the last slot let go: released, every tile of it dropped, its memo's charge given back
    tp.release('impact');
    expect(tp.loadedBodies()).not.toContain('mars');
    expect(tp.diagnostics().residency['mars']).toEqual({ state: 'unloaded', holders: [], bytes: 0 });
    expect(tp.cachedTiles().some((k) => k.startsWith('mars/'))).toBe(false);
    expect(tp.diagnostics().cache.charged).toBe(0);
    // and loaded again by the next request: the body alone first (its pyramid: no final data at the point), then the disc
    expect(await tp.loadBody('mars', 'probe')).toEqual({ ok: true });
    expect(tp.residency('mars', dir).complete).toBe(false);
    expect(await tp.loadDisc('mars', dir, 2000, 'probe')).toEqual({ ok: true });
    expect(tp.heightAt('mars', dir, 1000)).toBe(h);
    // a slot released before its load completed holds nothing of it
    const overtaken = tp.loadBody('titan', 'body:t');
    tp.release('body:t');
    expect(await overtaken).toEqual({ ok: false, reason: 'released', bodyId: 'titan', slot: 'body:t' });
    expect(tp.bodyLoaded('titan')).toBe(false);
    expect(tp.diagnostics().residency['titan']!.state).toBe('unloaded');
    // preloaded bodies are never released
    tp.release('vessel:a');
    expect(tp.loadedBodies()).toContain('earth');
    expect(tp.bodyLoaded('earth')).toBe(true);
  }, 120_000);

  it('the ground of a place is asked for beside the levels of its body, not after them', async () => {
    const files = createFsTileSource(TILES);
    const asked = new Set<string>();
    let answer = (): void => undefined;
    const answers = new Promise<void>((resolve) => (answer = resolve));
    const held: TileSource = {
      ...files,
      tile: async (set, layer, key) => {
        asked.add(`${layer}/${key.level}`);
        await answers;
        return files.tile(set, layer, key);
      },
    };
    const tp = await createTerrainProvider(staged, held, { preload: [] });
    const dir = { x: 0.3, y: 0.5, z: Math.sqrt(1 - 0.34) };
    const body = tp.loadBody('mars', 'home');
    const disc = tp.loadDisc('mars', dir, 2000, 'pad');
    await new Promise((resolve) => setTimeout(resolve, 50));
    const levels = [...asked].filter((k) => k.startsWith('height/')).length;
    expect(levels).toBeGreaterThan(AWAY_RESIDENT_LEVEL + 1);
    answer();
    expect([await body, await disc]).toEqual([{ ok: true }, { ok: true }]);
    expect(tp.residency('mars', dir).complete).toBe(true);
  }, 60_000);

  it("every staged body's small pyramid loads, honours its resident level and answers inside its elevation range", async () => {
    const tp = await createTerrainProvider(staged, createFsTileSource(TILES), { preload: 'launchSystems' });
    const lazyIds = tp.bodyIds.filter((id) => !tp.preloadedIds.includes(id));
    expect(lazyIds.length).toBe(25);
    const dirs = lattice(500);
    for (const id of lazyIds) {
      if (!existsSync(path.join(TILES, staged.bodies[id]!.terrain!.tileset, 'manifest.json'))) continue;
      // the range is there before the body is
      const range = tp.elevationRange(id);
      expect(range).toEqual({ min: staged.bodies[id]!.terrain!.minElevation, max: staged.bodies[id]!.terrain!.maxElevation });
      expect(await tp.loadBody(id, 'probe')).toEqual({ ok: true });
      expect(tp.residency(id, dirs[0]!).residentLevel, id).toBeLessThanOrEqual(Math.min(AWAY_RESIDENT_LEVEL, staged.bodies[id]!.terrain!.residentLevel ?? 99));
      for (const dir of dirs) {
        const h = tp.stableHeightAt(id, dir, 0);
        expect(h, id).toBeGreaterThanOrEqual(range.min);
        expect(h, id).toBeLessThanOrEqual(range.max);
      }
    }
    // one slot moved from body to body: only the last one is still held
    expect(tp.loadedBodies().filter((id) => lazyIds.includes(id))).toHaveLength(1);
  }, 240_000);
});

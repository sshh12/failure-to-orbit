/**
 * THE INTAKE OF TILES (src/terrain/intake.ts; request app-integration-33), IN COUNTS - no line here is a time.
 * THE TURN IS GIVEN: the height authority owns no clock; every turn in this file is the test's (an immediate, or
 * one the test holds back), handed in as `yieldTurn`.
 *
 *  - WITHOUT A TURN THERE IS NO INTAKE: a provider that was given none has `diagnostics().intake === null`, a
 *    slice size alone is refused, and what such a provider answers is the reference of every line below;
 *  - the intake by itself: an arrival is never taken up in the turn it came in; a slice takes the arrivals in
 *    their order up to its bound (one at least); the next slice waits for the last `leave` AND for a turn;
 *  - a body's load over a source that answers EVERY ASK AT ONCE, with a recording turn: every ask leaves before
 *    the first turn; nothing is resident before it; between two turns at most `INTAKE_SLICE_BYTES` = 268,324 B
 *    of decoded samples (two height tiles, four of land cover) become resident, seen at the turns themselves AND
 *    from a chain of immediates beside the load; THE NUMBER OF TURNS IS WHAT THE LOAD'S SIZE SAYS (126 height
 *    tiles: 63; 126 of land cover: 32); with no turn given back, nothing is taken up at all;
 *  - THE SAME BITS AS WITHOUT AN INTAKE: every sample of every resident tile, its scale, offset, range and seam
 *    state are the same with no intake and with one at any slice (a tile a turn, the stated size, sixteen tiles,
 *    everything that waits), whatever the order the answers arrive in - on the fixture (mixed scales: the seams
 *    write) and on the baked Earth and Moon; a provider's heights at every band, its collision surface and its
 *    bounds are the same with the turn as without;
 *  - a body released while its answers wait leaves nothing and loads again; a tile that fails to decode fails
 *    its request and leaves the intake open for the next.
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { DefLibrary } from '../../../src/core/contracts/defs';
import type { TileSource } from '../../../src/core/contracts/terrain';
import { fsDefSource } from '../../../src/core/defs/fsSource';
import { loadDefs } from '../../../src/core/defs/loader';
import { HEIGHT_TILE_STORED, IMAGE_TILE_SIZE } from '../../../src/core/geo/tileCodec';
import { BodyTerrain } from '../../../src/terrain/body';
import { createFsTileSource } from '../../../src/terrain/fsTileSource';
import { INTAKE_SLICE_BYTES, TileIntake, type YieldTurn } from '../../../src/terrain/intake';
import { createTerrainProvider, type TerrainAuthority } from '../../../src/terrain/provider';
import { TileStore, type TileRequest } from '../../../src/terrain/tileStore';
import { FIXTURE_POINTS, fixtureDefs, syntheticTileRoot } from '../../../tools/terrain-core/fixtures';
import { REPO_ROOT } from './helpers';

const HEIGHT_BYTES = HEIGHT_TILE_STORED * HEIGHT_TILE_STORED * 2;
const U8_BYTES = IMAGE_TILE_SIZE * IMAGE_TILE_SIZE;
const TILES = path.join(REPO_ROOT, 'data', 'tiles');
const HAS_HOME = ['earth', 'moon'].every((id) => existsSync(path.join(TILES, id, 'manifest.json')));

/** A real turn of the event loop: a later task (the test's own; what a host hands in). */
const turn: YieldTurn = () => new Promise<void>((resolve) => setImmediate(resolve));
const turns = async (n: number): Promise<void> => {
  for (let i = 0; i < n; i++) await turn();
};

/** Turns that come only when the test says so. */
function heldTurns(): { yieldTurn: YieldTurn; asked: () => number; waiting: () => number; give: () => void; free: () => void } {
  let asked = 0;
  let freed = false;
  const due: (() => void)[] = [];
  return {
    yieldTurn: () =>
      new Promise<void>((resolve) => {
        asked++;
        // (a turn is a later task also once the test lets them run)
        if (freed) setImmediate(resolve);
        else due.push(resolve);
      }),
    asked: () => asked,
    waiting: () => due.length,
    give: () => due.shift()?.(),
    free: () => {
      freed = true;
      for (const d of due.splice(0)) setImmediate(d);
    },
  };
}

/** A source over `inner` that keeps what it read and answers what it holds AT ONCE (an already resolved promise); counts the asks. */
function holding(inner: TileSource): TileSource & { asks: number; held: Map<string, Uint8Array | null> } {
  const held = new Map<string, Uint8Array | null>();
  const out = {
    asks: 0,
    held,
    manifest: (set: string) => inner.manifest(set),
    tile: (set: string, layer: string, key: { face: 0 | 1 | 2 | 3 | 4 | 5; level: number; x: number; y: number }): Promise<Uint8Array | null> => {
      out.asks++;
      const id = `${set}/${layer}/${key.face}/${key.level}/${key.x}/${key.y}`;
      if (held.has(id)) return Promise.resolve(held.get(id)!);
      return inner.tile(set, layer, key).then((b) => (held.set(id, b), b));
    },
    file: (set: string, rel: string) => inner.file(set, rel),
  };
  return out;
}

/** Resident tiles of a provider by kind, as decoded bytes and as a count (pending ones are not counted). */
function residentOf(tp: TerrainAuthority): { tiles: number; bytes: number } {
  let tiles = 0;
  let bytes = 0;
  for (const k of tp.cachedTiles()) {
    if (k.endsWith('*')) continue;
    tiles++;
    bytes += k.split('/')[1] === 'height' ? HEIGHT_BYTES : U8_BYTES;
  }
  return { tiles, bytes };
}

describe('the turn is given, never taken', () => {
  it('a provider that was given no turn has no intake (an answer is taken up where it arrives, as ever); a slice size without a turn is refused; the stated size is two height tiles', async () => {
    const root = await syntheticTileRoot();
    const defs = await fixtureDefs(REPO_ROOT);
    const plain = await createTerrainProvider(defs, createFsTileSource(root), { preload: 'all' });
    expect(plain.diagnostics().intake).toBe(null);
    expect(plain.loadedBodies()).toEqual(['earth', 'moon']);
    await expect(createTerrainProvider(defs, createFsTileSource(root), { intakeSliceBytes: INTAKE_SLICE_BYTES })).rejects.toThrow(/yieldTurn/);
    // a turn handed in: an intake of the stated size, used by the creation's own loads
    let asked = 0;
    const given = await createTerrainProvider(defs, createFsTileSource(root), { preload: 'all', yieldTurn: () => (asked++, turn()) });
    expect(given.cachedTiles()).toEqual(plain.cachedTiles());
    const intake = given.diagnostics().intake!;
    expect(intake.sliceBytes).toBe(INTAKE_SLICE_BYTES);
    expect(intake.slices).toBe(asked);
    expect(intake.slices).toBeGreaterThan(0);
    expect(intake.tiles).toBe(given.diagnostics().cache.tiles);
    expect(INTAKE_SLICE_BYTES).toBe(2 * 259 * 259 * 2);
    expect(INTAKE_SLICE_BYTES).toBe(268324);
    // four tiles of land cover fit a slice, a fifth does not
    expect(4 * U8_BYTES).toBeLessThanOrEqual(INTAKE_SLICE_BYTES);
    expect(5 * U8_BYTES).toBeGreaterThan(INTAKE_SLICE_BYTES);
  });
});

describe('the intake by itself', () => {
  it('takes nothing up in the turn an arrival came in; a slice takes the arrivals in order up to its bound, one at least; the next waits for the last leave and for a turn', async () => {
    const t = heldTurns();
    const intake = new TileIntake(t.yieldTurn, 200);
    const sizes = [100, 100, 100, 250, 50, 50, 50, 50, 50];
    const admitted: number[] = [];
    for (let i = 0; i < sizes.length; i++) void intake.enter(sizes[i]!).then(() => admitted.push(i));
    // however many turns of the loop pass: nothing is admitted before the turn the intake asked for was given
    await turns(5);
    expect(admitted).toEqual([]);
    expect(t.asked()).toBe(1);
    expect(intake.stats()).toMatchObject({ slices: 0, tiles: 0, waiting: 9, open: 0 });

    // slice 1: 100 + 100 (a third 100 would pass the bound)
    t.give();
    await turns(2);
    expect(admitted).toEqual([0, 1]);
    expect(intake.stats()).toMatchObject({ slices: 1, tiles: 2, bytes: 200, waiting: 7, open: 2 });
    // no turn is asked for while one of the slice is still being taken up
    intake.leave();
    await turns(2);
    expect(t.asked()).toBe(1);
    expect(admitted).toEqual([0, 1]);
    // an arrival that comes while the slice is open waits behind the others
    void intake.enter(10).then(() => admitted.push(9));
    intake.leave();
    await turns(2);
    expect(t.asked()).toBe(2);
    // and the last leave alone admits nothing: the turn must come
    expect(admitted).toEqual([0, 1]);

    // slice 2: 100 (250 behind it would pass the bound); slice 3: 250 alone, larger than the bound (one at least)
    t.give();
    await turns(2);
    expect(admitted).toEqual([0, 1, 2]);
    intake.leave();
    await turns(2);
    t.give();
    await turns(2);
    expect(admitted).toEqual([0, 1, 2, 3]);
    expect(intake.stats()).toMatchObject({ slices: 3, longestSliceTiles: 2, longestSliceBytes: 250, open: 1 });
    intake.leave();
    await turns(2);

    // slice 4: 50 x 4 (the bound exactly); slice 5: the last 50 and the late 10
    t.give();
    await turns(2);
    expect(admitted).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    for (let i = 0; i < 4; i++) intake.leave();
    await turns(2);
    t.give();
    await turns(2);
    expect(admitted).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
    intake.leave();
    intake.leave();
    await turns(2);
    // nothing waits: no further turn is asked for
    expect(t.asked()).toBe(5);
    expect(intake.stats()).toEqual({ sliceBytes: 200, slices: 5, tiles: 10, bytes: 810, longestSliceTiles: 4, longestSliceBytes: 250, waiting: 0, open: 0, steps: 0 });
  });
});

describe("a body's load over a source that answers every ask at once, with a turn given", () => {
  /** The fixture's files held in memory: a first provider (no turn) reads them all through the holding source. */
  async function fixture(): Promise<{ defs: DefLibrary; source: ReturnType<typeof holding> }> {
    const root = await syntheticTileRoot();
    const defs = await fixtureDefs(REPO_ROOT);
    const source = holding(createFsTileSource(root));
    const first = await createTerrainProvider(defs, source, { preload: [], residentLevel: 2 });
    for (const id of ['earth', 'moon']) expect(await first.loadBody(id, `hold:${id}`)).toEqual({ ok: true });
    source.asks = 0;
    return { defs, source };
  }

  it('a recording turn: every ask leaves before the first turn, nothing is resident before it, between two turns at most 268,324 B (two height tiles, four of land cover) become resident, and the turns are as many as the size of the load says', async () => {
    const { defs, source } = await fixture();
    let tp: TerrainAuthority | null = null;
    /** What was resident and asked each time the intake asked for a turn. */
    const seen: { tiles: number; bytes: number; asks: number }[] = [];
    const yieldTurn: YieldTurn = () => {
      seen.push({ ...residentOf(tp!), asks: source.asks });
      return turn();
    };
    tp = await createTerrainProvider(defs, source, { preload: [], residentLevel: 2, yieldTurn });
    expect(tp.diagnostics().intake!.sliceBytes).toBe(INTAKE_SLICE_BYTES);
    let total = 0;
    for (const id of ['earth', 'moon']) {
      seen.length = 0;
      source.asks = 0;
      const slicesBefore = tp.diagnostics().intake!.slices;
      const tilesBefore = tp.diagnostics().intake!.tiles;
      const residentBefore = residentOf(tp);
      // beside the load: a chain of immediates (what a frame, an input event or another task would get)
      const beside: number[] = [];
      let watching = true;
      const watch = (): void => {
        beside.push(tp!.diagnostics().cache.resident);
        if (watching) setImmediate(watch);
      };
      setImmediate(watch);
      expect(await tp.loadBody(id, `body:${id}`)).toEqual({ ok: true });
      watching = false;
      const after = residentOf(tp);
      // levels 0..2 of the heights (126 tiles) and, on the Earth, of the land cover (126 more)
      const pyramid = (id === 'earth' ? 2 : 1) * 6 * (1 + 4 + 16);
      // the turns the pyramid needs: two height tiles a slice, four of land cover a slice
      const pyramidTurns = 63 + (id === 'earth' ? 32 : 0);
      const loaded = after.tiles - residentBefore.tiles;
      total += loaded;
      expect(source.asks).toBe(loaded);
      // EVERY ASK OF THE PYRAMID LEFT BEFORE THE FIRST TURN, and nothing of it was resident then
      expect(seen[0]!.asks).toBe(pyramid);
      expect(seen[0]!.tiles).toBe(residentBefore.tiles);
      // BETWEEN TWO TURNS: at most the slice, in decoded bytes and in tiles
      let most = 0;
      let mostTiles = 0;
      for (let i = 1; i < seen.length; i++) {
        most = Math.max(most, seen[i]!.bytes - seen[i - 1]!.bytes);
        mostTiles = Math.max(mostTiles, seen[i]!.tiles - seen[i - 1]!.tiles);
      }
      expect(most).toBe(INTAKE_SLICE_BYTES);
      expect(mostTiles).toBe(id === 'earth' ? 4 : 2);
      // THE NUMBER OF TURNS IS WHAT THE LOAD'S SIZE SAYS
      const intake = tp.diagnostics().intake!;
      expect(seen.length).toBe(intake.slices - slicesBefore);
      expect(intake.tiles - tilesBefore).toBe(loaded);
      if (id === 'moon') {
        // (the fixture's site is on its Earth: the Moon's load is its pyramid alone)
        expect(loaded).toBe(pyramid);
        expect(seen.length).toBe(pyramidTurns);
      } else {
        // the pyramid in its turns exactly; then the pad's sampled disc (the sparse levels around it) in its own
        expect(loaded).toBeGreaterThan(pyramid);
        expect(seen[pyramidTurns]!.tiles - residentBefore.tiles).toBe(pyramid);
        expect(seen[pyramidTurns - 1]!.tiles - residentBefore.tiles).toBeLessThan(pyramid);
        expect(seen.length).toBeGreaterThan(pyramidTurns);
        expect(seen.length).toBeLessThanOrEqual(pyramidTurns + (loaded - pyramid));
      }
      expect(intake.longestSliceBytes).toBe(INTAKE_SLICE_BYTES);
      expect(intake.longestSliceTiles).toBe(4);
      expect(intake.waiting).toBe(0);
      expect(intake.open).toBe(0);
      // SEEN FROM BESIDE: the chain got a turn a slice at least, and never saw more than a slice arrive
      let mostBeside = 0;
      for (let i = 1; i < beside.length; i++) mostBeside = Math.max(mostBeside, beside[i]! - beside[i - 1]!);
      expect(beside.length).toBeGreaterThanOrEqual(seen.length);
      expect(mostBeside).toBeLessThanOrEqual(4);
    }
    expect(tp.diagnostics().intake!.tiles).toBe(total);
  }, 120_000);

  it('with no turn given back nothing is taken up: the answers wait, the body is loading, and the load ends when the turns come', async () => {
    const { defs, source } = await fixture();
    const t = heldTurns();
    const tp = await createTerrainProvider(defs, source, { preload: [], residentLevel: 2, yieldTurn: t.yieldTurn });
    let answered: unknown = null;
    void tp.loadBody('moon', 'body:moon').then((r) => (answered = r));
    await turns(20);
    // every tile of the pyramid was asked for and answered; none was decoded
    expect(source.asks).toBe(126);
    expect(tp.diagnostics().intake).toMatchObject({ slices: 0, tiles: 0, waiting: 126, open: 0 });
    expect(tp.diagnostics().cache).toMatchObject({ resident: 0, pending: 126 });
    expect(t.asked()).toBe(1);
    expect(tp.bodyLoaded('moon')).toBe(false);
    expect(tp.diagnostics().residency['moon']!.state).toBe('loading');
    expect(answered).toBe(null);
    // one turn: one slice of two height tiles, and the next turn asked for when they are in
    t.give();
    await turns(2);
    expect(tp.diagnostics().intake).toMatchObject({ slices: 1, tiles: 2, bytes: INTAKE_SLICE_BYTES, waiting: 124 });
    while (tp.diagnostics().intake!.open > 0) await turn();
    await turns(20);
    expect(tp.diagnostics().intake).toMatchObject({ slices: 1, tiles: 2, bytes: INTAKE_SLICE_BYTES, waiting: 124, open: 0 });
    expect(tp.diagnostics().cache).toMatchObject({ resident: 2, pending: 124 });
    expect(t.asked()).toBe(2);
    expect(answered).toBe(null);
    t.free();
    while (answered === null) await turn();
    expect(answered).toEqual({ ok: true });
    expect(tp.bodyLoaded('moon')).toBe(true);
    expect(tp.diagnostics().intake).toMatchObject({ slices: 63, tiles: 126, longestSliceTiles: 2, longestSliceBytes: INTAKE_SLICE_BYTES, waiting: 0, open: 0 });
    expect(t.asked()).toBe(63);
  }, 120_000);

  it('a body released while its answers wait leaves nothing and loads again; a tile that does not decode fails its request and the intake stays open', async () => {
    const { defs, source } = await fixture();
    const t = heldTurns();
    const tp = await createTerrainProvider(defs, source, { preload: [], residentLevel: 2, yieldTurn: t.yieldTurn });
    const overtaken = tp.loadBody('moon', 'body:moon');
    await turns(10);
    expect(tp.diagnostics().intake!.waiting).toBe(126);
    tp.release('body:moon');
    expect(tp.cachedTiles().some((k) => k.startsWith('fixture-moon/'))).toBe(false);
    t.free();
    expect(await overtaken).toEqual({ ok: false, reason: 'released', bodyId: 'moon', slot: 'body:moon' });
    // what waited went through the intake without being decoded, and nothing of the body stays
    while (tp.diagnostics().intake!.waiting > 0 || tp.diagnostics().intake!.open > 0) await turn();
    expect(tp.diagnostics().cache).toMatchObject({ tiles: 0, resident: 0, pending: 0, bytes: 0 });
    expect(tp.bodyLoaded('moon')).toBe(false);
    expect(await tp.loadBody('moon', 'body:again')).toEqual({ ok: true });
    const h = tp.stableHeightAt('moon', FIXTURE_POINTS.moonGlobal, 0);

    // a file that is no tile, among the answers of a second provider
    const broken: TileSource = {
      manifest: (set) => source.manifest(set),
      tile: (set, layer, key) => (set === 'fixture-moon' && key.level === 2 && key.face === 3 && key.x === 1 && key.y === 2 ? Promise.resolve(new Uint8Array([1, 2, 3, 4])) : source.tile(set, layer, key)),
      file: (set, rel) => source.file(set, rel),
    };
    const other = await createTerrainProvider(defs, broken, { preload: [], residentLevel: 2, yieldTurn: turn });
    await expect(other.loadBody('moon', 'body:moon')).rejects.toThrow();
    while (other.diagnostics().intake!.waiting > 0 || other.diagnostics().intake!.open > 0) await turn();
    expect(other.bodyLoaded('moon')).toBe(false);
    expect(other.diagnostics().cache).toMatchObject({ tiles: 0, bytes: 0 });
    // the intake is open: the Earth loads through it, and the Moon of the whole source answers what the first provider's does
    expect(await other.loadBody('earth', 'body:earth')).toEqual({ ok: true });
    const whole = await createTerrainProvider(defs, source, { preload: [], residentLevel: 2, yieldTurn: turn });
    expect(await whole.loadBody('moon', 'body:moon')).toEqual({ ok: true });
    expect(whole.stableHeightAt('moon', FIXTURE_POINTS.moonGlobal, 0)).toBe(h);
  }, 120_000);
});

// ------------------------------------------------------------------------------------------------- the same bits
/** `n` directions of a Fibonacci lattice. */
function lattice(n: number): { x: number; y: number; z: number }[] {
  const golden = Math.PI * (3 - Math.sqrt(5));
  return Array.from({ length: n }, (_, i) => {
    const z = 1 - (2 * (i + 0.5)) / n;
    const r = Math.sqrt(1 - z * z);
    return { x: r * Math.cos(golden * i), y: r * Math.sin(golden * i), z };
  });
}

type Arrival = 'as asked' | 'reversed' | 'at once';

/**
 * Every tile of `requests(terrain)` made resident in a store of its own - WITHOUT an intake (`sliceBytes` null:
 * every answer taken up where it arrives, the store as it always was) or with one of the given slice and the
 * test's turn - the answers arriving in the given order; returns the digest of everything resident (each tile's
 * place, samples, scale, offset, range and seam state, in a canonical order), the count, the seams' writes and
 * the intake's counts.
 */
async function digestOf(
  defs: DefLibrary,
  bodyId: string,
  source: TileSource,
  sliceBytes: number | null,
  arrival: Arrival,
  requests: (t: BodyTerrain) => TileRequest[],
): Promise<{ digest: string; tiles: number; seamWrites: number; slices: number; longestSliceBytes: number }> {
  const def = defs.bodies[bodyId]!;
  const manifest = await source.manifest(def.terrain!.tileset);
  // the answers are held back until every ask was made, then given in the order of the run
  const gate: (() => void)[] = [];
  const gated: TileSource = {
    manifest: (set) => source.manifest(set),
    tile: async (set, layer, key) => {
      const bytes = await source.tile(set, layer, key);
      if (arrival !== 'at once') await new Promise<void>((resolve) => gate.push(resolve));
      return bytes;
    },
    file: (set, rel) => source.file(set, rel),
  };
  const intake = sliceBytes === null ? null : new TileIntake(turn, sliceBytes);
  const store = new TileStore(gated, 4 * 1024 ** 3, null, intake);
  const terrain = new BodyTerrain(def, manifest, store, Object.values(defs.sites), undefined);
  const wanted = requests(terrain);
  const done = store.ensure(wanted, null, true);
  if (arrival !== 'at once') {
    while (gate.length < new Set(wanted.map((r) => `${r.ref.layer}/${r.level}/${r.face}/${r.x}/${r.y}`)).size) await turn();
    if (arrival === 'reversed') gate.reverse();
    for (const g of gate) g();
  }
  await done;
  const hash = createHash('sha256');
  let tiles = 0;
  for (const ref of terrain.lcRef ? [terrain.heightRef, terrain.lcRef] : [terrain.heightRef]) {
    for (let level = 0; level < ref.maps.length; level++) {
      for (const num of [...ref.maps[level]!.keys()].sort((a, b) => a - b)) {
        const e = ref.maps[level]!.get(num)!;
        expect(e.state).toBe('resident');
        tiles++;
        hash.update(`${ref.layer}/${level}/${e.face}/${e.x}/${e.y}:${e.scale}:${e.offset}:${e.hMin}:${e.hMax}:${e.seamDone};`);
        if (e.q) hash.update(new Uint8Array(e.q.buffer, e.q.byteOffset, e.q.byteLength));
        if (e.data) hash.update(e.data);
      }
    }
  }
  const s = store.intakeStats();
  expect(s === null).toBe(sliceBytes === null);
  return { digest: hash.digest('hex'), tiles, seamWrites: terrain.seams.writes, slices: s?.slices ?? 0, longestSliceBytes: s?.longestSliceBytes ?? 0 };
}

describe('the same bits as without an intake, at every slice and in every order of arrival', () => {
  it('the fixture (tiles of mixed scales: the seams write): the resident pyramid and the discs of the pad and of the deep regions, without an intake and at a tile a turn, the stated slice, sixteen tiles and everything at once, as asked and reversed', async () => {
    const root = await syntheticTileRoot();
    const defs = await fixtureDefs(REPO_ROOT);
    const source = holding(createFsTileSource(root));
    for (const [bodyId, centre] of [
      ['earth', FIXTURE_POINTS.padDir],
      ['moon', FIXTURE_POINTS.moonDeep],
      ['moon', FIXTURE_POINTS.moonCubeEdge],
    ] as const) {
      const requests = (t: BodyTerrain): TileRequest[] => [...t.pyramidRequests(2), ...t.discRequests(centre, 20000)];
      // THE REFERENCE: no intake, every answer taken up where it arrives
      const reference = await digestOf(defs, bodyId, source, null, 'at once', requests);
      expect(reference.tiles).toBeGreaterThan(126);
      // the seams did write: the order in which neighbours arrive is not idle here
      expect(reference.seamWrites).toBeGreaterThan(0);
      const runs: [number | null, Arrival][] = [
        [null, 'reversed'],
        [1, 'as asked'],
        [1, 'reversed'],
        [INTAKE_SLICE_BYTES, 'as asked'],
        [INTAKE_SLICE_BYTES, 'reversed'],
        [INTAKE_SLICE_BYTES, 'at once'],
        [16 * HEIGHT_BYTES, 'reversed'],
        [Infinity, 'reversed'],
      ];
      for (const [slice, arrival] of runs) {
        const r = await digestOf(defs, bodyId, source, slice, arrival, requests);
        expect(r.tiles, `${bodyId} ${slice} ${arrival}`).toBe(reference.tiles);
        expect(r.digest, `${bodyId} ${slice} ${arrival}`).toBe(reference.digest);
        if (slice !== null) expect(r.longestSliceBytes, `${bodyId} ${slice} ${arrival}`).toBeLessThanOrEqual(Math.max(slice, HEIGHT_BYTES));
        // a tile a turn: as many slices as tiles
        if (slice === 1) expect(r.slices).toBe(r.tiles);
      }
    }
  }, 240_000);

  it("a provider's heights at every band, its bounds and its collision surface are the same with a turn given (the stated slice) as without one", async () => {
    const root = await syntheticTileRoot();
    const defs = await fixtureDefs(REPO_ROOT);
    const source = createFsTileSource(root);
    const sliced = await createTerrainProvider(defs, source, { preload: [], yieldTurn: turn });
    const plain = await createTerrainProvider(defs, source, { preload: 'all' });
    expect(plain.diagnostics().intake).toBe(null);
    const dirs = lattice(300);
    const centres = { earth: FIXTURE_POINTS.padDir, moon: FIXTURE_POINTS.moonDeep };
    for (const id of ['earth', 'moon'] as const) {
      expect(await sliced.loadBody(id, `body:${id}`)).toEqual({ ok: true });
      for (const tp of [sliced, plain]) expect(await tp.loadDisc(id, centres[id], 3000, `disc:${id}`)).toEqual({ ok: true });
      const answers = (tp: TerrainAuthority): number[] => {
        const out: number[] = [];
        for (const d of dirs) for (const band of [0, 30, 1000, 50000]) out.push(tp.stableHeightAt(id, d, band), tp.heightAt(id, d, band));
        // the collision surface and its normals around the disc's centre (final data there)
        const R = defs.bodies[id]!.radius;
        for (let i = 0; i < 200; i++) {
          const a = i * 2.399963;
          const r = (2500 * Math.sqrt((i + 0.5) / 200)) / R;
          const c = centres[id];
          const e = { x: -c.y, y: c.x, z: 0 };
          const el = Math.hypot(e.x, e.y);
          const ex = { x: e.x / el, y: e.y / el, z: 0 };
          const ey = { x: c.y * ex.z - c.z * ex.y, y: c.z * ex.x - c.x * ex.z, z: c.x * ex.y - c.y * ex.x };
          const p = { x: c.x + (Math.cos(a) * ex.x + Math.sin(a) * ey.x) * r, y: c.y + (Math.cos(a) * ex.y + Math.sin(a) * ey.y) * r, z: c.z + (Math.cos(a) * ex.z + Math.sin(a) * ey.z) * r };
          const l = Math.hypot(p.x, p.y, p.z);
          const u = { x: p.x / l, y: p.y / l, z: p.z / l };
          const n = tp.normalAt(id, u, 2);
          out.push(tp.heightAt(id, u), n.x, n.y, n.z);
        }
        out.push(tp.pinnedBand(id), tp.stableSurfaceBound(id, 0) ?? -1, tp.elevationRange(id).min, tp.elevationRange(id).max);
        return out;
      };
      expect(answers(sliced)).toEqual(answers(plain));
      expect(sliced.diagnostics().seamWrites[id]).toBe(plain.diagnostics().seamWrites[id]);
    }
    expect(sliced.cachedTiles()).toEqual(plain.cachedTiles());
    expect(sliced.diagnostics().intake!.longestSliceBytes).toBe(INTAKE_SLICE_BYTES);
    expect(sliced.diagnostics().intake!.tiles).toBe(sliced.diagnostics().cache.tiles);
  }, 240_000);

  it.skipIf(!HAS_HOME)('the baked Earth and Moon: every sample of the resident pyramid (1,020 and 510 tiles) is the same with a turn given, the stated slice and the answers reversed, as without an intake', async () => {
    const defs = await loadDefs(fsDefSource(path.join(REPO_ROOT, 'data', 'defs')));
    for (const [id, count] of [
      ['earth', 1020],
      ['moon', 510],
    ] as const) {
      const source = holding(createFsTileSource(TILES));
      const requests = (t: BodyTerrain): TileRequest[] => t.pyramidRequests(t.residentLevel);
      const reference = await digestOf(defs, id, source, null, 'as asked', requests);
      const sliced = await digestOf(defs, id, source, INTAKE_SLICE_BYTES, 'reversed', requests);
      expect(reference.tiles).toBe(count);
      expect(sliced.tiles).toBe(count);
      expect(sliced.digest, id).toBe(reference.digest);
      expect(sliced.seamWrites, id).toBe(reference.seamWrites);
      // THE TURNS ARE WHAT THE SIZE SAYS: two height tiles a slice (510: 255), four of land cover (510: 128)
      expect(sliced.slices, id).toBe(255 + (id === 'earth' ? 128 : 0));
      expect(sliced.longestSliceBytes).toBe(INTAKE_SLICE_BYTES);
    }
  }, 240_000);
});

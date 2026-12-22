/**
 * MEMORY IS BOUNDED AND RELEASED (review 1 of solar-system-sim, finding 3). The review's probe F3b: one provider
 * over the staged library at the default budget, `preload: 'launchSystems'`, one slot per lander; with resident
 * pyramids of 65.4 MiB that nothing released, the fourth body beyond the Earth and the Moon was refused with a
 * rejected promise ("68553180 bytes of new tiles do not fit the budget ... 0 evictable").
 *  - landers on six bodies at the default budget; five released; landers on six other bodies; the first body
 *    answers the same bits as before all of it;
 *  - what a body costs: its resident pyramid, its collision memo (charged with its first disc), its discs;
 *  - a load that does not fit is a typed result with what is held and by whom, it changes nothing, and acting on
 *    it (releasing a listed slot) makes room; the v1 form rejects with the same numbers;
 *  - an over-budget request leaves its slot holding what it held.
 * Skipped without the baked tiles.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '../../../src/core/contracts/defs';
import type { TerrainLoadResult } from '../../../src/core/contracts/terrain';
import { fsDefSource } from '../../../src/core/defs/fsSource';
import { loadDefs } from '../../../src/core/defs/loader';
import { HEIGHT_TILE_STORED } from '../../../src/core/geo/tileCodec';
import { createFsTileSource } from '../../../src/terrain/fsTileSource';
import { AWAY_COLLISION_TILES, AWAY_RESIDENT_LEVEL, createTerrainProvider, type TerrainAuthority } from '../../../src/terrain/provider';
import { TileBudgetError } from '../../../src/terrain/tileStore';
import { REPO_ROOT } from './helpers';

const TILES = path.join(REPO_ROOT, 'data', 'tiles');
const FIRST = ['mars', 'phobos', 'ganymede', 'titan', 'iapetus', 'mercury'];
const OTHERS = ['venus', 'io', 'callisto', 'triton', 'pluto', 'ceres'];
const MORE = ['europa', 'rhea', 'charon', 'mimas', 'ariel', 'oberon', 'dione', 'tethys', 'titania', 'umbriel', 'miranda', 'enceladus', 'deimos'];
const HAS_ALL = ['earth', 'moon', ...FIRST, ...OTHERS, ...MORE].every((id) => existsSync(path.join(TILES, id, 'manifest.json')));
const MIB = 1048576;
/** One decoded height tile in the cache: its samples and the entry's bookkeeping. */
const TILE_BYTES = HEIGHT_TILE_STORED * HEIGHT_TILE_STORED * 2 + 256;
const PYRAMID_TILES = 6 * ((4 ** (AWAY_RESIDENT_LEVEL + 1) - 1) / 3);
const PYRAMID_BYTES = PYRAMID_TILES * TILE_BYTES;
const MEMO_BYTES = AWAY_COLLISION_TILES * 65 * 65 * 5;
const SITE = { x: 0.48, y: -0.6, z: 0.64 };

let staged: DefLibrary;

/** A lander on `id`: the island's two holds, the body under one slot and the disc under the vessel's. */
async function land(tp: TerrainAuthority, id: string): Promise<[TerrainLoadResult, TerrainLoadResult]> {
  const body = await tp.loadBody(id, `body:${id}`);
  if (!body.ok) return [body, body];
  return [body, await tp.loadDisc(id, SITE, 1500, `vessel:${id}`)];
}
function leave(tp: TerrainAuthority, id: string): void {
  tp.release(`vessel:${id}`);
  tp.release(`body:${id}`);
}

describe.skipIf(!HAS_ALL)('the terrain budget: bounded, released, and refused with a result', () => {
  beforeAll(async () => {
    // The live library, data/defs by itself (the name is of the time the 32 bodies stood under data/staged).
    staged = await loadDefs(fsDefSource(path.join(REPO_ROOT, 'data', 'defs')));
  });

  it('landers on six bodies at the default budget, five released, landers on six others', async () => {
    const tp = await createTerrainProvider(staged, createFsTileSource(TILES), { preload: 'launchSystems' });
    const start = tp.diagnostics().cache;
    expect(start.budget).toBe(384 * MIB);
    const ground: Record<string, number> = {};
    const stable: Record<string, number> = {};
    for (const id of FIRST) {
      expect(await land(tp, id), id).toEqual([{ ok: true }, { ok: true }]);
      // the lander's ground: the collision surface on final data, inside the body's range
      expect(tp.residency(id, SITE).complete, id).toBe(true);
      ground[id] = tp.heightAt(id, SITE);
      stable[id] = tp.stableHeightAt(id, SITE, 100);
      const range = tp.elevationRange(id);
      expect(ground[id], id).toBeGreaterThanOrEqual(range.min);
      expect(ground[id], id).toBeLessThanOrEqual(range.max);
    }
    const six = tp.diagnostics();
    expect(tp.loadedBodies()).toEqual(['earth', 'moon', ...FIRST].sort());
    expect(six.cache.bytes + six.cache.charged).toBeLessThanOrEqual(six.cache.budget);
    // what a body with a lander costs: its pyramid, its collision memo and the tiles of its disc beyond the pyramid
    for (const id of FIRST) {
      const bytes = six.residency[id]!.bytes;
      const disc = bytes - PYRAMID_BYTES - MEMO_BYTES;
      expect(disc, id).toBeGreaterThanOrEqual(0);
      expect(disc % TILE_BYTES, id).toBe(0);
      expect(disc / TILE_BYTES, id).toBeLessThanOrEqual(32);
      expect(six.residency[id]!.holders, id).toEqual([`body:${id}`, `vessel:${id}`]);
    }
    expect(six.cache.charged).toBe(FIRST.length * MEMO_BYTES);
    const perBody = FIRST.map((id) => six.residency[id]!.bytes);
    if (process.env['SOLAR_SYSTEM_VERBOSE']) {
      console.log(
        `default budget ${(six.cache.budget / MIB).toFixed(0)} MiB; the Earth and the Moon ${(start.bytes / MIB).toFixed(1)} MiB; an away pyramid (level ${AWAY_RESIDENT_LEVEL}, ${PYRAMID_TILES} tiles) ${(PYRAMID_BYTES / MIB).toFixed(2)} MiB; ` +
          `a collision memo (${AWAY_COLLISION_TILES} tiles) ${(MEMO_BYTES / MIB).toFixed(2)} MiB; a body with a lander ${(Math.min(...perBody) / MIB).toFixed(2)} to ${(Math.max(...perBody) / MIB).toFixed(2)} MiB ` +
          `(${FIRST.map((id, k) => `${id} ${(perBody[k]! / MIB).toFixed(2)}`).join(', ')}); six landers ${((six.cache.bytes + six.cache.charged - start.bytes) / MIB).toFixed(1)} MiB, in use ${((six.cache.bytes + six.cache.charged) / MIB).toFixed(1)} MiB`,
      );
    }
    // five leave: everything of them is gone, the sixth is untouched
    for (const id of FIRST.slice(1)) leave(tp, id);
    const one = tp.diagnostics();
    expect(tp.loadedBodies()).toEqual(['earth', 'mars', 'moon']);
    for (const id of FIRST.slice(1)) {
      expect(one.residency[id], id).toEqual({ state: 'unloaded', holders: [], bytes: 0 });
      expect(tp.cachedTiles().some((k) => k.startsWith(`${staged.bodies[id]!.terrain!.tileset}/`)), id).toBe(false);
    }
    expect(one.cache.charged).toBe(MEMO_BYTES);
    expect(one.cache.bytes).toBe(start.bytes + one.residency['mars']!.bytes - MEMO_BYTES);
    expect(tp.heightAt('mars', SITE)).toBe(ground['mars']);
    // six others
    for (const id of OTHERS) {
      expect(await land(tp, id), id).toEqual([{ ok: true }, { ok: true }]);
      expect(tp.residency(id, SITE).complete, id).toBe(true);
    }
    const seven = tp.diagnostics();
    expect(tp.loadedBodies()).toEqual(['earth', 'moon', 'mars', ...OTHERS].sort());
    expect(seven.cache.bytes + seven.cache.charged).toBeLessThanOrEqual(seven.cache.budget);
    // and back: a body that was released answers the same bits when it is held again
    for (const id of OTHERS) leave(tp, id);
    for (const id of FIRST.slice(1)) {
      expect(await land(tp, id), id).toEqual([{ ok: true }, { ok: true }]);
      expect(tp.heightAt(id, SITE), id).toBe(ground[id]);
      expect(tp.stableHeightAt(id, SITE, 100), id).toBe(stable[id]);
    }
  }, 300_000);

  it('a load beyond the budget is a result the caller can act on, and changes nothing', async () => {
    const tp = await createTerrainProvider(staged, createFsTileSource(TILES), { preload: 'launchSystems' });
    const all = [...FIRST, ...OTHERS, ...MORE];
    const landed: string[] = [];
    let refused: { id: string; result: TerrainLoadResult } | null = null;
    for (const id of all) {
      const [body, disc] = await land(tp, id);
      if (body.ok && disc.ok) {
        landed.push(id);
        continue;
      }
      refused = { id, result: body.ok ? disc : body };
      if (body.ok) tp.release(`body:${id}`);
      break;
    }
    // the default budget holds the launch system and at least six more bodies with landers, and not all 25
    expect(landed.length).toBeGreaterThanOrEqual(6);
    expect(refused).not.toBeNull();
    const r = refused!.result;
    if (r.ok || r.reason !== 'overBudget') throw new Error(`expected an over-budget result, got ${JSON.stringify(r)}`);
    expect(r.bodyId).toBe(refused!.id);
    expect(r.budgetBytes).toBe(384 * MIB);
    expect(r.usedBytes + r.neededBytes - r.evictableBytes).toBeGreaterThan(r.budgetBytes);
    // what is held, and by whom: every body with a lander, the largest first
    expect(r.held.map((h) => h.bodyId).sort()).toEqual([...landed].sort());
    for (let k = 1; k < r.held.length; k++) expect(r.held[k - 1]!.bytes).toBeGreaterThanOrEqual(r.held[k]!.bytes);
    for (const h of r.held) expect(h.slots).toEqual([`body:${h.bodyId}`, `vessel:${h.bodyId}`]);
    // nothing changed: the refused body is not loaded and holds nothing, every lander still stands on final data
    expect(tp.bodyLoaded(refused!.id)).toBe(false);
    expect(tp.diagnostics().residency[refused!.id]).toEqual({ state: 'unloaded', holders: [], bytes: 0 });
    expect(tp.loadedBodies()).toEqual(['earth', 'moon', ...landed].sort());
    for (const id of landed) expect(tp.residency(id, SITE).complete, id).toBe(true);
    const cache = tp.diagnostics().cache;
    expect(cache.bytes + cache.charged).toBeLessThanOrEqual(cache.budget);
    // the v1 form of the same request rejects with the same numbers
    await expect(tp.ensureLoaded(refused!.id, SITE, 1500, `vessel:${refused!.id}`)).rejects.toBeInstanceOf(TileBudgetError);
    expect(tp.bodyLoaded(refused!.id)).toBe(false);
    // acting on the result: the slots of the largest held body released, and the refused body fits
    for (const slot of r.held[0]!.slots) tp.release(slot);
    expect(await land(tp, refused!.id)).toEqual([{ ok: true }, { ok: true }]);
    if (process.env['SOLAR_SYSTEM_VERBOSE']) console.log(`at the default budget: the launch system and ${landed.length} bodies with landers; body ${landed.length + 1} (${refused!.id}) refused: needed ${(r.neededBytes / MIB).toFixed(1)} MiB with ${(r.usedBytes / MIB).toFixed(1)} of ${(r.budgetBytes / MIB).toFixed(0)} MiB in use, ${(r.evictableBytes / MIB).toFixed(1)} evictable`);
  }, 300_000);

  it('an over-budget request leaves its slot holding what it held; bodies without a lander cost their pyramid alone', async () => {
    // two away bodies and no preloaded one, in a budget of one pyramid and a half
    const tp = await createTerrainProvider(staged, createFsTileSource(TILES), { bodies: ['mars', 'titan'], preload: [], cacheBytes: Math.round(1.5 * PYRAMID_BYTES) });
    expect(tp.loadedBodies()).toEqual([]);
    expect(await tp.loadBody('mars', 'body:a')).toEqual({ ok: true });
    expect(tp.diagnostics().residency['mars']).toEqual({ state: 'loaded', holders: ['body:a'], bytes: PYRAMID_BYTES });
    expect(tp.diagnostics().cache.charged).toBe(0);
    const stable = tp.stableHeightAt('mars', SITE, 100);
    // the same slot asks for the other body: refused, and it still holds the first
    const second = await tp.loadBody('titan', 'body:a');
    expect(second).toMatchObject({ ok: false, reason: 'overBudget', bodyId: 'titan', slot: 'body:a', neededBytes: PYRAMID_BYTES, usedBytes: PYRAMID_BYTES, evictableBytes: 0 });
    if (second.ok || second.reason !== 'overBudget') throw new Error('expected an over-budget result');
    expect(second.held).toEqual([{ bodyId: 'mars', bytes: PYRAMID_BYTES, slots: ['body:a'] }]);
    expect(tp.loadedBodies()).toEqual(['mars']);
    expect(tp.stableHeightAt('mars', SITE, 100)).toBe(stable);
    // a disc whose memo and tiles do not fit: refused the same way, the body stays, no memo was allocated
    const disc = await tp.loadDisc('mars', SITE, 1500, 'vessel:a');
    expect(disc).toMatchObject({ ok: false, reason: 'overBudget', bodyId: 'mars', slot: 'vessel:a' });
    expect(tp.diagnostics().collisionMemoBytes['mars']).toBe(0);
    expect(tp.diagnostics().residency['mars']!.holders).toEqual(['body:a']);
    // released, the other body fits
    tp.release('body:a');
    expect(tp.loadedBodies()).toEqual([]);
    expect(tp.diagnostics().cache.bytes).toBe(0);
    expect(await tp.loadBody('titan', 'body:a')).toEqual({ ok: true });
    expect(tp.loadedBodies()).toEqual(['titan']);
  }, 120_000);
});

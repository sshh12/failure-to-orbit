/**
 * LocalSession AND GROUND THAT IS NOT IN MEMORY (island-core, decision A; the lead's note of 2026-12-01). An
 * island holds the body of an away world while a member is within reach of its ground, and does not move
 * until that body is in; the session's clock is every island's and the far set's, so it is HELD with them:
 * `held`, and `terrainPending()` asks for what is needed. When the terrain authority REFUSES a body for its
 * byte budget the clock stays held and NOTHING IS LEFT TO AWAIT: the policy's promise settles at the refusal
 * and `terrainPending()` is null while the refusal stands (sim-minors N1). The session says so in the two ways
 * a session has, `terrainRefusal()` for a headless caller (asked after every `terrainPending()`, as the
 * pilot's runner does) and `time.limitedBy` (kind 'held', the authority's sentence) for a player; a step or
 * an advance asked of it does nothing. A launch whose pad cannot be loaded is refused with the same sentence.
 * Skipped without the baked tiles.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import { v3 } from '@/core/math/vec3';
import { utOfTick } from '@/sim/clock';
import { refusalText } from '@/sim/island';
import { createFlightNotice, NO_LINK } from '@/app/linkNotice';
import { createLocalSession, type LocalUniverseSession } from '@/session';
import { createFsTileSource } from '@/terrain/fsTileSource';
import { createTerrainProvider, type TerrainAuthority } from '@/terrain/provider';
import { loadLibraryOver, tilesRoot } from '../../../tools/sim/realWorld';
import { orbiter, TICK0 } from '../sim-island/helpers';
import { hasTiles } from '../sim-island/lazyGround';
import { inconsistencies } from './helpers';

const CAPSULE = 7;
const FIRST = 'mercury';
const SECOND = 'callisto';

describe.skipIf(!hasTiles(FIRST, SECOND))('a LocalSession whose second away body cannot be had', () => {
  let defs: DefLibrary;
  let pyramid: number;
  beforeAll(async () => {
    defs = await loadLibraryOver();
    // What one away body costs resident, measured: the budget of the test is 1.9 of it (one body and the disc under a craft; not two bodies).
    const scout = await createTerrainProvider(defs, createFsTileSource(tilesRoot), { bodies: [FIRST], preload: [] });
    expect(await scout.loadBody(FIRST, 'body:scout')).toEqual({ ok: true });
    pyramid = scout.diagnostics().residency[FIRST]!.bytes;
    expect(pyramid).toBeGreaterThan(0);
  });

  /** A craft 30 km above `bodyId`, moving slower than its circular speed: its conic meets the ground, so its island needs the body. */
  function low(bodyId: string): { r: [number, number, number]; v: [number, number, number] } {
    const body = defs.bodies[bodyId]!;
    const radius = body.radius + 30_000;
    return { r: [radius, 0, 0], v: [0, 0.6 * Math.sqrt(body.mu / radius), 0] };
  }

  async function scene(given?: TerrainAuthority): Promise<{ sim: LocalUniverseSession; terrain: TerrainAuthority }> {
    const terrain = given ?? (await createTerrainProvider(defs, createFsTileSource(tilesRoot), { bodies: [FIRST, SECOND], preload: [], cacheBytes: Math.round(1.9 * pyramid) }));
    const base = defs.scenarios['lunar-direct']!;
    const scenario: ScenarioDef = { ...base, id: 't-refused', name: 'refused', startUt: utOfTick(TICK0), start: { kind: 'state', bodyId: FIRST, ...low(FIRST) }, stagesAlreadyFired: CAPSULE, target: null, milestones: [] };
    const sim = createLocalSession({ ...defs, scenarios: { ...defs.scenarios, [scenario.id]: scenario } }, scenario.id, { terrain });
    await sim.ready;
    return { sim, terrain };
  }

  it('the first away body is held and loaded by the start; the clock runs', async () => {
    const { sim, terrain } = await scene();
    expect(terrain.loadedBodies()).toEqual([FIRST]);
    expect(sim.held).toBe(false);
    expect(sim.terrainRefusal()).toBeNull();
    const tick = sim.tick;
    for (let k = 0; k < 8; k++) {
      for (let p = sim.terrainPending(); p !== null && sim.terrainRefusal() === null; p = sim.terrainPending()) await p;
      sim.step();
    }
    expect(sim.tick).toBe(tick + 8);
    expect(sim.peek().time.limitedBy?.kind).not.toBe('held');
  }, 120_000);

  it('a second ship of the session within reach of the ground of another away body: the load is refused, the clock is held and says why in both ways, nothing moves, and nothing waits for ever', async () => {
    const { sim, terrain } = await scene();
    const body = defs.bodies[SECOND]!;
    const at = low(SECOND);
    const second = orbiter(defs, 'second', CAPSULE, body.mu, body.radius + 30_000);
    second.name = 'Second';
    second.r = { x: at.r[0], y: at.r[1], z: at.r[2] };
    second.v = { x: at.v[0], y: at.v[1], z: at.v[2] };
    sim.addVessel(second, SECOND);
    // The protocol of a headless caller: await what is pending, and ask for a refusal after every look (the
    // promise of a refused request SETTLES: it is not awaited for ever).
    let waited = 0;
    for (let p = sim.terrainPending(); p !== null && sim.terrainRefusal() === null && waited < 64; p = sim.terrainPending(), waited++) await p;
    expect(waited).toBeLessThan(64);
    const refusal = sim.terrainRefusal();
    expect(refusal).not.toBeNull();
    expect(refusal).toMatchObject({ reason: 'overBudget', bodyId: SECOND });
    expect(sim.held).toBe(true);
    // While the refusal stands nothing is pending: the clock is held, and the refusal is what a caller is told.
    expect(sim.terrainPending()).toBeNull();
    expect(sim.terrainRefusal()).toMatchObject({ reason: 'overBudget', bodyId: SECOND });
    expect(terrain.loadedBodies()).toEqual([FIRST]);
    // What the player is told: the time strip is limited by the hold, with the authority's sentence; no warp.
    const s = sim.peek();
    expect(s.time.limitedBy).toMatchObject({ kind: 'held', text: refusalText(refusal!) });
    expect(s.time.limitedBy!.text).toMatch(new RegExp(`^Terrain memory is full: ${SECOND} needs `));
    expect(s.warp.maxIndex).toBe(0);
    expect(s.warp.limitedBy).toBe(s.time.limitedBy!.text);
    expect(sim.commands.setWarpLevel(5).ok).toBe(false);
    // Nothing moves while it stands: a step, a rails advance and a frame of the real-time loop leave the tick, the hash and the directory as they are.
    const tick = sim.tick;
    const hash = sim.stateHash();
    for (let k = 0; k < 4; k++) sim.step();
    expect(sim.advanceRails(sim.ut + 600)).toBe(utOfTick(tick));
    sim.advance(1 / 60);
    expect(sim.tick).toBe(tick);
    expect(sim.stateHash()).toBe(hash);
    expect(sim.directory.liveTick()).toBe(tick);
    // The ship that needs the body is in view where it was put, and the directory is consistent.
    const shown = s.vessels.find((v) => v.id === 'second')!;
    expect(shown.bodyId).toBe(SECOND);
    expect(v3.dist(shown.r, second.r)).toBeLessThan(1);
    expect(inconsistencies(sim)).toEqual([]);
    // Room is made (the ship that needs the second body is given up): the refusal ends and the clock runs.
    sim.directory.remove('second', 'destroyed', true);
    sim.universeHost.settle();
    for (let p = sim.terrainPending(); p !== null && sim.terrainRefusal() === null; p = sim.terrainPending()) await p;
    expect(sim.terrainRefusal()).toBeNull();
    expect(sim.held).toBe(false);
    sim.step();
    expect(sim.tick).toBe(tick + 1);
  }, 120_000);

  it('ground whose reads fail: the pilot reads for as long as it lasts that the flight stands for it, and it goes on when the ground is in', async () => {
    let away = false;
    const files = createFsTileSource(tilesRoot);
    const source = { ...files, tile: (...a: Parameters<typeof files.tile>) => (away ? Promise.reject(new Error('failed on every mirror')) : files.tile(...a)) };
    const terrain = await createTerrainProvider(defs, source, { bodies: [FIRST, SECOND], preload: [] });
    const { sim } = await scene(terrain);
    away = true;
    const body = defs.bodies[SECOND]!;
    const at = low(SECOND);
    const second = orbiter(defs, 'second', CAPSULE, body.mu, body.radius + 30_000);
    second.r = { x: at.r[0], y: at.r[1], z: at.r[2] };
    second.v = { x: at.v[0], y: at.v[1], z: at.v[2] };
    sim.addVessel(second, SECOND);
    const tick = sim.tick;
    const notice = createFlightNotice();
    /** What the pilot reads in this many frames: each thing said, and in how many of them. */
    const frames = async (n: number): Promise<Record<string, number>> => {
      const said: Record<string, number> = {};
      for (let k = 0; k < n; k++) {
        sim.advance(1 / 60);
        sim.snapshot();
        const words = notice(sim, NO_LINK, null, 1 / 60) ?? '';
        said[words] = (said[words] ?? 0) + 1;
        await new Promise((resolve) => setImmediate(resolve));
      }
      return said;
    };
    await frames(180);
    expect(await frames(600)).toEqual({ 'WAITING FOR THE GROUND HERE TO LOAD': 600 });
    expect(sim.tick).toBe(tick);
    away = false;
    await expect.poll(() => frames(60), { timeout: 60_000 }).toEqual({ '': 60 });
    expect(sim.tick).toBeGreaterThan(tick);
  }, 120_000);
});

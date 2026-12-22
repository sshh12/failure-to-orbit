/**
 * NO QUERY OF A STEP OR OF A READ-OUT DEPENDS ON WHAT THE TERRAIN CACHE HOLDS (hand-off 1.5, invariant 12; the
 * lead's decision). A server and a replica, a journal replayed from a checkpoint, two processes with different
 * caches reach the same hash: the same flight is run on the real lunar terrain twice, once with every tile
 * about the track resident from the start and once with the pinned pyramid alone (the discs come as the
 * terrain regime of the island asks for them, and are awaited as a host does), and the island's hash is
 * compared at every control tick.
 */
import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { SimEvent } from '@/core/contracts/sim';
import type { TerrainProvider } from '@/core/contracts/terrain';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { createBodySystem } from '@/sim/bodies/bodySystem';
import { utOfTick } from '@/sim/clock';
import { dirFromLatLon } from '@/sim/frames/bodyFrames';
import { BodyFrames, createIsland, stableHeight, type Island } from '@/sim/island';
import { DEFAULT_UNIVERSE_RULES } from '@/core/contracts/net';
import { assembleVessel, seededCraftIds } from '@/sim/vessel';
import { createRealTerrain } from '../session/fixtures';
import { loadLibrary, TICK0, VEHICLE } from './helpers';
import { hasAllTiles } from './lazyGround';

const DEG = Math.PI / 180;

describe('the terrain cache decides nothing', () => {
  let defs: DefLibrary;
  beforeAll(async () => {
    defs = await loadLibrary();
  });

  it('no file under src/sim asks the terrain authority for a height outside the module of the terrain regime', () => {
    const root = path.resolve(__dirname, '../../../src/sim');
    const found: string[] = [];
    const walk = (dir: string): void => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const file = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(file);
        else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') && /\.heightAt\(/.test(fs.readFileSync(file, 'utf8'))) found.push(path.relative(root, file).replace(/\\/g, '/'));
      }
    };
    walk(root);
    expect(found).toEqual(['island/environment.ts']);
  });

  /** A crewed capsule over the mission's landing site: `above` metres over the stable surface, with the velocity `velocity(up, east, groundVelocity)` gives. */
  async function fly(resident: boolean, above: number, velocity: (up: Vec3, east: Vec3, ground: Vec3) => Vec3, ticks: number): Promise<{ hashes: string[]; events: SimEvent[]; island: Island; requests: number; incomplete: number[] }> {
    const terrain: TerrainProvider = await createRealTerrain(defs);
    const system = createBodySystem(defs);
    const frames = new BodyFrames(system, terrain);
    const dirFixed = dirFromLatLon(0.66 * DEG, 23.44 * DEG);
    if (resident) await terrain.loadDisc('moon', dirFixed, 30_000, 'test:resident');
    const up = quat.rotate(frames.orientAt('moon', utOfTick(TICK0)), dirFixed);
    const info = frames.info('moon');
    const r = v3.scale(up, info.radius + stableHeight(terrain, 'moon', dirFixed, 40) + above);
    const ground = v3.cross(info.spin, r);
    const east = v3.normalize(ground);
    const island = createIsland({ defs, system, terrain, rules: DEFAULT_UNIVERSE_RULES }, { id: 'r', tick: TICK0, bodyId: 'moon' });
    const vessel = assembleVessel(defs, VEHICLE, { stagesAlreadyFired: 7, craft: { craftId: 'alpha', joinedTick: TICK0, ids: seededCraftIds() } });
    vessel.r = r;
    vessel.v = velocity(up, east, ground);
    vessel.hold = null;
    vessel.surface = 'none';
    vessel.anchor = null;
    island.add(vessel, { pilot: 'p', attended: true });
    const hashes: string[] = [];
    const events: SimEvent[] = [];
    let requests = 0;
    const incomplete: number[] = [];
    for (let k = 0; k < ticks && island.members.length > 0; k++) {
      // The host's part: a step waits for the terrain the island asked for.
      const pending = island.terrainPending();
      if (pending) {
        requests++;
        await pending;
      }
      const report = island.step();
      if (report.incompleteTerrain) incomplete.push(k);
      for (const e of report.events) events.push(e);
      if (island.tick % 4 === 0) hashes.push(island.hash());
    }
    return { hashes, events, island, requests, incomplete };
  }

  it.skipIf(!hasAllTiles())('a descent from 3 km to the ground: the same hash at every control tick with every tile resident and with the pinned pyramid alone', async () => {
    const fall = (up: Vec3, _east: Vec3, ground: Vec3): Vec3 => v3.add(ground, v3.scale(up, -30));
    const all = await fly(true, 3000, fall, 9000);
    const pinned = await fly(false, 3000, fall, 9000);
    // It came down through the hand-over and met the ground (the discs of the regime were asked for and awaited).
    expect(pinned.requests).toBeGreaterThan(0);
    // Only the step in which the regime began ran before its disc was there (3 km up: nothing of the regime's surface is taken yet).
    expect(pinned.incomplete.length).toBeLessThanOrEqual(1);
    expect(pinned.incomplete.every((k) => k < 8)).toBe(true);
    expect(pinned.events.some((e) => e.type === 'touchdown' || e.type === 'partDestroyed')).toBe(true);
    expect(pinned.hashes.length).toBeGreaterThan(1000);
    expect(pinned.hashes.length).toBe(all.hashes.length);
    const first = pinned.hashes.findIndex((h, i) => h !== all.hashes[i]);
    expect(first, `first control tick at which the two differ: ${first}`).toBe(-1);
  }, 300_000);

  it.skipIf(!hasAllTiles())('a pass at orbital speed 2.3 km over the stable surface (inside the terrain proximity of the integration rule): the same hash at every control tick', async () => {
    const info = createBodySystem(defs).body('moon');
    const pass = (_up: Vec3, east: Vec3): Vec3 => v3.scale(east, Math.sqrt(info.mu / (info.radius + 2300)));
    const all = await fly(true, 2300, pass, 2400);
    const pinned = await fly(false, 2300, pass, 2400);
    expect(pinned.hashes).toHaveLength(600);
    const first = pinned.hashes.findIndex((h, i) => h !== all.hashes[i]);
    expect(first, `first control tick at which the two differ: ${first}`).toBe(-1);
    expect(pinned.island.member('alpha')).not.toBeNull();
  }, 300_000);
});

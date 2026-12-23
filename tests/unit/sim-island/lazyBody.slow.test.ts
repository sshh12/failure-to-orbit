/**
 * THE GROUND OF AN AWAY BODY (review 1 of solar-system-sim, findings 1 and 3; lead decisions A and A2; hand-off
 * 1.5, invariant 12 for every body). An unloaded body has no heights, only bounds: the island holds the body of
 * an away world while a member is within reach of its ground, does not move while that body is not in, and
 * answers everybody else from the top of the range. On the staged, Sun-rooted library and the baked tiles:
 *  - no file under src/sim takes a height of an unloaded body: the provider's queries are asked in one module,
 *    behind the vessel's `ground`, and the call sites of the old behaviour are what they are now (by name);
 *  - a descent and a low pass on a lazy body give the same hash at every control tick with the body resident
 *    from the start (and every tile about the track with it) and loaded on demand;
 *  - outside an island: a ship and a piece of debris on an impact course, about the body and from outside its
 *    sphere, have the same fate at the same instant both ways;
 *  - landers on six bodies over one provider at the default budget, five let go, then others: no throw, and
 *    where the budget ends the authority's refusal, an island that holds, and room made by letting one go;
 *  - Mars: a pass above the old 2 km trigger over ground that stands 3.5 km above the stable surface, and a pass
 *    over its highest ground above the old 25 km ceiling of the ground queries: both end in contact;
 *  - the regime's altitude from the bound, at Venus's number.
 * Skipped without the baked tiles.
 */
import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { DEFAULT_UNIVERSE_RULES } from '@/core/contracts/net';
import type { SimEvent } from '@/core/contracts/sim';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { createBodySystem, type BodySystem } from '@/sim/bodies/bodySystem';
import { utOfTick } from '@/sim/clock';
import { TERRAIN_QUERY_CEILING } from '@/sim/dynamics/contact';
import { BodyFrames, comStateOf, createIsland, FarSet, HAND_OVER_TO, IslandEnv, REGIME_GROUND_MARGIN, refusalText, regimeAltitude, TerrainPolicy, type Island } from '@/sim/island';
import { assembleVessel, createCraft, holdOnGround, seededCraftIds, structureOf, type Vessel } from '@/sim/vessel';
import { createPart, emptyVessel } from '@/sim/vessel/assemble';
import type { TerrainAuthority } from '@/terrain';
import { createRealTerrain, loadLibraryOver } from '../../../tools/sim/realWorld';
import { flatTerrain } from '../session/fixtures';
import { TICK0, VEHICLE } from './helpers';
import { hasTiles, lattice, passOver, summitOf, terrainOf } from './lazyGround';

const RULES = DEFAULT_UNIVERSE_RULES;
const CONTACT: readonly SimEvent['type'][] = ['touchdown', 'partDestroyed', 'explosion', 'crewLost', 'vesselRemoved'];
const SITE: Vec3 = v3.normalize({ x: 0.48, y: -0.6, z: 0.64 });

/** The crewed capsule of the mission vehicle as a free vessel at a state about a body. */
function capsule(defs: DefLibrary, craftId: string, r: Vec3, v: Vec3): Vessel {
  const vessel = assembleVessel(defs, VEHICLE, { stagesAlreadyFired: 7, craft: { craftId, joinedTick: TICK0, ids: seededCraftIds() } });
  vessel.r = v3.clone(r);
  vessel.v = v3.clone(v);
  vessel.hold = null;
  vessel.surface = 'none';
  vessel.anchor = null;
  return vessel;
}

/** A unit direction `distance` metres along the ground from `from` toward the tangent direction `along`, on a sphere of radius `radius`. */
function ahead(from: Vec3, along: Vec3, distance: number, radius: number): Vec3 {
  return v3.normalize(v3.addScaled(from, along, distance / radius));
}

/** The host's part of one step: the terrain the island asks for is awaited before it (the whole protocol). A refusal would hold the island for ever: it fails the test with the authority's sentence. */
async function stepAwaited(island: Island): Promise<ReturnType<Island['step']>> {
  for (;;) {
    for (let p = island.terrainPending(); p !== null; p = island.terrainPending()) await p;
    const refused = island.terrainRefusal();
    if (refused !== null) throw new Error(`stepAwaited: ${refusalText(refused)}`);
    const report = island.step();
    if (!report.held) return report;
  }
}

describe('no height of an unloaded body under src/sim', () => {
  const root = path.resolve(__dirname, '../../../src/sim');
  const files: { file: string; text: string }[] = [];
  const walk = (dir: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts')) files.push({ file: path.relative(root, file).replace(/\\/g, '/'), text: fs.readFileSync(file, 'utf8') });
    }
  };
  walk(root);
  const having = (pattern: RegExp): string[] => files.filter((f) => pattern.test(f.text)).map((f) => f.file).sort();
  const text = (file: string): string => files.find((f) => f.file === file)!.text;

  it('the provider is asked for a surface in one module, and for a load in one', () => {
    // The synchronous queries that throw on an unloaded body: only the environment asks them.
    expect(having(/\.(heightAt|stableHeightAt)\(|terrain\.normalAt\(/)).toEqual(['island/environment.ts']);
    expect(having(/terrain\.surfaceKind\(/)).toEqual(['island/environment.ts']);
    expect(having(/\.stableSurfaceBound\(/)).toEqual(['island/frames.ts']);
    // The loads and the release: only the terrain policy. The v1 form is asked by nobody.
    expect(having(/\.(loadBody|loadDisc)\(/)).toEqual(['island/terrainPolicy.ts']);
    expect(having(/terrain\.release\(/)).toEqual(['island/terrainPolicy.ts']);
    expect(having(/ensureLoaded/)).toEqual([]);
  });

  it('the call sites that took the number of an unloaded body for the ground, by name', () => {
    // IslandEnv.terrainHeight (the step's ground, the proximity rule, the radar read-out, the Reduced tier): the top of
    // the range for a vessel without its ground, before the first query of the provider.
    const env = text('island/environment.ts');
    const body = env.slice(env.indexOf('readonly terrainHeight ='), env.indexOf('readonly terrainNormal ='));
    expect(body.indexOf('if (!this.ground) return this.base!.top;')).toBeGreaterThan(0);
    expect(body.indexOf('if (!this.ground) return this.base!.top;')).toBeLessThan(body.indexOf('stableHeight('));
    expect(env).toMatch(/this\.ground = base\.home;/);
    // BodyFrames.coarseHeight (the conic events, the plan): the top of the range of an away body nobody holds for the caller.
    const frames = text('island/frames.ts');
    expect(frames).toMatch(/readonly coarseHeight = this\.surfaceFor\(null\);/);
    expect(frames).toMatch(/base\.home \|\| bodyId === groundBodyId \? this\.heldSurface\(bodyId, dirFixed\) : base\.top/);
    // The events of a conic: never searched in the call that makes it when the search would ask an away body.
    const rails = text('island/rails.ts');
    expect(rails).toMatch(/if \(frames\.asksGround\(bodyId, orbit, t\)\) return \{ ut: t, kind: 'terrain'/);
    expect(rails).not.toMatch(/coarseHeight/);
    expect(having(/computeRailsEvent\(/).filter((f) => !['island/rails.ts', 'island/conics.ts', 'island/far.ts', 'island/index.ts'].includes(f))).toEqual([]);
    // terrainWork (the radar altitude that decides the regime and the disc request): only for a member that has its ground.
    const ground = text('island/ground.ts');
    const work = ground.slice(ground.indexOf('export function terrainWork('), ground.indexOf('/** Body-fixed direction of where a member is heading'));
    expect(work).toMatch(/const grounded = base\.home \|\| memberHasGround\(island, rec, ut\);/);
    expect(work).toMatch(/if \(grounded && alt < /);
    expect(work.match(/stableHeight\(/g)).toHaveLength(1);
    // The gates: the island moves only with the ground it needs.
    expect(having(/if \(!groundReady\(island\)\) \{/)).toEqual(['island/advance.ts', 'island/step.ts']);
    // The stable surface is named in these modules and no other (each behind `ground`, `grounded` or a held body).
    expect(having(/\bstableHeight\(/)).toEqual(['island/environment.ts', 'island/frames.ts', 'island/ground.ts', 'island/start.ts']);
    expect(text('island/start.ts')).toMatch(/base\.home && terrain\.bodyLoaded\(id\) \? stableHeight\(terrain, id, dir, IMPACT_PREDICTION_LAMBDA\) : base\.top/);
    // The ceiling of the ground queries is the body's.
    expect(having(/groundCeiling/).filter((f) => f.startsWith('dynamics/') || f.startsWith('vessel/'))).toEqual(['dynamics/contact.ts', 'dynamics/reduced.ts', 'vessel/facade.ts']);
    expect(text('vessel/facade.ts')).not.toMatch(/boundingRadius < 25000/);
  });
});

describe.skipIf(!hasTiles('iapetus'))('a lazy body: the same state, the same step, whatever is resident', () => {
  let defs: DefLibrary;
  let system: BodySystem;
  let stable: number;
  beforeAll(async () => {
    defs = await loadLibraryOver();
    system = createBodySystem(defs);
    stable = (await terrainOf(defs, 'iapetus', false)).stableHeightAt('iapetus', SITE, 40);
  });

  /** A capsule `above` metres over the stable surface at the site, with the velocity `velocity(up, east, ground)` gives; `lazy`: the body is loaded when the island asks, else it and every tile about the track are resident. */
  async function fly(lazy: boolean, above: number, velocity: (up: Vec3, east: Vec3, ground: Vec3) => Vec3, ticks: number): Promise<{ hashes: string[]; events: SimEvent[]; terrain: TerrainAuthority; island: Island; waited: number; loadedAtStart: boolean }> {
    const terrain = await terrainOf(defs, 'iapetus', lazy);
    if (!lazy) await terrain.loadDisc('iapetus', SITE, 30_000, 'test:resident');
    const loadedAtStart = terrain.bodyLoaded('iapetus');
    const info = system.body('iapetus');
    const up = quat.rotate(system.orientation('iapetus', utOfTick(TICK0)), SITE);
    const r = v3.scale(up, info.radius + stable + above);
    const ground = v3.cross(info.spin, r);
    const east = v3.normalize(ground);
    const island = createIsland({ defs, system, terrain, rules: RULES }, { id: 'r', tick: TICK0, bodyId: 'iapetus' });
    island.add(capsule(defs, 'alpha', r, velocity(up, east, ground)), { pilot: 'p', attended: true });
    const hashes: string[] = [];
    const events: SimEvent[] = [];
    let waited = 0;
    for (let k = 0; k < ticks && island.members.length > 0; k++) {
      if (island.terrainPending() !== null) waited++;
      const report = await stepAwaited(island);
      for (const e of report.events) events.push(e);
      if (island.tick % 4 === 0) hashes.push(island.hash());
    }
    return { hashes, events, terrain, island, waited, loadedAtStart };
  }

  it('a descent from 3 km to the ground: the same hash at every control tick resident and on demand', async () => {
    const fall = (up: Vec3, _east: Vec3, ground: Vec3): Vec3 => v3.add(ground, v3.scale(up, -30));
    const resident = await fly(false, 3000, fall, 12_000);
    const lazy = await fly(true, 3000, fall, 12_000);
    expect(lazy.loadedAtStart).toBe(false);
    expect(resident.loadedAtStart).toBe(true);
    // It was created within reach of the ground: the body was asked for, and awaited, before its first step.
    expect(lazy.waited).toBeGreaterThan(0);
    expect(lazy.events.some((e) => e.type === 'touchdown' || e.type === 'partDestroyed')).toBe(true);
    expect(lazy.hashes.length).toBeGreaterThan(1000);
    expect(lazy.hashes.length).toBe(resident.hashes.length);
    const first = lazy.hashes.findIndex((h, i) => h !== resident.hashes[i]);
    expect(first, `first control tick at which the two differ: ${first}`).toBe(-1);
    expect(lazy.events.filter((e) => CONTACT.includes(e.type)).map((e) => `${e.type}@${e.ut}`)).toEqual(resident.events.filter((e) => CONTACT.includes(e.type)).map((e) => `${e.type}@${e.ut}`));
  }, 600_000);

  it('a pass at orbital speed 2.3 km over the stable surface: the same hash at every control tick, and the body is let go when the island ends', async () => {
    const info = system.body('iapetus');
    const pass = (_up: Vec3, east: Vec3): Vec3 => v3.scale(east, Math.sqrt(info.mu / (info.radius + stable + 2300)));
    const resident = await fly(false, 2300, pass, 2400);
    const lazy = await fly(true, 2300, pass, 2400);
    expect(lazy.hashes).toHaveLength(600);
    const first = lazy.hashes.findIndex((h, i) => h !== resident.hashes[i]);
    expect(first, `first control tick at which the two differ: ${first}`).toBe(-1);
    expect(lazy.island.member('alpha')).not.toBeNull();
    // The island holds the body under its own slot (its policy's name, then 'body:<island>'), and nothing of it stays when the island is let go.
    expect(lazy.terrain.holdings().map((h) => [h.bodyId, h.slots.some((s) => /^policy-[0-9]+\/body:r$/.test(s))])).toEqual([['iapetus', true]]);
    lazy.island.dispose();
    expect(lazy.terrain.bodyLoaded('iapetus')).toBe(false);
    expect(lazy.terrain.holdings()).toEqual([]);
  }, 600_000);

  it('a member whose path stays above the ground gate asks nothing of the body, loaded or not, and is answered from the top of its range', async () => {
    const terrain = await terrainOf(defs, 'iapetus', true);
    const info = system.body('iapetus');
    const top = terrain.elevationRange('iapetus').max;
    const r0 = info.radius + top + 4000;
    const island = createIsland({ defs, system, terrain, rules: RULES }, { id: 'high', tick: TICK0, bodyId: 'iapetus' });
    island.add(capsule(defs, 'alpha', { x: r0, y: 0, z: 0 }, { x: 0, y: Math.sqrt(info.mu / r0), z: 0 }), { pilot: 'p', attended: true });
    for (let k = 0; k < 480; k++) {
      expect(island.terrainPending()).toBeNull();
      expect(island.step().held).toBe(false);
    }
    expect(terrain.bodyLoaded('iapetus')).toBe(false);
    expect(terrain.diagnostics().unloadedQueries['iapetus'] ?? 0).toBe(0);
    expect(island.hasGround('alpha')).toBe(false);
    // Its read-out: the height over the top of the range, a bound that needs no data (never the datum).
    const env = island.environmentOf('alpha')!;
    expect(env.terrainHeight({ x: 1, y: 0, z: 0 }, 100)).toBe(top);
    const before = island.hash();
    // Somebody else loads the body: nothing this island answers changes.
    expect((await terrain.loadBody('iapetus', 'test:other')).ok).toBe(true);
    expect(island.environmentOf('alpha')!.terrainHeight({ x: 1, y: 0, z: 0 }, 100)).toBe(top);
    expect(island.hash()).toBe(before);
  }, 120_000);

  /** One part as a vessel of its own (debris: nobody can command it). */
  function fragment(id: string, r: Vec3, v: Vec3): Vessel {
    const def = defs.parts['meridian-interstage-2']!;
    const piece = emptyVessel(id, def.name, createCraft(defs.vehicles[VEHICLE]!, { craftId: id }));
    piece.parts.push(createPart(def.id, def, 'debris'));
    piece.r = v3.clone(r);
    piece.v = v3.clone(v);
    structureOf(piece);
    return piece;
  }

  it('outside an island: a ship and a piece of debris on an impact course, about the body and from outside its sphere, meet the same fate at the same instant resident and on demand', async () => {
    const summit = summitOf(await terrainOf(defs, 'iapetus', false), 'iapetus');
    const info = system.body('iapetus');
    // Two conics about the body whose periapsis lies 50 km under the datum, 236 km up at the start; and one that comes in
    // from outside the sphere of influence (given about the planet, a little outside the sphere's edge).
    const near = passOver(system, 'iapetus', summit.dir, -50_000, 500, 236_000, TICK0);
    const later = passOver(system, 'iapetus', SITE, -50_000, 520, 300_000, TICK0);
    const outer = passOver(system, 'iapetus', summit.dir, -50_000, 700, 1.05 * info.soiRadius! - info.radius, TICK0);
    const moon = system.stateRelParent('iapetus', utOfTick(TICK0));
    const run = async (lazy: boolean): Promise<{ fates: string[]; crossings: string[]; waited: number; terrain: TerrainAuthority }> => {
      const terrain = await terrainOf(defs, 'iapetus', lazy);
      const fates: string[] = [];
      const crossings: string[] = [];
      const far = new FarSet(new BodyFrames(system, terrain), {
        event: (e) => {
          if (e.type === 'soiChange') crossings.push(`${e.vesselId}@${e.ut}`);
        },
        removed: (o, reason, ut) => void fates.push(`${o.vessel.id} ${reason} @${ut}`),
      });
      const from = { bornTick: TICK0, revision: 0, orbit: null, railsEvent: null };
      far.add(capsule(defs, 'ship', near.r, near.v), 'iapetus', TICK0, { ...from, order: 0 });
      far.add(fragment('piece', later.r, later.v), 'iapetus', TICK0, { ...from, order: 1 });
      far.add(fragment('comet', v3.add(outer.r, moon.r), v3.add(outer.v, moon.v)), info.parentId!, TICK0, { ...from, order: 2 });
      let waited = 0;
      const end = TICK0 + Math.ceil((outer.periapsisUt - utOfTick(TICK0)) * 120) + 120 * 600;
      // The host's part: the clock does not move while the set waits for a body; else it advances, here an hour at a time.
      for (let tick = TICK0; tick < end && fates.length < 3; ) {
        while (far.terrainHeld()) {
          waited++;
          await far.policy.pending();
        }
        tick = Math.min(end, tick + 120 * 3600);
        far.advanceTo(tick);
      }
      while (far.terrainHeld()) await far.policy.pending();
      far.advanceTo(end);
      far.compact();
      return { fates, crossings, waited, terrain };
    };
    const lazy = await run(true);
    const resident = await run(false);
    // All three met the ground: at their own instants, though the clock went an hour at a time.
    expect(lazy.fates.map((f) => f.split(' ').slice(0, 2).join(' ')).sort()).toEqual(['comet impact', 'piece impact', 'ship impact']);
    expect(lazy.crossings).toHaveLength(1);
    expect(lazy.waited).toBeGreaterThan(0);
    expect(lazy.fates).toEqual(resident.fates);
    expect(lazy.crossings).toEqual(resident.crossings);
    // Nothing is left to hold the body.
    expect(lazy.terrain.bodyLoaded('iapetus')).toBe(false);
  }, 600_000);
});

const FIRST = ['mars', 'phobos', 'ganymede', 'titan', 'iapetus', 'mercury'];
const OTHERS = ['venus', 'io', 'callisto', 'triton', 'pluto', 'ceres'];
const MORE = ['europa', 'rhea', 'charon', 'mimas'];

describe.skipIf(!hasTiles('earth', 'moon', ...FIRST, ...OTHERS, ...MORE))('memory is released, and a load over the budget is a refusal', () => {
  it('landers on six bodies over one provider at the default budget, five let go, six others, then more until the budget ends: no throw, a refusal, an island that holds, and room made by letting one go', async () => {
    const defs = await loadLibraryOver();
    const system = createBodySystem(defs);
    const terrain = await createRealTerrain(defs);
    const policy = new TerrainPolicy(terrain);
    const deps = { defs, system, terrain, rules: RULES, policy };
    const islands = new Map<string, Island>();
    /** A craft standing on the ground of `bodyId` in an island of its own (where the ground is, is read in a provider of the test's own). */
    const land = async (bodyId: string): Promise<Island> => {
      const scout = await terrainOf(defs, bodyId, false);
      await scout.loadDisc(bodyId, SITE, 200, 'test:site');
      const info = system.body(bodyId);
      const up = quat.rotate(system.orientation(bodyId, utOfTick(TICK0)), SITE);
      const r = v3.scale(up, info.radius + scout.heightAt(bodyId, SITE) + 3);
      const vessel = capsule(defs, `lander-${bodyId}`, r, v3.cross(info.spin, r));
      holdOnGround(vessel, new BodyFrames(system, scout).aim(new IslandEnv(scout, null), bodyId, r, utOfTick(TICK0)));
      const island = createIsland(deps, { id: bodyId, tick: TICK0, bodyId });
      island.add(vessel);
      islands.set(bodyId, island);
      return island;
    };
    /**
     * Eight steps by the protocol; false as soon as the authority refuses something the island waits for. The
     * refusal is asked for after EVERY `terrainPending()`: the promise settles at a refusal as at any other
     * answer, and nothing is pending after it (review 2, N1).
     */
    const settle = async (island: Island): Promise<boolean> => {
      for (let k = 0; k < 8; ) {
        for (;;) {
          const p = island.terrainPending();
          if (island.terrainRefusal() !== null) return false;
          if (p === null) break;
          await p;
        }
        if (!island.step().held) k++;
      }
      return true;
    };
    const held = (): string[] => terrain.holdings().map((h) => h.bodyId).sort();

    for (const id of FIRST) expect(await settle(await land(id)), id).toBe(true);
    expect(held()).toEqual([...FIRST].sort());
    // Each is held by its island's body slot and by the disc under its lander, under the policy's own name.
    for (const h of terrain.holdings()) expect(h.slots).toEqual([policy.providerSlot(`body:${h.bodyId}`), policy.providerSlot(`vessel:lander-${h.bodyId}`)]);
    const used = terrain.diagnostics().cache;
    expect(used.bytes + used.charged).toBeLessThanOrEqual(used.budget);
    // Five are let go: everything of them is given back.
    for (const id of FIRST.slice(0, 5)) islands.get(id)!.dispose();
    expect(held()).toEqual(['mercury']);
    expect(terrain.loadedBodies()).toEqual(['earth', 'mercury', 'moon']);
    for (const id of OTHERS) expect(await settle(await land(id)), id).toBe(true);
    expect(held()).toEqual(['mercury', ...OTHERS].sort());
    // More, until the budget truly ends: the first that does not fit is refused, by a result.
    let refusedAt: string | null = null;
    for (const id of MORE) {
      if (await settle(await land(id))) continue;
      refusedAt = id;
      break;
    }
    expect(refusedAt).not.toBeNull();
    const stuck = islands.get(refusedAt!)!;
    const refusal = stuck.terrainRefusal()!;
    expect(refusal.reason).toBe('overBudget');
    expect(refusal.bodyId).toBe(refusedAt);
    expect(refusal.neededBytes).toBeGreaterThan(0);
    expect(refusal.usedBytes + refusal.neededBytes).toBeGreaterThan(refusal.budgetBytes);
    expect(refusal.held.map((h) => h.bodyId)).toContain('mercury');
    expect(refusalText(refusal)).toMatch(new RegExp(`^Terrain memory is full: ${refusedAt} needs `));
    console.info(`the budget ends at ${refusedAt}, with ${refusal.held.length} away bodies held: ${refusalText(refusal)}`);
    // The island holds: a step asked of it does nothing, says so, and throws nothing. Nobody waits on the refusal:
    // the promise settled at it, nothing is pending, and the refusal stands for whoever asks.
    const tick = stuck.tick;
    const before = stuck.hash();
    for (let k = 0; k < 4; k++) expect(stuck.step().held).toBe(true);
    expect(stuck.advanceTo(tick + 600).held).toBe(true);
    expect(stuck.tick).toBe(tick);
    expect(stuck.hash()).toBe(before);
    expect(stuck.terrainHeld()).toBe(true);
    expect(stuck.terrainPending()).toBeNull();
    expect(stuck.terrainRefusal()).toMatchObject({ reason: 'overBudget', bodyId: refusedAt });
    // The others go on meanwhile.
    expect(islands.get('mercury')!.step().held).toBe(false);
    // Room is made by letting one go: the refused request is asked again and comes in, and the island moves.
    islands.get('venus')!.dispose();
    expect(await settle(stuck)).toBe(true);
    expect(stuck.terrainRefusal()).toBeNull();
    expect(stuck.tick).toBeGreaterThan(tick);
    expect(held()).toContain(refusedAt);
    expect(held()).not.toContain('venus');
  }, 600_000);
});

describe.skipIf(!hasTiles('mars'))('Mars: ground that stands far above the stable surface, and above 25 km', () => {
  let defs: DefLibrary;
  let system: BodySystem;
  let scout: TerrainAuthority;
  beforeAll(async () => {
    defs = await loadLibraryOver();
    system = createBodySystem(defs);
    scout = await terrainOf(defs, 'mars', false);
  });

  /** A capsule flying level over the ground toward `target` from `distance` metres off along `along`, `altitude` metres above the datum, at `speed` over the ground; flown until it is gone. */
  async function flyAt(target: Vec3, along: Vec3, distance: number, altitude: number, speed: number, ticks: number): Promise<{ events: SimEvent[]; lowestOverStable: number; altitudeAtContact: number; requests: number; waitedMs: number; regimeFrom: number }> {
    const terrain = await terrainOf(defs, 'mars', true);
    const info = system.body('mars');
    const q = system.orientation('mars', utOfTick(TICK0));
    const startDir = ahead(target, along, -distance, info.radius);
    const up = quat.rotate(q, startDir);
    const r = v3.scale(up, info.radius + altitude);
    const toward = v3.normalize(v3.reject(quat.rotate(q, along), up));
    const island = createIsland({ defs, system, terrain, rules: RULES }, { id: 'mars', tick: TICK0, bodyId: 'mars' });
    island.add(capsule(defs, 'alpha', r, v3.addScaled(v3.cross(info.spin, r), toward, speed)), { pilot: 'p', attended: true });
    const events: SimEvent[] = [];
    let lowestOverStable = Infinity;
    let altitudeAtContact = NaN;
    let requests = 0;
    let waitedMs = 0;
    for (let k = 0; k < ticks && island.members.length > 0; k++) {
      const m = island.member('alpha')!;
      const at = comStateOf(m.vessel).r;
      const here = v3.len(at) - info.radius;
      if (island.tick % 4 === 0) lowestOverStable = Math.min(lowestOverStable, here - scout.stableHeightAt('mars', quat.rotateInv(system.orientation('mars', island.ut), v3.normalize(at)), 0));
      if (island.terrainPending() !== null) {
        requests++;
        const t0 = performance.now();
        for (let p = island.terrainPending(); p !== null; p = island.terrainPending()) await p;
        waitedMs += performance.now() - t0;
      }
      const report = island.step();
      if (report.held) continue;
      for (const e of report.events) events.push(e);
      if (Number.isNaN(altitudeAtContact) && report.events.some((e) => CONTACT.includes(e.type))) altitudeAtContact = here;
    }
    const regimeFrom = regimeAltitude(new BodyFrames(system, scout).base('mars'), RULES.terrain.requestRadarAltitude, 100);
    return { events, lowestOverStable, altitudeAtContact, requests, waitedMs, regimeFrom };
  }

  /** The first approach (of eight directions, from the nearest of the distances) from which a level flight at `altitude` starts `clear` metres above the real ground. */
  async function approach(target: Vec3, distances: readonly number[], altitude: number, clear: number): Promise<{ along: Vec3; distance: number }> {
    await scout.loadDisc('mars', target, distances[distances.length - 1]! + 2000, 'test:approach');
    const east = v3.normalize(v3.cross({ x: 0, y: 0, z: 1 }, target));
    const north = v3.cross(target, east);
    for (const distance of distances) {
      for (let k = 0; k < 8; k++) {
        const along = v3.add(v3.scale(east, Math.cos((k * Math.PI) / 4)), v3.scale(north, Math.sin((k * Math.PI) / 4)));
        const start = ahead(target, along, -distance, system.body('mars').radius);
        if (scout.heightAt('mars', start, 8) < altitude - clear) return { along, distance };
      }
    }
    throw new Error('no clear approach');
  }

  it('a pass more than 2 km above the stable surface, over ground that stands 3.5 km above it (the witness of the proof record), ends in contact', async () => {
    // tools/bodies/sources/terrain-bounds.json, mars, resident level 2: the level-5 data stands 3,500.46 m above the stable surface here.
    const witness = v3.normalize({ x: 0.23211057653047107, y: 0.8244768966667182, z: -0.5161032136361 });
    await scout.loadDisc('mars', witness, 4000, 'test:witness');
    const stable = scout.stableHeightAt('mars', witness, 0);
    const real = scout.heightAt('mars', witness, 8);
    expect(real - stable).toBeGreaterThan(3300);
    expect(scout.stableSurfaceBound('mars', 0)!).toBeGreaterThanOrEqual(real - stable);
    const altitude = stable + 3000;
    const from = await approach(witness, [1500], altitude, 400);
    const flight = await flyAt(witness, from.along, from.distance, altitude, 150, 2400);
    // The regime on Mars begins where its real ground needs it: (bound + margin) / the share under which the regime's surface is the whole answer.
    expect(flight.regimeFrom).toBeCloseTo((scout.stableSurfaceBound('mars', 100)! + REGIME_GROUND_MARGIN) / HAND_OVER_TO, 6);
    expect(flight.regimeFrom).toBeGreaterThan(8000);
    // It met the ground, and never came within the old hand-over (0.9 x 2 km above the stable surface): on the old trigger
    // every query of this flight was answered from the stable surface, 3 km below it.
    expect(flight.events.some((e) => e.type === 'partDestroyed' || e.type === 'touchdown')).toBe(true);
    expect(flight.lowestOverStable).toBeGreaterThan(0.9 * RULES.terrain.requestRadarAltitude);
    console.info(`mars, the witness pass: regime from ${flight.regimeFrom.toFixed(0)} m; ${flight.requests} awaited requests in ${flight.waitedMs.toFixed(1)} ms over 1.5 km of ground at 150 m/s`);
  }, 600_000);

  it('a pass over the highest ground of Mars, above the old 25 km ceiling of the ground queries and below the top of its range, ends in contact', async () => {
    const summit = summitOf(scout, 'mars');
    await scout.loadDisc('mars', summit.dir, 40_000, 'test:summit');
    // The highest real ground about the summit of the stable surface.
    const east = v3.normalize(v3.cross({ x: 0, y: 0, z: 1 }, summit.dir));
    const north = v3.cross(summit.dir, east);
    let peak = { dir: summit.dir, height: scout.heightAt('mars', summit.dir, 8) };
    for (let i = -40; i <= 40; i++) {
      for (let j = -40; j <= 40; j++) {
        const dir = v3.normalize(v3.add(summit.dir, v3.add(v3.scale(east, (i * 750) / system.body('mars').radius), v3.scale(north, (j * 750) / system.body('mars').radius))));
        const height = scout.heightAt('mars', dir, 8);
        if (height > peak.height) peak = { dir, height };
      }
    }
    const top = scout.elevationRange('mars').max;
    const bounding = structureOf(capsule(defs, 'probe', { x: 1, y: 0, z: 0 }, v3.zero())).boundingRadius;
    // The ground of Mars stands above the old ceiling, and under the proven top.
    expect(peak.height).toBeGreaterThan(TERRAIN_QUERY_CEILING + 300);
    expect(peak.height).toBeLessThanOrEqual(top);
    const altitude = peak.height - 120;
    // Six seconds of level flight to the peak, from where the ground stands clear of the path.
    const from = await approach(peak.dir, [1200, 2500, 5000], altitude, 150);
    const flight = await flyAt(peak.dir, from.along, from.distance, altitude, from.distance / 6, 2400);
    expect(flight.events.some((e) => e.type === 'partDestroyed' || e.type === 'touchdown')).toBe(true);
    // Where it met the ground no ground was asked for before: the whole craft was above 25 km.
    expect(flight.altitudeAtContact - bounding).toBeGreaterThan(TERRAIN_QUERY_CEILING);
    expect(new BodyFrames(system, scout).base('mars').groundCeiling).toBeGreaterThan(top);
    expect(new BodyFrames(system, scout).base('moon').groundCeiling).toBe(TERRAIN_QUERY_CEILING);
    expect(new BodyFrames(system, scout).base('earth').groundCeiling).toBe(TERRAIN_QUERY_CEILING);
  }, 600_000);
});

describe('the regime begins where the real ground needs it', () => {
  it("at Venus's number: (bound + margin) / the share under which the regime's own surface is the whole answer; the rules' altitude where nothing is proven", async () => {
    const defs = await loadLibraryOver();
    const system = createBodySystem(defs);
    // The proven bound of Venus at resident level 2 (tools/bodies/sources/terrain-bounds.json); the home bodies answer null.
    const frames = new BodyFrames(system, flatTerrain(defs), { stableSurfaceBound: (bodyId) => (bodyId === 'venus' ? 10_946.7 : bodyId === 'mimas' ? 526.02 : null) });
    const H = RULES.terrain.requestRadarAltitude;
    expect(regimeAltitude(frames.base('venus'), H, 100)).toBeCloseTo((10_946.7 + 100) / 0.65, 9);
    expect(regimeAltitude(frames.base('venus'), H, 100)).toBeGreaterThan(16_990);
    // A bound the rules' altitude already covers changes nothing.
    expect(regimeAltitude(frames.base('mimas'), H, 100)).toBe(H);
    // Nothing proven: the rules' altitude, exactly, and the body is not asked again.
    expect(regimeAltitude(frames.base('moon'), H, 100)).toBe(H);
    expect(frames.base('moon').aboveStable).toBeNull();
    expect(regimeAltitude(frames.base('earth'), H, 100)).toBe(H);
    // What that is in the environment of a member: ground that stands at the bound above the stable surface is the whole
    // answer of a query made from just above it, where the rules' trigger alone still answered the stable surface.
    const fine = 10_900;
    const terrain = Object.assign(Object.create(flatTerrain(defs)) as ReturnType<typeof flatTerrain>, { heightAt: (): number => fine, stableHeightAt: (): number => 0 });
    const ask = (bound: number | null): number => {
      const env = new BodyFrames(system, terrain, { stableSurfaceBound: () => bound }).aim(new IslandEnv(terrain, H), 'venus', { x: system.body('venus').radius + fine + 50, y: 0, z: 0 }, utOfTick(TICK0));
      env.ground = true;
      return env.terrainHeight({ x: 1, y: 0, z: 0 }, 100);
    };
    expect(ask(10_946.7)).toBe(fine);
    expect(ask(null)).toBe(0);
  });
});

/**
 * THE SLOTS OF AN AWAY BODY (review 2 of solar-system-sim, findings N1, N2, N3; docs/handoff/island-core.md
 * 0.4): what a session holds of the terrain authority, when it lets go of it, what it does when it is refused,
 * and that what it holds is its own. The reviewer's probes at the level of the session, on the staged library
 * and the baked tiles:
 *  - T11 (N1): over a budget one body short, a session arriving within reach of a second body is refused with
 *    the authority's sentence, and NOTHING HANGS: whoever awaits `terrainPending()` returns, the clock is held
 *    and says why, and when the other holder lets go the session's next call brings the body in;
 *  - T4 (N2): a ship that has left its impact course for a 93 km orbit holds nothing 60 s later;
 *  - T12b (N2): about Saturn, a plan whose impact marker changes between two moons twenty times loads
 *    neither (the hint holds no body), and nothing is asked of a body that is not held;
 *  - T5 (N3): two sessions landed on one body over ONE provider; one leaves, and the other steps on, in the
 *    states of a session that was alone.
 * Skipped without the baked tiles.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import type { TileSource } from '@/core/contracts/terrain';
import { v3, type Vec3 } from '@/core/math/vec3';
import { awaitSessionTerrain } from '@/pilot';
import { createBodySystem, type BodySystem } from '@/sim/bodies/bodySystem';
import { utOfTick } from '@/sim/clock';
import { refusalText } from '@/sim/island';
import type { TerrainAuthority } from '@/terrain';
import { createRealTerrain, loadLibraryOver, type DiagnosedSession } from '../../../tools/sim/realWorld';
import { TICK0 } from '../sim-island/helpers';
import { hasTiles, passOver } from '../sim-island/lazyGround';
import { controls, makeSim } from './fixtures';

/** The ascent stage and the capsule of the mission vehicle, the ascent engine lit. */
const CAPSULE = 7;
const SITE: Vec3 = v3.normalize({ x: 0.48, y: -0.6, z: 0.64 });
const TPS = 120;

let defs: DefLibrary;
let system: BodySystem;
beforeAll(async () => {
  defs = await loadLibraryOver();
  system = createBodySystem(defs);
});

/** The capsule of the mission vehicle at a state about a body, as a scenario. */
function stateScenario(id: string, bodyId: string, r: Vec3, v: Vec3, attitude?: 'prograde'): ScenarioDef {
  return { ...defs.scenarios['lunar-direct']!, id, name: id, startUt: utOfTick(TICK0), start: { kind: 'state', bodyId, r: [r.x, r.y, r.z], v: [v.x, v.y, v.z], ...(attitude ? { attitude } : {}) }, stagesAlreadyFired: CAPSULE, target: null, milestones: [] };
}

/** A circular orbit `altitude` metres above the reference radius of a body. */
function circular(bodyId: string, altitude: number): { r: Vec3; v: Vec3 } {
  const info = system.body(bodyId);
  const radius = info.radius + altitude;
  return { r: { x: radius, y: 0, z: 0 }, v: { x: 0, y: Math.sqrt(info.mu / radius), z: 0 } };
}

/**
 * A state about the PARENT of `moonId`, a little outside the moon's sphere of influence at `tick`, on a path
 * into it whose periapsis lies 50 km under the moon's datum (flown through at `speed` there): the plan from it
 * leaves the parent's patch at the moon's sphere and ends on the moon.
 */
function into(moonId: string, speed: number, tick: number): { bodyId: string; r: Vec3; v: Vec3 } {
  const info = system.body(moonId);
  const pass = passOver(system, moonId, SITE, -50_000, speed, 1.05 * info.soiRadius! - info.radius, tick);
  const moon = system.stateRelParent(moonId, utOfTick(tick));
  return { bodyId: info.parentId!, r: v3.add(pass.r, moon.r), v: v3.add(pass.v, moon.v) };
}

/** What the session holds of the provider: the lazily served bodies in memory, by id. */
const heldBodies = (terrain: TerrainAuthority): string[] => terrain.holdings().map((h) => h.bodyId).sort();

/** The first impact marker of the current plan: the body it is on, or null. */
function impactBody(sim: DiagnosedSession): string | null {
  for (const p of sim.peek().patches.current) if (p.markers.some((m) => m.kind === 'impact')) return p.bodyId;
  return null;
}

/** One move of the runner's loop: a step where something must be integrated, else a rails advance of at most `dt` seconds (an advance an event stops is a step). False when the authority refused ground the clock is held for. */
async function move(sim: DiagnosedSession, dt: number): Promise<boolean> {
  if ((await awaitSessionTerrain(sim)) !== null) return false;
  const ut = sim.peek().simUt;
  if (sim.needsIntegration || !(sim.advanceRails(ut + dt) > ut)) sim.step();
  return true;
}

describe.skipIf(!hasTiles('mars', 'venus'))('T11: a refused body holds the clock, says why, and hangs nobody', () => {
  let pyramid: number;
  beforeAll(async () => {
    const scout = await createRealTerrain(defs, { bodies: ['venus'], preload: [] });
    expect(await scout.loadBody('venus', 'test:scout')).toEqual({ ok: true });
    pyramid = scout.diagnostics().residency['venus']!.bytes;
    expect(pyramid).toBeGreaterThan(0);
  });

  /** A provider with room for one away body and half of another, the one held by somebody else ('test:other': Venus). */
  async function oneBodyShort(): Promise<TerrainAuthority> {
    const terrain = await createRealTerrain(defs, { bodies: ['mars', 'venus'], preload: [], cacheBytes: Math.round(1.5 * pyramid) });
    expect(await terrain.loadBody('venus', 'test:other')).toEqual({ ok: true });
    return terrain;
  }

  it('arriving at Mars on a path under its top: refused with the sentence; an awaiter returns; the clock is held; the other slot released, the next call brings the body in', async () => {
    const terrain = await oneBodyShort();
    // From outside the sphere of Mars, about the Sun: the island needs the body at the hand-over into the sphere.
    const start = into('mars', 6000, TICK0);
    expect(start.bodyId).toBe('sun');
    const sim = await makeSim(defs, stateScenario('t11-arrival', start.bodyId, start.r, start.v), terrain);
    expect(sim.held).toBe(false);
    let refused = false;
    for (let guard = 0; guard < 400 && !refused; guard++) refused = !(await move(sim, 3600));
    expect(refused, 'the session reached the sphere of Mars and was refused its ground').toBe(true);
    expect(sim.peek().vessels.find((v) => v.id === sim.peek().activeVesselId)!.bodyId).toBe('mars');
    const refusal = sim.terrainRefusal()!;
    expect(refusal).toMatchObject({ reason: 'overBudget', bodyId: 'mars' });
    expect(refusal.held.map((h) => h.bodyId)).toEqual(['venus']);
    const sentence = refusalText(refusal);
    expect(sentence).toMatch(/^Terrain memory is full: mars needs [0-9.]+ MiB more, [0-9]+ of [0-9]+ MiB are in use \(held: venus\)$/);

    // NOTHING HANGS. The loop of a caller that only awaits (every runner before the refusal was in the contract):
    // it returned never, because the promise settled only when the refused request was in.
    const awaiter = (async (): Promise<'returned'> => {
      for (let p = sim.terrainPending(); p !== null; p = sim.terrainPending()) await p;
      return 'returned';
    })();
    expect(await Promise.race([awaiter, new Promise<'hung'>((resolve) => setTimeout(() => resolve('hung'), 3000))])).toBe('returned');
    // The promise was settled at the refusal: nothing is in flight, the clock is held, and the refusal says why.
    expect(sim.terrainPending()).toBeNull();
    expect(sim.held).toBe(true);
    expect(sim.terrainRefusal()).toMatchObject({ reason: 'overBudget', bodyId: 'mars' });
    expect(terrain.bodyLoaded('mars')).toBe(false);
    const s = sim.peek();
    expect(s.time.limitedBy).toMatchObject({ kind: 'held', text: sentence });
    expect(s.warp.limitedBy).toBe(sentence);
    // No throw, and nothing moves: steps, a rails advance and a frame leave the clock and the state where they are.
    const tick = s.time.myTick;
    const hash = sim.stateHash();
    for (let k = 0; k < 20; k++) sim.step();
    expect(sim.advanceRails(sim.peek().simUt + 600)).toBe(s.simUt);
    sim.advance(1 / 60);
    expect(sim.peek().time.myTick).toBe(tick);
    expect(sim.stateHash()).toBe(hash);
    // (None of those looks was the one at which a refused request is asked again by the count alone.)
    expect(sim.terrainPending()).toBeNull();
    expect(await awaitSessionTerrain(sim)).toMatchObject({ reason: 'overBudget', bodyId: 'mars' });

    // THE OTHER SLOT IS RELEASED. The session's next call sees that a body its refusal named is gone and asks
    // again: the question itself is the retry, and what it answers is that request, on its way.
    terrain.release('test:other');
    expect(terrain.bodyLoaded('venus')).toBe(false);
    const again = sim.terrainPending();
    expect(again, 'the call after the release asks again').not.toBeNull();
    expect(sim.terrainRefusal()).toBeNull();
    await again;
    expect(terrain.bodyLoaded('mars')).toBe(true);
    expect(await awaitSessionTerrain(sim)).toBeNull();
    expect(sim.held).toBe(false);
    expect(sim.peek().time.limitedBy?.kind).not.toBe('held');
    // And it flies on.
    for (let k = 0; k < 4; k++) expect(await move(sim, 60)).toBe(true);
    expect(sim.peek().time.myTick).toBeGreaterThan(tick);
    expect(heldBodies(terrain)).toEqual(['mars']);
  }, 300_000);

  it('a start within reach of the refused body rejects ready with the same sentence', async () => {
    const terrain = await oneBodyShort();
    // Inside the sphere of Mars, on a path into its ground: within reach from its first look.
    const info = system.body('mars');
    const pass = passOver(system, 'mars', SITE, -50_000, 6000, 0.5 * info.soiRadius!, TICK0);
    const scenario = stateScenario('t11-start', 'mars', pass.r, pass.v);
    await expect(makeSim(defs, scenario, terrain)).rejects.toThrow(/^scenarios\/t11-start\.json: Terrain memory is full: mars needs [0-9.]+ MiB more, [0-9]+ of [0-9]+ MiB are in use \(held: venus\)$/);
    expect(terrain.bodyLoaded('mars')).toBe(false);
    expect(heldBodies(terrain)).toEqual(['venus']);
  }, 120_000);
});

describe.skipIf(!hasTiles('iapetus'))('T4: the impact hint is let go with its marker', () => {
  it('a ship that burned from an impact course into a 93 km orbit holds nothing 60 s after its plan has no impact', async () => {
    const terrain = await createRealTerrain(defs, { bodies: ['iapetus'], preload: 'launchSystems' });
    expect(terrain.bodyLoaded('iapetus')).toBe(false);
    // 93 km up, level, at six tenths of the circular speed: its conic meets the ground. Nose along the velocity.
    const orbit = circular('iapetus', 93_000);
    const circularSpeed = v3.len(orbit.v);
    const sim = await makeSim(defs, stateScenario('t4-impact', 'iapetus', orbit.r, v3.scale(orbit.v, 0.6), 'prograde'), terrain);
    const id = sim.peek().activeVesselId!;
    for (let k = 0; k < 36; k++) {
      expect(await awaitSessionTerrain(sim)).toBeNull();
      sim.step();
    }
    expect(await awaitSessionTerrain(sim)).toBeNull();
    // On the impact course the island holds the body, and the hint's disc is asked for at the marker.
    expect(impactBody(sim)).toBe('iapetus');
    expect(heldBodies(terrain)).toEqual(['iapetus']);
    const slots = terrain.holdings()[0]!.slots;
    // (The island holds its body under its own id: `body:<island id>`, the id the directory gave it.)
    expect(slots.some((s) => /(^|\/)body:i\d+$/.test(s))).toBe(true);
    expect(slots.some((s) => s.endsWith(`impact:${id}`))).toBe(true);
    // The burn, along the velocity, to the circular speed: the ascent engine at full thrust under the attitude hold.
    expect(sim.commands.setSasEnabled(true).ok).toBe(true);
    sim.setControls(controls({ throttle: 1 }));
    let steps = 0;
    for (; steps < 60_000 && sim.peek().readouts.speedOrbital < circularSpeed; steps++) {
      expect(await awaitSessionTerrain(sim)).toBeNull();
      sim.step();
    }
    sim.setControls(controls());
    const after = sim.peek();
    expect(after.readouts.speedOrbital).toBeGreaterThanOrEqual(circularSpeed);
    expect(after.readouts.periapsisAltitude).toBeGreaterThan(60_000);
    expect(after.cheatCounter).toBe(0);
    // Sixty seconds on, by the runner's loop.
    const from = after.simUt;
    for (let guard = 0; guard < 20_000 && sim.peek().simUt < from + 60; guard++) expect(await move(sim, 5)).toBe(true);
    expect(sim.peek().simUt).toBeGreaterThanOrEqual(from + 60);
    // Its plan has no impact, and nothing of the body is held: not by the island, not by the hint.
    expect(impactBody(sim)).toBeNull();
    expect(terrain.holdings()).toEqual([]);
    expect(terrain.bodyLoaded('iapetus')).toBe(false);
    console.info(`T4: the burn took ${(steps / TPS).toFixed(1)} s; the orbit is ${(sim.peek().readouts.periapsisAltitude / 1000).toFixed(0)} x ${(sim.peek().readouts.apoapsisAltitude / 1000).toFixed(0)} km`);
  }, 300_000);
});

describe.skipIf(!hasTiles('rhea', 'dione'))('T12b: the impact hint holds no body', () => {
  it('about Saturn, twenty changes of the body the impact marker is on: at most two loads, and nothing asked of a body that is not held', async () => {
    // Every load of a lazily served body reads its manifest: counted at the tile source.
    let manifests = 0;
    const counting = (source: TileSource): TileSource => ({
      manifest: (tileset: string) => {
        manifests++;
        return source.manifest(tileset);
      },
      tile: (tileset, layer, key) => source.tile(tileset, layer, key),
      file: (tileset, relPath) => source.file(tileset, relPath),
    });
    const terrain = await createRealTerrain(defs, { bodies: ['dione', 'rhea'], preload: 'launchSystems', wrapSource: counting });
    const atCreation = manifests;
    const first = into('rhea', 1500, TICK0);
    expect(first.bodyId).toBe('saturn');
    const sim = await makeSim(defs, stateScenario('t12b', first.bodyId, first.r, first.v), terrain);
    const id = sim.peek().activeVesselId!;
    const bodies: (string | null)[] = [];
    let changes = 0;
    let last: string | null = null;
    for (let k = 0; k < 21; k++) {
      const moonId = k % 2 === 0 ? 'rhea' : 'dione';
      // The path is changed (the plan's marker goes over to the other moon), and the session flies two control ticks on.
      const next = into(moonId, 1500, sim.peek().time.myTick);
      sim.debug.setVesselState(id, next.bodyId, next.r, next.v);
      for (let i = 0; i < 24; i++) {
        expect(await awaitSessionTerrain(sim)).toBeNull();
        sim.step();
      }
      expect(await awaitSessionTerrain(sim)).toBeNull();
      const on = impactBody(sim);
      bodies.push(on);
      if (last !== null && on !== last) changes++;
      last = on;
      // The island is about Saturn: it holds neither moon, and the hint holds no body.
      expect(sim.peek().vessels.find((v) => v.id === id)!.bodyId).toBe('saturn');
    }
    // The premise: the marker was on Rhea, then on Dione, twenty changes in all, each under the moon's declared top.
    expect(bodies).toEqual(Array.from({ length: 21 }, (_, k) => (k % 2 === 0 ? 'rhea' : 'dione')));
    expect(changes).toBe(20);
    expect(manifests - atCreation, 'loads of a moon in twenty changes of the marker').toBeLessThanOrEqual(2);
    // Nothing was asked of a body that is not held: no surface query was refused.
    expect(terrain.diagnostics().unloadedQueries).toEqual({});
    expect(terrain.holdings()).toEqual([]);
  }, 300_000);
});

describe.skipIf(!hasTiles('iapetus', 'mars'))('T5: two sessions over one provider do not take each other\'s ground', () => {
  /** The lander of the mission standing on Iapetus. */
  const landed = (): ScenarioDef => ({ ...defs.scenarios['qa-lunar-surface']!, id: 't5-landed', name: 't5-landed', start: { kind: 'landed', bodyId: 'iapetus', latDeg: 39.79, lonDeg: -51.34 }, target: null, suggestedLanding: null, milestones: [] });

  /** `n` steps by the protocol; the session hash after every twelfth. */
  async function stepOn(sim: DiagnosedSession, n: number): Promise<string[]> {
    const hashes: string[] = [];
    for (let k = 1; k <= n; k++) {
      expect(await awaitSessionTerrain(sim)).toBeNull();
      sim.step();
      if (k % 12 === 0) hashes.push(sim.stateHash());
    }
    return hashes;
  }

  it('both landed on Iapetus; one leaves for Mars; the other steps on with the hashes of a session that was alone, and the body stays', async () => {
    // Alone: the reference.
    const aloneTerrain = await createRealTerrain(defs, { bodies: ['iapetus', 'mars'], preload: 'launchSystems' });
    const alone = await makeSim(defs, landed(), aloneTerrain);
    const aloneHashes = [...(await stepOn(alone, 120)), ...(await stepOn(alone, 240))];
    const own = aloneTerrain.holdings().find((h) => h.bodyId === 'iapetus')!.slots;
    expect(own).toHaveLength(2);

    // Two sessions of the same scenario over ONE provider: the same island name, the same vessel id.
    const terrain = await createRealTerrain(defs, { bodies: ['iapetus', 'mars'], preload: 'launchSystems' });
    const stays = await makeSim(defs, landed(), terrain);
    const leaves = await makeSim(defs, landed(), terrain);
    const id = stays.peek().activeVesselId!;
    expect(leaves.peek().activeVesselId).toBe(id);
    const before = await stepOn(stays, 120);
    await stepOn(leaves, 120);
    const both = terrain.holdings().find((h) => h.bodyId === 'iapetus')!.slots;
    // One leaves for Mars: its island is about another body, and everything it held of Iapetus is given back.
    const away = circular('mars', 400_000);
    leaves.debug.setVesselState(id, 'mars', away.r, away.v);
    await stepOn(leaves, 24);
    expect(leaves.peek().vessels.find((v) => v.id === id)!.bodyId).toBe('mars');
    // THE OTHER STEPS ON: no throw, the body is still in memory, and its states are those of the session that was alone.
    const after = await stepOn(stays, 240);
    expect(terrain.bodyLoaded('iapetus')).toBe(true);
    expect([...before, ...after]).toEqual(aloneHashes);
    // What it holds is its own: each session held the body under names of its own, and the one that stayed still does.
    expect(both).toHaveLength(4);
    expect(new Set(both).size).toBe(4);
    const left = terrain.holdings().find((h) => h.bodyId === 'iapetus')!.slots;
    expect(left).toHaveLength(2);
    for (const s of left) expect(both).toContain(s);
    expect(left.map((s) => s.slice(s.indexOf('/') + 1)).sort()).toEqual([expect.stringMatching(/^body:i\d+$/), `vessel:${id}`]);
  }, 600_000);
});

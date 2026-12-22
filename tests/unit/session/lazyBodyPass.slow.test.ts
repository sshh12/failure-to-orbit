/**
 * THE GROUND OF A LAZILY LOADED BODY EXISTS FOR THE PHYSICS (review 1 of solar-system-sim, finding 1, its probe
 * F7; lead decision A). The review flew a craft through Iapetus on rails, 2.5 km below its highest ground, with
 * `preload: 'launchSystems'`: nothing had loaded the body, and an unloaded body answered the datum. Here the
 * same pass at the level of the session, flown with the runner's loop (await `terrainPending`, then step or
 * advance on rails), once with the body loaded on demand and once with it resident from the start: it ENDS IN
 * CONTACT, with the same fate at the same tick and the same session hash both ways. The same at Mimas, whose
 * low orbit is slower than the terrain rule's request speed (there the old code happened to load the body).
 * Skipped without the baked tiles.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import type { SimEvent } from '@/core/contracts/sim';
import { createBodySystem } from '@/sim/bodies/bodySystem';
import { utOfTick } from '@/sim/clock';
import type { TerrainAuthority } from '@/terrain';
import { createRealTerrain, loadLibraryOver } from '../../../tools/sim/realWorld';
import { TICK0 } from '../sim-island/helpers';
import { hasTiles, passOver, summitOf, terrainOf } from '../sim-island/lazyGround';
import { makeSim, settleTerrain } from './fixtures';

const CONTACT: readonly SimEvent['type'][] = ['touchdown', 'partDestroyed', 'explosion', 'crewLost', 'vesselRemoved'];

describe.skipIf(!hasTiles('earth', 'moon', 'iapetus', 'mimas'))('a pass below the highest ground of a lazily loaded body', () => {
  let defs: DefLibrary;
  beforeAll(async () => {
    defs = await loadLibraryOver();
  });

  /** The pass of the review as a scenario: 2.5 km below the summit of the stable surface, started 236 km up. */
  async function scenarioOver(bodyId: string, speed: number): Promise<{ scenario: ScenarioDef; periapsisUt: number; summit: number; clearance: number }> {
    const scout = await terrainOf(defs, bodyId, false);
    const summit = summitOf(scout, bodyId);
    const clearance = summit.height - 2500;
    const pass = passOver(createBodySystem(defs), bodyId, summit.dir, clearance, speed, 236_000, TICK0);
    const base = defs.scenarios['lunar-direct']!;
    const scenario: ScenarioDef = {
      ...base,
      id: `t-pass-${bodyId}`,
      name: `pass over ${bodyId}`,
      startUt: utOfTick(TICK0),
      start: { kind: 'state', bodyId, r: [pass.r.x, pass.r.y, pass.r.z], v: [pass.v.x, pass.v.y, pass.v.z] },
      stagesAlreadyFired: 7,
      target: null,
      milestones: [],
    };
    return { scenario, periapsisUt: pass.periapsisUt, summit: summit.height, clearance };
  }

  /** The flight, by the runner's loop, until the craft is gone or two minutes past its periapsis. */
  async function fly(terrain: TerrainAuthority, scenario: ScenarioDef, endUt: number): Promise<{ events: SimEvent[]; hash: string; steps: number; advances: number; endUt: number; loaded: string[] }> {
    const sim = await makeSim(defs, scenario, terrain);
    const events: SimEvent[] = [];
    let gone = false;
    let ut = sim.peek().simUt;
    for (let guard = 0; guard < 600_000 && !gone && ut < endUt; guard++) {
      await settleTerrain(sim);
      // The runner's loop: a step where something must be integrated, else a rails advance; an advance that an event stops is a step.
      if (sim.needsIntegration || !(sim.advanceRails(Math.min(endUt, ut + 5)) > ut)) sim.step();
      const snapshot = sim.snapshot();
      ut = snapshot.simUt;
      for (const e of snapshot.events) events.push(e);
      gone = snapshot.mission.failed || snapshot.activeVesselId === null;
    }
    const stats = sim.stats();
    return { events, hash: sim.stateHash(), steps: stats.steps, advances: stats.railsAdvances, endUt: ut, loaded: terrain.loadedBodies() };
  }

  for (const [bodyId, speed] of [
    ['iapetus', 443],
    ['mimas', 135],
  ] as const) {
    it(`${bodyId}, ${speed} m/s at a periapsis 2.5 km under the summit: the pass ends in contact, with the same fate at the same tick loaded on demand and resident from the start`, async () => {
      const { scenario, periapsisUt, summit, clearance } = await scenarioOver(bodyId, speed);
      // The review's construction: the periapsis stands above the datum (where the old code put the ground) and under the summit.
      expect(clearance).toBeGreaterThan(2000);
      expect(summit - clearance).toBe(2500);
      const end = periapsisUt + 120;
      const lazyTerrain = await createRealTerrain(defs);
      expect(lazyTerrain.bodyLoaded(bodyId)).toBe(false);
      const lazy = await fly(lazyTerrain, scenario, end);
      const resident = await fly(await createRealTerrain(defs, { preload: ['earth', 'moon', bodyId] }), scenario, end);
      const contact = lazy.events.filter((e) => CONTACT.includes(e.type));
      // It met the ground: the craft broke up on it, before the end of the pass.
      expect(contact.length).toBeGreaterThan(0);
      expect(contact.some((e) => e.type === 'partDestroyed' || e.type === 'touchdown')).toBe(true);
      expect(contact[0]!.ut).toBeLessThan(end);
      // The same flight both ways: every event of contact at the same instant, the same steps and advances, the same hash.
      expect(contact.map((e) => `${e.type}@${e.ut}`)).toEqual(resident.events.filter((e) => CONTACT.includes(e.type)).map((e) => `${e.type}@${e.ut}`));
      expect([lazy.steps, lazy.advances, lazy.endUt]).toEqual([resident.steps, resident.advances, resident.endUt]);
      expect(lazy.hash).toBe(resident.hash);
    }, 600_000);
  }
});

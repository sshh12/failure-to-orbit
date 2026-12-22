/**
 * THE HELD SHIP AT THE LEVEL OF THE HOST (lead decision of 2026-11-30): every unattended
 * commandable ship of a session that meets air runs in ITS OWN ISLAND at full fidelity, whatever body it is
 * about. The owner's rails warp is bounded by the minimum over their own craft, and the refusal NAMES THE
 * CRAFT AND THE REASON. Another craft's loss does not fail the objectives of the pilot's craft.
 * (On the single-clock host the same ship entered the pilot's island about the pilot's body and was HELD,
 * standing at the top of the air, about another: tests/unit/sim-world/heldShip.test.ts.)
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { TerrainProvider } from '@/core/contracts/terrain';
import { v3 } from '@/core/math/vec3';
import { createLocalSession, type LocalUniverseSession } from '@/session';
import type { Vessel } from '@/sim/vessel';
import { orbiter } from '../sim-island/helpers';
import { flatTerrain, loadLibrary, orbitScenario, withScenario } from './fixtures';

const CAPSULE = 7;

describe('a second ship of the pilot whose conic meets the air', () => {
  let defs: DefLibrary;
  let terrain: TerrainProvider;
  let mu: number;
  let radius: number;
  let simTop: number;
  beforeAll(async () => {
    const base = await loadLibrary();
    defs = withScenario(withScenario(base, orbitScenario(base.scenarios['lunar-direct']!, 't-own-body', 'earth', 300_000, 300_000, CAPSULE)), orbitScenario(base.scenarios['lunar-direct']!, 't-other-body', 'moon', 100_000, 100_000, CAPSULE));
    terrain = flatTerrain(defs);
    mu = defs.bodies['earth']!.mu;
    radius = defs.bodies['earth']!.radius;
    simTop = defs.bodies['earth']!.atmosphere!.simTop;
  });

  /** The session of `scenarioId` with a second capsule of the pilot's about the Earth, 300 km up and 100 m/s slow: its conic dips into the air half a revolution on. */
  async function scene(scenarioId: string): Promise<{ sim: LocalUniverseSession; second: Vessel }> {
    const sim = createLocalSession(defs, scenarioId, { terrain });
    await sim.ready;
    const second = orbiter(defs, 'second', CAPSULE, mu, radius + 300_000, { x: 0, y: 0, z: 400_000 }, { x: 0, y: -100, z: 0 });
    second.name = 'Second';
    sim.addVessel(second, 'earth');
    expect(sim.directory.vessels.get('second')).toMatchObject({ status: 'passive', clockId: 'live' });
    expect(sim.directory.vessels.get('second')!.crafts.map((c) => [c.ownerId, c.command])).toEqual([['local', true]]);
    return { sim, second };
  }

  /** Rails warp until the clock cannot coast on (the second ship's entry), then one step. */
  function warpToTheEntry(sim: LocalUniverseSession): void {
    expect(sim.commands.setWarpLevel(6).ok).toBe(true);
    for (let k = 0; k < 4000 && sim.universeHost.islands.size < 2; k++) {
      const before = sim.ut;
      if (sim.advanceRails(Math.min(sim.nextEventUt, before + 60)) === before) sim.step();
    }
  }

  for (const [name, scenarioId, pilotBody] of [
    ['about the body the pilot flies about', 't-own-body', 'earth'],
    ['a pilot about the Moon, the second ship re-entering at the Earth', 't-other-body', 'moon'],
  ] as const) {
    it(`${name}: it runs in its own island at full fidelity from its entry; the pilot's rails warp is refused and the refusal names the craft and the reason; its loss does not fail the pilot's objectives`, async () => {
      const { sim, second } = await scene(scenarioId);
      const pilotIsland = sim.island;
      expect(pilotIsland.bodyId).toBe(pilotBody);
      // Before its entry it is passive, on rails at no cost, and the pilot warps on rails.
      warpToTheEntry(sim);
      const host = sim.universeHost;
      expect(host.islands.size).toBe(2);
      const own = host.islandOfMember('second')!;
      expect(own.island).not.toBe(host.islands.get(pilotIsland.id)!.island);
      expect(own.island.bodyId).toBe('earth');
      expect(own.clockId).toBe('live');
      expect(own.island.tick).toBe(sim.tick);
      expect(sim.directory.vessels.get('second')).toMatchObject({ status: 'unattended', islandId: own.id, clockId: 'live' });
      const m = own.island.member('second')!;
      expect(m.vessel).toBe(second);
      expect(m.attended).toBe(false);
      expect(m.tier).toBe('full');
      // It entered at the top of the air, and flies: integrated, tick for tick with the pilot's clock.
      const altitude = (): number => v3.len(own.island.stateOf('second')!.r) - radius;
      expect(Math.abs(altitude() - simTop)).toBeLessThan(2000);
      expect(own.island.mustIntegrate()).toBe(true);
      // The owner's rails warp is refused, and the refusal names the craft and says why.
      expect(sim.needsIntegration).toBe(true);
      // (The level the pilot had steps down by itself, with the reason, the next time the clock is looked at.)
      const down = sim.peek();
      expect(down.warp.index).toBeLessThanOrEqual(3);
      expect(down.warp.limitedBy).toMatch(/^Cannot warp on rails: Second /);
      expect(down.events.some((e) => e.type === 'warpChanged' && /Second/.test(e.reason ?? ''))).toBe(true);
      const refused = sim.commands.setWarpLevel(6);
      expect(refused.ok).toBe(false);
      expect(refused.reason).toMatch(/^Cannot warp on rails: Second (is in an atmosphere|is about to enter an atmosphere or to meet the ground) \(about Earth\)$/);
      const time = sim.peek().time;
      expect(time.limitedBy).toMatchObject({ kind: 'physics', vesselIds: ['second'] });
      expect(sim.peek().warp.maxIndex).toBeLessThanOrEqual(3);
      const before = sim.ut;
      expect(sim.advanceRails(before + 600)).toBe(before);
      // Physics warp is the pilot's still: the clock goes on by steps, and both islands with it.
      const steps0 = own.island.counters.steps;
      const h0 = altitude();
      for (let k = 0; k < 1200; k++) sim.step();
      expect(own.island.tick).toBe(sim.tick);
      expect(own.island.counters.steps - steps0).toBe(1200);
      expect(altitude()).toBeLessThan(h0 - 100);
      expect(own.island.member('second')!.mode).toBe('integrated');
      // The loss of that craft's crew is told, and does not fail the objectives of the pilot's craft; the pilot's own does.
      const tell = (vesselId: string): void => host.listener.events!({ islandId: vesselId === 'second' ? own.id : pilotIsland.id, clockId: 'live', bodyId: 'earth', tick: sim.tick }, [{ type: 'crewLost', ut: sim.ut, vesselId, cause: 'impact' }]);
      tell('second');
      expect(sim.peek().mission.failed).toBe(false);
      expect(sim.snapshot().events.some((e) => e.type === 'crewLost' && e.vesselId === 'second')).toBe(true);
      // The pilot's craft is its own island's still, about its own body, untouched by the other's flight.
      expect(pilotIsland.bodyId).toBe(pilotBody);
      expect(pilotIsland.member(sim.active!.id)!.attended).toBe(true);
      tell(sim.active!.id);
      expect(sim.peek().mission.failed).toBe(true);
    }, 120_000);
  }
});

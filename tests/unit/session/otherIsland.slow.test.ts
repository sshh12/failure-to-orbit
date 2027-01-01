/**
 * WHAT HAPPENS IN ANOTHER ISLAND OF THE SESSION IS THE SESSION'S TOO (review 1 of session-switch, findings 2
 * and 6; the reviewer's cases 9 and 5b of `out/scratch/review-session-switch/cases`).
 *
 * A second ship of the pilot's that meets air flies unattended in an island of its own. What it sheds there
 * (a staging, a break-up) are rows of the directory, are simulated and end: they are in the snapshot's
 * vessels from the tick they come into being, and nothing is said of the end of a vessel the snapshot never
 * listed. And the path counters of `stats()` (`freeSteps`, `probeSubsteps`, `pairSubsteps`: "of the session's
 * islands") count every island, the ones that were dissolved included.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { TerrainProvider } from '@/core/contracts/terrain';
import { createLocalSession, diagnosticsOf } from '@/session';
import { orbiter } from '../sim-island/helpers';
import { flatTerrain, loadLibrary, orbitScenario, withScenario } from './fixtures';

const CAPSULE = 7;
let defs: DefLibrary;
let terrain: TerrainProvider;
beforeAll(async () => {
  const base = await loadLibrary();
  defs = withScenario(withScenario(base, orbitScenario(base.scenarios['lunar-direct']!, 't-earth', 'earth', 300_000, 300_000, CAPSULE)), orbitScenario(base.scenarios['lunar-direct']!, 't-moon', 'moon', 100_000, 100_000, CAPSULE));
  terrain = flatTerrain(defs, { earth: 21.62, moon: -1900 });
});

describe('a second ship breaks up in an island of its own', () => {
  it('a stack with three stages fired, steep and fast into the air: every vessel the directory holds is in the snapshot at every look, and no end is told of a vessel that was never listed', async () => {
    const sim = createLocalSession(defs, 't-earth', { terrain });
    await sim.ready;
    const own = sim.active!.id;
    const earth = defs.bodies['earth']!;
    const second = orbiter(defs, 'second', 3, earth.mu, earth.radius + 115_000, { x: 0, y: 0, z: 300_000 }, { x: -2500, y: -600, z: 0 });
    second.name = 'Second';
    sim.addVessel(second, 'earth');
    const rows = (): string[] => [...sim.directory.vessels.values()].filter((r) => r.status !== 'tombstone').map((r) => r.id).sort();
    const everShown = new Set<string>();
    const missing: string[] = [];
    let most = 0;
    let elsewhere = 0;
    const ended: string[] = [];
    for (let k = 0; k < 120 * 400; k++) {
      sim.step();
      // After every step: the directory's rows against the snapshot's vessels (the snapshot drains the events).
      const s = sim.snapshot();
      const shown = s.vessels.map((v) => v.id);
      for (const id of shown) everShown.add(id);
      const r = rows();
      most = Math.max(most, r.length);
      for (const id of r) if (!shown.includes(id)) missing.push(`${((k + 1) / 120).toFixed(2)} s: ${id}`);
      for (const e of s.events) if (e.type === 'vesselRemoved' || e.type === 'explosion' || e.type === 'partDestroyed') ended.push(e.vesselId);
      // (The pieces are born in the second ship's island, not in the pilot's.)
      for (const h of sim.universeHost.islands.values()) if (!h.island.member(own) && h.island.members.length > 1) elsewhere = Math.max(elsewhere, h.island.members.length);
      if (r.length === 1 && k > 1200) break;
    }
    expect(most, 'the second ship broke up: the directory held its pieces').toBeGreaterThanOrEqual(5);
    expect(elsewhere, 'in an island that is not the pilot\'s').toBeGreaterThanOrEqual(2);
    expect(missing, 'every vessel the directory holds of the session is in its snapshot').toEqual([]);
    expect(ended.length).toBeGreaterThan(0);
    expect(ended.filter((id) => !everShown.has(id)), 'the end of a vessel is told only of a vessel the snapshot listed').toEqual([]);
    // What is gone is gone from the snapshot at once, and from the roster at the next control tick; the fates are on record.
    expect(sim.peek().vessels.map((v) => v.id).sort()).toEqual(rows());
    for (let k = 0; k < 3; k++) sim.step();
    expect(sim.roster.map((v) => v.id).sort()).toEqual(rows());
    expect(sim.debrisLog().length).toBeGreaterThan(0);
    sim.dispose();
  }, 300_000);
});

describe('stats(): the path counters are of every island of the session', () => {
  it('while a second island steps beside the pilot\'s, and after it is dissolved', async () => {
    const sim = createLocalSession(defs, 't-moon', { terrain });
    await sim.ready;
    const earth = defs.bodies['earth']!;
    // A second ship of the pilot's deep in the Earth's air: it flies in an island of its own from its first tick.
    const second = orbiter(defs, 'second', CAPSULE, earth.mu, earth.radius + 80_000, { x: 0, y: 0, z: 0 }, { x: 0, y: -300, z: 0 });
    second.name = 'Second';
    sim.addVessel(second, 'earth');
    for (let k = 0; k < 240; k++) sim.step();
    expect(sim.universeHost.islands.size).toBe(2);
    const vesselSteps = (): number => [...sim.universeHost.islands.values()].reduce((n, h) => n + h.island.counters.freeSteps + h.island.counters.probeSubsteps + h.island.counters.pairSubsteps, 0);
    const said = (): number => {
      const st = diagnosticsOf(sim).stats();
      return st.freeSteps + st.probeSubsteps + st.pairSubsteps;
    };
    const before = { all: vesselSteps(), said: said() };
    expect(before.said).toBe(before.all);
    for (let k = 0; k < 1200; k++) sim.step();
    expect(sim.universeHost.islands.size).toBe(2);
    const moved = vesselSteps() - before.all;
    // Two islands of one vessel each, 1,200 steps: 2,400 vessel steps, and the session says so.
    expect(moved).toBe(2400);
    expect(said() - before.said).toBe(moved);
    // The second ship is given up: its island is dissolved, and what it had counted stays counted.
    const total = said();
    sim.directory.remove('second', 'destroyed', true);
    sim.universeHost.settle();
    expect(sim.universeHost.islands.size).toBe(1);
    expect(said()).toBe(total);
    for (let k = 0; k < 120; k++) sim.step();
    expect(said()).toBe(total + 120);
    sim.dispose();
  }, 120_000);
});

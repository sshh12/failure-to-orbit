/**
 * A long burn under the manoeuvre hold and the helm's command authority (the Albatross's departure: 35 minutes
 * of nuclear thermal thrust from a 200 km parking orbit; fleet-data-5: `controllable` is command authority).
 *
 * Nothing of a burn takes the authority away: it goes only with the command part or its crew. What ended
 * the transfer pilot's Albatross flights about 370 s into the burn ("Every command part was lost") is the
 * AIR: a manoeuvre node holds ONE inertial direction, a 35-minute burn is centred on its node 17 minutes
 * ahead, and at 200 km that direction points far below the local horizon at ignition. The craft comes down
 * through the top of the atmosphere at orbital speed and the thruster quads and the habitat (the command
 * part) burn off. Both flights are here: the hold with the node at ignition (the direction rises above the
 * horizon as the craft goes round; whole and commanded after 35 minutes), and the centred node, with the
 * cause of its loss asserted.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { SimEvent, SimSnapshot } from '@/core/contracts/sim';
import { active, controls, flatTerrain, loadLibrary, makeSim } from './fixtures';

const BURN = 35 * 60;

describe('a 35-minute burn of the Albatross under the manoeuvre hold', () => {
  let defs: DefLibrary;
  let simTop: number;
  beforeAll(async () => {
    defs = await loadLibrary();
    simTop = defs.bodies['earth']!.atmosphere!.simTop;
  });

  /** Ignite under the hold of a node `lead` seconds ahead and burn until `BURN` or the first loss. */
  async function burn(lead: number): Promise<{ s: SimSnapshot; parts: number; lowest: number; events: SimEvent[]; lostAt: number | null; steered: boolean }> {
    const sim = await makeSim(defs, 'transfer-albatross-leo-200', flatTerrain(defs));
    let s: SimSnapshot = sim.snapshot();
    const parts = active(s).parts.length;
    const t0 = s.simUt;
    const node = sim.commands.addNode(t0 + lead);
    expect(sim.commands.setNode(node, { dv: { prograde: 12_000, normal: 0, radial: 0 } }).ok).toBe(true);
    expect(sim.commands.setSasEnabled(true).ok).toBe(true);
    expect(sim.commands.setSasMode('maneuver').ok).toBe(true);
    sim.setControls(controls({ throttle: 1 }));
    const events: SimEvent[] = [];
    let lowest = s.readouts.altitudeAsl;
    let lostAt: number | null = null;
    while (s.simUt < t0 + BURN && lostAt === null) {
      for (let k = 0; k < 120; k++) sim.step();
      s = sim.snapshot();
      for (const e of s.events) if (e.type === 'partDestroyed' || e.type === 'crewLost' || e.type === 'missionFailed' || e.type === 'jointBroken') events.push(e);
      lowest = Math.min(lowest, s.readouts.altitudeAsl);
      if (s.mission.failed || !active(s).controllable) lostAt = s.simUt - t0;
    }
    // The helm's commands are taken to the end (a seat without authority is refused).
    return { s, parts, lowest, events, lostAt, steered: sim.commands.setSasMode('maneuver').ok };
  }

  it('the node at ignition: after 35 minutes the craft is whole, commanded and still burning, and never came near the air', async () => {
    const f = await burn(1);
    expect(f.lostAt).toBeNull();
    expect(f.events).toEqual([]);
    expect(active(f.s).parts.length).toBe(f.parts);
    expect(active(f.s).controllable).toBe(true);
    expect(f.s.mission.failed).toBe(false);
    expect(f.s.readouts.thrust).toBeGreaterThan(700_000);
    expect(f.lowest).toBeGreaterThan(199_000);
    expect(f.steered).toBe(true);
  }, 240_000);

  it('the node 17.5 minutes ahead (a burn centred on it): the hold points below the horizon, the craft enters the air and what is lost is burned off', async () => {
    const f = await burn(BURN / 2);
    expect(f.lostAt).not.toBeNull();
    expect(f.lostAt!).toBeGreaterThan(300);
    expect(f.lostAt!).toBeLessThan(450);
    // It was under the top of the atmosphere when it happened, and every loss before the failure is an overheat.
    expect(f.lowest).toBeLessThan(simTop);
    const failed = f.events.findIndex((e) => e.type === 'missionFailed');
    expect(failed).toBeGreaterThan(0);
    for (const e of f.events.slice(0, failed)) expect(e).toMatchObject({ type: 'partDestroyed', cause: 'overheat' });
    expect(f.events[failed]).toMatchObject({ reason: 'Every command part was lost' });
    expect(f.events.some((e) => e.type === 'crewLost')).toBe(false);
  }, 240_000);
});

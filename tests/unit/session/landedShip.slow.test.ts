/**
 * A SHIP THAT HAS LEFT ITS PAD NEVER STANDS ON IT AGAIN (the lead's item 3 of 2026-12-08, on the leave round's finding:
 * "a lander asleep on the Moon makes its launch pad read 'occupied', and a launch to that pad would roll the lander back
 * wherever it is"). The golden flight's own craft: the pilot of `lunar-direct` flies the vessel the session put on its
 * pad - "Meridian / Heron / Kestrel lunar stack", which keeps its id through every separation - to its touchdown on the
 * Moon, three days after it cleared its pad; it comes to rest there. Its launch pad must read free, and a launch to
 * that pad must leave the ship where it is.
 * RED on the session as it stood before the cure (src/session/local.ts `standing()`: a craft the session once put on
 * a pad stood on it again wherever it came to rest, and the launch rolled it back as "a craft whose stay has ended").
 */
import { describe, expect, it } from 'vitest';
import type { SimEvent } from '@/core/contracts/sim';
import { createLocalSession, type LocalUniverseSession } from '@/session';
import { scenarioOf } from '@/sim/island/start';
import { controls } from './fixtures';
import { flyOn } from './helpers';
import { hasAllTiles } from '../sim-island/lazyGround';

describe.skipIf(!hasAllTiles())('the golden flight\'s lander, at rest on the Moon', () => {
  it('its launch pad reads free, and a launch to that pad leaves the ship where it is', async () => {
    let onPad: string | null = null;
    const flight = await flyOn(createLocalSession, 'lunar-direct', 'LUNAR_TOUCHDOWN', (s) => {
      onPad ??= s.activeVesselId;
    });
    const sim = flight.sim as LocalUniverseSession;
    const site = sim.scenario.site;
    const { startPad } = scenarioOf(sim.defs, sim.scenario.id);
    // Ten seconds on the surface with the levers at rest: the lander comes to rest.
    for (let k = 0; k < 10 * 120; k++) {
      sim.setControls(controls());
      sim.step();
    }
    const at = sim.peek();
    const lander = at.vessels.find((v) => v.id === at.activeVesselId)!;
    expect(lander.id, 'the lander is the vessel the session put on the pad').toBe(onPad);
    expect([lander.bodyId, lander.situation]).toEqual([sim.defs.bodies[sim.scenario.target!]!.id, 'landed']);
    expect(sim.directory.vessels.get(lander.id)).toMatchObject({ landed: true });

    sim.universe.subscribe({ padSites: [site] });
    const pad = sim.stores.pads.get().find((p) => p.siteId === site && p.padId === startPad);
    console.log(`the lander ${lander.id} at rest on ${lander.bodyId}; its launch pad ${site}/${startPad}: ${JSON.stringify(pad)}`);
    expect.soft(pad, 'the pad it left three days ago').toMatchObject({ state: 'free', vesselId: null });

    // A LAUNCH TO THAT PAD (from the lander's seat: it has left its pad, so leaving it keeps it).
    const r = await sim.universe.spawn({ vehicleId: sim.scenario.vehicle, site, pad: startPad, slot: { kind: 'live' }, name: 'The next one' });
    const events: SimEvent[] = sim.snapshot().events;
    console.log(`the launch: ${JSON.stringify(r)}; the lander's row: ${JSON.stringify(sim.directory.vessels.get(lander.id) ? { status: sim.directory.vessels.get(lander.id)!.status, bodyId: sim.directory.vessels.get(lander.id)!.bodyId } : null)}`);
    expect(r.ok).toBe(true);
    expect(sim.directory.vessels.has(lander.id), 'the ship on the Moon is still there').toBe(true);
    expect(sim.directory.vessels.get(lander.id)).toMatchObject({ bodyId: lander.bodyId, landed: true });
    expect(events.filter((e) => (e.type === 'padReleased' || e.type === 'vesselRemoved') && e.vesselId === lander.id)).toEqual([]);
    expect(sim.stores.ships.get().map((s) => s.vesselId)).toContain(lander.id);
    sim.dispose();
  }, 600_000);
});

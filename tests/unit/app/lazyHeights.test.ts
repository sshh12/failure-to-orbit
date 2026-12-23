/**
 * THE MENU'S UNIVERSE ON A HEIGHT AUTHORITY THAT READS NOTHING AT ITS CREATION
 * (src/app/game.ts makes it with `preload: []` on the menu path): the empty universe is made, runs and is drawn
 * from without one height of any body; the home bodies are held afterwards as the app holds them (a slot per
 * body, src/app/homeHeights.ts); a launch to the home pad is then seated and flies, and NO synchronous query of
 * the authority was refused on the way (`diagnostics().unloadedQueries`).
 *
 * On the real baked tiles (data/tiles), as the page's own authority reads them.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { NEUTRAL_CONTROLS } from '@/core/contracts/controls';
import type { DefLibrary } from '@/core/contracts/defs';
import { v3 } from '@/core/math/vec3';
import { createHomeHeights, homeTerrainBodies } from '@/app/homeHeights';
import { menuScenario } from '@/app/settings';
import { createSession } from '@/session';
import type { TerrainAuthority } from '@/terrain';
import { createRealTerrain, loadLibrary } from '../../../tools/sim/realWorld';
import { hasTiles } from '../sim-island/lazyGround';

let defs: DefLibrary;
let terrain: TerrainAuthority;
beforeAll(async () => {
  defs = await loadLibrary();
  terrain = await createRealTerrain(defs, { preload: [], regional: homeTerrainBodies(defs).slice(0, 1) });
});

describe.skipIf(!hasTiles('earth', 'moon'))('the menu on lazy heights', () => {
  it('names the home bodies as the height authority does: the sites\' planet and its moons with terrain, a site\'s own body first', () => {
    const home = homeTerrainBodies(defs);
    expect(home[0]).toBe(Object.values(defs.sites)[0]!.bodyId);
    expect([...home].sort()).toEqual(['earth', 'moon']);
  });

  it('makes and runs the empty universe without a height, holds the home bodies after it, and a launch then flies with no query refused', async () => {
    expect(terrain.preloadedIds).toEqual([]);
    const home = homeTerrainBodies(defs);
    for (const id of home) expect(terrain.bodyLoaded(id), id).toBe(false);

    const sim = createSession(defs, menuScenario(defs, null), { terrain });
    await sim.ready;
    for (let k = 0; k < 240; k++) sim.step();
    const s0 = sim.snapshot();
    expect(s0.vessels).toEqual([]);
    expect(s0.activeVesselId).toBeNull();
    expect(sim.terrainPending()).toBeNull();
    for (const id of home) expect(terrain.bodyLoaded(id), id).toBe(false);
    expect(terrain.diagnostics().unloadedQueries).toEqual({});

    // What the app does: the sites' body's coarse levels, the whole of it before practice launches, then the others.
    const refusals: string[] = [];
    const held = createHomeHeights(terrain, home, (m) => refusals.push(m));
    expect(held.ready).toBe(false);
    await held.hold(home[0]!);
    expect(terrain.bodyLoaded(home[0]!)).toBe(true);
    expect(held.ready).toBe(true);
    await held.whole();
    for (const id of home.slice(1)) await held.hold(id);
    expect(refusals).toEqual([]);
    for (const id of home) expect(terrain.bodyLoaded(id), id).toBe(true);

    // A launch to the home pad of the first mission: seated, and it climbs.
    const mission = Object.values(defs.scenarios).find((sc) => sc.start.kind === 'pad' && sc.pad)!;
    const seat = await sim.universe!.spawn({ vehicleId: mission.vehicle, site: mission.site, pad: mission.pad!, slot: { kind: 'live' }, name: 'Lazy' });
    expect(seat).toMatchObject({ ok: true });
    for (let k = 0; k < 600 && sim.terrainPending() !== null; k++) {
      await new Promise((r) => setTimeout(r, 5));
      sim.step();
    }
    sim.setControls({ ...NEUTRAL_CONTROLS, translate: v3.zero(), throttle: 1 });
    expect(sim.commands.stage()).toEqual({ ok: true });
    for (let k = 0; k < 120 * 30 && sim.peek().readouts.altitudeRadar < 150; k++) sim.step();
    expect(sim.peek().readouts.altitudeRadar).toBeGreaterThan(100);
    expect(terrain.diagnostics().unloadedQueries).toEqual({});

    // The page's end: the holds are given back, and with the session gone nothing holds a body.
    sim.dispose();
    held.release();
    for (const id of home) expect(terrain.bodyLoaded(id), id).toBe(false);
  }, 120_000);
});

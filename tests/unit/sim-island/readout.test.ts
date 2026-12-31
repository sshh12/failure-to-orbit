/**
 * The altitude read-out is a function of the vessel's state, never of the terrain cache (hand-off 1.5,
 * invariant 12; the lead's decision on request island-core-5). Above the radar altitude of the terrain regime
 * (`terrain.requestRadarAltitude` over the STABLE surface) it measures to the stable surface; under three
 * quarters of it to the surface the step uses; between the two it goes over linearly, with no step. The
 * terrain regime itself is decided on the stable surface.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { TerrainProvider } from '@/core/contracts/terrain';
import { createIsland, HAND_OVER_FROM, HAND_OVER_TO, type Island } from '@/sim/island';
import { assembleVessel, radarAltitude, seededCraftIds } from '@/sim/vessel';
import { flatTerrain } from '../session/fixtures';
import { loadLibrary, setup, TICK0, VEHICLE, type Setup } from './helpers';

describe('the altitude read-out', () => {
  let s: Setup;
  let moonRadius: number;
  let moonMu: number;
  /** What the cache happens to hold: the fine surface answers with it. */
  let resident = 0;
  const STABLE = 300;
  let terrain: TerrainProvider;
  beforeAll(async () => {
    s = setup(await loadLibrary());
    moonRadius = s.system.body('moon').radius;
    moonMu = s.system.body('moon').mu;
    // An authority whose band-limited height depends on its cache (`resident`), and whose stable height does not.
    const flat = flatTerrain(s.defs);
    terrain = Object.assign(Object.create(flat) as TerrainProvider, {
      heightAt: (bodyId: string, _dir: unknown, lambdaMin?: number): number => (bodyId !== 'moon' ? 0 : lambdaMin === undefined ? 520 : 500 + resident),
      stableHeightAt: (bodyId: string): number => (bodyId === 'moon' ? STABLE : 0),
    });
  });

  /** A capsule passing at orbital speed `altitude` metres above the Moon's sphere, and what its read-out says the surface is. */
  function at(altitude: number): { island: Island; surface: number } {
    const island = createIsland({ ...s.deps, terrain }, { id: 'r', tick: TICK0, bodyId: 'moon' });
    const vessel = assembleVessel(s.defs, VEHICLE, { stagesAlreadyFired: 7, craft: { craftId: 'alpha', joinedTick: TICK0, ids: seededCraftIds() } });
    const r = moonRadius + altitude;
    vessel.r = { x: r, y: 0, z: 0 };
    vessel.v = { x: 0, y: Math.sqrt(moonMu / r), z: 0 };
    vessel.hold = null;
    vessel.surface = 'none';
    island.add(vessel, { pilot: 'p', attended: true });
    const radar = radarAltitude(island.member('alpha')!.vessel, island.environmentOf('alpha')!);
    // The read-out is the lowest point's height over the surface it measures to: the surface is what is left of the origin's altitude.
    return { island, surface: altitude - radar };
  }

  it('above the hand-over it measures to the stable surface whatever is resident; under it to the step\'s surface; between, linearly, without a step', () => {
    const top = s.deps.rules.terrain.requestRadarAltitude * HAND_OVER_FROM;
    const low = s.deps.rules.terrain.requestRadarAltitude * HAND_OVER_TO;
    // The lowest point of the capsule under its origin: the same in every case (one attitude).
    resident = 0;
    const offset = at(STABLE + 5 * top).surface - STABLE;
    expect(Math.abs(offset)).toBeLessThan(10);
    for (const cache of [0, 37, -80]) {
      resident = cache;
      expect(at(STABLE + 5 * top).surface - offset).toBeCloseTo(STABLE, 9);
      expect(at(STABLE + top + 1).surface - offset).toBeCloseTo(STABLE, 9);
      // Under the blend: the surface of the step (the band-limited query the step's own clearance makes).
      expect(at(STABLE + low - 1).surface - offset).toBeCloseTo(500 + cache, 9);
      expect(at(STABLE + 0.4 * top).surface - offset).toBeCloseTo(500 + cache, 9);
      // Half way down the blend: half way between the two.
      expect(at(STABLE + 0.5 * (top + low)).surface - offset).toBeCloseTo(0.5 * (STABLE + 500 + cache), 6);
    }
    // No step at either end: a metre of altitude moves the read-out's surface by the blend's slope, not by the difference of the two.
    resident = 0;
    const slope = (500 - STABLE) / (top - low);
    expect(Math.abs(at(STABLE + top - 0.5).surface - at(STABLE + top + 0.5).surface)).toBeLessThan(slope);
    expect(Math.abs(at(STABLE + low - 0.5).surface - at(STABLE + low + 0.5).surface)).toBeLessThan(slope);
  });

  it('the terrain regime is decided on the stable surface: the same tick whatever the cache holds', () => {
    const top = s.deps.rules.terrain.requestRadarAltitude;
    for (const cache of [0, 400, -400]) {
      resident = cache;
      const above = at(STABLE + top + 50).island;
      for (let k = 0; k < 5; k++) above.step();
      expect(above.member('alpha')!.terrainRegime).toBe(false);
      const under = at(STABLE + top - 50).island;
      for (let k = 0; k < 5; k++) under.step();
      expect(under.member('alpha')!.terrainRegime).toBe(true);
    }
  });
});

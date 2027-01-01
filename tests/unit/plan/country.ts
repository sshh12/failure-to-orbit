/** The shipped library with a ferry, a pier with a sheltered basin and a country to drive in, and the planner's world over it. */
import type { DefLibrary, PartDef } from '@/core/contracts/defs';
import type { Capabilities, PlanWorld } from '@/core/contracts/plan';
import type { TerrainProvider } from '@/core/contracts/terrain';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { latLonToDir } from '@/core/geo/cubeSphere';
import { overPlane, tangentFrame, type TangentFrame } from '@/core/geo/tangentPlane';
import { v3, type Vec3 } from '@/core/math/vec3';
import { worldOf, type WorldDeps } from '@/plan/universe';
import { createBodySystem } from '@/sim/bodies';
import { WorldRoster } from '@/sim/world/roster';
import { flatTerrain } from '../session/fixtures';
import { DECK, labDefs } from '../world/lab';

export const DEG = Math.PI / 180;
export const SITE = 'ka-lae';
/** East of this, m from the site, the test's land falls into the sea. */
export const SHORE = 1100;

export async function countryDefs(): Promise<DefLibrary> {
  const defs = await loadDefs(fsDefSource());
  const lab = labDefs();
  const hull = structuredClone(lab.parts['hull'] as PartDef);
  hull.form!.drive.push({ id: 'side', outline: [[-18, -80, 2], [-18, 80, 2], [-40, 80, 2], [-40, -80, 2]], surface: 'deck', role: 'berth', axis: [[-30, -80, 2], [-30, 80, 2]] });
  const hut = structuredClone(lab.parts['bow'] as PartDef);
  for (const d of hut.form!.drive) d.surface = defs.surfaces.default;
  hut.form!.solids.push({ kind: 'box', at: [0, 0, 3], size: [60, 20, 6], surface: defs.surfaces.default } as never);
  const { lat, lon } = { lat: defs.sites[SITE]!.location.latDeg, lon: defs.sites[SITE]!.location.lonDeg };
  const sites = { ...defs.sites, [SITE]: { ...defs.sites[SITE]!, calms: [{ latDeg: lat, lonDeg: lon + 0.05, inner: 400, outer: 900, factor: 0.2 }] } };
  return { ...defs, sites, parts: { ...defs.parts, hull, bow: lab.parts['bow']!, hut }, vehicles: { ...defs.vehicles, ferry: lab.vehicles['ferry']!, hut: { ...lab.vehicles['ferry']!, id: 'hut', kind: 'structure', parts: [{ ...lab.vehicles['ferry']!.parts[0]!, id: 'house', def: 'hut' }] } } } as DefLibrary;
}

export interface Place {
  plane: TangentFrame;
  radius: number;
  /** A point so many metres east and north of the site, `height` over the reference radius. */
  at(east: number, north: number, height?: number): Vec3;
  /** Back again. */
  flat(p: Vec3): [number, number];
}

export function placeOf(defs: DefLibrary, site = SITE): Place {
  const { location, bodyId } = defs.sites[site]!;
  const { radius } = defs.bodies[bodyId]!;
  const plane = tangentFrame(latLonToDir(location.latDeg * DEG, location.lonDeg * DEG));
  return {
    plane, radius,
    at: (east, north, height = 10) => v3.scale(overPlane(plane, radius, east, north), radius + height),
    flat: (p) => [(v3.dot(p, plane.east) * radius) / v3.len(p), (v3.dot(p, plane.north) * radius) / v3.len(p)],
  };
}

/** Level land with the sea to the east. */
export function landOf(defs: DefLibrary): TerrainProvider {
  const { flat } = placeOf(defs);
  const height = (_body: string, dir: Vec3): number => (flat(dir)[0] < SHORE ? 10 : -30);
  return { ...flatTerrain(defs), heightAt: height, stableHeightAt: height };
}

export function worldIn(defs: DefLibrary, more: Partial<WorldDeps> = {}): ReturnType<typeof worldOf> {
  const terrain = more.terrain ?? landOf(defs);
  return worldOf({
    defs, terrain,
    system: createBodySystem(defs),
    liveTick: () => 0,
    craftAt: () => null,
    about: () => [],
    town: () => null,
    towns: () => [],
    upMs: () => 0,
    roster: new WorldRoster(defs, { slot: () => null, ground: (body, dir) => terrain.heightAt(body, dir), settlement: () => null }),
    empty: () => true,
    free: () => true,
    ...more,
  });
}

export const JEEP = {
  size: { radius: 3, length: 4.2, width: 2, below: 0.8 },
  ground: { wheelbase: 2.4, turnRadius: 5, road: 25, rough: 10, grade: 0.5, lateral: 5, clearance: 0.3, range: 1e5, fuel: null, axle: -1.2, ahead: 3.3, behind: 0.9, width: 2, over: 0.8 },
  sea: null, air: null, space: null,
} as unknown as Capabilities;

export const FERRY = { ...JEEP, size: { radius: 100, length: 200, width: 36, below: 8 }, ground: null, sea: { beam: 36, draught: 8, turnRadius: 300 } } as unknown as Capabilities;

export { DECK };

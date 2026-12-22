/**
 * Fixtures of the tests of THE GROUND OF AN AWAY BODY (review 1 of solar-system-sim, finding 1; hand-off 1.5,
 * invariant 12): the staged, Sun-rooted library on the baked tiles, with a terrain authority that serves the
 * body of a test LAZILY (it is loaded when the island holds it) or PRELOADED, and the review's pass: a conic
 * whose periapsis lies under the highest ground of a body.
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import type { DefLibrary } from '@/core/contracts/defs';
import { v3, type Vec3 } from '@/core/math/vec3';
import { quat } from '@/core/math/quat';
import type { BodySystem } from '@/sim/bodies/bodySystem';
import { utOfTick } from '@/sim/clock';
import { makeOrbit, propagate, type Orbit } from '@/sim/orbit/kepler';
import type { TerrainAuthority } from '@/terrain';
import { createRealTerrain, repoRoot, tilesRoot } from '../../../tools/sim/realWorld';

/** True when the tile sets of these bodies are baked (the tests are skipped without them). */
export const hasTiles = (...ids: string[]): boolean => ids.every((id) => existsSync(path.join(tilesRoot, id, 'manifest.json')));

/** True when every body with terrain has its tile set: a session on `createRealTerrain` with no `bodies` reads them all. */
export const hasAllTiles = (): boolean => {
  const dir = path.join(repoRoot, 'data', 'defs', 'bodies');
  const tilesets = readdirSync(dir).flatMap((f) => (JSON.parse(readFileSync(path.join(dir, f), 'utf8')) as { terrain?: { tileset?: string } }).terrain?.tileset ?? []);
  return hasTiles(...tilesets);
};

/** A provider that serves `bodyId` alone, lazily (`lazy`: nothing of it in memory until a slot holds it) or resident from the start. */
export function terrainOf(defs: DefLibrary, bodyId: string, lazy: boolean): Promise<TerrainAuthority> {
  return createRealTerrain(defs, { bodies: [bodyId], preload: lazy ? 'launchSystems' : [bodyId] });
}

/** `n` directions spread evenly over the sphere (a Fibonacci lattice). */
export function lattice(n: number): Vec3[] {
  const out: Vec3[] = [];
  const golden = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < n; i++) {
    const z = 1 - (2 * i + 1) / n;
    const s = Math.sqrt(1 - z * z);
    out.push({ x: s * Math.cos(golden * i), y: s * Math.sin(golden * i), z });
  }
  return out;
}

/** The highest point of the stable surface of a body on a lattice of 40,000 directions (the body is loaded in `terrain`). */
export function summitOf(terrain: TerrainAuthority, bodyId: string): { dir: Vec3; height: number } {
  let best = { dir: { x: 1, y: 0, z: 0 }, height: -Infinity };
  for (const dir of lattice(40_000)) {
    const height = terrain.stableHeightAt(bodyId, dir, 0);
    if (height > best.height) best = { dir, height };
  }
  return best;
}

/**
 * The review's pass (its probe F7): a conic about `bodyId` whose periapsis is `clearance` metres above the
 * datum over the body-fixed direction `over`, flown through at `speed` there, and its state at `tick`, the tick
 * at which it is `startAltitude` metres up on the way in.
 */
export function passOver(system: BodySystem, bodyId: string, over: Vec3, clearance: number, speed: number, startAltitude: number, tick: number): { orbit: Orbit; r: Vec3; v: Vec3; periapsisUt: number } {
  const body = system.body(bodyId);
  const rp = body.radius + clearance;
  const ut0 = utOfTick(tick);
  // The time from the start to the periapsis is a property of the conic's shape alone: found on a conic through any direction.
  const probe = makeOrbit(bodyId, body.mu, { x: rp, y: 0, z: 0 }, { x: 0, y: speed, z: 0 }, 0);
  let lo = 0;
  let hi = 0.5 * (probe.period ?? 4e6);
  for (let k = 0; k < 80; k++) {
    const mid = 0.5 * (lo + hi);
    if (v3.len(propagate(probe, -mid).r) < body.radius + startAltitude) lo = mid;
    else hi = mid;
  }
  const periapsisUt = ut0 + hi;
  const up = quat.rotate(system.orientation(bodyId, periapsisUt), over);
  const pole = quat.rotate(system.orientation(bodyId, periapsisUt), { x: 0, y: 0, z: 1 });
  let along = v3.cross(pole, up);
  along = v3.len(along) > 1e-6 ? v3.normalize(along) : v3.anyOrthogonal(up);
  const orbit = makeOrbit(bodyId, body.mu, v3.scale(up, rp), v3.scale(along, speed), periapsisUt);
  const start = propagate(orbit, ut0);
  return { orbit, r: start.r, v: start.v, periapsisUt };
}

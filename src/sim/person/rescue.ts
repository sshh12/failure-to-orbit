/**
 * WHO CANNOT HELP THEMSELVES IS FETCHED: aboard the nearest ship that has a place for it, or onto the nearest shore. It is judged once,
 * by the authoritative island, from what is near then.
 */
import type { FrameRef } from '@/core/contracts/frames';
import type { PersonMode } from '@/core/contracts/person';
import { v3, type Vec3 } from '@/core/math/vec3';
import { sinCos, TURN } from './turns';

/** Nobody is fetched over more than this, m. */
export const FETCHED_WITHIN = 2000;
/** Rings about somebody on which a shore is looked for, m, and the places on each. */
const RINGS = [15, 30, 60, 120, 250, 500, 1000, 1500, FETCHED_WITHIN];
const PLACES = 24;
/** Height of a shore over the highest water, m. */
const DRY = 0.5;

/** Those who may ask for it: everybody else has their feet, their hands or their seat. */
export const astray = (mode: PersonMode): boolean => mode === 'swim' || mode === 'float' || mode === 'air' || mode === 'down';

/** A mark somebody can be put at: where, and how far that is from them. */
export interface Berth {
  frame: FrameRef;
  p: Vec3;
  away: number;
}

export const nearest = (berths: readonly Berth[]): Berth | null => berths.reduce<Berth | null>((best, b) => (b.away <= FETCHED_WITHIN && (best === null || b.away < best.away) ? b : best), null);

/** The nearest dry place round `at` (axes of the body): `land` says how high the ground stands over the water in a direction, `radius` of the water. */
export function shoreNear(at: Vec3, radius: number, land: (dir: Vec3) => number): Vec3 | null {
  const up = v3.normalize(at);
  const side = v3.anyOrthogonal(up);
  const ahead = v3.cross(up, side);
  const sc = { s: 0, c: 1 };
  for (const ring of RINGS) {
    let best: { dir: Vec3; high: number } | null = null;
    for (let i = 0; i < PLACES; i++) {
      sinCos(Math.round((i * TURN) / PLACES), sc);
      const dir = v3.normalize(v3.addScaled(v3.addScaled(v3.scale(up, radius), side, ring * sc.c), ahead, ring * sc.s));
      const high = land(dir);
      // (Of a ring the lowest that is dry: the beach and not the cliff.)
      if (high > DRY && (best === null || high < best.high)) best = { dir, high };
    }
    if (best !== null) return v3.scale(best.dir, radius + best.high);
  }
  return null;
}

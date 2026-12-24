/**
 * WATER AT A POINT. Whether there is sea under a hull is asked where each part of it is, not once for the whole ship: she lies
 * afloat at a pier although the crane beside her, or her own bow line, is over land.
 */
import type { OceanDef } from '@/core/contracts/defs';
import { seaHeight, seaSample, type Calm, type SeaSample } from '@/core/geo/oceanSwell';
import type { Vec3 } from '@/core/math/vec3';

/** The sea of one body. Heights are metres above the body's reference radius, directions body-fixed units, `ut` seconds. */
export interface Sea {
  density: number;
  /** Still water, and the highest the swell can stand over it. */
  level: number;
  crest: number;
  height(dir: Vec3, ut: number): number;
  sample(dir: Vec3, ut: number, out: SeaSample): SeaSample;
}

/** The sea of a body of `mu` and `radius`, sheltered where its places say so. */
export function seaOf(ocean: OceanDef, mu: number, radius: number, calms: readonly Calm[]): Sea {
  const gravity = mu / (radius * radius);
  const at = radius + ocean.seaLevel;
  return {
    density: ocean.density,
    level: ocean.seaLevel,
    crest: ocean.swell.reduce((a, c) => a + Math.abs(c.amplitude), 0),
    height: (dir, ut) => ocean.seaLevel + seaHeight(ocean.swell, calms, gravity, at, dir, ut),
    sample: (dir, ut, out) => {
      seaSample(ocean.swell, calms, gravity, at, dir, ut, out);
      out.height += ocean.seaLevel;
      return out;
    },
  };
}

/** Ticks a floating point goes on with what it knows of the bottom, and how far it may move in them, m. */
const KEEP_TICKS = 4;
const KEEP_WITHIN = 5;

/** What one floating point (a buoyancy sphere, a station of a hull) keeps between steps of what lies under it. */
export interface Fathom {
  /** Four ticks as one, so that everybody who steps the same craft asks at the same instants; NaN = never asked. */
  asked: number;
  /** Where, body-fixed. */
  x: number;
  y: number;
  z: number;
  /** The bottom there, m above the reference radius. */
  bottom: number;
}
export const newFathom = (): Fathom => ({ asked: NaN, x: 0, y: 0, z: 0, bottom: 0 });

/**
 * Height of the water under a point of the body, or -Infinity where the ground stands out of it. `ground` is asked at most once
 * in four ticks for a point that stays about where it was. `radius`: of the body.
 */
export function waterUnder(sea: Sea, ground: (dir: Vec3) => number, at: Fathom, dir: Vec3, radius: number, tick: number, ut: number): number {
  const turn = Math.floor(tick / KEEP_TICKS);
  const far = Math.hypot(dir.x - at.x, dir.y - at.y, dir.z - at.z) * radius > KEEP_WITHIN;
  if (at.asked !== turn || far) {
    at.asked = turn;
    at.x = dir.x;
    at.y = dir.y;
    at.z = dir.z;
    at.bottom = ground(dir);
  }
  const water = sea.height(dir, ut);
  return at.bottom < water ? water : -Infinity;
}

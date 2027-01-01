/**
 * The flights of the crushed-gear cases (crushedGear.test.ts): the lander of the landing cases
 * (meridian-lunar at touchdown mass, as landing-water.test.ts makes it) dropped upright onto flat ground or onto a slope,
 * every piece it makes flown with it, and at every tick where each part's lowest point is against the terrain.
 *
 * A PART'S LOWEST POINT is the lowest of its contact geometry as it stands: every structural probe's sphere, and every
 * leg's pad where its strut puts it - the deployed foot moved up the strut by the leg's `compression` (the rule the picture
 * draws a leg by: src/render/vehicle/parts/lander.ts `legPose`); for a collapsed leg that is the length it was crushed by.
 * (A part's bounds are not its shape: the gear's bounding cylinder reaches 5 cm below its pads on the craft's axis, and a
 * strut in its stroke is shorter than they are - at a soft touchdown of 3.8 m/s they stand 0.38 m in the ground.)
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { SimEvent } from '@/core/contracts/sim';
import { hashText } from '@/core/defs/hash';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { assembleVessel, stateHash, stepVessel, structureOf, type Vessel } from '@/sim/vessel';
import { REST } from './trajectory-fixtures/fixtures';
import { controls, DT, EARTH_MU, EARTH_RADIUS, makeEnv, MOON_MU, MOON_RADIUS, type FakeEnv } from './helpers';

/** The Moon with a plane rising toward +X at `deg` (0: flat). */
export function moonSlope(deg: number): FakeEnv {
  const t = Math.tan(deg * DEG);
  return makeEnv({ mu: MOON_MU, radius: MOON_RADIUS, terrain: (d) => t * MOON_RADIUS * d.x, friction: 0.7 });
}

/** A flat body of Earth's size and gravity, no air (a set-down its legs cannot bear: the strut pushed past its stroke). */
export function earthFlat(): FakeEnv {
  return makeEnv({ mu: EARTH_MU, radius: EARTH_RADIUS, friction: 0.7 });
}

/** The lander at touchdown mass (descent stage 7 % full), legs down. */
export function lander(defs: DefLibrary): Vessel {
  const v = assembleVessel(defs, 'meridian-lunar', { stagesAlreadyFired: 6 });
  for (const p of v.parts) if (p.def.id === 'heron-descent-stage') p.resources = p.resources.map((x, i) => (i < 2 ? x * 0.07 : x));
  return v;
}

function lowestFoot(v: Vessel): number {
  let low = Infinity;
  for (const lg of structureOf(v).fitted.legs) for (const pr of lg.probes) low = Math.min(low, pr.y - pr.radius);
  return low;
}

/** Upright above a slope of `slopeDeg` (rising toward +X), its first pad `gap` above the ground, descending at `vDown`. */
export function dropUpright(defs: DefLibrary, env: FakeEnv, slopeDeg: number, gap: number, vDown: number): Vessel {
  const v = lander(defs);
  const legs = defs.parts['heron-landing-legs']!.modules[0]!;
  if (legs.type !== 'legs') throw new Error('no legs');
  const footX = Math.max(...legs.legs.map((l) => l.footDeployed[0]));
  v.r = { x: 0, y: env.radius - lowestFoot(v) + Math.tan(slopeDeg * DEG) * (footX + 0.4) + gap, z: 0 };
  v.v = v3.add(v3.cross(env.spin, v.r), { x: 0, y: -vDown, z: 0 });
  v.w = quat.rotateInv(v.q, env.spin);
  return v;
}

const heightAbove = (env: FakeEnv, v: Vessel, local: Vec3): number => {
  const p = v3.add(v.r, quat.rotate(v.q, local));
  const pl = v3.len(p);
  return pl - env.radius - env.terrainHeight(v3.scale(p, 1 / pl));
};

/** Per part (by index): the height of its lowest point above the terrain (negative: below it), m. */
export function lowestOfParts(env: FakeEnv, v: Vessel): number[] {
  const st = structureOf(v);
  const low = v.parts.map(() => Infinity);
  for (const pr of st.probes) low[pr.part] = Math.min(low[pr.part]!, heightAbove(env, v, pr) - pr.radius);
  for (const lg of st.fitted.legs) {
    if (lg.state.deploy < 0.999) continue;
    for (let l = 0; l < lg.probes.length; l++) {
      const pr = lg.probes[l]!;
      const s = lg.strut[l]!;
      const c = lg.state.compression[l]!;
      low[pr.part] = Math.min(low[pr.part]!, heightAbove(env, v, { x: pr.x + s.x * c, y: pr.y + s.y * c, z: pr.z + s.z * c }) - pr.radius);
    }
  }
  return low;
}

export interface Flight {
  /** The deepest any part of any vessel of the flight stood below the terrain at any tick (negative), m, and where. */
  deepest: number;
  deepestAt: string;
  /** The touchdown event's tick (ticks count from 1 after the first step). */
  touchdown: number;
  /** The events of the flight with their tick (`rcsPulse` left out). */
  events: { tick: number; e: SimEvent }[];
  /** Every vessel of the flight: the lander first, then every piece in the order it was made. */
  set: Vessel[];
  /** The tick at which each vessel of the set fell asleep on the ground (-1: never). */
  asleepAt: number[];
  /** A digest of the lander's state hash at every tick (`stateHash`, the codec body); '' when not asked for. */
  digest: string;
  /** What broke and when, one line. */
  table: string;
}

/**
 * Fly the set from `v` for `seconds` with neutral controls (every piece stepped in the tick it was made, as `runAll`);
 * `digest`: hash the lander's state at every tick, asleep when it was in the recordings.
 */
export function fly(env: FakeEnv, v: Vessel, seconds: number, digest: boolean): Flight {
  const neutral = controls();
  const set: Vessel[] = [v];
  const asleepAt: number[] = [-1];
  const events: { tick: number; e: SimEvent }[] = [];
  const hashes: string[] = [];
  let deepest = Infinity;
  let deepestAt = '';
  const steps = Math.round(seconds / DT);
  for (let i = 0; i < steps; i++) {
    const tick = i + 1;
    for (let k = 0; k < set.length; k++) {
      const w = set[k]!;
      if (w.destroyed) continue;
      const res = stepVessel(w, env, neutral, DT, digest ? { mode: 'authoritative', rest: REST } : undefined);
      for (const e of res.events) if (e.type !== 'rcsPulse') events.push({ tick, e });
      for (const s of res.spawned) {
        set.push(s);
        asleepAt.push(-1);
      }
    }
    env.advance(DT);
    for (let k = 0; k < set.length; k++) {
      const w = set[k]!;
      if (w.destroyed || w.parts.length === 0) continue;
      if (asleepAt[k]! < 0 && w.hold?.kind === 'asleep') asleepAt[k] = tick;
      if (asleepAt[k]! >= 0 && w.hold?.kind !== 'asleep') asleepAt[k] = -1;
      const low = lowestOfParts(env, w);
      for (let p = 0; p < low.length; p++) {
        if (low[p]! < deepest) {
          deepest = low[p]!;
          deepestAt = `${k === 0 ? 'the lander' : `piece ${k}`}'s ${w.parts[p]!.instanceId} at tick ${tick}`;
        }
      }
    }
    if (digest) hashes.push(v.destroyed ? 'destroyed' : stateHash(v));
  }
  const td = events.find((x) => x.e.type === 'touchdown');
  const touchdown = td ? td.tick : -1;
  const name = (e: SimEvent): string => ('partId' in e && typeof e.partId === 'string' ? `(${e.partId.split('/').pop()!})` : '');
  const broke = events.filter((x) => x.e.type === 'jointBroken' || x.e.type === 'partDestroyed' || x.e.type === 'explosion' || x.e.type === 'crewLost');
  const ends = set.map((w, k) => (w.destroyed || w.parts.length === 0 ? `${k === 0 ? 'lander' : `piece ${k}`} destroyed` : `${k === 0 ? 'lander' : `piece ${k}`} ${w.parts.length} parts ${asleepAt[k]! >= 0 ? `asleep from +${asleepAt[k]! - touchdown}` : 'NOT ASLEEP'}`));
  const table = `${broke.map((x) => `${x.e.type}${name(x.e)}@+${x.tick - touchdown}`).join(' ')}; at the end: ${ends.join(', ')}; deepest ${deepest.toFixed(3)} m (${deepestAt})`;
  return { deepest, deepestAt, touchdown, events, set, asleepAt, digest: digest ? hashText(hashes.join(',')) : '', table };
}

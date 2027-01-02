/**
 * AN EMPTY CRAFT NOBODY NEEDS, out of the way for good: off the port, clear of everybody, and with one push down into the air, or where
 * there is none onto ground on which nobody has anything.
 */
import type { CraftId } from '@/core/contracts/ids';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { Capabilities, Goal, PlanState, PlanWorld, SeenCraft } from '@/core/contracts/plan';
import { clamp } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { BodyInfo, BodySystem } from '@/sim/bodies';
import { latLonAltAt } from '@/sim/frames/bodyFrames';
import { makeOrbit, nextRadiusCrossing, propagate, timeOfTrueAnomaly, type Orbit } from '@/sim/orbit';
import { conicTrueAnomaly } from '@/core/math/conic';
import { apsidesOf, bodyOf, floorOf, hasGround, inOrbit } from '../body';
import { inTime, planBurn } from '../laws/burn';
import { apsesOf } from '../laws/meet';
import { goesAlong, PASSES, wayPast } from '../laws/queue';
import { toBurn } from '../legs/burn';
import { wayOut } from '../legs/clear-off';
import { metres } from '../say';
import { dvLeft } from '../state';
import { cannotPush, ORBIT } from './orbit';
import { climb, leg, type GoalOf, type Ladder, type No } from './rung';

/** m from any other craft before its engine is lit. */
const CLEAR = 2000;
/** Nobody flies past nearer than this, m, when it is; else it looks again after so long, s. */
const NEAR = 1000;
const LOOKS = 30;
/** The low point it is sent to: this share of the height of the air, or this far under the ground, m. */
const IN_AIR = 0.4;
const UNDER = 60e3;
/** It comes down by itself from under this share of the height of the air. */
const FALLS = 0.6;
/** Nothing anybody has may stand or lie within this of where it hits, m. */
const EMPTY = 50e3;
/** Places round the orbit at which the push is tried; an hour of waiting is worth this much, m/s. */
const TRIES = 36;
const PATIENCE = 20;
/** Out of everybody's way it is this much lower, m, when it has not enough left to come down. */
const LOWER = 20e3;

/** The low point it is to have, m over the reference radius. */
const target = ({ def }: BodyInfo): number => (def.atmosphere ? IN_AIR * def.atmosphere.simTop : (def.terrain?.minElevation ?? 0) - UNDER);

/** Against its way at `ut`, as much as brings its low point to the radius `rp`. */
function brake(own: Orbit, ut: number, rp: number): Vec3 {
  const { r, v } = propagate(own, ut);
  let [low, high] = [0, 1];
  for (let i = 0; i < 40; i++) {
    const half = (low + high) / 2;
    if (apsesOf(makeOrbit(own.bodyId, own.mu, r, v3.scale(v, 1 - half), ut)).rp > rp) low = half;
    else high = half;
  }
  return v3.scale(v, -high);
}

/** Whether nobody has anything where the path comes down: from over the highest ground to under the lowest. */
function isEmpty(w: PlanWorld, body: BodyInfo, path: Orbit, from: number): boolean {
  const { minElevation = 0, maxElevation = 0 } = body.def.terrain ?? {};
  return [maxElevation, (minElevation + maxElevation) / 2, minElevation].every((height) => {
    const ut = nextRadiusCrossing(path, body.radius + height, -1, from);
    if (ut === null) return true;
    const { latitude, longitude } = latLonAltAt(w.system as BodySystem, body.id, ut, propagate(path, ut).r);
    return w.empty(body.id, latitude, longitude, EMPTY);
  });
}

function down(s: PlanState, caps: Capabilities, w: PlanWorld, body: BodyInfo): ReturnType<typeof toBurn> | No {
  const now = s.tick / TICKS_PER_SECOND;
  const own = makeOrbit(s.body, body.mu, s.r, s.v, now);
  const can = inTime(s, caps, w);
  const rp = body.radius + target(body);
  const { W } = own.conic;
  // (Places are fixed in the sky, not to now: asked again on its way to one it finds the same.)
  const x = v3.normalize(v3.reject(Math.abs(W.x) < 0.9 ? v3.unitX() : v3.unitY(), W));
  const y = v3.cross(W, x);
  let best: { ut: number; dv: Vec3; cost: number } | null = null;
  let late = false;
  for (let i = 0; i < TRIES; i++) {
    const angle = (2 * Math.PI * i) / TRIES;
    const ut = timeOfTrueAnomaly(own, conicTrueAnomaly(own.conic, v3.addScaled(v3.scale(x, Math.cos(angle)), y, Math.sin(angle))), now);
    if (ut === null) continue;
    const dv = brake(own, ut, rp);
    const cost = v3.len(dv) + (PATIENCE * (ut - now)) / 3600;
    if (best !== null && cost >= best.cost) continue;
    // (One that comes too soon now comes round again.)
    const at = can(ut, dv) ? ut : own.period === null ? null : ut + own.period;
    if (at === null) {
      late = true;
      continue;
    }
    const again = v3.len(dv) + (PATIENCE * (at - now)) / 3600;
    if (best !== null && again >= best.cost) continue;
    const p = propagate(own, at);
    if (!body.def.atmosphere && !isEmpty(w, body, makeOrbit(s.body, body.mu, p.r, v3.add(p.v, dv), at), at)) continue;
    best = { ut: at, dv, cost: again };
  }
  if (best === null) return late ? cannotPush(caps, 'It is too late to bring it down.') : { no: 'It would come down near something wherever it is let fall.' };
  const { ut, dv } = best;
  const p = propagate(own, ut);
  const b = planBurn(s, caps, w, { why: 'deorbit', ut, mu: body.mu, r: p.r, v: p.v, dv });
  const short = b.by === 'main' ? dvLeft(s) < v3.len(dv) : Object.entries(b.kg).some(([resource, kg]) => (s.resources[resource] ?? 0) < kg);
  if (!short) return toBurn(s, caps, w, { why: 'deorbit', ut, dv });
  const { pe, ap } = apsidesOf(s, body);
  const lower: Goal = { kind: 'orbit', body: s.body, pe: pe - LOWER, ap: ap - LOWER, plane: 'any' };
  const no = 'It has too little left to burn to come down.';
  return lower.pe > floorOf(body.def) ? { no, missing: [`It can be parked ${metres(LOWER)} lower, out of the way.`], instead: lower } : { no };
}

/** m between the two at their nearest until it has looked again and had time to get out of the way, if neither does anything. */
function comesTo(s: PlanState, other: SeenCraft): number {
  const [at, v] = [v3.sub(other.r, s.r), v3.sub(other.v, s.v)];
  return v3.len(v3.addScaled(at, v, clamp(-v3.dot(at, v) / Math.max(v3.lenSq(v), 1e-9), 0, 2 * LOOKS)));
}

/**
 * Those near it whom somebody flies to another craft or away from there, and who do not come too near. They are gone by themselves: to keep
 * clear of them would be to follow every push they make.
 */
function passing(s: PlanState, w: PlanWorld, others: ReturnType<PlanWorld['around']>): Set<CraftId> {
  const passes = others.filter(({ craft: id, errand }) => {
    const craft = w.craft(id, s.tick);
    if (craft === null || errand === null || errand.to === s.craft || comesTo(s, craft) < PASSES) return false;
    if (errand.to === null || errand.docks) return true;
    const target = w.craft(errand.to, s.tick);
    return target !== null && !goesAlong(target, craft);
  });
  return new Set(passes.map((x) => x.craft));
}

export const DISPOSE: Ladder<GoalOf<'dispose'>> = [
  (s) => (s.configuration['manned'] ? { no: 'Somebody is aboard.' } : s.configuration['loaded'] ? { no: 'It still holds a load.' } : null),
  (s) => (s.landed ? { no: 'It stands on the ground: scrap it where it stands.' } : s.configuration['carried'] ? { no: 'It is held as a load itself.' } : null),
  (s, _caps, w, _goal, began) => {
    const body = bodyOf(w, s.body);
    if (body === null) return { no: 'Nobody knows the body it is at.' };
    if (!body.def.atmosphere && !hasGround(body.def)) return { no: `${body.def.name} has neither air nor ground to come down on.` };
    const { pe } = apsidesOf(s, body);
    const falls = body.def.atmosphere ? pe < FALLS * body.def.atmosphere.simTop : pe < (body.def.terrain?.minElevation ?? 0);
    if (!falls || s.dockedTo !== null || s.stages[0]?.lit === true) return null;
    const now = s.tick / TICKS_PER_SECOND;
    // (What falls toward somebody's town is pushed on while there is something to push with.)
    return body.def.atmosphere || s.tick !== began || isEmpty(w, body, makeOrbit(s.body, body.mu, s.r, s.v, now), now) ? 'done' : null;
  },
  (s, _caps, w, _goal, began) => {
    const { frame, dockedTo } = s;
    if (dockedTo !== null) return leg('configure', 'Undocking', 'Undock', { params: { undock: null, from: dockedTo }, entry: { frame, engines: 'off' }, exit: { frame } });
    const body = bodyOf(w, s.body)!;
    const others = w.around(s.craft, s.tick, NEAR);
    const passes = passing(s, w, others);
    let id = w.near(s);
    if (id !== null && passes.has(id)) {
      const away = (craft: CraftId): number => v3.dist(w.craft(craft, s.tick)?.r ?? s.r, s.r);
      id = others.map((x) => x.craft).filter((x) => !passes.has(x)).sort((a, b) => away(a) - away(b))[0] ?? null;
      // (By the time of a later leg they are past.)
      if (id === null && s.tick === began && inOrbit(s, body)) {
        return leg('wait-for', 'Somebody flies past: it waits', 'Wait until nobody flies past', { entry: { frame }, exit: { frame }, clock: { warp: false, until: s.tick + LOOKS * TICKS_PER_SECOND } });
      }
    }
    const other = id === null ? null : w.craft(id, s.tick);
    if (id === null || other === null || v3.dist(s.r, other.r) >= CLEAR - 1) return null;
    const way = wayPast({ s, w, mu: body.mu, host: id, target: other }, wayOut(v3.sub(s.r, other.r), other));
    return leg('clear-off', 'Backing away', `Back away ${metres(CLEAR)}`, {
      needs: ['slide', 'attitude'],
      at: { kind: 'craft', craft: id },
      params: { from: id, distance: CLEAR, way },
      entry: { frame, engines: 'off' },
      exit: { frame, engines: 'off', distance: [CLEAR - 1, Infinity] },
    });
  },
  (s, caps, w, _goal, began) => {
    const body = bodyOf(w, s.body)!;
    const { pe, ap } = apsidesOf(s, body);
    // From beyond the reach of this body it comes back first.
    if (!Number.isFinite(ap) || body.radius + ap > (body.soiRadius ?? Infinity)) return climb(ORBIT, s, caps, w, { kind: 'orbit', body: s.body, pe: Math.max(floorOf(body.def), pe), ap: Math.max(floorOf(body.def), pe), plane: 'any' }, began);
    return down(s, caps, w, body);
  },
];

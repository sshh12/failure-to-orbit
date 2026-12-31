/**
 * FROM ONE BODY TO ANOTHER: up to the body both belong to and down again, one body at a time. Each step is a coast to the best moment, a
 * push that leaves, and small ones on the way that keep the low point it comes to where it is wanted.
 */
import type { BodyDef, BodyId } from '@/core/contracts/defs';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { Capabilities, Goal, PlaceRef, PlanState, PlanWorld } from '@/core/contracts/plan';
import { latLonToDir } from '@/core/geo/cubeSphere';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { BodyInfo, BodySystem } from '@/sim/bodies';
import { makeOrbit } from '@/sim/orbit';
import { apsidesOf, bodyAt, bodyOf, floorOf, lowOf, nameOf } from '../body';
import { leastPush } from '../laws/burn';
import { apsesOf, levelSpeed, type Push } from '../laws/meet';
import { arrivalOn, correct, lowAlone, pathTo, toBody, type Aim, type Arrival } from '../laws/transfer';
import { toBurn } from '../legs/burn';
import { coastTo } from '../legs/coast';
import { craftOf } from '../requirements';
import { span } from '../say';
import { dvLeft } from '../state';
import { cannotPush, inRounds, ORBIT, planeOf, poleOf } from './orbit';
import { climb, type GoalOf, type Ladder, type LegDraft, type Rung } from './rung';

/** The low point may be this far off, m; a smaller push than this is not worth it, m/s: nearer to the body the same miss costs more. */
const TOLERANCE = 5e3;
const WORTH = 0.25;
/** A path that takes more than this to be set right leads somewhere else, m/s: while the craft can still wait it looks for a new one. */
const ASTRAY = 200;
/** A plane this far off is set right on the way where that costs less than to turn it there, rad; but not nearer to the body it goes round than this share of its distance. */
const ASLANT = 3 * DEG;
const NEAR = 0.25;
/** So long before the low point the path is looked at again, s; one that is not this much further on is left out. */
const CHECKS = [256, 64, 16, 4, 1, 0.25].map((days) => days * 86400);
const APART = 900;
/** Nearer to the low point than this the engine is wanted for what comes there, s. */
const LAST = 3600;
/** A craft that is to land is in the plane of the place so long after it has come, s. */
const SETTLED = 2 * 3600;
/** A body that goes round this one takes hold of nobody at this share of its distance less its reach; one with less reach than this share of its distance is no matter. */
const CLEAR = 0.8;
const SLIGHT = 0.02;
/** An orbit that goes this many times as far out as is clear of everything is brought in before it waits there. */
const LOOSE = 1.1;
/** A closed orbit that leads out this many times as far as its low point comes from another body. */
const FAR_OUT = 10;

/** What it is worth to a craft that dives into air that its plane leads over the place, m/s per rad; that the place lies where the fall ends; and that it does not meet the air as it turns toward it. */
const ASIDE = 3000;
const OUT_OF_REACH = 2000;
const AGAINST = 150;
/** From here on it is worth a push on the way, m/s. */
const STRAYS = 300;
/** The hour it comes at: so often in a turn of the body, no longer than so many s, it is looked for; the middle of what is in reach is worth m/s per rad, and a day less of a change m/s. */
const LOOKS = 24;
const LONG_DAY = 2 * 86400;
const MIDDLE = 200;
const SOONER = 40;
/** The plane of one that dives is set right from here on, rad: it cannot be turned any more later. */
const DIVES_ASLANT = 0.4 * DEG;
/** That may take this share of what is left in its tanks. */
const AFFORDS = 0.8;

const systemOf = (w: PlanWorld): BodySystem => w.system as BodySystem;
const nowOf = (s: PlanState): number => s.tick / TICKS_PER_SECOND;

// ------------------------------------------------------------------------------------------------ what is wanted there

/** Lowest point an arrival is aimed at: an error of the path still leaves the orbit clear of the ground. */
const least = (body: BodyInfo): number => body.radius + floorOf(body.def) + TOLERANCE;

/** How far out a craft may go round a body with nothing else ever taking hold of it: by how near what goes round here comes, not by where it is now, or an orbit that was clear would not be some days later. */
export function reachOf(system: BodySystem, body: BodyInfo, ut: number): number {
  const children = body.childIds.map((id) => {
    const conic = system.orbitConic(id, ut);
    const distance = conic ? conic.p / (1 + conic.e) : v3.len(system.stateRelParent(id, ut).r);
    const reach = system.body(id).soiRadius ?? 0;
    return reach > SLIGHT * distance ? CLEAR * distance - reach : Infinity;
  });
  return Math.min((body.soiRadius ?? Infinity) / 2, ...children);
}

/** m/s into an orbit between `low` and `high`; a plane that is off is turned far out. */
const caught = ({ mu }: BodyInfo, low: number, high: number, far: number): Aim['after'] => (speed, off) => Math.abs(speed - levelSpeed(mu, Math.min(low, high), Math.max(low, high), low)) + 2 * levelSpeed(mu, low, far, far) * Math.sin(off / 2);

/** Of the planes of this tilt against the equator the nearest that a craft which comes along `way` can fly in; when none can, the nearest to that. */
const leaning = (pole: Vec3, incl: number): Aim['wish'] => (way, _ut, now) => {
  const lean = v3.reject(pole, way);
  const most = v3.len(lean);
  if (!(most > 1e-9)) return now;
  const upright = v3.scale(lean, 1 / most);
  const cos = Math.cos(incl) / most;
  if (Math.abs(cos) >= 1) return v3.addScaled(v3.scale(pole, Math.cos(incl)), v3.normalize(v3.reject(v3.scale(upright, cos), pole)), Math.sin(incl));
  const side = v3.scale(v3.cross(way, upright), Math.sqrt(1 - cos * cos));
  const [a, b] = [1, -1].map((sign) => v3.addScaled(v3.scale(upright, cos), side, sign)) as [Vec3, Vec3];
  return v3.dot(a, now) >= v3.dot(b, now) ? a : b;
};

/** A place on the ground as a direction that turns with its body. */
function groundOf(at: PlaceRef, s: PlanState, w: PlanWorld): Vec3 | null {
  if (at.kind === 'point') return latLonToDir(at.lat, at.lon);
  const place = w.resolve(at, s.tick);
  return place !== null && !('wait' in place) && place.frame.kind === 'body' ? v3.normalize(place.p) : null;
}

/** The plane over a place of the ground at the moment it is wanted, turning as the body does. */
const over = (w: PlanWorld, body: BodyInfo, ground: Vec3, later: number): Aim['wish'] => (way, ut) => {
  const place = quat.rotate(systemOf(w).orientation(body.id, ut + later), ground);
  const normal = v3.cross(way, place);
  if (!(v3.len(normal) > 1e-6)) return null;
  return v3.dot(normal, body.spin) < 0 ? v3.neg(normal) : normal;
};

/**
 * Into the air so that the place lies where such a fall ends: some way beyond the low point, in the plane it comes in, with the body
 * turned to there by then. Where it lies is a matter of the hour it arrives at, and of the day.
 */
function into(w: PlanWorld, body: BodyInfo, ground: Vec3 | null, { beyond, after }: NonNullable<BodyDef['entry']>): Pick<Aim, 'wish' | 'after' | 'astray' | 'hour' | 'day'> {
  if (ground === null) return { wish: () => null, after: () => 0 };
  const [least, most] = beyond.map((x) => x * DEG) as [number, number];
  /** The plane, the same way round as now, and how far beyond the low point the place then lies, rad. */
  const over = (way: Vec3, ut: number, now: Vec3, bend: number): { normal: Vec3; on: number } | null => {
    const place = quat.rotate(systemOf(w).orientation(body.id, ut + after), ground);
    const across = v3.cross(way, place);
    if (!(v3.len(across) > 1e-6)) return null;
    const sign = v3.dot(across, now) < 0 ? -1 : 1;
    return { normal: v3.scale(across, sign), on: sign * v3.angle(way, place) + bend };
  };
  const costs = (...how: Parameters<typeof over>): { astray: number; aside: number } => {
    const found = over(...how);
    if (found === null) return { astray: 0, aside: 0 };
    return { astray: OUT_OF_REACH * Math.max(0, least - found.on, found.on - most) + (v3.dot(found.normal, body.spin) < 0 ? AGAINST : 0), aside: Math.abs(found.on - (least + most) / 2) };
  };
  const turn = Math.min(LONG_DAY, (2 * Math.PI) / Math.max(1e-9, v3.len(body.spin)));
  return {
    wish: (...how) => over(...how)?.normal ?? null,
    after: (_speed, off) => ASIDE * off,
    astray: (...how) => costs(...how).astray,
    day: turn,
    hour: (way, ut, now, bend) => {
      let best = { by: 0, cost: Infinity };
      const look = (by: number): void => {
        const { astray, aside } = costs(way, ut + by, now, bend);
        const cost = astray + MIDDLE * aside + SOONER * Math.abs(by / turn);
        if (cost < best.cost) best = { by, cost };
      };
      for (let i = 0; i <= LOOKS; i++) look(turn * (i / LOOKS - 0.5));
      for (let step = turn / LOOKS / 2; step > 60; step /= 2) for (const by of [best.by - step, best.by + step]) look(by);
      return ut + best.by;
    },
  };
}

/** Where the goal is, and how a craft that comes from another body is to arrive there. `dive`: straight into its air. */
function wanted(goal: Goal, s: PlanState, w: PlanWorld): { aim: Aim; dive: boolean } | null {
  const system = systemOf(w);
  const arriving = (body: BodyInfo, low: number, high: number, wish: Aim['wish']): { aim: Aim; dive: boolean } => ({
    aim: { body: body.id, low, wish, after: caught(body, low, high, reachOf(system, body, nowOf(s))) },
    dive: false,
  });
  const beside = (id: string): { aim: Aim; dive: boolean } | null => {
    const craft = w.craft(id, s.tick);
    const body = craft && bodyOf(w, craft.body);
    if (!craft || !body) return null;
    const orbit = makeOrbit(body.id, body.mu, craft.r, craft.v, nowOf(s));
    const low = Math.max(least(body), apsesOf(orbit).rp);
    return arriving(body, low, Math.max(low, apsesOf(orbit).ra), () => orbit.conic.W);
  };
  const onGround = (at: PlaceRef): { aim: Aim; dive: boolean } | null => {
    const id = bodyAt(w, at, s.tick);
    const body = id === null ? null : bodyOf(w, id);
    if (!body) return null;
    const ground = groundOf(at, s, w);
    const { entry } = body.def;
    if (entry) return { aim: { body: body.id, low: body.radius + entry.periapsis, ...into(w, body, ground, entry) }, dive: true };
    const wish: Aim['wish'] = ground ? over(w, body, ground, SETTLED) : () => null;
    const low = body.radius + lowOf(body.def);
    return arriving(body, low, low, wish);
  };
  switch (goal.kind) {
    case 'orbit': {
      const body = bodyOf(w, goal.body);
      if (body === null) return null;
      const low = Math.max(least(body), body.radius + goal.pe);
      const { plane } = goal;
      const normal = planeOf(goal, s, w, body);
      const wish: Aim['wish'] = normal ? () => normal : typeof plane === 'object' && 'incl' in plane ? leaning(poleOf(w, body, s.tick), plane.incl) : () => null;
      return arriving(body, low, Math.max(low, body.radius + goal.ap), wish);
    }
    case 'meet': {
      const craft = craftOf(goal.with, s);
      return 'id' in craft ? beside(craft.id) : null;
    }
    case 'dock': {
      const at = goal.with;
      const craft = at.kind === 'port' ? craftOf(at.key.craft, s) : at.kind === 'craft' ? craftOf(at.craft, s) : null;
      return craft === null ? onGround(at) : 'id' in craft ? beside(craft.id) : null;
    }
    case 'reach':
      return onGround(goal.at);
    case 'place':
      return onGround(goal.slot);
    default:
      return null;
  }
}

/** The body to go to next: down to the one the goal is about, or to one it goes round; else up. */
function nextBody(system: BodySystem, from: BodyId, to: BodyId): BodyId {
  const line = [to];
  for (let id = system.body(to).parentId; id !== null; id = system.body(id).parentId) line.push(id);
  const at = line.indexOf(from);
  if (at > 0) return line[at - 1]!;
  const parent = system.body(from).parentId!;
  return line[line.indexOf(parent) - 1] ?? parent;
}

/** What to aim at from here: the goal, or on the way to it a low orbit of the body that comes first. */
function aimOf(goal: Goal, s: PlanState, w: PlanWorld): Aim | null {
  const system = systemOf(w);
  const goes = wanted(goal, s, w);
  if (goes === null) return null;
  const next = nextBody(system, s.body, goes.aim.body);
  const here = system.body(s.body);
  let { aim } = goes;
  if (next !== aim.body) {
    const body = system.body(next);
    const low = body.radius + lowOf(body.def);
    const far = reachOf(system, body, nowOf(s));
    const then = nextBody(system, next, aim.body);
    // (To what goes round there it goes on in the plane of that and the same way round, or it would meet it head on.)
    const normal = system.body(then).parentId === next ? system.orbitNormal(then, nowOf(s)) : null;
    aim = { body: next, low, wish: () => normal, after: caught(body, low, far, far) };
  }
  if (next !== here.parentId) return aim;
  // (An orbit as far out as the body it comes from: it goes a little inside of that, or it would never be rid of it.)
  const distance = v3.len(system.stateRelParent(here.id, nowOf(s)).r);
  const inside = distance - 3 * (here.soiRadius ?? 0);
  return Math.abs(aim.low - distance) < distance - inside ? { ...aim, low: inside } : aim;
}

// ------------------------------------------------------------------------------------------------ on the way

/** What is to be done on a path that leads there: a small push, or nothing until it is looked at again. Null: nothing more on the way. */
function follow(s: PlanState, caps: Capabilities, w: PlanWorld, whole: Aim, arrival: Arrival, unbound: boolean): LegDraft | null | 'astray' {
  const left = arrival.ut - nowOf(s);
  const system = systemOf(w);
  const near = system.body(whole.body).parentId === s.body && v3.len(s.r) < NEAR * v3.len(system.stateRelParent(whole.body, nowOf(s)).r);
  const aim = near ? lowAlone(whole) : whole;
  const beside = Math.abs(arrival.low - aim.low) > TOLERANCE;
  const wish = aim.wish(arrival.way, arrival.ut, arrival.normal, arrival.bend);
  const strays = (aim.astray?.(arrival.way, arrival.ut, arrival.normal, arrival.bend) ?? 0) > STRAYS;
  if ((beside || strays || (wish !== null && v3.angle(wish, arrival.normal) > (whole.astray ? DIVES_ASLANT : ASLANT))) && left > LAST) {
    const best = correct(s, caps, w, aim);
    // (Who cannot pay for the plane as well still needs the low point.)
    const push = best !== null && whole.astray && v3.len(best.dv) > AFFORDS * dvLeft(s) ? correct(s, caps, w, { ...aim, wish: () => null }) : best;
    const dv = push === null ? Infinity : v3.len(push.dv);
    if (beside && dv > ASTRAY && !unbound) return 'astray';
    if (push !== null && dv >= Math.max(WORTH, leastPush(s, caps, w))) return toBurn(s, caps, w, { why: 'correct', ...push });
  }
  const check = CHECKS.find((before) => before < left - APART);
  if (check === undefined && s.body === aim.body) return null;
  const until = check === undefined ? arrival.enters + 1 : arrival.ut - check;
  const name = nameOf(w, aim.body);
  const draft = coastTo(s, w, Math.ceil(until * TICKS_PER_SECOND));
  return { ...draft, say: { now: `Coasting to ${name}, there in ${span(left)}`, next: `Coast to ${name}, ${span(until - nowOf(s))}` } };
}

/** For a craft that comes from another body to the one it wants to be at: its path is kept right until it is there. Null: that is not its case, or it is near. */
export const INBOUND: Rung = (s, caps, w, goal) => {
  const to = s.landed ? null : wanted(goal, s, w);
  if (to === null || to.aim.body !== s.body) return null;
  const own = makeOrbit(s.body, systemOf(w).body(s.body).mu, s.r, s.v, nowOf(s));
  const { rp, ra } = apsesOf(own);
  if (own.period !== null && (v3.dot(s.r, s.v) > 0 || ra < FAR_OUT * Math.max(rp, to.aim.low))) return null;
  const arrival = arrivalOn(own, to.aim.low);
  if (arrival.ut <= nowOf(s)) return null;
  const next = follow(s, caps, w, to.aim, arrival, own.period === null || to.dive);
  return next === 'astray' ? null : next;
};

const underWay: Rung = (s, caps, w, goal) => {
  const aim = s.landed ? null : aimOf(goal, s, w);
  if (aim === null) return null;
  const { there } = pathTo(systemOf(w), s, nowOf(s), aim.body);
  if (there === null) return null;
  const { pe, ap } = apsidesOf(s, bodyOf(w, s.body)!);
  const next = follow(s, caps, w, aim, arrivalOn(there.orbit, aim.low), !Number.isFinite(ap) || pe < floorOf(bodyOf(w, s.body)!.def));
  return next === 'astray' ? null : next;
};

/** Into an orbit it can leave from: off the ground, out of a fall, caught where it would fly on, clear of what goes round here. */
const settle: Rung = (s, caps, w, goal, began) => {
  const system = systemOf(w);
  const aim = aimOf(goal, s, w);
  const here = bodyOf(w, s.body)!;
  const { pe, ap } = apsidesOf(s, here);
  const low = lowOf(here.def);
  const orbit = (pe: number, ap: number): ReturnType<Rung> => {
    const next = climb(ORBIT, s, caps, w, { kind: 'orbit', body: here.id, pe, ap, plane: 'any' } satisfies GoalOf<'orbit'>, began);
    return next === 'done' ? null : next;
  };
  if (s.landed || pe < floorOf(here.def)) return orbit(low, low);
  if (aim === null) return null;
  const down = system.body(aim.body).parentId === here.id;
  const far = reachOf(system, here, nowOf(s)) - here.radius;
  if (Number.isFinite(ap)) return !down && ap > LOOSE * far ? orbit(Math.min(pe, far), far) : null;
  const comes = makeOrbit(here.id, here.mu, s.r, s.v, nowOf(s)).conic.tPeriapsis > nowOf(s);
  return comes || down ? orbit(low, far) : null;
};

const leave: Rung = (s, caps, w, goal) => {
  const system = systemOf(w);
  const aim = aimOf(goal, s, w);
  if (aim === null) return null;
  const here = bodyOf(w, s.body)!;
  const own = makeOrbit(here.id, here.mu, s.r, s.v, nowOf(s));
  const floor = here.radius + floorOf(here.def);
  const far = reachOf(system, here, nowOf(s));
  const found = toBody(s, caps, w, own, aim, floor, far, (push) => inRounds(s, own, push, floor, far));
  const name = nameOf(w, aim.body);
  if (found === null) return cannotPush(caps, `I find no way to ${name} from here.`);
  const { why, push } = found;
  const draft = toBurn(s, caps, w, { why, ...push });
  if (draft.kind === 'coast') {
    const wait = span(draft.clock.until! / TICKS_PER_SECOND - nowOf(s));
    return { ...draft, say: { now: `Waiting ${wait} for the way to ${name}`, next: `Wait ${wait} until the way to ${name} is short` } };
  }
  return why === 'transfer' ? { ...draft, say: { now: `Leaving for ${name}`, next: `Leave for ${name}` } } : draft;
};

/** From one body to another: up to the body both belong to, and down again. */
export const ROUTE: Ladder = [underWay, settle, leave];

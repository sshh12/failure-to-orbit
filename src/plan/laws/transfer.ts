/**
 * THE WAY FROM ONE BODY TO ANOTHER: down to a body that goes round this one, across to its neighbour, or up to the one both go round.
 * `toBody` looks for the cheapest moment and place to leave the present orbit and answers with the first push; the last push before it
 * goes is set right by flying it with the engines there are and following the path to its end. `correct` sets a path right on the way.
 * Like every search along an orbit it is asked again after each leg and must then find the same push: places belong to the orbit.
 */
import type { BodyId } from '@/core/contracts/defs';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { Capabilities, PlanState, PlanWorld } from '@/core/contracts/plan';
import { timeFromPeriapsis } from '@/core/math/conic';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { BodySystem } from '@/sim/bodies';
import { hohmannTransferTime, synodicPeriod } from '@/sim/nav/transfer';
import { makeOrbit, nextApsisTime, predictPatchesWithOrbits, soiExitTime, type Orbit, type PatchWithOrbit } from '@/sim/orbit';
import { solveLambert } from '@/sim/orbit/lambert';
import { flown, inTime, planBurn, type Why } from './burn';
import { apsesOf, levelSpeed, placeAt, velocity, type Place, type Push } from './meet';

/** What a path is to come to. */
export interface Aim {
  body: BodyId;
  /** Its low point there, from the centre of the body, m; for a body it comes to from inside, the high one. */
  low: number;
  /** Normal of the plane it should fly in there, for a craft that comes along `way` (unit) with its low point at `ut` in a plane of normal `now`; null: any. */
  wish(way: Vec3, ut: number, now: Vec3): Vec3 | null;
  /** m/s it takes there, with this speed at the low point and its plane this far off the wished one, rad. */
  after(speed: number, off: number): number;
}

/** How a path comes to a body. */
export interface Arrival {
  /** Unit vector along which it comes, the normal of its plane, and distance times level speed. */
  way: Vec3;
  normal: Vec3;
  turning: number;
  /** J/kg about that body. */
  energy: number;
  /** Its low point (or the high one, for a path from inside), from the centre, m, and when it is there. */
  low: number;
  ut: number;
  /** When the body takes hold of it. */
  enters: number;
}

const unit = v3.normalize;
const systemOf = (w: PlanWorld): BodySystem => w.system as BodySystem;
const nowOf = (s: PlanState): number => s.tick / TICKS_PER_SECOND;
const roundTime = (mu: number, r1: number, r2: number): number => 2 * hohmannTransferTime(mu, r1, r2);

// ------------------------------------------------------------------------------------------------ where a path leads

/** Bodies whose pull a path may pass on its way; more of them only when these did not do. */
const PATCHES = [3, 6];

/** The path of a craft that burns no more, as far as `to`, and the part of it about that body. */
export function pathTo(system: BodySystem, s: Pick<PlanState, 'body' | 'r' | 'v'>, ut: number, to: BodyId): { path: PatchWithOrbit[]; there: PatchWithOrbit | null } {
  let path: PatchWithOrbit[] = [];
  for (const maxPatches of PATCHES) {
    path = predictPatchesWithOrbits(system, { bodyId: s.body, r: s.r, v: s.v }, ut, [], { maxPatches }).current;
    const there = path.find((p) => p.patch.bodyId === to);
    if (there) return { path, there };
    if (path.length < maxPatches) break;
  }
  return { path, there: null };
}

/** How the orbit comes to its body from where it is at its epoch. */
export function arrivalOn(o: Orbit, low: number): Arrival {
  const { mu, conic } = o;
  const { e, p, P, Q, W, tPeriapsis } = conic;
  const outward = o.r0m < low;
  let ut = tPeriapsis + (outward && o.period !== null ? o.period / 2 : 0);
  if (o.period !== null) ut += o.period * Math.ceil((o.t0 - ut) / o.period);
  const way = e > 1 ? v3.scale(v3.addScaled(P, Q, Math.sqrt(e * e - 1)), 1 / e) : v3.scale(o.r0, -1 / o.r0m);
  const end = outward ? (o.period === null ? Infinity : p / (1 - e)) : p / (1 + e);
  return { way, normal: W, turning: Math.sqrt(mu * p), energy: (-mu * o.alpha) / 2, low: end, ut, enters: o.t0 };
}

/**
 * What the turning of the path lacks to the wanted low point, and to the wished plane where there is one, as m of low point. Without a
 * wish it is measured in the plane of normal `side`: a path that is moved across the middle of the body then comes by on the other side.
 */
function lackOf(a: Arrival, aim: Aim, mu: number, side: Vec3): number[] | null {
  const speed = Math.sqrt(2 * (a.energy + mu / aim.low));
  if (!(speed > 0)) return null;
  const turning = aim.low * speed;
  const perMetre = Math.max(Math.abs(speed - mu / (aim.low * speed)), 0.1 * speed);
  const wish = aim.wish(a.way, a.ut, a.normal);
  const normal = unit(v3.reject(wish ?? side, a.way));
  const has = v3.scale(a.normal, a.turning);
  const lack = (v3.dot(has, normal) - turning) / perMetre;
  return wish === null ? [lack] : [lack, v3.dot(has, v3.cross(a.way, normal)) / perMetre];
}

// ------------------------------------------------------------------------------------------------ setting a push right

/** So small a push is over in seconds and taken for a blow, m/s: a burn ends in steps larger than the changes that are looked for. */
const BLOW = 10;

/** What the path after a push leads to, flown with the engines there are. */
interface Flight {
  /** Where the path first is under the pull of a body, on its orbit about it. */
  about(body: BodyId): Orbit | null;
  arrival: Arrival | null;
}

function flier(s: PlanState, caps: Capabilities, w: PlanWorld, own: Orbit, aim: Aim, why: Why): (push: Push) => Flight {
  const system = systemOf(w);
  return ({ ut, dv }) => {
    const at = placeAt(own, ut);
    const r = v3.scale(at.up, at.r);
    const blow = v3.len(dv) < BLOW;
    const after = blow ? { body: s.body, r, v: v3.add(at.v, dv) } : flown(s, planBurn(s, caps, w, { why, ut, mu: own.mu, r, v: at.v, dv })).after;
    const { path, there } = pathTo(system, after, 'tick' in after ? nowOf(after) : ut, aim.body);
    return { about: (body) => path.find((p) => p.patch.bodyId === body)?.orbit ?? null, arrival: there && arrivalOn(there.orbit, aim.low) };
  };
}

/** Good enough, m, and the most that is taken for having found it. */
const CLOSE = 200;
const FOUND = 5e3;
const TRIES = 14;
/** No burn is made that is smaller than this, and none ends nearer to what it should be, m/s. */
const FINEST = 0.01;
/** Steps the slopes are read with, m/s. */
const NUDGE = [0.02, -0.02, 0.2, -0.2];
const AXES = [v3.unitX(), v3.unitY(), v3.unitZ()];

/** The smallest change of a push that brings the path to the aim. */
function shoot(fly: (push: Push) => Flight, start: Push, aim: Aim, mu: number): { push: Push; arrival: Arrival } | null {
  const look = (dv: Vec3, side?: Vec3): { dv: Vec3; arrival: Arrival; lack: number[]; size: number } | null => {
    const { arrival } = fly({ ut: start.ut, dv });
    const lack = arrival && lackOf(arrival, aim, mu, side ?? arrival.normal);
    return arrival && lack ? { dv, arrival, lack, size: Math.hypot(...lack) } : null;
  };
  const answer = ({ dv, arrival }: { dv: Vec3; arrival: Arrival }): { push: Push; arrival: Arrival } => ({ push: { ut: start.ut, dv }, arrival });
  let at: ReturnType<typeof look> = look(start.dv);
  for (let i = 0; i < TRIES && at !== null && at.size > CLOSE; i++) {
    const here = at;
    const slopes = AXES.map((axis) => {
      for (const h of NUDGE) {
        const near = look(v3.addScaled(here.dv, axis, h), here.arrival.normal);
        if (near !== null) return near.lack.map((x, j) => (x - here.lack[j]!) / h);
      }
      return here.lack.map(() => 0);
    });
    const step = leastNorm(slopes, here.lack);
    if (step === null) break;
    const change: Vec3 = { x: step[0]!, y: step[1]!, z: step[2]! };
    if (v3.len(v3.add(here.dv, change)) < FINEST) return answer(here);
    let next: ReturnType<typeof look> = null;
    for (let share = 1; share > 0.01 && next === null; share /= 2) {
      const tried = look(v3.addScaled(here.dv, change, share));
      if (tried !== null && tried.size < here.size) next = tried;
    }
    // (No nearer: what is left is less than the end of a burn is off by.)
    if (next === null) return here.size < FOUND || v3.len(change) < FINEST ? answer(here) : null;
    at = next;
  }
  return at !== null && at.size < FOUND ? answer(at) : null;
}

/** The shortest `u` with slopes . u = -lack, for one lack or two. */
function leastNorm(slopes: readonly number[][], lack: readonly number[]): number[] | null {
  let [a, b, d] = [0, 0, 0];
  for (const [x, y = 0] of slopes) [a, b, d] = [a + x! * x!, b + x! * y, d + y * y];
  const [f, g] = lack as [number, number?];
  if (g === undefined) return a > 0 ? slopes.map(([x]) => (-f * x!) / a) : null;
  const det = a * d - b * b;
  if (!(det > 1e-12 * a * d)) return null;
  const [l, m] = [(b * g - d * f) / det, (b * f - a * g) / det];
  return slopes.map(([x, y]) => l * x! + m * y!);
}

/** Moments after now at which a correction may come, s: the first for which the craft can be turned and lit. */
const SOON = [200, 300, 450, 700, 1200, 2400];

/** The small push that brings the path the craft is on to the aim: into the wished plane as well where that is cheaper now than later. Null: none that would. */
export function correct(s: PlanState, caps: Capabilities, w: PlanWorld, aim: Aim): Push | null {
  const system = systemOf(w);
  const own = makeOrbit(s.body, system.body(s.body).mu, s.r, s.v, nowOf(s));
  const { mu } = system.body(aim.body);
  const fly = flier(s, caps, w, own, aim, 'correct');
  const can = inTime(s, caps, w);
  const cost = (found: NonNullable<ReturnType<typeof shoot>>): number => {
    const { way, ut, normal, energy } = found.arrival;
    const wish = aim.wish(way, ut, normal);
    return v3.len(found.push.dv) + aim.after(Math.sqrt(Math.max(0, 2 * (energy + mu / aim.low))), wish ? v3.angle(wish, normal) : 0);
  };
  for (const wait of SOON) {
    const start: Push = { ut: nowOf(s) + wait, dv: v3.zero() };
    const ways = [aim, { ...aim, wish: () => null }].flatMap((to) => shoot(fly, start, to, mu) ?? []);
    const best = ways.sort((a, b) => cost(a) - cost(b))[0];
    if (best === undefined) return null;
    if (can(best.push.ut, best.push.dv)) return best.push;
  }
  return null;
}

// ------------------------------------------------------------------------------------------------ courses

/** A way to the other body that begins at a moment of its own. */
interface Course {
  /** When it is there. */
  arrive: number;
  /** Speed to have at `r` to be on it, and what is to be paid there; null: not from here. */
  from(r: Vec3): { v: Vec3; after: number } | null;
  /** Speed it leaves the body with, once that no longer pulls; null when it goes round that body itself. */
  away: Vec3 | null;
  /** Speed it needs at `r` at `ut` about the body it then goes round. */
  need(r: Vec3, ut: number): Vec3 | null;
}

/** All courses there are, by the moment of leaving and by what else is free. */
interface Courses {
  /** Body the craft goes round on the way. */
  about: BodyId;
  at(ut: number, x: readonly number[]): Course | null;
  /** What to try for the rest when leaving at a moment, and the steps to refine it by, from and to. */
  tries(ut: number): number[][];
  steps: number[];
  fine: number[];
  /** After this long the bodies stand as they do now, s, and in how many parts of it they are looked at. */
  span: number;
  looks: number;
}

/** Speed at `r` on the hyperbola that leaves in the end with `away`, the short way round. */
function toLeave(mu: number, r: Vec3, away: Vec3, floor: number): Vec3 | null {
  const far = v3.len(away);
  const d = v3.len(r);
  const [up, out] = [v3.scale(r, 1 / d), v3.scale(away, 1 / far)];
  const open = 1 + v3.dot(up, out);
  if (open < 1e-6) return null;
  const k = Math.sqrt(mu / (d * open) + (far * far) / 4);
  const v = v3.addScaled(v3.scale(out, k + far / 2), up, k - far / 2);
  return v3.dot(v, up) < 0 && lowPoint(mu, r, v) < floor ? null : v;
}

function lowPoint(mu: number, r: Vec3, v: Vec3): number {
  const h2 = v3.lenSq(v3.cross(r, v));
  return h2 / mu / (1 + Math.sqrt(Math.max(0, 1 + (h2 * (v3.lenSq(v) - (2 * mu) / v3.len(r))) / (mu * mu))));
}

/** What is to be paid at the other body by who comes to it with `v`, seen from it. */
function paid(aim: Aim, mu: number, v: Vec3, ut: number): number {
  const way = unit(v);
  const wish = aim.wish(way, ut, unit(v3.anyOrthogonal(way)));
  return aim.after(Math.sqrt(v3.lenSq(v) + (2 * mu) / aim.low), wish ? Math.abs(Math.asin(Math.max(-1, Math.min(1, v3.dot(wish, way))))) : 0);
}

/** Flight times as shares of the half ellipse between the two orbits. */
const SHARES = [0.2, 0.4, 0.55, 0.7, 0.85, 1, 1.2, 1.4];
/** How a path up begins: speed away from the body it goes to, as a share of the escape speed from it; and its plane against that of the body it leaves, rad. */
const CLIMBS = [-0.6, -0.4, -0.25, -0.1, 0, 0.1];
const TILTS = [0, 0.8, -0.8, 1.6, -1.6, 2.4, -2.4, Math.PI];

/** Rounds two orbits take to stand to each other as before; two that hardly move against each other are not waited for. */
const again = (a: number, b: number): number => Math.min(1.1 / Math.abs(1 / a - 1 / b), 3 * Math.max(a, b));

const periodOf = (system: BodySystem, id: BodyId, ut: number): number => system.orbitConic(id, ut)?.period ?? Infinity;

/** Down to a body that goes round this one. */
function down(system: BodySystem, own: Orbit, aim: Aim, floor: number): Courses {
  const { mu } = own;
  const { mu: pull } = system.body(aim.body);
  const far = v3.len(system.stateRelParent(aim.body, own.t0).r);
  const half = hohmannTransferTime(mu, Math.min(own.r0m, apsesOf(own).rp), far);
  const round = periodOf(system, aim.body, own.t0);
  const span = Math.max(0.55 * round, own.period === null ? 0 : Math.min(again(own.period, round), 3 * round), 3 * (own.period ?? 0));
  return {
    about: own.bodyId,
    at(ut, [arrive]) {
      if (arrive! < ut + 60) return null;
      const there = system.stateRelParent(aim.body, arrive!);
      const arc = (r: Vec3, from: number): { v1: Vec3; v2: Vec3 } | null => solveLambert(mu, r, there.r, arrive! - from, true, own.conic.W);
      return {
        arrive: arrive!,
        away: null,
        from(r) {
          const found = arc(r, ut);
          if (found === null) return null;
          const dips = v3.dot(r, found.v1) < 0 || v3.dot(there.r, found.v2) > 0;
          return dips && lowPoint(mu, r, found.v1) < floor ? null : { v: found.v1, after: paid(aim, pull, v3.sub(found.v2, there.v), arrive!) };
        },
        need: (r, from) => arc(r, from)?.v1 ?? null,
      };
    },
    tries: (ut) => SHARES.map((x) => [ut + x * half]),
    steps: [0.06 * half],
    fine: [Math.min(60, 1e-4 * half)],
    span,
    looks: 30,
  };
}

/** Across to a body that goes round the same one as this. */
function across(system: BodySystem, own: Orbit, aim: Aim, floor: number): Courses {
  const here = system.body(own.bodyId);
  const about = here.parentId!;
  const { mu } = system.body(about);
  const { mu: pull } = system.body(aim.body);
  const [r1, r2] = [own.bodyId, aim.body].map((id) => system.orbitConic(id, own.t0)?.a ?? v3.len(system.stateRelParent(id, own.t0).r)) as [number, number];
  const half = hohmannTransferTime(mu, r1, r2);
  return {
    about,
    at(ut, [arrive]) {
      if (arrive! < ut + 60) return null;
      const from = system.stateRelParent(own.bodyId, ut);
      const there = system.stateRelParent(aim.body, arrive!);
      const normal = unit(v3.cross(from.r, from.v));
      const arc = solveLambert(mu, from.r, there.r, arrive! - ut, true, normal);
      if (arc === null) return null;
      const away = v3.sub(arc.v1, from.v);
      const after = paid(aim, pull, v3.sub(arc.v2, there.v), arrive!);
      return {
        arrive: arrive!,
        away,
        from(r) {
          const v = toLeave(own.mu, r, away, floor);
          return v && { v, after };
        },
        need: (r, t) => solveLambert(mu, r, there.r, arrive! - t, true, normal)?.v1 ?? null,
      };
    },
    tries: (ut) => SHARES.map((x) => [ut + x * half]),
    steps: [0.06 * half],
    fine: [1e-5 * half],
    // (Less than a round: a craft that has waited for its moment would find the one after it cheaper and wait again.)
    span: Math.min(0.9 * synodicPeriod(mu, r1, r2), again(roundTime(mu, r1, r1), roundTime(mu, r2, r2))),
    looks: 72,
  };
}

/** Up to the body that this one goes round. */
function up(system: BodySystem, own: Orbit, aim: Aim, floor: number): Courses {
  const here = system.body(own.bodyId);
  const { mu } = system.body(aim.body);
  /** Speed at `r` toward the wanted low point with `climb` away from the body, in the plane over `r` nearest to `normal`. */
  const falling = (r: Vec3, climb: number, normal: Vec3): Vec3 | null => {
    const d = v3.len(r);
    const level = (aim.low ** 2 * (climb * climb + 2 * mu * (1 / aim.low - 1 / d))) / (d * d - aim.low ** 2);
    const over = v3.scale(r, 1 / d);
    return level > 0 ? v3.addScaled(v3.scale(over, climb), v3.cross(unit(v3.reject(normal, over)), over), Math.sqrt(level)) : null;
  };
  // (Its own plane against the way to go turns with the body it goes round: after half of that round it lies as before.)
  const span = 0.55 * periodOf(system, own.bodyId, own.t0);
  return {
    about: aim.body,
    at(ut, [share, tilt]) {
      const from = system.stateRelParent(own.bodyId, ut);
      const over = unit(from.r);
      const its = unit(v3.cross(from.r, from.v));
      const climb = share! * Math.sqrt((2 * mu) / v3.len(from.r));
      const level = falling(from.r, climb, its);
      if (level === null) return null;
      const arrive = nextApsisTime(makeOrbit(aim.body, mu, from.r, level, ut), v3.len(from.r) < aim.low ? 'apoapsis' : 'periapsis', ut);
      if (arrive === null) return null;
      const free = v3.addScaled(v3.scale(its, Math.cos(tilt!)), v3.cross(its, over), Math.sin(tilt!));
      const wish = aim.wish(v3.neg(over), arrive, free);
      const normal = unit(v3.reject(wish ?? free, over));
      const v = falling(from.r, climb, normal)!;
      const away = v3.sub(v, from.v);
      const after = aim.after(Math.sqrt(v3.lenSq(v) + 2 * mu * (1 / aim.low - 1 / v3.len(from.r))), wish ? v3.angle(wish, normal) : 0);
      return {
        arrive,
        away,
        from(r) {
          const leave = toLeave(own.mu, r, away, floor);
          return leave && { v: leave, after };
        },
        need: (r) => falling(r, climb, normal),
      };
    },
    tries: () => CLIMBS.flatMap((climb) => TILTS.map((tilt) => [climb, tilt])),
    steps: [0.05, 0.4],
    fine: [1e-4, 1e-3],
    span: Number.isFinite(span) ? span : (here.rotation.kind === 'none' ? 0 : 1) * 30 * 86400,
    looks: 30,
  };
}

// ------------------------------------------------------------------------------------------------ leaving

/** The first push onto a course, and all that is paid from then on. */
interface Start {
  why: Why;
  dv: Vec3;
  cost: number;
}
/** One way to get onto a course from a place of the own orbit; `lag`: s from its first push to the leaving. */
interface Manner {
  lag(at: Place): number;
  start(at: Place, course: Course): Start | null;
}

/** What one push more is worth avoiding, m/s. */
const PER_PUSH = 1;

const direct: Manner = {
  lag: () => 0,
  start(at, course) {
    const to = course.from(v3.scale(at.up, at.r));
    if (to === null) return null;
    const dv = v3.sub(to.v, at.v);
    return { why: 'transfer', dv, cost: v3.len(dv) + to.after };
  },
};

/** What is still to be pushed at the low point `low` (unit) of an orbit in the plane of `normal`, and paid after it. */
function outOf(mu: number, low: Vec3, normal: Vec3, rp: number, ra: number, course: Course): number {
  const to = course.from(v3.scale(low, rp));
  return to === null ? Infinity : v3.dist(to.v, v3.scale(v3.cross(normal, low), levelSpeed(mu, rp, ra, rp))) + to.after;
}

/** First out to `far`, where the plane is turned for next to nothing, and away from the low point. */
const raised = (mu: number, far: number): Manner => ({
  lag: (at) => roundTime(mu, at.r, far),
  start(at, course) {
    if (at.r * 1.5 > far || course.away === null) return null;
    const normal = unit(v3.cross(at.up, course.away));
    const then = outOf(mu, at.up, normal, at.r, far, course);
    const dv = v3.sub(velocity(at, at.normal, 0, levelSpeed(mu, at.r, far, at.r)), at.v);
    const turn = 2 * levelSpeed(mu, at.r, far, far) * Math.sin(v3.angle(at.normal, normal) / 2);
    return { why: 'raise', dv, cost: v3.len(dv) + turn + then + 2 * PER_PUSH };
  },
});

const modulo = (x: number, n: number): number => x - n * Math.floor(x / n);

/** The turn at the high point of an oval orbit, and away from the low one. Null: no cheaper than to leave without it. */
const turned = (own: Orbit): Manner => ({
  lag: (at) => modulo(own.conic.tPeriapsis - at.ut, own.period!),
  start(at, course) {
    const { rp, ra } = apsesOf(own);
    if (at.r < 0.99 * ra || course.away === null) return null;
    const normal = unit(v3.cross(course.away, at.up));
    // (The low point turns with the plane, about the place of the push.)
    const beside = v3.dot(own.conic.P, v3.cross(at.normal, at.up));
    const low = v3.addScaled(v3.scale(at.up, v3.dot(own.conic.P, at.up)), v3.cross(normal, at.up), beside);
    const dv = v3.sub(velocity(at, normal, at.climb, at.level), at.v);
    const cost = v3.len(dv) + outOf(own.mu, low, normal, rp, ra, course) + PER_PUSH;
    return cost < outOf(own.mu, own.conic.P, own.conic.W, rp, ra, course) ? { why: 'turn', dv, cost } : null;
  },
});

/** What waiting for as long as the bodies take to stand as before is worth, m/s. */
const PATIENCE = 100;
/** Places of an orbit that are looked at, and how many of the best moments are followed up. */
const PLACES = 18;
const BEST = 4;
/** A pass that costs no more than this over the best is taken when it comes first, m/s: else a craft that has waited for one would wait for the next. */
const SAME = 2;
/** A push is due that comes so soon, s; it may cost so much more than the best, m/s. */
const DUE = 900;
const HELD = 10;
/** Passes it goes back in the end, and on when none can be begun in time or none leads there. */
const EARLIER = 64;
const LATER = [1, 2, 4, 8, 16];
/** How much too late for the best place of a pass it may still be begun, s. */
const LATE = [0, 20, 40, 80, 160, 320, 640];
/** What that may cost, m/s; for more it goes round once more. */
const MORE = 50;

interface Choice {
  manner: Manner;
  /** Moment of the first push, and what else is free. */
  x: number[];
  cost: number;
}

/** Goes from `x` to where `f` is least, by steps that are halved until they are fine. */
function downhill(f: (x: readonly number[]) => number, x: readonly number[], steps: readonly number[], fine: readonly number[]): { x: number[]; cost: number } {
  let at = [...x];
  let cost = f(at);
  for (let share = 1; steps.some((h, i) => h * share > fine[i]!); share /= 2) {
    for (let k = 0, better = true; better && k < 8; k++) {
      better = false;
      for (const [i, h] of steps.entries()) {
        if (h * share <= fine[i]!) continue;
        for (const by of [-h * share, h * share]) {
          const to = [...at];
          to[i]! += by;
          const c = f(to);
          if (c < cost) [at, cost, better] = [to, c, true];
        }
      }
    }
  }
  return { x: at, cost };
}

export interface Leave {
  why: Why;
  push: Push;
  /** m/s from here to where it is going, all pushes. */
  cost: number;
}

/**
 * The first push of the cheapest way to the aim from the orbit the craft is in. `far`: how far out this body holds it undisturbed.
 * `round`: as much of a push as the engine makes in one go; the rest is asked for again from the orbit that makes. Null: there is no way.
 */
export function toBody(s: PlanState, caps: Capabilities, w: PlanWorld, own: Orbit, aim: Aim, floor: number, far: number, round: (push: Push) => Push): Leave | null {
  const system = systemOf(w);
  const here = system.body(own.bodyId);
  const courses = (system.body(aim.body).parentId === here.id ? down : here.parentId === aim.body ? up : across)(system, own, aim, floor);
  const from = own.t0;
  const { period } = own;
  const { rp, ra } = apsesOf(own);
  const patience = PATIENCE / courses.span;
  const manners = [direct];
  if (period !== null && courses.about !== own.bodyId) {
    if (rp * 1.5 < far && ra < far / 1.05) manners.push(raised(own.mu, far));
    if (ra > 1.5 * rp) manners.push(turned(own));
  }

  const start = (manner: Manner, x: readonly number[]): Start | null => {
    const at = placeAt(own, x[0]!);
    const course = x[0]! < from ? null : courses.at(x[0]! + manner.lag(at), x.slice(1));
    const found = course && manner.start(at, course);
    return found && { ...found, cost: found.cost + patience * (course.arrive - from) };
  };
  const costOf = (manner: Manner) => (x: readonly number[]): number => start(manner, x)?.cost ?? Infinity;

  // Every look at how the bodies stand, with the best place to leave from then.
  const rough: Choice[] = [];
  const look = courses.span / courses.looks;
  const keep = (list: Choice[]): void => void (list.length > 0 && rough.push(list.reduce((a, b) => (b.cost < a.cost ? b : a))));
  const places = period === null ? [] : Array.from({ length: PLACES }, (_, i) => (2 * Math.PI * i) / PLACES - Math.PI).map((nu) => {
    const ut = own.conic.tPeriapsis + timeFromPeriapsis(own.conic.e, own.conic.p, own.mu, nu);
    return placeAt(own, ut + period * Math.ceil((from - ut) / period));
  });
  // (Far out the next of them may be days away.)
  if (period !== null) places.push(placeAt(own, from + SOON[0]!));
  if (period !== null && period < 2 * look) {
    // (It is everywhere on its orbit while the bodies hardly move.)
    for (let i = 0; i <= courses.looks; i++) {
      const leaves = from + i * look;
      const seen: Choice[] = [];
      for (const x of courses.tries(leaves)) {
        const course = courses.at(leaves, x);
        if (course === null) continue;
        for (const [m, manner] of manners.entries()) {
          for (const at of places) {
            const first = at.ut + period * Math.max(0, Math.round((leaves - manner.lag(at) - at.ut) / period));
            const cost = (manner.start(at, course)?.cost ?? Infinity) + patience * (course.arrive - from);
            const slot = 2 * m + Number(first < from + DUE);
            if (cost < (seen[slot]?.cost ?? Infinity)) seen[slot] = { manner, x: [first, ...x], cost };
          }
        }
      }
      rough.push(...seen.filter(Boolean));
    }
  } else {
    const moments = period === null ? soonest(system, own, courses.span) : places.flatMap(({ ut }) => Array.from({ length: Math.ceil(courses.span / period) }, (_, k) => ut + k * period));
    for (const ut of moments) {
      for (const manner of manners) keep(courses.tries(ut + manner.lag(placeAt(own, ut))).map((x) => ({ manner, x: [ut, ...x], cost: costOf(manner)([ut, ...x]) })).filter(({ cost }) => cost < Infinity));
    }
  }
  if (rough.length === 0) return null;

  // The best of them, each brought to its best place, flight and pass.
  const along = period === null ? 0.05 * look : period / PLACES;
  const passes = period === null ? 0 : Math.round(look / period / 2);
  const refine = ({ manner, x }: Choice, passes: number, share = 1): Choice => {
    const f = costOf(manner);
    const placed = ([pass, ut, ...rest]: readonly number[]): number[] => [ut! + Math.round(pass!) * (period ?? 0), ...rest];
    const found = downhill((y) => f(placed(y)), [0, ...x], [passes, along * share, ...courses.steps.map((h) => h * share)], [0.5, 0.5, ...courses.fine]);
    return { manner, x: placed(found.x), cost: found.cost };
  };
  rough.sort((a, b) => a.cost - b.cost);
  // (What it has come to is looked at in its own right and held on to: no two searches find the very same.)
  const due = manners.flatMap((m) => rough.find(({ manner, x }) => manner === m && x[0]! < from + DUE) ?? []).map((choice) => refine(choice, 0));
  const found = [...due, ...rough.slice(0, BEST).map((choice) => refine(choice, passes))];
  // (The low point is passed in a minute, days after a turn that is the same all day: a search by even steps does not find both.)
  for (const { manner, x: [ut, ...x] } of [...found]) {
    if (manner !== direct && period !== null) found.push(refine({ manner: direct, x: [ut! + manner.lag(placeAt(own, ut!)), ...x], cost: 0 }, 0, 1 / 8));
  }
  const best = found.reduce((a, b) => (b.cost < a.cost ? b : a));
  /** The same way `k` rounds later, at its best place there. */
  const onPass = (k: number): Choice => refine({ ...best, x: [best.x[0]! + k * (period ?? 0), ...best.x.slice(1)] }, 0, 1 / 8);
  let first = 0;
  if (period !== null) {
    for (let step = 1; step <= EARLIER; step *= 2) if (onPass(first - step).cost < best.cost + SAME) first -= step;
    for (let step = EARLIER; step >= 1; step /= 2) if (onPass(first - step).cost < best.cost + SAME) first -= step;
  }

  const can = inTime(s, caps, w);
  /** The push of a choice, or the next moment at which it can be made for less than `most`; null: neither. */
  const ready = ({ manner, x: [ut, ...x] }: Choice, most: number): Leave | null => {
    for (const late of LATE.filter((t) => t < (period ?? Infinity) / 8)) {
      const at = [ut! + late, ...x];
      const found = start(manner, at);
      if (found === null || found.cost >= most) continue;
      const push: Push = { ut: at[0]!, dv: found.dv };
      const part = round(push);
      // (Only the push that takes it away has to be exact.)
      const whole = manner === direct && part === push;
      const made = whole ? exactly(s, caps, w, own, aim, floor, courses, push, at) : part;
      if (made !== null && can(made.ut, made.dv)) return { why: found.why === 'transfer' && !whole ? 'raise' : found.why, push: made, cost: found.cost };
    }
    return null;
  };
  for (const choice of due.sort((a, b) => a.cost - b.cost)) {
    if (choice.cost > best.cost + (choice.manner === best.manner ? HELD : 0)) continue;
    // (Where a minute more or less is the same it does not wait for the best of them.)
    const now = ready({ ...choice, x: [from + SOON[0]!, ...choice.x.slice(1)] }, choice.cost + SAME);
    const then = ready(choice, choice.cost + MORE);
    if (now !== null || then !== null) return now !== null && !(then !== null && then.push.ut < now.push.ut) ? now : then;
  }
  const later = [first, ...(period === null ? [] : LATER.map((k) => first + k))].map(onPass);
  const soon = Math.min(...later.map((choice) => choice.cost)) + SAME;
  for (const choice of later.sort((a, b) => Number(a.cost > soon) - Number(b.cost > soon) || a.x[0]! - b.x[0]!)) {
    const found = ready(choice, period === null ? Infinity : choice.cost + MORE);
    if (found !== null) return found;
  }
  return null;
}

/** Moments of a path that does not come back: soon, and later and later while the body still holds it. */
function soonest(system: BodySystem, own: Orbit, span: number): number[] {
  const { soiRadius } = system.body(own.bodyId);
  const end = Math.min(own.t0 + span, soiRadius === null ? Infinity : (soiExitTime(own, soiRadius, own.t0) ?? Infinity));
  const out: number[] = [];
  for (let wait = 200; own.t0 + wait < end; wait *= 1.5) out.push(own.t0 + wait);
  return out;
}

const LEADS = 12;
/** m/s beside the course at which it is left to the last step. */
const NEAR = 0.5;

/**
 * The push made exact. The search took the burn for a blow and the pull of a body for a point: what the craft then lacks where it has
 * come free is given to it at the start, until it comes by; and at last the push is changed until it arrives as it should.
 */
function exactly(s: PlanState, caps: Capabilities, w: PlanWorld, own: Orbit, aim: Aim, floor: number, courses: Courses, start: Push, x: readonly number[]): Push | null {
  const fly = flier(s, caps, w, own, aim, 'transfer');
  const course = courses.at(start.ut, x.slice(1))!;
  const at = placeAt(own, start.ut);
  const r = v3.scale(at.up, at.r);
  let { away } = course;
  let push = start;
  let last = Infinity;
  for (let i = 0; i < LEADS; i++) {
    const free = fly(push).about(courses.about);
    const need = free && course.need(free.r0, free.t0);
    if (free === null || need === null) {
      // (It does not come free at all: a little more of it.)
      push = { ut: push.ut, dv: v3.scale(push.dv, 1.01) };
      if (away !== null) away = v3.scale(away, 1.03);
      continue;
    }
    const lack = v3.sub(need, free.v0);
    if (v3.len(lack) < NEAR || (i > 2 && v3.len(lack) > last)) break;
    last = v3.len(lack);
    if (away === null) push = { ut: push.ut, dv: v3.add(push.dv, lack) };
    else {
      away = v3.add(away, lack);
      const v = toLeave(own.mu, r, away, floor);
      if (v === null) return null;
      push = { ut: push.ut, dv: v3.sub(v, at.v) };
    }
  }
  return shoot(fly, push, aim, systemOf(w).body(aim.body).mu)?.push ?? null;
}

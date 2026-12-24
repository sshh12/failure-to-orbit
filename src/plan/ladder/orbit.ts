/**
 * TO AN ORBIT OF A BODY, from its ground or from any other orbit: off whatever it is joined to, up, and then one push after another, each
 * the first of the cheapest way there is from where the craft is.
 */
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { Capabilities, PlanState, PlanWorld } from '@/core/contracts/plan';
import { DEG } from '@/core/math/scalar';
import { quat } from '@/core/math/quat';
import { v3, type Vec3, type Vec3Tuple } from '@/core/math/vec3';
import type { BodyInfo, BodySystem } from '@/sim/bodies';
import { makeOrbit, nextRadiusCrossing, propagate, type Orbit } from '@/sim/orbit';
import { apsidesOf, bodyOf, floorOf, lowOf } from '../body';
import { bestThrust, burning, burnTime, inTime, type Why } from '../laws/burn';
import { apsesOf, toOrbit, toStay, type Bounds, type Push, type Shape } from '../laws/meet';
import { toBurn } from '../legs/burn';
import { coastTo } from '../legs/coast';
import { craftOf } from '../requirements';
import { span } from '../say';
import { ROUTE } from './route';
import { climb, leg, type GoalOf, type Ladder, type LegDraft, type No } from './rung';
import { UNDOCK } from './stay';

type OrbitGoal = GoalOf<'orbit'>;

/** What the leg `ascend` is to end in: a circle this high, in this plane (its normal, axes of the body's sky) or of this tilt, rad; both null: whatever is cheapest. */
export interface ClimbTo {
  height: number;
  normal: Vec3Tuple | null;
  incl: number | null;
}

/** The height is right within the larger of these, m and as a share of it, the plane within this, rad. */
const HEIGHT = 2e3;
const HEIGHT_SHARE = 0.01;
const PLANE = 0.1 * DEG;
/** An hour of waiting is worth this much, m/s. */
const PATIENCE = 0.5;
/** A burn over more of the orbit than this loses too much and is made in several rounds, rad; in so many at most. */
const WIDEST = 0.7;
const ROUNDS = 4;
/** An orbit a craft is caught in leads this share of the way to the edge of the body's reach, where a turn costs little. */
const CAUGHT = 0.1;
/** From lift-off to where half of the climb is flown, s; and how far beside the plane it may begin, rad. */
const HALF_CLIMB = 240;
const BESIDE = 0.5 * DEG;
/** A push this small sets something right that was meant to be right, m/s. */
const CORRECTION = 5;

const systemOf = (w: PlanWorld): BodySystem => w.system as BodySystem;
const poleOf = (w: PlanWorld, body: BodyInfo, tick: number): Vec3 => quat.rotate(systemOf(w).orientation(body.id, tick / TICKS_PER_SECOND), v3.unitZ());

/** The normal of an orbit tilted by `incl` against the equator that has its ascending node at `node`, rad from the sky's x axis along the equator. */
function tilted(pole: Vec3, incl: number, node: number): Vec3 {
  const x = v3.normalize(v3.reject(Math.abs(pole.x) < 0.99 ? v3.unitX() : v3.unitY(), pole));
  const rising = v3.addScaled(v3.scale(x, Math.cos(node)), v3.cross(pole, x), Math.sin(node));
  return v3.normalize(v3.addScaled(v3.scale(pole, Math.cos(incl)), v3.cross(rising, pole), Math.sin(incl)));
}

/** The plane that is asked for; of those of one tilt null, until a craft is in one it can be turned from. */
function planeOf(goal: OrbitGoal, s: PlanState, w: PlanWorld, body: BodyInfo): Vec3 | null {
  const { plane } = goal;
  if (plane === 'any') return null;
  if ('incl' in plane) return plane.node === undefined ? null : tilted(poleOf(w, body, s.tick), plane.incl, plane.node);
  const id = craftOf(plane.of, s);
  const craft = 'id' in id ? w.craft(id.id, s.tick) : null;
  return craft === null || craft.body !== body.id ? null : v3.normalize(v3.cross(craft.r, craft.v));
}

/** What the craft is to fly in, seen from the orbit it is in: of all planes that will do the nearest. */
function shapeOf(goal: OrbitGoal, s: PlanState, w: PlanWorld, body: BodyInfo, own: Orbit): Shape {
  const { W, P } = own.conic;
  let normal = planeOf(goal, s, w, body) ?? W;
  if (typeof goal.plane === 'object' && 'incl' in goal.plane && goal.plane.node === undefined) {
    const pole = poleOf(w, body, s.tick);
    const lean = v3.reject(W, pole);
    // (Over the equator every node will do: the one at the far end of the orbit is the cheapest.)
    const side = v3.len(lean) > 1e-6 ? v3.normalize(lean) : v3.normalize(v3.cross(pole, P));
    normal = v3.addScaled(v3.scale(pole, Math.cos(goal.plane.incl)), side, Math.sin(goal.plane.incl));
  }
  return { rp: body.radius + goal.pe, ra: body.radius + goal.ap, normal };
}

const ownOrbit = (s: PlanState, body: BodyInfo): Orbit => makeOrbit(body.id, body.mu, s.r, s.v, s.tick / TICKS_PER_SECOND);
const room = (wanted: number): number => Math.max(HEIGHT, HEIGHT_SHARE * wanted);
const near = (h: number, wanted: number): boolean => Math.abs(h - wanted) <= room(wanted);

/** Seconds until ground that turns with its body is in the plane, or as near to it as it comes; and how far beside it is now, rad. */
function plane(up: Vec3, body: BodyInfo, normal: Vec3, after: number): { wait: number; beside: number } {
  const rate = v3.len(body.spin);
  if (!(rate > 0)) return { wait: 0, beside: Math.abs(Math.asin(v3.dot(up, normal))) };
  const pole = v3.scale(body.spin, 1 / rate);
  const high = v3.scale(pole, v3.dot(up, pole));
  const flat = v3.sub(up, high);
  const level = v3.dot(high, normal);
  const [cos, sin] = [v3.dot(flat, normal), v3.dot(v3.cross(pole, flat), normal)];
  const reach = Math.hypot(cos, sin);
  const top = Math.atan2(sin, cos);
  const half = reach > Math.abs(level) ? Math.acos(-level / reach) : level > 0 ? Math.PI : 0;
  const round = 2 * Math.PI;
  const waits = [top + half, top - half].map((a) => ((((a - after * rate) % round) + round) % round) / rate);
  return { wait: Math.min(...waits), beside: Math.abs(Math.asin(Math.max(-1, Math.min(1, level + reach * Math.cos(after * rate - top))))) };
}

function lift(s: PlanState, w: PlanWorld, goal: OrbitGoal, body: BodyInfo): LegDraft {
  const normal = planeOf(goal, s, w, body);
  const low = lowOf(body.def);
  const height = Math.min(goal.pe, low);
  const ground = { kind: 'body', body: body.id } as const;
  if (normal !== null && s.landed) {
    const { wait, beside } = plane(v3.normalize(s.r), body, normal, HALF_CLIMB);
    const turn = 2 * Math.sqrt(body.mu / (body.radius + low)) * Math.sin(beside / 2);
    if (beside > BESIDE && turn > (PATIENCE * wait) / 3600) {
      const text = span(wait);
      return leg('wait-for', `Waiting ${text} for the ground to turn under the orbit`, `Wait ${text} until the ground has turned under the orbit`, {
        entry: { frame: ground, landed: true },
        exit: { frame: ground, landed: true },
        clock: { warp: true, until: s.tick + Math.ceil(wait * TICKS_PER_SECOND) },
      });
    }
  }
  const to: ClimbTo = { height, normal: normal && v3.toTuple(normal), incl: typeof goal.plane === 'object' && 'incl' in goal.plane ? goal.plane.incl : null };
  const orbit = { kind: 'orbit', body: body.id } as const;
  return leg('ascend', 'Climbing into orbit', 'Climb into orbit', { needs: ['power', 'attitude'], params: { ...to }, entry: { frame: s.frame }, exit: { frame: orbit, engines: 'off', rate: DEG } });
}

function whyOf(own: Orbit, push: Push): Why {
  const at = propagate(own, push.ut);
  const after = v3.add(at.v, push.dv);
  if (v3.len(push.dv) < CORRECTION) return 'correct';
  const level = v3.len(v3.reject(at.v, v3.normalize(at.r)));
  const across = 2 * level * Math.sin(v3.angle(v3.cross(at.r, at.v), v3.cross(at.r, after)) / 2);
  if (across > 0.7 * v3.len(push.dv)) return 'turn';
  return v3.len(after) > v3.len(at.v) ? 'raise' : 'lower';
}

/** The push, or as much of it as one round should take: what is left is asked for again from the orbit that makes. */
function inRounds(s: PlanState, own: Orbit, push: Push, floor: number): Push {
  const at = propagate(own, push.ut);
  const dv = v3.len(push.dv);
  const around = v3.len(v3.cross(at.r, at.v)) / v3.lenSq(at.r);
  const wide = around * burnTime(s, dv);
  const engine = burning(s)?.stage;
  if (!engine || wide <= WIDEST || (engine.ignitions !== null && engine.ignitions <= Math.ceil(wide / WIDEST))) return push;
  const most = Math.max(WIDEST, wide / ROUNDS) / around;
  let [low, high] = [0, 1];
  for (let i = 0; i < 20; i++) {
    const half = (low + high) / 2;
    if (burnTime(s, half * dv) < most) low = half;
    else high = half;
  }
  const part = v3.scale(push.dv, low);
  const after = makeOrbit(own.bodyId, own.mu, at.r, v3.add(at.v, part), push.ut);
  return after.period !== null && apsesOf(after).rp >= floor ? { ut: push.ut, dv: part } : push;
}

/** How far out an arc may lead before the body no longer holds it, or something that goes round it takes it. */
function reachOf(w: PlanWorld, body: BodyInfo, ut: number): number {
  const children = body.childIds.map((id) => v3.len(systemOf(w).stateRelParent(id, ut).r) * 0.8 - (systemOf(w).body(id).soiRadius ?? 0));
  return Math.min((body.soiRadius ?? Infinity) / 2, ...children);
}

const cannotPush = (s: PlanState, caps: Capabilities): No => ({ no: burning(s) === null && bestThrust(caps).force === 0 ? 'Its engines have nothing to burn.' : 'It has nothing to turn itself with.' });

export const ORBIT: Ladder<OrbitGoal> = [
  (s, _caps, w, goal) => {
    const body = bodyOf(w, goal.body);
    if (body === null || s.body !== goal.body || s.landed) return null;
    const { pe, ap } = apsidesOf(s, body);
    if (!near(pe, goal.pe) || !near(ap, goal.ap)) return null;
    const own = ownOrbit(s, body);
    if (v3.angle(own.conic.W, shapeOf(goal, s, w, body, own).normal) > PLANE) return null;
    const engine = s.stages[0];
    return engine?.lit ? coastTo(s, w, s.tick + Math.ceil((engine.fade + 2) * TICKS_PER_SECOND)) : 'done';
  },
  (s, caps, w, _goal, began) => {
    const frame = s.frame;
    if (s.dockedTo !== null) return leg('configure', 'Undocking', 'Undock', { params: { undock: null, from: s.dockedTo }, entry: { frame, engines: 'off' }, exit: { frame } });
    const clear = climb(UNDOCK, s, caps, w, { kind: 'undock', own: { craft: s.craft, part: '' } }, began);
    return clear === 'done' ? null : clear;
  },
  (s, _caps, w, { plane: of, body }) => {
    const other = typeof of === 'object' && 'of' in of ? craftOf(of.of, s) : null;
    return other && 'id' in other && w.craft(other.id, s.tick)?.body !== body ? { no: 'That craft is not in orbit there.' } : null;
  },
  (s, caps, w, goal, began) => (s.body === goal.body ? null : climb(ROUTE, s, caps, w, goal, began)),
  (s, caps, w, goal) => {
    const body = bodyOf(w, goal.body)!;
    if (s.landed) return lift(s, w, goal, body);
    const own = ownOrbit(s, body);
    const now = s.tick / TICKS_PER_SECOND;
    const to = shapeOf(goal, s, w, body, own);
    const { rp, ra } = apsesOf(own);
    const floor = body.radius + floorOf(body.def);
    const soi = body.soiRadius ?? Infinity;
    const bounds: Bounds = { from: now, floor, ceiling: 1.001 * Math.max(to.ra, Math.min(ra, soi), reachOf(w, body, now)), slack: room(goal.pe) / 4, patience: PATIENCE, can: inTime(s, caps) };
    if (own.period === null || ra >= soi) {
      const far = Number.isFinite(soi) ? CAUGHT * soi : 4 * Math.max(rp, to.ra);
      const way = toStay(own, to, bounds, far);
      if (way === null) return cannotPush(s, caps);
      const caught = rp >= floor || own.conic.tPeriapsis < now;
      return toBurn(s, caps, w, { why: caught ? 'capture' : 'correct', ...way.first });
    }
    if (rp >= floor) {
      const way = toOrbit(own, to, bounds);
      if (way === null) return cannotPush(s, caps);
      const push = inRounds(s, own, way.first, floor);
      return toBurn(s, caps, w, { why: whyOf(own, push), ...push });
    }
    // It comes down again: pushed up in time while it is high, else flown up like a climb.
    const until = v3.len(s.r) < floor ? now : (nextRadiusCrossing(own, floor, -1, now) ?? now);
    const way = until > now ? toOrbit(own, to, bounds, until) : null;
    if (way === null) return lift(s, w, goal, body);
    const seconds = burnTime(s, v3.len(way.first.dv));
    const at = propagate(own, way.first.ut);
    const wide = (seconds * v3.len(v3.cross(at.r, at.v))) / v3.lenSq(at.r);
    return wide > WIDEST || way.first.ut + seconds / 2 > until ? lift(s, w, goal, body) : toBurn(s, caps, w, { why: whyOf(own, way.first), ...way.first });
  },
];

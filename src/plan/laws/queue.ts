/**
 * SEVERAL THAT COME TO ONE STATION AT ONCE. Whoever cannot dock yet waits behind it on its orbit, each at a place of its own, and from there
 * they go in one after the other. Nobody keeps a list: each sees where the others are and what the goals that fly them do there, and by the
 * clock whose turn it is to set out, so two that look at the same moment do not both go.
 */
import type { CraftId } from '@/core/contracts/ids';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { Errand, PlanState, PlanWorld, SeenCraft, SeenPort } from '@/core/contracts/plan';
import { facesFit } from '@/core/defs/sockets';
import { hashU32 } from '@/core/math/hash';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { makeOrbit } from '@/sim/orbit';
import { trailing } from './meet';

/** The first place is this far behind, m, and each of the others so much further; so many are looked at for others. */
export const QUEUE = 1000;
export const PLACE = 200;
const PLACES = 8;
/** So long, s, it is the turn of a place to set out: by the end of it anybody can see who does. */
const TURN = 30;
/** One that is as good as at its place goes along with the station, slower than this, m/s; and nearer than the first place whoever goes slower than this has not begun to move. */
const GOES = 0.2;
const CREEPS = 0.03;
/** Within this angle from the line of the places it comes out on their side, rad; and within this from straight away it leaves, and does not go round the station. */
const SIDE = 45 * DEG;
/** s, twice what the way in takes from the furthest place: whoever is at it still after that holds nobody up any more. */
const LONG = 5400;
/** A hand flies in to a port where it is on the line before that, no further out than this, m, no further beside it than that share of the way or this, m, and comes nearer at no less than this, m/s: so it is through soon, or gone from there. */
const LINE = 200;
const BESIDE = 0.35;
const TOUCHES = 2;
const COMES = 0.05;
/** Nearer to each other than this, m, two that are seen are parts of one vessel. */
const ITSELF = 1;

export interface Station {
  s: PlanState;
  w: PlanWorld;
  /** Pull of the body both go round, m^3/s^2. */
  mu: number;
  host: CraftId;
  target: SeenCraft;
}

/** Somebody else near the station, and what the goal that flies it does at another craft. */
export interface Other {
  craft: SeenCraft;
  errand: Errand | null;
}

/** Of a craft that comes for itself, and not as a piece of a plan with an order: which place, by its name. */
export const placeByName = (id: CraftId): number => [...id].reduce((h, c) => hashU32(h ^ c.charCodeAt(0)), 0) % PLACES;

const behind = (nth: number): number => QUEUE + PLACE * nth;

const isOne = (a: SeenCraft | null, b: SeenCraft): boolean => a !== null && v3.dist(a.r, b.r) < ITSELF;

/** All that is near the station, and neither part of that nor the craft itself. */
export function othersAt({ s, w, host }: Station): Other[] {
  // (A plan asks for where it will be; what is seen is where it goes from here.)
  const own = w.craft(s.craft, s.tick);
  return w.around(host, s.tick, behind(PLACES)).flatMap(({ craft: id, errand }) => {
    const craft = w.craft(id, s.tick);
    return craft === null || (own !== null && isOne(craft, own)) ? [] : [{ craft, errand }];
  });
}

/** How what waits at `r` goes along with another craft: two at rest behind each other on one orbit differ in speed, its direction turns on the way from one to the other. */
export const alongWith = (other: Pick<SeenCraft, 'r' | 'v'>, r: Vec3): Vec3 => v3.add(other.v, v3.cross(v3.scale(v3.cross(other.r, other.v), 1 / v3.lenSq(other.r)), v3.sub(r, other.r)));

/** Whether it is as good as at rest beside that craft, however far from it. */
export const goesAlong = (target: Pick<SeenCraft, 'r' | 'v'>, { r, v }: Pick<SeenCraft, 'r' | 'v'>): boolean => v3.dist(v, alongWith(target, r)) <= GOES;

/** Whether whoever has that craft in hand brings it onto a port of the station. */
function fliesIn(target: SeenCraft, { r, v, q, ports }: SeenCraft): boolean {
  const faceOf = (craft: Pick<SeenCraft, 'r' | 'q'>, port: SeenPort): Vec3 => v3.add(craft.r, quat.rotate(craft.q, v3.fromTuple(port.at)));
  const goes = v3.sub(v3.sub(v, target.v), v3.cross(quat.rotate(target.q, target.w), v3.sub(r, target.r)));
  return target.ports.some((port) => {
    if (!port.free || port.covered) return false;
    const out = quat.rotate(target.q, v3.fromTuple(port.out));
    if (-v3.dot(goes, out) < COMES) return false;
    return ports.some((own) => {
      const off = v3.sub(faceOf({ r, q }, own), faceOf(target, port));
      const gap = v3.dot(off, out);
      return own.free && facesFit(own, port) && gap > 0 && gap < LINE && v3.len(v3.addScaled(off, out, -gap)) < Math.max(TOUCHES, BESIDE * gap);
    });
  });
}

/**
 * Whether another waits for it: it goes onto a port there, or through where they fly who do. What only hangs there, drifts past or turns
 * holds nobody up, however near; nor does whoever leaves to another side, that one is gone before anybody is there.
 */
export function isUnderWay({ s, w, host, target }: Station, { craft, errand }: Other): boolean {
  const at = v3.sub(craft.r, target.r);
  const away = v3.len(at);
  if (errand === null) return fliesIn(target, craft);
  const isInside = away < QUEUE - PLACE / 2;
  if (errand.to === null) return isInside;
  if ((errand.to !== host && !isOne(w.craft(errand.to, s.tick), target)) || s.tick - errand.since > LONG * TICKS_PER_SECOND) return false;
  if (errand.docks) return true;
  // (Whoever comes to wait further out than this one does not pass it.)
  const goes = v3.sub(craft.v, alongWith(target, craft.r));
  if (!isInside && (v3.len(goes) <= GOES || away > v3.dist(s.r, target.r) + PLACE)) return false;
  return v3.angle(at, v3.neg(target.v)) < SIDE || (v3.len(goes) > CREEPS && v3.angle(goes, at) > SIDE);
}

/** m behind the station where the piece waits that `nth` others come before, or the next place beyond where somebody is there. */
export function placeOf(at: Station, nth: number): number {
  const { s, mu, target } = at;
  const others = othersAt(at);
  const isTaken = (k: number): boolean => {
    const { r0 } = trailing(makeOrbit(s.body, mu, target.r, target.v, 0), behind(k), 0);
    return others.some(({ craft }) => v3.dist(craft.r, r0) < PLACE / 2);
  };
  let k = nth;
  while (k < nth + PLACES && isTaken(k)) k++;
  return behind(k);
}

/** m to whatever is nearest to it there. */
export const roomAt = (at: Station): number => Math.min(...othersAt(at).map(({ craft }) => v3.dist(craft.r, at.s.r)));

/** Whether it may set out from its place now: there is nobody else who could dock there, or it is its turn and none of them is on the way in or out. One that is `short` of propellant waits for its turn and no longer. */
export function goesNow(at: Station, nth: number, short: boolean): boolean {
  const others = othersAt(at).filter(({ craft }) => craft.ports.length > 0);
  const turn = Math.floor(at.s.tick / (TURN * TICKS_PER_SECOND)) % PLACES;
  return others.length === 0 || (turn === nth % PLACES && (short || !others.some((x) => isUnderWay(at, x))));
}

/** Whether it is on its way in from its place already, as one is that is looked at anew on that way; what it needs to stop and begin once more would be half of all it takes. */
export function hasSetOut(at: Station, nth: number): boolean {
  const { s, target } = at;
  const off = v3.sub(s.r, target.r);
  const goes = v3.sub(s.v, alongWith(target, s.r));
  return v3.len(off) < behind(nth) && v3.len(goes) > GOES && v3.angle(goes, v3.neg(off)) < SIDE && !othersAt(at).some((x) => isUnderWay(at, x));
}

/** Whether its turn begins at that tick: what a plan reckons with for later, when nobody can say yet who else is about. */
export const beginsTurn = (tick: number, nth: number): boolean => tick % (PLACES * TURN * TICKS_PER_SECOND) === (nth % PLACES) * TURN * TICKS_PER_SECOND;

/** The tick at which it is next its turn. */
export function nextTurn(tick: number, nth: number): number {
  const turn = TURN * TICKS_PER_SECOND;
  const mine = Math.floor(tick / (PLACES * turn)) * PLACES * turn + (nth % PLACES) * turn;
  return mine > tick ? mine : mine + PLACES * turn;
}

/** Whoever leaves goes by those that wait no nearer than this, m. */
export const PASSES = 150;
/** It goes at most so fast, m/s, and is so much later for having begun slowly, s; as far as this, m, it is looked at where that leads. */
const LEAVES = 3;
const BEGINS = 60;
const LEADS = 3000;
/** So far it leans aside for that, rad, to one of so many sides. */
const LEANS = [8 * DEG, 16 * DEG];
const SIDES = 8;

/** The way for a craft that goes straight off from the station, or that a little aside where it would lead through a place at which somebody waits. */
export function wayPast(at: Station, way: Vec3): Vec3 {
  const { s, target } = at;
  const others = othersAt(at);
  if (others.length === 0) return way;
  // (Those that wait go round with the station in the time it takes to come to them.)
  const turn = v3.scale(v3.cross(target.r, target.v), 1 / v3.lenSq(target.r));
  const from = v3.sub(s.r, target.r);
  const room = (out: Vec3): number =>
    Math.min(...others.flatMap(({ craft: { r } }) => Array.from({ length: LEADS / (PASSES / 2) }, (_, i) => {
      const gone = (i * PASSES) / 2;
      return v3.dist(v3.addScaled(from, out, gone), quat.rotate(quat.fromRotVec(v3.scale(turn, BEGINS + gone / LEAVES)), v3.sub(r, target.r)));
    })));
  const aside = v3.anyOrthogonal(way);
  const ways = [way, ...LEANS.flatMap((lean) => Array.from({ length: SIDES }, (_, i) => quat.rotate(quat.fromAxisAngle(quat.rotate(quat.fromAxisAngle(way, (2 * Math.PI * i) / SIDES), aside), lean), way)))];
  return ways.find((out) => room(out) >= PASSES) ?? ways.reduce((a, b) => (room(b) > room(a) ? b : a));
}

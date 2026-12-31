/**
 * SEVERAL THAT COME TO ONE STATION AT ONCE. Whoever cannot dock yet waits behind it on its orbit, each at a place of its own, and from there
 * they go in one after the other. Nobody keeps a list: each sees where the others are, and by the clock whose turn it is to set out, so two
 * that look at the same moment do not both go.
 */
import type { CraftId } from '@/core/contracts/ids';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { PlanState, PlanWorld, SeenCraft } from '@/core/contracts/plan';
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
/** One that waits goes along with the station, slower than this, m/s, and turns no faster than this, rad/s. Nearer than the first place whoever is about to dock may be nearly as still. */
const GOES = 0.2;
const CREEPS = 0.03;
const TURNS = 0.15 * DEG;
/** Within this angle from the line of the places it comes out on their side, rad; and within this from straight away it leaves, and does not go round the station to a port. */
const SIDE = 45 * DEG;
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

/** Of a craft that comes for itself, and not as a piece of a plan with an order: which place, by its name. */
export const placeByName = (id: CraftId): number => [...id].reduce((h, c) => hashU32(h ^ c.charCodeAt(0)), 0) % PLACES;

const behind = (nth: number): number => QUEUE + PLACE * nth;

/** What is nearest to the point `distance` behind the station, and neither part of that nor the craft itself; and m from there. */
function seenAt({ s, w, mu, host, target }: Station, distance: number): { craft: SeenCraft; away: number } | null {
  const { r0, v0 } = trailing(makeOrbit(s.body, mu, target.r, target.v, 0), distance, 0);
  const apart: PlanState['apart'] = { dockedTo: null, loads: [], kg: s.kg, stages: [], resources: {}, carried: false, share: [], at: v3.zero(), turned: quat.identity() };
  const id = w.near({ ...s, craft: host, dockedTo: null, loads: [], stages: [], apart, r: r0, v: v0 });
  const craft = id === null ? null : w.craft(id, s.tick);
  // (A plan asks for where it will be; what is seen is where it goes from here.)
  const own = w.craft(s.craft, s.tick);
  return craft === null || (own !== null && v3.dist(craft.r, own.r) < ITSELF) ? null : { craft, away: v3.dist(craft.r, r0) };
}

/** How what waits at `r` goes along with another craft: two at rest behind each other on one orbit differ in speed, its direction turns on the way from one to the other. */
export const alongWith = (other: Pick<SeenCraft, 'r' | 'v'>, r: Vec3): Vec3 => v3.add(other.v, v3.cross(v3.scale(v3.cross(other.r, other.v), 1 / v3.lenSq(other.r)), v3.sub(r, other.r)));

/** Whether another waits for it: it is on the way in or out, or turns to set out. But nobody waits for whoever leaves to another side: that one is gone before anybody is there. */
export function isUnderWay({ target }: Station, { r, v, w }: SeenCraft): boolean {
  const at = v3.sub(r, target.r);
  const goes = v3.sub(v, alongWith(target, r));
  if (v3.len(goes) <= (v3.len(at) < QUEUE - PLACE / 2 ? CREEPS : GOES)) return v3.len(w) > TURNS;
  return v3.angle(goes, at) > SIDE || v3.angle(at, v3.neg(target.v)) < SIDE;
}

/** m behind the station where the piece waits that `nth` others come before, or the next place beyond where somebody is there. */
export function placeOf(at: Station, nth: number): number {
  let k = nth;
  while (k < nth + PLACES && (seenAt(at, behind(k))?.away ?? Infinity) < PLACE / 2) k++;
  return behind(k);
}

/** Who else is about that could dock there. */
export function othersAt(at: Station): SeenCraft[] {
  const { s, w, host } = at;
  const beside = w.near(s);
  const others = [0, ...Array.from({ length: PLACES }, (_, k) => behind(k))].flatMap((distance) => seenAt(at, distance)?.craft ?? []);
  if (beside !== null && beside !== host) others.push(...[w.craft(beside, s.tick) ?? []].flat());
  return others.filter((x) => x.ports.length > 0);
}

/** Whether it may set out from its place now: there is nobody else, or it is its turn and none of them is on the way in or out. */
export function goesNow(at: Station, nth: number, others: readonly SeenCraft[]): boolean {
  const turn = Math.floor(at.s.tick / (TURN * TICKS_PER_SECOND)) % PLACES;
  return others.length === 0 || (turn === nth % PLACES && !others.some((x) => isUnderWay(at, x)));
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
const PASSES = 150;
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
    Math.min(...others.flatMap(({ r }) => Array.from({ length: LEADS / (PASSES / 2) }, (_, i) => {
      const gone = (i * PASSES) / 2;
      return v3.dist(v3.addScaled(from, out, gone), quat.rotate(quat.fromRotVec(v3.scale(turn, BEGINS + gone / LEAVES)), v3.sub(r, target.r)));
    })));
  const aside = v3.anyOrthogonal(way);
  const ways = [way, ...LEANS.flatMap((lean) => Array.from({ length: SIDES }, (_, i) => quat.rotate(quat.fromAxisAngle(quat.rotate(quat.fromAxisAngle(way, (2 * Math.PI * i) / SIDES), aside), lean), way)))];
  return ways.find((out) => room(out) >= PASSES) ?? ways.reduce((a, b) => (room(b) > room(a) ? b : a));
}

/**
 * AFLOAT. Read backwards: she is made fast at her berth, or lies where she was to; held by lines or an anchor anywhere else she is cast
 * off; before her berth and slow she is laid alongside; else she steams there, round what is in the way. Who has just let go of her
 * may have left her anywhere and under way: each of these begins from how she is.
 */
import type { Capabilities, Goal, PlaceRef, PlanState, PlanWorld, Resolved } from '@/core/contracts/plan';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import { quat } from '@/core/math/quat';
import { wrapPi } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { BodyInfo, BodySystem } from '@/sim/bodies';
import { lengthOf } from '@/sim/world/strips';
import { bodyOf } from '../body';
import { NO_SEA } from '../laws/helm';
import { type Afloat, afloatAt, courseOn, hasTugs, headingOf, IN_HARBOUR, isAt, isBefore, lieAt, offAt, passes, type Quay, type Ship, type Turning, TURNS, wayOf } from '../laws/sea';
import type { Berthing } from '../legs/berth';
import type { CastingOff } from '../legs/cast-off';
import type { Steaming } from '../legs/steam';
import { craftOf } from '../requirements';
import { metres } from '../say';
import { leg, type Ladder, type LegDraft, type No, type Rung } from './rung';

/** Of her top speed, what she goes at when nobody says how fast. */
const CRUISE = 0.85;
/** She is at a place when her middle is as near to it as this, m and ship lengths; she passes one at that distance. */
const THERE = [20, 0.5] as const;
const PASSED = [50, 1] as const;
/** Slower than this, m/s, she lies still; slower than that before her berth she is handed to the tugs. */
const LIES = 0.4;
const HANDS = 1;
/** Who steams to a place ends so much nearer to it than she must, as a share. */
const SURE = 0.7;
/** She has cast off when there is so much water between her and the quay, m and ship lengths beyond what she takes to turn. */
const SWINGS = [10, 0.1] as const;
/** No way over water is looked for that is longer than this, m. */
const FARTHEST = 100e3;
/** A way whose water is not all known is asked for again half way, or after so many m. */
const ASKS = 10e3;
/** m between two ships that lie beside one another. */
const APART = 30;
/** Where no tug helps her she comes to nothing that lies inside her turning circle, by this much wider: she goes that far on first, in turning circles. */
const WIDER = 1.3;
const AWAY = 2.5;

const GONE = 'That place is not there any more.';
const AWAITED = 'Nobody can say where that is yet.';
const ALOFT = 'That is not at sea.';
const MOVING = 'That ship is under way: it can only be sailed to where it lies.';
const TAKEN = 'Another ship lies at that berth.';
const NO_PORTS = 'A ship does not dock: it is laid at a berth.';
const CANNOT = 'A ship cannot do that.';

const least = ([m, lengths]: readonly [number, number], { length }: Ship): number => Math.max(m, lengths * length);

/** How she is, and her sea. */
interface At extends Afloat {
  body: BodyInfo;
  sea: Turning;
  /** From the middle of the body to still water, m. */
  level: number;
  ship: Ship;
}

function atSea(s: PlanState, caps: Capabilities, w: PlanWorld): At | null {
  const body = bodyOf(w, s.body);
  const ocean = body?.def.ocean;
  if (body === null || !ocean || !caps.sea) return null;
  const sea: Turning = { at: s.tick, lies: quat.toTuple((w.system as BodySystem).orientation(s.body, s.tick / TICKS_PER_SECOND)), spin: v3.toTuple(body.spin) };
  return { ...afloatAt(s, sea), body, sea, level: body.radius + ocean.seaLevel, ship: caps.sea };
}

/** Whether a ship still goes over the water: nobody leaves it so. */
export function sails(s: PlanState, caps: Capabilities, w: PlanWorld): boolean {
  const on = s.afloat && s.afloat.held === null ? atSea(s, caps, w) : null;
  return on !== null && v3.len(on.v) > LIES;
}

const between = (a: Vec3, b: Vec3, { level }: At): number => level * v3.angle(a, b);
const onWater = (p: Vec3, { level }: At): Vec3 => v3.scale(v3.normalize(p), level);
const frameOf = (s: PlanState) => ({ frame: { kind: 'body', body: s.body } }) as const;

function castOff(s: PlanState, at: At): LegDraft {
  const { ship, sea } = at;
  const clear = ship.length / 2 + least(SWINGS, ship) - ship.beam / 2;
  const params: CastingOff = { ...sea, clear, ship };
  return s.afloat!.held === 'anchor'
    ? leg('cast-off', 'Heaving the anchor up', 'Heave the anchor up', { needs: ['switch'], params: { ...params }, entry: frameOf(s), exit: frameOf(s) })
    : leg('cast-off', 'Casting off', 'Cast off', { needs: ['side'], params: { ...params }, entry: frameOf(s), exit: frameOf(s) });
}

/** What a line leads to, and how she is there. */
type Arrival = Pick<Steaming, 'ends' | 'within' | 'slow'> & { at: PlaceRef | null; quay?: Quay; now: string; next: string };

function steamed(s: PlanState, on: At, line: readonly Vec3[], unseen: number, goal: Goal, { at, now, next, quay, ...arrival }: Arrival): LegDraft {
  const { ship, sea } = on;
  const whole = lengthOf(line);
  const top = (goal.kind === 'reach' ? goal.speed : undefined) ?? CRUISE * ship.max;
  const params: Steaming = {
    ...sea, ...arrival, quay: quay ?? null, ship,
    line: line.map((p) => v3.toTuple(onWater(p, on))),
    most: Math.min(Math.max(top, 1), ship.max),
    again: unseen > 0 ? Math.min(whole / 2, ASKS) : null,
  };
  return leg('steam', now, next, { at, needs: ['course', 'way'], params: { ...params }, entry: frameOf(s), exit: frameOf(s) });
}

/** Her way off, so far that she goes no faster than `slow`, m/s. She goes on ahead until then. */
function stopped(s: PlanState, on: At, goal: Goal, slow = SURE * LIES): LegDraft {
  const { stop, max } = on.ship;
  const to = v3.addScaled(on.p, wayOf(on.p, on.heading), Math.max(1, stop * (v3.len(on.v) / max) ** 2));
  return steamed(s, on, [on.p, to], 0, goal, { at: null, ends: 'here', within: 0, slow, now: 'Stopping', next: 'Stop' });
}

/** Whether she has to be turned on the spot before she goes along a line, and is too fast for that: where she comes to rest another one begins. */
const overruns = (s: PlanState, on: At, line: readonly Vec3[]): boolean =>
  v3.len(on.v) > SLOWED * IN_HARBOUR && hasTugs(Math.min(...s.afloat!.quay)) && Math.abs(wrapPi(courseOn(line, 0, on.p, on.ship).heading - on.heading)) > TURNS[0];
const SLOWED = 1.1;

/** Over water wide enough to pass everything well clear; where that is nowhere, as near to it as she must, and turned on the spot where tugs are. */
function seaway(s: PlanState, from: Vec3, to: Vec3, caps: Capabilities, w: PlanWorld): ReturnType<PlanWorld['route']> {
  const sea = caps.sea!;
  const ways: Partial<Ship>[] = [{ beam: sea.beam + 2 * passes(sea) }, {}];
  if (hasTugs(Math.min(...s.afloat!.quay))) ways.push({ turnRadius: sea.length / 2 });
  let way: ReturnType<PlanWorld['route']> | null = null;
  for (const as of ways) if (way === null || 'why' in way) way = w.route('sea', s.body, from, to, { ...caps, sea: { ...sea, ...as } });
  return way!;
}

/** The line to a place: round what is in the way, and with room to turn towards it where nobody turns her. */
function lineTo(s: PlanState, on: At, to: Vec3, caps: Capabilities, w: PlanWorld): { line: Vec3[]; unseen: number } | No {
  const far = between(on.p, to, on);
  if (far > FARTHEST) return { no: `It is ${metres(far)} to there: no longer way than ${metres(FARTHEST)} can be sailed at once.` };
  const way = seaway(s, on.p, to, caps, w);
  if ('why' in way) return { no: way.why };
  if (hasTugs(Math.min(...s.afloat!.quay))) return { line: way.points, unseen: way.unseen };
  const radius = WIDER * on.ship.turnRadius;
  const bow = wayOf(on.p, on.heading);
  const beside = wayOf(on.p, on.heading + Math.PI / 2);
  const first = way.points.find((p) => between(on.p, p, on) > 1) ?? to;
  if (![1, -1].some((side) => between(v3.addScaled(on.p, beside, side * radius), first, on) < radius)) return { line: way.points, unseen: way.unseen };
  const out = v3.addScaled(on.p, bow, AWAY * on.ship.turnRadius);
  const [there, back] = [seaway(s, on.p, out, caps, w), seaway(s, out, to, caps, w)];
  if ('why' in there || 'why' in back) return { line: way.points, unseen: way.unseen };
  return { line: [...there.points, ...back.points.slice(1)], unseen: there.unseen + back.unseen };
}

// ------------------------------------------------------------------------------------------------ to a berth

interface Berth {
  quay: Quay;
  part: Berthing['part'];
  ends: Berthing['ends'];
}

function berthOf(there: Resolved): Berth | null {
  const { berth, deck, strip, p, up } = there;
  if (!berth || !deck || !strip) return null;
  const [a, b] = [strip.axis[0]!, strip.axis[strip.axis.length - 1]!];
  const along = v3.normalize(v3.reject(quat.rotate(deck.at.q, v3.sub(b, a)), up));
  return { quay: { p: v3.toTuple(p), along: v3.toTuple(along), out: v3.toTuple(berth.out), half: v3.dist(a, b) / 2 }, part: deck.part, ends: [v3.toTuple(a), v3.toTuple(b)] };
}

/** Somebody else's ship is where she would lie. */
function isTaken(s: PlanState, on: At, { quay }: Berth, w: PlanWorld): boolean {
  const lies = v3.addScaled(v3.fromTuple(quay.p), v3.fromTuple(quay.out), on.ship.beam / 2);
  const turned = quat.fromTuple(on.sea.lies);
  const id = w.near({ ...s, r: quat.rotate(turned, lies) });
  const other = id === null ? null : w.craft(id, s.tick);
  if (other === null) return false;
  const lie = lieAt({ p: quat.rotateInv(turned, other.r), heading: 0 }, quay, { length: 0, beam: 0 });
  return lie.off > 0 && lie.off < ROOMY * on.ship.beam && Math.abs(lie.along) < on.ship.length / 2;
}
/** Beams off the pier within which a ship lies at it. */
const ROOMY = 1.5;

function toBerth(s: PlanState, on: At, berth: Berth, caps: Capabilities, w: PlanWorld, goal: Goal, at: PlaceRef): LegDraft | No | 'done' {
  const { ship, sea } = on;
  const { quay } = berth;
  const { held } = s.afloat!;
  const lie = lieAt(on, quay, ship);
  if (held === 'berth' && isAt(lie, quay, ship)) return 'done';
  if (isTaken(s, on, berth, w)) return { no: TAKEN };
  if (held !== null) return castOff(s, on);
  if (isBefore(lie, ship) && v3.len(on.v) <= IN_HARBOUR) {
    const params: Berthing = { ...sea, ...berth, ship };
    return leg('berth', 'Coming alongside', 'Come alongside', { at, needs: ['course', 'way', 'side'], params: { ...params }, entry: frameOf(s), exit: frameOf(s) });
  }
  /** Before the berth, as far off as it takes to turn her there who comes `askew` to it. */
  const before = (askew: number): Vec3 => v3.addScaled(v3.fromTuple(quay.p), v3.fromTuple(quay.out), offAt(askew, ship));
  const askewOf = (line: readonly Vec3[]): number => lieAt({ ...on, heading: headingOf(line.at(-1)!, v3.sub(line.at(-1)!, line.at(-2)!)) }, quay, ship).turn;
  let way = lineTo(s, on, before(Math.PI / 2), caps, w);
  // (Who comes along the pier need not stay so far off; and where there is no room for that, she comes as near as she must.)
  const askew = 'no' in way ? 0 : askewOf(way.line);
  if (offAt(askew, ship) < offAt(Math.PI / 2, ship) - ship.beam) {
    const nearer = lineTo(s, on, before(askew), caps, w);
    if (!('no' in nearer) && ('no' in way || offAt(askewOf(nearer.line), ship) <= offAt(askew, ship) + ship.beam)) way = nearer;
  }
  if ('no' in way) return way;
  if (overruns(s, on, way.line)) return stopped(s, on, goal, IN_HARBOUR);
  const far = lengthOf(way.line);
  return steamed(s, on, way.line, way.unseen, goal, { at, quay, ends: 'rest', within: SURE * least(THERE, ship), slow: HANDS, now: 'Sailing to the berth', next: `Sail ${metres(far)} to the berth` });
}

// ------------------------------------------------------------------------------------------------ to a place

/** Beside another craft that lies still, on the side she comes from. */
function besideOf(id: string, distance: number, s: PlanState, caps: Capabilities, w: PlanWorld, on: At): Vec3 | No {
  const other = w.craft(id, s.tick);
  if (other === null) return { no: 'That craft is not there any more.' };
  if (other.body !== s.body) return { no: ALOFT };
  if (v3.dist(other.v, v3.cross(on.body.spin, other.r)) > HANDS) return { no: MOVING };
  const p = quat.rotateInv(quat.fromTuple(on.sea.lies), other.r);
  const off = Math.max(distance, other.radius + caps.size.radius + APART);
  const from = v3.reject(v3.sub(on.p, p), v3.normalize(p));
  const far = v3.len(from);
  return far <= off ? on.p : v3.addScaled(p, from, off / far);
}

function placeOf(goal: Goal, s: PlanState, caps: Capabilities, w: PlanWorld, on: At): Vec3 | Berth | No {
  if (goal.kind === 'meet') {
    const other = craftOf(goal.with, s);
    return 'no' in other ? other : besideOf(other.id, goal.distance, s, caps, w, on);
  }
  if (goal.kind === 'dock') return { no: NO_PORTS };
  if (goal.kind !== 'reach') return { no: CANNOT };
  const { at } = goal;
  const there = w.resolve(at, s.tick);
  if (there === null) return { no: GONE };
  if ('wait' in there) return { no: AWAITED };
  if (there.frame.kind !== 'body') return { no: ALOFT };
  const berth = berthOf(there);
  if (berth !== null) return there.moving ? { no: MOVING } : berth;
  if (at.kind === 'craft' && at.offset === undefined && at.drive === undefined) {
    const other = craftOf(at.craft, s);
    if ('no' in other) return other;
    if (w.craft(other.id, s.tick) !== null) return besideOf(other.id, 0, s, caps, w, on);
  }
  return there.moving ? { no: MOVING } : there.p;
}

const toThere: Rung = (s, caps, w, goal) => {
  const on = s.afloat ? atSea(s, caps, w) : null;
  if (on === null) return { no: NO_SEA };
  const { held } = s.afloat!;
  if (goal.kind === 'undock') return held === null ? 'done' : castOff(s, on);
  const moves = v3.len(on.v) > LIES;
  if (goal.kind === 'hold') return held === null && moves ? stopped(s, on, goal) : 'done';
  const place = placeOf(goal, s, caps, w, on);
  if ('no' in place) return place;
  if ('quay' in place) return toBerth(s, on, place, caps, w, goal, (goal as Extract<Goal, { kind: 'reach' }>).at);

  const { ship } = on;
  const by = goal.kind === 'reach' && goal.arrive === 'pass';
  const within = least(by ? PASSED : THERE, ship);
  if (between(on.p, place, on) <= within) {
    if (by || held !== null || !moves) return 'done';
    return stopped(s, on, goal);
  }
  if (held !== null) return castOff(s, on);
  const way = lineTo(s, on, onWater(place, on), caps, w);
  if ('no' in way) return way;
  if (overruns(s, on, way.line)) return stopped(s, on, goal, IN_HARBOUR);
  const at = goal.kind === 'reach' ? goal.at : null;
  return steamed(s, on, way.line, way.unseen, goal, { at, ends: by ? 'passing' : 'rest', within: SURE * within, slow: SURE * LIES, now: by ? 'Sailing by there' : 'Sailing there', next: `Sail ${metres(lengthOf(way.line))}` });
};

/** Afloat, to a point, to a berth, off it again, or to where she can be left. */
export const SEA: Ladder = [toThere];

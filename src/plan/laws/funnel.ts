/**
 * THE WAY DOWN TO A STRIP, whether it is a runway or a deck that goes on: how a craft lies to it, from where it may come down, and when it
 * had better go round. The funnel stands on the strip and goes with it.
 */
import type { SetPoint } from '@/core/contracts/control';
import type { FrameRef } from '@/core/contracts/frames';
import type { CraftId } from '@/core/contracts/ids';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { PlaceRef, PlanState, PlanWorld, Resolved, SeenCraft } from '@/core/contracts/plan';
import { quat, type Quat, type QuatTuple } from '@/core/math/quat';
import { clamp, DEG, wrapPi } from '@/core/math/scalar';
import { v3, type Vec3, type Vec3Tuple } from '@/core/math/vec3';
import { lengthOf } from '@/sim/world/strips';
import { axesAt, compass, type Over, overGround, type Turns, turnsOf, type Wings } from './air';

/** A strip as the legs are told of it. Everything of it is in the axes of `frame`. */
export interface Way {
  turns: Turns;
  frame: FrameRef;
  /** A place on the glide path, where that meets the strip, and the strip's far end. */
  points: [Vec3Tuple, Vec3Tuple, Vec3Tuple];
  /** Its near end, its width and its length, m, and how steeply it is come down to, rad. */
  near: Vec3Tuple;
  width: number;
  length: number;
  glide: number;
  /** Where its frame is over the turning body at the tick of `turns`, and how that goes on. */
  lies: { p: Vec3Tuple; q: QuatTuple; v: Vec3Tuple };
  /** It is a part of this craft, and where of it: from its centre of mass and in its axes. */
  on: { craft: CraftId; p: Vec3Tuple; q: QuatTuple } | null;
}

/** So far out the glide path is drawn, m: it says how steep that is, and not how long. */
const DRAWN = 1000;

/** What a place tells of its strip; null: nobody lands there. */
export function wayTo(at: PlaceRef, tick: number, w: PlanWorld): Way | null {
  const place = w.resolve(at, tick);
  return place === null || 'wait' in place || place.strip?.role !== 'landing' || place.frame.kind !== 'body' ? null : wayOf(place, place.frame.body, tick, w);
}

function wayOf({ strip, deck }: Resolved, body: string, tick: number, w: PlanWorld): Way {
  const { axis, aim, glide, width } = strip!;
  const turns = turnsOf(w, body, tick);
  const [near, end] = [axis[0]!, axis[axis.length - 1]!];
  const along = v3.normalize(v3.sub(axis[1]!, near));
  const at = v3.addScaled(near, along, aim);
  // (A deck is as level as its part; the ground is where the body pulls.)
  const up = deck ? v3.unitZ() : v3.normalize(at);
  const high = v3.addScaled(v3.addScaled(at, v3.normalize(v3.reject(along, up)), -DRAWN), up, DRAWN * Math.tan(glide));
  const lies = deck ? { p: v3.toTuple(deck.at.p), q: quat.toTuple(deck.at.q), v: v3.toTuple(deck.at.v) } : { p: NOWHERE, q: LEVEL, v: NOWHERE };
  const ship = deck ? w.craft(deck.part.craft, tick) : null;
  return {
    turns, width, glide, lies,
    frame: deck ? { kind: 'part', ...deck.part } : { kind: 'body', body },
    points: [v3.toTuple(high), v3.toTuple(at), v3.toTuple(end)],
    near: v3.toTuple(near),
    length: lengthOf(axis),
    on: ship && deck ? { craft: deck.part.craft, ...mounted(turns, deck.at, ship) } : null,
  };
}
const NOWHERE: Vec3Tuple = [0, 0, 0];
const LEVEL: QuatTuple = [0, 0, 0, 1];

/** Where a part is on its craft, from how both lie. */
function mounted(turns: Turns, part: { p: Vec3; q: Quat }, { r, q }: SeenCraft): { p: Vec3Tuple; q: QuatTuple } {
  const axes = axesAt(turns, turns.tick);
  return { p: v3.toTuple(quat.rotateInv(q, v3.sub(quat.rotate(axes, part.p), r))), q: quat.toTuple(quat.normalize(quat.mul(quat.conj(q), quat.mul(axes, part.q)))) };
}

/** How a frame lies over the turning body, moves and turns there. */
type Frame = { p: Vec3; q: Quat; v: Vec3; w: Vec3 };

/** Where the frame of the strip is at a tick, over the turning body: as its craft is seen, or as it went when last anybody looked. */
export function strips(way: Way, tick: number, craft: (id: CraftId) => SeenCraft | null = () => null): Frame {
  const { turns, on, lies } = way;
  const ship = on && craft(on.craft);
  if (on && ship) {
    const axes = axesAt(turns, tick);
    const r = v3.add(ship.r, quat.rotate(ship.q, v3.fromTuple(on.p)));
    const [spin, turning] = [v3.fromTuple(turns.spin), quat.rotate(ship.q, ship.w)];
    const v = v3.add(ship.v, v3.cross(turning, quat.rotate(ship.q, v3.fromTuple(on.p))));
    return {
      p: quat.rotateInv(axes, r),
      q: quat.normalize(quat.mul(quat.conj(axes), quat.mul(ship.q, quat.fromTuple(on.q)))),
      v: quat.rotateInv(axes, v3.sub(v, v3.cross(spin, r))),
      w: quat.rotateInv(axes, v3.sub(turning, spin)),
    };
  }
  const [p, q, v] = [v3.fromTuple(lies.p), quat.fromTuple(lies.q), v3.fromTuple(lies.v)];
  const dt = (tick - turns.tick) / TICKS_PER_SECOND;
  if (dt === 0 || v3.len(v) === 0) return { p, q, v, w: v3.zero() };
  const turn = quat.fromRotVec(v3.scale(v3.cross(p, v), dt / v3.lenSq(p)));
  return { p: quat.rotate(turn, p), q: quat.normalize(quat.mul(turn, q)), v: quat.rotate(turn, v), w: v3.zero() };
}

/** How a craft lies to a strip. */
export interface Lie {
  /** Level, where the strip goes, and to its right; up at where the glide path meets it, which is at `aim`. Over the turning body. */
  along: Vec3;
  side: Vec3;
  up: Vec3;
  aim: Vec3;
  /** m before the place where the glide path meets the strip, and right of the middle of it. */
  left: number;
  off: number;
  /** m over the strip, and over the glide path. */
  height: number;
  over: number;
  /** Where it goes against the direction of the strip, rad, and how fast over it, along and in all, m/s. */
  across: number;
  closing: number;
  speed: number;
  /** m from where it is to the far end. */
  ahead: number;
  /** How the strip moves, m/s. */
  moves: Vec3;
}

export function lieOn(way: Way, { p, v }: Pick<Over, 'p' | 'v'>, at: Frame): Lie {
  const place = (x: Vec3Tuple): Vec3 => v3.add(at.p, quat.rotate(at.q, v3.fromTuple(x)));
  const [aim, end] = [place(way.points[1]), place(way.points[2])];
  const up = v3.normalize(aim);
  const along = v3.normalize(v3.reject(v3.sub(end, aim), up));
  const side = v3.cross(along, up);
  const from = v3.sub(p, aim);
  const own = v3.sub(v, v3.add(at.v, v3.cross(at.w, v3.sub(p, at.p))));
  const left = -v3.dot(from, along);
  const height = v3.len(p) - v3.len(aim);
  return {
    along, side, up, aim, left, height,
    off: v3.dot(from, side),
    over: height - left * Math.tan(way.glide),
    across: Math.atan2(v3.dot(own, side), v3.dot(own, along)),
    closing: v3.dot(own, along),
    speed: v3.len(own),
    ahead: v3.dot(v3.sub(end, aim), along) + left,
    moves: at.v,
  };
}

/** The mouth is so many s of the approach out, and no further than this, m. */
const MOUTH = 170;
const FURTHEST = 12e3;
export const mouthOf = ({ approach }: Wings): number => Math.min(FURTHEST, MOUTH * approach);

/** It is come to this much faster than the stall. */
const JOINS = 1.3;
export const joinSpeed = (air: Wings): number => Math.max(air.approach, JOINS * air.stall);

/** Inside the funnel: this near to its line, rad and m; over and under its path, m, and as a share of the way left; no faster; going about its way, rad. */
const CONE = 6 * DEG;
const BESIDE = 20;
const ABOVE = 150;
const BELOW = 100;
const SLACK = 0.03;
const FASTEST = 1.4;
const ASKEW = 25 * DEG;
/** A way in is no shorter than this, s. */
const SHORTEST = 22;

/** Whether the strip can be come down to from here without going round. */
export function inFunnel({ left, off, over, across }: Lie, speed: number, air: Wings): boolean {
  return (
    left > SHORTEST * air.approach && left < 1.1 * mouthOf(air) && Math.abs(off) < BESIDE + Math.tan(CONE) * left && over < Math.min(ABOVE, 15 + SLACK * left) && over > -Math.min(BELOW, 15 + SLACK * left) &&
    speed < FASTEST * air.approach && Math.abs(across) < ASKEW
  );
}

/** m over the strip at which a way down is looked at the last time but one, and the last time. */
export const GATE = 60;
const LAST = 30;
/** Beside the line and off the path by more than this there, m, she goes round; over a deck, which is narrow and short, there is less of both. */
const WIDE = { runway: 15, deck: 7 } as const;
const HIGH = { runway: 9, deck: 5 } as const;
/** Faster or slower than she should be, as a share. */
const SPEED_OFF = 0.12;

/** Why she cannot come down from here; null: she can. `speed`: through the air. */
export function astray({ off, over, height }: Lie, speed: number, { approach }: Wings, deck: boolean): string | null {
  const on = deck ? 'deck' : 'runway';
  const room = height > (GATE + LAST) / 2 ? 2 : 1;
  if (Math.abs(off) > room * WIDE[on]) return 'Too far beside the line: it goes round again.';
  if (over > room * HIGH[on]) return 'Too high: it goes round again.';
  if (over < -room * HIGH[on]) return 'Too low: it goes round again.';
  if (Math.abs(speed / approach - 1) > SPEED_OFF) return speed > approach ? 'Too fast: it goes round again.' : 'Too slow: it goes round again.';
  return null;
}
export const isLast = ({ height }: Lie): boolean => height < LAST;

/** At the gate, and not past the strip: what is left is to touch it. */
export const atGate = ({ left, height, off }: Lie, way: Way): boolean => height < GATE && left > -way.length && left < (1.6 * GATE) / Math.tan(way.glide) && Math.abs(off) < 2 * WIDE.runway;

/** On the strip, wherever along it. */
export const isOn = ({ off, left, ahead, height }: Lie, { width, length }: Way): boolean => Math.abs(off) < width / 2 + 5 && ahead > -5 && ahead < length + 5 && left > -length && Math.abs(height) < 20;

const lieOfOther = (way: Way, tick: number, { r, v }: SeenCraft, at: Frame): Lie => lieOn(way, overGround(way.turns, { tick, r, v }), at);

/** How another craft lies to a strip it is on; null: it is not, or nobody knows of it. */
export function onStrip(way: Way, tick: number, other: SeenCraft | null): Lie | null {
  const lie = other && lieOfOther(way, tick, other, strips(way, tick));
  return lie && isOn(lie, way) ? lie : null;
}

/** Whether another craft is on the strip, or low over the way to it, before one that comes down. `at`: where the strip is then. */
export function isBefore(way: Way, { left }: Lie, tick: number, other: SeenCraft | null, at: Frame): boolean {
  if (other === null) return false;
  const lie = lieOfOther(way, tick, other, at);
  return lie.left < left && lie.left > -way.length && Math.abs(lie.off) < way.width / 2 + 5 && lie.height < GATE && lie.height > -20;
}

/** m along the strip from a craft on it to the next one ahead. Infinity: there is none. */
export const clearAhead = (way: Way, { left }: Lie, tick: number, others: readonly (SeenCraft | null)[]): number =>
  Math.min(Infinity, ...others.flatMap((x) => onStrip(way, tick, x) ?? []).map((x) => left - x.left).filter((m) => m > 0));

/** Whoever is no further from a place than this, m, may be on a runway: to its further end, and some. */
export const reachOf = ({ near, points }: Way, from: Vec3): number => 100 + Math.max(v3.dist(from, v3.fromTuple(near)), v3.dist(from, v3.fromTuple(points[2])));

/** The glide path as the assist follows it. */
export function glide({ frame, points }: Way, { approach }: Wings): SetPoint {
  return { kind: 'path', id: 'final', frame, points, speeds: [approach, approach, 0] };
}

/** Where a strip's mouth is for somebody who takes `seconds` to get there, and how high, m over the reference radius. */
export function mouthAt(way: Way, { aim, along, moves, up }: Lie, out: number, seconds: number): { p: Vec3; height: number } {
  const p = v3.addScaled(v3.addScaled(aim, moves, seconds), along, -out);
  return { p: v3.scale(v3.normalize(p), v3.len(aim)), height: v3.dot(aim, up) - way.turns.radius + out * Math.tan(way.glide) };
}

/** The course of a strip at a craft, by the compass. */
export const courseOf = ({ along }: Lie, { up }: Over): number => compass(up, along);

/** Where the nose of a craft points, in the axes that turn with the body. */
export const noseOf = (s: Pick<PlanState, 'q' | 'tick'>, turns: Turns): Vec3 => quat.rotateInv(axesAt(turns, s.tick), quat.rotate(s.q, v3.unitY()));

/** Level with the strip's direction within this, rad. */
const LINED_UP = 12 * DEG;
/** Whether a craft that stands on a strip looks along it. */
export const linedUp = (s: Pick<PlanState, 'q' | 'tick'>, way: Way, { along }: Lie): boolean => v3.angle(noseOf(s, way.turns), along) < LINED_UP;

/** The heading that brings a craft back to its line over so many m. */
export const headedFor = (course: number, off: number, over: number): number => wrapPi(course - Math.atan(clamp(off / over, -1, 1)));

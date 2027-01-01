/**
 * ON WHEELS ALONG A LINE. The assist of the craft follows the line: this leg names the next few points of it and how fast they may be
 * passed, stops at the end of every stretch, where it changes between ahead and back, and holds before whatever stands in the way.
 */
import type { SetPoint } from '@/core/contracts/control';
import type { BodyId } from '@/core/contracts/defs';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { Leg, LegEnd, LegModel, LegOutput, PlanState, PlanView } from '@/core/contracts/plan';
import { quat, type QuatTuple } from '@/core/math/quat';
import { v3, type Vec3, type Vec3Tuple } from '@/core/math/vec3';
import { cutAt, endOf, nearestOn, passedOn, placeOn, timeOn, type Track, trackOf, windowAt } from '../laws/path';
import { type Body, firstMet, type Lane } from '../laws/lookout';

/** One stretch of a way: gone ahead or backwards from its beginning to its end, where it stops. */
export interface Stretch {
  /** Of the axle it turns about, in the axes that turn with the body; the last one lies `OVER` beyond where it stops. */
  points: Vec3Tuple[];
  speeds: number[];
  back: boolean;
}

export interface Driving {
  body: BodyId;
  /** How the body lay at a tick, and how it turns, rad/s in the axes of the sky. */
  at: number;
  lies: QuatTuple;
  spin: Vec3Tuple;
  stretches: Stretch[];
  /** m: from its own place to the axle, from there to its front and its back, across, and from the ground up to it. */
  size: { axle: number; ahead: number; behind: number; width: number; over: number };
  /** m/s^2 it slows down with before something in its way. */
  slow: number;
  /** m/s^2 it gathers speed with. */
  gathers: number;
  /** What it does at the end: on with the parking brake, or nothing, for it only comes by. */
  ends: 'parked' | 'passing';
  /** Some of the way has only been felt by the coarse map. */
  unseen: boolean;
}

/** The assist has arrived so far before the end of a line, m: that much is laid on beyond. */
export const OVER = 0.2;
/** At the end of a stretch: so near, m, and so slow, m/s; or as near as that for s. */
const THERE = 0.05;
const STILL = 0.03;
const NEARLY = 0.25;
const SETTLES = 1.5;
/** It comes by a place that it does not stop at, m. */
const PASSES = 5;
/** Points the assist is given at once; once so many of them are behind it there are new ones. */
const POINTS = 8;
const USED = 3;
/** Farther beside its line than this, m, it is not on it any more. */
const STRAY = 4;
/** It comes no farther than this, m (with a wheel in the air it may rock where it is): s until that is said, where it should be going, m/s, and where it is to creep. */
const FARTHER = 0.5;
const GOES = 0.15;
const STUCK = 15;
const CREEPS = 60;
/** Slower than this, m/s, it rests. */
const MOVES = 0.05;
/** Between two looks at what is in the way, ticks; looked at is the way it takes to stop and so much more, m and s. */
const LOOKS = 12;
const FURTHER = 15;
const REACTS = 1.5;
/** m it keeps to what stands in its way, and m of difference that are worth another word to the assist. */
const KEEPS = 2;
const SAME = 0.5;
const ALIKE = 0.1;
/** For less than this, m, it does not set out. */
const SHORTEST = 1;
/** It waits for what is in its way once it has come as near to it as that, m. */
const NEAR = 2;
/** Something is in the way for so long, s: then it is said, a way round it looked for, and in the end this way given up. */
const SAYS = 2;
const WAITS = 12;
const GIVES_UP = 120;
/** Seconds after which a way that nobody has seen closely, or that something stood in, is asked for again: sooner would count as getting nowhere. */
const AGAIN = 35;
/** s until a switch is pressed again that was not thrown. */
const PRESSES = 1;
/** It sets itself right on a stand so often. */
const TRIES = 6;
/** What one stop costs, s. */
const STOP = 3;

const BLOCKED = 'Something is in the way: waiting.';
const ticks = (s: number): number => s * TICKS_PER_SECOND;

const lineOf = ({ points, speeds }: Stretch): Track => trackOf(points.map(v3.fromTuple), speeds);

/** Where its axle is and how it goes over the ground, in the axes that turn with the body. */
function onGround(s: PlanState, { at, lies, spin, size }: Driving): Body & { speed: number } {
  const w = v3.fromTuple(spin);
  const turned = quat.normalize(quat.mul(quat.fromRotVec(v3.scale(w, (s.tick - at) / TICKS_PER_SECOND)), quat.fromTuple(lies)));
  const nose = quat.rotate(s.q, v3.unitY());
  const axle = v3.addScaled(v3.add(s.r, quat.rotate(s.q, s.origin)), nose, size.axle);
  return { turned, spin: w, axle: quat.rotateInv(turned, axle), nose: quat.rotateInv(turned, nose), speed: v3.dot(v3.sub(s.v, v3.cross(w, s.r)), nose) };
}

const inOut = (params: Record<string, unknown>): Driving => params as unknown as Driving;

/** Where a craft is once its axle has come from one place of the ground to another. */
function movedTo(s: PlanState, p: Driving, time: number): PlanState {
  const last = p.stretches[p.stretches.length - 1]!;
  const line = lineOf(last);
  const end = Math.max(0, endOf(line) - OVER);
  const to = placeOn(line, end).p;
  const before = placeOn(line, Math.max(0, end - 1)).p;
  const up = v3.normalize(to);
  const ahead = v3.normalize(v3.reject(v3.scale(v3.sub(to, before), last.back ? -1 : 1), up));
  const tick = s.tick + Math.round(ticks(time));
  const now = onGround(s, p);
  const then = onGround({ ...s, tick }, p).turned;
  const q = quat.fromBasis(v3.cross(ahead, up), ahead, up);
  // (As high over its line as it is now over its beginning.)
  const over = v3.len(now.axle) - v3.len(v3.fromTuple(p.stretches[0]!.points[0]!));
  const own = v3.addScaled(v3.addScaled(to, up, over), ahead, -p.size.axle);
  const r = quat.rotate(then, v3.sub(own, quat.rotate(q, s.origin)));
  const goes = p.ends === 'passing' ? placeOn(line, end).speed : 0;
  return { ...s, tick, r, v: v3.addScaled(v3.cross(v3.fromTuple(p.spin), r), quat.rotate(then, ahead), goes), q: quat.normalize(quat.mul(then, q)), w: v3.zero() };
}

const applies: LegModel['applies'] = (s, caps) => (caps.ground === null ? 'It has no wheels to drive on.' : hangs(s) ? 'It hangs on another craft.' : null);
const hangs = (s: PlanState): boolean => s.dockedTo != null && !s.loads.includes(s.dockedTo);

const predict: LegModel['predict'] = (s, l) => {
  const p = inOut(l.params);
  const time = p.stretches.reduce((sum, x) => sum + timeOn(lineOf(x), p.gathers) + STOP, 0);
  return { after: movedTo(s, p, time), need: { dv: { mean: 0, sigma: 0 }, time, ignitions: 0, kg: {} } };
};

export const drive: LegModel = { kind: 'drive', applies, predict, fly: (l) => new Drives(l) };
/** The same over the last metres, as slow as it takes to stand where it is to. */
export const park: LegModel = { ...drive, kind: 'park', tries: TRIES };

class Drives {
  private readonly p: Driving;
  private index = -1;
  /** The stretch as it was planned, and as far as it is free. */
  private whole!: Track;
  private track!: Track;
  private free = Infinity;
  /** m along the stretch at which that begins. */
  private from = 0;
  /** m along the stretch. */
  private s = 0;
  private told: { first: number; point: SetPoint } | null = null;
  private looked = -Infinity;
  private pressed = -Infinity;
  /** It has gone anywhere since it set out. */
  private moved = false;
  /** Ticks since which it is at the end of a stretch, and something is in its way. */
  private there: number | null = null;
  private blocked: number | null = null;
  /** Since when, and from which place of the stretch, it does not get on though it should. */
  private stuck: { tick: number; s: number } | null = null;
  /** Tick at which it was given this way, or last asked for a new one. */
  private asked: number | null = null;

  constructor({ params }: Leg) {
    this.p = inOut(params);
    this.next();
  }

  private next(): void {
    this.whole = this.track = lineOf(this.p.stretches[++this.index]!);
    this.free = Infinity;
    this.from = this.s = 0;
    this.told = null;
    this.there = this.stuck = null;
    this.looked = -Infinity;
  }

  step(view: PlanView, out: LegOutput): LegEnd {
    const { p } = this;
    const { tick } = view.state;
    this.asked ??= tick;
    const now = onGround(view.state, p);
    const { back } = p.stretches[this.index]!;
    const goes = back ? -now.speed : now.speed;
    const beside = nearestOn(this.whole, now.axle, Math.max(0, this.s - 1), this.s + Math.max(5, goes));
    const near = beside.off > STRAY / 2 ? nearestOn(this.whole, now.axle) : beside;
    this.s = near.at;
    // (From where it is now there is another.)
    if (near.off > STRAY) return this.moved ? 'again' : { no: 'It has come off its way.' };

    const left = endOf(this.whole) - OVER - this.s;
    const last = this.index === p.stretches.length - 1;
    if (last && p.ends === 'passing' && left < PASSES) return 'done';
    const at = left < THERE && Math.abs(goes) < STILL;
    if (at || (left < NEARLY && Math.abs(goes) < STILL)) {
      this.there ??= tick;
      if (at || tick - this.there > ticks(SETTLES)) {
        if (!last) {
          this.next();
          return this.step(view, out);
        }
        if (this.brakes(true, view, out)) return 'done';
      }
    } else {
      this.there = null;
      this.brakes(false, view, out);
    }

    if (tick - this.looked >= LOOKS) {
      this.looked = tick;
      this.lookOut(view, now, goes);
    }
    const passed = passedOn(this.track, this.s - this.from);
    if (this.told === null || passed >= this.told.first + USED) {
      const { points, speeds } = windowAt(this.track, passed, POINTS);
      this.told = { first: passed, point: { kind: 'path', id: 'path', frame: { kind: 'body', body: p.body }, points: points.map(v3.toTuple), speeds: speeds.map((v) => (back ? -v : v)) } };
    }
    out.setPoints.push(this.told.point);
    return this.waits(tick, goes, out);
  }

  /** The parking brake; whether it is as it is to be. */
  private brakes(on: boolean, view: PlanView, out: LegOutput): boolean {
    if (view.value('switch:park') === Number(!on)) {
      if (view.state.tick - this.pressed < ticks(PRESSES)) return false;
      this.pressed = view.state.tick;
      out.acts.push({ action: 'park', arg: { kind: 'none' } });
      return false;
    }
    return true;
  }

  /** As far as its way is free, and no farther. */
  private lookOut(view: PlanView, now: ReturnType<typeof onGround>, goes: number): void {
    const { p } = this;
    const reach = (goes * goes) / (2 * p.slow) + REACTS * Math.max(0, goes) + FURTHER;
    const { back } = p.stretches[this.index]!;
    const [before, after] = back ? [p.size.behind, p.size.ahead] : [p.size.ahead, p.size.behind];
    const lane: Lane = { track: this.whole, from: this.s, to: Math.min(endOf(this.whole) - OVER, this.s + reach), before, after, half: p.size.width / 2, over: p.size.over };
    const met = view.about === undefined ? null : firstMet(view.about(reach + p.size.ahead), now, lane);
    // (Never nearer than where it is: what has come close while it stood goes again or is gone round.)
    const free = met === null ? Infinity : Math.max(this.s, met - KEEPS);
    if (free === Infinity ? this.free === Infinity : Math.abs(free - this.free) < Math.max(SAME, ALIKE * (free - this.s))) return;
    this.free = free;
    this.from = free === Infinity ? 0 : Math.max(0, this.s - 1);
    this.track = free === Infinity ? this.whole : free - this.s < SHORTEST ? standing(this.whole, this.from) : cutAt(this.whole, this.from, free + OVER, p.slow);
    this.told = null;
  }

  /** What it says of itself: that it goes, that it waits for something, or that it gets nowhere. */
  private waits(tick: number, goes: number, out: LegOutput): LegEnd {
    const { p } = this;
    const rests = Math.abs(goes) < MOVES;
    this.moved ||= !rests;
    this.blocked = this.free - this.s < NEAR && rests ? (this.blocked ?? tick) : rests && this.free !== Infinity ? this.blocked : null;
    if (this.blocked !== null) this.stuck = null;
    else if (this.stuck === null || Math.abs(this.s - this.stuck.s) > FARTHER) this.stuck = { tick, s: this.s };
    if (this.stuck !== null && tick - this.stuck.tick > ticks(placeOn(this.track, this.s - this.from).speed > GOES ? STUCK : CREEPS)) return { no: 'It does not get away from where it stands.' };
    if (this.blocked !== null) {
      const since = tick - this.blocked;
      if (since > ticks(SAYS)) out.say = BLOCKED;
      if (since > ticks(GIVES_UP)) return { no: 'Something is in the way and does not go.' };
    }
    // (Who has not got anywhere since the last plan would be given the same one.)
    const waits = this.blocked !== null && tick - this.blocked > ticks(WAITS);
    if (!this.moved || !(waits || p.unseen) || tick - this.asked! < ticks(AGAIN)) return 'going';
    this.asked = tick;
    return 'again';
  }
}

/** No way at all: it stays where it is. */
const standing = (track: Track, from: number): Track => trackOf([placeOn(track, from).p, placeOn(track, from + FURTHER).p], [0, 0]);

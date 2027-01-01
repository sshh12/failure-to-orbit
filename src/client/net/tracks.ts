/**
 * OTHERS, DRAWN IN THE PAST. Of what somebody else moves only samples arrive, in the frame of whatever carries it. A track keeps them
 * and says where the thing was at a time between two of them, still in that frame: put on the frame as it is drawn now, whoever
 * stands on a sailing deck does not slide on it, whatever error the deck itself is drawn with.
 */
import type { FrameRef, FrameState, Motion } from '@/core/contracts/frames';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import { sameFrame } from '@/core/form/frame';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { utOfTick } from '@/sim/clock';
import { propagate, type Orbit } from '@/sim/orbit/kepler';
import { passing, placeIn, speedIn } from '@/sim/person/frames';

/** Kept of each thing: three seconds of the fastest stream. */
const KEPT = 32;
/** Beyond its newest sample a thing goes on for this long, s; then it stands on its frame. */
const ONWARD = 0.25;
/** An engine is taken to push on as last heard for this long, s: whoever flies free is drawn ahead of what is known. */
const PUSHED = 1;
/** Two samples further apart than this say nothing of a turning rate or an acceleration, s. */
const RELATED = 1.1;
/** What stood and moves off stood until so long before the first sample that says so, ticks. */
const SET_OFF = 12;

export interface Sample {
  tick: number;
  ref: FrameRef;
  /** In `ref`. `w`: null when it was not said. */
  p: Vec3;
  q: Quat;
  v: Vec3;
  w: Vec3 | null;
  /** Free in space: the conic it is on, and what pushes it off it, m/s^2 in the axes of `ref`. */
  orbit?: Orbit;
  push?: Vec3 | null;
  /** It came to rest: nothing more is said until it moves. */
  rests?: boolean;
}

/** Where a frame is at a tick, in the axes of its body; null: nobody knows. */
export type FrameAt = (ref: FrameRef, tick: number) => FrameState | null;

/** Something that moves on a frame, in the axes the frame is given in. */
export function placed(f: FrameState, m: Motion): Motion {
  const q = quat.mul(f.r, m.q);
  return { p: placeIn(f, m.p), q, v: speedIn(f, m.p, m.v), w: v3.add(m.w, quat.rotateInv(m.q, f.w)) };
}

/** The same as somebody on frame `f` has it. */
export function within(f: FrameState, m: Motion): Motion {
  const p = quat.rotateInv(f.r, v3.sub(m.p, f.o));
  const q = quat.mul(quat.conj(f.r), m.q);
  return { p, q, v: v3.sub(quat.rotateInv(f.r, v3.sub(m.v, f.v)), v3.cross(f.w, p)), w: v3.sub(m.w, quat.rotateInv(q, f.w)) };
}

/** A frame a moment earlier or later, by how it moves now against another that is known at both times. */
export function carried(f: FrameState, now: FrameState, then: FrameState, seconds: number): FrameState {
  const at = quat.rotateInv(now.r, v3.sub(f.o, now.o));
  const rel = passing(f, now, at);
  const p = v3.addScaled(at, rel.v, seconds);
  const r = quat.mul(quat.fromRotVec(v3.scale(rel.w, seconds)), quat.mul(quat.conj(now.r), f.r));
  return { o: placeIn(then, p), r: quat.normalize(quat.mul(then.r, r)), v: speedIn(then, p, rel.v), w: f.w };
}

const near = (a: Quat, b: Quat): number => (a.x * b.x + a.y * b.y + a.z * b.z + a.w * b.w < 0 ? -1 : 1);

/** The way between two states `h` seconds apart in one frame, at the share `u` of it: through both places with both speeds. */
export function between(a: Motion, b: Motion, h: number, u: number): Motion {
  const u2 = u * u;
  const u3 = u2 * u;
  const [pa, va, pb, vb] = [2 * u3 - 3 * u2 + 1, (u3 - 2 * u2 + u) * h, 3 * u2 - 2 * u3, (u3 - u2) * h];
  const [da, dva, dvb] = [(6 * u2 - 6 * u) / h, 3 * u2 - 4 * u + 1, 3 * u2 - 2 * u];
  const mix = (k: 'x' | 'y' | 'z'): number => pa * a.p[k] + va * a.v[k] + pb * b.p[k] + vb * b.v[k];
  const pace = (k: 'x' | 'y' | 'z'): number => da * (a.p[k] - b.p[k]) + dva * a.v[k] + dvb * b.v[k];
  const s = near(a.q, b.q) * u;
  const l = 1 - u;
  return {
    p: { x: mix('x'), y: mix('y'), z: mix('z') },
    v: { x: pace('x'), y: pace('y'), z: pace('z') },
    q: quat.normalize({ x: l * a.q.x + s * b.q.x, y: l * a.q.y + s * b.q.y, z: l * a.q.z + s * b.q.z, w: l * a.q.w + s * b.q.w }),
    w: v3.lerp(a.w, b.w, u),
  };
}

export class Track {
  private readonly samples: Sample[] = [];

  get newest(): Sample | null {
    return this.samples[this.samples.length - 1] ?? null;
  }

  /** False: it is no newer than what is known. */
  add(s: Sample): boolean {
    const last = this.newest;
    if (last !== null && s.tick <= last.tick) return false;
    if (last !== null && last.rests && s.tick - last.tick > 2 * SET_OFF) this.samples.push({ ...last, tick: s.tick - SET_OFF });
    this.samples.push(s);
    while (this.samples.length > KEPT) this.samples.shift();
    return true;
  }

  clear(): void {
    this.samples.length = 0;
  }

  /** Where it was at a tick, and in which frame. `frames` is asked only where one frame takes it over from another. Null: nothing is known of it. */
  at(tick: number, frames: FrameAt): { ref: FrameRef; m: Motion } | null {
    const all = this.samples;
    let i = all.length - 1;
    if (i < 0) return null;
    while (i >= 0 && all[i]!.tick > tick) i--;
    if (i < 0) return { ref: all[0]!.ref, m: onward(all[0]!, null, tick) };
    const a = all[i]!;
    const b = all[i + 1];
    if (b === undefined) return { ref: a.ref, m: onward(a, i > 0 ? all[i - 1]! : null, tick) };
    const h = (b.tick - a.tick) / TICKS_PER_SECOND;
    const from = this.into(a, all[i - 1] ?? null, b.ref, frames);
    if (from === null) return { ref: b.ref, m: onward(b, null, tick) };
    return { ref: b.ref, m: between(from, motionOf(b, a), h, (tick - a.tick) / (b.tick - a.tick)) };
  }

  /** A sample as the frame of the next one has it, both frames being where they were at its tick. */
  private into(s: Sample, before: Sample | null, ref: FrameRef, frames: FrameAt): Motion | null {
    const m = motionOf(s, before);
    if (sameFrame(s.ref, ref)) return m;
    const from = frames(s.ref, s.tick);
    const to = frames(ref, s.tick);
    return from === null || to === null ? null : within(to, placed(from, m));
  }
}

/** How a sample moves; its turning rate, where it was not said, from the attitude of the sample beside it. */
function motionOf(s: Sample, beside: Sample | null): Motion {
  return { p: s.p, q: s.q, v: s.v, w: s.w ?? turnOf(s, beside) };
}

function turnOf(s: Sample, beside: Sample | null): Vec3 {
  if (beside === null || !sameFrame(s.ref, beside.ref)) return v3.zero();
  const h = (s.tick - beside.tick) / TICKS_PER_SECOND;
  if (h === 0 || Math.abs(h) > RELATED) return v3.zero();
  return v3.scale(quat.toRotVec(quat.mul(quat.conj(beside.q), s.q)), 1 / h);
}

/** From a sample on, or back from it, by what it says itself and what the one before it tells of its acceleration. */
function onward(s: Sample, before: Sample | null, tick: number): Motion {
  const m = motionOf(s, before);
  const dt = (tick - s.tick) / TICKS_PER_SECOND;
  if (s.rests || dt === 0) return m;
  const short = Math.max(-ONWARD, Math.min(ONWARD, dt));
  const q = quat.normalize(quat.mul(m.q, quat.fromRotVec(v3.scale(m.w, short))));
  if (s.orbit !== undefined) {
    const at = propagate(s.orbit, utOfTick(tick));
    const t = Math.max(0, Math.min(PUSHED, dt));
    if (!s.push || t === 0) return { p: at.r, v: at.v, q, w: m.w };
    // (What the push gave in its time is kept as speed from there on.)
    return { p: v3.addScaled(at.r, s.push, t * (dt - t / 2)), v: v3.addScaled(at.v, s.push, t), q, w: m.w };
  }
  const h = before !== null && sameFrame(before.ref, s.ref) ? (s.tick - before.tick) / TICKS_PER_SECOND : Infinity;
  const a = h <= RELATED && dt > 0 ? v3.scale(v3.sub(s.v, before!.v), 1 / h) : v3.zero();
  const stands = Math.abs(dt) > ONWARD;
  return { p: v3.addScaled(v3.addScaled(m.p, m.v, short), a, (short * short) / 2), v: stands ? v3.zero() : v3.addScaled(m.v, a, short), q, w: stands ? v3.zero() : m.w };
}

// --------------------------------------------------------------------------------------------------- how far back

/** Memory of late samples, ms. */
const REMEMBERED = 5000;

/**
 * HOW FAR BEHIND THE SERVER A STREAM IS DRAWN: so far that the next sample is there before it is needed. It goes back quickly when the
 * link gets worse and comes nearer slowly, so nobody sees the others run faster or slower.
 */
export class Delay {
  private readonly late: { atMs: number; lag: number }[] = [];
  private now: number;
  private at: number | null = null;

  /** `least`, `most`: seconds. */
  constructor(
    readonly least: number,
    readonly most: number,
  ) {
    this.now = Math.min(most, 2 * least);
  }

  /** Just before a sample arrives: `lag` seconds of the server's time have gone by since the newest one held. */
  note(lag: number, nowMs: number): void {
    // (Those that are smaller and older will never be the largest again.)
    while (this.late.length > 0 && this.late[this.late.length - 1]!.lag <= lag) this.late.pop();
    this.late.push({ atMs: nowMs, lag });
  }

  seconds(nowMs: number): number {
    while (this.late.length > 1 && nowMs - this.late[0]!.atMs > REMEMBERED) this.late.shift();
    const target = this.late.length === 0 ? this.now : Math.max(this.least, Math.min(this.most, this.late[0]!.lag));
    const dt = this.at === null ? 0 : Math.max(0, nowMs - this.at) / 1000;
    this.at = nowMs;
    this.now = target > this.now ? Math.min(target, this.now + 0.25 * dt) : Math.max(target, this.now - 0.02 * dt);
    return this.now;
  }

  clear(): void {
    this.late.length = 0;
    this.at = null;
  }
}

/** A thing runs at most so much faster or slower than its time while it goes over to another delay. */
const SLIDE = 0.25;
/** The last of it is eased, s: the clocks it is reckoned from jitter by a tick. */
const EASE = 0.4;

/** The delay of one thing on its way to `target`, all in seconds: nothing leaps when it goes from free flight to a deck. */
export function slide(behind: number, target: number, dt: number): number {
  const way = target - behind;
  const step = Math.max(-SLIDE * dt, Math.min(SLIDE * dt, way * Math.min(1, dt / EASE)));
  return behind + step;
}

// ----------------------------------------------------------------------------------------------------- put right

/** An offset takes at least so long to fade, ms, and at most so long however large it is. */
const FADE = 150;
export const FADE_MOST = 600;
/** Where it can, it fades no faster than this, m/s: under a centimetre in a frame. */
const UNSEEN = 0.5;
/** Further off than this nothing is eased, m. */
const LEAP = 200;

/** What a new sample changed of the picture, fading: the thing goes on from where it was drawn. */
export class Eased {
  private move: Vec3 = v3.zero();
  private turn: Vec3 = v3.zero();
  private atMs = 0;
  private forMs = 0;

  /** It is drawn at `drawn` and belongs at `right`; both in the axes of the picture. */
  from(drawn: Pick<Motion, 'p' | 'q'>, right: Pick<Motion, 'p' | 'q'>, nowMs: number): void {
    const move = v3.sub(drawn.p, right.p);
    const way = v3.len(move);
    this.forMs = 0;
    if (way > LEAP) return;
    this.move = move;
    this.turn = quat.toRotVec(quat.mul(drawn.q, quat.conj(right.q)));
    this.atMs = nowMs;
    this.forMs = Math.max(FADE, Math.min(FADE_MOST, (1500 * way) / UNSEEN));
  }

  /** `m` as it is drawn. */
  onto(m: Motion, nowMs: number): Motion {
    const s = this.forMs === 0 ? 1 : (nowMs - this.atMs) / this.forMs;
    if (s >= 1) return m;
    const k = s <= 0 ? 1 : (1 - s) * (1 - s) * (1 + 2 * s);
    return { ...m, p: v3.addScaled(m.p, this.move, k), q: quat.normalize(quat.mul(quat.fromRotVec(v3.scale(this.turn, k)), m.q)) };
  }
}

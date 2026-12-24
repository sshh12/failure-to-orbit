/**
 * WHERE THE FEET ARE. A foot that is down stays on its spot of the floor, whatever the body over it does: the spot is moved back by what
 * the body was drawn to have moved and turned. The phase of the walk only says when it lets go and where it comes down next, so nobody
 * slides who changes pace, turns, or is drawn a little off by a correction. A foot in the air makes for one spot of the floor, looked up
 * ahead of time: on stairs that is one stair all the way, not every stair it passes over.
 */
import { DEG, clamp, lerp, saturate, smoothstep } from '@/core/math/scalar';
import type { Gait } from './gait';
import { BODY, ankleAhead, setFoot, shortOf, SIDES, signOf, type Posture } from './skeleton';

/** Speeds, m/s, at which standing becomes walking and walking standing. */
const SETS_OFF = 0.2;
const COMES_TO_REST = 0.12;
/** Metres and radians a resting foot may be from where it belongs before it is put there; seconds that takes. */
const CLUMSY = 0.07;
const TWISTED = 0.5;
const STEP_TIME = 0.34;
/**
 * A foot lets go out of turn rather than pull the hips down into a lunge or be twisted under the body: metres the hips would have to come
 * down for one that is left behind, metres from ankle to hip joint, and radians of turn, those with the other foot down or in the air.
 * Seconds until it is under the body again.
 */
const LUNGE = 0.09;
const TOO_FAR = 0.5;
const TOO_TWISTED = 1.05;
const FAR_TOO_TWISTED = 1.2;
const CATCHES = 0.26;
/** Ground this much over or under where the way leads, m, is a wall or a hole: nobody steps there. */
const NO_STEP = 0.45;
/** Nobody steps this far up or down either, m, if a shorter step will do: in so many seconds it is drawn in until it ends under the body. */
const TOO_STEEP = 0.3;
const SHIES = 0.25;
/** Seconds after which a foot in the air has gone over by half to another spot or another height of it, and m/s of that height while there is time. */
const LOOKS_AGAIN = 0.04;
const LIFTS = 3;
/** m/s at which a foot that is down follows its ground. */
const SETTLES = 0.6;
/** Radians a second a sole rolls at most: a stop in the middle of a step lays the foot down instead of dropping it. */
const ROLLS = 20;

interface Spot { x: number; y: number; z: number; yaw: number; pitch: number }
const newSpot = (): Spot => ({ x: 0, y: 0, z: 0, yaw: 0, pitch: 0 });

/** As a spot: where its sole is in body axes, the height against the plane of the soles, the turn, and toes down, rad. */
export interface Foot extends Spot {
  down: boolean;
  /** Phase of this foot: 0 when the walk brings it down. */
  phase: number;
  /** It came down out of turn, so it waits for its next phase before it leaves. */
  waits: boolean;
  /** In the air: share of the way done, phase at which it left, and seconds of a step the walk does not drive (0 = it does). */
  way: number;
  left: number;
  timed: number;
  /** Where it left, against the body; the spot of the floor it left. */
  from: Spot;
  start: Spot;
  lift: number;
  /** m/s against the body, now and when it left. */
  vx: number;
  vy: number;
  outX: number;
  outY: number;
  /** 0 .. 1: how much the step is drawn in, for ground that lies too high or too low. */
  shy: number;
  /** Seconds until it comes down, the spot of the floor where, and how it stands there against the body as that will be then. */
  due: number;
  spot: Spot;
  to: Spot;
}
const newFoot = (): Foot => ({ ...newSpot(), down: true, phase: 0, waits: false, way: 0, left: 0, timed: 0, from: newSpot(), start: newSpot(), lift: 0, vx: 0, vy: 0, outX: 0, outY: 0, shy: 0, due: 0, spot: newSpot(), to: newSpot() });

export interface Steps {
  /** Two steps are one turn: the left foot comes down at 0, the right one at a half. */
  phase: number;
  /** Turns of it since the last picture. */
  gone: number;
  going: boolean;
  feet: [Foot, Foot];
  /** Radians a second they turn to the left. */
  spin: number;
}
export const newSteps = (): Steps => ({ phase: 0, gone: 0, going: false, feet: [newFoot(), newFoot()], spin: 0 });

/** What the feet have to go by. */
export interface Tread {
  q: Gait;
  speed: number;
  /** Way they go in body axes, unit. */
  ahead: number;
  aside: number;
  /** 0 at rest .. 1 under way. */
  stir: number;
  suited: boolean;
  hipYaw: number;
  /** Metres ahead of the hips a straight leg comes down, and behind them it still stands. */
  front: number;
  rear: number;
  /** Metres the ground rises a metre of the way. */
  slope: number;
  /** Lean of the trunk, rad: people fall into their steps. */
  lean: number;
  /** Feet this much wider apart, m, where the floor throws them about. */
  brace: number;
  /** Height of the hips over their mean: in flight the feet hang from them. */
  up: number;
  /** Where the hip joints are, x y z a side. */
  hips: Float64Array;
  movedX: number;
  movedY: number;
  movedZ: number;
  turned: number;
  /** Ground under each foot against the plane of the soles, m. */
  floor: readonly [number, number] | null;
  dt: number;
}

const part = (x: number): number => x - Math.floor(x);
/** The heel comes down first and leaves first; walking backwards it is the toe, and less of both. On stairs the whole sole comes down. */
const rolled = (t: Tread, pitch: number): number => pitch * t.stir * (t.ahead >= 0 ? t.ahead : 0.35 * t.ahead);
const striking = (t: Tread): number => rolled(t, -lerp(18, 6, t.q.run) * (1 - 0.5 * t.q.low) * (1 - smoothstep(0.2, 0.6, Math.abs(t.slope))) * DEG);
const leaving = (t: Tread): number => rolled(t, lerp(48, 62, t.q.run) * (1 - 0.45 * t.q.low) * (t.suited ? 0.7 : 1) * DEG);

/** How a sole stands at `u` of its time on the ground: down with the heel first, flat, and up on the toe. */
const rollAt = (t: Tread, u: number): number => (u < 0.14 ? striking(t) * (1 - u / 0.14) : u > 0.55 ? leaving(t) * Math.pow((u - 0.55) / 0.45, 1.6) : 0);
/** One that would come down when more than this share of its time is over is carried on to the next step. */
const TOO_LATE = 0.85;

/** Seconds a foot takes from the floor to the floor. */
const flightOf = (f: Foot, q: Gait): number => (f.timed > 0 ? f.timed : (1 - f.left) * q.cycle);

/** Where a foot belongs next: ahead under way, under its hip at rest. One that is on its way goes over to another stance by the share `ease`. */
function aim(f: Foot, side: number, phase: number, t: Tread, going: boolean, spin: number, ease: number): void {
  const { q, hips } = t;
  const { to } = f;
  const sign = signOf(side);
  const wide = sign * ((going ? lerp(0.075, 0.04, q.run) : BODY.hipY + 0.01) + (t.suited ? 0.03 : 0) + t.brace);
  if (!going) {
    to.x = 0;
    to.y = wide;
    to.yaw += (sign * 7 * DEG + clamp(0.12 * spin, -0.5, 0.5) - to.yaw) * ease;
    to.pitch -= to.pitch * ease;
    return;
  }
  // The rest of the way over the foot lies behind the hips, as far as the leg goes along with it: uphill that is hardly at all. A foot put
  // down out of turn goes where it would be by then if it had come down in time.
  const late = f.down ? 0 : part(phase + f.due / q.cycle), behind = late < q.share ? late * q.stride : 0;
  to.pitch += (rollAt(t, behind > 0 ? late / q.share : 0) - to.pitch) * ease;
  const reach = Math.min(Math.max(q.ground * lerp(0.5, 0.42, q.run), q.ground - t.rear), t.front) + 0.12 * Math.sin(t.lean) - behind;
  const x = t.ahead * reach - Math.sin(t.hipYaw) * wide, y = t.aside * reach + Math.cos(t.hipYaw) * wide;
  // Somebody who leans back against a stop has the hips behind the soles: the leg reaches from there.
  const hx = hips[3 * side]!, hy = hips[3 * side + 1]!;
  const far = Math.hypot(x - hx, y - hy);
  const k = Math.min(1, (Math.max(0.1, t.front) + 0.04) / Math.max(far, 1e-6));
  to.x = hx + (x - hx) * k;
  to.y = hy + (y - hy) * k;
  to.yaw += (t.hipYaw + sign * lerp(6, 2, q.run) * DEG - to.yaw) * ease;
}

function lift(f: Foot, height: number, timed: number, left: number): void {
  f.down = false;
  f.way = 0;
  f.left = left;
  f.timed = timed;
  f.lift = height;
  for (const at of [f.from, f.start, f.spot]) {
    at.x = f.x;
    at.y = f.y;
    at.z = f.z;
    at.yaw = f.yaw;
    at.pitch = f.pitch;
  }
  f.outX = f.vx;
  f.outY = f.vy;
}

/** From rest, or out of a jump: the foot behind goes first, sideways the one on that side, and the other has just come down. */
function setOff(s: Steps, t: Tread): void {
  const [left, right] = s.feet;
  let first: number;
  if (!left.down || !right.down) {
    first = left.down ? 1 : 0;
    const f = s.feet[first]!;
    s.phase = part(Math.max(t.q.share, 1 - (f.timed * (1 - f.way)) / t.q.cycle) - first / 2);
    return;
  }
  if (Math.abs(t.aside) > 0.7) first = t.aside > 0 ? 0 : 1;
  else first = left.x * t.ahead + left.y * t.aside <= right.x * t.ahead + right.y * t.aside ? 0 : 1;
  left.waits = right.waits = false;
  s.phase = part(Math.max(t.q.share, 0.5) - first / 2);
}

function turn(at: Spot, by: number): void {
  const c = Math.cos(by), n = Math.sin(by), { x } = at;
  at.x = c * x + n * at.y;
  at.y = c * at.y - n * x;
  at.yaw -= by;
}

/** One picture further along the way: the spots move back under the body, the phase goes on. True where the walk begins anew at another phase. */
export function advance(s: Steps, t: Tread): boolean {
  if (t.dt > 0) s.spin += (t.turned / t.dt - s.spin) * (1 - Math.pow(2, -t.dt / 0.08));
  // Without a word about the ground it is the plane of the soles, wherever that goes.
  const rose = t.floor ? t.movedZ : 0;
  for (const f of s.feet) {
    if (f.down) {
      turn(f, t.turned);
      f.x -= t.movedX;
      f.y -= t.movedY;
      f.z -= rose;
    } else {
      // Once in the air it comes along with the body that turns over it.
      turn(f.from, t.turned * (1 - f.way) * (1 - f.way));
      for (const at of [f.start, f.spot]) {
        turn(at, t.turned);
        at.x -= t.movedX;
        at.y -= t.movedY;
        at.z -= rose;
      }
    }
  }
  const going = t.speed > (s.going ? COMES_TO_REST : SETS_OFF);
  const anew = going && !s.going;
  if (anew) {
    setOff(s, t);
    for (const side of SIDES) s.feet[side]!.phase = part(s.phase + side / 2);
  }
  if (!going && s.going) {
    for (const f of s.feet) if (!f.down && f.timed === 0) lift(f, 0.015, 0.12 + 0.22 * (1 - f.way), 0);
  }
  s.going = going;
  s.gone = going ? Math.min(0.9, Math.hypot(t.movedX, t.movedY) / t.q.stride) : 0;
  s.phase = part(s.phase + s.gone);
  return anew;
}

/** The ground seen under a foot, or what was expected there where nobody could step. */
const groundOr = (t: Tread, side: number, expected: number): number => (t.floor && Math.abs(t.floor[side]! - expected) < NO_STEP ? t.floor[side]! : expected);

/** The feet at the phase `advance` came to. Returns those that came down: 1 the left, 2 the right. */
export function stepFeet(s: Steps, t: Tread): number {
  const { q } = t;
  const { going, gone } = s;
  let struck = 0;
  for (const side of SIDES) {
    const f = s.feet[side]!;
    const phase = part(s.phase + side / 2);
    if (f.down) {
      f.z = t.floor ? f.z + clamp(groundOr(t, side, f.z) - f.z, -SETTLES * t.dt, SETTLES * t.dt) : 0;
      if (phase < q.share) f.waits = false;
      if (leftBehind(f, side, t, going, s.feet[1 - side]!.down)) lift(f, 0.05, CATCHES, phase);
      else if (going && phase >= q.share && !f.waits) {
        // It let go between two pictures: the way since then is already part of its flight.
        const late = Math.min(phase - q.share, gone);
        f.x += t.ahead * late * q.stride;
        f.y += t.aside * late * q.stride;
        lift(f, lerp(0.045, 0.2, q.run * (1 - 0.8 * q.low)) + (t.suited ? 0.02 : 0) + 0.5 * q.rise, 0, phase - late);
      }
    }
    if (!f.down) {
      const down = part(phase + (f.timed * (1 - f.way)) / q.cycle);
      if (going && f.timed > 0 && down > TOO_LATE * q.share && down < 0.95) {
        // It would come down when it should be on its way already: the walk takes it on from here.
        lift(f, f.lift, 0, phase);
        f.phase = phase;
      }
      const fresh = f.way === 0;
      if (f.timed > 0) f.way += t.dt / f.timed;
      else f.way = phase < f.phase && phase < 0.5 ? 1 : saturate((phase - f.left) / Math.max(1e-3, 1 - f.left));
      f.due = Math.max(0, 1 - f.way) * flightOf(f, q);
      const ease = fresh ? 1 : 1 - Math.pow(2, -t.dt / LOOKS_AGAIN);
      aim(f, side, phase, t, going, s.spin, ease);
      look(f, side, t, fresh, ease);
      if (f.way >= 1) {
        // It came down between two pictures: what they have turned since then it did not turn with them.
        const since = f.timed > 0 ? ((f.way - 1) * f.timed) / t.dt : phase < gone ? phase / gone : 0;
        f.down = true;
        f.waits = phase >= q.share;
        f.timed = 0;
        f.x = f.spot.x;
        f.y = f.spot.y;
        f.z = f.spot.z;
        f.yaw = f.to.yaw - t.turned * Math.min(1, since);
        struck |= 1 << side;
      } else fly(f, t);
    }
    if (f.down) {
      aim(f, side, phase, t, going, s.spin, 1);
      const u = f.waits ? 0 : Math.min(1, phase / q.share);
      f.vx = -t.ahead * t.speed;
      f.vy = -t.aside * t.speed;
      const most = (going && !f.waits ? 1 : 0.5) * ROLLS * t.dt;
      f.pitch += clamp(rollAt(t, u) - f.pitch, -most, most);
    }
    f.phase = phase;
  }
  if (!going) settle(s);
  return struck;
}

/** The body has gone further than this foot can stay. */
function leftBehind(f: Foot, side: number, t: Tread, going: boolean, other: boolean): boolean {
  // By the next picture they have turned as far again.
  if (Math.abs(f.yaw - t.hipYaw) + Math.abs(t.turned) > (other ? TOO_TWISTED : FAR_TOO_TWISTED)) return true;
  const hx = t.hips[3 * side]!, hy = t.hips[3 * side + 1]!;
  const ahead = ankleAhead(f.pitch);
  const dx = f.x + Math.cos(f.yaw) * ahead - hx, dy = f.y + Math.sin(f.yaw) * ahead - hy;
  if (Math.hypot(dx, dy) > TOO_FAR) return true;
  return going && dx * t.ahead + dy * t.aside < 0 && shortOf(hx, hy, t.hips[3 * side + 2]!, f.x, f.y, f.z, f.yaw, f.pitch) > LUNGE;
}

/** The spot it makes for: at first wherever the way leads, in the end fixed to the floor. */
function look(f: Foot, side: number, t: Tread, fresh: boolean, ease: number): void {
  const { spot, to } = f;
  const led = t.slope * (spot.x * t.ahead + spot.y * t.aside), step = t.floor ? t.floor[side]! - led : 0;
  if (fresh) f.shy = 0;
  else if (Math.abs(step) > TOO_STEEP) f.shy = Math.min(1, f.shy + t.dt / SHIES);
  const x = to.x * (1 - f.shy) + t.ahead * t.speed * f.due, y = to.y * (1 - f.shy * Math.abs(t.aside)) + t.aside * t.speed * f.due;
  // A spot that is good enough is kept: at the edge of a stair a hair's breadth is a whole stair.
  const off = Math.hypot(x - spot.x, y - spot.y) + 0.05 * (1 - smoothstep(0.1, 0.3, f.way));
  const free = fresh ? 1 : ease * (1 - smoothstep(0.6, 1, f.way)) * smoothstep(0.012, 0.05, off);
  // Before it is looked at the ground there is thought to lie on the slope they are on.
  if (fresh) spot.z += t.slope * ((x - spot.x) * t.ahead + (y - spot.y) * t.aside);
  spot.x += (x - spot.x) * free;
  spot.y += (y - spot.y) * free;
  // What is known of the ground is of the spot of the last picture.
  if (!t.floor) spot.z = 0;
  else if (!fresh) {
    const gap = groundOr(t, side, led) - spot.z, most = Math.max(LIFTS, (2 * Math.abs(gap)) / Math.max(f.due, t.dt)) * t.dt;
    spot.z += clamp(gap * ease, -most, most);
  }
  to.x = spot.x - t.ahead * t.speed * f.due;
  to.y = spot.y - t.aside * t.speed * f.due;
}

/** On its way: a cubic that leaves and meets the floor with the floor's own speed. */
function fly(f: Foot, t: Tread): void {
  const { q } = t;
  const { from, to } = f;
  const u = f.way, u2 = u * u, u3 = u2 * u;
  const time = flightOf(f, q), most = 0.55 + 0.4 * q.ground;
  const leaves = Math.min(time, most / Math.max(1e-6, Math.hypot(f.outX, f.outY))), meets = -Math.min(time * t.speed, most);
  const a = 2 * u3 - 3 * u2 + 1, b = (u3 - 2 * u2 + u) * leaves, c = (u3 - u2) * meets;
  const wasX = f.x, wasY = f.y;
  // What that leaves of the floor's speed it takes up in the last moment, pulling back from up to three centimetres further ahead.
  const pulls = Math.max(0, time * t.speed - most), back = pulls > 0 ? pulls * Math.pow(u, Math.max(3, 12 * pulls)) * (1 - u) : 0;
  f.x = a * from.x + (1 - a) * to.x + b * f.outX + (c + back) * t.ahead;
  f.y = a * from.y + (1 - a) * to.y + b * f.outY + (c + back) * t.aside;
  if (f.timed === 0) {
    // In a long flight the legs gather under the body instead of splitting like a hurdler's.
    const gather = 0.35 * smoothstep(0.15, 0.45, q.flight) * Math.sin(Math.PI * u) * (f.x * t.ahead + f.y * t.aside);
    f.x -= gather * t.ahead;
    f.y -= gather * t.aside;
  }
  if (t.dt > 0) {
    f.vx = (f.x - wasX) / t.dt;
    f.vy = (f.y - wasY) / t.dt;
  }
  // A single stair it goes up before it is over it, and down only beyond its edge; on a flight of them it keeps to the slope.
  const { start, spot } = f;
  const wayX = spot.x - start.x, wayY = spot.y - start.y;
  const come = saturate(((f.x - start.x) * wayX + (f.y - start.y) * wayY) / Math.max(1e-4, wayX * wayX + wayY * wayY));
  const steep = Math.abs(t.slope), rise = spot.z - start.z;
  const over = lerp(rise > 0 ? smoothstep(0, 0.5, u) : smoothstep(0.2, 0.9, u), come, Math.max(smoothstep(0.1, 0.5, steep), smoothstep(0.2, 0.4, Math.abs(rise))));
  const clear = lerp(f.lift, Math.min(f.lift, 0.05), smoothstep(0.1, 0.5, steep)) * Math.pow(Math.sin(Math.PI * Math.pow(u, 0.8)), 1 + 0.6 * q.run)
    + Math.min(0.12, 0.25 * Math.max(Math.abs(rise) * smoothstep(0, 0.3, steep), rise)) * Math.sin(Math.PI * u);
  const hangs = f.timed > 0 ? 0 : 0.9 * Math.max(0, t.up) * smoothstep(0, 0.12, u) * smoothstep(1, 0.88, u);
  // While it goes slower than the floor it is not on it: it rises as it falls behind, and comes down as it is pulled back.
  const trails = Math.max(0, time * Math.hypot(f.outX, f.outY) - most), behind = trails > 0 ? trails * u * Math.pow(1 - u, Math.max(3, 12 * trails)) : 0;
  f.z = start.z + rise * over + clear + hangs + 0.15 * (back + behind);
  // A leg does not turn further than this in its hip.
  from.yaw = clamp(from.yaw, t.hipYaw - 1.3, t.hipYaw + 1.3);
  f.yaw = lerp(from.yaw, to.yaw, smoothstep(0, 1, u));
  f.pitch = lerp(from.pitch * (1 + 0.15 * Math.sin(Math.PI * saturate(2 * u))), to.pitch, smoothstep(0, 0.87, u));
}

/** At rest the feet are put back under the body one after the other, after a stop as after a turn on the spot. */
function settle(s: Steps): void {
  let worst = 0;
  let which: Foot | null = null;
  const free = s.feet[0].down && s.feet[1].down;
  for (const side of SIDES) {
    const f = s.feet[side]!;
    if (!f.down) continue;
    const off = Math.max(Math.hypot(f.x - f.to.x, f.y - f.to.y) / CLUMSY, Math.abs(f.yaw - signOf(side) * 7 * DEG) / TWISTED);
    if (off > worst) {
      worst = off;
      which = f;
    }
  }
  if (which && worst > (free ? 1 : 6)) lift(which, 0.05, Math.abs(s.spin) > 1.5 ? 0.7 * STEP_TIME : STEP_TIME, 0);
}

/** Somebody comes to their feet: each foot stays where it was drawn, if one can stand like that, and is put right otherwise. */
export function land(s: Steps, side: number, x: number, y: number, z: number, yaw: number, pitch: number): void {
  const f = s.feet[side]!;
  f.x = x;
  f.y = y;
  f.z = Math.abs(z) < NO_STEP ? z : 0;
  f.yaw = yaw;
  f.pitch = pitch;
  f.phase = part(s.phase + side / 2);
  f.waits = true;
  f.timed = 0;
  f.down = true;
  const off = Math.hypot(x, y - signOf(side) * BODY.hipY);
  if (off > 0.35 || Math.abs(yaw) > 0.8) lift(f, 0.03, 0.12 + 0.3 * off, 0);
}

/** Where to look for the ground at the next call: a foot that is down has moved back under the body by then, and so has a spot. */
export function lookFor(s: Steps, t: Tread, probe: Float64Array): void {
  for (const side of SIDES) {
    const f = s.feet[side]!;
    const at = f.down ? f : f.spot;
    probe[2 * side] = at.x + t.turned * at.y - t.movedX;
    probe[2 * side + 1] = at.y - t.turned * at.x - t.movedY;
  }
}

export function writeFeet(s: Steps, o: Posture): void {
  for (const side of SIDES) {
    const f = s.feet[side]!;
    setFoot(o, side, f.x, f.y, f.z, f.yaw, f.pitch);
  }
}

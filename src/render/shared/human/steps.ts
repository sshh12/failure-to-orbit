/**
 * WHERE THE FEET ARE. A foot that is down stays on its spot of the floor, whatever the body over it does: the spot is moved back by what
 * the body was drawn to have moved and turned. The phase of the walk only says when it lets go and where it comes down next, so nobody
 * slides who changes pace, turns, or is drawn a little off by a correction.
 */
import { DEG, clamp, lerp, saturate, smoothstep } from '@/core/math/scalar';
import type { Gait } from './gait';
import { BODY, setFoot, SIDES, signOf, type Posture } from './skeleton';

/** Speeds, m/s, at which standing becomes walking and walking standing. */
const SETS_OFF = 0.2;
const COMES_TO_REST = 0.12;
/** Metres and radians a resting foot may be from where it belongs before it is put there; seconds that takes. */
const CLUMSY = 0.07;
const TWISTED = 0.5;
const STEP_TIME = 0.34;
/** Metres from its hip, and radians of turn, at which a planted foot lets go, come what may. */
const TOO_FAR = 0.78;
const TOO_TWISTED = 1.05;
/** Radians a second a sole rolls at most: a stop in the middle of a step lays the foot down instead of dropping it. */
const ROLLS = 20;

export interface Foot {
  down: boolean;
  /** Spot of the sole in body axes, its height against the plane of the soles, its turn, and toes down, rad. */
  x: number;
  y: number;
  z: number;
  yaw: number;
  pitch: number;
  /** Phase of this foot: 0 when the walk brings it down. */
  phase: number;
  /** It came down out of turn, so it waits for its next phase before it leaves. */
  waits: boolean;
  /** In the air: share of the way done, phase at which it left, and seconds of a step the walk does not drive (0 = it does). */
  way: number;
  left: number;
  timed: number;
  from: { x: number; y: number; z: number; yaw: number; pitch: number };
  lift: number;
  /** Where it comes down next, body axes. */
  toX: number;
  toY: number;
}
const newFoot = (): Foot => ({ down: true, x: 0, y: 0, z: 0, yaw: 0, pitch: 0, phase: 0, waits: false, way: 0, left: 0, timed: 0, from: { x: 0, y: 0, z: 0, yaw: 0, pitch: 0 }, lift: 0, toX: 0, toY: 0 });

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
  /** Metres ahead of the hips a straight leg comes down. */
  reach: number;
  /** Lean of the trunk, rad: people fall into their steps. */
  lean: number;
  /** Feet this much wider apart, m, where the floor throws them about. */
  brace: number;
  /** Height of the hips over their mean: in flight the feet hang from them. */
  up: number;
  movedX: number;
  movedY: number;
  turned: number;
  /** Ground under each foot against the plane of the soles, m. */
  floor: readonly [number, number] | null;
  dt: number;
}

const part = (x: number): number => x - Math.floor(x);
/** Nobody steps into a hole or onto a wall. */
const floorAt = (t: Tread, side: number): number => clamp(t.floor ? t.floor[side]! : 0, -0.6, 0.6);
/** The heel comes down first and leaves first; walking backwards it is the toe, and less of both. */
const rolled = (t: Tread, pitch: number): number => pitch * t.stir * (t.ahead >= 0 ? t.ahead : 0.35 * t.ahead);
const striking = (t: Tread): number => rolled(t, -lerp(18, 6, t.q.run) * (1 - 0.5 * t.q.low) * DEG);
const leaving = (t: Tread): number => rolled(t, lerp(48, 62, t.q.run) * (1 - 0.45 * t.q.low) * (t.suited ? 0.7 : 1) * DEG);

/** Where a foot belongs next: ahead under way, under its hip at rest. Returns its turn. */
function aim(f: Foot, side: number, t: Tread, going: boolean, spin: number): number {
  const sign = signOf(side);
  const wide = sign * ((going ? lerp(0.075, 0.04, t.q.run) : BODY.hipY + 0.01) + (t.suited ? 0.03 : 0) + t.brace);
  if (!going) {
    f.toX = 0;
    f.toY = wide;
    return sign * 7 * DEG + clamp(0.12 * spin, -0.5, 0.5);
  }
  // Coming down, a foot is no further ahead than its leg reaches; the rest of the way over it lies behind the hips.
  const reach = Math.min(t.q.ground * lerp(0.5, 0.42, t.q.run), t.reach) + 0.12 * Math.sin(t.lean);
  f.toX = t.ahead * reach - Math.sin(t.hipYaw) * wide;
  f.toY = t.aside * reach + Math.cos(t.hipYaw) * wide;
  return t.hipYaw + sign * lerp(6, 2, t.q.run) * DEG;
}

function lift(f: Foot, height: number, timed: number, left: number): void {
  f.down = false;
  f.way = 0;
  f.left = left;
  f.timed = timed;
  f.lift = height;
  f.from.x = f.x;
  f.from.y = f.y;
  f.from.z = f.z;
  f.from.yaw = f.yaw;
  f.from.pitch = f.pitch;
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

/** One picture further along the way: the spots move back under the body, the phase goes on. True where the walk begins anew at another phase. */
export function advance(s: Steps, t: Tread): boolean {
  const c = Math.cos(t.turned), n = Math.sin(t.turned);
  if (t.dt > 0) s.spin += (t.turned / t.dt - s.spin) * (1 - Math.pow(2, -t.dt / 0.08));
  for (const f of s.feet) {
    const at = f.down ? f : f.from;
    const x = at.x;
    at.x = c * x + n * at.y - (f.down ? t.movedX : 0);
    at.y = c * at.y - n * x - (f.down ? t.movedY : 0);
    at.yaw -= t.turned;
  }
  const going = t.speed > (s.going ? COMES_TO_REST : SETS_OFF);
  const anew = going && !s.going;
  if (anew) setOff(s, t);
  if (!going && s.going) {
    for (const f of s.feet) if (!f.down && f.timed === 0) lift(f, 0.015, 0.12 + 0.22 * (1 - f.way), 0);
  }
  s.going = going;
  s.gone = going ? Math.min(0.9, Math.hypot(t.movedX, t.movedY) / t.q.stride) : 0;
  s.phase = part(s.phase + s.gone);
  return anew;
}

/** The feet at the phase `advance` came to. Returns those that came down: 1 the left, 2 the right. */
export function stepFeet(s: Steps, t: Tread): number {
  const { q } = t;
  const { going, gone } = s;
  let struck = 0;
  for (const side of SIDES) {
    const f = s.feet[side]!;
    const yaw = aim(f, side, t, going, s.spin);
    const phase = part(s.phase + side / 2);
    const floor = floorAt(t, side);
    if (f.down) {
      f.z = floor;
      if (phase < q.share) f.waits = false;
      if (going) {
        const other = s.feet[1 - side]!;
        const far = Math.hypot(f.x, f.y - signOf(side) * BODY.hipY) > TOO_FAR || (Math.abs(f.yaw - t.hipYaw) > TOO_TWISTED && other.down);
        if (far || (phase >= q.share && !f.waits)) {
          // It let go between two pictures: the way since then is already part of its flight.
          const late = far && phase < q.share ? 0 : Math.min(phase - q.share, gone);
          f.x += t.ahead * late * q.stride;
          f.y += t.aside * late * q.stride;
          lift(f, lerp(0.045, 0.2, q.run * (1 - 0.8 * q.low)) + (t.suited ? 0.02 : 0) + 0.5 * q.rise, 0, phase - late);
        }
      }
    }
    if (!f.down) {
      if (f.timed > 0) f.way += t.dt / f.timed;
      else f.way = phase < f.phase && phase < 0.5 ? 1 : saturate((phase - f.left) / Math.max(1e-3, 1 - f.left));
      if (f.way >= 1) {
        const since = f.timed > 0 ? 0 : phase * q.stride;
        f.down = true;
        f.waits = phase >= q.share;
        f.timed = 0;
        f.x = f.toX - t.ahead * since;
        f.y = f.toY - t.aside * since;
        f.z = floor;
        f.yaw = yaw;
        struck |= 1 << side;
      } else fly(f, t, yaw, floor);
    }
    if (f.down) {
      const u = f.waits ? 0 : Math.min(1, phase / q.share);
      const roll = u < 0.14 ? striking(t) * (1 - u / 0.14) : u > 0.55 ? leaving(t) * Math.pow((u - 0.55) / 0.45, 1.6) : 0;
      f.pitch += clamp(roll - f.pitch, -ROLLS * t.dt, ROLLS * t.dt);
      f.yaw = clamp(f.yaw, t.hipYaw - 1.3, t.hipYaw + 1.3);
    }
    f.phase = phase;
  }
  if (!going) settle(s);
  return struck;
}

/** On its way: a cubic that leaves and meets the floor with the floor's own speed. */
function fly(f: Foot, t: Tread, yaw: number, floor: number): void {
  const { q } = t;
  const u = f.way, u2 = u * u, u3 = u2 * u;
  const pull = f.timed > 0 ? 0 : -Math.min(q.stride * (1 - f.left), 0.55 + 0.4 * q.ground);
  const a = 2 * u3 - 3 * u2 + 1, b = u3 - 2 * u2 + u + u3 - u2;
  f.x = a * f.from.x + (1 - a) * f.toX + b * pull * t.ahead;
  f.y = a * f.from.y + (1 - a) * f.toY + b * pull * t.aside;
  if (q.flight > 0.3 && f.timed === 0) {
    // In a long flight the legs gather under the body instead of splitting like a hurdler's.
    const gather = 0.35 * Math.sin(Math.PI * u) * (f.x * t.ahead + f.y * t.aside);
    f.x -= gather * t.ahead;
    f.y -= gather * t.aside;
  }
  // Up a stair before the foot is over it, down only beyond its edge.
  const over = floor > f.from.z ? smoothstep(0, 0.5, u) : smoothstep(0.2, 0.9, u);
  f.z = lerp(f.from.z, floor, over) + 0.25 * Math.max(0, floor - f.from.z) * Math.sin(Math.PI * u) + f.lift * Math.sin(Math.PI * Math.pow(u, 0.8)) + (f.timed > 0 ? 0 : 0.9 * Math.max(0, t.up));
  f.yaw = lerp(f.from.yaw, yaw, smoothstep(0, 1, u));
  f.pitch = lerp(f.from.pitch * (1 + 0.15 * Math.sin(Math.PI * saturate(2 * u))), striking(t), smoothstep(0, 0.87, u));
}

/** At rest the feet are put back under the body one after the other, after a stop as after a turn on the spot. */
function settle(s: Steps): void {
  let worst = 0;
  let which: Foot | null = null;
  const free = s.feet[0].down && s.feet[1].down;
  for (const side of SIDES) {
    const f = s.feet[side]!;
    if (!f.down) continue;
    const off = Math.max(Math.hypot(f.x - f.toX, f.y - f.toY) / CLUMSY, Math.abs(f.yaw - signOf(side) * 7 * DEG) / TWISTED);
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
  f.z = z;
  f.yaw = yaw;
  f.pitch = pitch;
  f.phase = part(s.phase + side / 2);
  f.waits = true;
  f.timed = 0;
  f.down = true;
  const off = Math.hypot(x, y - signOf(side) * BODY.hipY);
  if (off > 0.35 || Math.abs(yaw) > 0.8) lift(f, 0.03, 0.12 + 0.3 * off, 0);
}

export function writeFeet(s: Steps, o: Posture): void {
  for (const side of SIDES) {
    const f = s.feet[side]!;
    setFoot(o, side, f.x, f.y, f.z, f.yaw, f.pitch);
  }
}

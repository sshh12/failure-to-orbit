/** WHAT IS LAID OVER EVERY POSTURE, in this order: leaning, looking, hands, being alive, the last pose dying away, legs long enough, no joint too fast. */
import { DEG, clamp, saturate, smoothstep, wrapPi } from '@/core/math/scalar';
import { hash4, hashToUnit } from '@/core/math/hash';
import type { Vec3 } from '@/core/math/vec3';
import { ARM_REACH, BODY, CHEST, FOOT, FOOT_SIZE, HAND, HAND_SIZE, HEAD, HIPS, KNEE, LEG_REACH, POSTURE_SIZE, SIDES, ankleAhead, ankleUp, atHip, atShoulder, setElbow, setPalm, shortOf, signOf, type Posture } from './skeleton';
import type { Arms } from './gait';
import type { HumanHold, HumanInput, HumanMemory } from './types';

/** Share of the way towards its goal in `dt` that leaves half of it after `half` seconds. */
export const towards = (dt: number, half: number): number => 1 - Math.pow(2, -dt / half);

const at = new Float64Array(3);
const goal = { x: 0, y: 0, z: 0 };

/** Everything over the ankles goes over by an angle, `lx` ahead and `ly` to the left. */
export function leanBody(o: Posture, lx: number, ly: number): void {
  const x = o[HIPS]!, y = o[HIPS + 1]!, z = o[HIPS + 2]! - BODY.ankle;
  o[HIPS] = x + z * Math.sin(lx);
  o[HIPS + 1] = y + z * Math.sin(ly);
  o[HIPS + 2] = BODY.ankle + z * Math.cos(lx) * Math.cos(ly);
  bend(o, HIPS + 3, lx, ly);
  bend(o, CHEST, lx, ly);
  // The head stays level for the most part.
  bend(o, HEAD, 0.3 * lx, 0.3 * ly);
}

/** One piece of the trunk (its place in the posture) goes over by an angle, `lx` ahead and `ly` to the left. */
export function bend(o: Posture, i: number, lx: number, ly: number): void {
  const c = Math.cos(o[i]!), s = Math.sin(o[i]!);
  o[i + 1]! += c * lx + s * ly;
  o[i + 2]! -= c * ly - s * lx;
}

/** The eyes do the rest. */
export function lookTo(o: Posture, yaw: number, pitch: number): void {
  const y = clamp(yaw, -1.6, 1.6), p = clamp(pitch, -1.4, 1.4);
  o[CHEST]! += 0.25 * y;
  o[CHEST + 1]! -= 0.25 * p;
  o[HEAD]! += 0.85 * y;
  o[HEAD + 1]! -= 0.85 * p;
}

/** Arms that hang or are held up freely, by their angles, in upright axes that turn with the chest (`upright`) or in the chest's own. */
export function hang(o: Posture, side: number, arms: Arms, upright: boolean): void {
  const raise = arms.raise[side]!, fore = raise + arms.bend[side]!, out = arms.out[side]!, sign = signOf(side);
  const b = BODY.fore + BODY.palm;
  const x = BODY.upper * Math.sin(raise) * Math.cos(out) + b * Math.sin(fore);
  const y = sign * (BODY.upper * Math.sin(out) + b * 0.2 * Math.sin(out));
  const z = -BODY.upper * Math.cos(raise) * Math.cos(out) - b * Math.cos(fore);
  // The elbow is behind the line from shoulder to palm: back while the arm hangs, down while it is held out.
  const line = raise + 0.5 * arms.bend[side]!;
  setElbow(o, side, -Math.cos(line), sign * (0.2 + Math.sin(out)), -Math.sin(line), !upright);
  if (!upright) {
    atShoulder(o, side, at, x, y, z);
    setPalm(o, side, at[0]!, at[1]!, at[2]!);
    return;
  }
  atShoulder(o, side, at);
  const c = Math.cos(o[CHEST]!), s = Math.sin(o[CHEST]!);
  setPalm(o, side, at[0]! + c * x - s * y, at[1]! + s * x + c * y, at[2]! + z);
}

/** Elbows of hands that hold something go down, out and a little back. */
export const heldElbow = (o: Posture, side: number): void => setElbow(o, side, -0.3, 0.8 * signOf(side), -1, true);

/**
 * How far a hand or foot is up its ladder, against the body. Each stays on its rung for more than half of two rungs and then goes two up;
 * a hand and the foot of the other side go together. `off` is its place in that turn, `base` the rung it is on at the bottom.
 */
export function rungAt(s: number, rung: number, off: number, base: number): number {
  const turn = s / (2 * rung) + off;
  const k = Math.floor(turn);
  return (k + smoothstep(0.55, 1, turn - k) - off) * 2 * rung + base - s;
}
/** 0 while it holds, up to 1 half way to the next. */
export const rungOff = (s: number, rung: number, off: number): number => {
  const turn = s / (2 * rung) + off;
  return Math.sin(Math.PI * smoothstep(0.55, 1, turn - Math.floor(turn)));
};

export const nearSide = (rail: { at: Vec3 }): number => (rail.at.y >= 0 ? 0 : 1);

/** Hand over hand along a rail; on foot only the hand on its side holds it. */
export function holdRail(o: Posture, hold: HumanHold, both: boolean): void {
  const { rail, rung, s } = hold;
  if (!rail) return;
  const near = nearSide(rail);
  for (const side of SIDES) {
    if (!both && side !== near) continue;
    const off = side === 0 ? 0.5 : 0;
    const along = rungAt(s, rung, off, 0.5 * rung) + (both ? 0.1 * (side === 0 ? 1 : -1) : 0);
    // A hand that goes on leaves the rail on the body's side.
    const away = 0.06 * rungOff(s, rung, off);
    const n = Math.hypot(rail.at.x, rail.at.y, rail.at.z) || 1;
    setPalm(o, side, rail.at.x * (1 - away / n) + rail.along.x * along, rail.at.y * (1 - away / n) + rail.along.y * along, rail.at.z * (1 - away / n) + rail.along.z * along);
    heldElbow(o, side);
  }
}

/** The nearer hand goes to what is offered or used, a quarter of a second there and back. */
export function reachOut(o: Posture, m: HumanMemory, reach: Vec3 | null, dt: number): void {
  let to = -1;
  if (reach) {
    // Once a hand is on its way the other does not take over.
    to = m.reaching[0]! > 0 && m.reaching[0]! >= m.reaching[1]! ? 0 : m.reaching[1]! > 0 ? 1 : reach.y >= 0 ? 0 : 1;
    m.reached[3 * to] = reach.x;
    m.reached[3 * to + 1] = reach.y;
    m.reached[3 * to + 2] = reach.z;
  }
  for (const side of SIDES) {
    const share = saturate(m.reaching[side]! + (side === to ? dt : -dt) / 0.25);
    m.reaching[side] = share;
    if (share === 0) continue;
    const w = smoothstep(0, 1, share);
    const h = HAND + side * HAND_SIZE;
    for (let k = 0; k < 3; k++) o[h + k]! += (m.reached[3 * side + k]! - o[h + k]!) * w;
    const sign = signOf(side);
    o[h + 3]! += (-0.3 - o[h + 3]!) * w;
    o[h + 4]! += (0.8 * sign - o[h + 4]!) * w;
    o[h + 5]! += (-1 - o[h + 5]!) * w;
  }
}

/** Where a grip is further off than an arm is long the trunk goes after it. */
export function follow(o: Posture, side: number, most: number): void {
  const h = HAND + side * HAND_SIZE;
  goal.x = o[h]!;
  goal.y = o[h + 1]!;
  goal.z = o[h + 2]!;
  for (let turn = 0; turn < 3; turn++) {
    atShoulder(o, side, at);
    const dx = goal.x - at[0]!, dy = goal.y - at[1]!;
    const short = Math.hypot(dx, dy, goal.z - at[2]!) - ARM_REACH;
    if (short <= 0) return;
    const flat = Math.hypot(dx, dy) || 1;
    // The shoulder lies about half a metre over the hips.
    const by = clamp((1.15 * short) / 0.5, 0, most);
    bend(o, CHEST, (by * dx) / flat, (by * dy) / flat);
    bend(o, HIPS + 3, (0.4 * by * dx) / flat, (0.4 * by * dy) / flat);
  }
}

/** Which leg somebody rests on at `t`, -1 the right .. 1 the left. They change over every four to nine seconds. */
function restsOn(t: number, seed: number): number {
  const turn = t / 6.5;
  const k = Math.floor(turn);
  const change = (j: number): number => j + 0.5 + 0.19 * (2 * hashToUnit(hash4(j, seed, 0, 7)) - 1);
  const side = k % 2 === 0 ? 1 : -1;
  return side * (1 - 2 * smoothstep(change(k) - 0.09, change(k) + 0.09, turn));
}

/** Nobody stands like a statue: they breathe, and put their weight from leg to leg. `still` 0 .. 1 while they stand about. */
export function live(o: Posture, i: HumanInput, still: number): void {
  const own = 6.283 * hashToUnit(hash4(i.seed, 1, 0, 7));
  // A quarter of a hertz moves chest and head by three millimetres.
  o[CHEST + 1]! -= 0.0064 * Math.sin(Math.PI * 0.5 * i.t + own);
  if (still <= 0) return;
  const on = restsOn(i.t + 2 * own, i.seed) * still;
  o[HIPS + 1]! += 0.035 * on + 0.004 * still * Math.sin(0.9 * i.t + own);
  o[HIPS + 5]! += 2.5 * DEG * on;
  o[CHEST + 2]! -= 1.5 * DEG * on;
  o[CHEST]! += 0.02 * still * Math.sin(0.31 * i.t + 2 * own);
  o[HEAD]! += 0.05 * still * Math.sin(0.37 * i.t + own);
}

/** Half of a difference is gone after this many seconds. */
const LIMBS = 0.1;
const TRUNK = 0.12;
/** (1 + x) e^-x = 1/2: a difference that starts at rest is halved after this many turns of its decay. */
const HALVED = 1.678;
/** Angles, that go round. */
const ANGLES = [HIPS + 3, HIPS + 4, HIPS + 5, CHEST, CHEST + 1, CHEST + 2, HEAD, HEAD + 1, HEAD + 2, FOOT + 3, FOOT + 4, FOOT + FOOT_SIZE + 3, FOOT + FOOT_SIZE + 4] as const;

/** The posture jumps to another one: what lies between them is kept, and dies away while the new one is already played. */
export function keepDifference(m: HumanMemory, o: Posture, feetStay: boolean): void {
  for (let k = 0; k < POSTURE_SIZE; k++) m.left[k] = m.last[k]! - o[k]!;
  for (const k of ANGLES) m.left[k] = wrapPi(m.left[k]!);
  if (feetStay) {
    // They are where they were drawn already, and stand there.
    for (const side of SIDES) for (const k of [0, 1, 3]) m.left[FOOT + side * FOOT_SIZE + k] = 0;
  }
  for (let k = 0; k < POSTURE_SIZE; k++) {
    const y = HALVED / (m.slow * (k < FOOT ? TRUNK : LIMBS));
    // The old movement runs out, but takes nothing further away than it was and past nothing.
    const x = m.left[k]!;
    const v = m.rate[k]!;
    m.leftV[k] = x * v >= 0 ? 0 : clamp(v, -y * Math.abs(x), y * Math.abs(x));
  }
}

export function dieAway(m: HumanMemory, o: Posture, dt: number): void {
  const limbs = HALVED / (m.slow * LIMBS), trunk = HALVED / (m.slow * TRUNK);
  const eLimbs = Math.exp(-limbs * dt), eTrunk = Math.exp(-trunk * dt);
  for (let k = 0; k < POSTURE_SIZE; k++) {
    const inTrunk = k < FOOT;
    const y = inTrunk ? trunk : limbs, e = inTrunk ? eTrunk : eLimbs;
    const x = m.left[k]!;
    if (x === 0 && m.leftV[k] === 0) continue;
    const pull = m.leftV[k]! + y * x;
    const rest = (x + pull * dt) * e;
    m.left[k] = Math.abs(rest) < 1e-5 ? 0 : rest;
    m.leftV[k] = m.left[k] === 0 ? 0 : (m.leftV[k]! - y * pull * dt) * e;
    o[k]! += m.left[k]!;
  }
}

/** The hips have come up again by half after this many seconds, and make ready this long before a foot comes down. */
const RISES = 0.06;
const READY = 0.3;

/**
 * Metres the hips have to come down for legs that are too short: at once for a foot that stands, rather a bent knee than a foot that
 * leaves its place; ahead of time and without a jerk for one that comes down on a lower stair.
 */
export function bendDown(o: Posture, m: HumanMemory, dt: number): void {
  const y = HALVED / RISES, e = Math.exp(-y * dt), pull = m.sagV + y * m.sag;
  let sag = (m.sag + pull * dt) * e, speed = (m.sagV - y * pull * dt) * e, now = 0;
  for (const side of SIDES) {
    const f = m.steps.feet[side]!, k = FOOT + side * FOOT_SIZE;
    atHip(o, side, at);
    if (f.down) {
      // Nor do they come up faster than the knee opens.
      const reach = m.onFoot ? Math.min(LEG_REACH, across(BODY.thigh, BODY.shin, Math.min(Math.PI, m.open[2 + side]! + SNAPS * dt))) : LEG_REACH;
      now = Math.max(now, shortOf(at[0]!, at[1]!, at[2]!, o[k]!, o[k + 1]!, o[k + 2]!, o[k + 3]!, o[k + 4]!, reach));
    } else if (f.due < READY && f.due > 0) {
      const { to, spot } = f;
      const need = shortOf(at[0]!, at[1]!, at[2]! + m.later[side]!, to.x, to.y, spot.z, to.yaw, to.pitch);
      if (need <= 0) continue;
      // There, and at rest there, when the foot is.
      const time = Math.max(f.due, dt), p = dt / time, p2 = p * p, p3 = p2 * p;
      const s = m.sag + (need - m.sag) * (3 * p2 - 2 * p3) + (p3 - 2 * p2 + p) * time * m.sagV;
      if (s <= sag) continue;
      sag = s;
      speed = ((need - m.sag) * 6 * (p - p2)) / time + (3 * p2 - 4 * p + 1) * m.sagV;
    }
  }
  if (now > sag) {
    speed = dt > 0 ? Math.max(0, now - m.sag) / dt : m.sagV;
    sag = now;
  }
  m.sag = Math.max(0, sag);
  m.sagV = speed;
}

/** Share of a leg's length up to which a foot in the air is where it wants to be: beyond, the knee would snap straight and back. */
const EASY = 0.94;

/** A foot in the air never pulls its leg straight: it is drawn in towards the hip, the more the further off it is. */
export function drawIn(o: Posture, m: HumanMemory): void {
  for (const side of SIDES) {
    const f = m.steps.feet[side]!;
    if (f.down) continue;
    atHip(o, side, at);
    const k = FOOT + side * FOOT_SIZE, ahead = ankleAhead(o[k + 4]!), easy = EASY * LEG_REACH, rest = LEG_REACH - easy;
    const dx = o[k]! + Math.cos(o[k + 3]!) * ahead - at[0]!, dy = o[k + 1]! + Math.sin(o[k + 3]!) * ahead - at[1]!, dz = o[k + 2]! + ankleUp(o[k + 4]!) - at[2]!;
    const far = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (far <= easy) continue;
    // Where it leaves the ground and where it comes down it is on its spot, if the leg is long enough.
    const soft = (far - easy - rest * (1 - Math.exp((easy - far) / rest))) * smoothstep(0, 0.15, f.way) * smoothstep(1, 0.8, f.way);
    const by = Math.max(soft, far - LEG_REACH) / far;
    o[k]! -= by * dx;
    o[k + 1]! -= by * dy;
    o[k + 2]! -= by * dz;
  }
}

/** Radians a second an elbow or a knee turns at most. */
const SNAPS = 22;

/**
 * An arm that hung straight or a leg that is nearly straight would fly shut in one picture, though hand or foot come only a little nearer:
 * the joint takes its time, and hand and foot are that much later. What has come to the ground, or to the grips and pedals of a seat
 * (`seated`), stays there whatever its joint has to do.
 */
export function easeJoints(o: Posture, m: HumanMemory, onFoot: boolean, seated: boolean, dt: number): void {
  for (let limb = 0; limb < 4; limb++) {
    const side = limb % 2, arm = limb < 2;
    const a = arm ? BODY.upper : BODY.thigh, b = arm ? BODY.fore + BODY.palm : BODY.shin;
    const k = arm ? HAND + side * HAND_SIZE : FOOT + side * FOOT_SIZE;
    const foot = !arm && onFoot ? m.steps.feet[side]! : null;
    let ahead = 0, aside = 0, up = 0;
    if (arm) atShoulder(o, side, at);
    else {
      atHip(o, side, at);
      const by = ankleAhead(o[k + 4]!);
      ahead = Math.cos(o[k + 3]!) * by;
      aside = Math.sin(o[k + 3]!) * by;
      up = ankleUp(o[k + 4]!);
    }
    const dx = o[k]! + ahead - at[0]!, dy = o[k + 1]! + aside - at[1]!, dz = o[k + 2]! + up - at[2]!;
    const open = opening(a, b, dx, dy, dz);
    const there = m.fresh || ((foot ? foot.down : seated) && Math.abs(m.left[k]!) + Math.abs(m.left[k + 1]!) + Math.abs(m.left[k + 2]!) < 0.005);
    const eased = there ? open : clamp(open, m.open[limb]! - SNAPS * dt, m.open[limb]! + SNAPS * dt);
    m.open[limb] = eased;
    if (eased === open) continue;
    const far = Math.hypot(dx, dy, dz);
    if (far < 1e-3) continue;
    let by = across(a, b, eased) / far - 1;
    // Not into the ground a foot has just left or comes down on.
    if (foot && by * dz < 0) by = Math.min(by, Math.max(0, o[k + 2]! - foot.start.z - (foot.spot.z - foot.start.z) * foot.way) / -dz);
    o[k]! += by * dx;
    o[k + 1]! += by * dy;
    o[k + 2]! += by * dz;
    if (foot) m.open[limb] = opening(a, b, dx * (1 + by), dy * (1 + by), dz * (1 + by));
  }
}

/** Metres between the ends of two bones that enclose this angle. */
const across = (a: number, b: number, open: number): number => Math.sqrt(a * a + b * b - 2 * a * b * Math.cos(open));
/** Radians between two bones whose ends are this far apart. */
const opening = (a: number, b: number, dx: number, dy: number, dz: number): number => Math.acos(clamp((a * a + b * b - dx * dx - dy * dy - dz * dz) / (2 * a * b), -1, 1));

/** Knees point ahead and a little out, half way to where the foot points. */
export function kneesAhead(o: Posture): void {
  for (const side of SIDES) {
    const to = 0.5 * wrapPi(o[FOOT + side * FOOT_SIZE + 3]! - o[HIPS + 3]!) + 0.06 * signOf(side);
    const k = KNEE + side * 3;
    o[k] = Math.cos(to);
    o[k + 1] = Math.sin(to);
    o[k + 2] = 0;
  }
}

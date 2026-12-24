/**
 * THE BODY: sixteen rigid pieces, the lengths between their joints, and the way from a posture to where every piece is. A posture says
 * where hips, feet and palms are and how the trunk is turned; knees and elbows follow from it exactly, so no joint can ever open.
 *
 * Axes: +x ahead, +y to the left, +z up. A piece lies in these axes as on somebody who stands upright with hanging arms: its origin is
 * its joint towards the trunk, and a limb runs down -z from there. The boot has the ankle as origin, the head the root of the neck, the
 * chest the middle of the spine and the pack the middle of the back.
 */

export const PIECES = ['hips', 'chest', 'head', 'pack', 'armL', 'armR', 'foreL', 'foreR', 'handL', 'handR', 'thighL', 'thighR', 'shinL', 'shinR', 'bootL', 'bootR'] as const;
export type Piece = (typeof PIECES)[number];
/** Numbers of one piece: its place, then its attitude x y z w. */
export const PIECE_SIZE = 7;
export const HUMAN_SIZE = PIECES.length * PIECE_SIZE;

/** Metres. Heel, ball and toe are measured along the sole from under the ankle. */
export const BODY = {
  thigh: 0.44, shin: 0.43, ankle: 0.09, heel: 0.06, ball: 0.144, toe: 0.2, hipY: 0.09,
  spine: 0.32, neck: 0.2, head: 0.17,
  shoulderX: -0.02, shoulderY: 0.19, shoulderZ: 0.15, upper: 0.29, fore: 0.26, palm: 0.08,
  packX: -0.14, packZ: 0.05,
} as const;
/** Hips over the soles with straight legs. */
export const LEG = BODY.thigh + BODY.shin + BODY.ankle;
/** A limb never locks: its joint would snap back and forth. */
const STRETCH = 0.999;
export const ARM_REACH = STRETCH * (BODY.upper + BODY.fore + BODY.palm);
/** The hips come down before a leg is quite straight. */
export const LEG_REACH = 0.99 * (BODY.thigh + BODY.shin);
/** What a rigid sole rolls over when the heel is up: the turned-up end of the toe, not the ball. */
const TOE_ROLL = 0.17;

/**
 * A posture is one row of numbers, so that two can be mixed and a difference can die away. Angles in the order yaw (to the left), pitch
 * (ahead and down), roll (left side up).
 *   HIPS   x y z yaw pitch roll
 *   CHEST  yaw pitch roll          HEAD  the same, both against the body, not against the hips
 *   FOOT   a side: x y z of the sole's spot under the ankle while the foot is flat, yaw, pitch
 *   HAND   a side: x y z of the palm, then the way the elbow points
 *   KNEE   a side: the way the knee points, in the axes of the hips
 */
export const HIPS = 0;
export const CHEST = 6;
export const HEAD = 9;
export const FOOT = 12;
export const FOOT_SIZE = 5;
export const HAND = 22;
export const HAND_SIZE = 6;
export const KNEE = 34;
export const KNEE_SIZE = 3;
export const POSTURE_SIZE = 40;
export type Posture = Float64Array;
export const newPosture = (): Posture => new Float64Array(POSTURE_SIZE);

/** Left, right. */
export const SIDES = [0, 1] as const;
export const signOf = (side: number): number => (side === 0 ? 1 : -1);

/** From the spot of a foot to its ankle, ahead and up: the foot turns about its heel with the toes up, over its toe with the heel up. */
export const ankleAhead = (pitch: number): number => rollPoint(pitch) * (1 - Math.cos(pitch)) + BODY.ankle * Math.sin(pitch);
export const ankleUp = (pitch: number): number => BODY.ankle * Math.cos(pitch) + rollPoint(pitch) * Math.sin(pitch);
const rollPoint = (pitch: number): number => (pitch < 0 ? -BODY.heel : TOE_ROLL);

/** Metres a leg is too short from a hip joint at `h` to a foot that stands like this: so far the hips have to come down. Negative = it bends. */
export function shortOf(hx: number, hy: number, hz: number, x: number, y: number, z: number, yaw: number, pitch: number, reach = LEG_REACH): number {
  const ahead = ankleAhead(pitch);
  const dx = x + Math.cos(yaw) * ahead - hx, dy = y + Math.sin(yaw) * ahead - hy;
  return hz - (z + ankleUp(pitch) + Math.sqrt(Math.max(0.09, reach * reach - dx * dx - dy * dy)));
}

export function setFoot(o: Posture, side: number, x: number, y: number, z: number, yaw: number, pitch: number): void {
  const f = FOOT + side * FOOT_SIZE;
  o[f] = x;
  o[f + 1] = y;
  o[f + 2] = z;
  o[f + 3] = yaw;
  o[f + 4] = pitch;
}

/** A foot that touches nothing is placed by its ankle. */
export function setAnkle(o: Posture, side: number, x: number, y: number, z: number, yaw: number, pitch: number): void {
  const ahead = ankleAhead(pitch);
  setFoot(o, side, x - Math.cos(yaw) * ahead, y - Math.sin(yaw) * ahead, z - ankleUp(pitch), yaw, pitch);
}

export function setPalm(o: Posture, side: number, x: number, y: number, z: number): void {
  const h = HAND + side * HAND_SIZE;
  o[h] = x;
  o[h + 1] = y;
  o[h + 2] = z;
}

/** The way an elbow points, in the body's axes, or in the chest's (`ofChest`). */
export function setElbow(o: Posture, side: number, x: number, y: number, z: number, ofChest: boolean): void {
  pole[0] = x;
  pole[1] = y;
  pole[2] = z;
  if (ofChest) turned(quatOf(o, CHEST, qSmall), x, y, z, pole);
  o.set(pole, HAND + side * HAND_SIZE + 3);
}

export function setKnee(o: Posture, side: number, x: number, y: number, z: number): void {
  const k = KNEE + side * KNEE_SIZE;
  o[k] = x;
  o[k + 1] = y;
  o[k + 2] = z;
}

export function setTurn(o: Posture, at: number, yaw: number, pitch: number, roll: number): void {
  o[at] = yaw;
  o[at + 1] = pitch;
  o[at + 2] = roll;
}

// A pose is worked out for dozens of people a picture: everything below writes into these and makes no garbage.
type Triple = Float64Array;
const triple = (): Triple => new Float64Array(3);
const qHips = new Float64Array(4);
const qChest = new Float64Array(4);
const qSmall = new Float64Array(4);
const chest = triple();
const upHips = triple();
const upChest = triple();
const from = triple();
const pole = triple();
const end = triple();

function quatOf(o: Posture, at: number, q: Float64Array): Float64Array {
  const cy = Math.cos(o[at]! / 2), sy = Math.sin(o[at]! / 2);
  const cp = Math.cos(o[at + 1]! / 2), sp = Math.sin(o[at + 1]! / 2);
  const cr = Math.cos(o[at + 2]! / 2), sr = Math.sin(o[at + 2]! / 2);
  q[0] = cy * cp * sr - sy * sp * cr;
  q[1] = cy * sp * cr + sy * cp * sr;
  q[2] = sy * cp * cr - cy * sp * sr;
  q[3] = cy * cp * cr + sy * sp * sr;
  return q;
}

function turned(q: Float64Array, x: number, y: number, z: number, to: Triple): Triple {
  const qx = q[0]!, qy = q[1]!, qz = q[2]!, qw = q[3]!;
  const tx = 2 * (qy * z - qz * y), ty = 2 * (qz * x - qx * z), tz = 2 * (qx * y - qy * x);
  to[0] = x + qw * tx + qy * tz - qz * ty;
  to[1] = y + qw * ty + qz * tx - qx * tz;
  to[2] = z + qw * tz + qx * ty - qy * tx;
  return to;
}

/** The trunk's two pieces and the bend between them. */
function trunk(o: Posture): void {
  turned(quatOf(o, HIPS + 3, qHips), 0, 0, 1, upHips);
  turned(quatOf(o, CHEST, qChest), 0, 0, 1, upChest);
  const x = upHips[0]! + upChest[0]!, y = upHips[1]! + upChest[1]!, z = upHips[2]! + upChest[2]!;
  const k = BODY.spine / (Math.hypot(x, y, z) || 1);
  chest[0] = o[HIPS]! + x * k;
  chest[1] = o[HIPS + 1]! + y * k;
  chest[2] = o[HIPS + 2]! + z * k;
}

function shoulder(side: number, to: Triple, x: number, y: number, z: number): Triple {
  turned(qChest, BODY.shoulderX + x, signOf(side) * BODY.shoulderY + y, BODY.shoulderZ + z, to);
  to[0]! += chest[0]!;
  to[1]! += chest[1]!;
  to[2]! += chest[2]!;
  return to;
}

/** Where a shoulder is in this posture; with `x y z` a point beside it, in the chest's axes. */
export function atShoulder(o: Posture, side: number, to: Float64Array, x = 0, y = 0, z = 0): Float64Array {
  trunk(o);
  return shoulder(side, to, x, y, z);
}

/** Where a hip joint is. */
export function atHip(o: Posture, side: number, to: Float64Array): Float64Array {
  turned(quatOf(o, HIPS + 3, qSmall), 0, signOf(side) * BODY.hipY, 0, to);
  to[0]! += o[HIPS]!;
  to[1]! += o[HIPS + 1]!;
  to[2]! += o[HIPS + 2]!;
  return to;
}

function put(out: Float32Array, piece: number, x: number, y: number, z: number, q: Float64Array): void {
  const at = piece * PIECE_SIZE;
  out[at] = x;
  out[at + 1] = y;
  out[at + 2] = z;
  out[at + 3] = q[0]!;
  out[at + 4] = q[1]!;
  out[at + 5] = q[2]!;
  out[at + 6] = q[3]!;
}

/** The attitude of a bone from its hinge (y) and the way back up along it (z), both unit and square to each other. */
function boneQuat(yx: number, yy: number, yz: number, zx: number, zy: number, zz: number, q: Float64Array): Float64Array {
  const xx = yy * zz - yz * zy, xy = yz * zx - yx * zz, xz = yx * zy - yy * zx;
  const trace = xx + yy + zz;
  if (trace > 0) {
    const s = 2 * Math.sqrt(trace + 1);
    q[3] = s / 4;
    q[0] = (yz - zy) / s;
    q[1] = (zx - xz) / s;
    q[2] = (xy - yx) / s;
  } else if (xx > yy && xx > zz) {
    const s = 2 * Math.sqrt(1 + xx - yy - zz);
    q[3] = (yz - zy) / s;
    q[0] = s / 4;
    q[1] = (yx + xy) / s;
    q[2] = (zx + xz) / s;
  } else if (yy > zz) {
    const s = 2 * Math.sqrt(1 + yy - xx - zz);
    q[3] = (zx - xz) / s;
    q[0] = (yx + xy) / s;
    q[1] = s / 4;
    q[2] = (zy + yz) / s;
  } else {
    const s = 2 * Math.sqrt(1 + zz - xx - yy);
    q[3] = (xy - yx) / s;
    q[0] = (zx + xz) / s;
    q[1] = (zy + yz) / s;
    q[2] = s / 4;
  }
  return q;
}

/**
 * Two bones from `from` to a target, exact: cos A = (a^2 + d^2 - b^2) / (2 a d). The joint goes the way of `pole`. `fold` is 1 where the
 * joint points ahead of the limb (a knee) and -1 where it points behind it (an elbow). Leaves the end reached in `end`.
 */
function limb(out: Float32Array, upper: number, lower: number, tx: number, ty: number, tz: number, a: number, b: number, fold: number): void {
  let dx = tx - from[0]!, dy = ty - from[1]!, dz = tz - from[2]!;
  const far = Math.hypot(dx, dy, dz) || 1e-9;
  dx /= far;
  dy /= far;
  dz /= far;
  const d = Math.min(STRETCH * (a + b), Math.max(Math.abs(a - b) + 0.01, far));
  const along = pole[0]! * dx + pole[1]! * dy + pole[2]! * dz;
  let px = pole[0]! - along * dx, py = pole[1]! - along * dy, pz = pole[2]! - along * dz;
  const square = Math.hypot(px, py, pz);
  if (square > 1e-6) {
    px /= square;
    py /= square;
    pz /= square;
  } else {
    // The pole lies along the limb: any way square to it will do.
    const n = Math.hypot(dx, dz) || 1;
    px = -dz / n;
    py = 0;
    pz = dx / n;
  }
  const cos = (a * a + d * d - b * b) / (2 * a * d);
  const sin = Math.sqrt(Math.max(0, 1 - cos * cos));
  const mx = cos * dx + sin * px, my = cos * dy + sin * py, mz = cos * dz + sin * pz;
  const hx = fold * (py * dz - pz * dy), hy = fold * (pz * dx - px * dz), hz = fold * (px * dy - py * dx);
  put(out, upper, from[0]!, from[1]!, from[2]!, boneQuat(hx, hy, hz, -mx, -my, -mz, qSmall));
  const jx = from[0]! + a * mx, jy = from[1]! + a * my, jz = from[2]! + a * mz;
  end[0] = from[0]! + d * dx;
  end[1] = from[1]! + d * dy;
  end[2] = from[2]! + d * dz;
  put(out, lower, jx, jy, jz, boneQuat(hx, hy, hz, (jx - end[0]) / b, (jy - end[1]) / b, (jz - end[2]) / b, qSmall));
}

/** Every piece from the posture. */
export function placePieces(o: Posture, out: Float32Array): void {
  trunk(o);
  put(out, 0, o[HIPS]!, o[HIPS + 1]!, o[HIPS + 2]!, qHips);
  put(out, 1, chest[0]!, chest[1]!, chest[2]!, qChest);
  turned(qChest, 0, 0, BODY.neck, from);
  put(out, 2, chest[0]! + from[0]!, chest[1]! + from[1]!, chest[2]! + from[2]!, quatOf(o, HEAD, qSmall));
  turned(qChest, BODY.packX, 0, BODY.packZ, from);
  put(out, 3, chest[0]! + from[0]!, chest[1]! + from[1]!, chest[2]! + from[2]!, qChest);
  for (const side of SIDES) {
    const h = HAND + side * HAND_SIZE;
    shoulder(side, from, 0, 0, 0);
    pole[0] = o[h + 3]!;
    pole[1] = o[h + 4]!;
    pole[2] = o[h + 5]!;
    // The hand goes on in line with the forearm: then the palm, not the wrist, is exactly on the grip.
    const b = BODY.fore + BODY.palm;
    limb(out, 4 + side, 6 + side, o[h]!, o[h + 1]!, o[h + 2]!, BODY.upper, b, -1);
    const fore = (6 + side) * PIECE_SIZE;
    const k = BODY.fore / b;
    put(out, 8 + side, out[fore]! + (end[0]! - out[fore]!) * k, out[fore + 1]! + (end[1]! - out[fore + 1]!) * k, out[fore + 2]! + (end[2]! - out[fore + 2]!) * k, qSmall);
  }
  for (const side of SIDES) {
    const f = FOOT + side * FOOT_SIZE, k = KNEE + side * KNEE_SIZE;
    turned(qHips, 0, signOf(side) * BODY.hipY, 0, from);
    from[0]! += o[HIPS]!;
    from[1]! += o[HIPS + 1]!;
    from[2]! += o[HIPS + 2]!;
    const ahead = ankleAhead(o[f + 4]!);
    const x = o[f]! + Math.cos(o[f + 3]!) * ahead, y = o[f + 1]! + Math.sin(o[f + 3]!) * ahead, z = o[f + 2]! + ankleUp(o[f + 4]!);
    // A knee turns about an axis across the hips: it points ahead of a hanging leg, up from one that is raised, down from one flung back.
    turned(qHips, -o[k + 1]!, o[k]!, 0, end);
    const dx = x - from[0]!, dy = y - from[1]!, dz = z - from[2]!;
    pole[0] = dy * end[2]! - dz * end[1]!;
    pole[1] = dz * end[0]! - dx * end[2]!;
    pole[2] = dx * end[1]! - dy * end[0]!;
    limb(out, 10 + side, 12 + side, x, y, z, BODY.thigh, BODY.shin, 1);
    footQuat(o[f + 3]!, o[f + 4]!);
    put(out, 14 + side, end[0]!, end[1]!, end[2]!, qSmall);
  }
}

function footQuat(yaw: number, pitch: number): void {
  const cy = Math.cos(yaw / 2), sy = Math.sin(yaw / 2), cp = Math.cos(pitch / 2), sp = Math.sin(pitch / 2);
  qSmall[0] = -sy * sp;
  qSmall[1] = cy * sp;
  qSmall[2] = sy * cp;
  qSmall[3] = cy * cp;
}

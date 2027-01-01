/**
 * A rigid body as the contact solver sees it in one sub-step: where it is, the velocities the sub-step's forces and
 * gravity would give it, and what the solve adds to them.
 */
import type { FrameState } from '@/core/contracts/frames';
import { mat3 } from '@/core/math/mat';
import { quat } from '@/core/math/quat';
import { gravityDifference, type SubstepRun } from '../dynamics/integrator';
import type { Vessel } from '../vessel/types';

export interface Body {
  /** The run the solve is handed to; null for a vessel that does not move in the step. */
  run: SubstepRun | null;
  invMass: number;
  /** Centre of mass. */
  x: number;
  y: number;
  z: number;
  vx: number;
  vy: number;
  vz: number;
  wx: number;
  wy: number;
  wz: number;
  /** Inverse inertia about the centre of mass in the frame's axes (row-major, symmetric). */
  I: Float64Array;
  /** Rotation VES -> frame. */
  m: Float64Array;
  /** Body rate in VES axes (for the motion of a fast pair). */
  bx: number;
  by: number;
  bz: number;
  /** Centre of mass in VES. */
  cx: number;
  cy: number;
  cz: number;
  /** Impulse and angular impulse about the centre of mass given by the solve, frame axes. */
  jx: number;
  jy: number;
  jz: number;
  lx: number;
  ly: number;
  lz: number;
  /** The rates that take overlaps out in this sub-step: they move the body and give it no velocity. */
  px: number;
  py: number;
  pz: number;
  ox: number;
  oy: number;
  oz: number;
  /** Through how many contacts it stands on the ground of its pile, the impulses it stands on, and the mass that lies on it (./solver.ts, `weighRows`). */
  level: number;
  stands: number;
  over: number;
  /** The part of its real inverse mass it is solved with (`weigh`). */
  share: number;
  /** What gravity adds in the sub-step. */
  gx: number;
  gy: number;
  gz: number;
}

export const newBody = (): Body => ({
  run: null,
  invMass: 0,
  x: 0,
  y: 0,
  z: 0,
  vx: 0,
  vy: 0,
  vz: 0,
  wx: 0,
  wy: 0,
  wz: 0,
  I: new Float64Array(9),
  m: new Float64Array(9),
  bx: 0,
  by: 0,
  bz: 0,
  cx: 0,
  cy: 0,
  cz: 0,
  jx: 0,
  jy: 0,
  jz: 0,
  lx: 0,
  ly: 0,
  lz: 0,
  px: 0,
  py: 0,
  pz: 0,
  ox: 0,
  oy: 0,
  oz: 0,
  level: Infinity,
  stands: 0,
  over: 0,
  share: 1,
  gx: 0,
  gy: 0,
  gz: 0,
});

function clear(b: Body): void {
  b.share = 1;
  b.gx = b.gy = b.gz = 0;
  b.jx = b.jy = b.jz = b.lx = b.ly = b.lz = 0;
  b.px = b.py = b.pz = b.ox = b.oy = b.oz = 0;
}

/** Fill a body from a run between the force evaluation and the integration of a sub-step: the state plus what the forces add in it (gravity apart: `addGravity`). */
export function bodyOfRun(run: SubstepRun, out: Body): void {
  const b = run.body;
  const mp = run.vessel.mp;
  const h = run.h;
  const J = mp.inv;
  out.run = run;
  out.invMass = run.invMass;
  out.x = b.rx;
  out.y = b.ry;
  out.z = b.rz;
  out.vx = b.vx + h * run.Fx * run.invMass;
  out.vy = b.vy + h * run.Fy * run.invMass;
  out.vz = b.vz + h * run.Fz * run.invMass;
  const m = b.m;
  for (let i = 0; i < 9; i++) out.m[i] = m[i]!;
  const wx = b.wx + h * (J[0] * run.Tx + J[3] * run.Ty + J[4] * run.Tz);
  const wy = b.wy + h * (J[3] * run.Tx + J[1] * run.Ty + J[5] * run.Tz);
  const wz = b.wz + h * (J[4] * run.Tx + J[5] * run.Ty + J[2] * run.Tz);
  out.bx = wx;
  out.by = wy;
  out.bz = wz;
  out.wx = m[0]! * wx + m[1]! * wy + m[2]! * wz;
  out.wy = m[3]! * wx + m[4]! * wy + m[5]! * wz;
  out.wz = m[6]! * wx + m[7]! * wy + m[8]! * wz;
  out.cx = mp.com.x;
  out.cy = mp.com.y;
  out.cz = mp.com.z;
  // I^-1 in the frame's axes: M J M^T.
  const I = out.I;
  for (let r = 0; r < 3; r++) {
    const a = m[3 * r]!;
    const c = m[3 * r + 1]!;
    const d = m[3 * r + 2]!;
    const x = a * J[0] + c * J[3] + d * J[4];
    const y = a * J[3] + c * J[1] + d * J[5];
    const z = a * J[4] + c * J[5] + d * J[2];
    for (let s = 0; s < 3; s++) I[3 * r + s] = x * m[3 * s]! + y * m[3 * s + 1]! + z * m[3 * s + 2]!;
  }
  clear(out);
}

const gd = [0, 0, 0];

/**
 * What gravity adds to a body's velocity in sub-step `i`. The integrator adds it after the solve; a solve without it
 * would leave what rests on a support sinking into it, and sliding down any slope, at g h.
 */
export function addGravity(out: Body, i: number): void {
  const run = out.run;
  if (run === null) return;
  const b = run.body;
  const h = run.h;
  if (run.offset) {
    const tau = i * h;
    gravityDifference(run.env.mu, run.ox + (run.ovx + 0.5 * run.oax * tau) * tau, run.oy + (run.ovy + 0.5 * run.oay * tau) * tau, run.oz + (run.ovz + 0.5 * run.oaz * tau) * tau, b.rx, b.ry, b.rz, gd);
    out.gx = gd[0]! * h;
    out.gy = gd[1]! * h;
    out.gz = gd[2]! * h;
  } else {
    const r2 = b.rx * b.rx + b.ry * b.ry + b.rz * b.rz;
    const k = (-run.env.mu / (r2 * Math.sqrt(r2))) * h;
    out.gx = k * b.rx;
    out.gy = k * b.ry;
    out.gz = k * b.rz;
  }
  out.vx += out.share * out.gx;
  out.vy += out.share * out.gy;
  out.vz += out.share * out.gz;
}

/**
 * Solve a body as if it were heavier: with `share` of its inverse mass and inertia, the forces on it as they are. It
 * is handed the motion the solve finds instead of the impulses (`hand`), so where it rests every load is the true one.
 */
export function weigh(b: Body, share: number): void {
  const s = b.run!.body;
  const m = b.m;
  const wx = m[0]! * s.wx + m[1]! * s.wy + m[2]! * s.wz;
  const wy = m[3]! * s.wx + m[4]! * s.wy + m[5]! * s.wz;
  const wz = m[6]! * s.wx + m[7]! * s.wy + m[8]! * s.wz;
  b.share = share;
  b.invMass *= share;
  for (let i = 0; i < 9; i++) b.I[i] = b.I[i]! * share;
  b.vx = s.vx + share * (b.vx - s.vx);
  b.vy = s.vy + share * (b.vy - s.vy);
  b.vz = s.vz + share * (b.vz - s.vz);
  b.wx = wx + share * (b.wx - wx);
  b.wy = wy + share * (b.wy - wy);
  b.wz = wz + share * (b.wz - wz);
}

/** A vessel that does not move in the step, as its state says: immovable, with the velocity it rides the body at. */
export function bodyOfHeld(v: Vessel, out: Body): void {
  const m = mat3.fromQuat(v.q);
  const c = v.mp.mass > 0 ? v.mp.com : { x: 0, y: 0, z: 0 };
  out.run = null;
  out.invMass = 0;
  for (let i = 0; i < 9; i++) {
    out.m[i] = m[i]!;
    out.I[i] = 0;
  }
  out.x = v.r.x + m[0] * c.x + m[1] * c.y + m[2] * c.z;
  out.y = v.r.y + m[3] * c.x + m[4] * c.y + m[5] * c.z;
  out.z = v.r.z + m[6] * c.x + m[7] * c.y + m[8] * c.z;
  const ux = v.w.y * c.z - v.w.z * c.y;
  const uy = v.w.z * c.x - v.w.x * c.z;
  const uz = v.w.x * c.y - v.w.y * c.x;
  out.vx = v.v.x + m[0] * ux + m[1] * uy + m[2] * uz;
  out.vy = v.v.y + m[3] * ux + m[4] * uy + m[5] * uz;
  out.vz = v.v.z + m[6] * ux + m[7] * uy + m[8] * uz;
  out.bx = v.w.x;
  out.by = v.w.y;
  out.bz = v.w.z;
  out.wx = m[0] * v.w.x + m[1] * v.w.y + m[2] * v.w.z;
  out.wy = m[3] * v.w.x + m[4] * v.w.y + m[5] * v.w.z;
  out.wz = m[6] * v.w.x + m[7] * v.w.y + m[8] * v.w.z;
  out.cx = c.x;
  out.cy = c.y;
  out.cz = c.z;
  clear(out);
}

/**
 * The same vessel `back` seconds before its state, with the velocity of the sub-step of length `h` that begins there. A
 * held vessel's step is over when the others' sub-steps run: its state is the tick's end, and at the equator of a turning
 * body that is metres east of where the sub-step has the vessels that stand on it.
 */
export function bodyOfHeldAt(v: Vessel, spin: { x: number; y: number; z: number }, back: number, h: number, out: Body): void {
  bodyOfHeld(v, out);
  const t = mat3.fromQuat(quat.fromRotVec({ x: -spin.x * back, y: -spin.y * back, z: -spin.z * back }));
  const x = out.x;
  const y = out.y;
  const z = out.z;
  out.x = t[0] * x + t[1] * y + t[2] * z;
  out.y = t[3] * x + t[4] * y + t[5] * z;
  out.z = t[6] * x + t[7] * y + t[8] * z;
  const m = out.m;
  for (let s = 0; s < 3; s++) {
    const a = m[s]!;
    const b = m[3 + s]!;
    const c = m[6 + s]!;
    m[s] = t[0] * a + t[1] * b + t[2] * c;
    m[3 + s] = t[3] * a + t[4] * b + t[5] * c;
    m[6 + s] = t[6] * a + t[7] * b + t[8] * c;
  }
  out.wx = spin.x;
  out.wy = spin.y;
  out.wz = spin.z;
  // The chord of the sub-step: the velocity half way through it.
  const cx = spin.y * out.z - spin.z * out.y;
  const cy = spin.z * out.x - spin.x * out.z;
  const cz = spin.x * out.y - spin.y * out.x;
  const hh = 0.5 * h;
  out.vx = cx + hh * (spin.y * cz - spin.z * cy);
  out.vy = cy + hh * (spin.z * cx - spin.x * cz);
  out.vz = cz + hh * (spin.x * cy - spin.y * cx);
}

/** A frame others only bump into, at the start of a sub-step of length `h`: immovable, at the velocity it has half way through it. */
export function bodyOfFrame(f: FrameState, h: number, out: Body): void {
  const m = mat3.fromQuat(f.r);
  out.run = null;
  out.invMass = 0;
  for (let i = 0; i < 9; i++) {
    out.m[i] = m[i]!;
    out.I[i] = 0;
  }
  out.x = f.o.x;
  out.y = f.o.y;
  out.z = f.o.z;
  out.bx = f.w.x;
  out.by = f.w.y;
  out.bz = f.w.z;
  out.wx = m[0] * f.w.x + m[1] * f.w.y + m[2] * f.w.z;
  out.wy = m[3] * f.w.x + m[4] * f.w.y + m[5] * f.w.z;
  out.wz = m[6] * f.w.x + m[7] * f.w.y + m[8] * f.w.z;
  // (What is carried round a planet, or turns under way, has its velocity turn with it.)
  const hh = 0.5 * h;
  out.vx = f.v.x + hh * (out.wy * f.v.z - out.wz * f.v.y);
  out.vy = f.v.y + hh * (out.wz * f.v.x - out.wx * f.v.z);
  out.vz = f.v.z + hh * (out.wx * f.v.y - out.wy * f.v.x);
  out.cx = out.cy = out.cz = 0;
  clear(out);
}

/** n . ((I^-1 (r x n)) x r): what a lever arm adds to the inverse effective mass along n. */
export function angular(I: Float64Array, rx: number, ry: number, rz: number, nx: number, ny: number, nz: number): number {
  const cx = ry * nz - rz * ny;
  const cy = rz * nx - rx * nz;
  const cz = rx * ny - ry * nx;
  const ix = I[0]! * cx + I[1]! * cy + I[2]! * cz;
  const iy = I[3]! * cx + I[4]! * cy + I[5]! * cz;
  const iz = I[6]! * cx + I[7]! * cy + I[8]! * cz;
  return cx * ix + cy * iy + cz * iz;
}

/** Give body `b` the impulse (px, py, pz) at the lever arm r, scaled by `sign`. */
export function push(b: Body, sign: number, px: number, py: number, pz: number, rx: number, ry: number, rz: number): void {
  if (b.invMass === 0) return;
  px *= sign;
  py *= sign;
  pz *= sign;
  b.vx += px * b.invMass;
  b.vy += py * b.invMass;
  b.vz += pz * b.invMass;
  b.jx += px;
  b.jy += py;
  b.jz += pz;
  twist(b, 1, ry * pz - rz * py, rz * px - rx * pz, rx * py - ry * px);
}

/** Give body `b` the angular impulse (lx, ly, lz) about its centre of mass, frame axes, scaled by `sign`. */
export function twist(b: Body, sign: number, lx: number, ly: number, lz: number): void {
  if (b.invMass === 0) return;
  lx *= sign;
  ly *= sign;
  lz *= sign;
  const I = b.I;
  b.wx += I[0]! * lx + I[1]! * ly + I[2]! * lz;
  b.wy += I[3]! * lx + I[4]! * ly + I[5]! * lz;
  b.wz += I[6]! * lx + I[7]! * ly + I[8]! * lz;
  b.lx += lx;
  b.ly += ly;
  b.lz += lz;
}

/** Hand the solve's impulse to the body's run as a force and a torque of this sub-step. */
export function hand(b: Body): void {
  const run = b.run;
  if (run === null) return;
  const h = run.h;
  if (b.share < 1) {
    const s = run.body;
    const mp = run.vessel.mp;
    const k = 1 / (h * run.invMass);
    run.Fx = k * (b.vx - s.vx - b.gx);
    run.Fy = k * (b.vy - s.vy - b.gy);
    run.Fz = k * (b.vz - s.vz - b.gz);
    const m = b.m;
    const x = (m[0]! * b.wx + m[3]! * b.wy + m[6]! * b.wz - s.wx) / h;
    const y = (m[1]! * b.wx + m[4]! * b.wy + m[7]! * b.wz - s.wy) / h;
    const z = (m[2]! * b.wx + m[5]! * b.wy + m[8]! * b.wz - s.wz) / h;
    const I = mp.i;
    run.Tx = I[0] * x + I[3] * y + I[4] * z;
    run.Ty = I[3] * x + I[1] * y + I[5] * z;
    run.Tz = I[4] * x + I[5] * y + I[2] * z;
    return;
  }
  run.Fx += b.jx / h;
  run.Fy += b.jy / h;
  run.Fz += b.jz / h;
  const m = b.m;
  run.Tx += (m[0]! * b.lx + m[3]! * b.ly + m[6]! * b.lz) / h;
  run.Ty += (m[1]! * b.lx + m[4]! * b.ly + m[7]! * b.lz) / h;
  run.Tz += (m[2]! * b.lx + m[5]! * b.ly + m[8]! * b.lz) / h;
}

/** Move the body's run by its overlap rates over the sub-step, no point of it (within `radius` of its centre) faster than `maxSpeed`: several overlaps together ask for more than each. */
export function shift(b: Body, radius: number, maxSpeed: number): void {
  const run = b.run;
  if (run === null) return;
  const rim = Math.sqrt(b.px * b.px + b.py * b.py + b.pz * b.pz) + radius * Math.sqrt(b.ox * b.ox + b.oy * b.oy + b.oz * b.oz);
  if (rim === 0) return;
  const h = run.h * Math.min(1, maxSpeed / rim);
  const s = run.body;
  s.rx += b.px * h;
  s.ry += b.py * h;
  s.rz += b.pz * h;
  run.q = quat.normalize(quat.mul(quat.fromRotVec({ x: b.ox * h, y: b.oy * h, z: b.oz * h }), run.q));
  s.m = mat3.fromQuat(run.q) as number[];
}

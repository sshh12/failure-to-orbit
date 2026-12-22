/**
 * The pair pass of an island: which pairs
 * of vessels take the sub-stepped path in a tick, and the contact between them in its sub-steps.
 *
 * THE INTEGRATOR RULE. `regime` answers 'contact' for a pair in a tick exactly when the colliders of the two
 * vessels, moved rigidly over the tick with the velocities and rates they have at its start, come within the
 * speculative-contact margin of each other (first a sweep of their bounding spheres, then the conservative
 * advancement of ./advance.ts over the collider trees). Every other pair is 'free' and its two vessels are
 * stepped exactly as if the pass did not exist: `regime` reads, and changes nothing.
 *
 * THE CONTACT, per sub-step, between the force evaluation and the integration of the two vessels:
 *  - a SLOW pair (it travels less than `speculativeTravelFraction` of its thinnest collider per tick) gets a
 *    contact for every pair of pieces that can close within the sub-step: the closest points, the normal, the
 *    gap. A contact that does not touch within the sub-step only limits the approach to the speed that closes
 *    the gap (a speculative contact); one that touches is an impact when it closes faster than
 *    `restitutionMinSpeed` (it leaves with `restitution` times that speed) and a resting contact otherwise
 *    (no approach; penetration beyond the slop is taken out at a bounded speed);
 *  - a FAST pair is advanced to its time of impact inside the sub-step; the one contact is where the first
 *    pair of pieces touches;
 *  - the contacts of the pair are solved by sequential impulses on the velocities the sub-step's forces would
 *    give (`solverIterations` rounds, contacts in the order of the part indices, normal then two friction
 *    directions with `friction`), and the impulses are handed to the two vessels as equal and opposite forces
 *    and torques of this sub-step: the integrator applies them with everything else;
 *  - an impact that closes faster than `hypervelocitySpeed` is not solved: it is recorded, and the pair is
 *    left alone for the rest of the tick (the damage rules remove what it destroys when the tick is over).
 *
 * The pass keeps NOTHING between ticks: every contact is made again from the state of the tick, so an
 * island restored from its codec in the middle of a contact goes on as the one that was never encoded, and
 * a journal replayed on it solves the same contacts. What it keeps during a tick: the pieces of a pair at rest
 * that can touch in it (found at the first sub-step, their gaps taken again at each), the record of the
 * tick's impacts per pair (`take`), from which the island applies the damage rules (./damage.ts) once the
 * vessels of the group have finished their steps, and the pairs it solved with the load each carried (`solved`:
 * what the island's cost backstop reads at a control tick). A PREDICTING ISLAND DOES NOT ASK THE PASS (the reason
 * is at `IslandImpl.pairGroups`): contact is the authoritative island's, and reaches a replica as the state of
 * every member that was in it.
 *
 * A vessel that does not move in the step (held on the body) is an immovable body to the pass.
 */
import { PHYSICS_DT } from '@/core/contracts/defs';
import type { UniverseRules } from '@/core/contracts/net';
import { mat3 } from '@/core/math/mat';
import type { SubstepRun } from '../dynamics/integrator';
import type { Vessel } from '../vessel/types';
import { advance, newImpact, newMotion, relPoseAt, type Motion } from './advance';
import { collidersOf, newPairHit, newRelPose, relPoseOf, walkPairs, type ColliderSet, type PairHit, type RelPose } from '../vessel/collide/colliders';
import { contactTuning } from './tuning';

/** One impact of a tick between two parts. */
export interface ImpactRecord {
  /** Indices of the two parts in their vessels' part lists at the impact. */
  partA: number;
  partB: number;
  /**
   * THE SPEED THE TWO PARTS MEET AT, m/s: the whole relative velocity of their contact points before the solve, normal and
   * tangential, at the fastest such impact of the pair of parts in the tick.
   */
  speed: number;
  /** The contact point on each vessel, in that vessel's VES. */
  pointA: [number, number, number];
  pointB: [number, number, number];
}

/** The impacts of one pair in one tick (`a` < `b` by vessel id as the island orders its pairs). */
export interface PairImpacts {
  a: string;
  b: string;
  /** Relative speed of the two centres of mass at the first impact, m/s. */
  relSpeed: number;
  /** The first impact closed faster than the hypervelocity speed: nothing was solved. */
  hypervelocity: boolean;
  /** One record per pair of parts (the fastest meeting of its impacts), in the order they first touched. */
  impacts: ImpactRecord[];
  /** Sum of the normal impulses the pass applied between the two vessels in the tick, N s. */
  impulse: number;
}

/**
 * A pair `solve` took in a tick, and what it carried in it (`PairPass.solved`): what the island's cost backstop
 * counts and reads (`IslandImpl.weldTouching`). Made by the step from the state of the tick, like everything the
 * pass holds of a tick: an island decoded at that tick and stepped has the same record.
 */
export interface SolvedPair {
  a: string;
  b: string;
  /**
   * The smallest gap of a contact the pass made between the two in the tick, m (negative: the pieces overlap);
   * Infinity when it made none (the pair was inside the margin and no two pieces within reach of each other).
   * A pair with a contact TOUCHES: at rest, struck, sliding or parting.
   */
  gap: number;
  /** That contact's point on each vessel, in the vessel's own VES. */
  pointA: [number, number, number];
  pointB: [number, number, number];
  /** Sum of the normal impulses of the tick's sub-steps, N s (zero for a pair that touches and presses nothing: one that parts). */
  load: number;
}

export interface PassMember {
  vessel: Vessel;
}

/**
 * A SOFT CAPTURE between a pair: the compliant
 * six-axis constraint between the two port frames. In every sub-step of the pair, before its contacts:
 *  - the force `F = -k x - c v` on the second vessel, with `x` the second port's face point from where it
 *    belongs (the first port's face point moved out along its axis by `gap`), `v` the velocity of the second
 *    port's point relative to the first vessel's material there, `k = mu wn^2`, `c = 2 zeta mu wn`, `mu` the
 *    reduced mass, `wn = 2 pi frequencyHz`; clamped at `maxForce`; applied equal and opposite AT ONE POINT
 *    (the second port's face point), so it carries no moment of its own;
 *  - the torque `T = ka theta - ca (wB - wA)` with `theta` the rotation that takes the second port's frame to
 *    its mated attitude (axes opposed; the roll reference at `roll` about the first port's axis, or free),
 *    `ka`, `ca` the same with the reduced inertia (of the two mean inverse inertias); clamped at `maxTorque`;
 *    equal and opposite.
 * Both are handed to the two runs with the contacts' impulses. The pieces of the two port parts do not collide
 * with each other while the capture lasts. `softClamped` says whether a clamp was reached in the tick.
 */
export interface SoftSpec {
  /** Part indices of the two ports in their vessels. */
  aPort: number;
  bPort: number;
  /** The two port frames in their vessels' VES: face point, outward axis, roll reference. */
  fa: { pos: { x: number; y: number; z: number }; n: { x: number; y: number; z: number }; u: { x: number; y: number; z: number } };
  fb: { pos: { x: number; y: number; z: number }; n: { x: number; y: number; z: number }; u: { x: number; y: number; z: number } };
  /** The axial gap the constraint holds now, m; the roll it holds, rad (null = any roll). */
  gap: number;
  roll: number | null;
  frequencyHz: number;
  damping: number;
  maxForce: number;
  maxTorque: number;
}

export interface PairPass {
  /**
   * `nascent`: the two vessels are A NASCENT PAIR BORN OF AN UNDOCK (a docked link between their ports was let go and
   * they have not been clear of each other since: `IslandImpl.nascentPairs`; a pair born of a separation of one craft's
   * hardware or of a break is never asked about, `IslandImpl.pairGroups` says why), and the number is the depth D their
   * parts may stand in each other (the rules' `nascentClearance`). THE RULE OF SUCH A PAIR, by pairs of pieces, made
   * again from the tick's state like everything the pass holds (it needs no memory of the parting):
   *  - a pair of pieces is NO CONTACT while it stands anywhere between apart and D inside each other (the parts
   *    that touch or overlap at the parting, and those beside them);
   *  - it IS A CONTACT once it stands deeper than D: its gap is taken as (gap + D), so it is held D inside (no
   *    approach; an impact when it arrives there fast; pushed back to D while it carries load) - two ports
   *    cannot be driven through each other;
   *  - a pair that stands deeper than 2 D and DID NOT COME THERE IN THIS STEP (its depth less what it closes in
   *    one step is still beyond 2 D: born in each other, an engine bell in an interstage; or opening) is no
   *    contact: no normal of such an overlap means anything, and what holds two such pieces is every other pair
   *    of their parts. One that crossed the band in a step IS a contact (a piece a third body threw at the
   *    piece it left);
   *  - a pair that OPENS faster than the tick's forces can turn it (`restlessness`: the proper accelerations of
   *    the two and their turns) is not solved, and a nascent pair in which nothing is a contact that closes or
   *    rests is 'free': a clean separation takes the step it takes without the pass. A pair held at D under a
   *    load opens by tenths of a millimetre a second after every solve: it RESTS, and stays a contact.
   * Such a pair is never advanced to a time of impact (its pieces overlap by construction): a closing pair is
   * limited by the speculative contacts of each sub-step. `solve` is told the same by the answer `regime` gave
   * or by `nascent` (a pair the island puts on the sub-stepped path because one of the two is on it already).
   */
  regime(a: PassMember, b: PassMember, tick: number, nascent?: number): 'free' | 'contact';
  /**
   * THE FASTEST SPEED AT WHICH THE TWO CAN CLOSE WITHIN A TICK, AS THEY STAND, m/s (positive: closing; -Infinity when no pair
   * of their pieces can touch within the tick): of every pair of their pieces within a tick's reach of each other, the speed at
   * which its two points close along its own normal, the fastest of those that close enough to touch in the tick (each
   * vessel's centre of mass on a straight line, its body rate constant, as `regime`'s advance assumes). Not the pair `regime`
   * advances to (the first within reach, which need not be the one struck). What the island's rule that A CONTACT WAKES A
   * SLEEPER (request contact-docking-23 B) reads before the pair is solved; a read of the two states (its distance queries are
   * pair work like every other).
   */
  closing(a: PassMember, b: PassMember): number;
  /** The pair is nascent in this tick, with its depth (see `regime`): told before the tick's sub-steps for a pair `regime` was not asked about, or answered 'free' for. */
  nascent(a: string, b: string, tick: number, depth: number): void;
  solve(a: PassMember, b: PassMember, runA: SubstepRun | null, runB: SubstepRun | null, tick: number, subStep: number): void;
  /** The pair is in soft capture in this tick (told before the tick's sub-steps; the pair takes the sub-stepped path whatever `regime` says). */
  soft(a: string, b: string, tick: number, spec: SoftSpec): void;
  /** The soft capture between the two reached its force or torque clamp in a sub-step of the tick under way. */
  softClamped(a: string, b: string): boolean;
  /** The impacts the pass recorded between two vessels (by the ids they have) in the tick under way; the record is handed over once. */
  take(a: string, b: string): PairImpacts | null;
  /**
   * The pairs `solve` took in the tick `tick` (each once, in the order they were first solved), when that is the
   * tick the pass last worked in; none otherwise (a step without pairs does not ask the pass, and what it holds
   * is then an older tick's).
   */
  solved(tick: number): readonly SolvedPair[];
  /**
   * Drop what the pass holds of the tick under way (the impacts, the pairs spent, the pieces found to touch, the
   * soft captures, the pairs solved). The pass keeps nothing between ticks, but it knows a tick by its NUMBER: an island that is
   * put back to a tick it has stepped from before (`Island.restoreState`) is another state at the same number.
   */
  forget(): void;
  /** Counters since the pass was made (not state). */
  readonly counters: { sweeps: number; advances: number; contactTicks: number; solves: number; contacts: number; impacts: number };
}

/** One tick, s: the interval `regime` sweeps (the sub-steps of `solve` take theirs from the run). */
const TICK = PHYSICS_DT;
/** Contacts of one pair the solver takes in one sub-step (the closest, when more are found). */
const MAX_CONTACTS = 64;
/**
 * How much faster than its closing speed a third body's blow can make a point of the piece it strikes move, as a
 * multiple of (1 + restitution): the blow gives the struck piece at most (1 + restitution) times the closing speed
 * at the struck point, and the turn an eccentric blow gives a slender piece moves its far end up to three times as
 * fast again (a uniform rod struck square at one end: 1 + 3 (L/2)^2 m / (m L^2 / 12) = 4). A bound of geometry,
 * not a number of the rules (`IslandImpl.pairGroups`, the nascent pair beside a blow).
 */
export const BLOW_LEVER = 4;

/**
 * The fastest two vessels' points can move against each other, m/s, from their states: the speed between the
 * centres of mass and each vessel's turn about its own at the reach of its colliders. What `regime` and `solve`
 * bound a pair's travel in a tick by; `IslandImpl.pairGroups` judges a third body's blow by it.
 */
export function motionBound(va: Vessel, vb: Vessel): number {
  bodyOfHeld(va, boundA);
  bodyOfHeld(vb, boundB);
  const ra = collidersOf(va).radius + Math.hypot(boundA.cx, boundA.cy, boundA.cz);
  const rb = collidersOf(vb).radius + Math.hypot(boundB.cx, boundB.cy, boundB.cz);
  return Math.hypot(boundB.vx - boundA.vx, boundB.vy - boundA.vy, boundB.vz - boundA.vz) + Math.hypot(boundA.bx, boundA.by, boundA.bz) * ra + Math.hypot(boundB.bx, boundB.by, boundB.bz) * rb;
}

/**
 * By how much the speed at which two of their pieces close can change within one tick, m/s: each vessel's proper
 * acceleration of its last step (thrust, drag, the contacts it carried: `Vessel.properAccel`, state) and the
 * centripetal acceleration of its turn at the reach of its colliders. A nascent pair of pieces that opens SLOWER
 * than this is not parting, it is at rest: a contact held at the depth under a load is left by every solve opening
 * by some tenths of a millimetre a second (the turn of the two vessels, the sub-step's forces after the solve), and
 * dropped at every other tick for it, it was pushed a little deeper at each (the review's undock under thrust:
 * from 50 mm to beyond twice the depth in a second and a half, and then through).
 */
function restlessness(va: Vessel, vb: Vessel, A: ColliderSet, B: ColliderSet): number {
  const ra = A.radius + (va.mp.mass > 0 ? Math.hypot(va.mp.com.x, va.mp.com.y, va.mp.com.z) : 0);
  const rb = B.radius + (vb.mp.mass > 0 ? Math.hypot(vb.mp.com.x, vb.mp.com.y, vb.mp.com.z) : 0);
  const wa = va.w.x * va.w.x + va.w.y * va.w.y + va.w.z * va.w.z;
  const wb = vb.w.x * vb.w.x + vb.w.y * vb.w.y + vb.w.z * vb.w.z;
  return (v3len(va.properAccel) + v3len(vb.properAccel) + wa * ra + wb * rb) * TICK;
}
const v3len = (u: { x: number; y: number; z: number }): number => Math.sqrt(u.x * u.x + u.y * u.y + u.z * u.z);

/**
 * A nascent pair of pieces BORN IN EACH OTHER (`PairPass.regime`): deeper than twice the depth, and not come there in
 * this step (its depth less what it closes in one tick is beyond the band too). Speed does not reach it: a pair that
 * closes cannot cross the band in a step unseen (it was a contact at the tick before, having reached the depth within
 * it, or it is one now by this test). LOAD COULD: a held pair that something heavier drives on through a third (an
 * escape tower of 3.8 t at 10 m/s on one of two 60 kg apex covers born face to face: an ordinary pair of the two sinks
 * 109 mm under it, the pairs being solved one by one, before it comes out again) sinks past the band and would be
 * dropped there - so a nascent pair that a third body's blow reaches is no longer nascent when nothing of it stands
 * deeper than the depth (`IslandImpl.pairGroups`), and holds as every ordinary pair does.
 * `gap` < 0 is an overlap, `closing` > 0 a closing speed, m and m/s.
 */
function bornIn(gap: number, closing: number, depth: number): boolean {
  return gap + Math.max(closing, 0) * TICK < -2 * depth;
}

/** A rigid body as the solver sees it: the centre of mass relative to the pair's origin, the velocities the sub-step's forces would give. */
interface Body {
  invMass: number;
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
}

const newBody = (): Body => ({ invMass: 0, x: 0, y: 0, z: 0, vx: 0, vy: 0, vz: 0, wx: 0, wy: 0, wz: 0, I: new Float64Array(9), m: new Float64Array(9), bx: 0, by: 0, bz: 0, cx: 0, cy: 0, cz: 0, jx: 0, jy: 0, jz: 0, lx: 0, ly: 0, lz: 0 });
/** `motionBound`'s two bodies (a read of the states; nothing is kept). */
const boundA = newBody();
const boundB = newBody();

interface Contact {
  partA: number;
  partB: number;
  pieceA: number;
  pieceB: number;
  nx: number;
  ny: number;
  nz: number;
  /** Lever arms from the two centres of mass, frame axes. */
  rax: number;
  ray: number;
  raz: number;
  rbx: number;
  rby: number;
  rbz: number;
  /** The contact points in the two vessels' VES. */
  pa: [number, number, number];
  pb: [number, number, number];
  gap: number;
  /** The normal relative velocity the contact asks for at least (positive = separating). */
  target: number;
  kn: number;
  t1x: number;
  t1y: number;
  t1z: number;
  t2x: number;
  t2y: number;
  t2z: number;
  k1: number;
  k2: number;
  ln: number;
  l1: number;
  l2: number;
  /** Closing speed before the solve; an impact when it touches within the sub-step faster than the restitution speed. */
  closing: number;
  /** The whole relative speed of the two contact points before the solve, normal and tangential: the speed the parts meet at. */
  meet: number;
  impact: boolean;
}

/** Two pieces of a pair at rest that can touch in a tick: the witness points in the two vessels' own VES, the normal in the first vessel's. */
interface Seed {
  pieceA: number;
  pieceB: number;
  ax: number;
  ay: number;
  az: number;
  bx: number;
  by: number;
  bz: number;
  nx: number;
  ny: number;
  nz: number;
}

/** Fill a body from a run between the force evaluation and the integration of a sub-step: the state plus what the forces add in it. */
function bodyOfRun(run: SubstepRun, out: Body): void {
  const b = run.body;
  const v = run.vessel;
  const mp = v.mp;
  const h = run.h;
  const J = mp.inv;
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
  const j = [J[0], J[3], J[4], J[3], J[1], J[5], J[4], J[5], J[2]];
  const I = out.I;
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      let s = 0;
      for (let p = 0; p < 3; p++) for (let q = 0; q < 3; q++) s += m[3 * r + p]! * j[3 * p + q]! * m[3 * c + q]!;
      I[3 * r + c] = s;
    }
  }
  out.jx = out.jy = out.jz = out.lx = out.ly = out.lz = 0;
}

/** A vessel that does not move in the step: immovable, with the velocity it rides the body at. */
function bodyOfHeld(v: Vessel, out: Body): void {
  const m = mat3.fromQuat(v.q);
  const c = v.mp.mass > 0 ? v.mp.com : { x: 0, y: 0, z: 0 };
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
  out.jx = out.jy = out.jz = out.lx = out.ly = out.lz = 0;
}

/** The motion of a vessel over a tick from its own state (the centre of mass as the reference point when its mass properties are there). */
function motionOfVessel(v: Vessel, ox: number, oy: number, oz: number, out: Motion): void {
  const m = mat3.fromQuat(v.q);
  for (let i = 0; i < 9; i++) out.m[i] = m[i]!;
  const has = v.mp.mass > 0;
  const cx = has ? v.mp.com.x : 0;
  const cy = has ? v.mp.com.y : 0;
  const cz = has ? v.mp.com.z : 0;
  out.cx = cx;
  out.cy = cy;
  out.cz = cz;
  out.px = ox + m[0] * cx + m[1] * cy + m[2] * cz;
  out.py = oy + m[3] * cx + m[4] * cy + m[5] * cz;
  out.pz = oz + m[6] * cx + m[7] * cy + m[8] * cz;
  const ux = v.w.y * cz - v.w.z * cy;
  const uy = v.w.z * cx - v.w.x * cz;
  const uz = v.w.x * cy - v.w.y * cx;
  out.vx = v.v.x + m[0] * ux + m[1] * uy + m[2] * uz;
  out.vy = v.v.y + m[3] * ux + m[4] * uy + m[5] * uz;
  out.vz = v.v.z + m[6] * ux + m[7] * uy + m[8] * uz;
  out.wx = v.w.x;
  out.wy = v.w.y;
  out.wz = v.w.z;
}

/**
 * THE FASTEST CLOSING OF THE PAIR WITHIN THE TICK, m/s (`PairPass.closing`): of every pair of their pieces that stands within
 * a tick's reach at the tick's start (`walkPairs` within the speculative margin and what the two can close in a tick), the
 * fastest speed at which its two points close along its own normal - among those that close fast enough to touch within the
 * tick. (Not the pair `advance` stops at: that is the first pair within reach, which may be two legs side by side while
 * another pair of the two is struck - found by B's probe, hand-off 31.) -Infinity when none can touch.
 */
function fastestClosing(A: ColliderSet, B: ColliderSet, a: Motion, b: Motion, pose: RelPose, att: Float64Array, margin: number): number {
  relPoseAt(a, b, 0, pose, att);
  const ux = b.vx - a.vx;
  const uy = b.vy - a.vy;
  const uz = b.vz - a.vz;
  const wa = Math.sqrt(a.wx * a.wx + a.wy * a.wy + a.wz * a.wz);
  const wb = Math.sqrt(b.wx * b.wx + b.wy * b.wy + b.wz * b.wz);
  const reach = (Math.sqrt(ux * ux + uy * uy + uz * uz) + wa * (A.radius + Math.hypot(a.cx, a.cy, a.cz)) + wb * (B.radius + Math.hypot(b.cx, b.cy, b.cz))) * TICK;
  const limit = margin + reach;
  let best = -Infinity;
  walkPairs(A, B, pose, limit, (h) => {
    const c = closingAt(a, b, h, pose, att);
    if (c > best && h.dist - margin <= Math.max(0, c) * TICK) best = c;
    return limit;
  });
  return best;
}

/**
 * The speed at which the two points of a pair of pieces close along its normal (positive: closing), m/s. The points and the
 * normal are in A's VES (the normal from A toward B), `pose` holds B's VES and origin in A's, `att` A's VES in the frame's axes;
 * each body's velocity is its reference point's (its centre of mass, frame axes) and its rate is in its own VES (`Motion`).
 */
function closingAt(a: Motion, b: Motion, h: PairHit, pose: RelPose, att: Float64Array): number {
  const R = pose.R;
  const t = pose;
  // A's lever arm and B's, in A's VES: from each body's reference point to its point of the pair.
  const rax = h.ax - a.cx;
  const ray = h.ay - a.cy;
  const raz = h.az - a.cz;
  const rbx = h.bx - (R[0]! * b.cx + R[1]! * b.cy + R[2]! * b.cz + t.tx);
  const rby = h.by - (R[3]! * b.cx + R[4]! * b.cy + R[5]! * b.cz + t.ty);
  const rbz = h.bz - (R[6]! * b.cx + R[7]! * b.cy + R[8]! * b.cz + t.tz);
  // B's rate in A's VES.
  const wbx = R[0]! * b.wx + R[1]! * b.wy + R[2]! * b.wz;
  const wby = R[3]! * b.wx + R[4]! * b.wy + R[5]! * b.wz;
  const wbz = R[6]! * b.wx + R[7]! * b.wy + R[8]! * b.wz;
  // The two points' velocities from their turns, A's VES; the difference (B's less A's) in the frame's axes, with the bodies'.
  const ux = wby * rbz - wbz * rby - (a.wy * raz - a.wz * ray);
  const uy = wbz * rbx - wbx * rbz - (a.wz * rax - a.wx * raz);
  const uz = wbx * rby - wby * rbx - (a.wx * ray - a.wy * rax);
  const vx = b.vx - a.vx + att[0]! * ux + att[1]! * uy + att[2]! * uz;
  const vy = b.vy - a.vy + att[3]! * ux + att[4]! * uy + att[5]! * uz;
  const vz = b.vz - a.vz + att[6]! * ux + att[7]! * uy + att[8]! * uz;
  const nx = att[0]! * h.nx + att[1]! * h.ny + att[2]! * h.nz;
  const ny = att[3]! * h.nx + att[4]! * h.ny + att[5]! * h.nz;
  const nz = att[6]! * h.nx + att[7]! * h.ny + att[8]! * h.nz;
  return -(vx * nx + vy * ny + vz * nz);
}

function motionOfBody(b: Body, ox: number, oy: number, oz: number, out: Motion): void {
  for (let i = 0; i < 9; i++) out.m[i] = b.m[i]!;
  out.px = b.x - ox;
  out.py = b.y - oy;
  out.pz = b.z - oz;
  out.vx = b.vx;
  out.vy = b.vy;
  out.vz = b.vz;
  out.wx = b.bx;
  out.wy = b.by;
  out.wz = b.bz;
  out.cx = b.cx;
  out.cy = b.cy;
  out.cz = b.cz;
}

/** n . ((I^-1 (r x n)) x r): what a lever arm adds to the inverse effective mass along n. */
function angular(I: Float64Array, rx: number, ry: number, rz: number, nx: number, ny: number, nz: number): number {
  const cx = ry * nz - rz * ny;
  const cy = rz * nx - rx * nz;
  const cz = rx * ny - ry * nx;
  const ix = I[0]! * cx + I[1]! * cy + I[2]! * cz;
  const iy = I[3]! * cx + I[4]! * cy + I[5]! * cz;
  const iz = I[6]! * cx + I[7]! * cy + I[8]! * cz;
  return cx * ix + cy * iy + cz * iz;
}

/** Give body `b` the impulse (px, py, pz) at the lever arm r, scaled by `sign`. */
function push(b: Body, sign: number, px: number, py: number, pz: number, rx: number, ry: number, rz: number): void {
  if (b.invMass === 0) return;
  px *= sign;
  py *= sign;
  pz *= sign;
  b.vx += px * b.invMass;
  b.vy += py * b.invMass;
  b.vz += pz * b.invMass;
  const lx = ry * pz - rz * py;
  const ly = rz * px - rx * pz;
  const lz = rx * py - ry * px;
  const I = b.I;
  b.wx += I[0]! * lx + I[1]! * ly + I[2]! * lz;
  b.wy += I[3]! * lx + I[4]! * ly + I[5]! * lz;
  b.wz += I[6]! * lx + I[7]! * ly + I[8]! * lz;
  b.jx += px;
  b.jy += py;
  b.jz += pz;
  b.lx += lx;
  b.ly += ly;
  b.lz += lz;
}

/** Hand the solve's impulse to the run as a force and a torque of this sub-step. */
function hand(b: Body, run: SubstepRun | null): void {
  if (run === null) return;
  const h = run.h;
  run.Fx += b.jx / h;
  run.Fy += b.jy / h;
  run.Fz += b.jz / h;
  const m = b.m;
  run.Tx += (m[0]! * b.lx + m[3]! * b.ly + m[6]! * b.lz) / h;
  run.Ty += (m[1]! * b.lx + m[4]! * b.ly + m[7]! * b.lz) / h;
  run.Tz += (m[2]! * b.lx + m[5]! * b.ly + m[8]! * b.lz) / h;
}

export function makePairPass(rules: UniverseRules): PairPass {
  const cr = rules.contact;
  // The pass's own numbers, as the rules state them (./tuning.ts: each a rule field).
  const {
    speculativeMargin: SPECULATIVE_MARGIN,
    sweepSlack: SWEEP_SLACK,
    contactReach: CONTACT_REACH,
    impactTolerance: IMPACT_TOLERANCE,
    penetrationSlop: CONTACT_SLOP,
    correctionFraction: CORRECTION_FRACTION,
    correctionMaxSpeed: CORRECTION_MAX_SPEED,
    restRollingTime: REST_ROLLING_TIME,
  } = contactTuning(rules);
  const counters = { sweeps: 0, advances: 0, contactTicks: 0, solves: 0, contacts: 0, impacts: 0 };
  const motionA = newMotion();
  const motionB = newMotion();
  const pose = newRelPose();
  const impact = newImpact(newPairHit(), newRelPose());
  const bodyA = newBody();
  const bodyB = newBody();
  const attitude = new Float64Array(9);
  let logTick = NaN;
  const log = new Map<string, PairImpacts>();
  const spent = new Set<string>();
  /** The pieces of a pair at rest that can touch in the tick under way (`solve`): made in the tick, gone with it. */
  const seeds = new Map<string, Seed[]>();
  const hitOf = newPairHit();
  /** The soft captures of the tick under way, and whether each reached a clamp in it. */
  const softs = new Map<string, { spec: SoftSpec; clamped: boolean }>();
  /** The pairs solved in the tick under way, with what each carried (`solved`). */
  const taken = new Map<string, SolvedPair>();
  /** The nascent pairs of the tick under way that are on the sub-stepped path, each with its depth (`PairPass.regime`). */
  const nascents = new Map<string, number>();
  const atTick = (tick: number): void => {
    if (tick === logTick) return;
    logTick = tick;
    log.clear();
    spent.clear();
    seeds.clear();
    softs.clear();
    taken.clear();
    nascents.clear();
  };

  /** Give body `b` the angular impulse (lx, ly, lz) about its centre of mass, frame axes, scaled by `sign`. */
  const twist = (b: Body, sign: number, lx: number, ly: number, lz: number): void => {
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
  };

  /** The soft capture's force and torque of a sub-step of length `h` on the two bodies (`SoftSpec`). */
  const capture = (entry: { spec: SoftSpec; clamped: boolean }, h: number): void => {
    const s = entry.spec;
    const A = bodyA;
    const B = bodyB;
    const total = A.invMass + B.invMass;
    if (!(total > 0)) return;
    const ma = A.m;
    const mb = B.m;
    const rot = (m: Float64Array, x: number, y: number, z: number): [number, number, number] => [m[0]! * x + m[1]! * y + m[2]! * z, m[3]! * x + m[4]! * y + m[5]! * z, m[6]! * x + m[7]! * y + m[8]! * z];
    // Lever arms of the two face points from their centres of mass, the axes and the roll references, frame axes.
    const ra = rot(ma, s.fa.pos.x - A.cx, s.fa.pos.y - A.cy, s.fa.pos.z - A.cz);
    const rb = rot(mb, s.fb.pos.x - B.cx, s.fb.pos.y - B.cy, s.fb.pos.z - B.cz);
    const nA = rot(ma, s.fa.n.x, s.fa.n.y, s.fa.n.z);
    const nB = rot(mb, s.fb.n.x, s.fb.n.y, s.fb.n.z);
    const uA = rot(ma, s.fa.u.x, s.fa.u.y, s.fa.u.z);
    const uB = rot(mb, s.fb.u.x, s.fb.u.y, s.fb.u.z);
    // B's face point from A's (a difference of the two centres of mass first), and from where it belongs.
    const dx = B.x - A.x + (rb[0] - ra[0]);
    const dy = B.y - A.y + (rb[1] - ra[1]);
    const dz = B.z - A.z + (rb[2] - ra[2]);
    const ex = dx - s.gap * nA[0];
    const ey = dy - s.gap * nA[1];
    const ez = dz - s.gap * nA[2];
    // A's lever arm to B's face point: both impulses act there.
    const qx = ra[0] + dx;
    const qy = ra[1] + dy;
    const qz = ra[2] + dz;
    const vx = B.vx + (B.wy * rb[2] - B.wz * rb[1]) - A.vx - (A.wy * qz - A.wz * qy);
    const vy = B.vy + (B.wz * rb[0] - B.wx * rb[2]) - A.vy - (A.wz * qx - A.wx * qz);
    const vz = B.vz + (B.wx * rb[1] - B.wy * rb[0]) - A.vz - (A.wx * qy - A.wy * qx);
    const wn = 2 * Math.PI * s.frequencyHz;
    const mu = 1 / total;
    const k = mu * wn * wn;
    const c = 2 * s.damping * mu * wn;
    let fx = -k * ex - c * vx;
    let fy = -k * ey - c * vy;
    let fz = -k * ez - c * vz;
    const f = Math.sqrt(fx * fx + fy * fy + fz * fz);
    if (f > s.maxForce) {
      const scale = s.maxForce / f;
      fx *= scale;
      fy *= scale;
      fz *= scale;
      entry.clamped = true;
    }
    push(B, 1, fx * h, fy * h, fz * h, rb[0], rb[1], rb[2]);
    push(A, -1, fx * h, fy * h, fz * h, qx, qy, qz);
    // The attitude: theta takes B's port frame to its mated one (half the sum of the cross products of the frame's axes with their targets).
    const cross = (a: readonly number[], b: readonly number[]): [number, number, number] => [a[1]! * b[2]! - a[2]! * b[1]!, a[2]! * b[0]! - a[0]! * b[2]!, a[0]! * b[1]! - a[1]! * b[0]!];
    const back: [number, number, number] = [-nA[0], -nA[1], -nA[2]];
    let th = cross(nB, back);
    if (s.roll !== null) {
      const side = cross(nA, uA);
      const cr = Math.cos(s.roll);
      const sr = Math.sin(s.roll);
      const uT: [number, number, number] = [uA[0] * cr + side[0] * sr, uA[1] * cr + side[1] * sr, uA[2] * cr + side[2] * sr];
      const t1 = cross(uB, uT);
      const t2 = cross(cross(nB, uB), cross(back, uT));
      th = [0.5 * (th[0] + t1[0] + t2[0]), 0.5 * (th[1] + t1[1] + t2[1]), 0.5 * (th[2] + t1[2] + t2[2])];
    }
    const invI = (A.I[0]! + A.I[4]! + A.I[8]!) / 3 + (B.I[0]! + B.I[4]! + B.I[8]!) / 3;
    if (!(invI > 0)) return;
    const red = 1 / invI;
    const ka = red * wn * wn;
    const ca = 2 * s.damping * red * wn;
    let tx = ka * th[0] - ca * (B.wx - A.wx);
    let ty = ka * th[1] - ca * (B.wy - A.wy);
    let tz = ka * th[2] - ca * (B.wz - A.wz);
    const t = Math.sqrt(tx * tx + ty * ty + tz * tz);
    if (t > s.maxTorque) {
      const scale = s.maxTorque / t;
      tx *= scale;
      ty *= scale;
      tz *= scale;
      entry.clamped = true;
    }
    twist(B, 1, tx * h, ty * h, tz * h);
    twist(A, -1, tx * h, ty * h, tz * h);
  };
  const contacts: Contact[] = [];
  /** `nascentContact`'s pairs of pieces now, and their gaps where the tick's motion takes them (by piece pair). */
  const found: { pieceA: number; pieceB: number; gap: number; closing: number }[] = [];
  const later = new Map<number, number>();
  const poseAhead = newRelPose();
  const attitudeAhead = new Float64Array(9);

  /**
   * A NASCENT PAIR at the start of a tick (`PairPass.regime`): is any pair of its pieces a contact that closes or
   * rests within the tick? From the two vessels' own states, with the velocities they have.
   */
  const nascentContact = (va: Vessel, vb: Vessel, A: ColliderSet, B: ColliderSet, depth: number): boolean => {
    bodyOfHeld(va, bodyA);
    bodyOfHeld(vb, bodyB);
    const ma = bodyA.m;
    const mb = bodyB.m;
    const dx = bodyB.x - bodyA.x - (mb[0]! * bodyB.cx + mb[1]! * bodyB.cy + mb[2]! * bodyB.cz) + (ma[0]! * bodyA.cx + ma[1]! * bodyA.cy + ma[2]! * bodyA.cz);
    const dy = bodyB.y - bodyA.y - (mb[3]! * bodyB.cx + mb[4]! * bodyB.cy + mb[5]! * bodyB.cz) + (ma[3]! * bodyA.cx + ma[4]! * bodyA.cy + ma[5]! * bodyA.cz);
    const dz = bodyB.z - bodyA.z - (mb[6]! * bodyB.cx + mb[7]! * bodyB.cy + mb[8]! * bodyB.cz) + (ma[6]! * bodyA.cx + ma[7]! * bodyA.cy + ma[8]! * bodyA.cz);
    relPoseOf(ma, mb, dx, dy, dz, pose);
    for (let i = 0; i < 9; i++) attitude[i] = ma[i]!;
    const speed = Math.hypot(bodyB.vx - bodyA.vx, bodyB.vy - bodyA.vy, bodyB.vz - bodyA.vz);
    const C = speed + Math.hypot(bodyA.bx, bodyA.by, bodyA.bz) * (A.radius + Math.hypot(bodyA.cx, bodyA.cy, bodyA.cz)) + Math.hypot(bodyB.bx, bodyB.by, bodyB.bz) * (B.radius + Math.hypot(bodyB.cx, bodyB.cy, bodyB.cz));
    // How far apart two pieces may stand and still reach the depth within the tick.
    const reach = C * TICK + SPECULATIVE_MARGIN;
    const limit = Math.max(reach - depth, 0);
    // A pair that opens slower than the tick's forces can turn it is at rest, not parting (`restlessness`).
    const rest = restlessness(va, vb, A, B);
    // Each pair of pieces within reach, with its gap and the speed it closes at along its normal.
    found.length = 0;
    walkPairs(A, B, pose, limit, (hit) => {
      const c = contactOf(A, B, hit, attitude, false);
      found.push({ pieceA: hit.pieceA, pieceB: hit.pieceB, gap: hit.dist, closing: -relVel(c, c.nx, c.ny, c.nz) });
      return limit;
    });
    if (found.length === 0) return false;
    // THE SAME PAIRS WHERE THE TICK'S MOTION TAKES THEM (rigidly, as `advance` sweeps an ordinary pair): the speed at the
    // normal of two pieces that stand in each other is not the speed at which they go deeper when one slides along the
    // other (a ferry that slides off a turning station, her capsule along its core: opening at 0.8 m/s by the normal,
    // 7 mm deeper at every tick). A pair closes at the larger of the two.
    motionOfVessel(va, 0, 0, 0, motionA);
    motionOfVessel(vb, vb.r.x - va.r.x, vb.r.y - va.r.y, vb.r.z - va.r.z, motionB);
    relPoseAt(motionA, motionB, TICK, poseAhead, attitudeAhead);
    later.clear();
    walkPairs(A, B, poseAhead, limit + C * TICK, (hit) => {
      later.set(hit.pieceA * B.pieces.length + hit.pieceB, hit.dist);
      return limit + C * TICK;
    });
    for (const p of found) {
      const ahead = later.get(p.pieceA * B.pieces.length + p.pieceB);
      const closing = ahead === undefined ? p.closing : Math.max(p.closing, (p.gap - ahead) / TICK);
      // Born in each other (deeper than twice the depth, and not come there in this step: `bornIn`): no contact.
      if (bornIn(p.gap, closing, depth)) continue;
      // Parting: not solved.
      if (-closing > rest) continue;
      // Held `depth` inside: a contact when it stands there, or closes the rest within the tick.
      if (p.gap + depth > closing * TICK + SPECULATIVE_MARGIN) continue;
      return true;
    }
    return false;
  };

  const regime = (a: PassMember, b: PassMember, tick: number, nascent?: number): 'free' | 'contact' => {
    atTick(tick);
    const va = a.vessel;
    const vb = b.vessel;
    // Two vessels held on the body do not move against each other.
    if (va.hold !== null && vb.hold !== null) return 'free';
    if (va.parts.length === 0 || vb.parts.length === 0) return 'free';
    const A = collidersOf(va);
    const B = collidersOf(vb);
    // The sweep of the two bounding spheres over the tick (origins on straight lines).
    const px = vb.r.x - va.r.x;
    const py = vb.r.y - va.r.y;
    const pz = vb.r.z - va.r.z;
    const ux = vb.v.x - va.v.x;
    const uy = vb.v.y - va.v.y;
    const uz = vb.v.z - va.v.z;
    const uu = ux * ux + uy * uy + uz * uz;
    let t = uu > 0 ? -(px * ux + py * uy + pz * uz) / uu : 0;
    t = t < 0 ? 0 : t > TICK ? TICK : t;
    const qx = px + ux * t;
    const qy = py + uy * t;
    const qz = pz + uz * t;
    const reach = A.radius + B.radius + SPECULATIVE_MARGIN + SWEEP_SLACK;
    counters.sweeps++;
    if (qx * qx + qy * qy + qz * qz > reach * reach) return 'free';
    if (nascent !== undefined) {
      // A NASCENT PAIR is looked at by pairs of pieces (`PairPass.regime`): its colliders overlap by construction.
      counters.advances++;
      if (!nascentContact(va, vb, A, B, nascent)) return 'free';
      nascents.set(`${va.id}\n${vb.id}`, nascent);
      counters.contactTicks++;
      return 'contact';
    }
    // The colliders themselves, advanced over the tick.
    motionOfVessel(va, 0, 0, 0, motionA);
    motionOfVessel(vb, px, py, pz, motionB);
    counters.advances++;
    if (!advance(A, B, motionA, motionB, TICK, SPECULATIVE_MARGIN, impact)) return 'free';
    counters.contactTicks++;
    return 'contact';
  };

  const record = (a: PassMember, b: PassMember, relSpeed: number): PairImpacts => {
    const key = `${a.vessel.id}\n${b.vessel.id}`;
    let rec = log.get(key);
    if (!rec) {
      rec = { a: a.vessel.id, b: b.vessel.id, relSpeed, hypervelocity: false, impacts: [], impulse: 0 };
      log.set(key, rec);
    }
    return rec;
  };

  /** A contact of the pair from a pair of pieces as a query found it (in A's VES, A's attitude `att`). */
  const contactOf = (A: ColliderSet, B: ColliderSet, h: PairHit, att: Float64Array, touching: boolean): Contact => {
    const R = pose.R;
    const nx = att[0]! * h.nx + att[1]! * h.ny + att[2]! * h.nz;
    const ny = att[3]! * h.nx + att[4]! * h.ny + att[5]! * h.nz;
    const nz = att[6]! * h.nx + att[7]! * h.ny + att[8]! * h.nz;
    // Lever arms: the point on A from A's centre of mass; the point on B from B's (B's centre of mass in A's VES through the pose).
    const ax = h.ax - bodyA.cx;
    const ay = h.ay - bodyA.cy;
    const az = h.az - bodyA.cz;
    const cbx = R[0]! * bodyB.cx + R[1]! * bodyB.cy + R[2]! * bodyB.cz + pose.tx;
    const cby = R[3]! * bodyB.cx + R[4]! * bodyB.cy + R[5]! * bodyB.cz + pose.ty;
    const cbz = R[6]! * bodyB.cx + R[7]! * bodyB.cy + R[8]! * bodyB.cz + pose.tz;
    const bx = h.bx - cbx;
    const by = h.by - cby;
    const bz = h.bz - cbz;
    // The point on B in B's own VES: R^T (p - t).
    const dx = h.bx - pose.tx;
    const dy = h.by - pose.ty;
    const dz = h.bz - pose.tz;
    const c: Contact = {
      partA: A.pieces[h.pieceA]!.part,
      partB: B.pieces[h.pieceB]!.part,
      pieceA: h.pieceA,
      pieceB: h.pieceB,
      nx,
      ny,
      nz,
      rax: att[0]! * ax + att[1]! * ay + att[2]! * az,
      ray: att[3]! * ax + att[4]! * ay + att[5]! * az,
      raz: att[6]! * ax + att[7]! * ay + att[8]! * az,
      rbx: att[0]! * bx + att[1]! * by + att[2]! * bz,
      rby: att[3]! * bx + att[4]! * by + att[5]! * bz,
      rbz: att[6]! * bx + att[7]! * by + att[8]! * bz,
      pa: [h.ax, h.ay, h.az],
      pb: [R[0]! * dx + R[3]! * dy + R[6]! * dz, R[1]! * dx + R[4]! * dy + R[7]! * dz, R[2]! * dx + R[5]! * dy + R[8]! * dz],
      gap: touching ? Math.min(h.dist, 0) : h.dist,
      target: 0,
      kn: 0,
      t1x: 0,
      t1y: 0,
      t1z: 0,
      t2x: 0,
      t2y: 0,
      t2z: 0,
      k1: 0,
      k2: 0,
      ln: 0,
      l1: 0,
      l2: 0,
      closing: 0,
      meet: 0,
      impact: false,
    };
    return c;
  };

  /** Relative velocity of the contact point on B against the one on A, along (dx, dy, dz). */
  const relVel = (c: Contact, dx: number, dy: number, dz: number): number => {
    const a = bodyA;
    const b = bodyB;
    const vx = b.vx + (b.wy * c.rbz - b.wz * c.rby) - a.vx - (a.wy * c.raz - a.wz * c.ray);
    const vy = b.vy + (b.wz * c.rbx - b.wx * c.rbz) - a.vy - (a.wz * c.rax - a.wx * c.raz);
    const vz = b.vz + (b.wx * c.rby - b.wy * c.rbx) - a.vz - (a.wx * c.ray - a.wy * c.rax);
    return vx * dx + vy * dy + vz * dz;
  };
  /** The whole relative speed of the contact point on B against the one on A (the normal and the two tangents of the contact). */
  const meetSpeed = (c: Contact): number => Math.hypot(relVel(c, c.nx, c.ny, c.nz), relVel(c, c.t1x, c.t1y, c.t1z), relVel(c, c.t2x, c.t2y, c.t2z));

  const solve = (a: PassMember, b: PassMember, runA: SubstepRun | null, runB: SubstepRun | null, tick: number, _subStep: number): void => {
    atTick(tick);
    if (runA === null && runB === null) return;
    const key = `${a.vessel.id}\n${b.vessel.id}`;
    if (spent.has(key)) return;
    const A = collidersOf(a.vessel);
    const B = collidersOf(b.vessel);
    if (A.pieces.length === 0 || B.pieces.length === 0) return;
    if (runA !== null) bodyOfRun(runA, bodyA);
    else bodyOfHeld(a.vessel, bodyA);
    if (runB !== null) bodyOfRun(runB, bodyB);
    else bodyOfHeld(b.vessel, bodyB);
    const h = (runA ?? runB)!.h;
    counters.solves++;
    // (A nascent pair is never advanced to a time of impact: its pieces overlap by construction. `PairPass.regime`.)
    const born = nascents.get(key);
    let took = taken.get(key);
    if (took === undefined) {
      took = { a: a.vessel.id, b: b.vessel.id, gap: Infinity, pointA: [0, 0, 0], pointB: [0, 0, 0], load: 0 };
      // (A nascent pair is among the tick's solved pairs from its first contact: one that is only looked at, because
      // one of the two is on the sub-stepped path with another vessel, is not what the cost backstop counts.)
      if (born === undefined) taken.set(key, took);
    }
    // The soft capture of the pair acts first: its force and torque are in the velocities the contacts are solved on,
    // and are handed to the runs with the contacts' impulses (or alone, when nothing touches).
    const soft = softs.get(key);
    if (soft !== undefined) capture(soft, h);
    const handSoft = (): void => {
      if (soft === undefined) return;
      hand(bodyA, runA);
      hand(bodyB, runB);
    };
    // (The pieces of the two port parts do not collide with each other while the capture lasts.)
    const offPorts = (): void => {
      if (soft === undefined) return;
      let n = 0;
      for (const c of contacts) if (!(c.partA === soft.spec.aPort && c.partB === soft.spec.bPort)) contacts[n++] = c;
      contacts.length = n;
    };
    // The pair's origin is A's centre of mass; B's is given relative to it (a difference of two states of one frame).
    const ox = bodyA.x;
    const oy = bodyA.y;
    const oz = bodyA.z;
    motionOfBody(bodyA, ox, oy, oz, motionA);
    motionOfBody(bodyB, ox, oy, oz, motionB);
    const ux = bodyB.vx - bodyA.vx;
    const uy = bodyB.vy - bodyA.vy;
    const uz = bodyB.vz - bodyA.vz;
    const speed = Math.sqrt(ux * ux + uy * uy + uz * uz);
    const wa = Math.hypot(bodyA.bx, bodyA.by, bodyA.bz);
    const wb = Math.hypot(bodyB.bx, bodyB.by, bodyB.bz);
    const C = speed + wa * (A.radius + Math.hypot(bodyA.cx, bodyA.cy, bodyA.cz)) + wb * (B.radius + Math.hypot(bodyB.cx, bodyB.cy, bodyB.cz));
    const fast = born === undefined && C * TICK > cr.speculativeTravelFraction * Math.min(A.thin, B.thin);
    contacts.length = 0;
    if (fast) {
      if (!advance(A, B, motionA, motionB, h, IMPACT_TOLERANCE, impact)) {
        handSoft();
        return;
      }
      // The contact where the first pair of pieces touches, with the lever arms of that instant.
      pose.R.set(impact.pose.R);
      pose.tx = impact.pose.tx;
      pose.ty = impact.pose.ty;
      pose.tz = impact.pose.tz;
      contacts.push(contactOf(A, B, impact.hit, impact.attitudeA, true));
      offPorts();
      if (contacts.length === 0) {
        handSoft();
        return;
      }
    } else {
      // B's VES in A's now: the origins are the centres of mass less the rotated offsets.
      const ma = bodyA.m;
      const mb = bodyB.m;
      const dx = bodyB.x - ox - (mb[0]! * bodyB.cx + mb[1]! * bodyB.cy + mb[2]! * bodyB.cz) + (ma[0]! * bodyA.cx + ma[1]! * bodyA.cy + ma[2]! * bodyA.cz);
      const dy = bodyB.y - oy - (mb[3]! * bodyB.cx + mb[4]! * bodyB.cy + mb[5]! * bodyB.cz) + (ma[3]! * bodyA.cx + ma[4]! * bodyA.cy + ma[5]! * bodyA.cz);
      const dz = bodyB.z - oz - (mb[6]! * bodyB.cx + mb[7]! * bodyB.cy + mb[8]! * bodyB.cz) + (ma[6]! * bodyA.cx + ma[7]! * bodyA.cy + ma[8]! * bodyA.cz);
      relPoseOf(ma, mb, dx, dy, dz, pose);
      for (let i = 0; i < 9; i++) attitude[i] = ma[i]!;
      const reach = C * h + CONTACT_REACH;
      if (C * TICK <= CONTACT_SLOP && runA !== null && runB !== null) {
        // Two FREE vessels that move less than the slop in the whole tick (a pair at rest in free fall, a docking
        // approach): the pieces that can touch in the tick are found ONCE, at the first sub-step that asks, each
        // with its two witness points (fixed in their vessels) and its normal (fixed in A); every sub-step of the
        // tick takes each pair of pieces' gap from the poses it has then. (The distance query is nine tenths of
        // what a pair in contact costs; over a travel of the slop the witness points of curved pieces move by
        // micrometres.) NOT a vessel that lies on one held on the body: under its weight the one contact point of
        // two flat faces must be found again at every sub-step, or it rocks on a point that stands still for a
        // tick and does not come to rest (measured: the capsule on the station body never slept).
        let list = seeds.get(key);
        if (list === undefined) {
          const far = C * TICK + CONTACT_REACH;
          const found: Seed[] = [];
          walkPairs(A, B, pose, far, (hit) => {
            const R = pose.R;
            const ex = hit.bx - pose.tx;
            const ey = hit.by - pose.ty;
            const ez = hit.bz - pose.tz;
            found.push({
              pieceA: hit.pieceA,
              pieceB: hit.pieceB,
              ax: hit.ax,
              ay: hit.ay,
              az: hit.az,
              bx: R[0]! * ex + R[3]! * ey + R[6]! * ez,
              by: R[1]! * ex + R[4]! * ey + R[7]! * ez,
              bz: R[2]! * ex + R[5]! * ey + R[8]! * ez,
              nx: hit.nx,
              ny: hit.ny,
              nz: hit.nz,
            });
            return far;
          });
          list = found;
          seeds.set(key, list);
        }
        const R = pose.R;
        for (const s of list) {
          // B's witness point in A's VES at this sub-step, and the gap along the pair's normal.
          hitOf.pieceA = s.pieceA;
          hitOf.pieceB = s.pieceB;
          hitOf.ax = s.ax;
          hitOf.ay = s.ay;
          hitOf.az = s.az;
          hitOf.bx = R[0]! * s.bx + R[1]! * s.by + R[2]! * s.bz + pose.tx;
          hitOf.by = R[3]! * s.bx + R[4]! * s.by + R[5]! * s.bz + pose.ty;
          hitOf.bz = R[6]! * s.bx + R[7]! * s.by + R[8]! * s.bz + pose.tz;
          hitOf.nx = s.nx;
          hitOf.ny = s.ny;
          hitOf.nz = s.nz;
          hitOf.dist = (hitOf.bx - s.ax) * s.nx + (hitOf.by - s.ay) * s.ny + (hitOf.bz - s.az) * s.nz;
          if (hitOf.dist <= reach) contacts.push(contactOf(A, B, hitOf, attitude, false));
        }
      } else {
        walkPairs(A, B, pose, reach, (hit) => {
          contacts.push(contactOf(A, B, hit, attitude, false));
          return reach;
        });
      }
      if (born !== undefined) {
        // A NASCENT PAIR (`PairPass.regime`): a pair of pieces born in each other is no contact (deeper than twice the
        // depth, and not come there in this step - by the tick, as `regime` judged it: a pair it found come there in the
        // tick before is one here too); every other is held `born` inside - its gap is (gap + depth).
        let n = 0;
        for (const c of contacts) {
          if (bornIn(c.gap, -relVel(c, c.nx, c.ny, c.nz), born)) continue;
          c.gap += born;
          if (c.gap <= reach) contacts[n++] = c;
        }
        contacts.length = n;
      }
      offPorts();
      if (contacts.length === 0) {
        handSoft();
        return;
      }
      if (born !== undefined && !taken.has(key)) taken.set(key, took);
      // The order of the solve: by part index, then by piece (a fixed order).
      contacts.sort((p, q) => p.partA - q.partA || p.partB - q.partB || p.pieceA - q.pieceA || p.pieceB - q.pieceB);
      if (contacts.length > MAX_CONTACTS) {
        // More than the solver takes: the closest stay (ties by the order above).
        const order = contacts.map((c, i) => i).sort((p, q) => contacts[p]!.gap - contacts[q]!.gap || p - q);
        const keep = new Set(order.slice(0, MAX_CONTACTS));
        let n = 0;
        for (let i = 0; i < contacts.length; i++) if (keep.has(i)) contacts[n++] = contacts[i]!;
        contacts.length = n;
      }
    }
    // Prepare: the effective masses, the tangents, what each contact asks of the normal velocity.
    let hyper: Contact | null = null;
    for (const c of contacts) {
      // (What the pair's record keeps of its contacts: the deepest of the tick, of equals the first.)
      if (c.gap < took.gap) {
        took.gap = c.gap;
        took.pointA = c.pa;
        took.pointB = c.pb;
      }
      c.kn = bodyA.invMass + bodyB.invMass + angular(bodyA.I, c.rax, c.ray, c.raz, c.nx, c.ny, c.nz) + angular(bodyB.I, c.rbx, c.rby, c.rbz, c.nx, c.ny, c.nz);
      // Two tangents: the normal crossed with the frame axis it is least along, and the third of the triad.
      const ax = Math.abs(c.nx);
      const ay = Math.abs(c.ny);
      const az = Math.abs(c.nz);
      let ex = 0;
      let ey = 0;
      let ez = 0;
      if (ax <= ay && ax <= az) ex = 1;
      else if (ay <= az) ey = 1;
      else ez = 1;
      let tx = c.ny * ez - c.nz * ey;
      let ty = c.nz * ex - c.nx * ez;
      let tz = c.nx * ey - c.ny * ex;
      const tl = Math.sqrt(tx * tx + ty * ty + tz * tz);
      tx /= tl;
      ty /= tl;
      tz /= tl;
      c.t1x = tx;
      c.t1y = ty;
      c.t1z = tz;
      c.t2x = c.ny * tz - c.nz * ty;
      c.t2y = c.nz * tx - c.nx * tz;
      c.t2z = c.nx * ty - c.ny * tx;
      c.k1 = bodyA.invMass + bodyB.invMass + angular(bodyA.I, c.rax, c.ray, c.raz, c.t1x, c.t1y, c.t1z) + angular(bodyB.I, c.rbx, c.rby, c.rbz, c.t1x, c.t1y, c.t1z);
      c.k2 = bodyA.invMass + bodyB.invMass + angular(bodyA.I, c.rax, c.ray, c.raz, c.t2x, c.t2y, c.t2z) + angular(bodyB.I, c.rbx, c.rby, c.rbz, c.t2x, c.t2y, c.t2z);
      c.closing = -relVel(c, c.nx, c.ny, c.nz);
      c.meet = meetSpeed(c);
      const touches = c.gap <= c.closing * h;
      if (touches && c.closing > cr.restitutionMinSpeed) {
        c.impact = true;
        c.target = cr.restitution * c.closing;
        if (c.closing > cr.hypervelocitySpeed && (hyper === null || c.closing > hyper.closing)) hyper = c;
      } else c.target = c.gap > 0 ? -c.gap / h : 0;
    }
    counters.contacts += contacts.length;
    const noteImpact = (rec: PairImpacts, c: Contact): void => {
      counters.impacts++;
      const had = rec.impacts.find((x) => x.partA === c.partA && x.partB === c.partB);
      if (had) {
        if (c.meet > had.speed) {
          had.speed = c.meet;
          had.pointA = c.pa;
          had.pointB = c.pb;
        }
      } else rec.impacts.push({ partA: c.partA, partB: c.partB, speed: c.meet, pointA: c.pa, pointB: c.pb });
    };
    if (hyper !== null) {
      // No rigid solve at this speed: the impact is recorded and the pair is left to the damage rules.
      spent.add(key);
      const rec = record(a, b, speed);
      rec.hypervelocity = true;
      noteImpact(rec, hyper);
      handSoft();
      return;
    }
    if (!(bodyA.invMass + bodyB.invMass > 0)) return;
    for (let it = 0; it < cr.solverIterations; it++) {
      for (const c of contacts) {
        if (!(c.kn > 0)) continue;
        const vn = relVel(c, c.nx, c.ny, c.nz);
        let ln = c.ln + (c.target - vn) / c.kn;
        if (ln < 0) ln = 0;
        const dn = ln - c.ln;
        c.ln = ln;
        if (dn !== 0) {
          push(bodyB, 1, dn * c.nx, dn * c.ny, dn * c.nz, c.rbx, c.rby, c.rbz);
          push(bodyA, -1, dn * c.nx, dn * c.ny, dn * c.nz, c.rax, c.ray, c.raz);
        }
        const limit = cr.friction * c.ln;
        if (limit > 0 || c.l1 !== 0 || c.l2 !== 0) {
          if (c.k1 > 0) {
            let l1 = c.l1 - relVel(c, c.t1x, c.t1y, c.t1z) / c.k1;
            l1 = l1 > limit ? limit : l1 < -limit ? -limit : l1;
            const d1 = l1 - c.l1;
            c.l1 = l1;
            if (d1 !== 0) {
              push(bodyB, 1, d1 * c.t1x, d1 * c.t1y, d1 * c.t1z, c.rbx, c.rby, c.rbz);
              push(bodyA, -1, d1 * c.t1x, d1 * c.t1y, d1 * c.t1z, c.rax, c.ray, c.raz);
            }
          }
          if (c.k2 > 0) {
            let l2 = c.l2 - relVel(c, c.t2x, c.t2y, c.t2z) / c.k2;
            l2 = l2 > limit ? limit : l2 < -limit ? -limit : l2;
            const d2 = l2 - c.l2;
            c.l2 = l2;
            if (d2 !== 0) {
              push(bodyB, 1, d2 * c.t2x, d2 * c.t2y, d2 * c.t2z, c.rbx, c.rby, c.rbz);
              push(bodyA, -1, d2 * c.t2x, d2 * c.t2y, d2 * c.t2z, c.rax, c.ray, c.raz);
            }
          }
        }
      }
    }
    hand(bodyA, runA);
    hand(bodyB, runB);
    // Positional correction: the deepest penetration beyond the slop is taken out in part by moving the two
    // centres of mass apart along its normal, in proportion to their inverse masses. Positions only: it gives
    // the vessels no velocity (a correction through the velocities would throw them apart).
    // (In a nascent pair only a contact that CARRIES LOAD is corrected: an overlap the two were born with is never
    // pushed out while they part, `PairPass.regime`.)
    let deep: Contact | null = null;
    for (const c of contacts) if (c.gap < -CONTACT_SLOP && (deep === null || c.gap < deep.gap) && (born === undefined || c.ln > 0)) deep = c;
    if (deep !== null) {
      const shift = Math.min(CORRECTION_FRACTION * (-deep.gap - CONTACT_SLOP), CORRECTION_MAX_SPEED * h);
      const total = bodyA.invMass + bodyB.invMass;
      if (runA !== null) {
        const k = (-shift * bodyA.invMass) / total;
        runA.body.rx += k * deep.nx;
        runA.body.ry += k * deep.ny;
        runA.body.rz += k * deep.nz;
      }
      if (runB !== null) {
        const k = (shift * bodyB.invMass) / total;
        runB.body.rx += k * deep.nx;
        runB.body.ry += k * deep.ny;
        runB.body.rz += k * deep.nz;
      }
    }
    let rec: PairImpacts | null = null;
    let sum = 0;
    for (const c of contacts) {
      sum += c.ln;
      if (!c.impact || !(c.ln > 0)) continue;
      rec ??= record(a, b, speed);
      noteImpact(rec, c);
    }
    took.load += sum;
    // A vessel that a vessel held on the body carries is in contact with the body through it: the step's own rule
    // of rest (slow against the ground, not turning, nothing thrusting, for the sleep time) then puts it to sleep
    // where it lies, as it does a vessel that stands on its own probes. A wreck on a pad comes to rest piece by
    // piece, and a pair of held vessels is no pair of the pass any more.
    if (sum > 0 && (runA === null) !== (runB === null)) {
      const run = (runA ?? runB)!;
      const held = runA === null ? bodyA : bodyB;
      run.any = true;
      // ROLLING RESISTANCE of a contact that rests on the held vessel (no impact in it): a torque against the rate
      // at which the carried vessel turns relative to its support, I w / time constant. The one contact point per
      // pair of pieces carries no moment, and a vessel lying on a flat face would rock on it for ever; with it the
      // rocking dies in about the time constant and the vessel comes to rest. (The support is held: the torque's
      // reaction goes into the ground. Between two free vessels there is none.)
      if (!contacts.some((c) => c.impact)) {
        const m = run.body.m;
        const wx = run.body.wx - (m[0]! * held.wx + m[3]! * held.wy + m[6]! * held.wz);
        const wy = run.body.wy - (m[1]! * held.wx + m[4]! * held.wy + m[7]! * held.wz);
        const wz = run.body.wz - (m[2]! * held.wx + m[5]! * held.wy + m[8]! * held.wz);
        const I = run.vessel.mp.i;
        const k = 1 / REST_ROLLING_TIME;
        run.Tx -= k * (I[0] * wx + I[3] * wy + I[4] * wz);
        run.Ty -= k * (I[3] * wx + I[1] * wy + I[5] * wz);
        run.Tz -= k * (I[4] * wx + I[5] * wy + I[2] * wz);
      }
    }
    // The impulse of a tick in which something struck: what the joints are judged by.
    const have = rec ?? log.get(key);
    if (have) have.impulse += sum;
  };

  const take = (a: string, b: string): PairImpacts | null => {
    const key = `${a}\n${b}`;
    const rec = log.get(key);
    if (!rec) return null;
    log.delete(key);
    return rec;
  };

  const soft = (a: string, b: string, tick: number, spec: SoftSpec): void => {
    atTick(tick);
    softs.set(`${a}\n${b}`, { spec, clamped: false });
  };
  const softClamped = (a: string, b: string): boolean => softs.get(`${a}\n${b}`)?.clamped === true;
  const nascent = (a: string, b: string, tick: number, depth: number): void => {
    atTick(tick);
    nascents.set(`${a}\n${b}`, depth);
  };

  const solved = (tick: number): readonly SolvedPair[] => (tick === logTick ? Array.from(taken.values()) : []);

  const forget = (): void => {
    logTick = NaN;
    log.clear();
    spent.clear();
    seeds.clear();
    softs.clear();
    taken.clear();
    nascents.clear();
  };

  const closingPose = newRelPose();
  const closingAtt = new Float64Array(9);
  const closing = (a: PassMember, b: PassMember): number => {
    const va = a.vessel;
    const vb = b.vessel;
    if (va.parts.length === 0 || vb.parts.length === 0) return -Infinity;
    motionOfVessel(va, 0, 0, 0, motionA);
    motionOfVessel(vb, vb.r.x - va.r.x, vb.r.y - va.r.y, vb.r.z - va.r.z, motionB);
    return fastestClosing(collidersOf(va), collidersOf(vb), motionA, motionB, closingPose, closingAtt, SPECULATIVE_MARGIN);
  };

  return { regime, closing, nascent, solve, take, soft, softClamped, solved, forget, counters };
}

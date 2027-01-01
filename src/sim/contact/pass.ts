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
 * THE CONTACT, per sub-step, between the force evaluation and the integration of the vessels of a group:
 *  - a SLOW pair (it travels less than `speculativeTravelFraction` of its thinnest collider per tick) gets up to four
 *    points for every pair of pieces that can close within the sub-step (./manifold.ts). A point that does not touch
 *    within the sub-step only limits the approach to the speed that closes the gap (a speculative contact); one that
 *    touches is an impact when it closes faster than `restitutionMinSpeed` (it leaves with `restitution` times that
 *    speed) and a resting contact otherwise (no approach; penetration beyond the slop is taken out at a bounded speed);
 *  - a FAST pair is advanced to its time of impact inside the sub-step, and gets the points of the pieces that touch
 *    there: what it would only reach later in the sub-step limits nothing;
 *  - THE POINTS OF ALL PAIRS OF THE GROUP ARE SOLVED TOGETHER (./solver.ts: `solverIterations` sweeps, pairs in the
 *    island's order, points in the order of the part indices) on the velocities the sub-step's forces and gravity would
 *    give, and the impulses are handed to the vessels as equal and opposite forces and torques of this sub-step: the
 *    integrator applies them with everything else;
 *  - an impact that closes faster than `hypervelocitySpeed` is not solved: it is recorded, and the pair is
 *    left alone for the rest of the tick (the damage rules remove what it destroys when the tick is over).
 *
 * FRICTION HOLDS POINTS, NOT ONLY SPEEDS: a point that sticks remembers the two material points that met there and is
 * drawn back to them, so a pile on a deck that rolls all day stays where it was put. One that slides takes new ones.
 *
 * WHAT IS KEPT BETWEEN TICKS is state of the island (./memory.ts): it is in the island's bytes and in its state copy, so
 * an island restored in the middle of a contact goes on as the one that was never encoded, and a journal replayed on it
 * solves the same contacts. During a tick the pass also keeps the pieces that can touch in it, when the pair moves less
 * than the slop (their gaps are taken again at each sub-step), the record of the tick's impacts per pair (`take`), from
 * which the island applies the damage rules (./damage.ts) once the vessels of the group have finished their steps, and
 * the pairs it solved with what each carried (`solved`: the island's cost backstop and its rule of rest read it). A
 * PREDICTING ISLAND DOES NOT ASK THE PASS ABOUT TWO VESSELS (the reason is at `pairGroups` of src/sim/island/pairs.ts): contact is the authoritative
 * island's, and reaches a replica as the state of every member that was in it.
 *
 * A vessel that does not move in the step (held on the body) is an immovable body to the pass.
 *
 * WALLS (`Wall`) are met beside the pairs, in the same solve, on a server and on a replica alike.
 */
import { PHYSICS_DT } from '@/core/contracts/defs';
import type { FrameState } from '@/core/contracts/frames';
import type { UniverseRules } from '@/core/contracts/net';
import { mat3 } from '@/core/math/mat';
import type { SubstepRun } from '../dynamics/integrator';
import { beginNear, collidersOf, foundNear, gapOf, newNear, newPairHit, newRelPose, relPoseOf, walkNear, walkPairs, type ColliderSet, type Near, type PairHit, type RelPose } from '../vessel/collide/colliders';
import { beyondAlong, type Piece } from '../vessel/collide/convex';
import type { Vessel } from '../vessel/types';
import { advance, newImpact, newMotion, relPoseAt, seenBound, type Motion } from './advance';
import { addGravity, bodyOfFrame, bodyOfHeld, bodyOfHeldAt, bodyOfRun, hand, newBody, push, shift, twist, type Body } from './body';
import { manifoldOf, newManifold } from './manifold';
import { pairKey, roundPoint, sortedMemory, type HeldPoint, type PairMemory } from './memory';
import { correctRows, prepareRow, relVel, solveRows, weighRows, type Row } from './solver';
import { contactTuning } from './tuning';

/** One impact of a tick between two parts. */
export interface ImpactRecord {
  /** Indices of the two parts in their vessels' part lists at the impact. */
  partA: number;
  partB: number;
  /**
   * THE SPEED THE TWO PARTS MEET AT, m/s: how fast their contact points close along the normal before the solve, at the
   * fastest such impact of the pair of parts in the tick. What they do along the surface is friction's, as on the ground.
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
  /** What the normal impulses of the tick's sub-steps pushed the two vessels apart by, N s: of each sub-step their vector sum (a nose in an engine bell is pressed from all sides, which moves nobody). */
  impulse: number;
}

/**
 * A pair `solve` took in a tick, and what it carried in it (`PairPass.solved`): what the island's cost backstop
 * counts and reads (`weldTouching` of src/sim/island/welds.ts). Made by the step from the state of the tick, like everything the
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
  /** The normal impulse the second vessel had of the first in the last sub-step, N s, frame axes: which of the two rests on the other. */
  press: [number, number, number];
}

export interface PassMember {
  vessel: Vessel;
}

/**
 * WHAT STOPS A VESSEL AND FEELS NOTHING OF IT: a module of a settlement, a door of one that moves, a ship a thousand times its mass. The vessel takes the whole
 * impulse, so the contact needs to know nothing of anybody else, and a replica solves it as the server does. NOTHING OF IT IS
 * KEPT FROM TICK TO TICK (what a replica could not be told of would part the two), unless it is `kept`: a pile on a deck stands on
 * what it stood on, and a replica that begins without that knowledge has found it again in a few ticks.
 */
export interface Wall {
  /** Its name in the record of the tick's impacts, never one a vessel can have. */
  name: string;
  /** In the axes of `at`; the pieces' `part` is the index an impact names (`ImpactRecord.partB`). */
  set: ColliderSet;
  /** Where it is at the start of a sub-step, and how it moves. Null: gone. */
  at(sub: number): FrameState | null;
  /** It is a member, by its own name: what is remembered of a pair from tick to tick is remembered of it. */
  kept?: boolean;
  /** The point (of `part`, in the vessel's VES) that would meet it with the normal n, frame axes, out of the vessel: something else carries the vessel there. */
  spares?(run: SubstepRun, part: number, point: readonly [number, number, number], nx: number, ny: number, nz: number): boolean;
}

/** The vessels of a group in a sub-step: their runs (null: held on the body, or gone), its pairs, as indices of the two members, in the island's order, and what stands beside each. */
export interface PairGroup {
  members: readonly PassMember[];
  runs: readonly (SubstepRun | null)[];
  pairs: readonly (readonly [number, number])[];
  walls?: readonly { member: number; wall: Wall }[];
  /** Where a member that is held on something under way is at a sub-step; null: it is held on the body. */
  rides?: (member: number, subStep: number) => FrameState | null;
  /** As `Wall.spares`, between two members: the point of `member`, by its run, that would meet `other`. */
  spares?: (member: number, other: number, part: number, point: readonly [number, number, number], nx: number, ny: number, nz: number) => boolean;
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
 * Both are handed to the two runs with the contacts' impulses. The pieces of the two port parts, and of other ports
 * of the two, do not collide with each other while the capture lasts. `softClamped` says whether a clamp was reached in the tick.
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

const isPort = (p: Vessel['parts'][number]): boolean => p.def.modules.some((m) => m.type === 'dockingPort');

export interface PairPass {
  /**
   * `nascent`: the two vessels are A NASCENT PAIR BORN OF AN UNDOCK OR A BREAK (a docked link between their ports was let go and
   * they have not been clear of each other since: `IslandImpl.nascentPairs`; a pair born of a separation of one craft's
   * hardware is never asked about, `pairGroups` says why), and the number is the depth D their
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
  /** The contacts of the group's pairs in one sub-step, solved together and handed to the runs. */
  solve(group: PairGroup, tick: number, subStep: number): void;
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
  /** The points at which two vessels, or a vessel and a wall, met in the last sub-step of the tick under way, each with what it carried (`ln`); null: they did not. */
  bearing(a: string, b: string): Bearing | null;
  /**
   * A collision of the two at `speed` is to be told (true), or is the same meeting going on: what grinds, bounces to rest
   * or shifts under a load strikes many times a second, and is told once an interval (the rules'
   * `collisionEventInterval`, or `interval` ticks) unless it strikes harder.
   */
  tells(a: string, b: string, tick: number, speed: number, interval?: number): boolean;
  /** The step of `tick` is over: what is kept of its contacts is the points that carried load at its end. */
  settle(tick: number): void;
  /** What is kept between ticks (state of the island), in a fixed order; and put back. */
  memory(): PairMemory[];
  remember(memory: readonly PairMemory[]): void;
  /**
   * Drop what the pass holds of the tick under way (the impacts, the pairs spent, the pieces found to touch, the
   * soft captures, the pairs solved). It knows a tick by its NUMBER: an island that is
   * put back to a tick it has stepped from before (`Island.restoreState`) is another state at the same number.
   */
  forget(): void;
  /** Counters since the pass was made (not state). */
  readonly counters: { sweeps: number; advances: number; contactTicks: number; solves: number; contacts: number; impacts: number };
}

/** One tick, s: the interval `regime` sweeps (the sub-steps of `solve` take theirs from the run). */
const TICK = PHYSICS_DT;
/** Points of one pair the solver takes (the closest, when more are found). */
const MAX_POINTS = 64;
/** A point found again takes over the friction hold of the nearest remembered one within this of it, and its impulse from as far as the second number, m. */
const SAME_HOLD = 0.02;
const SAME_LOAD = 0.5;
/** What sticks is drawn back to the points it holds by this share of their offset a sub-step, at no more than this speed (m/s); farther apart than this (m) it holds new ones. */
const HOLD_SHARE = 0.2;
const HOLD_SPEED = 0.05;
const HOLD_RANGE = 0.02;
/** What slides on a face rides over what stands no higher than this out of it, m. */
const LIP = 0.02;
/** The pairs of pieces of a slow pair are kept for the rest of the tick as far as this many times what it moves in a tick. */
const LOOK_WIDE = 1.5;
/** Two normals within this of each other (the cosine) are of one face. */
const SAME_FACE = 0.9999;
/** A collision of a pair is told again inside the interval when it is this much faster than the last one told. */
const HARDER = 1.5;
/** How many times the usual sweeps a pile takes in which light bodies carry heavy ones. */
const UNEVEN_SWEEPS = 2;
/**
 * How much faster than its closing speed a third body's blow can make a point of the piece it strikes move, as a
 * multiple of (1 + restitution): the blow gives the struck piece at most (1 + restitution) times the closing speed
 * at the struck point, and the turn an eccentric blow gives a slender piece moves its far end up to three times as
 * fast again (a uniform rod struck square at one end: 1 + 3 (L/2)^2 m / (m L^2 / 12) = 4). A bound of geometry,
 * not a number of the rules (`pairGroups`, the nascent pair beside a blow).
 */
export const BLOW_LEVER = 4;

/**
 * The fastest two vessels' points can move against each other, m/s, from their states: the speed between the
 * centres of mass and each vessel's turn about its own at the reach of its colliders. What `regime` and `solve`
 * bound a pair's travel in a tick by; `pairGroups` judges a third body's blow by it.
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
 * it, or it is one now by this test). LOAD COULD: a held pair that something much heavier drives on through a third may
 * sink for a moment, and past the band it would be dropped - so a nascent pair that a third body's blow reaches is no
 * longer nascent when nothing of it stands deeper than the depth (`pairGroups`), and holds as every ordinary
 * pair does.
 * `gap` < 0 is an overlap, `closing` > 0 a closing speed, m and m/s.
 */
function bornIn(gap: number, closing: number, depth: number): boolean {
  return gap + Math.max(closing, 0) * TICK < -2 * depth;
}

/** `motionBound`'s two bodies (a read of the states; nothing is kept). */
const boundA = newBody();
const boundB = newBody();

/** A point of a pair as the pass follows it through a tick: what is remembered of it, and where it is on the two vessels. */
interface Point extends HeldPoint {
  /** The point on each vessel in its own VES, and the normal in the first's. */
  pax: number;
  pay: number;
  paz: number;
  pbx: number;
  pby: number;
  pbz: number;
  nx: number;
  ny: number;
  nz: number;
}

/** `a` and `b` as they were met: points and normals (from `a` toward `b`) in the axes of `a`, the points of `b` in its own. */
export type Bearing = Pick<PairMemory<Point>, 'a' | 'b' | 'points'>;

interface PairState extends PairMemory<Point> {
  /** Tick the points were last found in, and last solved in. */
  found: number;
  solvedAt: number;
}

const NOWHERE = { pax: 0, pay: 0, paz: 0, pbx: 0, pby: 0, pbz: 0, nx: 0, ny: 1, nz: 0 };

/** What a pair of pieces turns to each other: its points among those found, their normal, and the speed they close at along it. */
interface Face {
  a: Piece;
  b: Piece;
  from: number;
  to: number;
  nx: number;
  ny: number;
  nz: number;
  /** The normal by the face of the other piece (`Manifold`). */
  mx: number;
  my: number;
  mz: number;
  closing: number;
}

/** One point in one sub-step. */
interface Contact extends Row {
  pair: Work;
  point: Point | null;
  partA: number;
  partB: number;
  /** The contact points in the two vessels' VES, and the point between them the impulse acts at. */
  pa: [number, number, number];
  pb: [number, number, number];
  ma: [number, number, number];
  mb: [number, number, number];
  /** Closing speed before the solve; an impact when it touches within the sub-step faster than the restitution speed. */
  closing: number;
  impact: boolean;
}

/** One pair in one sub-step. */
interface Work {
  /** The two by name; `wall`: the second is no vessel (`vb` is null). */
  na: string;
  nb: string;
  va: Vessel;
  vb: Vessel | null;
  wall: Wall | null;
  /** The two members' places in the group (a wall's behind them), their bodies and their colliders. */
  ia: number;
  ib: number;
  A: Body;
  B: Body;
  ca: ColliderSet;
  cb: ColliderSet;
  key: string;
  took: SolvedPair;
  born: number | undefined;
  /** Relative speed of the two centres of mass. */
  speed: number;
  /** The normal impulses of the sub-step: their sum, their vector on the second vessel; and whether one was an impact. */
  sum: number;
  px: number;
  py: number;
  pz: number;
  impact: boolean;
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
    collisionEventInterval,
  } = contactTuning(rules);
  const TOLD_TICKS = Math.round(collisionEventInterval / TICK);
  const counters = { sweeps: 0, advances: 0, contactTicks: 0, solves: 0, contacts: 0, impacts: 0 };
  const motionA = newMotion();
  const motionB = newMotion();
  const pose = newRelPose();
  const impact = newImpact(newPairHit(), newRelPose());
  const attitude = new Float64Array(9);
  let logTick = NaN;
  const log = new Map<string, PairImpacts>();
  const spent = new Set<string>();
  /** What is remembered of each pair that carried load, and its points in the tick under way. */
  const states = new Map<string, PairState>();
  /** The points of each vessel and wall in the tick under way. */
  const passing = new Map<string, PairState>();
  /** Walls that a vessel which hardly moves was found clear of, or spared, in the tick under way: the wall's velocity, and the most its turning adds, m/s. */
  const clear = new Map<string, readonly [number, number, number, number]>();
  const manifold = newManifold();
  /** The bodies of the group in hand, by member; the pairs and the points of its sub-step. */
  const bodies: Body[] = [];
  const grounded: boolean[] = [];
  let works: Work[] = [];
  const rows: Contact[] = [];
  let count = 0;
  /** The soft captures of the tick under way, and whether each reached a clamp in it. */
  const softs = new Map<string, { spec: SoftSpec; clamped: boolean }>();
  /** The pairs solved in the tick under way, with what each carried (`solved`). */
  const taken = new Map<string, SolvedPair>();
  /** The nascent pairs of the tick under way that are on the sub-stepped path, each with its depth (`PairPass.regime`). */
  const nascents = new Map<string, number>();
  /** What the last wide look at each pair found in the tick under way (`Near`). */
  const nears = new Map<string, Near>();
  const nearOf = (key: string): Near => {
    let near = nears.get(key);
    if (near === undefined) nears.set(key, (near = newNear()));
    return near;
  };
  const atTick = (tick: number): void => {
    if (tick === logTick) return;
    logTick = tick;
    log.clear();
    spent.clear();
    softs.clear();
    taken.clear();
    nascents.clear();
    nears.clear();
    passing.clear();
    clear.clear();
  };

  /** The soft capture's force and torque of a sub-step of length `h` on the two bodies (`SoftSpec`). */
  const capture = (entry: { spec: SoftSpec; clamped: boolean }, A: Body, B: Body, h: number): void => {
    const s = entry.spec;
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
  /** `nascentContact`'s pairs of pieces now that their gaps ahead decide. */
  const found: { pieceA: number; pieceB: number; gap: number }[] = [];
  const poseAhead = newRelPose();
  const attitudeAhead = new Float64Array(9);

  /**
   * A NASCENT PAIR at the start of a tick (`PairPass.regime`): is any pair of its pieces a contact that closes or
   * rests within the tick? From the two vessels' own states, with the velocities they have.
   */
  const nascentContact = (va: Vessel, vb: Vessel, A: ColliderSet, B: ColliderSet, depth: number): boolean => {
    motionOfVessel(va, 0, 0, 0, motionA);
    motionOfVessel(vb, vb.r.x - va.r.x, vb.r.y - va.r.y, vb.r.z - va.r.z, motionB);
    relPoseAt(motionA, motionB, 0, pose, attitude);
    const speed = Math.hypot(motionB.vx - motionA.vx, motionB.vy - motionA.vy, motionB.vz - motionA.vz);
    const rb = B.radius + Math.hypot(motionB.cx, motionB.cy, motionB.cz);
    const apart = speed + Math.hypot(motionA.wx, motionA.wy, motionA.wz) * (A.radius + Math.hypot(motionA.cx, motionA.cy, motionA.cz)) + Math.hypot(motionB.wx, motionB.wy, motionB.wz) * rb;
    const C = Math.min(apart, seenBound(motionA, motionB, TICK, rb));
    // How far apart two pieces may stand and still reach the depth within the tick; below zero, how deep in each other they
    // have to be (what lies side by side and hardly moves is not measured).
    const limit = C * TICK + SPECULATIVE_MARGIN - depth;
    // A pair that opens slower than the tick's forces can turn it is at rest, not parting (`restlessness`).
    const rest = restlessness(va, vb, A, B);
    /**
     * A pair of pieces that closes so is a contact: it was not born in the other (deeper than twice the depth, and not come
     * there in this step: `bornIn`), is not parting, and stands at the depth or closes the rest within the tick. (One that
     * is at a closing speed is at every greater one.)
     */
    const meets = (gap: number, closing: number): boolean => !bornIn(gap, closing, depth) && !(-closing > rest) && !(gap + depth > closing * TICK + SPECULATIVE_MARGIN);
    // Each pair of pieces within reach by the speed it closes at along its normal: the first that meets answers it.
    let met = false;
    found.length = 0;
    walkPairs(A, B, pose, limit, (hit) => {
      met = meets(hit.dist, closingAt(motionA, motionB, hit, pose, attitude));
      if (met) return -Infinity;
      if (meets(hit.dist, C)) found.push({ pieceA: hit.pieceA, pieceB: hit.pieceB, gap: hit.dist });
      return limit;
    }, 2 * depth + C * TICK);
    if (met || found.length === 0) return met;
    // THE OTHERS WHERE THE TICK'S MOTION TAKES THEM (rigidly, as `advance` sweeps an ordinary pair): the speed at the
    // normal of two pieces that stand in each other is not the speed at which they go deeper when one slides along the
    // other (a ferry that slides off a turning station, her capsule along its core: opening at 0.8 m/s by the normal,
    // 7 mm deeper at every tick). A pair closes at the larger of the two.
    relPoseAt(motionA, motionB, TICK, poseAhead, attitudeAhead);
    return found.some((p) => meets(p.gap, (p.gap - gapOf(A, B, poseAhead, p.pieceA, p.pieceB)) / TICK));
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
      nascents.set(pairKey(va.id, vb.id), nascent);
      counters.contactTicks++;
      return 'contact';
    }
    // The colliders themselves, advanced over the tick.
    motionOfVessel(va, 0, 0, 0, motionA);
    motionOfVessel(vb, px, py, pz, motionB);
    counters.advances++;
    // (What a look finds is good for the tick: the pieces of a vessel may be others at the next.)
    const near = nearOf(pairKey(va.id, vb.id));
    if (!advance(A, B, motionA, motionB, TICK, SPECULATIVE_MARGIN, impact, near, false)) return 'free';
    counters.contactTicks++;
    return 'contact';
  };

  const record = (w: Work): PairImpacts => {
    let rec = log.get(w.key);
    if (!rec) {
      rec = { a: w.na, b: w.nb, relSpeed: w.speed, hypervelocity: false, impacts: [], impulse: 0 };
      log.set(w.key, rec);
    }
    return rec;
  };

  const stateOf = (a: string, b: string, of = states): PairState => {
    const key = pairKey(a, b);
    let s = of.get(key);
    if (s === undefined) of.set(key, (s = { a, b, points: [], toldTick: -Infinity, toldSpeed: 0, found: NaN, solvedAt: NaN }));
    return s;
  };

  /**
   * WHAT SLIDES OVER A SEAM IS NOT STOPPED BY IT. A deck is many pieces side by side, and what lies on one of them, a
   * millimetre deep, meets the side of the next. But a pair of pieces that lies on two sides of a face the two vessels
   * bear on elsewhere cannot meet while that face holds them: its contact is with that face, not with the side. Looked at
   * where the sideways contact would strike; what stands higher than the face by more than a lip is struck.
   */
  const evenSeams = (faces: readonly Face[], made: Point[], gaps: number[]): void => {
    for (const s of faces) {
      if (!(s.closing > cr.restitutionMinSpeed)) continue;
      let best: Face | null = null;
      for (const f of faces) {
        if (!(f.closing < (best ?? s).closing) || f.nx * s.nx + f.ny * s.ny + f.nz * s.nz > SAME_FACE) continue;
        let gap = Infinity;
        for (let k = f.from; k < f.to; k++) gap = Math.min(gap, gaps[k]!);
        // (Along the face of either: a long piece that lies a hair's breadth aslant reaches far behind the other's.)
        if (Math.max(beyondAlong(s.a, s.b, f.nx, f.ny, f.nz), beyondAlong(s.a, s.b, f.mx, f.my, f.mz)) >= gap - LIP) best = f;
      }
      if (best === null) continue;
      const { nx, ny, nz } = best;
      const R = pose.R;
      for (let k = s.from; k < s.to; k++) {
        const p = made[k]!;
        const x = R[0]! * p.pbx + R[1]! * p.pby + R[2]! * p.pbz + pose.tx - p.pax;
        const y = R[3]! * p.pbx + R[4]! * p.pby + R[5]! * p.pbz + pose.ty - p.pay;
        const z = R[6]! * p.pbx + R[7]! * p.pby + R[8]! * p.pbz + pose.tz - p.paz;
        p.nx = nx;
        p.ny = ny;
        p.nz = nz;
        gaps[k] = x * nx + y * ny + z * nz;
      }
    }
  };

  /**
   * The points at which the pieces of the pair can touch within `far` of each other, in the order of the solve (by part,
   * then by piece), each with what is remembered of the point it was. `wide`: how far the pairs of pieces are kept for the
   * sub-steps that follow (`Near`), when what the pair has does not reach. In A NASCENT PAIR (`PairPass.regime`) a pair of
   * pieces born in each other is no contact (deeper than twice the depth, and not come there in this step - by the tick,
   * as `regime` judged it: a pair it found come there in the tick before is one here too), and one deeper than `deep` is
   * born so at any speed the two have.
   */
  const find = (w: Work, state: PairState, far: number, wide: number, deep: number, att: Float64Array): void => {
    const { ca, cb } = w;
    const R = pose.R;
    const made: Point[] = [];
    const gaps: number[] = [];
    const faces: Face[] = [];
    const add = (hit: PairHit, a: ArrayLike<number>, b: ArrayLike<number>, k: number, nx: number, ny: number, nz: number, gap: number): void => {
      if (gap > far) return;
      const x = b[k]! - pose.tx;
      const y = b[k + 1]! - pose.ty;
      const z = b[k + 2]! - pose.tz;
      gaps.push(gap);
      made.push({
        pieceA: hit.pieceA,
        pieceB: hit.pieceB,
        ln: 0,
        fx: 0,
        fy: 0,
        fz: 0,
        ax: 0,
        ay: 0,
        az: 0,
        bx: 0,
        by: 0,
        bz: 0,
        pax: a[k]!,
        pay: a[k + 1]!,
        paz: a[k + 2]!,
        pbx: R[0]! * x + R[3]! * y + R[6]! * z,
        pby: R[1]! * x + R[4]! * y + R[7]! * z,
        pbz: R[2]! * x + R[5]! * y + R[8]! * z,
        nx,
        ny,
        nz,
      });
    };
    const visit = (hit: PairHit, moved: Piece): number => {
      if (w.born !== undefined && bornIn(hit.dist, closingAt(motionA, motionB, hit, pose, att), w.born)) return far;
      const a = ca.pieces[hit.pieceA]!;
      manifoldOf(a, moved, hit, far, manifold);
      const from = made.length;
      for (let k = 0; k < manifold.count; k++) add(hit, manifold.a, manifold.b, 3 * k, manifold.nx, manifold.ny, manifold.nz, manifold.gap[k]!);
      if (w.born !== undefined || made.length === from) return far;
      const { nx, ny, nz, mx, my, mz } = manifold;
      const face = { a, b: moved, from, to: made.length, nx, ny, nz, mx, my, mz };
      faces.push({ ...face, closing: closingAt(motionA, motionB, { ...hit, nx, ny, nz }, pose, att) });
      return far;
    };
    const near = nearOf(w.key);
    if (!walkNear(near, ca, cb, pose, far, visit, deep)) {
      if (wide > far) {
        beginNear(near, ca, cb, pose, wide);
        walkPairs(ca, cb, pose, wide, (hit, moved) => {
          foundNear(near, hit);
          if (hit.dist <= far) visit(hit, moved);
          return wide;
        }, deep);
      } else walkPairs(ca, cb, pose, far, visit, deep);
    }
    evenSeams(faces, made, gaps);
    let order = made.map((_, i) => i);
    if (order.length > MAX_POINTS) order = order.sort((p, q) => gaps[p]! - gaps[q]! || p - q).slice(0, MAX_POINTS);
    order.sort((p, q) => {
      const x = made[p]!;
      const y = made[q]!;
      return ca.pieces[x.pieceA]!.part - ca.pieces[y.pieceA]!.part || cb.pieces[x.pieceB]!.part - cb.pieces[y.pieceB]!.part || x.pieceA - y.pieceA || x.pieceB - y.pieceB || p - q;
    });
    const had = state.points;
    state.points = order.map((i) => made[i]!);
    for (const p of state.points) {
      // The point between the two faces, on each vessel: what the friction holds together.
      const qx = R[0]! * p.pbx + R[1]! * p.pby + R[2]! * p.pbz + pose.tx;
      const qy = R[3]! * p.pbx + R[4]! * p.pby + R[5]! * p.pbz + pose.ty;
      const qz = R[6]! * p.pbx + R[7]! * p.pby + R[8]! * p.pbz + pose.tz;
      p.ax = 0.5 * (p.pax + qx);
      p.ay = 0.5 * (p.pay + qy);
      p.az = 0.5 * (p.paz + qz);
      const x = p.ax - pose.tx;
      const y = p.ay - pose.ty;
      const z = p.az - pose.tz;
      p.bx = R[0]! * x + R[3]! * y + R[6]! * z;
      p.by = R[1]! * x + R[4]! * y + R[7]! * z;
      p.bz = R[2]! * x + R[5]! * y + R[8]! * z;
      let near = -1;
      let d = SAME_LOAD * SAME_LOAD;
      for (let i = 0; i < had.length; i++) {
        const o = had[i]!;
        if (o.pieceA !== p.pieceA || o.pieceB !== p.pieceB || !(o.ln > 0)) continue;
        const e = (o.ax - p.ax) * (o.ax - p.ax) + (o.ay - p.ay) * (o.ay - p.ay) + (o.az - p.az) * (o.az - p.az);
        if (e < d) {
          d = e;
          near = i;
        }
      }
      if (near < 0) continue;
      const o = had[near]!;
      p.ln = o.ln;
      p.fx = o.fx;
      p.fy = o.fy;
      p.fz = o.fz;
      if (d <= SAME_HOLD * SAME_HOLD) {
        p.ax = o.ax;
        p.ay = o.ay;
        p.az = o.az;
        p.bx = o.bx;
        p.by = o.by;
        p.bz = o.bz;
      }
      // (Each remembered point is given on once.)
      had.splice(near, 1);
    }
    state.found = logTick;
  };

  const newContact = (w: Work): Contact => ({
    pair: w,
    point: null,
    a: w.A,
    b: w.B,
    partA: 0,
    partB: 0,
    pa: [0, 0, 0],
    pb: [0, 0, 0],
    ma: [0, 0, 0],
    mb: [0, 0, 0],
    nx: 0,
    ny: 0,
    nz: 0,
    t1x: 0,
    t1y: 0,
    t1z: 0,
    t2x: 0,
    t2y: 0,
    t2z: 0,
    rax: 0,
    ray: 0,
    raz: 0,
    rbx: 0,
    rby: 0,
    rbz: 0,
    gap: 0,
    target: 0,
    s1: 0,
    s2: 0,
    kn: 0,
    k1: 0,
    k2: 0,
    ln: 0,
    l1: 0,
    l2: 0,
    lp: 0,
    loadOnly: false,
    closing: 0,
    impact: false,
  });

  /**
   * A row for a point of the pair, the next of `rows` (it is taken by raising `count`): the two material points (each in its
   * own VES) and the normal (in A's) under the pose in hand, A's attitude in `att`. Both impulses act at the point half way
   * between the two, so what the pair exchanges carries no moment of its own.
   */
  const rowAt = (w: Work, pieceA: number, pieceB: number, ax: number, ay: number, az: number, bx: number, by: number, bz: number, nx: number, ny: number, nz: number, att: Float64Array): Contact => {
    const c = (rows[count] ??= newContact(w));
    const { A, B } = w;
    const R = pose.R;
    c.pair = w;
    c.point = null;
    c.a = A;
    c.b = B;
    c.partA = w.ca.pieces[pieceA]!.part;
    c.partB = w.cb.pieces[pieceB]!.part;
    c.pa[0] = ax;
    c.pa[1] = ay;
    c.pa[2] = az;
    c.pb[0] = bx;
    c.pb[1] = by;
    c.pb[2] = bz;
    const qx = R[0]! * bx + R[1]! * by + R[2]! * bz + pose.tx;
    const qy = R[3]! * bx + R[4]! * by + R[5]! * bz + pose.ty;
    const qz = R[6]! * bx + R[7]! * by + R[8]! * bz + pose.tz;
    c.gap = (qx - ax) * nx + (qy - ay) * ny + (qz - az) * nz;
    const mx = 0.5 * (ax + qx);
    const my = 0.5 * (ay + qy);
    const mz = 0.5 * (az + qz);
    c.ma[0] = mx;
    c.ma[1] = my;
    c.ma[2] = mz;
    const dx = mx - pose.tx;
    const dy = my - pose.ty;
    const dz = mz - pose.tz;
    c.mb[0] = R[0]! * dx + R[3]! * dy + R[6]! * dz;
    c.mb[1] = R[1]! * dx + R[4]! * dy + R[7]! * dz;
    c.mb[2] = R[2]! * dx + R[5]! * dy + R[8]! * dz;
    c.nx = att[0]! * nx + att[1]! * ny + att[2]! * nz;
    c.ny = att[3]! * nx + att[4]! * ny + att[5]! * nz;
    c.nz = att[6]! * nx + att[7]! * ny + att[8]! * nz;
    // Lever arms, from A's centre of mass and from B's (in A's VES through the pose).
    const ux = mx - A.cx;
    const uy = my - A.cy;
    const uz = mz - A.cz;
    c.rax = att[0]! * ux + att[1]! * uy + att[2]! * uz;
    c.ray = att[3]! * ux + att[4]! * uy + att[5]! * uz;
    c.raz = att[6]! * ux + att[7]! * uy + att[8]! * uz;
    const wx = mx - (R[0]! * B.cx + R[1]! * B.cy + R[2]! * B.cz + pose.tx);
    const wy = my - (R[3]! * B.cx + R[4]! * B.cy + R[5]! * B.cz + pose.ty);
    const wz = mz - (R[6]! * B.cx + R[7]! * B.cy + R[8]! * B.cz + pose.tz);
    c.rbx = att[0]! * wx + att[1]! * wy + att[2]! * wz;
    c.rby = att[3]! * wx + att[4]! * wy + att[5]! * wz;
    c.rbz = att[6]! * wx + att[7]! * wy + att[8]! * wz;
    c.s1 = c.s2 = c.ln = c.l1 = c.l2 = 0;
    c.loadOnly = w.born !== undefined;
    c.impact = false;
    return c;
  };

  /** What a row begins the solve with from its point: the impulse it carried, and the way back to what its friction holds. */
  const warm = (c: Contact, p: Point, att: Float64Array, h: number): void => {
    c.point = p;
    if (!(p.ln > 0)) return;
    const { t1x, t1y, t1z, t2x, t2y, t2z } = c;
    c.ln = p.ln;
    let x = att[0]! * p.fx + att[1]! * p.fy + att[2]! * p.fz;
    let y = att[3]! * p.fx + att[4]! * p.fy + att[5]! * p.fz;
    let z = att[6]! * p.fx + att[7]! * p.fy + att[8]! * p.fz;
    c.l1 = x * t1x + y * t1y + z * t1z;
    c.l2 = x * t2x + y * t2y + z * t2z;
    // (In free fall nothing pulls what rests out of its place, and a hold would only set the two swinging.)
    if ((c.a.run ?? c.b.run)!.pair) return;
    const R = pose.R;
    const ex = R[0]! * p.bx + R[1]! * p.by + R[2]! * p.bz + pose.tx - p.ax;
    const ey = R[3]! * p.bx + R[4]! * p.by + R[5]! * p.bz + pose.ty - p.ay;
    const ez = R[6]! * p.bx + R[7]! * p.by + R[8]! * p.bz + pose.tz - p.az;
    x = att[0]! * ex + att[1]! * ey + att[2]! * ez;
    y = att[3]! * ex + att[4]! * ey + att[5]! * ez;
    z = att[6]! * ex + att[7]! * ey + att[8]! * ez;
    const e1 = x * t1x + y * t1y + z * t1z;
    const e2 = x * t2x + y * t2y + z * t2z;
    const e = Math.sqrt(e1 * e1 + e2 * e2);
    if (e > HOLD_RANGE) {
      holdHere(c, p);
      return;
    }
    const k = e > 0 ? -Math.min((HOLD_SHARE * e) / h, HOLD_SPEED) / e : 0;
    c.s1 = k * e1;
    c.s2 = k * e2;
  };
  const holdHere = (c: Contact, p: Point): void => {
    [p.ax, p.ay, p.az] = c.ma;
    [p.bx, p.by, p.bz] = c.mb;
  };

  /** The most that a body's turning moves a point of it, m/s. */
  const turning = (b: Body, c: ColliderSet): number => Math.hypot(b.bx, b.by, b.bz) * (c.radius + Math.hypot(b.cx, b.cy, b.cz));

  /** The rows of one pair in a sub-step of length `h`. */
  const gather = (w: Work, tick: number, h: number, spares: PairGroup['spares']): void => {
    const { A, B, ca, cb, born } = w;
    const from = count;
    // The pair's origin is A's centre of mass; B's is given relative to it (a difference of two states of one frame).
    motionOfBody(A, A.x, A.y, A.z, motionA);
    motionOfBody(B, A.x, A.y, A.z, motionB);
    const ux = B.vx - A.vx;
    const uy = B.vy - A.vy;
    const uz = B.vz - A.vz;
    const dx = B.x - A.x;
    const dy = B.y - A.y;
    const dz = B.z - A.z;
    const rb = cb.radius + Math.hypot(B.cx, B.cy, B.cz);
    // How fast a point of one can move against the other: by the two motions apart, or by B's as it is seen from A,
    // whichever says less (a craft that stands 150 m from the middle of a deck turns with it).
    const apart = w.speed + Math.hypot(A.bx, A.by, A.bz) * (ca.radius + Math.hypot(A.cx, A.cy, A.cz)) + Math.hypot(B.bx, B.by, B.bz) * rb;
    const seen = Math.hypot(ux - (A.wy * dz - A.wz * dy), uy - (A.wz * dx - A.wx * dz), uz - (A.wx * dy - A.wy * dx)) + Math.hypot(B.wx - A.wx, B.wy - A.wy, B.wz - A.wz) * rb;
    const C = Math.min(apart, seen);
    // (A nascent pair is never advanced to a time of impact: its pieces overlap by construction. `PairPass.regime`.)
    const fast = born === undefined && C * TICK > cr.speculativeTravelFraction * Math.min(ca.thin, cb.thin);
    const soft = softs.get(w.key);
    // (The pieces of the two port parts do not collide with each other while the capture lasts; nor do those of two other ports,
    // which a craft that comes into a corner brings face to face at the same time.)
    const off = (c: Contact): boolean => soft !== undefined && w.vb !== null && isPort(w.va.parts[c.partA]!) && isPort(w.vb.parts[c.partB]!);
    const state = stateOf(w.na, w.nb, w.wall === null || w.wall.kept === true ? states : passing);
    const reach = fast ? CONTACT_REACH : C * h + CONTACT_REACH;
    let att: Float64Array = attitude;
    relPoseAt(motionA, motionB, 0, pose, att);
    let short = 0;
    let still = false;
    if (fast) {
      // Looked at at the instant the first of its pieces touch, with the lever arms they have then.
      if (!advance(ca, cb, motionA, motionB, h, IMPACT_TOLERANCE, impact, nearOf(w.key))) return;
      att = impact.attitudeA;
      relPoseAt(motionA, motionB, impact.t, pose, att);
      find(w, state, reach, 0, Infinity, att);
      // (What was found where a fast pair touches is not where it is at the next sub-step.)
      state.found = NaN;
      // (The advance stops a tolerance short of the touch.)
      if (impact.t > 0) short = Math.max(impact.hit.dist, 0);
    } else {
      // A pair that moves less than the slop in the whole tick has its points found once in it, and each sub-step takes
      // their gaps from the poses it has then: finding them is most of what a pair costs.
      still = C * TICK <= CONTACT_SLOP;
      if (!still || state.found !== tick) find(w, state, still ? C * TICK + CONTACT_REACH : reach, still ? 0 : LOOK_WIDE * C * TICK + CONTACT_REACH, born === undefined ? Infinity : 2 * born + apart * TICK, att);
    }
    state.solvedAt = tick;
    let spared = 0;
    for (const p of state.points) {
      const c = rowAt(w, p.pieceA, p.pieceB, p.pax, p.pay, p.paz, p.pbx, p.pby, p.pbz, p.nx, p.ny, p.nz, att);
      c.gap -= short;
      // (A nascent pair is held `born` inside: its gap is (gap + depth).)
      if (born !== undefined) c.gap += born;
      const spare =
        w.wall !== null
          ? w.wall.spares?.(A.run!, c.partA, c.pa, c.nx, c.ny, c.nz) === true
          : spares !== undefined && (spares(w.ia, w.ib, c.partA, c.pa, c.nx, c.ny, c.nz) || spares(w.ib, w.ia, c.partB, c.pb, -c.nx, -c.ny, -c.nz));
      if (spare) spared++;
      if (c.gap > reach || off(c) || spare) {
        p.ln = p.fx = p.fy = p.fz = 0;
        continue;
      }
      prepareRow(c);
      warm(c, p, att, h);
      count++;
    }
    if (w.wall !== null && still && spared === state.points.length) clear.set(w.key, [B.vx, B.vy, B.vz, turning(B, cb)]);
    if (count === from) return;
    // (A nascent pair is among the tick's solved pairs from its first contact: one that is only looked at, because
    // one of the two is on the sub-stepped path with another vessel, is not what the cost backstop counts.)
    const took = w.took;
    if (born !== undefined && !taken.has(w.key)) taken.set(w.key, took);
    // What each point asks of the normal velocity.
    let hyper: Contact | null = null;
    for (let i = from; i < count; i++) {
      const c = rows[i]!;
      // (What the pair's record keeps of its contacts: the deepest of the tick, of equals the first.)
      if (c.gap < took.gap) {
        took.gap = c.gap;
        took.pointA = [...c.pa];
        took.pointB = [...c.pb];
      }
      c.closing = -relVel(c, c.nx, c.ny, c.nz);
      if (c.gap <= c.closing * h && c.closing > cr.restitutionMinSpeed) {
        c.impact = true;
        c.target = cr.restitution * c.closing;
        if (c.closing > cr.hypervelocitySpeed && (hyper === null || c.closing > hyper.closing)) hyper = c;
      } else c.target = c.gap > 0 ? -c.gap / h : 0;
    }
    if (hyper === null) return;
    // No rigid solve at this speed: the impact is recorded and the pair is left to the damage rules.
    spent.add(w.key);
    const rec = record(w);
    rec.hypervelocity = true;
    noteImpact(rec, hyper);
    count = from;
  };

  const noteImpact = (rec: PairImpacts, c: Contact): void => {
    counters.impacts++;
    const had = rec.impacts.find((x) => x.partA === c.partA && x.partB === c.partB);
    if (had === undefined) rec.impacts.push({ partA: c.partA, partB: c.partB, speed: c.closing, pointA: [...c.pa], pointB: [...c.pb] });
    else if (c.closing > had.speed) {
      had.speed = c.closing;
      had.pointA = [...c.pa];
      had.pointB = [...c.pb];
    }
  };

  const solve = (group: PairGroup, tick: number, subStep: number): void => {
    atTick(tick);
    const { members, runs, pairs, walls } = group;
    let lead: SubstepRun | null = null;
    for (const run of runs) lead ??= run;
    if (lead === null) return;
    const h = lead.h;
    for (let k = 0; k < members.length; k++) {
      const body = (bodies[k] ??= newBody());
      const run = runs[k]!;
      const v = members[k]!.vessel;
      grounded[k] = run === null || run.any;
      const rides = run === null && v.hold !== null ? (group.rides?.(k, subStep) ?? null) : null;
      if (run !== null) bodyOfRun(run, body);
      else if (rides !== null) bodyOfFrame(rides, h, body);
      else if (v.hold !== null) bodyOfHeldAt(v, lead.env.spin, (lead.count - subStep) * h, h, body);
      else bodyOfHeld(v, body);
    }
    works = [];
    count = 0;
    for (const [ia, ib] of pairs) {
      const a = members[ia]!;
      const b = members[ib]!;
      if (runs[ia] === null && runs[ib] === null) continue;
      const key = pairKey(a.vessel.id, b.vessel.id);
      if (spent.has(key)) continue;
      const ca = collidersOf(a.vessel);
      const cb = collidersOf(b.vessel);
      if (ca.pieces.length === 0 || cb.pieces.length === 0) continue;
      counters.solves++;
      const born = nascents.get(key);
      let took = taken.get(key);
      if (took === undefined) {
        took = { a: a.vessel.id, b: b.vessel.id, gap: Infinity, pointA: [0, 0, 0], pointB: [0, 0, 0], load: 0, press: [0, 0, 0] };
        if (born === undefined) taken.set(key, took);
      }
      const A = bodies[ia]!;
      const B = bodies[ib]!;
      // The soft captures act first: their forces and torques are in the velocities the contacts are solved on.
      const soft = softs.get(key);
      if (soft !== undefined) capture(soft, A, B, h);
      works.push({ na: a.vessel.id, nb: b.vessel.id, va: a.vessel, vb: b.vessel, wall: null, ia, ib, A, B, ca, cb, key, took, born, speed: 0, sum: 0, px: 0, py: 0, pz: 0, impact: false });
    }
    let ib = members.length;
    for (const { member: ia, wall } of walls ?? []) {
      const v = members[ia]!.vessel;
      const key = pairKey(v.id, wall.name);
      const ca = collidersOf(v);
      const A = bodies[ia]!;
      // (What has nothing to do with it in one sub-step of a tick in which it hardly moves has nothing in the others.)
      const off = clear.get(key);
      if (off !== undefined && (Math.hypot(off[0] - A.vx, off[1] - A.vy, off[2] - A.vz) + turning(A, ca) + off[3]) * TICK <= CONTACT_SLOP) continue;
      const at = runs[ia] === null || spent.has(key) ? null : wall.at(subStep);
      if (at === null || ca.pieces.length === 0 || wall.set.pieces.length === 0) continue;
      counters.solves++;
      const B = (bodies[ib] ??= newBody());
      bodyOfFrame(at, h, B);
      grounded[ib] = true;
      const took: SolvedPair = { a: v.id, b: wall.name, gap: Infinity, pointA: [0, 0, 0], pointB: [0, 0, 0], load: 0, press: [0, 0, 0] };
      works.push({ na: v.id, nb: wall.name, va: v, vb: null, wall, ia, ib, A, B, ca, cb: wall.set, key, took, born: undefined, speed: 0, sum: 0, px: 0, py: 0, pz: 0, impact: false });
      ib++;
    }
    for (const w of works) {
      w.speed = Math.hypot(w.B.vx - w.A.vx, w.B.vy - w.A.vy, w.B.vz - w.A.vz);
      gather(w, tick, h, group.spares);
    }
    // (In free fall nothing lies on anything, and two alone have nothing between them.)
    const uneven = works.length > 1 && pairs.length > 0 && !lead.pair && weighRows(rows, count);
    counters.contacts += uneven ? UNEVEN_SWEEPS * count : count;
    for (let k = 0; k < members.length; k++) addGravity(bodies[k]!, subStep);
    solveRows(rows, count, uneven ? UNEVEN_SWEEPS * cr.solverIterations : cr.solverIterations, cr.friction);
    for (let k = 0; k < members.length; k++) hand(bodies[k]!);
    // Positional correction: penetration beyond the slop is taken out in part by moving the bodies apart.
    // (In a nascent pair only a contact that CARRIES LOAD is corrected: an overlap the two were born with is never
    // pushed out while they part, `PairPass.regime`.)
    correctRows(rows, count, h, CONTACT_SLOP, CORRECTION_FRACTION, CORRECTION_MAX_SPEED);
    for (let k = 0; k < members.length; k++) if (runs[k]) shift(bodies[k]!, collidersOf(members[k]!.vessel).radius, CORRECTION_MAX_SPEED);
    for (let i = 0; i < count; i++) {
      const c = rows[i]!;
      const w = c.pair;
      w.sum += c.ln;
      w.px += c.ln * c.nx;
      w.py += c.ln * c.ny;
      w.pz += c.ln * c.nz;
      if (c.impact) {
        w.impact = true;
        if (c.ln > 0) noteImpact(record(w), c);
      }
      const p = c.point;
      if (p === null) continue;
      const m = c.a.m;
      const x = c.l1 * c.t1x + c.l2 * c.t2x;
      const y = c.l1 * c.t1y + c.l2 * c.t2y;
      const z = c.l1 * c.t1z + c.l2 * c.t2z;
      p.ln = c.ln;
      p.fx = m[0]! * x + m[3]! * y + m[6]! * z;
      p.fy = m[1]! * x + m[4]! * y + m[7]! * z;
      p.fz = m[2]! * x + m[5]! * y + m[8]! * z;
      // What slides, or carries nothing, holds no point: it takes the one it is at.
      const limit = cr.friction * c.ln * (1 - 1e-9);
      if (c.l1 * c.l1 + c.l2 * c.l2 >= limit * limit) holdHere(c, p);
    }
    for (const w of works) {
      w.took.load += w.sum;
      w.took.press = [w.px, w.py, w.pz];
      // The impulse of a tick in which something struck: what the joints are judged by.
      const rec = log.get(w.key);
      if (rec !== undefined) rec.impulse += Math.sqrt(w.px * w.px + w.py * w.py + w.pz * w.pz);
      if (w.sum > 0 && !w.impact) rollingResistance(w);
    }
    // WHAT RESTS ON WHAT STANDS IS ON THE GROUND: a vessel that is carried by one held on the body or standing on its own
    // probes, through any number of others, is in contact with the body, and the step's rule of rest reads it so.
    for (let grew = true; grew; ) {
      grew = false;
      for (const w of works) {
        if (!(w.sum > 0) || grounded[w.ia] === grounded[w.ib]) continue;
        grounded[w.ia] = grounded[w.ib] = grew = true;
      }
    }
    for (let k = 0; k < members.length; k++) if (runs[k] && grounded[k]) runs[k]!.any = true;
  };

  /**
   * ROLLING RESISTANCE of a contact that rests: a torque against the rate at which the two turn relative to each other,
   * I w / time constant. What is round, or stands on an edge, would roll and rock for ever; with it the motion dies in
   * about the time constant. (On a held support the torque's reaction goes into the ground; between two free vessels it is
   * equal and opposite, and in free fall, where nothing rests, there is none.)
   */
  const rollingResistance = (w: Work): void => {
    const { A, B } = w;
    const k = 1 / REST_ROLLING_TIME;
    if (A.run !== null && B.run !== null) {
      if (A.run.pair || B.run.pair) return;
      const p = A.run.vessel.mp.inv;
      const q = B.run.vessel.mp.inv;
      const inv = (p[0] + p[1] + p[2] + q[0] + q[1] + q[2]) / 3;
      if (!(inv > 0)) return;
      const T = k / inv;
      const x = T * (B.wx - A.wx);
      const y = T * (B.wy - A.wy);
      const z = T * (B.wz - A.wz);
      for (const [b, s] of [[A, 1], [B, -1]] as const) {
        const m = b.m;
        const run = b.run!;
        run.Tx += s * (m[0]! * x + m[3]! * y + m[6]! * z);
        run.Ty += s * (m[1]! * x + m[4]! * y + m[7]! * z);
        run.Tz += s * (m[2]! * x + m[5]! * y + m[8]! * z);
      }
      return;
    }
    const run = (A.run ?? B.run)!;
    const held = A.run === null ? A : B;
    const m = run.body.m;
    const wx = run.body.wx - (m[0]! * held.wx + m[3]! * held.wy + m[6]! * held.wz);
    const wy = run.body.wy - (m[1]! * held.wx + m[4]! * held.wy + m[7]! * held.wz);
    const wz = run.body.wz - (m[2]! * held.wx + m[5]! * held.wy + m[8]! * held.wz);
    const I = run.vessel.mp.i;
    run.Tx -= k * (I[0] * wx + I[3] * wy + I[4] * wz);
    run.Ty -= k * (I[3] * wx + I[1] * wy + I[5] * wz);
    run.Tz -= k * (I[4] * wx + I[5] * wy + I[2] * wz);
  };

  const take = (a: string, b: string): PairImpacts | null => {
    const key = pairKey(a, b);
    const rec = log.get(key);
    if (!rec) return null;
    log.delete(key);
    return rec;
  };

  const soft = (a: string, b: string, tick: number, spec: SoftSpec): void => {
    atTick(tick);
    softs.set(pairKey(a, b), { spec, clamped: false });
  };
  const softClamped = (a: string, b: string): boolean => softs.get(pairKey(a, b))?.clamped === true;
  const nascent = (a: string, b: string, tick: number, depth: number): void => {
    atTick(tick);
    nascents.set(pairKey(a, b), depth);
  };

  const tells = (a: string, b: string, tick: number, speed: number, interval = TOLD_TICKS): boolean => {
    const state = stateOf(a, b);
    if (tick - state.toldTick < interval && !(speed > HARDER * state.toldSpeed)) return false;
    state.toldTick = tick;
    state.toldSpeed = Math.fround(speed);
    return true;
  };
  const settle = (tick: number): void => {
    for (const [key, s] of states) {
      let n = 0;
      if (s.solvedAt === tick) for (const p of s.points) if (p.ln > 0) s.points[n++] = p;
      s.points.length = n;
      for (const p of s.points) roundPoint(p);
      s.found = NaN;
      if (n === 0 && !(tick - s.toldTick < TOLD_TICKS)) states.delete(key);
    }
  };
  const remember = (memory: readonly PairMemory[]): void => {
    states.clear();
    for (const m of memory) states.set(pairKey(m.a, m.b), { ...m, points: m.points.map((p) => ({ ...p, ...NOWHERE })), found: NaN, solvedAt: NaN });
  };

  const solved = (tick: number): readonly SolvedPair[] => (tick === logTick ? Array.from(taken.values()) : []);

  const bearing = (a: string, b: string): Bearing | null => {
    const s = passing.get(pairKey(a, b)) ?? states.get(pairKey(a, b)) ?? states.get(pairKey(b, a));
    return s !== undefined && s.solvedAt === logTick ? s : null;
  };

  const forget = (): void => {
    logTick = NaN;
    passing.clear();
    clear.clear();
    log.clear();
    spent.clear();
    softs.clear();
    taken.clear();
    nascents.clear();
    nears.clear();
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

  return { regime, closing, nascent, solve, take, soft, softClamped, solved, bearing, tells, settle, memory: () => sortedMemory(states.values()), remember, forget, counters };
}

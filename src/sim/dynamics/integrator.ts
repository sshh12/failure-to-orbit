/**
 * The fixed-step vessel integrator (sim-design 4.2):
 *
 *   1. delayed stage actions; controls -> SAS -> actuator commands; engine spool, gimbal servo, RCS
 *   2. mass properties
 *   3. RK4 on the CoM with gravity + thrust + aerodynamics (thrust and attitude held, aero
 *      re-evaluated at every stage)
 *   4. attitude with the semi-implicit rigid-body update
 *   5. instead of 3-4, when any probe is within 5 m of ground or water: 4 sub-steps of semi-implicit
 *      Euler with all forces plus penalty contact and buoyancy
 *   6. propellant consumption and flame-out (inside the engine update)
 *   7. thermal step, g-load and dose, failure checks, sleep detection
 *
 * `env` describes the world at the START of the step (env.ut). Every vessel in the physics bubble is
 * stepped with this function; debris gets NEUTRAL_CONTROLS.
 */
import type { ControlInputs } from '@/core/contracts/controls';
import type { SurfaceDef } from '@/core/contracts/defs';
import type { SimEvent } from '@/core/contracts/sim';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { FrameState } from '@/core/contracts/frames';
import type { VesselEnvironment } from '@/core/contracts/simInternal';
import { SUPPORT_RULES, type SupportRules } from '@/core/contracts/support';
import { mat3 } from '@/core/math/mat';
import { quat, type Quat } from '@/core/math/quat';
import { G0 } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { AIR_DAMPING, AIR_FORCE, AIR_TORQUE, type AirMotion } from '../air/airframe';
import { airOnVessel, heightFelt } from '../air/vesselAir';
import { applyActuators, computeAuthority } from '../control/allocation';
import { sasOut, sasUpdate } from '../control/sas';
import { carryLoads } from '../modules/latch';
import { sound } from '../vessel/leaves';
import { computeMassProps, keepMassProps } from '../vessel/massProps';
import { hangRuns, leversWake, modulesAfloat, modulesIdle, modulesMoving, moduleStep, pushModules, pushRuns, restModules, runsBusy, touchRuns, updateModules, updateRuns, type ChannelSource } from '../modules';
import type { ModuleStep } from '../modules/kind';
import { dampRate, moveWithWater, reaction } from '../modules/reaction';
import { CONTACT_SUBSTEPS, type Track } from '../frames/track';
import { type Burden, fallAsleep, holdHere, laden, type Laid, landed, letGo, placeHold, rideBody } from '../support/hold';
import { castOff, makeFast } from '../support/moored';
import type { SupportWorld } from '../support/types';
import { anyPending, processPending } from '../vessel/staging';
import { adoptCarried, structureOf, type Structure } from '../vessel/structure';
import type { MassProps, StepContext, StepResult, Vessel } from '../vessel/types';
import { aeroOut, evalAero, hasLiftingCapsule, refreshAeroCoefficients } from './aero';
import { contactBroadphase, contactOut, evalContact, noContactBroadphase, type BodyState, type ContactOut, type Footing } from './contact';
import { checkLoads, collapseLegs, destroyParts } from './failure';
import { stepThermal } from './thermal';

export const G_FILTER_TAU = 0.1;
export const SPLASH_SPEED = 1.0;
export const SPLASH_TIME = 3.0;
/** Lift direction is reported above this dynamic pressure, Pa. */
const LIFT_MIN_Q = 10;

// Scratch shared by the acceleration function (single-threaded, not re-entrant).
/** The motion the wings are asked about, written anew by each step. */
const wind: AirMotion = { density: 0, sound: 0, vx: 0, vy: 0, vz: 0, wx: 0, wy: 0, wz: 0, cx: 0, cy: 0, cz: 0, height: 0, ux: 0, uy: 0, uz: 0 };

let sEnv: VesselEnvironment;
let sVessel: Vessel;
let sSt: Structure;
let sM: number[];
let sInAir = false;
let sBfx = 0;
let sBfy = 0;
let sBfz = 0;
let sInvMass = 0;
const acc = [0, 0, 0];
const body: BodyState = { rx: 0, ry: 0, rz: 0, vx: 0, vy: 0, vz: 0, m: [1, 0, 0, 0, 1, 0, 0, 0, 1], wx: 0, wy: 0, wz: 0 };
const overheated: number[] = [];
/** Where the touchdown and splash events of a predict-mode step go (never predicted). */
const unconfirmed: SimEvent[] = [];
// The island's reference point for the step in hand (VesselEnvironment.origin): its state and acceleration
// at the step start, and the time into the step of the evaluation in hand. Unused without an origin.
let sOrigin = false;
let sTau = 0;
let sRx = 0;
let sRy = 0;
let sRz = 0;
let sRVx = 0;
let sRVy = 0;
let sRVz = 0;
let sRAx = 0;
let sRAy = 0;
let sRAz = 0;

/** How a step is taken. Absent = exactly v1's step. */
export interface StepOptions {
  /** 'predict' suppresses threshold transitions: nothing is destroyed, no joint breaks, no canopy fails, no touchdown is confirmed. Default 'authoritative'. */
  mode?: 'authoritative' | 'predict';
  /** The vessel's pair is inside the speculative-contact margin: the step takes the sub-stepped path whatever its own probes say. */
  pairContact?: boolean;
  /**
   * The pair's group is IN FREE FALL: no vessel of it is held on the body. Its sub-steps are then second order
   * and keep momentum to rounding (`substepIntegrate`: a docking, two craft at rest against each other, a
   * collision in flight). A group that stands on the body through a held vessel (a wreck on a pad, a piece on a
   * landed craft) keeps the sub-step of a vessel at its own probes, with which a vessel under its weight comes to
   * rest on its support (the second-order one left it rocking on its one contact point: it never slept).
   */
  pairFree?: boolean;
  /**
   * The vessel leans on others and they on it: whether it may fall asleep is decided for all of them when each has
   * finished its step (`restGroup` of src/sim/island/rest.ts, `fallAsleep`). The step only counts its rest.
   */
  groupRest?: boolean;
  /** What counts as rest (the rules' `support`). */
  rest?: SupportRules;
  /** What moves under the vessel, at the end of the step: it is at rest when it is at rest on that. Null: it stands on the body or on nothing. Asked when its sub-steps are over. */
  restsOn?: () => FrameState | null;
  /** Written while the vessel takes its sub-steps, for those who stand on it. */
  track?: Track;
  /** What is tied down on the vessel and heavy enough to be felt: it moves with it as one. */
  burden?: readonly Burden[];
  /** What stands on the vessel and is felt laid on it in the tick before: force and moment about its origin, in its own axes, held over the step. */
  laid?: Laid;
  /**
   * The island's lockstep: called once, when the vessel is ready for its sub-steps, with the run that holds
   * them. The callee runs `substepForces` and `substepIntegrate` for every sub-step of this run (and of the
   * runs of the other vessels of the group, which it may start from inside this call, each with its own
   * `stepVessel`); the step finishes when it returns. Absent = the vessel sub-steps alone.
   */
  lockstep?: (run: SubstepRun) => void;
  /** Collect the structural changes of the step in `StepResult.records`. */
  records?: boolean;
  /** What pads and the modules that roll, lean and hook on ask for a surface. Absent = they find none but the ground. */
  support?: SupportWorld;
  /** The surfaces by the number `support` gives them. */
  surfaces?: readonly SurfaceDef[];
  /** How far the vessel is over what was built under it, m; `Vessel.groundClearance` is no more than that. */
  clearance?: number;
  /** The same over what moves beneath it. Asked at the start of the step, when its feet stand where they are in this step. */
  above?: () => number;
  /** Where the control channels stand that the parts' modules listen to. Absent = the levers of the vessel's helm. */
  channel?: ChannelSource;
}

/**
 * One vessel's sub-stepped step between two sub-steps: what `substepForces` evaluates and
 * `substepIntegrate` advances. The pair pass reads and changes `body` (the centre of mass in the frame of
 * the step, the rotation matrix VES -> frame, the body rate in VES) and the totals `Fx..Tz` in between.
 */
export interface SubstepRun {
  vessel: Vessel;
  st: Structure;
  env: VesselEnvironment;
  events: SimEvent[];
  /** Length of one sub-step, s, and the number of sub-steps of the step. */
  h: number;
  count: number;
  inAir: boolean;
  rho: number;
  /** Body-fixed force and torque about the centre of mass held over the step (VES). */
  bfx: number;
  bfy: number;
  bfz: number;
  btx: number;
  bty: number;
  btz: number;
  invMass: number;
  body: BodyState;
  q: Quat;
  /** Non-gravitational force of the sub-step in hand (frame axes, N) and torque about the centre of mass (VES axes, N m). */
  Fx: number;
  Fy: number;
  Fz: number;
  Tx: number;
  Ty: number;
  Tz: number;
  sumx: number;
  sumy: number;
  sumz: number;
  maxForce: number;
  any: boolean;
  submerged: number;
  out: ContactOut;
  /** The vessel sub-steps because its pair is in the contact regime and the pair's group is in free fall (`StepOptions.pairFree`): its sub-step is second order (`substepIntegrate`). */
  pair: boolean;
  /** Torque that brakes the rate, N m s about the VES axes (`ForceSink.damping`): this sub-step's. */
  dx: number;
  dy: number;
  dz: number;
  /** The step's figures as this vessel has them: the runs of a group are advanced in turn. */
  step: ModuleStep;
  channel: ChannelSource | null;
  support: SupportWorld | null;
  footing: Footing | null;
  track: Track | null;
  /** The state is an offset from the island's reference point: its state and acceleration at the step start. */
  offset: boolean;
  ox: number;
  oy: number;
  oz: number;
  ovx: number;
  ovy: number;
  ovz: number;
  oax: number;
  oay: number;
  oaz: number;
}

function newRun(own: boolean): SubstepRun {
  return {
    vessel: null as unknown as Vessel,
    st: null as unknown as Structure,
    env: null as unknown as VesselEnvironment,
    events: unconfirmed,
    h: 0,
    count: CONTACT_SUBSTEPS,
    inAir: false,
    rho: 0,
    bfx: 0,
    bfy: 0,
    bfz: 0,
    btx: 0,
    bty: 0,
    btz: 0,
    invMass: 0,
    body: own ? { rx: 0, ry: 0, rz: 0, vx: 0, vy: 0, vz: 0, m: [1, 0, 0, 0, 1, 0, 0, 0, 1], wx: 0, wy: 0, wz: 0 } : body,
    q: { x: 0, y: 0, z: 0, w: 1 },
    Fx: 0,
    Fy: 0,
    Fz: 0,
    Tx: 0,
    Ty: 0,
    Tz: 0,
    sumx: 0,
    sumy: 0,
    sumz: 0,
    maxForce: 0,
    any: false,
    submerged: 0,
    out: own ? { fx: 0, fy: 0, fz: 0, tx: 0, ty: 0, tz: 0, maxForce: 0, anyContact: false, submergedVolume: 0, crashedParts: [], collapsedLegs: [], trodden: [] } : contactOut,
    dx: 0,
    dy: 0,
    dz: 0,
    step: moduleStep,
    channel: null,
    support: null,
    footing: null,
    track: null,
    offset: false,
    pair: false,
    ox: 0,
    oy: 0,
    oz: 0,
    ovx: 0,
    ovy: 0,
    ovz: 0,
    oax: 0,
    oay: 0,
    oaz: 0,
  };
}
/** The run of a vessel that sub-steps alone: the module's own scratch, as before the lockstep existed. */
const soloRun = newRun(false);

/**
 * Battin's form of the gravity difference of Encke's method: the acceleration of a
 * point at offset p from a reference point at R, both attracted by mu at the origin, less the acceleration of
 * the reference point, evaluated without the cancellation of two nearly equal vectors. With
 * q = p.(p + 2R) / R.R and s = (1 + q)^(3/2): -mu / (|R|^3 s) x (p - F R), F = s - 1 = q (3 + 3q + q^2) / (1 + s).
 */
export function gravityDifference(mu: number, Rx: number, Ry: number, Rz: number, px: number, py: number, pz: number, out: number[]): void {
  const R2 = Rx * Rx + Ry * Ry + Rz * Rz;
  const q = (px * (px + 2 * Rx) + py * (py + 2 * Ry) + pz * (pz + 2 * Rz)) / R2;
  const s = Math.pow(1 + q, 1.5);
  const F = (q * (3 + q * (3 + q))) / (1 + s);
  const k = -mu / (R2 * Math.sqrt(R2) * s);
  out[0] = k * (px - F * Rx);
  out[1] = k * (py - F * Ry);
  out[2] = k * (pz - F * Rz);
}
const gd = [0, 0, 0];

/** Acceleration of the CoM at (p, v): gravity + held body force + aerodynamics re-evaluated for v. */
function accel(px: number, py: number, pz: number, vx: number, vy: number, vz: number): void {
  if (sOrigin) {
    accelOffset(px, py, pz, vx, vy, vz);
    return;
  }
  const r2 = px * px + py * py + pz * pz;
  const r1 = Math.sqrt(r2);
  const k = -sEnv.mu / (r2 * r1);
  let ax = k * px + sBfx * sInvMass;
  let ay = k * py + sBfy * sInvMass;
  let az = k * pz + sBfz * sInvMass;
  if (sInAir) {
    const rho = sEnv.atmosphereAt(r1 - sEnv.radius).density;
    if (rho > 0) {
      const sp = sEnv.spin;
      const ux = vx - (sp.y * pz - sp.z * py);
      const uy = vy - (sp.z * px - sp.x * pz);
      const uz = vz - (sp.x * py - sp.y * px);
      const m = sM;
      const w = sVessel.w;
      evalAero(sVessel, sSt, rho, m[0]! * ux + m[3]! * uy + m[6]! * uz, m[1]! * ux + m[4]! * uy + m[7]! * uz, m[2]! * ux + m[5]! * uy + m[8]! * uz, w.x, w.y, w.z, aeroOut);
      ax += (m[0]! * aeroOut.fx + m[1]! * aeroOut.fy + m[2]! * aeroOut.fz) * sInvMass;
      ay += (m[3]! * aeroOut.fx + m[4]! * aeroOut.fy + m[5]! * aeroOut.fz) * sInvMass;
      az += (m[6]! * aeroOut.fx + m[7]! * aeroOut.fy + m[8]! * aeroOut.fz) * sInvMass;
    }
  }
  acc[0] = ax;
  acc[1] = ay;
  acc[2] = az;
}

/**
 * The same for a state that is an OFFSET from the island's reference point: gravity is the difference
 * between the acceleration at the vessel and at the reference point, which moves on its own orbit during
 * the step (to second order in the time into the step, which is exact to far below a nanometre for a step
 * of 1/120 s on any orbit about the star).
 */
function accelOffset(px: number, py: number, pz: number, vx: number, vy: number, vz: number): void {
  const t = sTau;
  const Rx = sRx + (sRVx + 0.5 * sRAx * t) * t;
  const Ry = sRy + (sRVy + 0.5 * sRAy * t) * t;
  const Rz = sRz + (sRVz + 0.5 * sRAz * t) * t;
  gravityDifference(sEnv.mu, Rx, Ry, Rz, px, py, pz, gd);
  let ax = gd[0]! + sBfx * sInvMass;
  let ay = gd[1]! + sBfy * sInvMass;
  let az = gd[2]! + sBfz * sInvMass;
  if (sInAir) {
    const qx = Rx + px;
    const qy = Ry + py;
    const qz = Rz + pz;
    const rho = sEnv.atmosphereAt(Math.sqrt(qx * qx + qy * qy + qz * qz) - sEnv.radius).density;
    if (rho > 0) {
      const sp = sEnv.spin;
      const ux = sRVx + sRAx * t + vx - (sp.y * qz - sp.z * qy);
      const uy = sRVy + sRAy * t + vy - (sp.z * qx - sp.x * qz);
      const uz = sRVz + sRAz * t + vz - (sp.x * qy - sp.y * qx);
      const m = sM;
      const w = sVessel.w;
      evalAero(sVessel, sSt, rho, m[0]! * ux + m[3]! * uy + m[6]! * uz, m[1]! * ux + m[4]! * uy + m[7]! * uz, m[2]! * ux + m[5]! * uy + m[8]! * uz, w.x, w.y, w.z, aeroOut);
      ax += (m[0]! * aeroOut.fx + m[1]! * aeroOut.fy + m[2]! * aeroOut.fz) * sInvMass;
      ay += (m[3]! * aeroOut.fx + m[4]! * aeroOut.fy + m[5]! * aeroOut.fz) * sInvMass;
      az += (m[6]! * aeroOut.fx + m[7]! * aeroOut.fy + m[8]! * aeroOut.fz) * sInvMass;
    }
  }
  acc[0] = ax;
  acc[1] = ay;
  acc[2] = az;
}

/**
 * Forces of sub-step `i` of a run: the held body force, aerodynamics for the current sub-state and the
 * ground contact and buoyancy. Leaves the totals in `Fx..Tz`; nothing is integrated.
 */
export function substepForces(run: SubstepRun, i: number): void {
  const b = run.body;
  const bm = b.m;
  const env = run.env;
  const sp = env.spin;
  const tau = i * run.h;
  const qf = tau === 0 ? env.qFixedToInertial : quat.mul(quat.fromRotVec({ x: sp.x * tau, y: sp.y * tau, z: sp.z * tau }), env.qFixedToInertial);
  // Aerodynamics for the current sub-state (density of the step start; the vessel is within metres of the surface).
  let fx = run.bfx;
  let fy = run.bfy;
  let fz = run.bfz;
  let tx = run.btx;
  let ty = run.bty;
  let tz = run.btz;
  const out = run.out;
  if (run.offset) {
    // Offsets from the island's reference point: far from every surface (the island drops its reference
    // before a member comes near one), so there is no ground and no water to touch.
    if (run.inAir) {
      const Rx = run.ox + (run.ovx + 0.5 * run.oax * tau) * tau;
      const Ry = run.oy + (run.ovy + 0.5 * run.oay * tau) * tau;
      const Rz = run.oz + (run.ovz + 0.5 * run.oaz * tau) * tau;
      const qx = Rx + b.rx;
      const qy = Ry + b.ry;
      const qz = Rz + b.rz;
      const ux = run.ovx + run.oax * tau + b.vx - (sp.y * qz - sp.z * qy);
      const uy = run.ovy + run.oay * tau + b.vy - (sp.z * qx - sp.x * qz);
      const uz = run.ovz + run.oaz * tau + b.vz - (sp.x * qy - sp.y * qx);
      evalAero(run.vessel, run.st, run.rho, bm[0]! * ux + bm[3]! * uy + bm[6]! * uz, bm[1]! * ux + bm[4]! * uy + bm[7]! * uz, bm[2]! * ux + bm[5]! * uy + bm[8]! * uz, b.wx, b.wy, b.wz, aeroOut);
      fx += aeroOut.fx;
      fy += aeroOut.fy;
      fz += aeroOut.fz;
      tx += aeroOut.tx;
      ty += aeroOut.ty;
      tz += aeroOut.tz;
    }
    out.fx = out.fy = out.fz = out.tx = out.ty = out.tz = 0;
    out.maxForce = 0;
    out.anyContact = false;
    out.submergedVolume = 0;
  } else {
    if (run.inAir) {
      const ux = b.vx - (sp.y * b.rz - sp.z * b.ry);
      const uy = b.vy - (sp.z * b.rx - sp.x * b.rz);
      const uz = b.vz - (sp.x * b.ry - sp.y * b.rx);
      evalAero(run.vessel, run.st, run.rho, bm[0]! * ux + bm[3]! * uy + bm[6]! * uz, bm[1]! * ux + bm[4]! * uy + bm[7]! * uz, bm[2]! * ux + bm[5]! * uy + bm[8]! * uz, b.wx, b.wy, b.wz, aeroOut);
      fx += aeroOut.fx;
      fy += aeroOut.fy;
      fz += aeroOut.fz;
      tx += aeroOut.tx;
      ty += aeroOut.ty;
      tz += aeroOut.tz;
    }
    evalContact(run.vessel, run.st, env, b, qf, env.ut, run.h, i, run.footing, run.events, out);
    const own = touchRuns(run.vessel, run.st, env, run.step, run.channel, run.support, run.footing?.surfaces ?? null, b, qf, i, run.h);
    if (own !== null) {
      fx += own.fx;
      fy += own.fy;
      fz += own.fz;
      tx += own.tx;
      ty += own.ty;
      tz += own.tz;
      run.dx = own.dx;
      run.dy = own.dy;
      run.dz = own.dz;
      if (own.touch > 0) out.anyContact = true;
      if (own.touch > out.maxForce) out.maxForce = own.touch;
    }
  }
  // Total non-gravitational force in the frame's axes.
  run.Fx = bm[0]! * fx + bm[1]! * fy + bm[2]! * fz + out.fx;
  run.Fy = bm[3]! * fx + bm[4]! * fy + bm[5]! * fz + out.fy;
  run.Fz = bm[6]! * fx + bm[7]! * fy + bm[8]! * fz + out.fz;
  run.Tx = tx + out.tx;
  run.Ty = ty + out.ty;
  run.Tz = tz + out.tz;
  if (out.maxForce > run.maxForce) run.maxForce = out.maxForce;
  if (out.anyContact) run.any = true;
  run.submerged = out.submergedVolume;
}

/** Integrate sub-step `i` of a run with the totals in `Fx..Tz` (semi-implicit Euler; gravity of the sub-state). */
export function substepIntegrate(run: SubstepRun, i: number): void {
  integrate(run, i);
  run.track?.sub(run);
}

function integrate(run: SubstepRun, i: number): void {
  const b = run.body;
  const bm = b.m;
  const h = run.h;
  if (run.dx !== 0 || run.dy !== 0 || run.dz !== 0) {
    dampRate(run.vessel.mp.i, b.wx, b.wy, b.wz, run.Tx, run.Ty, run.Tz, run.dx, run.dy, run.dz, h);
    run.Tx += reaction.tx;
    run.Ty += reaction.ty;
    run.Tz += reaction.tz;
  }
  const Fx = run.Fx;
  const Fy = run.Fy;
  const Fz = run.Fz;
  run.sumx += bm[0]! * Fx + bm[3]! * Fy + bm[6]! * Fz;
  run.sumy += bm[1]! * Fx + bm[4]! * Fy + bm[7]! * Fz;
  run.sumz += bm[2]! * Fx + bm[5]! * Fy + bm[8]! * Fz;
  const invMass = run.invMass;
  if (run.pair) {
    // A PAIR'S SUB-STEP IS DRIFT, KICK, DRIFT IN GRAVITY (second order): half the drift, gravity where that puts the
    // vessel, the kick, the other half. The step of a vessel at its own probes (below) kicks with the gravity of the
    // sub-step's start and drifts with the new velocity: against free flight (RK4) that moves a vessel by
    // a h^2 / 2 per sub-step along gravity, 0.075 mm a tick in low orbit, 9 mm a second. Two craft in contact
    // moved so together, and nothing between them saw it (the integrator rule); but a replica steps a member in
    // contact alone, on the free path, and was 0.2 mm from the server in three ticks whatever the contact did.
    // With the second-order sub-step a pair in the contact regime stays on its free path to 1e-11 m a tick, and
    // what a replica must be told of it is what the contact itself does (`contactOutcomes` of ../island/outcomes.ts).
    // (The forces of the sub-step, the pair's among them, kick WHERE THEY WERE EVALUATED, at the sub-step's start: a
    // contact's or a capture's equal and opposite impulses act at one point of the frame there, and the angular
    // momentum of the pair about any fixed point is kept exactly. Kicked at the half drift they left a moment of
    // h^2 / 2 x (relative velocity x force) per sub-step: 1.6e-5 of a docking pair's angular momentum in 8 s.)
    b.vx += Fx * invMass * h;
    b.vy += Fy * invMass * h;
    b.vz += Fz * invMass * h;
    const hh = 0.5 * h;
    b.rx += b.vx * hh;
    b.ry += b.vy * hh;
    b.rz += b.vz * hh;
    if (run.offset) {
      const tau = i * h + hh;
      gravityDifference(run.env.mu, run.ox + (run.ovx + 0.5 * run.oax * tau) * tau, run.oy + (run.ovy + 0.5 * run.oay * tau) * tau, run.oz + (run.ovz + 0.5 * run.oaz * tau) * tau, b.rx, b.ry, b.rz, gd);
      b.vx += gd[0]! * h;
      b.vy += gd[1]! * h;
      b.vz += gd[2]! * h;
    } else {
      const r2 = b.rx * b.rx + b.ry * b.ry + b.rz * b.rz;
      const kg = -run.env.mu / (r2 * Math.sqrt(r2));
      b.vx += kg * b.rx * h;
      b.vy += kg * b.ry * h;
      b.vz += kg * b.rz * h;
    }
    // THE TURN KEEPS THE ANGULAR MOMENTUM EXACTLY: the vessel's angular momentum in the frame's axes after the
    // sub-step is the one before plus the sub-step's angular impulse (the torque of the sub-step's start, turned
    // into the frame there: what the pair pass handed as equal and opposite impulses), the attitude turns by the
    // mid-point rate (the implicit mid-point rule's, iterated), and the new body rate is THAT momentum seen from
    // the new attitude. (Rate and attitude each advanced by its own rule, as a vessel at its own probes has them,
    // kept a docking pair's angular momentum to 1e-6 of itself over the seconds of a soft capture.)
    const I = run.vessel.mp.i;
    const J = run.vessel.mp.inv;
    const w0x = b.wx;
    const w0y = b.wy;
    const w0z = b.wz;
    const gx = I[0] * w0x + I[3] * w0y + I[4] * w0z + run.Tx * h;
    const gy = I[3] * w0x + I[1] * w0y + I[5] * w0z + run.Ty * h;
    const gz = I[4] * w0x + I[5] * w0y + I[2] * w0z + run.Tz * h;
    const Lx = bm[0]! * gx + bm[1]! * gy + bm[2]! * gz;
    const Ly = bm[3]! * gx + bm[4]! * gy + bm[5]! * gz;
    const Lz = bm[6]! * gx + bm[7]! * gy + bm[8]! * gz;
    integrateRate(run.vessel, run.Tx, run.Ty, run.Tz, h, 4, b);
    b.rx += b.vx * hh;
    b.ry += b.vy * hh;
    b.rz += b.vz * hh;
    run.q = quat.normalize(quat.mul(run.q, quat.fromRotVec({ x: 0.5 * (w0x + b.wx) * h, y: 0.5 * (w0y + b.wy) * h, z: 0.5 * (w0z + b.wz) * h })));
    const nm = mat3.fromQuat(run.q) as number[];
    b.m = nm;
    const kx = nm[0]! * Lx + nm[3]! * Ly + nm[6]! * Lz;
    const ky = nm[1]! * Lx + nm[4]! * Ly + nm[7]! * Lz;
    const kz = nm[2]! * Lx + nm[5]! * Ly + nm[8]! * Lz;
    b.wx = J[0] * kx + J[3] * ky + J[4] * kz;
    b.wy = J[3] * kx + J[1] * ky + J[5] * kz;
    b.wz = J[4] * kx + J[5] * ky + J[2] * kz;
    return;
  }
  if (run.offset) {
    const tau = i * h;
    gravityDifference(run.env.mu, run.ox + (run.ovx + 0.5 * run.oax * tau) * tau, run.oy + (run.ovy + 0.5 * run.oay * tau) * tau, run.oz + (run.ovz + 0.5 * run.oaz * tau) * tau, b.rx, b.ry, b.rz, gd);
    b.vx += (gd[0]! + Fx * invMass) * h;
    b.vy += (gd[1]! + Fy * invMass) * h;
    b.vz += (gd[2]! + Fz * invMass) * h;
  } else {
    const r2 = b.rx * b.rx + b.ry * b.ry + b.rz * b.rz;
    const kg = -run.env.mu / (r2 * Math.sqrt(r2));
    b.vx += (kg * b.rx + Fx * invMass) * h;
    b.vy += (kg * b.ry + Fy * invMass) * h;
    b.vz += (kg * b.rz + Fz * invMass) * h;
  }
  integrateRate(run.vessel, run.Tx, run.Ty, run.Tz, h, 1, b);
  b.rx += b.vx * h;
  b.ry += b.vy * h;
  b.rz += b.vz * h;
  run.q = quat.normalize(quat.mul(run.q, quat.fromRotVec({ x: b.wx * h, y: b.wy * h, z: b.wz * h })));
  b.m = mat3.fromQuat(run.q) as number[];
}

/** Semi-implicit rigid-body rate update: w' = w + dt I^-1 (tau - wm x I wm) with the mid-point rate, fixed-point iterated. */
function integrateRate(vessel: Vessel, tx: number, ty: number, tz: number, dt: number, iterations: number, out: BodyState): void {
  const I = vessel.mp.i;
  const J = vessel.mp.inv;
  const w0x = out.wx;
  const w0y = out.wy;
  const w0z = out.wz;
  let wx = w0x;
  let wy = w0y;
  let wz = w0z;
  for (let it = 0; it <= iterations; it++) {
    const mx = 0.5 * (w0x + wx);
    const my = 0.5 * (w0y + wy);
    const mz = 0.5 * (w0z + wz);
    const hx = I[0] * mx + I[3] * my + I[4] * mz;
    const hy = I[3] * mx + I[1] * my + I[5] * mz;
    const hz = I[4] * mx + I[5] * my + I[2] * mz;
    const nx = tx - (my * hz - mz * hy);
    const ny = ty - (mz * hx - mx * hz);
    const nz = tz - (mx * hy - my * hx);
    wx = w0x + dt * (J[0] * nx + J[3] * ny + J[4] * nz);
    wy = w0y + dt * (J[3] * nx + J[1] * ny + J[5] * nz);
    wz = w0z + dt * (J[4] * nx + J[5] * ny + J[2] * nz);
  }
  out.wx = wx;
  out.wy = wy;
  out.wz = wz;
}

/**
 * Fix a vessel to the ground where it stands (used by the orchestrator after placing a landed vessel).
 * `kind` 'asleep' wakes on thrust or staging; a vessel assembled with launch clamps is held as 'clamps'.
 */
export function holdOnGround(vessel: Vessel, env: VesselEnvironment, kind: 'asleep' | 'fixed' = 'asleep'): void {
  if (vessel.hold === null) vessel.surface = 'landed';
  vessel.hold = holdHere(vessel.hold?.kind ?? kind);
  putHeld(vessel, env);
}

/**
 * Put a vessel that is held on the body where its hold has it, with what it feels there: the air it stands in and its weight.
 * What is held may not be stepped for years, and says of itself until then what is stated here.
 */
export function putHeld(vessel: Vessel, env: VesselEnvironment): void {
  rideBody(vessel, env, 0);
  standInAir(vessel, env);
  vessel.gLoad = bearWeight(vessel, env) / G0;
  restModules(structureOf(vessel), 0, vessel.aero.pressure);
}

/** The centre of mass of a held vessel from the middle of the body, and its attitude, in one set of axes: those of the body for what is held on it. */
function centreOf(vessel: Vessel, env: VesselEnvironment): { c: Vec3; q: Quat } {
  const { hold: h, r, q } = vessel;
  const { com } = vessel.mp;
  if (landed(vessel)) return { c: v3.add(h!.p, quat.rotate(h!.q, com)), q: h!.q };
  const c = v3.add(r, quat.rotate(q, com));
  return { c: env.origin === undefined ? c : v3.add(env.origin.r, c), q };
}

/** The air about a held vessel, which is at rest in it. Returns the altitude of its centre of mass, m. */
function standInAir(vessel: Vessel, env: VesselEnvironment): number {
  const altitude = v3.len(centreOf(vessel, env).c) - env.radius;
  const atm = env.atmosphereAt(altitude);
  const aero = vessel.aero;
  aero.q = aero.mach = aero.aoa = 0;
  aero.density = atm.density;
  aero.pressure = atm.pressure;
  aero.temperature = atm.temperature;
  moduleStep.oxygen = atm.oxygen;
  aero.airVelocity.x = aero.airVelocity.y = aero.airVelocity.z = 0;
  aero.force.x = aero.force.y = aero.force.z = 0;
  aero.torque.x = aero.torque.y = aero.torque.z = 0;
  aero.liftDirVes = null;
  aero.heatFlux = 0;
  aero.plasmaIntensity = 0;
  return altitude;
}

/** What holds a vessel carries its weight: proper acceleration = -gravity. Returns the local gravity, m/s^2. */
function bearWeight(vessel: Vessel, env: VesselEnvironment): number {
  const { c, q } = centreOf(vessel, env);
  const rLen = v3.len(c);
  const gLocal = env.mu / (rLen * rLen);
  const up = quat.rotateInv(q, c);
  vessel.properAccel.x = (up.x / rLen) * gLocal;
  vessel.properAccel.y = (up.y / rLen) * gLocal;
  vessel.properAccel.z = (up.z / rLen) * gLocal;
  vessel.contact.anyContact = true;
  vessel.contact.maxForce = vessel.mp.mass * gLocal;
  vessel.contact.waterSubmersion = 0;
  vessel.groundClearance = 0;
  vessel.airborneTime = 0;
  return gLocal;
}

/**
 * A step of a vessel held on the body: it rides, and its modules run on. Its air and its weight are taken from the pose it
 * is held in, not from the one the body has turned it to: they are the same to the bit at every step, and what rests costs
 * the ride alone. What is held on something under way is put where that is by the island, which knows it.
 */
function stepHeld(vessel: Vessel, st: Structure, env: VesselEnvironment, controls: ControlInputs, lever: number, dt: number, ctx: StepContext, predict: boolean, channel: ChannelSource | null): void {
  if (landed(vessel)) placeHold(vessel, env);
  const altitude = standInAir(vessel, env);
  const { pressure, density } = vessel.aero;

  const step = moduleStep;
  step.dt = dt;
  step.ut = env.ut;
  step.events = ctx.events;
  step.predict = predict;
  step.altitude = altitude;
  step.mach = step.speed = step.q = step.hx = step.hy = step.hz = 0;
  step.pressure = pressure;
  step.density = density;
  step.lever = lever;
  updateModules(vessel, st, step);
  updateRuns(vessel, st, env, step, channel);
  // (The SAS lets go of a held vessel: the call hands the sticks on and no more.)
  sasUpdate(vessel, st, controls, 0, 0, 0, 0, 0, dt);
  if (vessel.authority[0] === 0 && vessel.authority[1] === 0 && vessel.authority[2] === 0 && modulesIdle(vessel, st, step)) {
    restModules(st, dt, pressure);
    vessel.thrust = 0;
  } else {
    computeAuthority(vessel, st);
    const act = applyActuators(vessel, st, sasOut.ux, sasOut.uy, sasOut.uz, vessel.appliedControls.translate, step);
    vessel.thrust = pushModules(vessel, st, step).thrust + act.thrust;
  }
  // (What runs burns, whether or not the vessel may move. Its push goes into the hold.)
  if (runsBusy(st)) vessel.thrust += pushRuns(vessel, st, env, step, channel)?.thrust ?? 0;

  if (landed(vessel)) rideBody(vessel, env, dt);
  vessel.gLoad += (bearWeight(vessel, env) / G0 - vessel.gLoad) * (1 - Math.exp(-dt / G_FILTER_TAU));
  vessel.surface = vessel.hold!.kind === 'clamps' ? 'prelaunch' : vessel.hold!.kind === 'moored' ? 'splashed' : 'landed';
  ctx.path = 'held';
}

export function stepVessel(vessel: Vessel, env: VesselEnvironment, controls: ControlInputs, dt: number, opts?: StepOptions): StepResult {
  const { burden } = opts ?? {};
  if (burden === undefined || burden.length === 0) return takeStep(vessel, env, controls, dt, opts);
  const bare = { st: null as Structure | null, mp: vessel.mp };
  const res = takeStep(vessel, env, controls, dt, opts, bare);
  vessel.mp = bare.mp;
  // (It is others' mass: what the vessel lost in the step it lost of its own.)
  if (vessel.struct !== bare.st && vessel.parts.length > 0) computeMassProps(vessel);
  return res;
}

/** `bare`: takes what the vessel weighs without what is tied down on it. */
function takeStep(vessel: Vessel, env: VesselEnvironment, controls: ControlInputs, dt: number, opts?: StepOptions, bare?: { st: Structure | null; mp: MassProps }): StepResult {
  const predict = opts !== undefined && opts.mode === 'predict';
  const ctx: StepContext = { ut: env.ut, env, instant: false, events: [], spawned: [], path: 'none', probeNear: false };
  if (predict) ctx.predict = true;
  if (opts !== undefined && opts.records) ctx.records = [];
  vessel.age += dt;
  vessel.stepCount++;
  processPending(vessel, dt, ctx);
  // From here on nothing leaves the vessel but by what the step does to it, and that is known when it has moved: at the end of the step.
  ctx.early = ctx.spawned.length;
  ctx.ut = Math.round((env.ut + dt) * TICKS_PER_SECOND) / TICKS_PER_SECOND;
  if (vessel.destroyed || vessel.parts.length === 0) return ctx;
  carryLoads(vessel, env.ut);
  const st = structureOf(vessel);
  // The state ordered like the structure is written by the step alone: a block a read made is the vessel's from here.
  adoptCarried(vessel, st);
  const lever = controls.throttle < 0 ? 0 : controls.throttle > 1 ? 1 : Number.isFinite(controls.throttle) ? controls.throttle : 0;
  vessel.throttle = lever;
  keepMassProps(vessel, st);
  if (bare !== undefined && vessel.mp.mass > 0 && vessel.hold === null) {
    bare.st = st;
    bare.mp = vessel.mp;
    vessel.mp = laden(vessel.mp, opts!.burden!);
  }
  const mp = vessel.mp;
  const com = mp.com;
  if (!(mp.mass > 0)) {
    if (Number.isNaN(mp.mass)) ctx.broken = true;
    return ctx;
  }

  // THE WAKE, ON BOTH SIDES: what it reads - the levers (inputs both apply at one tick) and the
  // engines' switches of a vessel held on the ground, which no contact moves and a replica holds to the bit from the sleep's
  // tick on - is the server's to the bit on every replica; the server's island tells it at its tick all the same (`awake`).
  if (vessel.hold?.kind === 'asleep' && leversWake(vessel, st, controls)) letGo(vessel);
  if (vessel.hold?.kind === 'moored' && castOff(vessel)) letGo(vessel);
  const channels = opts?.channel ?? null;
  if (vessel.hold !== null) {
    stepHeld(vessel, st, env, controls, lever, dt, ctx, predict, channels);
    return ctx;
  }

  // ------------------------------------------------------------------ ambient conditions at the CoM
  const m = mat3.fromQuat(vessel.q) as number[];
  const w = vessel.w;
  const r = vessel.r;
  const v = vessel.v;
  const lcx = m[0]! * com.x + m[1]! * com.y + m[2]! * com.z;
  const lcy = m[3]! * com.x + m[4]! * com.y + m[5]! * com.z;
  const lcz = m[6]! * com.x + m[7]! * com.y + m[8]! * com.z;
  const wcx = w.y * com.z - w.z * com.y;
  const wcy = w.z * com.x - w.x * com.z;
  const wcz = w.x * com.y - w.y * com.x;
  let rcx = r.x + lcx;
  let rcy = r.y + lcy;
  let rcz = r.z + lcz;
  let vcx = v.x + m[0]! * wcx + m[1]! * wcy + m[2]! * wcz;
  let vcy = v.y + m[3]! * wcx + m[4]! * wcy + m[5]! * wcz;
  let vcz = v.z + m[6]! * wcx + m[7]! * wcy + m[8]! * wcz;
  // The centre of mass about the body: the state itself, or the island's reference point plus the offset.
  const origin = env.origin;
  let arx = rcx;
  let ary = rcy;
  let arz = rcz;
  let avx = vcx;
  let avy = vcy;
  let avz = vcz;
  if (origin !== undefined) {
    arx = origin.r.x + rcx;
    ary = origin.r.y + rcy;
    arz = origin.r.z + rcz;
    avx = origin.v.x + vcx;
    avy = origin.v.y + vcy;
    avz = origin.v.z + vcz;
  }
  const rLen = Math.sqrt(arx * arx + ary * ary + arz * arz);
  const altitude = rLen - env.radius;
  const atm = env.atmosphereAt(altitude);
  const airTemp = atm.temperature;
  const sp = env.spin;
  const uax = avx - (sp.y * arz - sp.z * ary);
  const uay = avy - (sp.z * arx - sp.x * arz);
  const uaz = avz - (sp.x * ary - sp.y * arx);
  const speed = Math.sqrt(uax * uax + uay * uay + uaz * uaz);
  const rho = atm.density;
  const qDyn = 0.5 * rho * speed * speed;
  const mach = atm.speedOfSound > 0 ? speed / atm.speedOfSound : 0;
  // Air-relative velocity in VES and its unit vector.
  const vax = m[0]! * uax + m[3]! * uay + m[6]! * uaz;
  const vay = m[1]! * uax + m[4]! * uay + m[7]! * uaz;
  const vaz = m[2]! * uax + m[5]! * uay + m[8]! * uaz;
  const inv = speed > 1e-9 ? 1 / speed : 0;
  const hx = vax * inv;
  const hy = vay * inv;
  const hz = vaz * inv;
  const aero = vessel.aero;
  aero.q = qDyn;
  aero.mach = mach;
  aero.aoa = speed > 1e-3 ? Math.acos(hy < -1 ? -1 : hy > 1 ? 1 : hy) : 0;
  aero.density = rho;
  aero.pressure = atm.pressure;
  aero.temperature = atm.temperature;
  aero.airVelocity.x = uax;
  aero.airVelocity.y = uay;
  aero.airVelocity.z = uaz;
  const inAir = rho > 0;
  if (inAir) refreshAeroCoefficients(st, mach);

  // ------------------------------------------------------------------ modules, control, actuators
  const step = moduleStep;
  step.dt = dt;
  step.ut = env.ut;
  step.events = ctx.events;
  step.predict = predict;
  step.altitude = altitude;
  step.mach = mach;
  step.speed = speed;
  step.q = qDyn;
  step.hx = hx;
  step.hy = hy;
  step.hz = hz;
  step.pressure = atm.pressure;
  step.density = atm.density;
  step.oxygen = atm.oxygen;
  step.lever = lever;
  updateModules(vessel, st, step);
  updateRuns(vessel, st, env, step, channels);
  computeAuthority(vessel, st);
  sasUpdate(vessel, st, controls, rho, qDyn, vax, vay, vaz, dt);
  const act = applyActuators(vessel, st, sasOut.ux, sasOut.uy, sasOut.uz, vessel.appliedControls.translate, step);
  const eng = pushModules(vessel, st, step);
  vessel.thrust = eng.thrust + act.thrust;
  // Body-fixed force (VES) and torque about the CoM, held over the step.
  let bfx = eng.fx + act.fx;
  let bfy = eng.fy + act.fy;
  let bfz = eng.fz + act.fz;
  let btx = eng.tx + act.tx;
  let bty = eng.ty + act.ty;
  let btz = eng.tz + act.tz;
  const single = pushRuns(vessel, st, env, step, channels, opts?.support ?? null);
  let dx = 0;
  let dy = 0;
  let dz = 0;
  if (single !== null) {
    vessel.thrust += single.thrust;
    bfx += single.fx;
    bfy += single.fy;
    bfz += single.fz;
    btx += single.tx;
    bty += single.ty;
    btz += single.tz;
    dx = single.dx;
    dy = single.dy;
    dz = single.dz;
  }
  const laid = opts?.laid;
  if (laid !== undefined) {
    const { f, m: about } = laid;
    bfx += f.x;
    bfy += f.y;
    bfz += f.z;
    btx += about.x - (com.y * f.z - com.z * f.y);
    bty += about.y - (com.z * f.x - com.x * f.z);
    btz += about.z - (com.x * f.y - com.y * f.x);
  }
  // THE AIR ON WINGS is asked for once and held like the pushes: it damps the turning by itself (`dampRate`).
  const { airframe } = st;
  let wingsX = 0;
  let wingsY = 0;
  let wingsZ = 0;
  let turnX = 0;
  let turnY = 0;
  let turnZ = 0;
  if (inAir && airframe !== null) {
    const u = { x: (m[0]! * arx + m[3]! * ary + m[6]! * arz) / rLen, y: (m[1]! * arx + m[4]! * ary + m[7]! * arz) / rLen, z: (m[2]! * arx + m[5]! * ary + m[8]! * arz) / rLen };
    wind.density = rho;
    wind.sound = atm.speedOfSound;
    wind.vx = vax;
    wind.vy = vay;
    wind.vz = vaz;
    wind.wx = w.x;
    wind.wy = w.y;
    wind.wz = w.z;
    wind.cx = com.x;
    wind.cy = com.y;
    wind.cz = com.z;
    wind.height = heightFelt(vessel, st, airframe.frame.refSpan, u);
    wind.ux = u.x;
    wind.uy = u.y;
    wind.uz = u.z;
    const o = airOnVessel(airframe, wind, env.ut);
    wingsX = o[AIR_FORCE]!;
    wingsY = o[AIR_FORCE + 1]!;
    wingsZ = o[AIR_FORCE + 2]!;
    turnX = o[AIR_TORQUE]!;
    turnY = o[AIR_TORQUE + 1]!;
    turnZ = o[AIR_TORQUE + 2]!;
    const bx = o[AIR_DAMPING]!;
    const by = o[AIR_DAMPING + 1]!;
    const bz = o[AIR_DAMPING + 2]!;
    bfx += wingsX;
    bfy += wingsY;
    bfz += wingsZ;
    // (The torque has the whole of the damping in it, and half of it is taken at the end of the step.)
    btx += turnX + bx * w.x;
    bty += turnY + by * w.y;
    btz += turnZ + bz * w.z;
    dx += bx;
    dy += by;
    dz += bz;
  }
  const invMass = 1 / mp.mass;
  const gLocal = env.mu / (rLen * rLen);

  // ------------------------------------------------------------------ aerodynamics at the step start
  let afx = 0;
  let afy = 0;
  let afz = 0;
  let atx = 0;
  let aty = 0;
  let atz = 0;
  aero.liftDirVes = null;
  if (inAir) {
    evalAero(vessel, st, rho, vax, vay, vaz, w.x, w.y, w.z, aeroOut);
    afx = aeroOut.fx;
    afy = aeroOut.fy;
    afz = aeroOut.fz;
    atx = aeroOut.tx;
    aty = aeroOut.ty;
    atz = aeroOut.tz;
    if (qDyn > LIFT_MIN_Q && hasLiftingCapsule(st)) {
      const along = afx * hx + afy * hy + afz * hz;
      const lx = afx - along * hx;
      const ly = afy - along * hy;
      const lz = afz - along * hz;
      const ll = Math.sqrt(lx * lx + ly * ly + lz * lz);
      if (ll > 1e-6 * Math.abs(along) && ll > 0) aero.liftDirVes = { x: lx / ll, y: ly / ll, z: lz / ll };
    }
  }
  aero.force.x = afx + wingsX;
  aero.force.y = afy + wingsY;
  aero.force.z = afz + wingsZ;
  aero.torque.x = atx + turnX;
  aero.torque.y = aty + turnY;
  aero.torque.z = atz + turnZ;

  // What is solved for with the step (../modules/reaction.ts) is known when everything else is, and is held over it like the rest.
  const { added } = st.runs;
  if (added !== null) {
    const k = -gLocal / rLen + sp.x * sp.x + sp.y * sp.y + sp.z * sp.z;
    const along = sp.x * arx + sp.y * ary + sp.z * arz;
    const gx = k * arx - along * sp.x;
    const gy = k * ary - along * sp.y;
    const gz = k * arz - along * sp.z;
    // (Felt on the turning body: that is the pull the water itself is at rest under.)
    const g = { x: m[0]! * gx + m[3]! * gy + m[6]! * gz, y: m[1]! * gx + m[4]! * gy + m[7]! * gz, z: m[2]! * gx + m[5]! * gy + m[8]! * gz };
    moveWithWater(mp.mass, mp.i, added, g, { x: vax, y: vay, z: vaz }, w, { x: bfx + afx, y: bfy + afy, z: bfz + afz }, { x: btx + atx, y: bty + aty, z: btz + atz }, { x: dx, y: dy, z: dz }, dt);
    bfx += reaction.fx;
    bfy += reaction.fy;
    bfz += reaction.fz;
  } else if (dx !== 0 || dy !== 0 || dz !== 0) dampRate(mp.i, w.x, w.y, w.z, btx + atx, bty + aty, btz + atz, dx, dy, dz, dt);
  if (added !== null || dx !== 0 || dy !== 0 || dz !== 0) {
    btx += reaction.tx;
    bty += reaction.ty;
    btz += reaction.tz;
  }

  // Non-gravitational force in VES for the g-load (averaged over sub-steps when in contact).
  let ngx = bfx + afx;
  let ngy = bfy + afy;
  let ngz = bfz + afz;

  const w0x = w.x;
  const w0y = w.y;
  const w0z = w.z;
  body.wx = w0x;
  body.wy = w0y;
  body.wz = w0z;
  let qNew: Quat = vessel.q;
  let mNew: number[] = m;
  // A state given as an offset from the island's reference point is far from every surface: no probe is asked.
  const probeNear = origin !== undefined ? noContactBroadphase(vessel, st) : contactBroadphase(vessel, st, env, dt, opts?.support !== undefined);
  const over = Math.min(opts?.clearance ?? Infinity, opts?.above?.() ?? Infinity);
  if (over < vessel.groundClearance) vessel.groundClearance = Math.max(0, over);
  ctx.probeNear = probeNear;
  const near = probeNear || (opts !== undefined && opts.pairContact === true);
  let cOut: ContactOut = contactOut;
  if (st.buried && !predict) {
    // Entirely below the terrain (it got past the probes, e.g. at extreme speed): an impact.
    const all: number[] = [];
    for (let i = 0; i < vessel.parts.length; i++) all.push(i);
    destroyParts(vessel, all, 'impact', ctx);
    return ctx;
  }
  const contact = vessel.contact;

  if (!near) {
    // -------------------------------------------------------------- free flight: RK4 + attitude
    ctx.path = 'free';
    sOrigin = origin !== undefined;
    if (origin !== undefined) {
      sRx = origin.r.x;
      sRy = origin.r.y;
      sRz = origin.r.z;
      sRVx = origin.v.x;
      sRVy = origin.v.y;
      sRVz = origin.v.z;
      const o2 = sRx * sRx + sRy * sRy + sRz * sRz;
      const ok = -env.mu / (o2 * Math.sqrt(o2));
      sRAx = ok * sRx;
      sRAy = ok * sRy;
      sRAz = ok * sRz;
    }
    sTau = 0;
    sEnv = env;
    sVessel = vessel;
    sSt = st;
    sM = m;
    sInAir = inAir;
    sBfx = m[0]! * bfx + m[1]! * bfy + m[2]! * bfz;
    sBfy = m[3]! * bfx + m[4]! * bfy + m[5]! * bfz;
    sBfz = m[6]! * bfx + m[7]! * bfy + m[8]! * bfz;
    sInvMass = invMass;
    const h2 = dt / 2;
    accel(rcx, rcy, rcz, vcx, vcy, vcz);
    const k1x = acc[0]!;
    const k1y = acc[1]!;
    const k1z = acc[2]!;
    const v2x = vcx + k1x * h2;
    const v2y = vcy + k1y * h2;
    const v2z = vcz + k1z * h2;
    sTau = h2;
    accel(rcx + vcx * h2, rcy + vcy * h2, rcz + vcz * h2, v2x, v2y, v2z);
    const k2x = acc[0]!;
    const k2y = acc[1]!;
    const k2z = acc[2]!;
    const v3x = vcx + k2x * h2;
    const v3y = vcy + k2y * h2;
    const v3z = vcz + k2z * h2;
    accel(rcx + v2x * h2, rcy + v2y * h2, rcz + v2z * h2, v3x, v3y, v3z);
    const k3x = acc[0]!;
    const k3y = acc[1]!;
    const k3z = acc[2]!;
    const v4x = vcx + k3x * dt;
    const v4y = vcy + k3y * dt;
    const v4z = vcz + k3z * dt;
    sTau = dt;
    accel(rcx + v3x * dt, rcy + v3y * dt, rcz + v3z * dt, v4x, v4y, v4z);
    const s6 = dt / 6;
    rcx += s6 * (vcx + 2 * v2x + 2 * v3x + v4x);
    rcy += s6 * (vcy + 2 * v2y + 2 * v3y + v4y);
    rcz += s6 * (vcz + 2 * v2z + 2 * v3z + v4z);
    vcx += s6 * (k1x + 2 * k2x + 2 * k3x + acc[0]!);
    vcy += s6 * (k1y + 2 * k2y + 2 * k3y + acc[1]!);
    vcz += s6 * (k1z + 2 * k2z + 2 * k3z + acc[2]!);

    integrateRate(vessel, btx + atx, bty + aty, btz + atz, dt, 2, body);
    qNew = quat.normalize(quat.mul(vessel.q, quat.fromRotVec({ x: body.wx * dt, y: body.wy * dt, z: body.wz * dt })));
    mNew = mat3.fromQuat(qNew) as number[];
    contact.anyContact = false;
    contact.maxForce = 0;
    contact.waterSubmersion = st.runs.afloat;
    hangRuns(vessel, st, env, step, channels);
  } else {
    // -------------------------------------------------------------- contact / buoyancy sub-steps
    ctx.path = 'substep';
    const lockstep = opts !== undefined ? opts.lockstep : undefined;
    // A vessel that sub-steps alone uses the module's scratch; one of a lockstep group has a run of its own,
    // because the runs of the group are advanced in turn.
    const run = lockstep !== undefined ? newRun(true) : soloRun;
    const b = run.body;
    run.vessel = vessel;
    run.st = st;
    run.env = env;
    run.events = predict ? unconfirmed : ctx.events;
    run.h = dt / CONTACT_SUBSTEPS;
    run.count = CONTACT_SUBSTEPS;
    run.inAir = inAir;
    run.rho = rho;
    run.bfx = bfx;
    run.bfy = bfy;
    run.bfz = bfz;
    run.btx = btx;
    run.bty = bty;
    run.btz = btz;
    run.invMass = invMass;
    run.dx = run.dy = run.dz = 0;
    run.step = st.runs.contact.length > 0 ? { ...step, events: run.events } : step;
    run.channel = channels;
    run.support = opts?.support ?? null;
    run.track = opts?.track ?? null;
    run.footing = opts?.support !== undefined && opts.surfaces !== undefined ? { support: opts.support, surfaces: opts.surfaces } : null;
    b.rx = rcx;
    b.ry = rcy;
    b.rz = rcz;
    b.vx = vcx;
    b.vy = vcy;
    b.vz = vcz;
    b.m = m;
    b.wx = w0x;
    b.wy = w0y;
    b.wz = w0z;
    run.q = vessel.q;
    run.sumx = 0;
    run.sumy = 0;
    run.sumz = 0;
    run.maxForce = 0;
    run.any = false;
    run.submerged = 0;
    run.offset = origin !== undefined;
    run.pair = opts !== undefined && opts.pairContact === true && opts.pairFree === true;
    if (origin !== undefined) {
      run.ox = origin.r.x;
      run.oy = origin.r.y;
      run.oz = origin.r.z;
      run.ovx = origin.v.x;
      run.ovy = origin.v.y;
      run.ovz = origin.v.z;
      const o2 = run.ox * run.ox + run.oy * run.oy + run.oz * run.oz;
      const ok = -env.mu / (o2 * Math.sqrt(o2));
      run.oax = ok * run.ox;
      run.oay = ok * run.oy;
      run.oaz = ok * run.oz;
    }
    cOut = run.out;
    cOut.crashedParts.length = 0;
    cOut.collapsedLegs.length = 0;
    cOut.trodden.length = 0;
    unconfirmed.length = 0;
    if (lockstep !== undefined) lockstep(run);
    else {
      for (let i = 0; i < CONTACT_SUBSTEPS; i++) {
        substepForces(run, i);
        substepIntegrate(run, i);
      }
    }
    rcx = b.rx;
    rcy = b.ry;
    rcz = b.rz;
    vcx = b.vx;
    vcy = b.vy;
    vcz = b.vz;
    qNew = run.q;
    mNew = b.m;
    body.wx = b.wx;
    body.wy = b.wy;
    body.wz = b.wz;
    ngx = run.sumx / CONTACT_SUBSTEPS;
    ngy = run.sumy / CONTACT_SUBSTEPS;
    ngz = run.sumz / CONTACT_SUBSTEPS;
    contact.anyContact = run.any;
    contact.maxForce = run.maxForce;
    contact.waterSubmersion = st.buoyVolume > 0 ? run.submerged / st.buoyVolume : st.runs.afloat;
  }

  // ------------------------------------------------------------------ write back (origin from the CoM)
  vessel.q = qNew;
  w.x = body.wx;
  w.y = body.wy;
  w.z = body.wz;
  const n = mNew;
  r.x = rcx - (n[0]! * com.x + n[1]! * com.y + n[2]! * com.z);
  r.y = rcy - (n[3]! * com.x + n[4]! * com.y + n[5]! * com.z);
  r.z = rcz - (n[6]! * com.x + n[7]! * com.y + n[8]! * com.z);
  const ocx = w.y * com.z - w.z * com.y;
  const ocy = w.z * com.x - w.x * com.z;
  const ocz = w.x * com.y - w.y * com.x;
  v.x = vcx - (n[0]! * ocx + n[1]! * ocy + n[2]! * ocz);
  v.y = vcy - (n[3]! * ocx + n[4]! * ocy + n[5]! * ocz);
  v.z = vcz - (n[6]! * ocx + n[7]! * ocy + n[8]! * ocz);

  // (Before heat, load and crew are judged by it.)
  if (!sound(vessel)) {
    ctx.broken = true;
    return ctx;
  }

  // ------------------------------------------------------------------ g-load
  vessel.properAccel.x = ngx * invMass;
  vessel.properAccel.y = ngy * invMass;
  vessel.properAccel.z = ngz * invMass;
  let gNow = Math.sqrt(ngx * ngx + ngy * ngy + ngz * ngz) * invMass;
  if (st.seats.length > 0) {
    // The crew feel the acceleration of their seats: CoM value plus the centripetal and tangential terms
    // of the rotation (mean angular acceleration of this step), worst seat.
    const alx = (w.x - w0x) / dt;
    const aly = (w.y - w0y) / dt;
    const alz = (w.z - w0z) / dt;
    const ax0 = ngx * invMass;
    const ay0 = ngy * invMass;
    const az0 = ngz * invMass;
    gNow = 0;
    for (let k = 0; k < st.seats.length; k += 3) {
      const sx = st.seats[k]! - com.x;
      const sy = st.seats[k + 1]! - com.y;
      const sz = st.seats[k + 2]! - com.z;
      const ux = w.y * sz - w.z * sy;
      const uy = w.z * sx - w.x * sz;
      const uz = w.x * sy - w.y * sx;
      const gx = ax0 + (w.y * uz - w.z * uy) + (aly * sz - alz * sy);
      const gy = ay0 + (w.z * ux - w.x * uz) + (alz * sx - alx * sz);
      const gz = az0 + (w.x * uy - w.y * ux) + (alx * sy - aly * sx);
      const gs = Math.sqrt(gx * gx + gy * gy + gz * gz);
      if (gs > gNow) gNow = gs;
    }
  }
  gNow /= G0;
  vessel.gLoad += (gNow - vessel.gLoad) * (1 - Math.exp(-dt / G_FILTER_TAU));

  // ------------------------------------------------------------------ surface state and sleep
  if (contact.anyContact) vessel.airborneTime = 0;
  else vessel.airborneTime += dt;
  const gx = vcx - (sp.y * rcz - sp.z * rcy);
  const gy = vcy - (sp.z * rcx - sp.x * rcz);
  const gz = vcz - (sp.x * rcy - sp.y * rcx);
  const groundSpeed = Math.sqrt(gx * gx + gy * gy + gz * gz);
  // How it goes over what it stands on, and how that turns.
  const on = opts?.restsOn?.() ?? null;
  let slip = groundSpeed;
  let tx = sp.x;
  let ty = sp.y;
  let tz = sp.z;
  if (on !== null) {
    ({ x: tx, y: ty, z: tz } = quat.rotate(on.r, on.w));
    const dx = rcx - on.o.x;
    const dy = rcy - on.o.y;
    const dz = rcz - on.o.z;
    slip = Math.hypot(vcx - on.v.x - (ty * dz - tz * dy), vcy - on.v.y - (tz * dx - tx * dz), vcz - on.v.z - (tx * dy - ty * dx));
  }
  const floating = contact.waterSubmersion > 0;
  if (!floating && vessel.airborneTime > 1) vessel.inWater = false;
  if (floating && groundSpeed < SPLASH_SPEED) {
    vessel.splashTimer += dt;
    // Predict mode: the splashdown is confirmed by the server's state, never here.
    if (!predict && vessel.splashTimer >= SPLASH_TIME && vessel.surface !== 'splashed') {
      vessel.surface = 'splashed';
      modulesAfloat(vessel, st, env.ut, ctx.events);
    }
  } else {
    vessel.splashTimer = 0;
    if (!floating && vessel.surface === 'splashed') vessel.surface = 'none';
  }
  if (vessel.surface !== 'splashed') vessel.surface = (contact.anyContact || on !== null) && slip < SPLASH_SPEED ? 'landed' : 'none';

  // ------------------------------------------------------------------ thermal and failures
  overheated.length = 0;
  stepThermal(vessel, st, env, rho, speed, hx, hy, hz, airTemp, dt, overheated, predict);
  let structureChanged = false;
  if (predict) {
    // Threshold outcomes are the server's: a leg does not collapse and nothing is crushed here.
    cOut.collapsedLegs.length = 0;
    cOut.crashedParts.length = 0;
  }
  if (near && cOut.collapsedLegs.length > 0) collapseLegs(vessel, cOut.collapsedLegs, ctx);
  if (near && cOut.crashedParts.length > 0) {
    const crashed = cOut.crashedParts.slice();
    cOut.crashedParts.length = 0;
    destroyParts(vessel, crashed, 'impact', ctx);
    structureChanged = true;
  }
  if (!structureChanged && overheated.length > 0) {
    destroyParts(vessel, overheated.slice(), 'overheat', ctx);
    structureChanged = true;
  }
  if (!structureChanged && !vessel.destroyed) checkLoads(vessel, dt, ctx);
  if (vessel.destroyed || structureChanged) return ctx;

  // Sleep: resting on the ground or on something under way, slow against it, not turning against it, nothing thrusting or pending, for the rules' time.
  // THE COUNT IS BOTH SIDES', THE SLEEP THE SERVER'S (the lead's ruling 5 of netcode-client-17):
  // a predicting replica counts the rest by the same rule - continuous state of the vessel, like the splash timer or a
  // temperature, which it holds to the bit wherever it holds the vessel to the bit - and NEVER PUTS THE VESSEL TO SLEEP: the
  // decision is a threshold outcome, and the server's island tells it at its tick (the `asleep` outcome, the member whole:
  // its hold, surface, anchor and count). (A replica may hold a vessel the server follows through a contact only within the
  // tolerances, and there it would decide another tick: docs/handoff/contact-docking.md 30.2.)
  if (!floating && vessel.thrust === 0 && !anyPending(vessel) && !modulesMoving(st)) {
    const rules = opts?.rest ?? SUPPORT_RULES;
    const wrx = w.x - (n[0]! * tx + n[3]! * ty + n[6]! * tz);
    const wry = w.y - (n[1]! * tx + n[4]! * ty + n[7]! * tz);
    const wrz = w.z - (n[2]! * tx + n[5]! * ty + n[8]! * tz);
    if ((contact.anyContact || on !== null) && slip < rules.restSpeed && Math.sqrt(wrx * wrx + wry * wry + wrz * wrz) < rules.restRate) {
      vessel.restTimer += dt;
      if (!predict && vessel.restTimer >= rules.restTime && !(opts !== undefined && opts.groupRest === true)) fallAsleep(vessel, env, dt);
    } else {
      vessel.restTimer = 0;
    }
  } else {
    vessel.restTimer = 0;
  }
  if (!predict && st.runs.afloat > 0 && !(opts !== undefined && opts.groupRest === true)) makeFast(vessel, env, dt, bare?.mp ?? mp);
  return ctx;
}

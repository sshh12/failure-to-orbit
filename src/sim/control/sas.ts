/**
 * SAS (sim-design 7.6): attitude hold only. Stability capture / re-capture, direction hold toward a
 * direction supplied by the orchestrator, gain scheduling by the current torque authority, deadband,
 * per-axis player override, fine control - plus authority-aware anti-windup:
 *
 * Every step the external (aerodynamic + parachute) torque that the vessel would feel AT THE TARGET
 * ATTITUDE is evaluated per axis from the same force model the dynamics use. Where it exceeds what the
 * actuators can deliver, holding the target is impossible; the hold weight of that axis then fades to
 * zero (rate damping only) and returns, with hysteresis, when the authority is back. A lifting capsule
 * held "retrograde" therefore rides its aerodynamic trim and keeps its RCS for roll.
 */
import type { ControlInputs } from '@/core/contracts/controls';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import type { Vec3 } from '@/core/math/vec3';
import { aeroOut, evalAero } from '../dynamics/aero';
import type { Structure } from '../vessel/structure';
import type { Vessel } from '../vessel/types';
import { authority } from './allocation';

export const SAS_TAU_ANGLE = 1.5;
export const SAS_TAU_RATE = 0.3;
/** Fraction of the available angular acceleration that the rate profile plans with. */
export const SAS_ACCEL_MARGIN = 0.6;
export const FINE_CONTROL_SCALE = 0.3;
/** The angle loop is slowed by this multiple of what the rate loop is: it must stay the slower of the two. */
const LAG_ANGLE = 3;
/** Integral time of the hold loop, s, and the error band in which it acts. */
export const SAS_TAU_INTEGRAL = 4;
const INTEGRAL_ZONE = 3 * DEG;
const INTEGRAL_MAX_RATE = 0.3 * DEG;
/** The time in which the integral is given up where thrusters have brought the error within their band, s. */
const INTEGRAL_RUN_DOWN = 0.5;
const DEADBAND_ANGLE = 0.05 * DEG;
/** So slow that a craft takes minutes to cross the angle's deadband: the thrusters are not to catch it at one edge after the other. */
const DEADBAND_RATE = 0.001 * DEG;
/** The error that an axis held by thrusters is left with: half the deadband, so that what a push leaves over still ends within it. */
const QUIET_ANGLE = 0.5 * DEADBAND_ANGLE;
const RECAPTURE_RATE = 0.5 * DEG;
const RECAPTURE_TIME = 1.0;
/** Hysteresis band of the hold weight against rho = |external torque at target| / authority. */
const HOLD_RELEASE_LO = 0.6;
const HOLD_RELEASE_HI = 1.0;
const HOLD_RETURN_LO = 0.35;
const HOLD_RETURN_HI = 0.7;
const HOLD_FADE_RATE = 1.0;
const HOLD_RETURN_RATE = 0.5;
/** Below this dynamic pressure no external torque is evaluated. */
const MIN_Q_FOR_ESTIMATE = 0.5;
/** Coordinated-roll feed-forward needs the airflow to have this much component along the roll axis. */
const COORDINATED_ROLL_MIN_AXIAL = 0.3;
/** Rate deadband of an axis whose hold is released (rate damping only), rad/s. */
const RELEASED_RATE_DEADBAND = 0.5 * DEG;

const smooth = (e0: number, e1: number, x: number): number => {
  const t = x <= e0 ? 0 : x >= e1 ? 1 : (x - e0) / (e1 - e0);
  return t * t * (3 - 2 * t);
};

/** Share of its authority a craft is taken to stop with at least: one that its engines push round harder than that turns slowly. */
const LEAST_BRAKE = 0.05;
/** The fastest rate from which `angle` is enough to stop in, when the brake (rad/s^2) takes hold `lag` seconds late. */
const stoppable = (brake: number, lag: number, angle: number): number => brake * (Math.sqrt(lag * lag + (2 * angle) / brake) - lag);

/** What is left of `x` beyond a band of `d` on either side of nothing. */
const beyond = (x: number, d: number): number => (x > d ? x - d : x < -d ? x + d : 0);
/** The part of an error that thrusters are asked for: all of it outside the deadband, and from there in less and less, down to nothing. */
const worthAPush = (x: number): number => (Math.abs(x) < DEADBAND_ANGLE ? (beyond(x, QUIET_ANGLE) * DEADBAND_ANGLE) / (DEADBAND_ANGLE - QUIET_ANGLE) : x);

/** Result of the SAS for this step: normalised torque command per VES axis (x pitch, y roll, z -yaw). */
export const sasOut = { ux: 0, uy: 0, uz: 0 };

const theta = [0, 0, 0];
const u = [0, 0, 0];
const inp = [0, 0, 0];
const rate = [0, 0, 0];
const ref = [0, 0, 0];
const turn = [0, 0, 0];

export function setSasEnabled(vessel: Vessel, on: boolean): void {
  if (on && !vessel.sas.enabled) vessel.sas.hasTarget = false;
  vessel.sas.enabled = on;
}

export function setSasMode(vessel: Vessel, mode: Vessel['sas']['mode']): void {
  if (vessel.sas.mode !== mode) {
    vessel.sas.hasTarget = false;
    vessel.sas.integral[0] = vessel.sas.integral[1] = vessel.sas.integral[2] = 0;
    vessel.sas.hold[0] = vessel.sas.hold[1] = vessel.sas.hold[2] = 1;
  }
  vessel.sas.mode = mode;
  if (mode === 'stability') vessel.sas.holdDir = null;
}

/**
 * Direction (unit, BCI/ROOT axes) that the nose is held to: that of the mode, or of the law of a station. The orchestrator
 * sets it every step; null holds the attitude it has. `turn` is how fast that direction itself goes round (rad/s, same axes),
 * for the next step alone: thrusters then carry the nose along with it instead of behind it.
 */
export function setSasHoldDirection(vessel: Vessel, dir: Vec3 | null, turn: Vec3 | null = null): void {
  vessel.sas.holdDir = dir ? { x: dir.x, y: dir.y, z: dir.z } : null;
  vessel.sas.holdTurn = dir && turn ? { x: turn.x, y: turn.y, z: turn.z } : null;
}

/**
 * Compute the torque command for this step into sasOut and vessel.appliedControls.
 * (vax, vay, vaz): air-relative velocity of the CoM in VES; rho: air density; qDyn: dynamic pressure.
 * computeAuthority() must have run for this craft in this step, unless it is held: then the hold lets go.
 */
export function sasUpdate(vessel: Vessel, st: Structure, controls: ControlInputs, rho: number, qDyn: number, vax: number, vay: number, vaz: number, dt: number): void {
  const sas = vessel.sas;
  const scale = vessel.fineControl ? FINE_CONTROL_SCALE : 1;
  const clampUnit = (x: number): number => (x < -1 ? -1 : x > 1 ? 1 : Number.isFinite(x) ? x : 0);
  inp[0] = clampUnit(controls.pitch) * scale;
  inp[1] = clampUnit(controls.roll) * scale;
  inp[2] = -clampUnit(controls.yaw) * scale;
  rate[0] = vessel.w.x;
  rate[1] = vessel.w.y;
  rate[2] = vessel.w.z;
  u[0] = inp[0]!;
  u[1] = inp[1]!;
  u[2] = inp[2]!;

  // (Of the step it was given for and no other: what is saved of a craft between two steps knows nothing of it.)
  const markTurn = sas.holdTurn;
  sas.holdTurn = null;

  // Resting on the ground or floating with the engines out, the SAS lets go: it must not push against the
  // surface (and keep thrusters firing) for an attitude error it cannot remove.
  let engineLit = false;
  for (let i = 0; i < st.fitted.engine.length; i++) if (st.fitted.engine[i]!.rt.lit) engineLit = true;
  const resting = (vessel.surface === 'landed' || vessel.surface === 'splashed' || vessel.contact.waterSubmersion > 0) && !engineLit;
  const active = sas.enabled && st.sasAvailable && vessel.hold === null && vessel.crewAlive && !resting;
  if (!active) {
    sas.integral[0] = sas.integral[1] = sas.integral[2] = 0;
    sas.hasTarget = false;
    sas.hold[0] = sas.hold[1] = sas.hold[2] = 1;
  } else {
    const direction = sas.holdDir !== null;
    // Error rotation vector in VES.
    let rollFree = false;
    turn[0] = turn[1] = turn[2] = 0;
    if (direction) {
      const d = quat.rotateInv(vessel.q, sas.holdDir!);
      const ax = d.z;
      const az = -d.x;
      const s = Math.hypot(ax, az);
      if (s < 1e-9) {
        theta[0] = d.y < 0 ? Math.PI : 0;
        theta[2] = 0;
      } else {
        const ang = Math.atan2(s, d.y);
        theta[0] = (ax / s) * ang;
        theta[2] = (az / s) * ang;
      }
      theta[1] = 0;
      rollFree = true;
      if (markTurn) {
        const w = quat.rotateInv(vessel.q, markTurn);
        turn[0] = w.x;
        turn[2] = w.z;
      }
      sas.hasTarget = false;
      // The re-capture after a stick input belongs to the stability hold. Left pending it would damp its axis for
      // as long as the direction is held: a hold chosen just after a tap of the stick would never steer.
      for (let i = 0; i < 3; i++) {
        sas.inputActive[i] = false;
        sas.releaseTimer[i] = -1;
      }
    } else {
      if (!sas.hasTarget) {
        sas.target = quat.clone(vessel.q);
        sas.hasTarget = true;
      }
      // Player input: the axis is released from the hold; the target is re-captured once it has settled.
      for (let i = 0; i < 3; i++) {
        if (inp[i] !== 0) {
          sas.inputActive[i] = true;
          sas.releaseTimer[i] = 0;
        } else if (sas.inputActive[i]) {
          sas.releaseTimer[i] = sas.releaseTimer[i]! + dt;
          if (Math.abs(rate[i]!) < RECAPTURE_RATE || sas.releaseTimer[i]! >= RECAPTURE_TIME) {
            sas.inputActive[i] = false;
            sas.releaseTimer[i] = -1;
            sas.target = quat.clone(vessel.q);
          }
        }
      }
      const qe = quat.mul(quat.conj(vessel.q), sas.target);
      const rv = quat.toRotVec(qe);
      theta[0] = rv.x;
      theta[1] = rv.y;
      theta[2] = rv.z;
    }

    // External torque at the target attitude -> hold weights.
    let ex = 0;
    let ey = 0;
    let ez = 0;
    if (qDyn > MIN_Q_FOR_ESTIMATE) {
      const dq = quat.fromRotVec({ x: theta[0]!, y: theta[1]!, z: theta[2]! });
      const va = quat.rotateInv(dq, { x: vax, y: vay, z: vaz });
      evalAero(vessel, st, rho, va.x, va.y, va.z, 0, 0, 0, aeroOut);
      ex = aeroOut.tx;
      ey = aeroOut.ty;
      ez = aeroOut.tz;
    }
    sas.externalTorque[0] = ex;
    sas.externalTorque[1] = ey;
    sas.externalTorque[2] = ez;
    for (let i = 0; i < 3; i++) {
      const tauMax = vessel.authority[i]!;
      const ext = Math.abs(sas.externalTorque[i]!);
      const rho_i = tauMax > 0 ? ext / tauMax : ext > 0 ? Infinity : 0;
      const upper = 1 - smooth(HOLD_RELEASE_LO, HOLD_RELEASE_HI, rho_i);
      const lower = 1 - smooth(HOLD_RETURN_LO, HOLD_RETURN_HI, rho_i);
      let h = sas.hold[i]!;
      if (h > upper) h = Math.max(upper, h - HOLD_FADE_RATE * dt);
      else if (h < lower) h = Math.min(lower, h + HOLD_RETURN_RATE * dt);
      sas.hold[i] = h;
    }

    // Coordinated roll: a vessel riding its aerodynamic trim rolls ABOUT THE AIRFLOW, which shows up as
    // pitch/yaw body rates proportional to the roll rate. Those are not errors and must not be damped
    // away, so the rate reference of the pitch and yaw axes is the rotation about the air-relative
    // velocity that has the measured roll rate, weighted by how far the hold has been released.
    ref[0] = ref[1] = ref[2] = 0;
    const released = 1 - Math.min(sas.hold[0], sas.hold[2]);
    if (released > 0 && qDyn > MIN_Q_FOR_ESTIMATE) {
      const sp = Math.sqrt(vax * vax + vay * vay + vaz * vaz);
      const hy = sp > 0 ? vay / sp : 0;
      if (Math.abs(hy) > COORDINATED_ROLL_MIN_AXIAL) {
        const omega = (released * rate[1]!) / hy;
        ref[0] = (omega * vax) / sp;
        ref[2] = (omega * vaz) / sp;
      }
    }

    const I = vessel.mp.i;
    for (let i = 0; i < 3; i++) {
      if (inp[i] !== 0) {
        sas.integral[i] = 0;
        continue; // player override on this axis
      }
      const tauMax = vessel.authority[i]!;
      const inertia = I[i]!;
      if (!(tauMax > 0) || !(inertia > 0)) {
        u[i] = 0;
        continue;
      }
      const alpha = tauMax / inertia;
      // What the engines push the craft round by, and the air where it is to point, is known and taken out at once: an error that
      // calls for it would have to come first. (A nose that is let go rides on the air elsewhere: what the air does at the target
      // would roll the craft, and its lift with it.)
      const push = authority.push[i]! + Math.min(sas.hold[i]!, 1 - released) * sas.externalTorque[i]!;
      const trim = clampUnit(-push / tauMax);
      const damping = (rollFree && i === 1) || sas.inputActive[i];
      // An engine that takes longer to swing than twice the rate loop's time makes the craft answer late: the loop is slowed
      // by that much, and a turn is braked that much earlier. Otherwise the craft wags about its target through a whole burn.
      const lag = authority.useReserve[i] ? 0 : Math.max(0, authority.swing - 2 * SAS_TAU_RATE);
      const tauRate = SAS_TAU_RATE + lag;
      const tauAngle = SAS_TAU_ANGLE + LAG_ANGLE * lag;
      // A push of the thrusters costs propellant, one of the wheels and gimbals does not. Thrusters are asked only for the part of
      // an error that lies beyond a band, and for the part of a rate: a drift then ends at the band's edge. If they were asked
      // for the whole error as soon as it left the band, they would throw the craft back and have to catch it again, for ever.
      const paid = authority.useReserve[i];
      // The rate at which the craft stands still before its mark.
      let mark = ref[i]!;
      let wDes = 0;
      if (!damping) {
        const th = (paid ? worthAPush(theta[i]!) : theta[i]!) * sas.hold[i]!;
        // Engines or an air that push the craft round the way it turns leave that much less to stop it with.
        const left = 1 - (Math.sign(th) * push) / tauMax;
        const brake = SAS_ACCEL_MARGIN * alpha * Math.max(LEAST_BRAKE, left);
        const wLim = Math.min(st.maxRate, stoppable(brake, lag, Math.PI));
        if (paid) mark += Math.max(-wLim, Math.min(wLim, turn[i]! * sas.hold[i]!));
        const lim = Math.min(wLim, stoppable(brake, lag, Math.abs(th)));
        // Slow integral action near the target removes the offset a steady disturbance (thrust line off
        // the CoM) would leave. It only runs under full hold, so it cannot wind up against aerodynamics.
        // And only once the vessel has all but stopped near the target: an approach must not charge it.
        if (Math.abs(theta[i]!) < INTEGRAL_ZONE && sas.hold[i]! > 0.99 && Math.abs(rate[i]!) < INTEGRAL_MAX_RATE) {
          // At most the rate bias that asks for the full authority.
          const cap = alpha * tauRate * tauAngle * SAS_TAU_INTEGRAL;
          // (Within the deadband nothing is left to be removed. And within the thrusters' band nothing asks for the other way: what
          // the end of an approach did charge runs down there, or it would carry the nose past the mark.)
          let acc = sas.integral[i]! + (Math.abs(theta[i]!) < DEADBAND_ANGLE ? 0 : theta[i]! * dt);
          if (paid && Math.abs(theta[i]!) < QUIET_ANGLE) acc *= Math.max(0, 1 - dt / INTEGRAL_RUN_DOWN);
          if (acc > cap) acc = cap;
          else if (acc < -cap) acc = -cap;
          sas.integral[i] = acc;
        } else {
          sas.integral[i] = sas.integral[i]! * Math.max(0, 1 - dt);
        }
        wDes = th / tauAngle;
        if (wDes > lim) wDes = lim;
        else if (wDes < -lim) wDes = -lim;
        wDes += sas.integral[i]! / (tauAngle * SAS_TAU_INTEGRAL);
        if (wDes > wLim) wDes = wLim;
        else if (wDes < -wLim) wDes = -wLim;
        if (!paid && Math.abs(theta[i]!) < DEADBAND_ANGLE && Math.abs(rate[i]!) < DEADBAND_RATE && Math.abs(sas.integral[i]!) < DEADBAND_ANGLE * SAS_TAU_INTEGRAL) {
          u[i] = trim;
          continue;
        }
      } else if (Math.abs(rate[i]!) < DEADBAND_RATE) {
        u[i] = trim;
        continue;
      }
      const rateError = beyond(wDes + mark - rate[i]!, paid && !damping ? DEADBAND_RATE : 0);
      // An axis that has lost its hold only damps: a wider rate deadband keeps the thrusters off the
      // small motions the airflow itself drives.
      if (sas.hold[i]! < 0.5 && Math.abs(rateError) < RELEASED_RATE_DEADBAND) {
        u[i] = trim;
        continue;
      }
      u[i] = clampUnit(trim + rateError / (alpha * tauRate));
      // Thrusters give nothing at all below their least push, and strong ones would let a light craft drift far off. They give
      // that push instead, as long as one step of it does not turn the craft further than it is to turn. (Wheels do answer to
      // so little: where a craft has some, they are left to it until the error is out of the deadband.)
      const least = authority.least[i]!;
      const wanted = authority.main[i] === 0 || (!damping && Math.abs(theta[i]!) > DEADBAND_ANGLE);
      if (paid && wanted && Math.abs(u[i]!) < least && Math.abs(rateError) > least * alpha * dt) u[i] = Math.sign(rateError) * least;
    }
  }

  sasOut.ux = u[0]!;
  sasOut.uy = u[1]!;
  sasOut.uz = u[2]!;
  const ac = vessel.appliedControls;
  ac.pitch = u[0]!;
  ac.roll = u[1]!;
  ac.yaw = -u[2]!;
  ac.throttle = controls.throttle < 0 ? 0 : controls.throttle > 1 ? 1 : Number.isFinite(controls.throttle) ? controls.throttle : 0;
  ac.translate.x = clampUnit(controls.translate.x) * scale;
  ac.translate.y = clampUnit(controls.translate.y) * scale;
  ac.translate.z = clampUnit(controls.translate.z) * scale;
}

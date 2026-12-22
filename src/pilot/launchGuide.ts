/**
 * The launch guide: what a first-time pilot should do now, from the pad to orbit, one instruction at a time.
 *
 * It reads the snapshot only and holds no script: every answer follows from what the ship is doing, so it recovers
 * by itself when the player does something else. The recipe is one that a hand on the keys can fly with any vehicle:
 * tilt a little once clear of the pad, let the SAS follow the prograde marker (the airflow then stays on the nose
 * and gravity turns the rocket), then hold the nose at the pitch the upper stage needs. Vehicles differ in data the
 * snapshot states (thrust, stages, air loads), never by name.
 *
 * An instruction names an ACT, not a key: the interface puts the player's own binding beside it.
 */
import type { SasMode } from '@/core/contracts/controls';
import type { SimSnapshot, StageInfo, VesselSnapshot } from '@/core/contracts/sim';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { above, horizon, horizontalOf } from './generic/common';
import { circularisationDeltaV, insertionPitch } from './guidance';

/** A stick deflection as the keys give it: one axis, one way. */
export type StickKey = 'pitchUp' | 'pitchDown' | 'yawLeft' | 'yawRight';

export type GuideAct =
  | { kind: 'throttle'; lever: 0 | 1 }
  | { kind: 'throttleDown' }
  | { kind: 'stage' }
  | { kind: 'sasOn' }
  | { kind: 'sas'; mode: SasMode }
  | { kind: 'rcsOn' }
  /** Short taps of a stick key; `hold`: keep it down, the ship is slow to answer. */
  | { kind: 'steer'; key: StickKey; hold: boolean };

export type GuideStep =
  | 'sas'
  | 'throttle'
  | 'ignite'
  | 'ignition'
  | 'climb'
  | 'tilt'
  | 'settle'
  | 'prograde'
  | 'turn'
  | 'burnout'
  | 'nextEngine'
  | 'jettison'
  | 'hold'
  | 'pitch'
  | 'upper'
  | 'cut'
  | 'rcs'
  | 'coast'
  | 'burn'
  | 'burning'
  | 'orbit'
  | 'airload'
  | 'overspeed'
  | 'tooFlat'
  | 'spent';

/** What the card says now. `act` null = nothing to press; `progress` 0..1 = how far the wait or the correction is. */
export interface GuideAdvice {
  step: GuideStep;
  /** Which of `GUIDE_STAGES` the flight is in (its index). */
  stage: number;
  tone: 'do' | 'wait' | 'warn' | 'done';
  title: string;
  text: string;
  act: GuideAct | null;
  progress: number | null;
}

/** The flight as the card's strip shows it. */
export const GUIDE_STAGES = ['Lift-off', 'Tilt', 'Climb', 'Upper stage', 'Coast', 'Circularise', 'Orbit'] as const;
const LIFT_OFF = 0;
const TILT = 1;
const CLIMB = 2;
const UPPER = 3;
const COAST = 4;
const CIRCULARISE = 5;
const ORBIT = 6;

export interface LaunchGuideOptions {
  /** Altitude the climb is aimed at, m (default 200 km). */
  targetAltitude?: number;
  /** An orbit whose periapsis is at least this high stays up, m (default 150 km). */
  safePeriapsis?: number;
  /** Air load (dynamic pressure x angle of attack, Pa rad) the weakest joint of the vehicle takes, from its parts (default 3000). */
  airLoadLimit?: number;
}

/** The first tilt: its angle from the vertical and the height where it begins, m. */
const TILT_ANGLE = 10 * DEG;
const TILT_HEIGHT = 1000;
/** The prograde hold takes over from this height, m: lower, the turn is still too quick for a rocket with little thrust to spare. */
const PROGRADE_HEIGHT = 3000;
/** The nose may be this far off the airflow when the prograde hold is chosen. */
const PROGRADE_WITHIN = 6 * DEG;
/** A tilt may spend this share of the air load the joints take. */
const TILT_LOAD_SHARE = 0.4;
/** Air loads from this share of the limit are a warning. */
const WARN_LOAD_SHARE = 0.6;
/** Dynamic pressure that no sound climb reaches, Pa. */
const OVERSPEED_Q = 45000;
/** Under this dynamic pressure, Pa, and above this altitude, m, the nose may leave the airflow and shells may be dropped. */
const THIN_AIR_Q = 400;
const THIN_AIR_ALTITUDE = 55000;
/** Seconds a stage's engines may take from the press to thrust (separation, delays, spool-up). */
const LIGHTING_TIME = 7;
/** A pitch correction is asked for this far off the wanted pitch, to a round number, and is over this close to that. */
const PITCH_ASK = 6 * DEG;
/** Time constant of the pitch law for a hand on the keys, s. */
const HAND_TAU = 35;
const PITCH_ROUND = 5 * DEG;
const PITCH_DONE = 1.5 * DEG;
/** The nose is at rest under this rate, rad/s. */
const PITCH_REST = 0.4 * DEG;
/** A stick key is let go this many seconds of turning early: the ship keeps turning until the SAS has stopped it. */
const STICK_LEAD = 1.2;
/** A ship that still turns slower than this, rad/s, after this long of tapping, s, wants the key held down. */
const SLUGGISH_RATE = 1 * DEG;
const SLUGGISH_TIME = 3;
/** For this long after a stage was fired its engines may flicker as they light, s. */
const SETTLING_TIME = 3;
/**
 * A coast begins above this altitude, m, and leaves at least this long to do nothing, s. It is only offered where
 * the burn at the apoapsis is short, s: a weak engine must burn all the way, steered, or its orbit comes out lopsided.
 */
const COAST_ALTITUDE = 80000;
const COAST_MIN_TIME = 45;
const APOAPSIS_BURN_MAX = 60;
/** The burn at the apoapsis is announced this many seconds before it. */
const BURN_LEAD = 5;

const km = (m: number): string => `${Math.round(m / 1000)} km`;
const degrees = (rad: number): string => `${Math.round(rad / DEG)}°`;

export class LaunchGuide {
  private readonly target: number;
  private readonly safePeriapsis: number;
  private readonly loadLimit: number;
  private vesselId: string | null = null;
  /** Altitude of the pad, m (what "height" is counted from); null when the flight was joined in the air. */
  private padAltitude: number | null = null;
  private tilted = false;
  /** The pitch asked for, rad, while a correction is under way. */
  private pitchGoal: number | null = null;
  private coasting = false;
  private circularising = false;
  /** When the stick was first asked for in the turn under way, s; null while it is not. */
  private steerSince: number | null = null;
  private holding = false;
  private steered = false;
  private firedStages = 0;
  private lastStageUt = -Infinity;

  constructor(options: LaunchGuideOptions = {}) {
    this.target = options.targetAltitude ?? 200_000;
    this.safePeriapsis = options.safePeriapsis ?? 150_000;
    this.loadLimit = options.airLoadLimit ?? 3000;
  }

  /** The advice for this snapshot; null when the guide has nothing to say (no ship, or one that is not on its way to orbit). */
  update(s: SimSnapshot): GuideAdvice | null {
    const v = s.vessels.find((x) => x.id === s.activeVesselId);
    if (!v || !v.controllable) return null;
    if (v.id !== this.vesselId) this.begin(v, s);
    this.steered = false;
    const advice = this.advise(s, v);
    if (!this.steered) this.steerSince = null;
    return advice;
  }

  private advise(s: SimSnapshot, v: VesselSnapshot): GuideAdvice | null {
    const r = s.readouts;
    const next = s.staging.nextStage;
    if (next !== this.firedStages) {
      if (next > this.firedStages) this.lastStageUt = s.simUt;
      this.firedStages = next;
    }
    if (v.situation === 'prelaunch') return this.onPad(s);
    if (v.situation === 'landed' || v.situation === 'splashed') return null;
    return this.inFlight(s, v);
  }

  private begin(v: VesselSnapshot, s: SimSnapshot): void {
    this.vesselId = v.id;
    this.padAltitude = v.situation === 'prelaunch' ? s.readouts.altitudeAsl : null;
    this.tilted = this.coasting = this.circularising = false;
    this.pitchGoal = this.steerSince = null;
    this.firedStages = s.staging.nextStage;
    this.lastStageUt = -Infinity;
  }

  private onPad(s: SimSnapshot): GuideAdvice {
    const r = s.readouts;
    this.padAltitude = r.altitudeAsl;
    if (!r.sasEnabled) return say('sas', LIFT_OFF, 'do', 'Switch the SAS on', 'It holds the rocket steady. Without it the rocket tumbles and breaks up.', { kind: 'sasOn' });
    if (r.throttle < 0.95) return say('throttle', LIFT_OFF, 'do', 'Open the throttle', 'Full power. The engines light when you fire the first stage.', { kind: 'throttle', lever: 1 });
    if (this.firedStages === 0) return say('ignite', LIFT_OFF, 'do', 'Lift off', 'Fire the first stage: the engines light and the clamps let go by themselves.', { kind: 'stage' });
    return say('ignition', LIFT_OFF, 'wait', 'Engines lighting', 'The clamps let go when there is enough thrust. Do not press again: that would drop the first stage.');
  }

  private inFlight(s: SimSnapshot, v: VesselSnapshot): GuideAdvice {
    const r = s.readouts;
    if (r.periapsisAltitude >= this.safePeriapsis) {
      this.circularising = false;
      if (r.thrust > 0) return say('cut', ORBIT, 'do', 'Cut the engines', 'You are fast enough: this orbit stays up.', { kind: 'throttle', lever: 0 });
      return say('orbit', ORBIT, 'done', 'You are in orbit', `${km(r.periapsisAltitudeAsl)} by ${km(r.apoapsisAltitudeAsl)}. You can let go: the ship stays up here by itself.`);
    }
    const height = r.altitudeAsl - (this.padAltitude ?? 0);
    const upperStage = s.staging.stages.filter((x, i) => i < this.firedStages && x.thrustVac > 0).length >= 2;
    const thin = r.dynamicPressure < THIN_AIR_Q && r.altitudeAsl > THIN_AIR_ALTITUDE;
    const stage = this.coasting ? COAST : this.circularising ? CIRCULARISE : upperStage ? UPPER : height < PROGRADE_HEIGHT || !this.tilted ? (height < TILT_HEIGHT ? LIFT_OFF : TILT) : CLIMB;

    if (!r.sasEnabled) return say('sas', stage, 'warn', 'The SAS is off', 'Switch it on before the rocket starts to tumble.', { kind: 'sasOn' });
    const danger = this.danger(s, v, stage, height);
    if (danger) return danger;
    if (this.circularising) return this.circularise(s, v);
    if (this.coasting) return this.coast(s);
    const power = this.power(s, stage, thin);
    if (power) return power;
    // Out of the thick air the climb is steered; until then the airflow must stay on the nose.
    if (thin || (upperStage && r.dynamicPressure < 4 * THIN_AIR_Q)) return this.upper(s, v);
    return this.boost(s, v, height);
  }

  /** The classic mistakes low in the air, most urgent first. */
  private danger(s: SimSnapshot, v: VesselSnapshot, stage: number, height: number): GuideAdvice | null {
    const r = s.readouts;
    const q = r.dynamicPressure;
    // (Where the nose will be a second from now: a warning at the breaking point is too late.)
    if (q * (Math.abs(r.angleOfAttack) + turnRate(v)) > WARN_LOAD_SHARE * this.loadLimit) {
      return say('airload', stage, 'warn', 'Nose into the airflow', 'The rocket is flying sideways through thick air and will break. Follow the prograde marker.', { kind: 'sas', mode: 'prograde' });
    }
    if (q > OVERSPEED_Q) return say('overspeed', stage, 'warn', 'Too fast, too low', 'The air is tearing at the rocket. Ease the throttle until it has climbed higher.', { kind: 'throttleDown' });
    if (height > 200 && r.verticalSpeed < 0 && q > THIN_AIR_Q && r.thrust > 0) {
      return say('tooFlat', stage, 'warn', 'You are losing height', 'The tilt was too much too early. Raise the nose gently, in short taps.', this.steer(s, this.up(s)));
    }
    return null;
  }

  /** Throttle and staging; null while the engines run as they should. */
  private power(s: SimSnapshot, stage: number, thin: boolean): GuideAdvice | null {
    const r = s.readouts;
    const { stages } = s.staging;
    const next = stages[this.firedStages] ?? null;
    if (this.firedStages > 1 && s.simUt - this.lastStageUt < SETTLING_TIME) return say('nextEngine', stage, 'wait', 'Next engine lighting', 'It takes a few seconds after the old stage has gone. Do not press again.');
    if (r.thrust > 0) {
      if (thin && s.simUt - this.lastStageUt > LIGHTING_TIME && !s.staging.lockout && next !== null && !propulsive(next) && laterPropulsive(stages, this.firedStages)) {
        return say('jettison', stage, 'do', 'Drop the dead weight', `The air is gone, so the shell around the payload is not needed any more: ${next.label.toLowerCase()}.`, { kind: 'stage' });
      }
      return null;
    }
    if (r.throttle < 0.05) return say('throttle', stage, 'do', 'Open the throttle', 'The engines are off and you are not in orbit yet.', { kind: 'throttle', lever: 1 });
    if (s.simUt - this.lastStageUt < LIGHTING_TIME) return say('nextEngine', stage, 'wait', 'Next engine lighting', 'It takes a few seconds after the old stage has gone. Do not press again.');
    if (next === null || !laterPropulsive(stages, this.firedStages - 1)) return say('spent', stage, 'warn', 'Out of fuel', 'There is not enough left for orbit. Enjoy the view on the way down, then fly again.');
    return say('burnout', stage, 'do', 'Tank empty: drop it', 'Fire the next stage. It falls away and the engine above it lights.', { kind: 'stage' });
  }

  /** The first stage in the air: tilt, then follow the airflow. */
  private boost(s: SimSnapshot, v: VesselSnapshot, height: number): GuideAdvice {
    const r = s.readouts;
    const fuel = this.fuelLeft(s);
    if (height < TILT_HEIGHT) return say('climb', LIFT_OFF, 'wait', 'Straight up', `At ${(TILT_HEIGHT / 1000).toFixed(0)} km you will tilt the rocket a little to the east. Leave the stage key alone while the engines burn.`, null, height / TILT_HEIGHT);
    const flowTilt = Math.atan2(r.horizontalSpeed, Math.max(1, r.verticalSpeed));
    if (r.sasMode === 'prograde') {
      if (!this.tilted && flowTilt > 0.3 * TILT_ANGLE) this.tilted = true;
      if (this.tilted) return say('turn', CLIMB, 'wait', 'Hands off', 'Gravity bends your path toward the horizon and the SAS follows it. Next: the stage key when the engines stop, not before.', null, fuel);
    }
    if (!this.tilted) {
      // Deep in the thick air a tilt is measured from the airflow, by what the joints can take.
      const room = Math.min(TILT_ANGLE, (TILT_LOAD_SHARE * this.loadLimit) / Math.max(1, r.dynamicPressure));
      const goal = height < 2 * PROGRADE_HEIGHT ? Math.min(TILT_ANGLE, flowTilt + room) : flowTilt + room;
      const { east } = this.frame(s);
      const lean = r.tiltFromVertical + STICK_LEAD * turnRate(v);
      // A heavy rocket that leans only part of the way by then goes on from there: the turn does the rest.
      const enough = height > PROGRADE_HEIGHT ? 0.4 * goal : goal - 0.5 * DEG;
      if (lean < enough) {
        if (r.sasMode !== 'stability') return say('hold', TILT, 'do', 'Hold the attitude', 'The SAS must hold still while you tilt.', { kind: 'sas', mode: 'stability' });
        return say('tilt', TILT, 'do', `Tilt ${degrees(goal)} east`, `${this.holding ? 'Hold the key' : 'Short taps'}. The rocket leans ${degrees(r.tiltFromVertical)} now; orbit is sideways speed, and this is where it starts.`, this.steer(s, east), r.tiltFromVertical / goal);
      }
      this.tilted = true;
    }
    if (height < PROGRADE_HEIGHT || r.angleOfAttack > PROGRADE_WITHIN) {
      return say('settle', TILT, 'wait', 'Let it lean', `Hold this until ${km(PROGRADE_HEIGHT)}: the path comes round to where the nose points.`, null, height / PROGRADE_HEIGHT);
    }
    return say('prograde', TILT, 'do', 'Follow the path', 'Set the SAS to prograde: the nose then stays in the airflow all the way up.', { kind: 'sas', mode: 'prograde' });
  }

  /** Above the thick air: nose at the pitch that brings the ship to the target altitude, until the engine can rest. */
  private upper(s: SimSnapshot, v: VesselSnapshot): GuideAdvice {
    const r = s.readouts;
    const mu = s.patches.current[0]?.conic.mu ?? 0;
    const half = this.halfBurn(s, mu);
    if (r.apoapsisAltitude >= this.target && r.altitudeAsl > COAST_ALTITUDE && r.verticalSpeed > 0 && 2 * half < APOAPSIS_BURN_MAX && (r.timeToApoapsis ?? 0) > half + BURN_LEAD + COAST_MIN_TIME) {
      this.pitchGoal = null;
      this.coasting = true;
      return this.coast(s);
    }
    const { up, east } = this.frame(s);
    const radius = v3.len(v.r);
    const want = insertionPitch({ mu, r: radius, altitude: r.altitudeAsl, apoapsis: r.apoapsisAltitude, verticalSpeed: r.verticalSpeed, horizontalSpeed: r.horizontalSpeed, thrustAccel: this.accel(s), target: this.target, tauV: HAND_TAU });
    const nose = quat.rotate(v.q, { x: 0, y: 1, z: 0 });
    const pitch = Math.asin(Math.max(-1, Math.min(1, v3.dot(nose, up))));
    const circular = Math.sqrt(mu / radius);
    const progress = r.speedOrbital / circular;
    if (this.pitchGoal === null && Math.abs(want - pitch) > PITCH_ASK) this.pitchGoal = Math.round(want / PITCH_ROUND) * PITCH_ROUND;
    if (this.pitchGoal !== null) {
      const goal = degrees(this.pitchGoal);
      const rate = this.pitchRate(v, up);
      const off = this.pitchGoal - pitch;
      if (Math.abs(off) < 2 * PITCH_DONE && Math.abs(rate) < PITCH_REST) this.pitchGoal = null;
      else {
        if (r.sasMode !== 'stability') return say('hold', UPPER, 'do', 'Hold the attitude', `Now you steer the nose yourself: it should point ${goal} above the horizon.`, { kind: 'sas', mode: 'stability' }, progress);
        const title = off > 0 ? `Nose up to ${goal}` : `Nose down to ${goal}`;
        const text = `${this.holding ? 'Hold the key' : 'Short taps'} until the pitch beside the navball reads ${goal}. It reads ${degrees(pitch)} now.`;
        // The turn already under way counts: the key is let go when the ship will come to rest on the pitch.
        const left = off - STICK_LEAD * rate;
        if (Math.abs(left) < PITCH_DONE || left * off < 0) return say('pitch', UPPER, 'do', title, text, null, progress);
        const toward = above(this.pitchGoal, horizontalOf(v.v, up, east), up);
        return say('pitch', UPPER, 'do', title, text, this.steer(s, toward), progress);
      }
    }
    return say('upper', UPPER, 'wait', 'Build up sideways speed', `Keep the nose here. At ${(circular / 1000).toFixed(1)} km/s along the horizon you stay up; you have ${(r.speedOrbital / 1000).toFixed(1)}.`, null, progress);
  }

  /** Engines off, up to the top of the path. */
  private coast(s: SimSnapshot): GuideAdvice {
    const r = s.readouts;
    const wait = (r.timeToApoapsis ?? 0) - this.halfBurn(s, s.patches.current[0]?.conic.mu ?? 0) - BURN_LEAD;
    if (wait > 0 && r.verticalSpeed > 0 && r.throttle > 0.05) return say('cut', COAST, 'do', 'Cut the engines', `The top of your path is ${km(r.apoapsisAltitudeAsl)} up: high enough. Save the rest for the top.`, { kind: 'throttle', lever: 0 });
    if (r.rcsFraction !== null && !r.rcsEnabled) return say('rcs', COAST, 'do', 'Switch the thrusters on', 'With the main engine off, the small RCS thrusters turn the ship.', { kind: 'rcsOn' });
    if (r.sasMode !== 'prograde') return say('hold', COAST, 'do', 'Follow the path', 'Set the SAS to prograde: at the top of the path that is along the horizon.', { kind: 'sas', mode: 'prograde' });
    if (wait > 0 && r.verticalSpeed > 0) return say('coast', COAST, 'wait', 'Coast to the top', `Engines on again in ${Math.ceil(wait)} s, just before the highest point. Fast time is fine meanwhile.`, null, null);
    this.coasting = false;
    this.circularising = true;
    return say('burn', CIRCULARISE, 'do', 'Now: full power', 'Burn along the path. This turns the top of your arc into an orbit.', { kind: 'throttle', lever: 1 });
  }

  /** The burn at the top: along the horizon until the low side of the orbit is out of the air too. */
  private circularise(s: SimSnapshot, v: VesselSnapshot): GuideAdvice {
    const r = s.readouts;
    if (r.throttle < 0.05) return say('burn', CIRCULARISE, 'do', 'Now: full power', 'Burn along the path. This turns the top of your arc into an orbit.', { kind: 'throttle', lever: 1 });
    const power = this.power(s, CIRCULARISE, false);
    if (power) return power;
    // Behind the top of the path prograde points at the ground, and a weak engine cannot finish before it gets there:
    // then the burn is steered by pitch.
    if (r.verticalSpeed < 0 || this.halfBurn(s, s.patches.current[0]?.conic.mu ?? 0) > APOAPSIS_BURN_MAX) {
      this.circularising = false;
      return this.upper(s, v);
    }
    const radius = v3.len(v.r) - r.altitudeAsl;
    return say('burning', CIRCULARISE, 'wait', 'Keep burning', `The low side of your orbit must rise above ${km(this.safePeriapsis)}. Cut the engines as soon as this card says so.`, null, 1 + Math.min(0, r.periapsisAltitude - this.safePeriapsis) / (radius + this.safePeriapsis));
  }

  // ------------------------------------------------------------------------------------------- instruments

  /** Half the time of the burn that closes the orbit at the apoapsis, s. */
  private halfBurn(s: SimSnapshot, mu: number): number {
    const v = s.vessels.find((x) => x.id === s.activeVesselId);
    const accel = this.accel(s);
    if (!v || !(mu > 0) || !(accel > 0)) return 0;
    const r = s.readouts;
    return (0.5 * circularisationDeltaV(mu, v3.len(v.r) - r.altitudeAsl, r.apoapsisAltitude, r.periapsisAltitude)) / accel;
  }

  /** Acceleration of the stage in use at full throttle, m/s^2 (what its engines will give while they still light). */
  private accel(s: SimSnapshot): number {
    for (let i = Math.min(this.firedStages, s.staging.stages.length) - 1; i >= 0; i--) {
      const x = s.staging.stages[i]!;
      if (x.thrustVac > 0) return x.thrustVac / Math.max(1, s.readouts.mass);
    }
    return 0;
  }

  /** Propellant share of the stage that burns; null when none does. */
  private fuelLeft(s: SimSnapshot): number | null {
    for (let i = Math.min(this.firedStages, s.staging.stages.length) - 1; i >= 0; i--) {
      const f = s.staging.stages[i]!.propellantFraction;
      if (f !== null) return f;
    }
    return null;
  }

  private frame(s: SimSnapshot): { east: Vec3; north: Vec3; up: Vec3 } {
    const v = s.vessels.find((x) => x.id === s.activeVesselId)!;
    const body = s.bodies.find((b) => b.id === v.bodyId)!;
    return horizon(v.r, quat.rotate(body.qFixedToRoot, { x: 0, y: 0, z: 1 }));
  }

  private up(s: SimSnapshot): Vec3 {
    return this.frame(s).up;
  }

  /** Rate at which the nose rises above the horizon, rad/s. */
  private pitchRate(v: VesselSnapshot, up: Vec3): number {
    const upVes = quat.rotateInv(v.q, up);
    const sin = Math.max(-1, Math.min(1, upVes.y));
    const cos = Math.sqrt(Math.max(1e-6, 1 - sin * sin));
    return v3.dot(v3.cross(v.w, { x: 0, y: 1, z: 0 }), upVes) / cos;
  }

  /** The one key that brings the nose nearest to `dir` (pitch + is toward +Z of the ship, yaw + toward +X). */
  private steer(s: SimSnapshot, dir: Vec3): GuideAct {
    const v = s.vessels.find((x) => x.id === s.activeVesselId)!;
    const d = quat.rotateInv(v.q, dir);
    this.steered = true;
    if (this.steerSince === null) {
      this.steerSince = s.simUt;
      this.holding = false;
    }
    const rate = turnRate(v);
    this.holding = this.holding ? rate < 2 * SLUGGISH_RATE : rate < SLUGGISH_RATE && s.simUt - this.steerSince > SLUGGISH_TIME;
    const key: StickKey = Math.abs(d.x) > Math.abs(d.z) ? (d.x > 0 ? 'yawRight' : 'yawLeft') : d.z > 0 ? 'pitchUp' : 'pitchDown';
    return { kind: 'steer', key, hold: this.holding };
  }
}

const propulsive = (s: StageInfo): boolean => s.thrustVac > 0 && s.deltaVVac > 0;

function laterPropulsive(stages: readonly StageInfo[], after: number): boolean {
  for (let i = after + 1; i < stages.length; i++) if (propulsive(stages[i]!)) return true;
  return false;
}

/** How fast the nose swings, rad/s (a roll moves it nowhere). */
const turnRate = (v: VesselSnapshot): number => Math.hypot(v.w.x, v.w.z);

function say(step: GuideStep, stage: number, tone: GuideAdvice['tone'], title: string, text: string, act: GuideAct | null = null, progress: number | null = null): GuideAdvice {
  return { step, stage, tone, title, text, act, progress: progress === null ? null : Math.max(0, Math.min(1, progress)) };
}

/**
 * The launch guide: what a first-time pilot should do now, from the pad to orbit, one instruction at a time.
 *
 * It reads the snapshot only and holds no script: every answer follows from what the ship is doing, so it recovers
 * by itself when the player does something else. The recipe is one that a slow and rough hand on the keys can fly with
 * any vehicle: tilt a little while the air is still too slow to hurt, let the SAS follow the prograde marker (the
 * airflow then stays on the nose and gravity turns the rocket) through the thick air, then point the nose where the rest
 * of the climb needs it, burn all the way to orbit, and ease the throttle as the tanks empty. Vehicles differ in data the
 * snapshot states (thrust, stages, air loads), never by name.
 *
 * An instruction names an ACT, not a key: the interface puts the player's own binding beside it.
 */
import type { SasMode } from '@/core/contracts/controls';
import type { SimSnapshot, StageInfo, VesselSnapshot } from '@/core/contracts/sim';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { above, enginesThrust, horizon, horizontalOf } from './generic/common';
import { reachesOrbit, steadyPitch, type Burn, type Climb } from './guidance';

/** A stick deflection as the keys give it: one axis, one way. */
export type StickKey = 'pitchUp' | 'pitchDown' | 'yawLeft' | 'yawRight';

export type GuideAct =
  | { kind: 'throttle'; lever: 0 | 1 }
  /** Short taps of the lever's keys. */
  | { kind: 'throttleUp' }
  | { kind: 'throttleDown' }
  | { kind: 'stage' }
  | { kind: 'sasOn' }
  | { kind: 'fineOn' }
  | { kind: 'sas'; mode: SasMode }
  /** Short taps of a stick key; `hold`: keep it down, the ship is slow to answer. */
  | { kind: 'steer'; key: StickKey; hold: boolean };

export type GuideStep =
  | 'sas'
  | 'fine'
  | 'throttle'
  | 'ease'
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
export const GUIDE_STAGES = ['Lift-off', 'Tilt', 'Climb', 'Upper stage', 'Orbit'] as const;
const LIFT_OFF = 0;
const TILT = 1;
const CLIMB = 2;
const UPPER = 3;
const ORBIT = 4;

export interface LaunchGuideOptions {
  /** Altitude the climb is aimed at, m (default 200 km). */
  targetAltitude?: number;
  /** An orbit whose periapsis is at least this high stays up, m (default 150 km). */
  safePeriapsis?: number;
  /** Air load (dynamic pressure x angle of attack, Pa rad) the weakest joint of the vehicle takes, from its parts (default 3000). */
  airLoadLimit?: number;
}

/**
 * The first tilt: its angle from the vertical and the height where it begins, m. Small and early: a rocket that leaves the
 * thick air a few degrees too steep loses a little fuel, one that leaves it too flat is lost, and at this speed the air
 * cannot break one that a rough hand tilts too far.
 */
const TILT_ANGLE = 5 * DEG;
const TILT_HEIGHT = 150;
/** A lean this far under the angle will do, and one this far over it is taken back; a tilt that was asked for is over this close to it. */
const TILT_SHORT = 1.5 * DEG;
const TILT_OVER = 2.5 * DEG;
const TILT_DONE = 0.5 * DEG;
/** The prograde hold takes over from this height, m: lower, the turn is still too quick for a rocket with little thrust to spare. */
const PROGRADE_HEIGHT = 3000;
/** A tilt may spend this share of the air load the joints take. */
const TILT_LOAD_SHARE = 0.4;
/** Air loads from this share of the limit are a warning. */
const WARN_LOAD_SHARE = 0.6;
/** Dynamic pressure that no sound climb reaches, Pa. */
const OVERSPEED_Q = 45000;
/** Under this dynamic pressure, Pa, and above this altitude, m, the nose may leave the airflow and shells may be dropped. */
const THIN_AIR_Q = 400;
const THIN_AIR_ALTITUDE = 55000;
/** From this altitude, m, and under this dynamic pressure, Pa, the climb may leave the airflow by as much as the joints take. */
const STEER_ALTITUDE = 30000;
const STEER_Q = 4000;
/** From the first g-load the throttle is eased until the second: every joint takes more, and the time between leaves room for a slow hand. */
const EASE_FROM = 4.5;
const EASE_TO = 3;
/** An engine that would push a light ship harder than `EASE_FROM` is opened to this g-load only, or to this lever where it cannot go lower. */
const GENTLE = 2;
const GENTLE_LEVER = 0.25;
/** Seconds a stage's engines may take from the press to thrust (separation, delays, spool-up). */
const LIGHTING_TIME = 7;
/** A pitch correction is asked for this far off the wanted pitch, to a round number, and is over this close to that. */
const PITCH_ASK = 8 * DEG;
const PITCH_ROUND = 5 * DEG;
const PITCH_DONE = 1.5 * DEG;
/** Past this pitch the nose has gone over the top. */
const PITCH_BACK = 100 * DEG;
/** A nose this far off to one side of the path is brought back, until it is this close (sines). */
const ASIDE = Math.sin(25 * DEG);
const ASIDE_DONE = Math.sin(10 * DEG);
/** A new correction waits until the nose turns slower than this, rad/s. */
const PITCH_REST = 1 * DEG;
/**
 * A stick key is let go this many seconds of turning early: the ship keeps turning until the SAS has stopped it. The turn of
 * a key that is held down goes on for as long as the player takes to read the next card.
 */
const STICK_LEAD = 1.2;
const HOLD_LEAD = 3;
/**
 * A ship that gains less than this from a stick held over, rad/s^2, wants the key held down: taps do not move it. A turn
 * wider than `WIDE_TURN`, rad, has room for a ship that gains as much more. Judged after this long with the stick over in
 * the stage that flies, s, and by the last few times that.
 */
const SLUGGISH_GAIN = 1 * DEG;
const WIDE_TURN = 10 * DEG;
const STICK_TIME = 0.5;
/** A stick deflection that is a key held over, with fine control and without. */
const FINE_STICK = 0.25;
const FULL_STICK = 0.9;
/** A stick key steers when at least this share of its turn goes the way that was asked for. */
const KEY_SHARE = 0.5;
const KEEP_SHARE = 0.3;
/** For this long after a stage was fired its engines may flicker as they light, s. */
const SETTLING_TIME = 3;
const G0 = 9.80665;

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
  /** The way of the tilt that is asked for now (+1 further over, -1 back up). */
  private tilting: 1 | -1 | null = null;
  /** The pitch asked for, rad, and the way to it (+1 up), while a correction is under way. */
  private pitchGoal: { pitch: number; way: 1 | -1 } | null = null;
  private easing = false;
  /** The nose points off to one side of the path; the key that turns it back. */
  private aside = false;
  private asideKey: StickKey | null = null;
  /** How long the stick was held over lately, s, and the rate of turn this gained, rad/s. */
  private stick = { time: 0, gained: 0 };
  /** The key is to be held down now, and was at some time in the turn under way. */
  private holding = false;
  private held = false;
  private steering = false;
  private last = { ut: 0, rate: 0 };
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
    this.steering = false;
    const { pitch, yaw } = s.appliedControls;
    const rate = turnRate(v);
    if (Math.max(Math.abs(pitch), Math.abs(yaw)) > (s.readouts.fineControl ? FINE_STICK : FULL_STICK)) {
      this.stick.time += Math.max(0, s.simUt - this.last.ut);
      this.stick.gained += Math.max(0, rate - this.last.rate);
      if (this.stick.time > 8 * STICK_TIME) this.stick = { time: 0.5 * this.stick.time, gained: 0.5 * this.stick.gained };
    }
    this.last = { ut: s.simUt, rate };
    const advice = this.advise(s, v);
    if (!this.steering) this.holding = this.held = false;
    return advice;
  }

  /** Whether the engines that are left can still take this ship to orbit, whatever has become of the rest of it. */
  canReachOrbit(s: SimSnapshot): boolean {
    const v = s.vessels.find((x) => x.id === s.activeVesselId);
    return v !== undefined && v.controllable && s.readouts.altitudeAsl > THIN_AIR_ALTITUDE && reachesOrbit({ ...this.climb(s, v), floor: THIN_AIR_ALTITUDE });
  }

  private advise(s: SimSnapshot, v: VesselSnapshot): GuideAdvice | null {
    const r = s.readouts;
    const next = s.staging.nextStage;
    if (next !== this.firedStages) {
      this.stick = { time: 0, gained: 0 };
      this.holding = this.held = false;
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
    this.tilted = this.easing = this.aside = false;
    this.pitchGoal = this.tilting = null;
    this.stick = { time: 0, gained: 0 };
    this.firedStages = s.staging.nextStage;
    this.lastStageUt = -Infinity;
  }

  private onPad(s: SimSnapshot): GuideAdvice {
    const r = s.readouts;
    this.padAltitude = r.altitudeAsl;
    if (!r.sasEnabled) return say('sas', LIFT_OFF, 'do', 'Switch the SAS on', 'It holds the rocket steady. Without it the rocket tumbles and breaks up.', { kind: 'sasOn' });
    if (!r.fineControl) return this.fine(LIFT_OFF);
    if (r.throttle < 0.95) return say('throttle', LIFT_OFF, 'do', 'Open the throttle', 'Full power. The engines light when you fire the first stage.', { kind: 'throttle', lever: 1 });
    if (this.firedStages === 0) return say('ignite', LIFT_OFF, 'do', 'Lift off', 'Fire the first stage: the engines light and the clamps let go by themselves.', { kind: 'stage' });
    return say('ignition', LIFT_OFF, 'wait', 'Engines lighting', 'The clamps let go when there is enough thrust. Do not press again: that would drop the first stage.');
  }

  private inFlight(s: SimSnapshot, v: VesselSnapshot): GuideAdvice {
    const r = s.readouts;
    if (r.periapsisAltitude >= this.safePeriapsis) {
      if (enginesThrust(v) > 0) return say('cut', ORBIT, 'do', 'Cut the engines', 'You are fast enough: this orbit stays up.', { kind: 'throttle', lever: 0 });
      return say('orbit', ORBIT, 'done', 'You are in orbit', `${km(r.periapsisAltitudeAsl)} by ${km(r.apoapsisAltitudeAsl)}. You can let go: the ship stays up here by itself.`);
    }
    const height = r.altitudeAsl - (this.padAltitude ?? 0);
    const upperStage = s.staging.stages.filter((x, i) => i < this.firedStages && x.thrustVac > 0).length >= 2;
    const thin = r.dynamicPressure < THIN_AIR_Q && r.altitudeAsl > THIN_AIR_ALTITUDE;
    const stage = upperStage ? UPPER : height < PROGRADE_HEIGHT || !this.tilted ? (height < TILT_HEIGHT ? LIFT_OFF : TILT) : CLIMB;

    if (!r.sasEnabled) return say('sas', stage, 'warn', 'The SAS is off', 'Switch it on before the rocket starts to tumble.', { kind: 'sasOn' });
    const danger = this.danger(s, v, stage, height);
    if (danger) return danger;
    const power = this.power(s, v, stage, thin);
    if (power) return power;
    // Out of the thick air the climb is steered; until then the airflow must stay on the nose.
    if (r.altitudeAsl > STEER_ALTITUDE && r.dynamicPressure < STEER_Q) return this.upper(s, v, stage);
    return this.boost(s, v, height);
  }

  /** The classic mistakes low in the air, most urgent first. */
  private danger(s: SimSnapshot, v: VesselSnapshot, stage: number, height: number): GuideAdvice | null {
    const r = s.readouts;
    const q = r.dynamicPressure;
    // (Where the nose will be a second from now: a warning at the breaking point is too late.)
    if (q * Math.abs(r.angleOfAttack + this.leavesFlow(s, v)) > WARN_LOAD_SHARE * this.loadLimit) {
      const held = r.sasMode === 'prograde';
      return say('airload', stage, 'warn', 'Nose into the airflow', `The rocket is flying sideways through thick air and will break. ${held ? 'Hands off the stick: the SAS is turning it back.' : 'Follow the prograde marker.'}`, held ? null : { kind: 'sas', mode: 'prograde' });
    }
    if (q > OVERSPEED_Q) return say('overspeed', stage, 'warn', 'Too fast, too low', 'The air is tearing at the rocket. Ease the throttle until it has climbed higher.', { kind: 'throttleDown' });
    if (height > 200 && r.verticalSpeed < 0 && q > THIN_AIR_Q && enginesThrust(v) > 0) {
      return this.steered(s, stage, 'raise the nose', () => say('tooFlat', stage, 'warn', 'You are losing height', 'The tilt was too much too early. Raise the nose gently, in short taps.', this.steer(s, this.frame(s).up, WIDE_TURN)));
    }
    return null;
  }

  /** Throttle and staging; null while the engines run as they should. */
  private power(s: SimSnapshot, v: VesselSnapshot, stage: number, thin: boolean): GuideAdvice | null {
    const r = s.readouts;
    const { stages } = s.staging;
    const next = stages[this.firedStages] ?? null;
    if (this.firedStages > 1 && s.simUt - this.lastStageUt < SETTLING_TIME) return say('nextEngine', stage, 'wait', 'Next engine lighting', 'It takes a few seconds after the old stage has gone. Do not press again.');
    if (enginesThrust(v) > 0) {
      if (thin && s.simUt - this.lastStageUt > LIGHTING_TIME && !s.staging.lockout && next !== null && !propulsive(next) && laterPropulsive(stages, this.firedStages)) {
        return say('jettison', stage, 'do', 'Drop the dead weight', `The air is gone, so the shell around the payload is not needed any more: ${next.label.toLowerCase()}.`, { kind: 'stage' });
      }
      return this.pace(s, stage);
    }
    if (r.throttle < 0.05) return this.open(s, stage, 'Open the throttle', 'The engines are off and you are not in orbit yet.');
    if (s.simUt - this.lastStageUt < LIGHTING_TIME) return say('nextEngine', stage, 'wait', 'Next engine lighting', 'It takes a few seconds after the old stage has gone. Do not press again.');
    if (next === null || !laterPropulsive(stages, this.firedStages - 1)) return say('spent', stage, 'warn', 'Out of fuel', 'There is not enough left for an orbit that stays up. Watch how the flight ends, or fly again now.');
    return say('burnout', stage, 'do', 'Tank empty: drop it', 'Fire the next stage. It falls away and the engine above it lights.', { kind: 'stage' });
  }

  /** The lever against the weight that is left: the last propellant of a stage would push the ship harder than it can take. */
  private pace(s: SimSnapshot, stage: number): GuideAdvice | null {
    const r = s.readouts;
    this.easing = r.throttle > 0.1 && r.gLoad > (this.easing ? EASE_TO : EASE_FROM);
    if (this.easing) return say('ease', stage, 'do', 'Ease the throttle', `The tanks are nearly empty and the ship is light: ${r.gLoad.toFixed(1)} g now, and more would break it. Short taps until the g load reads ${EASE_TO}.`, { kind: 'throttleDown' });
    const full = this.accel(s) / G0;
    if (r.throttle < 0.95 && (full < EASE_TO || (r.throttle < GENTLE_LEVER && r.gLoad < GENTLE))) return this.open(s, stage, 'Open the throttle', 'The engines give too little push now.');
    return null;
  }

  /** The way to an open throttle: all at once, or a little where full power is too much for the ship. */
  private open(s: SimSnapshot, stage: number, title: string, text: string): GuideAdvice {
    if (this.accel(s) / G0 < EASE_FROM) return say('throttle', stage, 'do', title, text, { kind: 'throttle', lever: 1 });
    return say('throttle', stage, 'do', `${title} a little`, `${text} Full power is too much for a ship this light: short taps until the g load reads ${GENTLE}.`, { kind: 'throttleUp' });
  }

  /** Advice that asks for the stick, once the SAS holds still under it and the stick is gentle enough for a hand. */
  private steered(s: SimSnapshot, stage: number, why: string, ask: () => GuideAdvice): GuideAdvice {
    if (s.readouts.sasMode !== 'stability') return say('hold', stage, 'do', 'Hold the attitude', `The SAS must hold still while you ${why}.`, { kind: 'sas', mode: 'stability' });
    return s.readouts.fineControl ? ask() : this.fine(stage);
  }

  private fine(stage: number): GuideAdvice {
    return say('fine', stage, 'do', 'Switch fine control on', 'The stick then turns the rocket gently: at full strength one long press breaks it.', { kind: 'fineOn' });
  }

  /** The first stage in the air: tilt, then follow the airflow. */
  private boost(s: SimSnapshot, v: VesselSnapshot, height: number): GuideAdvice {
    const r = s.readouts;
    if (height < TILT_HEIGHT) return say('climb', LIFT_OFF, 'wait', 'Straight up', `At ${TILT_HEIGHT} m you will tilt the rocket a little to the east. Leave the stage key alone while the engines burn.`, null, height / TILT_HEIGHT);
    const flowTilt = Math.atan2(r.horizontalSpeed, Math.max(1, r.verticalSpeed));
    if (r.sasMode === 'prograde') {
      if (!this.tilted && flowTilt > 0.3 * TILT_ANGLE) this.tilted = true;
      if (this.tilted) return this.handsOff(s);
    }
    const lean = r.tiltFromVertical;
    const { up, east } = this.frame(s);
    // (Deep in the thick air a tilt is measured from the airflow, by what the joints can take.)
    const room = (TILT_LOAD_SHARE * this.loadLimit) / Math.max(1, r.dynamicPressure);
    const goal = height < 2 * PROGRADE_HEIGHT ? Math.min(TILT_ANGLE, flowTilt + room) : flowTilt + Math.min(TILT_ANGLE, room);
    const turning = -this.pitchRate(v, up);
    if (this.tilting === null) {
      if (!this.tilted && Math.abs(turning) < PITCH_REST) {
        if (lean < goal - TILT_SHORT) this.tilting = 1;
        else this.tilted = true;
      }
      if (height < PROGRADE_HEIGHT && lean > goal + TILT_OVER) this.tilting = -1;
    } else if ((goal - lean - this.lead * turning) * this.tilting < TILT_DONE) this.tilting = null;
    if (this.tilting !== null) {
      const on = this.tilting > 0;
      const how = `${this.holding ? 'Hold the key' : 'Short taps'}. The rocket leans ${degrees(lean)} now`;
      return this.steered(s, TILT, on ? 'tilt' : 'raise the nose', () =>
        on
          ? say('tilt', TILT, 'do', `Tilt ${degrees(goal)} east`, `${how}; orbit is sideways speed, and this is where it starts.`, this.steer(s, east, goal - lean), lean / goal)
          : say('tilt', TILT, 'do', `Back to ${degrees(goal)}`, `${how}, more than it should this low.`, this.steer(s, up, lean - goal)),
      );
    }
    if (height < PROGRADE_HEIGHT) {
      return say('settle', TILT, 'wait', 'Let it lean', `Hold this until ${km(PROGRADE_HEIGHT)}: the path comes round to where the nose points.`, null, height / PROGRADE_HEIGHT);
    }
    return say('prograde', TILT, 'do', 'Follow the path', 'Set the SAS to prograde: the nose then stays in the airflow all the way up.', { kind: 'sas', mode: 'prograde' });
  }

  private handsOff(s: SimSnapshot): GuideAdvice {
    return say('turn', CLIMB, 'wait', 'Hands off', 'The path bends toward the horizon by itself. Next: the stage key when the engines stop, not before.', null, this.stagesLeft(s)[0]?.propellantFraction ?? null);
  }

  /** Above the thick air: nose at the pitch that brings the ship to the target altitude, until the ship is in orbit. */
  private upper(s: SimSnapshot, v: VesselSnapshot, stage: number): GuideAdvice {
    const r = s.readouts;
    const mu = s.patches.current[0]?.conic.mu ?? 0;
    const { up, east } = this.frame(s);
    const radius = v3.len(v.r);
    const circular = Math.sqrt(mu / radius);
    const progress = r.speedOrbital / circular;
    // The pitch from the horizon ahead over the top to the one behind, 0 to 180 degrees: a nose that swung past the vertical while a new engine lit points back.
    const nose = quat.rotate(v.q, { x: 0, y: 1, z: 0 });
    const ahead = horizontalOf(v.v, up, east);
    const pitch = Math.atan2(v3.dot(nose, up), v3.dot(nose, ahead));
    const rising = v3.add(v3.scale(up, Math.cos(pitch)), v3.scale(ahead, -Math.sin(pitch)));
    const rate = v3.dot(v3.cross(quat.rotate(v.q, v.w), nose), rising);
    const planned = (): number => {
      // (Never further from the airflow than the joints take.)
      const flow = Math.atan2(r.verticalSpeed, r.horizontalSpeed);
      const room = (TILT_LOAD_SHARE * this.loadLimit) / Math.max(1, r.dynamicPressure);
      return Math.max(flow - room, Math.min(flow + room, steadyPitch(this.climb(s, v))));
    };
    this.aside = Math.abs(v3.dot(nose, v3.cross(up, ahead))) > (this.aside ? ASIDE_DONE : ASIDE);
    if (!this.aside) this.asideKey = null;
    else {
      this.pitchGoal = null;
      return this.steered(s, stage, 'turn the nose', () => {
        const to = above(planned(), ahead, up);
        const act = this.steer(s, to, v3.angle(nose, to), null, this.asideKey);
        this.asideKey = act.key;
        return say('pitch', stage, 'do', 'Nose back to the path', `It points off to one side. ${this.holding ? 'Hold the key' : 'Short taps'} until it faces the way you fly again.`, act, progress);
      });
    }
    if (this.pitchGoal === null && Math.abs(rate) < PITCH_REST) {
      const want = planned();
      if (Math.abs(want - pitch) > PITCH_ASK) this.pitchGoal = { pitch: Math.round(want / PITCH_ROUND) * PITCH_ROUND, way: want > pitch ? 1 : -1 };
    }
    // The turn already under way counts, and what a key that is held down adds until it is let go: the ship is to come to
    // rest on the pitch. One that went past it is left there.
    const adds = this.held ? 0.5 * (this.stick.gained / this.stick.time) * HOLD_LEAD ** 2 : 0;
    if (this.pitchGoal !== null && (this.pitchGoal.pitch - pitch - this.lead * rate) * this.pitchGoal.way - adds < PITCH_DONE) this.pitchGoal = null;
    if (this.pitchGoal !== null) {
      const { pitch: to, way } = this.pitchGoal;
      const goal = degrees(to);
      return this.steered(s, stage, `point the nose ${goal} above the horizon`, () => {
        const act = this.steer(s, above(to, ahead, up), Math.abs(to - pitch), v3.scale(rising, way));
        if (pitch > PITCH_BACK) return say('pitch', stage, 'do', 'Turn the nose over', `It points back the way you came. ${this.holding ? 'Hold the key' : 'Short taps'} until it has come over the top, then on down to ${goal}.`, act, progress);
        return say('pitch', stage, 'do', `Nose ${way > 0 ? 'up' : 'down'} to ${goal}`, `${this.holding ? 'Hold the key' : 'Short taps'} until the pitch beside the navball reads ${goal}. It reads ${degrees(Math.asin(Math.sin(pitch)))} now.`, act, progress);
      });
    }
    if (stage < UPPER) return this.handsOff(s);
    return say('upper', stage, 'wait', 'Build up sideways speed', `Keep the nose here. At ${(circular / 1000).toFixed(1)} km/s along the horizon you stay up; you have ${(r.speedOrbital / 1000).toFixed(1)}.`, null, progress);
  }

  // ------------------------------------------------------------------------------------------- instruments

  /** The stage in use, the last one fired that has engines, and what is left in it and above it. */
  private stagesLeft(s: SimSnapshot): StageInfo[] {
    const { stages } = s.staging;
    const now = stages.findLastIndex((x, i) => i < this.firedStages && x.thrustVac > 0);
    return now < 0 ? [] : stages.slice(now);
  }

  /** Acceleration of the stage in use at full throttle, m/s^2 (what its engines will give while they still light). */
  private accel(s: SimSnapshot): number {
    return (this.stagesLeft(s)[0]?.thrustVac ?? 0) / Math.max(1, s.readouts.mass);
  }

  private climb(s: SimSnapshot, v: VesselSnapshot): Climb {
    const r = s.readouts;
    const horizontalSpeed = Math.sqrt(Math.max(0, r.speedOrbital ** 2 - r.verticalSpeed ** 2));
    return { mu: s.patches.current[0]?.conic.mu ?? 0, r: v3.len(v.r), altitude: r.altitudeAsl, verticalSpeed: r.verticalSpeed, horizontalSpeed, target: this.target, burns: this.burnsLeft(s) };
  }

  /** The burns that are left, by the figures the stages state. */
  private burnsLeft(s: SimSnapshot): Burn[] {
    return this.stagesLeft(s)
      .filter((x) => propulsive(x) && x.burnTime > 0 && x.weightFlowVac > 0)
      .map((x) => {
        const exhaust = (G0 * x.thrustVac) / x.weightFlowVac;
        return { accel: (exhaust * (1 - Math.exp(-x.deltaVVac / exhaust))) / x.burnTime, exhaust, time: x.burnTime };
      });
  }

  private frame(s: SimSnapshot): { east: Vec3; north: Vec3; up: Vec3 } {
    const v = s.vessels.find((x) => x.id === s.activeVesselId)!;
    const body = s.bodies.find((b) => b.id === v.bodyId)!;
    return horizon(v.r, quat.rotate(body.qFixedToRoot, { x: 0, y: 0, z: 1 }));
  }

  /** Seconds of turning that a stick key is let go early. */
  private get lead(): number {
    return this.held ? HOLD_LEAD : STICK_LEAD;
  }

  /** Rate at which the nose turns away from the airflow, rad/s. */
  private leavesFlow(s: SimSnapshot, v: VesselSnapshot): number {
    const body = s.bodies.find((b) => b.id === v.bodyId)!;
    const flow = quat.rotateInv(v.q, v3.sub(v.v, v3.cross(body.spinRoot, v.r)));
    const aside = Math.hypot(flow.x, flow.z);
    return aside > 0 ? (v.w.z * flow.x - v.w.x * flow.z) / aside : 0;
  }

  /** Rate at which the nose rises above the horizon, rad/s. */
  private pitchRate(v: VesselSnapshot, up: Vec3): number {
    const upVes = quat.rotateInv(v.q, up);
    const sin = Math.max(-1, Math.min(1, upVes.y));
    const cos = Math.sqrt(Math.max(1e-6, 1 - sin * sin));
    return v3.dot(v3.cross(v.w, { x: 0, y: 1, z: 0 }), upVes) / cos;
  }

  /**
   * The one key that brings the nose, `left` rad away, nearest to `dir` (pitch + is toward +Z of the ship, yaw + toward
   * +X); with `way`, of those that turn it that way: the ship may be rolled, and a key that only swings it sideways helps
   * nobody. `keep`: the key to stay with while it still does its part.
   */
  private steer(s: SimSnapshot, dir: Vec3, left: number, way: Vec3 | null = null, keep: StickKey | null = null): Extract<GuideAct, { kind: 'steer' }> {
    const v = s.vessels.find((x) => x.id === s.activeVesselId)!;
    const d = quat.rotateInv(v.q, dir);
    const w = way ? quat.rotateInv(v.q, way) : d;
    this.steering = true;
    this.holding = this.stick.time > STICK_TIME && this.stick.gained < SLUGGISH_GAIN * Math.max(1, left / WIDE_TURN) * this.stick.time;
    this.held ||= this.holding;
    const share = KEY_SHARE * Math.hypot(w.x, w.z);
    const keys: { key: StickKey; to: number; turn: number }[] = [
      { key: 'pitchUp', to: d.z, turn: w.z },
      { key: 'pitchDown', to: -d.z, turn: -w.z },
      { key: 'yawRight', to: d.x, turn: w.x },
      { key: 'yawLeft', to: -d.x, turn: -w.x },
    ];
    const kept = keys.find((k) => k.key === keep && k.to > KEEP_SHARE * Math.hypot(d.x, d.z));
    const { key } = kept ?? keys.filter((k) => k.turn >= share).reduce((a, b) => (b.to > a.to ? b : a));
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

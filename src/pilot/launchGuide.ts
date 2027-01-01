/**
 * The launch guide: what a first-time pilot should do now, from the pad to orbit and down again under parachutes, one
 * instruction at a time.
 *
 * It reads the snapshot only and holds no script: every answer follows from what the ship is doing, so it recovers
 * by itself when the player does something else. The recipe is one that a slow and rough hand on the keys can fly with
 * any vehicle: tilt a little while the air is still too slow to hurt, let the SAS follow the prograde marker (the
 * airflow then stays on the nose and gravity turns the rocket) through the thick air, then point the nose where the rest
 * of the climb needs it, burn all the way to orbit, and ease the throttle as the tanks empty. Vehicles differ in data the
 * snapshot states (thrust, stages, air loads), never by name.
 *
 * An instruction names an ACT, not a key: the interface puts the player's own binding beside it. It asks for nothing that
 * is done already, and for nothing that harms when it is done late or twice.
 */
import type { SasMode } from '@/core/contracts/controls';
import type { SimSnapshot, StageInfo, VesselSnapshot } from '@/core/contracts/sim';
import { quat } from '@/core/math/quat';
import { bendingAngle, DEG, wrapPi } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { above, engineReady, enginesThrust, horizon, horizontalOf } from './generic/common';
import { airRoom, burnsLeft, climbOf, crewOf, DEFAULT_AIR_LOAD, fallIsSurvivable, fallNow, hasTower, laterPropulsive, mayPart, propulsive, SCALE_HEIGHT, stagesLeft, STEER_ALTITUDE, STEER_Q, steersToOrbit, thinAir, THIN_AIR_ALTITUDE, THIN_AIR_Q } from './ascentLaw';
import { NOMINAL_PITCH_PROGRAMME, outlook, programmePitch, steadyPitch, type Climb, type Outlook } from './guidance';

/** A stick deflection as the keys give it: one axis, one way. */
export type StickKey = 'pitchUp' | 'pitchDown' | 'yawLeft' | 'yawRight';

export type GuideAct =
  | { kind: 'throttle'; lever: 0 | 1 }
  /** Short taps of the lever's keys. */
  | { kind: 'throttleUp' }
  | { kind: 'throttleDown' }
  | { kind: 'stage' }
  | { kind: 'abort' }
  | { kind: 'sasOn' }
  | { kind: 'fineOn' }
  | { kind: 'rcsOn' }
  | { kind: 'sas'; mode: SasMode }
  /** Short taps of a stick key; `hold`: keep it down, the ship is slow to answer. */
  | { kind: 'steer'; key: StickKey; hold: boolean }
  /** Short taps of the roll key of that sign. */
  | { kind: 'roll'; way: 1 | -1 };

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
  | 'rise'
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
  | 'spent'
  | 'forward'
  | ReturnStep;

/** The steps of the way down. */
export type ReturnStep = 'escape' | 'canopy' | 'soften' | 'enough' | 'drop' | 'backwards' | 'thrusters' | 'roll' | 'fall';
const RETURN_STEPS: ReadonlySet<string> = new Set<ReturnStep>(['escape', 'canopy', 'soften', 'enough', 'drop', 'backwards', 'thrusters', 'roll', 'fall']);
export const isReturn = (step: GuideStep): boolean => RETURN_STEPS.has(step);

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
  /** Height of the air of every body that has any, m (default none: nobody comes down under parachutes). */
  air?: Readonly<Record<string, number>>;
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
/** A path that gravity bends this many times as fast as that of a climb leads back down, and is not followed. */
const QUICK_TURN = 2;
/** While it is waited for, the nose is brought back up when it leans this far too much. */
const LEANS_OVER = 10 * DEG;
/** Air loads from this share of the limit are a warning. */
const WARN_LOAD_SHARE = 0.6;
/** Dynamic pressure that no sound climb reaches, Pa. */
const OVERSPEED_Q = 45000;
/** Engines that were cut for it stay off down to this one. */
const SLOWED_Q = 0.8 * OVERSPEED_Q;
/** From the first g-load the throttle is eased until the second: every joint takes more, and the time between leaves room for a slow hand. */
const EASE_FROM = 4.5;
const EASE_TO = 3;
/** An engine that would push a light ship harder than `EASE_FROM` is opened to this g-load only, or to this lever where it cannot go lower. */
const GENTLE = 2;
const GENTLE_LEVER = 0.25;
/** Seconds a stage's engines may take from the press to thrust (separation, delays, spool-up). */
export const LIGHTING_TIME = 7;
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
/** Propellant share under which a tank counts as empty. */
const DRY = 0.02;
/**
 * A path whose lowest point is under this share of the air's height ends on the ground; under the second it soon will, and
 * from the third on it holds for days.
 */
const ENTRY_SHARE = 0.57;
const GRAZE_SHARE = 0.75;
const CLEAR_SHARE = 0.85;
/** The engines may slow a fall down to this share of the air's height. */
const SOFTEN_SHARE = 0.68;
/** A ship higher than this, m, is not told to get ready for the air yet. */
export const FAR = 1_000_000;
/** The lowest point of a path into the air from far out, as a share of the air's height: gentle for the crew, and yet it does not come out again as fast. */
export const GENTLE_SHARE = 0.54;
/** Where a burn home is over, as a share of the air's height: from an orbit that reaches far out a path that only just touches the air takes days to come down. */
export const entryShare = (apoapsisAltitude: number): number => (apoapsisAltitude > FAR ? GENTLE_SHARE : ENTRY_SHARE);
/** A canopy is out this long after its stage was fired, s. */
const CANOPY_TIME = 2;
/** A fall faster than this, m/s, needs the heat shield. */
const HOT_SPEED = 1000;
/** A nose this far off the way it is to point needs thrusters, rad. */
const OFF_NOSE = 20 * DEG;
/** The lift of a capsule is brought up from this far off, rad, to this close, and never by a roll faster than this, rad/s: a spin kills. */
const LIFT_ASK = 50 * DEG;
const LIFT_DONE = 20 * DEG;
const LIFT_SPIN = 20 * DEG;
/** The lift turns with the capsule once the air holds it this far off the path, rad, against its thrusters. */
const LIFT_TRIM = 8 * DEG;
/** From this angle to the airflow, rad, a nose stays behind the ship while the air gets thicker. */
const WELL_ROUND = 120 * DEG;
/** A nose this close to the path, rad, is steered from there by the climb. */
const NEAR_PATH = 60 * DEG;
const G0 = 9.80665;

const km = (m: number): string => `${Math.round(m / 1000)} km`;
const degrees = (rad: number): string => `${Math.round(rad / DEG)}°`;

/**
 * Tail first into air that is too thick to steer in, or soon will be: the nose is up, and the engines push against the fall.
 * Where the air can still be steered in, a ship that lies across it is turned further round and not left to it.
 */
function fallsBackwards(s: SimSnapshot): boolean {
  const { verticalSpeed, angleOfAttack, dynamicPressure } = s.readouts;
  return verticalSpeed < 0 && (steersToOrbit(s) ? dynamicPressure > THIN_AIR_Q && angleOfAttack > WELL_ROUND : angleOfAttack > Math.PI / 2);
}

export class LaunchGuide {
  private readonly target: number;
  private readonly safePeriapsis: number;
  private readonly loadLimit: number;
  private readonly air: Readonly<Record<string, number>>;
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
  private last = { ut: Infinity, rate: 0 };
  private firedStages = 0;
  private lastStageUt = -Infinity;
  /** When a stage was last fired that lights an engine. */
  private lastLitUt = -Infinity;
  /** The ship was in orbit, or was met on its way down: from here a low path is the way home. */
  private arrived = false;
  /** Orbit is out of reach, whatever engines the ship still has. */
  private hopeless = false;
  /** The orbit has come down into the air, and is not clear of it again yet. */
  private raising = false;
  /** On the way down under parachutes, and rolling the capsule there (the way of the roll). */
  private falling = false;
  private rolling: 1 | -1 | null = null;
  /** It rolls fast enough: it goes on by itself until it has lost half of that. */
  private rolls = false;

  constructor(options: LaunchGuideOptions = {}) {
    this.target = options.targetAltitude ?? 200_000;
    this.safePeriapsis = options.safePeriapsis ?? 150_000;
    this.loadLimit = options.airLoadLimit ?? DEFAULT_AIR_LOAD;
    this.air = options.air ?? {};
  }

  /**
   * The advice for this snapshot; null when the guide has nothing to say (no ship, or one that is not on its way to orbit
   * or home). `hopeless`: the ship is damaged and cannot reach orbit any more, though an engine of it may still run.
   */
  update(s: SimSnapshot, hopeless = false): GuideAdvice | null {
    const v = s.vessels.find((x) => x.id === s.activeVesselId);
    if (!v || !v.controllable) return null;
    if (v.id !== this.vesselId) this.begin(v, s);
    this.hopeless = hopeless;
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
    return this.lookAhead(s)?.reaches === true;
  }

  /** The best climb with what is left; null where it cannot be told, down in the air or with no ship. */
  lookAhead(s: SimSnapshot): Outlook | null {
    const v = s.vessels.find((x) => x.id === s.activeVesselId);
    const { altitudeAsl, dynamicPressure } = s.readouts;
    if (v === undefined || !v.controllable || altitudeAsl < THIN_AIR_ALTITUDE) return null;
    // (It may sink as far as the air lets it be steered at the speed it has.)
    const steered = altitudeAsl - SCALE_HEIGHT * Math.log(STEER_Q / Math.max(1, dynamicPressure));
    return outlook({ ...this.climb(s, v), floor: Math.min(THIN_AIR_ALTITUDE, Math.max(STEER_ALTITUDE, steered)) });
  }

  /** The ship was in orbit and is in need of the guide again: it comes down, or it has to climb out of the air. */
  get urgent(): boolean {
    return this.falling || this.raising;
  }

  private advise(s: SimSnapshot, v: VesselSnapshot): GuideAdvice | null {
    const r = s.readouts;
    const next = s.staging.nextStage;
    if (next !== this.firedStages) {
      this.stick = { time: 0, gained: 0 };
      this.holding = this.held = false;
      if (next > this.firedStages) {
        this.lastStageUt = s.simUt;
        // (A shell that is dropped while the engine below it still lights changes nothing about the engine.)
        if (s.staging.stages.slice(this.firedStages, next).some((x) => x.thrustVac > 0)) this.lastLitUt = s.simUt;
      }
      this.firedStages = next;
    }
    if (v.situation === 'prelaunch') return this.onPad(s);
    if (v.situation === 'landed' || v.situation === 'splashed') return null;
    const advice = this.inFlight(s, v);
    return this.raising ? { ...advice, text: `Your path dips into the air, and this ship cannot land. ${advice.text}` } : advice;
  }

  private begin(v: VesselSnapshot, s: SimSnapshot): void {
    this.vesselId = v.id;
    this.padAltitude = v.situation === 'prelaunch' ? s.readouts.altitudeAsl : null;
    this.tilted = this.easing = this.aside = this.raising = this.falling = false;
    this.arrived = v.situation === 'orbiting' || (v.situation !== 'prelaunch' && this.comesHome(s, v));
    this.pitchGoal = this.tilting = null;
    this.stick = { time: 0, gained: 0 };
    this.firedStages = s.staging.nextStage;
    this.lastStageUt = -Infinity;
    // (Engines that do not push yet may still be lighting.)
    this.lastLitUt = enginesThrust(v) > 0 ? -Infinity : s.simUt;
  }

  /** A flight that is joined in the air is on its way home and not on its way up: it sinks, or slows down for it out of the air. */
  private comesHome(s: SimSnapshot, v: VesselSnapshot): boolean {
    const r = s.readouts;
    const sinks = r.verticalSpeed < 0;
    // (One that still has its first stage has not been up yet, and one that rises in the air is on its way, whichever way its staging has swung it.)
    if ((s.staging.nextStage <= 1 && engineReady(v)) || (v.situation === 'flying' && !sinks)) return false;
    // (The lever and not the thrust: with an empty tank, or an engine that still lights, a ship is on the way it was on.)
    if (r.throttle > 0) return !fallsBackwards(s) && offPath(v) > (sinks ? Math.PI / 2 : Math.PI - NEAR_PATH);
    return sinks || r.sasMode === 'retrograde';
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
    const down = this.descent(s, v);
    this.falling = down !== null;
    const back = down ?? this.rescue(s, v);
    if (back) return back;
    if (r.periapsisAltitude >= this.keeps(v)) {
      this.arrived = true;
      // (The lever and not the thrust: some engines run down for a minute.)
      if (r.throttle > 0 && enginesThrust(v) > 0) return say('cut', ORBIT, 'do', 'Cut the engines', 'You are fast enough: this orbit stays up.', { kind: 'throttle', lever: 0 });
      if (!Number.isFinite(r.apoapsisAltitudeAsl)) return say('orbit', ORBIT, 'done', 'You are on your way out', 'This path does not come back here.');
      return say('orbit', ORBIT, 'done', 'You are in orbit', `${km(r.periapsisAltitudeAsl)} by ${km(r.apoapsisAltitudeAsl)}. You can let go: the ship stays up here by itself.`);
    }
    const height = r.altitudeAsl - (this.padAltitude ?? 0);
    const upperStage = s.staging.stages.filter((x, i) => i < this.firedStages && x.thrustVac > 0).length >= 2;
    const thin = thinAir(s);
    const stage = upperStage ? UPPER : height < PROGRADE_HEIGHT || !this.tilted ? (height < TILT_HEIGHT ? LIFT_OFF : TILT) : CLIMB;

    if (!r.sasEnabled) return say('sas', stage, 'warn', 'The SAS is off', 'Switch it on before the rocket starts to tumble.', { kind: 'sasOn' });
    const danger = this.danger(s, v, stage, height);
    if (danger) return danger;
    const steers = steersToOrbit(s);
    const turned = this.turned(s, stage, steers);
    if (turned) return turned;
    const power = this.power(s, v, stage, thin);
    if (power) return power;
    // Out of the thick air the climb is steered; until then the airflow must stay on the nose.
    if (steers && !fallsBackwards(s)) return this.upper(s, v, stage);
    return this.boost(s, v, height);
  }

  /**
   * The way down of a ship with parachutes that goes no further up: home from orbit, after an abort, or out of fuel. Null
   * for any other.
   */
  private descent(s: SimSnapshot, v: VesselSnapshot): GuideAdvice | null {
    const r = s.readouts;
    const { stages, lockout } = s.staging;
    const air = this.air[v.bodyId];
    const modules = v.parts.flatMap((p) => p.modules);
    const hangs = modules.some((m) => m.type === 'parachute' && (m.state === 'reefed' || m.state === 'full')) || (this.firedStages > 0 && deploysCanopy(stages[this.firedStages - 1]!) && s.simUt - this.lastStageUt < CANOPY_TIME);
    if (air === undefined || !(hangs || stages.slice(this.firedStages).some(deploysCanopy))) return null;
    const powered = engineReady(v) || laterPropulsive(stages, this.firedStages - 1);
    const burnsDown = r.throttle > 0 && enginesThrust(v) > 0;
    // (The order to cut is one to obey at once: it comes when the path is as low as it is to be, and not before.)
    const low = r.periapsisAltitude < (burnsDown ? entryShare(r.apoapsisAltitude) : ENTRY_SHARE) * air;
    // (From far out the path is still being aimed: only the burn that lowers it is judged there.)
    const comesDown = hangs || (this.arrived || this.hopeless ? low && (r.altitudeAsl < FAR || (burnsDown && r.sasMode === 'retrograde')) : !powered || this.sinks(s, v));
    if (!comesDown) return null;

    if (modules.some((m) => m.type === 'les' && m.fired && !m.jettisoned)) return say('escape', ORBIT, 'wait', 'Getting the crew away', 'The escape tower pulls the capsule clear and then drops off by itself. Hands off.');
    const next = stages[this.firedStages] ?? null;
    if (next !== null && deploysCanopy(next) && r.chuteEnvelope === 'safe' && !lockout) {
      const big = next.actionChutes.includes('main');
      return say('canopy', ORBIT, 'do', big ? 'Open the big parachutes' : 'Open the small parachutes', big ? 'You are low and slow enough. They set you down gently.' : 'They slow the capsule down. The big ones follow lower down.', { kind: 'stage' });
    }
    if (!this.arrived && !hangs && this.tooHard(s, v, air)) {
      const back = r.sasMode === 'retrograde' && r.sasEnabled;
      if (!back) return say('soften', ORBIT, 'warn', 'Slow the fall: point backwards', 'Orbit is out of reach, and from here the fall would be too hard for the crew. The engines can slow the ship first.', { kind: 'sas', mode: 'retrograde' });
      if (offPath(v) < Math.PI - NEAR_PATH) return say('soften', ORBIT, 'wait', 'Turning backwards', 'The engines slow the ship as soon as it points against its path.');
      return say('soften', ORBIT, burnsDown ? 'wait' : 'do', 'Slow the fall', 'Burn against your path until this card says that it is enough.', burnsDown ? null : { kind: 'throttle', lever: 1 });
    }
    if (!this.arrived && hasTower(v)) return say('escape', ORBIT, 'warn', 'Leave the rocket', 'It cannot reach orbit any more. The escape tower pulls the capsule clear of it.', { kind: 'abort' });
    if (burnsDown) return say('enough', ORBIT, 'do', 'Cut the engines', this.arrived ? 'Low enough: your path now goes through the air, and the air does the rest.' : 'This ship cannot reach orbit any more. It comes down under its parachutes.', { kind: 'throttle', lever: 0 });
    if (next !== null && !deploysCanopy(next)) return say('drop', ORBIT, 'do', 'Drop all but the capsule', `Only the capsule comes down safely. Next to go: ${next.label.toLowerCase()}. ${this.arrived && r.altitudeAsl > air ? 'To stay up instead, point prograde and burn.' : ''}`.trim(), { kind: 'stage' });
    if (hangs) return next === null ? say('fall', ORBIT, 'wait', 'Under the big parachutes', 'Nothing left to do: they set you down.') : say('fall', ORBIT, 'wait', 'Under the small parachutes', 'Leave the stage key alone: the big ones would still tear. This card says when.');
    // (A slow fall heats nothing, and needs no aim.)
    const hot = r.speedSurface > HOT_SPEED || r.altitudeAsl > THIN_AIR_ALTITUDE;
    if (hot && (r.sasMode !== 'retrograde' || !r.sasEnabled)) return say('backwards', ORBIT, 'do', 'Point backwards', 'The heat shield is at the bottom of the capsule and has to go first.', { kind: 'sas', mode: 'retrograde' });
    if (hot && !r.rcsEnabled && Math.PI - Math.abs(r.angleOfAttack) > OFF_NOSE && r.dynamicPressure > 0) return say('thrusters', ORBIT, 'do', 'Switch the thrusters on', 'Without them the capsule cannot turn its heat shield forward.', { kind: 'rcsOn' });
    const lift = s.navball.markers.liftVector;
    if (hot && lift !== null && r.verticalSpeed < 0 && r.dynamicPressure > 0 && Math.PI - Math.abs(r.angleOfAttack) > LIFT_TRIM && r.rcsEnabled) {
      const up = quat.rotateInv(v.q, v3.normalize(v.r));
      const off = Math.atan2(lift.z * up.x - lift.x * up.z, lift.x * up.x + lift.z * up.z);
      // (The roll already under way counts, or the card would ask again for what it has just been given.)
      const ends = off - HOLD_LEAD * v.w.y;
      if (this.rolling === null && Math.abs(off) > LIFT_ASK && Math.abs(ends) > LIFT_ASK) this.rolling = off > 0 ? 1 : -1;
      // (Over the far side the other way round is as short, and the way that was asked for goes on.)
      else if (this.rolling !== null && Math.abs(off) < Math.PI / 2 && ends * this.rolling < LIFT_DONE) this.rolling = null;
      this.rolls = this.rolling !== null && v.w.y * this.rolling > (this.rolls ? 0.5 : 1) * LIFT_SPIN;
      if (this.rolling !== null && !this.rolls) return say('roll', ORBIT, 'do', 'Roll the capsule over', 'It glides a little, and now it glides down: the fall gets too hard for the crew. Hold the key until this card changes.', { kind: 'roll', way: this.rolling });
    } else this.rolling = null;
    return say('fall', ORBIT, 'wait', 'Hands off', `The air slows you down. Leave the stage key alone: this ${r.altitudeAsl > air ? 'high' : 'fast'} the parachutes would tear. This card says when.`);
  }

  /** The capsule alone would fall harder than its crew bears, and an engine is there that can change it. */
  private tooHard(s: SimSnapshot, v: VesselSnapshot, air: number): boolean {
    const fall = crewOf(v) > 0 && engineReady(v) && s.readouts.altitudeAsl > SOFTEN_SHARE * air ? fallNow(s, v, air) : null;
    return fall !== null && this.stagesLeft(s).slice(0, 1).some(propulsive) && !fallIsSurvivable(fall);
  }

  /**
   * A ship that falls through air too thick to turn it, and that nothing it has left stops above the ground: its engines are
   * too weak or it is too low for a fall tail first, and nose first it only gets faster.
   */
  private sinks(s: SimSnapshot, v: VesselSnapshot): boolean {
    const r = s.readouts;
    if (r.verticalSpeed >= 0 || r.dynamicPressure < THIN_AIR_Q) return false;
    if (!fallsBackwards(s)) return r.dynamicPressure > OVERSPEED_Q;
    const gravity = gravityOf(s, v);
    const drag = Math.max(0, r.gLoad * G0 - enginesThrust(v) / r.mass) / r.speedSurface ** 2;
    let [height, up] = [r.altitudeRadar, r.verticalSpeed];
    for (const stage of this.stagesLeft(s)) {
      const burn = burnsLeft([stage])[0];
      if (!burn) continue;
      const push = (burn.accel * stage.deltaVNow) / stage.deltaVVac;
      for (let t = 0; t < burn.time; t++) {
        const held = drag * Math.exp((r.altitudeRadar - height) / SCALE_HEIGHT) * Math.hypot(r.horizontalSpeed, up) * -up;
        up += push / (1 - (burn.accel * t) / burn.exhaust) + held - gravity;
        height += up;
        if (up >= 0) return false;
        if (height < 0) return true;
      }
    }
    return true;
  }

  /**
   * The lowest point from which on an orbit counts, m. A ship that climbs out of the air again may be lower than an orbit is
   * aimed at, and would burn all it has to lift the far side of its path over its own head.
   */
  private keeps(v: VesselSnapshot): number {
    return this.raising ? Math.min(this.safePeriapsis, CLEAR_SHARE * (this.air[v.bodyId] ?? Infinity)) : this.safePeriapsis;
  }

  /**
   * A ship without parachutes whose orbit has come down into the air is lost unless it climbs out again: from here the
   * advice is the climb's, once the nose is somewhere near the path.
   */
  private rescue(s: SimSnapshot, v: VesselSnapshot): GuideAdvice | null {
    const r = s.readouts;
    const air = this.air[v.bodyId];
    const low = air !== undefined && r.altitudeAsl < FAR && r.periapsisAltitude < GRAZE_SHARE * air;
    const clear = r.periapsisAltitude >= this.keeps(v) && r.throttle === 0;
    this.raising = this.arrived && (low || (this.raising && !clear)) && !s.staging.stages.slice(this.firedStages).some(deploysCanopy);
    if (!this.raising || offPath(v) < NEAR_PATH) return null;
    return say('forward', ORBIT, r.sasMode === 'prograde' && r.sasEnabled ? 'wait' : 'warn', 'Point forward', 'The climb starts when the nose points along your path.', r.sasMode === 'prograde' && r.sasEnabled ? null : { kind: 'sas', mode: 'prograde' });
  }

  /** The classic mistakes low in the air, most urgent first. */
  private danger(s: SimSnapshot, v: VesselSnapshot, stage: number, height: number): GuideAdvice | null {
    const r = s.readouts;
    const q = r.dynamicPressure;
    if (fallsBackwards(s)) {
      if (r.sasMode === 'stability') return null;
      return say('hold', stage, 'warn', 'Hold the attitude', 'The rocket falls tail first, and that is how its engines can stop it. Turned round now, the air would break it.', { kind: 'sas', mode: 'stability' });
    }
    // (Where the nose will be a second from now: a warning at the breaking point is too late. One that swings from one end to the other meets the wind across on its way.)
    const then = r.angleOfAttack + this.leavesFlow(s, v);
    const bend = r.angleOfAttack < Math.PI / 2 !== then < Math.PI / 2 ? Math.PI / 2 : bendingAngle(wrapPi(then));
    if (q * bend > WARN_LOAD_SHARE * this.loadLimit) {
      const held = r.sasMode === 'prograde';
      return say('airload', stage, 'warn', 'Nose into the airflow', `The rocket is flying sideways through thick air and will break. ${held ? 'Hands off the stick: the SAS is turning it back.' : 'Follow the prograde marker.'}`, held ? null : { kind: 'sas', mode: 'prograde' });
    }
    if (q > OVERSPEED_Q && enginesThrust(v) > 0 && !fallsBackwards(s)) return say('overspeed', stage, 'warn', 'Too fast, too low', 'The air is tearing at the rocket. Ease the throttle until it has climbed higher.', { kind: 'throttleDown' });
    if (height > 200 && r.verticalSpeed < 0 && q > THIN_AIR_Q && enginesThrust(v) > 0) {
      return this.steered(s, stage, 'raise the nose', () => say('tooFlat', stage, 'warn', 'You are losing height', 'The tilt was too much too early. Raise the nose gently, in short taps.', this.steer(s, this.frame(s).up, WIDE_TURN)));
    }
    return null;
  }

  /** A hold of the SAS that a climb has no use for swings the nose round with the engines running: it ends at once, whatever else there is to do. */
  private turned(s: SimSnapshot, stage: number, steers: boolean): GuideAdvice | null {
    const { sasMode } = s.readouts;
    if (sasMode === 'stability' || sasMode === 'prograde') return null;
    return say('hold', stage, 'warn', 'The nose turns away', 'The SAS swings it off your way to orbit. Stop it there now.', { kind: 'sas', mode: steers || !this.tilted ? 'stability' : 'prograde' });
  }

  /** Throttle and staging; null while the engines run as they should. */
  private power(s: SimSnapshot, v: VesselSnapshot, stage: number, thin: boolean): GuideAdvice | null {
    const r = s.readouts;
    const { stages } = s.staging;
    const next = stages[this.firedStages] ?? null;
    const lit = s.simUt - this.lastLitUt;
    const lighting = (): GuideAdvice => say('nextEngine', stage, 'wait', 'Engine lighting', 'It takes a few seconds. Leave the stage key alone: another press would drop it.');
    if (this.firedStages > 1 && lit < SETTLING_TIME) return lighting();
    if (enginesThrust(v) > 0) {
      if (thin && offPath(v) < NEAR_PATH && s.simUt - this.lastStageUt > LIGHTING_TIME && !s.staging.lockout && next !== null && !propulsive(next) && laterPropulsive(stages, this.firedStages)) {
        return say('jettison', stage, 'do', 'Drop the dead weight', `The air is gone, so the shell around the payload is not needed any more: ${next.label.toLowerCase()}.`, { kind: 'stage' });
      }
      return this.pace(s, stage);
    }
    const comes = engineReady(v) || lit < LIGHTING_TIME;
    if (comes && r.throttle < 0.05 && r.dynamicPressure > SLOWED_Q && !fallsBackwards(s)) return say('overspeed', stage, 'wait', 'Too fast, too low', 'Leave the engines off until the air has slowed the rocket down.');
    if (comes && r.throttle < 0.05) return this.open(s, stage, 'Open the throttle', 'The engines are off and you are not in orbit yet.');
    if (comes) return lighting();
    // (A stage whose engines were switched off states no propellant, whatever it holds.)
    const share = this.stagesLeft(s)[0]?.propellantFraction ?? null;
    const dry = share !== null ? share < DRY : v.parts.some((p) => p.modules.some((m) => m.type === 'engine' && m.active && m.flameout));
    if (next === null || !laterPropulsive(stages, this.firedStages - 1)) return say('spent', stage, 'warn', dry ? 'Out of fuel' : 'The engines are off for good', `${dry ? 'There is not enough left' : 'Nothing on this ship lights them again'} for an orbit that stays up. Watch how the flight ends, or fly again now.`);
    if (!mayPart(s)) return say('rise', stage, 'wait', `${dry ? 'Tank empty' : 'The engines are off for good'}: not yet`, `The next stage comes, but the air here is so thick that ${dry ? 'it could turn the ship over and break it as the stage goes' : 'the stage, still heavy with fuel, could run into the ship as it goes'}. The ship climbs out of it by itself: leave the stage key alone.`);
    if (!dry) return say('spent', stage, 'warn', 'The engines are off for good', 'All that is left to try is the next stage: this one falls away and the engine above it lights.', { kind: 'stage' });
    return say('burnout', stage, 'do', 'Tank empty: drop it', 'Fire the next stage. It falls away and the engine above it lights.', { kind: 'stage' });
  }

  /** The lever against the weight that is left: the last propellant of a stage would push the ship harder than it can take. */
  private pace(s: SimSnapshot, stage: number): GuideAdvice | null {
    const r = s.readouts;
    // (In a fall tail first it is the air that pushes, and the engines are what ends it.)
    this.easing = !fallsBackwards(s) && r.throttle > 0.1 && r.gLoad > (this.easing ? EASE_TO : EASE_FROM);
    if (this.easing) return say('ease', stage, 'do', 'Ease the throttle', `The tanks are nearly empty and the ship is light: ${r.gLoad.toFixed(1)} g now, and more would break it. Short taps until the g load reads ${EASE_TO}.`, { kind: 'throttleDown' });
    if (r.dynamicPressure > SLOWED_Q && !fallsBackwards(s)) return null;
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
    if (fallsBackwards(s)) return this.sinks(s, v) ? say('spent', CLIMB, 'warn', 'The engines are too weak', 'They do not stop this fall above the ground. Watch how the flight ends, or fly again now.') : say('turn', CLIMB, 'wait', 'Hands off', 'The engines stop the fall. Then the climb goes on.');
    const flowTilt = Math.atan2(r.horizontalSpeed, Math.max(1, r.verticalSpeed));
    const climbs = climbTilt(height, r.speedSurface, gravityOf(s, v));
    if (r.sasMode === 'prograde') {
      if (!this.tilted && flowTilt > 0.3 * TILT_ANGLE) this.tilted = true;
      if (this.tilted) return this.handsOff(s);
    }
    const lean = r.tiltFromVertical;
    const { up, east } = this.frame(s);
    // (A tilt is measured from the airflow, by what the joints can take, but is never more than that of a climb from here, wherever a fall has left the path.)
    const room = airRoom(r.dynamicPressure, this.loadLimit, TILT_LOAD_SHARE);
    const goal = Math.min(height < 2 * PROGRADE_HEIGHT ? TILT_ANGLE : Math.max(TILT_ANGLE, climbs), flowTilt + room);
    const back = Math.max(goal, flowTilt - room);
    // (The path comes round to where the nose points.)
    const flat = Math.max(flowTilt, lean) > TILT_ANGLE + QUICK_TURN * climbs;
    const over = height < PROGRADE_HEIGHT ? TILT_OVER : flat ? LEANS_OVER : Infinity;
    const turning = -this.pitchRate(v, up);
    if (this.tilting === null) {
      if (!this.tilted && Math.abs(turning) < PITCH_REST) {
        if (lean < goal - TILT_SHORT) this.tilting = 1;
        else this.tilted = true;
      }
      if (lean > back + over && lean + this.lead * turning > back + TILT_DONE) this.tilting = -1;
    } else if (((this.tilting > 0 ? goal : back) - lean - this.lead * turning) * this.tilting < TILT_DONE) {
      // (Prograde is the next order: a hand that is quick with it takes the nose back to the path, and the tilt has done its work.)
      this.tilted ||= this.tilting > 0 && height >= PROGRADE_HEIGHT;
      this.tilting = null;
    }
    if (this.tilting !== null) {
      const on = this.tilting > 0;
      const how = `${this.holding ? 'Hold the key' : 'Short taps'}. The rocket leans ${degrees(lean)} now`;
      return this.steered(s, TILT, on ? 'tilt' : 'raise the nose', () =>
        on
          ? say('tilt', TILT, 'do', `Tilt ${degrees(goal)} east`, `${how}; orbit is sideways speed, and this is where it starts.`, this.steer(s, east, goal - lean), lean / goal)
          : say('tilt', TILT, 'do', `Back to ${degrees(back)}`, `${how}, more than it should this low.`, this.steer(s, up, lean - back)),
      );
    }
    if (height < PROGRADE_HEIGHT) {
      return say('settle', TILT, 'wait', 'Let it lean', `Hold this until ${km(PROGRADE_HEIGHT)}: the path comes round to where the nose points.`, null, height / PROGRADE_HEIGHT);
    }
    if (flat) return say('turn', CLIMB, 'wait', 'Hands off', 'The engines lift the rocket first: its path is still too flat to follow.');
    return say('prograde', TILT, 'do', 'Follow the path', 'Set the SAS to prograde: the nose then stays in the airflow all the way up.', { kind: 'sas', mode: 'prograde' });
  }

  private handsOff(s: SimSnapshot): GuideAdvice {
    const { sasEnabled, sasMode } = s.readouts;
    const why = sasEnabled && sasMode === 'prograde' ? 'The path bends toward the horizon by itself.' : 'The nose is where it belongs.';
    return say('turn', CLIMB, 'wait', 'Hands off', `${why} Next: the stage key when the engines stop, not before.`, null, this.stagesLeft(s)[0]?.propellantFraction ?? null);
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
      const room = airRoom(r.dynamicPressure, this.loadLimit, TILT_LOAD_SHARE);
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

  private stagesLeft(s: SimSnapshot): StageInfo[] {
    return stagesLeft(s, this.firedStages);
  }

  /** Acceleration of the stage in use at full throttle, m/s^2 (what its engines will give while they still light). */
  private accel(s: SimSnapshot): number {
    return (this.stagesLeft(s)[0]?.thrustVac ?? 0) / Math.max(1, s.readouts.mass);
  }

  private climb(s: SimSnapshot, v: VesselSnapshot): Climb {
    return climbOf(s, v, this.target, burnsLeft(this.stagesLeft(s)));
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

const gravityOf = (s: SimSnapshot, v: VesselSnapshot): number => (s.patches.current[0]?.conic.mu ?? 0) / v3.lenSq(v.r);

/**
 * The tilt from the vertical, rad, from which a climb goes on by itself at this height and speed. Gravity bends a slow path
 * down faster: one that a fall has slowed has to be as steep as one that has just left the pad.
 */
function climbTilt(height: number, speed: number, gravity: number): number {
  const at = (h: number): number => Math.PI / 2 - programmePitch(NOMINAL_PITCH_PROGRAMME, h);
  const bend = (at(height + 100) - at(height)) / 100;
  return Math.min(at(height), Math.atan((bend * speed ** 2) / gravity));
}

const deploysCanopy = (s: StageInfo): boolean => s.actionKinds.includes('deployParachute');
/** How far the nose points off the way the ship flies, rad. */
const offPath = (v: VesselSnapshot): number => v3.angle(quat.rotate(v.q, { x: 0, y: 1, z: 0 }), v.v);

/** How fast the nose swings, rad/s (a roll moves it nowhere). */
const turnRate = (v: VesselSnapshot): number => Math.hypot(v.w.x, v.w.z);

function say(step: GuideStep, stage: number, tone: GuideAdvice['tone'], title: string, text: string, act: GuideAct | null = null, progress: number | null = null): GuideAdvice {
  return { step, stage, tone, title, text, act, progress: progress === null ? null : Math.max(0, Math.min(1, progress)) };
}

/**
 * The ascent pilot: flies ANY vehicle to an orbit, from its pad or from whatever state it is handed, with the vehicle's
 * capabilities (data) and the snapshot, through the controls and commands a player has.
 *
 * It keeps no plan. At every tick what to do follows from what the ship is and does:
 *   in the air      the nose goes where the height asks for it and never further from the airflow than the weakest joint
 *                   takes at this dynamic pressure; a ship that sinks raises it
 *   above the air   one steady elevation over all the burns that are left ends the climb level, at the speed of the orbit
 *                   that is asked for (`steadyPitch`), turned into its plane where it can pay for that; a ship that is
 *                   high enough already coasts to the top of its path and burns there
 *   staging         a stage that has nothing left to give is dropped, but not in thick air: the ship first coasts out of it.
 *                   One that still burns is dropped only when orbit is in reach without it and not with it
 *   giving up       when all that is left does not reach orbit, for certain, a crew under parachutes is brought down: with
 *                   the engines first where the fall would be too hard for them, then in the capsule. Every other ship ends
 *                   with the reason.
 * `phase` names what it does now for the player and the log; nothing is decided by it.
 */
import type { VehicleCapabilities } from '@/core/contracts/vehicle';
import { bendingAngle } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { airRoom, burnsLeft, climbOf, crewOf, DEFAULT_AIR_LOAD, DOUBT, fallIsSurvivable, fallNow, hasTower, laterPropulsive, mayPart, PARTING_Q, propulsive, SCALE_HEIGHT, softeningBurn, stagesLeft, steersToOrbit, THIN_AIR_Q, thinAir, withinAirflow } from '../ascentLaw';
import { NOMINAL_PITCH_PROGRAMME, outlook, programmePitch, steadyPitch, type Burn, type Climb, type Outlook } from '../guidance';
import { LaunchGuide } from '../launchGuide';
import { besidePlane, headingFor, launchWindow, turnDeltaV } from '../launchPlane';
import { above, deg, engineReady, enginesThrust, G0, GenericPilot, horizontalOf } from './common';

/** The orbit a climb ends in: its apsides over the body's reference radius, m, and its plane (`launchPlane.ts`; null: whichever the climb is in). */
export interface TargetOrbit {
  periapsis: number;
  apoapsis: number;
  normal?: Vec3 | null;
}

export interface AscentOptions {
  /** The orbit asked for. Without one the climb ends in the first low orbit that stays up. */
  orbit?: TargetOrbit;
  /** Stay on the pad until it crosses the plane of `orbit`, but no longer than this, s (default: lift off at once). */
  awaitPlane?: number;
  /**
   * What is to be left in orbit, m/s, after a turn into the plane of `orbit` (default 0). A turn that leaves less, or less
   * than it takes, is not begun: the climb ends in the plane it is in, and `word` says so.
   */
  keeps?: number;
  /** Largest acceleration flown, in g (default 4). */
  maxG?: number;
  /** In orbit, fire the next stage when it is a separation without delta-v of its own or the payload's first burn (default false). */
  separateInOrbit?: boolean;
  /** Seconds to watch after the separation in orbit (default 35). */
  watchAfterSeparation?: number;
  /** Lift off from the ground of an airless body with the engines that are lit (default false: a start from a pad). */
  fromSurface?: boolean;
  /** Bring the crew down from here instead of climbing on, for this reason (told at the end). */
  comeHome?: string;
  /** Height of the air of every body that has any, m (none: nobody can be brought down under parachutes). */
  air?: Readonly<Record<string, number>>;
}

/** The first low orbit that stays up, m, and the altitude a higher one is entered from: the climb there costs least. */
export const LOW_ORBIT: TargetOrbit = { periapsis: 185_000, apoapsis: 205_000 };
/** A target orbit is met within this, m; its lower side is aimed at no closer under its upper one. */
const APSIS_BAND = 12_000;
/** A ship that sinks on its way to orbit is caught over this share of the air's height, or it burns. */
const CATCH_SHARE = 0.87;
/** The climb may end this far over the altitude it is aimed at, m. */
const OVER = 15_000;

/** Seconds a stage's engines may take from the press to thrust (separation, delays, spool-up). */
const LIGHTING_TIME = 7;
/** A stage press the ship does not show after this long, s, was refused. */
const STAGE_ANSWER_TIME = 3;
/** A gap this long between two looks at the ship, s: it flew without this pilot meanwhile. */
const AWAY_TIME = 2;
/** A pad that has just left the plane of the orbit, by less than this, rad, is still under it: the climb takes out the rest. */
const ON_PLANE = deg(0.2);
/** This near to the plane, rad, a climb ends in it all the same: a pad that was carried past it need not wait for the next time. */
const NEAR_PLANE = deg(2);
/** Time runs at its own pace again this many seconds of the clock on the wall before the window. */
const SLOW_DOWN = 5;
/** A turn into the plane of the orbit costs this much more than the bare speed of it. */
const TURN_LOSS = 1.15;
/** An orbit that lies further from the plane that was asked for, rad, is told as such. */
const OFF_PLANE = deg(1);
/** The clamps let go within this long, s, or the engines are too weak for the ship. */
const PAD_TIME = 60;

/** The share of the air load of the weakest joint that steering may spend. */
const LOAD_SHARE = 0.45;
/** The load that is in sight this long ahead counts, s: a ship that falls meets thicker air every second. */
const LOAD_AHEAD = 4;
/** From this dynamic pressure the throttle is eased, and at the second it is at its least, Pa. */
const EASE_Q = 40_000;
const LEAST_Q = 50_000;
/** Slower than this against the air, m/s, a ship has no path yet that the nose could be compared with. */
const SLOW = 80;
/** A path this much under the pitch of the climb is answered by raising the nose, by at most the second, rad. */
const LAG = deg(6);
const RAISE = deg(40);
/** From the ground of an airless body: straight up this high, m, before the closed loop steers. */
const SURFACE_CLEAR_HEIGHT = 150;

/** A coast to the apoapsis is taken above this altitude, m, and when the apoapsis is at least this far ahead, s. */
const COAST_ALTITUDE = 80_000;
const COAST_MIN_TIME = 60;
/** A burn at an apsis begins this long before its half, s, for the engines to light; one that is late still counts within this share of a turn. */
const LIGHT_LEAD = 4;
const NEAR_APSIS = 0.05;
/** A path whose lowest point is over this share of the air's height (or of the target, where there is none) lasts another turn. */
const LASTS_SHARE = 0.9;
/** A burn at an apsis runs only with the nose within this of its way, rad; within the second the engine may help it round. */
const ALIGNED = deg(4);
const TURNS_ON_ENGINE = deg(40);
/** A burn at an apsis gives the speed that is missing in no less than this, s. */
const APSIS_EASE = 5;
/** Above this altitude, m, or while it points down, a nose further off its way than this, rad, is turned before the engine pushes hard. */
const HIGH = 90_000;
const ASTRAY = deg(50);
const TURN_LEVER = 0.1;
/** The lever that spares the crew follows what the engines give in so long, s, and never puts them out. */
const LEVER_TIME = 1;
const LEAST_LEVER = 0.01;
/** A nose that has not come nearer than that after so long, s, is not turned by what the ship has now. */
const STUCK_TIME = 25;
const CALMER = 0.8;
/** A ship that sinks faster than this, m/s, and would be on the ground within this long, s, may be past holding. */
const SINKS = 3;
const GROUND_TIME = 60;
/** The ship is at rest below this rate, rad/s; the engines stay lit for so long, s, to bring it there. */
const REST_SPIN = 0.015;
const REST_TIME = 5;

/** Seconds between two looks ahead, and how long they must agree, s, before a ship is given up. */
const LOOK_PERIOD = 1;
const CERTAIN = 5;
/** The look ahead is worth nothing under this height, m, where the climb has hardly begun. */
const LOOK_HEIGHT = 1000;
/** A piece that turns faster than this, rad/s, for this long in the air, s, is not caught any more. */
const LOST_SPIN = 1.2;
const LOST_TIME = 8;
/** A nose that leaves the airflow and has spent this share of what the joints take, for this long, s, is not brought back any more. */
const LOST_LOAD = 0.75;
const LOST_HOLD = 0.4;
/** Past what they take, joints hold for a moment only, s. */
const BREAK_HOLD = 0.05;
/** A burn that softens a fall ends at the latest at this share of the air's height. */
const SOFTEN_FLOOR = 0.68;
/** A burn this short, s, softens no fall. */
const LAST_DROPS = 8;
/** Engines run down within this long, s. */
const ENGINES_STOP = 6;
/** Seconds between two presses on the way down. */
const PRESS_PERIOD = 1.5;

const metres = (x: number): string => (Math.round(x / 10) * 10).toLocaleString('en-US');

export class AscentPilot extends GenericPilot {
  private goal: TargetOrbit;
  /** Where the powered climb ends level, m. */
  private readonly entry: number;
  private readonly exact: boolean;
  private readonly maxAccel: number;
  private readonly loadLimit: number;
  private readonly air: Readonly<Record<string, number>>;
  private h0 = 0;
  private flownUt = Infinity;
  private pressUt = -Infinity;
  /** How long the lever has been open without thrust, s. */
  private dry = 0;
  private coasting = false;
  private settles = false;
  private look = { due: -Infinity, badSince: Infinity, dearSince: Infinity, short: 0 };
  /** The turn into the plane was found worth it, and has begun. */
  private turns = false;
  private spinSince = Infinity;
  private lever = 1;
  private astrayFor = 0;
  private astraySpin = 0;
  private pushesSince = Infinity;
  private load = { value: 0, risesFor: 0 };
  private guide: LaunchGuide | null = null;
  private let = false;
  private soften: { due: number; hard: boolean; way: number | null } = { due: -Infinity, hard: false, way: null };
  private softenedFor = 0;
  /** The highest dynamic pressure seen, Pa, and the largest q x angle of attack, Pa rad. */
  maxQ = 0;
  maxQAlpha = 0;
  /** Stage indices fired, with the time. */
  readonly firings: { stage: number; ut: number; label: string }[] = [];
  orbitUt: number | null = null;
  separationUt: number | null = null;
  /** Why the climb was given up, for the player; null while it was not. */
  reason: string | null = null;
  /** Seconds until the pad crosses the plane that is waited for; null when nothing is. */
  launchIn: number | null = null;
  /** What the player ought to know of a climb that did not fail: the plane that was asked for is missed. */
  word: string | null = null;

  constructor(caps: VehicleCapabilities, private readonly options: AscentOptions = {}) {
    super(caps);
    const asked = options.orbit ?? LOW_ORBIT;
    this.exact = options.orbit !== undefined;
    this.goal = { ...asked, periapsis: Math.min(asked.periapsis, asked.apoapsis - APSIS_BAND) };
    this.entry = Math.min(asked.apoapsis, Math.max(asked.periapsis, LOW_ORBIT.apoapsis));
    this.maxAccel = (options.maxG ?? 4) * G0;
    this.loadLimit = caps.airLoadLimit ?? DEFAULT_AIR_LOAD;
    this.air = options.air ?? {};
  }

  /** It brings the crew down, and climbs no more. */
  get bringsHome(): boolean {
    return this.guide !== null;
  }

  protected start(): void {
    this.staged = this.s.staging.nextStage;
    if (this.v.situation === 'prelaunch') this.h0 = this.rd.altitudeAsl;
    else if (this.options.fromSurface) this.h0 = this.rd.altitudeAsl;
    this.phase = 'climb';
    if (this.options.comeHome !== undefined) this.beyondHelp(this.options.comeHome, 0);
  }

  protected tick(): void {
    if (this.failure !== null) return;
    this.watch();
    if (this.guide) return this.comeHome();
    const { situation } = this.v;
    if (situation === 'prelaunch') return this.onPad();
    if ((situation === 'landed' || situation === 'splashed') && !this.options.fromSurface) return this.giveUp('The ship stands on the ground, not on its pad.');
    if (this.orbitUt !== null || this.arrived()) return this.inOrbit();
    this.climb();
  }

  /** What has happened since the last look: the ship's own count of its stages, a gap, the loads. */
  private watch(): void {
    const own = this.s.staging.nextStage;
    if (own > this.staged) this.lastStageUt = this.ut;
    if (own !== this.staged && (own > this.staged || this.ut - this.pressUt > STAGE_ANSWER_TIME)) this.staged = own;
    if (this.ut - this.flownUt > AWAY_TIME) this.dry = 0;
    this.flownUt = this.ut;
    this.pushesSince = enginesThrust(this.v) > 0 ? Math.min(this.pushesSince, this.ut) : Infinity;
    this.dry = this.rd.throttle > 0 && enginesThrust(this.v) <= 0 ? this.dry + this.dt : 0;
    const q = this.rd.dynamicPressure;
    this.maxQ = Math.max(this.maxQ, q);
    this.maxQAlpha = Math.max(this.maxQAlpha, q * bendingAngle(this.rd.angleOfAttack));
  }

  private show(phase: string): void {
    if (phase !== this.phase) this.go(phase);
  }

  private press(why: string): boolean {
    const i = this.staged;
    if (this.ut - this.pressUt < STAGE_ANSWER_TIME && this.s.staging.nextStage < this.staged) return false;
    if (!this.fireStage(why)) return false;
    this.pressUt = this.ut;
    this.dry = 0;
    this.firings.push({ stage: i, ut: this.ut, label: this.stageCap(i)?.label ?? '' });
    return true;
  }

  // ------------------------------------------------------------------------------------------- the pad

  private onPad(): void {
    const { up } = this.horizon();
    if (this.staged === 0 && this.waitsForPlane()) return;
    this.show('pad');
    this.ensureSas(true);
    this.out.throttle = 1;
    if (this.staged === 0) this.press('lift-off');
    this.pointAt(up, { dorsal: v3.neg(this.heading(up)) });
    if (this.phaseTime > PAD_TIME) this.giveUp('The engines are too weak to lift this ship off its pad.');
  }

  /** The pad has not come to the plane yet that the climb is to end in. */
  private waitsForPlane(): boolean {
    this.launchIn = null;
    const { normal } = this.goal;
    const { awaitPlane } = this.options;
    if (awaitPlane === undefined || !normal) return false;
    const { spinRoot } = this.body;
    const beside = besidePlane(this.v.r, normal);
    const leaves = v3.dot(v3.cross(spinRoot, this.v.r), normal) * beside >= 0;
    if (leaves && Math.abs(beside) <= ON_PLANE) return false;
    const { wait, offset } = launchWindow({ r: this.v.r, pole: this.pole(), rate: v3.dot(spinRoot, this.pole()), normal, speed: 1 });
    if (offset > ON_PLANE || wait > awaitPlane) {
      if (Math.abs(beside) <= NEAR_PLANE) return false;
      this.giveUp(offset > ON_PLANE ? 'That orbit never passes over this pad: its plane is tilted less than the pad lies from the equator.' : 'The pad does not come under that orbit soon enough.');
      return true;
    }
    this.show('window');
    this.launchIn = wait;
    if (this.s.warp.index > 0 && wait < SLOW_DOWN * this.s.warp.factor) this.setWarp(0);
    return true;
  }

  // ----------------------------------------------------------------------------------------- the climb

  /** Way along the horizon the thrust goes: the one the ship has, or into the plane that is asked for. */
  private heading(up: Vec3): Vec3 {
    return this.goal.normal ? headingFor(this.goal.normal, this.v.r, this.v.v, this.entrySpeed()) : horizontalOf(this.v.v, up, this.horizon().east);
  }

  private climb(): void {
    const { up } = this.horizon();
    const heading = this.heading(up);
    const burns = burnsLeft(stagesLeft(this.s));
    if (!this.coasting) this.ensureSas(true);
    if (this.lookAhead(burns)) return this.guide ? this.comeHome() : undefined;
    const aloft = this.options.fromSurface || steersToOrbit(this.s);
    if (aloft) this.ensureRcs(true);
    const full = burns[0]?.accel ?? 0;
    this.out.throttle = this.withinLimit(full);
    if (this.options.fromSurface && this.rd.altitudeAsl - this.h0 < SURFACE_CLEAR_HEIGHT) {
      this.show('vertical');
      this.pointAt(up, { dorsal: v3.neg(heading) });
    } else if (aloft) this.toOrbit(heading, up, burns);
    else this.throughAir(heading, up);
    this.staging(burns);
  }

  /**
   * The lever for engines that give `full` m/s^2 at the most, when the crew is to feel no more than its limit. How far an engine
   * can be throttled is not told, and at the lever's share of its travel it gives more than that share of its thrust: so the
   * lever is eased until they give what they should.
   */
  private withinLimit(full: number): number {
    const share = full > this.maxAccel ? this.maxAccel / full : 1;
    this.lever = share < 1 ? Math.max(LEAST_LEVER, Math.min(share, this.lever + ((share - this.thrustAccel() / full) * this.dt) / LEVER_TIME)) : 1;
    return this.lever;
  }

  /** Through the thick air: by the height, within what the joints take. */
  private throughAir(heading: Vec3, up: Vec3): void {
    const { altitudeAsl, verticalSpeed, dynamicPressure: q } = this.rd;
    const air = this.surfaceVelocity();
    const speed = v3.len(air);
    let pitch = programmePitch(NOMINAL_PITCH_PROGRAMME, altitudeAsl - this.h0);
    this.show(pitch >= Math.PI / 2 ? 'vertical' : 'turn');
    if (speed > SLOW) {
      const path = Math.asin(Math.max(-1, Math.min(1, verticalSpeed / speed)));
      pitch = Math.min(Math.PI / 2, pitch + Math.max(0, Math.min(RAISE, pitch - path - LAG)));
    }
    const want = above(pitch, heading, up);
    const dir = this.fliesInto(want, air);
    // (A dive is not to be made faster; a fall on the engines is stopped by nothing else.)
    if (verticalSpeed >= 0 || v3.dot(dir, air) >= 0) this.out.throttle *= dir !== want && verticalSpeed < -0.7 * speed ? 0 : Math.max(0.3, Math.min(1, (LEAST_Q - q) / (LEAST_Q - EASE_Q)));
    this.pointAt(dir, { dorsal: above(pitch + Math.PI / 2, heading, up), trim: true });
  }

  /** Tail first: the engines push against the fall. */
  private fallsBackwards(): boolean {
    return this.rd.verticalSpeed < 0 && v3.dot(this.nose(), this.surfaceVelocity()) < 0;
  }

  /** The way nearest to `want` on which the air does not break the ship. Wind along it bends it from neither end: one that falls tail first stays so while the air is too thick to turn in. */
  private fliesInto(want: Vec3, air: Vec3): Vec3 {
    const { dynamicPressure: q, verticalSpeed } = this.rd;
    const ahead = q * Math.exp((LOAD_AHEAD * Math.max(0, -verticalSpeed)) / SCALE_HEIGHT);
    const room = airRoom(ahead, this.loadLimit, LOAD_SHARE);
    const along = this.fallsBackwards() ? v3.neg(air) : air;
    if (v3.len(air) < 1 || v3.angle(want, along) <= room || (verticalSpeed < 0 && this.brakes())) return want;
    return withinAirflow(want, along, room);
  }

  /** A ship that falls, and is to turn onto its engines: whether they stop it before the air on its side would break it. */
  private brakes(): boolean {
    const { aero } = this.v;
    const r = v3.len(this.v.r);
    const gravity = this.mu() / (r * r);
    const push = Math.min(this.maxAccel, burnsLeft(stagesLeft(this.s))[0]?.accel ?? 0) - gravity;
    if (push <= 0 || !engineReady(this.v)) return false;
    let speed = -this.rd.verticalSpeed;
    // (What it flies along the ground the engines do not take away meanwhile.)
    const level = v3.lenSq(this.surfaceVelocity()) - speed * speed;
    let density = aero.airDensity;
    let peak = 0;
    for (let t = 0; t < 200 && speed > 0; t++) {
      peak = Math.max(peak, 0.5 * density * (level + speed * speed));
      density *= Math.exp(speed / SCALE_HEIGHT);
      speed -= push;
    }
    return (peak * Math.PI) / 2 < 0.9 * this.loadLimit;
  }

  /** Above the thick air: level into the orbit, or by way of the top of the path where that is high enough already. */
  private toOrbit(heading: Vec3, up: Vec3, burns: readonly Burn[]): void {
    const { apoapsisAltitude: apoapsis, periapsisAltitude: periapsis, verticalSpeed } = this.rd;
    const { goal } = this;
    const apsis = this.apsisBurn(burns);
    if (apsis !== null) {
      const { wait, past, time, deltaV } = apsis;
      // (Not when so much speed is missing that the burn there takes longer than the way there. A burn that has begun goes on
      // while the ship is anywhere near the apsis: engines take their time to light.)
      const early = 0.5 * time + LIGHT_LEAD;
      const near = (this.coasting ? 0 : NEAR_APSIS) * (this.rd.period ?? 0);
      this.coasting = this.lasts() ? wait > Math.max(early, near) && past > Math.max(early, NEAR_APSIS * (this.rd.period ?? 0)) : wait > (this.coasting ? early : Math.max(time, COAST_MIN_TIME, this.rd.periapsisAltitude > 0 ? near : 0));
      // (A burn against the way the ship flies turns no plane.)
      const along = deltaV < 0 ? v3.neg(horizontalOf(this.v.v, up, heading)) : v3.normalize(v3.reject(heading, up));
      if (this.coasting) {
        const spin = v3.len(this.v.w);
        if (this.phase !== 'coast') this.settles = spin > REST_SPIN;
        this.show('coast');
        this.dry = 0;
        // (A spin that is left over when the engines go out stays for the whole coast on a stage without thrusters.)
        this.settles &&= enginesThrust(this.v) > 0 && spin > REST_SPIN && this.phaseTime < REST_TIME;
        if (this.settles) {
          this.out.throttle = 0.01;
          this.pointAt(this.nose(), { trim: true });
          return;
        }
        this.out.throttle = 0;
        this.waitsAlong(along, deltaV < 0 ? 'retrograde' : 'prograde', up);
        return;
      }
      if (this.lasts()) {
        this.show('circularise');
        const error = this.pointAt(along, { dorsal: up, trim: true });
        // (Nothing until the nose is on its way: a burn off it would raise the wrong side of the orbit. A stage without
        // thrusters turns by its engine alone, lit low for the last of the way.)
        if (error > ALIGNED) this.dry = 0;
        const stuck = this.astray(error) > STUCK_TIME && v3.len(this.v.w) < REST_SPIN;
        this.out.throttle = error > ALIGNED ? (error < TURNS_ON_ENGINE || stuck ? 0.01 : 0) : Math.min(this.out.throttle, Math.max(0.02, Math.abs(deltaV) / (Math.max(burns[0]?.accel ?? 1, 0.05) * APSIS_EASE)));
        return;
      }
    } else this.coasting = false;
    this.show('upper');
    const pitch = steadyPitch({ ...this.path(burns), apoapsis: goal.apoapsis });
    const dir = this.fliesInto(above(pitch, heading, up), this.surfaceVelocity());
    const error = this.pointAt(dir, { dorsal: above(pitch + Math.PI / 2, heading, up), trim: true });
    // Close to the orbit, gently: its far side rises fast at orbital speed.
    const short = Math.max(goal.periapsis - periapsis, 0.5 * (goal.apoapsis - apoapsis));
    if (this.rd.altitudeAsl > 0.6 * this.entry && short < 60_000) this.out.throttle = Math.min(this.out.throttle, Math.max(0.25, short / 60_000));
    this.dropsWild(error);
    // (Full thrust with the nose down stops no fall: it drives her into it.)
    const downward = v3.dot(this.nose(), up) < 0;
    if (error > ASTRAY && (downward || (this.rd.altitudeAsl > HIGH && (verticalSpeed > 0 || periapsis > 0)))) this.out.throttle = Math.min(this.out.throttle, TURN_LEVER);
  }

  /**
   * The nose waits where the next burn wants it. Without its engines a heavy ship turns so weakly that only its own hold, which
   * knows how weakly, brings it to rest there.
   */
  private waitsAlong(along: Vec3, mode: 'prograde' | 'retrograde', up: Vec3): void {
    this.attitude.reset();
    if (!this.rd.sasModesAvailable.includes(mode)) this.pointAt(along, { dorsal: up });
    else this.ensureSas(true, mode);
  }

  /** For how long the nose has been far off its way, s; a moment on it in a tumble takes little of that back. */
  private astray(error: number): number {
    if (this.astrayFor === 0) this.astraySpin = v3.len(this.v.w);
    this.astrayFor = Math.max(0, this.astrayFor + (error > ASTRAY ? this.dt : -0.5 * this.dt));
    return this.astrayFor;
  }

  /** A stage whose engines push so far beside its middle that nothing holds it against them is worth less than none. */
  private dropsWild(error: number): void {
    if (this.astray(error) < STUCK_TIME || this.ut - this.pushesSince < STUCK_TIME || this.sinceStaging < 2 * STUCK_TIME) return;
    if (!laterPropulsive(this.s.staging.stages, this.s.staging.nextStage - 1) || !mayPart(this.s)) return;
    this.astrayFor = 0;
    // (A tumble that grows calmer is being caught.)
    if (v3.len(this.v.w) > CALMER * this.astraySpin) this.press('this stage cannot be steered');
  }

  /** The climb under way, for the look ahead and the steering. */
  private path(burns: readonly Burn[]): Climb {
    const air = this.air[this.v.bodyId] ?? 0;
    return { ...climbOf(this.s, this.v, this.entry, burns), over: OVER, maxAccel: this.maxAccel, catchAt: (this.rd.altitudeAsl > (CATCH_SHARE + 0.02) * air ? CATCH_SHARE * air : 0.75 * this.rd.altitudeAsl) };
  }

  /** The path does not come down into the air on this turn. */
  private lasts(): boolean {
    const air = this.air[this.v.bodyId];
    return this.rd.periapsisAltitude > LASTS_SHARE * (air ?? Math.min(this.goal.periapsis, LOW_ORBIT.periapsis));
  }

  /**
   * The burn at an end of the path that mends its other end: `wait` s from now and `past` s after the last time there, for
   * about `time` s, `deltaV` m/s ahead (negative: back). Null when there is none to wait for: the climb goes on under power.
   */
  private apsisBurn(burns: readonly Burn[]): { wait: number; past: number; time: number; deltaV: number } | null {
    const { apoapsisAltitude: apoapsis, periapsisAltitude: periapsis, timeToApoapsis, timeToPeriapsis, altitudeAsl, verticalSpeed } = this.rd;
    const { goal } = this;
    if (!Number.isFinite(apoapsis) || !(this.caps.rcs || this.lasts())) return null;
    const speedAt = (here: number, there: number): number => {
      const [a, b] = [this.radius() + here, this.radius() + there];
      return Math.sqrt(Math.max(0, this.mu() * (2 / a - 2 / (a + b))));
    };
    const burn = (at: number, from: number, to: number, wait: number | null): { wait: number; past: number; time: number; deltaV: number } => {
      const deltaV = speedAt(at, to) - speedAt(at, from);
      const time = Math.abs(deltaV) / Math.max(0.05, Math.min(burns[0]?.accel ?? 1, this.maxAccel));
      return { wait: wait ?? 0, past: (this.rd.period ?? Infinity) - (wait ?? 0), time, deltaV };
    };
    const high = apoapsis >= goal.apoapsis - (this.exact ? APSIS_BAND : 0);
    if (periapsis < goal.periapsis) {
      if (!high) return null;
      if (!this.lasts() && (altitudeAsl < COAST_ALTITUDE || verticalSpeed <= 0)) return null;
      return burn(apoapsis, periapsis, goal.periapsis + 0.25 * APSIS_BAND, timeToApoapsis);
    }
    return burn(periapsis, apoapsis, goal.apoapsis, timeToPeriapsis);
  }

  private arrived(): boolean {
    const { apoapsisAltitude: apoapsis, periapsisAltitude: periapsis } = this.rd;
    if (!(periapsis >= this.goal.periapsis) || !Number.isFinite(apoapsis)) return false;
    return !this.exact || Math.abs(apoapsis - this.goal.apoapsis) <= APSIS_BAND;
  }

  private inOrbit(): void {
    this.out.throttle = 0;
    this.ensureSas(true);
    if (this.orbitUt === null) {
      this.orbitUt = this.ut;
      const tilt = this.goal.normal ? v3.angle(v3.cross(this.v.r, this.v.v), this.goal.normal) : 0;
      if (tilt > OFF_PLANE) this.word = `This orbit is tilted ${(tilt / deg(1)).toFixed(1)}° against the one it was to match.`;
      this.go('orbit', Infinity, this.orbitText());
    }
    if (this.separationUt !== null) {
      if (this.ut - this.separationUt >= (this.options.watchAfterSeparation ?? 35)) this.finish('separated and watched');
      return;
    }
    if (!this.options.separateInOrbit || this.stageCap(this.staged) === null) return this.finish(this.orbitText());
    if (this.phaseTime > 3 && this.press('separation in orbit')) this.separationUt = this.ut;
  }

  private orbitText(): string {
    return `orbit: periapsis ${(this.rd.periapsisAltitude / 1000).toFixed(1)} km, apoapsis ${(this.rd.apoapsisAltitude / 1000).toFixed(1)} km`;
  }

  // ----------------------------------------------------------------------------------------- the stages

  private staging(burns: readonly Burn[]): void {
    const { stages, nextStage } = this.s.staging;
    if (nextStage < this.staged) return;
    const next = stages[nextStage];
    const spent = this.spent();
    if (!spent) {
      // A shell is dead weight once the air is gone, unless the ship is on its way back into it.
      const shell = next !== undefined && !propulsive(next) && next.actionKinds.some((k) => k === 'decouple' || k.startsWith('jettison'));
      if (shell && !this.coasting && thinAir(this.s) && (this.rd.verticalSpeed > 0 || this.rd.altitudeAsl > HIGH) && laterPropulsive(stages, nextStage)) this.press('jettison in thin air');
      return;
    }
    if (!laterPropulsive(stages, nextStage - 1)) return this.beyondHelp('There is no engine left that could reach orbit', Math.max(this.look.short, this.missing()));
    this.out.throttle = 0;
    if (mayPart(this.s)) this.press('burn-out');
    else {
      this.show('rise');
      this.pointAt(v3.normalize(this.surfaceVelocity()));
    }
    if (burns.length === 0) this.dry = 0;
  }

  /** The stage in use has nothing left to give, or its engines are dead. */
  private spent(): boolean {
    const { stages, nextStage } = this.s.staging;
    const inUse = stages.slice(0, nextStage).findLast((x) => x.thrustVac > 0);
    if (enginesThrust(this.v) > 0) return false;
    return inUse === undefined || inUse.deltaVVac < 0.5 || this.dry > LIGHTING_TIME;
  }

  /** Speed missing for a circle at this height, m/s. */
  private missing(): number {
    return Math.max(0, Math.sqrt(this.mu() / v3.len(this.v.r)) - Math.sqrt(Math.max(0, this.rd.speedOrbital ** 2 - this.rd.verticalSpeed ** 2)));
  }

  // --------------------------------------------------------------------------------------- giving it up

  /** Whether orbit is still in reach; a stage that stands in its way is dropped. True when the climb was given up. */
  private lookAhead(burns: readonly Burn[]): boolean {
    const { altitudeAsl, dynamicPressure } = this.rd;
    const spin = v3.len(this.v.w);
    if (spin < LOST_SPIN || dynamicPressure < 100) this.spinSince = Infinity;
    else this.spinSince = Math.min(this.spinSince, this.ut);
    if (this.ut - this.spinSince > LOST_TIME) {
      this.beyondHelp('The ship tumbles in thick air and cannot be caught', 0);
      return true;
    }
    // (Only the escape of a crew is so quick: a ship that is let go breaks for certain.)
    const load = dynamicPressure * bendingAngle(this.rd.angleOfAttack);
    this.load = { value: load, risesFor: load > LOST_LOAD * this.loadLimit && load > this.load.value && dynamicPressure > PARTING_Q ? this.load.risesFor + this.dt : 0 };
    if (this.load.risesFor > (load > this.loadLimit ? BREAK_HOLD : LOST_HOLD) && hasTower(this.v)) {
      this.beyondHelp('The ship turned across the airflow, which was about to break it', 0);
      return true;
    }
    if (this.hitsGround(burns) && hasTower(this.v)) {
      this.beyondHelp('The engines cannot hold the ship up any more', 0);
      return true;
    }
    if (this.options.fromSurface || this.ut < this.look.due || altitudeAsl - this.h0 < LOOK_HEIGHT || burns.length === 0 || this.coasting) return false;
    this.look.due = this.ut + LOOK_PERIOD;
    const floor = altitudeAsl > 60_000 ? 55_000 : 0;
    const path = this.path(burns);
    const ahead = (left: readonly Burn[]): Outlook => outlook({ ...this.path(left), floor });
    const now = ahead(burns);
    this.mindPlane((turn) => outlook({ ...path, horizontalSpeed: path.horizontalSpeed - turn, floor }));
    if (now.reaches) {
      this.look.badSince = Infinity;
      return false;
    }
    if (burns.length > 1 && !this.spent() && mayPart(this.s) && this.ut - this.lastStageUt > LIGHTING_TIME && ahead(burns.slice(1)).reaches) {
      this.press('orbit is in reach only without this stage');
      return false;
    }
    // (The outlook knows one elevation up to the end: a fall that the engines can stop is judged once they have.)
    if (enginesThrust(this.v) > 0 && (burns[0]?.accel ?? 0) > this.mu() / v3.dot(this.v.r, this.v.r) && (this.fallsBackwards() || (this.rd.verticalSpeed < 0 && this.brakes()))) {
      this.look.badSince = Infinity;
      return false;
    }
    this.look.badSince = Math.min(this.look.badSince, this.ut);
    this.look.short = now.short;
    if (this.ut - this.look.badSince < CERTAIN || now.short < DOUBT) return false;
    this.beyondHelp('Orbit is out of reach with what is left', now.short);
    return true;
  }

  /** A plane that costs more to turn into than the ship has to spare is let go: the climb comes first. */
  private mindPlane(after: (turn: number) => Outlook): void {
    const { normal } = this.goal;
    if (!normal) return;
    const turn = TURN_LOSS * turnDeltaV(normal, this.v.r, this.v.v, this.entrySpeed());
    // (Speed that goes into the turn does not hold the ship up meanwhile: a weak engine may have the speed and not the time.)
    const { reaches, spare } = after(turn);
    // (A long turn is not begun when it takes more than it leaves: how much a weak engine loses in it is hardly known ahead. One
    // that has begun is finished as long as the orbit is not at stake: what it has cost is spent.)
    if (reaches && spare >= (turn < DOUBT ? 0 : this.turns ? DOUBT : Math.max(DOUBT, turn, this.options.keeps ?? 0))) {
      this.look.dearSince = Infinity;
      this.turns = true;
      return;
    }
    this.look.dearSince = Math.min(this.look.dearSince, this.ut);
    if (this.ut - this.look.dearSince < CERTAIN) return;
    this.goal = { ...this.goal, normal: null };
    this.word = 'A turn into the plane of that orbit takes more than this ship can spare: it climbs on in the plane it is in.';
    this.note(`plane let go: the turn takes ${turn.toFixed(0)} m/s and leaves ${reaches ? spare.toFixed(0) : 'too little for an orbit'}`);
  }

  /** The ship sinks to the ground, and the engines it has cannot stop it above that. */
  private hitsGround(burns: readonly Burn[]): boolean {
    const sinks = -this.rd.verticalSpeed;
    const height = this.rd.altitudeAsl - this.h0;
    if (sinks < SINKS || height > sinks * GROUND_TIME) return false;
    const lift = Math.max(0, ...burns.slice(0, 1).map((b) => b.accel)) - this.mu() / v3.len(this.v.r) ** 2;
    return lift <= 0 || sinks ** 2 / (2 * lift) > height;
  }

  /** The end of a climb that cannot be won: with parachutes on board the crew comes down, any other ship ends here with the reason. */
  private beyondHelp(what: string, short: number): void {
    const reason = short >= DOUBT ? `${what}: about ${metres(short)} m/s are missing.` : `${what}.`;
    const canopies = this.s.staging.stages.slice(this.staged).some((x) => x.actionKinds.includes('deployParachute'));
    if (this.air[this.v.bodyId] === undefined || !canopies || crewOf(this.v) === 0) return this.giveUp(reason);
    this.reason = reason;
    this.guide = new LaunchGuide({ airLoadLimit: this.loadLimit, air: this.air });
    this.go('home', Infinity, reason);
  }

  private giveUp(reason: string): void {
    this.reason = reason;
    this.fail(reason);
  }

  /** The crew's way down: the engines soften a fall they would not live through, then the capsule leaves the rest and comes down by itself. */
  private comeHome(): void {
    this.out.throttle = 0;
    const { situation } = this.v;
    if (situation === 'landed' || situation === 'splashed') return this.giveUp(`${this.reason} The crew is down safely.`);
    if (!this.let) {
      if (this.softens()) return;
      // (An engine that still pushes as its load leaves it tears the rest of the ship into pieces that are in the way.)
      if (enginesThrust(this.v) > 0 && this.rd.dynamicPressure < THIN_AIR_Q && this.phaseTime < ENGINES_STOP + this.softenedFor) return;
      this.let = true;
      const { ok } = this.cmd.abort();
      this.note(ok ? 'abort: the capsule leaves the ship' : 'no abort sequence: down to the capsule stage by stage');
      return;
    }
    const act = this.guide!.update(this.s, true)?.act;
    if (!act) return;
    if (act.kind === 'roll') this.out.roll = 0.5 * act.way;
    if (this.ut - this.pressUt < PRESS_PERIOD) return;
    this.pressUt = this.ut;
    if (act.kind === 'stage') this.cmd.stage();
    else if (act.kind === 'abort') this.cmd.abort();
    else if (act.kind === 'sas') this.ensureSas(true, act.mode);
    else if (act.kind === 'sasOn') this.ensureSas(true);
    else if (act.kind === 'rcsOn') this.ensureRcs(true);
  }

  /** The engines at work on a fall that would be too hard; false when it is not, or they cannot help any more. */
  private softens(): boolean {
    const air = this.air[this.v.bodyId]!;
    const fall = fallNow(this.s, this.v, air);
    if (!fall || this.rd.altitudeAsl < SOFTEN_FLOOR * air) return false;
    const { stages, nextStage } = this.s.staging;
    const burn = burnsLeft(stagesLeft(this.s))[0];
    if (this.ut >= this.soften.due) {
      this.soften.due = this.ut + LOOK_PERIOD;
      this.soften.hard = !fallIsSurvivable(fall);
      this.soften.way = this.soften.hard && burn ? softeningBurn(fall, burn, SOFTEN_FLOOR * air, this.soften.way) : null;
    }
    if (!this.soften.hard) return false;
    // A stage that is empty, or as good as empty, makes room for the engine above it, and a tower that is in the way of that goes too.
    if (this.spent() || (burn !== undefined && burn.time < LAST_DROPS && laterPropulsive(stages, nextStage - 1))) {
      if (!laterPropulsive(stages, nextStage - 1) || !mayPart(this.s)) return false;
      if (enginesThrust(this.v) <= 0) this.press('its engine is needed on the way down');
      return true;
    }
    if (hasTower(this.v) && thinAir(this.s) && stages[nextStage]?.actionKinds.includes('jettisonLES')) this.press('no use for the tower out here');
    if (this.soften.way === null || !burn) return this.ut - this.lastStageUt < LIGHTING_TIME;
    this.softenedFor = this.phaseTime;
    const { up } = this.horizon();
    const ahead = horizontalOf(this.surfaceVelocity(), up, this.horizon().east);
    this.ensureSas(true);
    this.ensureRcs(true);
    const error = this.pointAt(above(this.soften.way, ahead, up), { trim: true });
    this.out.throttle = error < ASTRAY ? this.withinLimit(burn.accel) : TURN_LEVER;
    this.dropsWild(error);
    return true;
  }

  // --------------------------------------------------------------------------------------- instruments

  /** Speed of a circle where the powered climb ends, m/s. */
  private entrySpeed(): number {
    return Math.sqrt(this.mu() / (this.radius() + this.entry));
  }

  private radius(): number {
    return v3.len(this.v.r) - this.rd.altitudeAsl;
  }

  /** The SOI body's gravitational parameter: the conic of the vessel's current trajectory carries it. */
  private mu(): number {
    return this.s.patches.current[0]?.conic.mu ?? 0;
  }
}

export function createAscentPilot(caps: VehicleCapabilities, options: AscentOptions = {}): AscentPilot {
  return new AscentPilot(caps, options);
}

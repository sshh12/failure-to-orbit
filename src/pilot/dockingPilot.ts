/**
 * THE DOCKING PILOT: a craft flown to a docking port BY INSTRUMENTS, through the controls a player has and
 * nothing else (the brief's rule for every scripted flight). It reads the snapshot it is
 * handed: the docking instrument (`Readouts.docking`: the alignment, the roll to the nearest step, the per-limit
 * flags of the capture envelope, the phase), the target card (`Readouts.target`), the two vessels as the snapshot
 * shows them (their states, their parts' poses) and the docking port definitions of the two ports' parts: from those
 * it measures the own port against the target port as the island judges a capture (`measurePorts` of
 * src/sim/contact/capture.ts), IN THE TARGET PORT'S FRAME, AS IT TURNS WITH ITS VESSEL. It acts through
 * `PlayerCommands` (`setControlPoint`, `armPort`, `setTarget`, `setSasEnabled`, `setSasMode`, `undock`) and the levers
 * (the three translation axes, the roll axis). It arms ONLY ITS OWN PORT (craft sovereignty: a pilot arms only a port
 * of the craft she sits in); the target's port is its owner's to arm, and a start docked to a port that is not armed
 * is refused in words.
 *
 * THE FLIGHT, from a craft that is DOCKED by the port it is told (the start of a ferry that leaves a station
 * and comes back) or from one that has a port targeted already:
 *   depart    undock; back away along the target port's axis to the stand-off distance; stop there
 *   align     the SAS holds the own port's axis against the target port's ('portAlign'); the roll lever brings
 *             the roll to the nearest allowed step; the thrusters hold the place on the axis
 *   approach  along the target port's axis: the lateral offset is flown out first, the closing speed follows
 *             the distance down to the middle of the envelope's band; inside the last metres THE GATE: the craft
 *             goes on only while the offset and the instrument's flags allow it, and waits where it is when they do
 *             not (backing off inside 0.6 m)
 *   capture   the latches have it (the instrument's phase is 'soft'): levers neutral, THE SAS STAYS ON (it holds the
 *             own port's axis against the target's while the latches draw the two together)
 *   docked    the phase is 'hard': the SAS holds the assembly ('stability'). After `stay` seconds: undock.
 *   leave     the port it left is targeted on the vessel that has it again; back out along the axis to the
 *             stand-off by the target card, braking only a motion toward the port: done.
 *   retreat   after a capture that is missed or lost (the `captureLost` event names why), or a wait at the gate
 *             longer than `gateWait`: back to the stand-off, align again and approach again, up to `attempts`
 *             approaches in all.
 *
 * THE CONTROL (finding [6] of review 1):
 *  - EVERY ERROR IS RESOLVED IN THE FRAME THE THRUSTERS ACT IN: the place and the velocity are measured in the target
 *    port's frame (its axis, its lateral plane), the velocity wanted there is made, and their difference is turned into
 *    the craft's own axes (the levers' frame, `ControlInputs.translate`) by the craft's attitude as it is at that look:
 *    a roll of the craft about its axis, or a target that turns, changes which lever flies the offset, never its sign.
 *  - A TARGET THAT TURNS: the velocity is the own port's against THE POINT OF THE TARGET'S FRAME it stands at (the
 *    target's rate times the lever arm taken off), so the stand-off on a turning axis is a place to stop at, and the
 *    roll lever adds the target's own turn about the axis. THE PILOT FOLLOWS A TARGET THAT TURNS NO FASTER THAN THE
 *    PAIR'S CAPTURE ENVELOPE ALLOWS BETWEEN TWO PORTS (`maxRateDegPerS`, the tighter of the two: 0.6 deg/s for type C):
 *    a faster one it does not approach (nor undock from, when the pair it starts in turns so), and says so. (Measured
 *    with the fleet's ferry: it docks at 0.6 deg/s; at 0.75 the SAS's lag behind the turning axis keeps the
 *    misalignment over the degree the alignment asks for, and no approach would begin.)
 *  - THE LATERAL LOOP: the velocity across the axis wanted is `LATERAL_GAIN` times the offset plus `LATERAL_INTEGRAL`
 *    times its integral (what drives a steady offset out: the thrusters' dead band, a lever's offset from the centre of
 *    mass, the turning frame's accelerations), no faster than `LATERAL_SPEED_FAR` / `_NEAR`. ANTI-WINDUP: the integral
 *    runs only while the offset is under `INTEGRAL_ZONE` and the wanted speed is not at its limit; its share of the
 *    wanted speed is never more than `INTEGRAL_MAX`; it bleeds away outside the zone and is reset at every phase.
 *  - THE GATE HAS HYSTERESIS: inside `NEAR` the craft starts to close only once the offset is at most a quarter of the
 *    envelope's lateral limit (`GATE_IN`) and the instrument's flags are green, and stops only when the offset is over
 *    half of it (`GATE_OUT`) or a flag goes red: it does not chatter at one number.
 *  - IT NEVER WAITS FOR EVER: each phase has a stated time (depart and retreat 180 s, align 240 s, approach 300 s), a
 *    wait at the gate is `gateWait` (60 s) and then a retreat and a new approach, the approaches are `attempts` (3) in
 *    all, and the RCS propellant one flight spends is `propellantBudget` (15 %) of the craft's at the start. Past any
 *    of them it stops and reports the failure in words, with where it stood.
 *
 * WHAT IT CAN FLY: a craft whose port is on its nose (the port's axis within 20 degrees of the craft's +Y: the
 * roll lever then turns it about the port's axis and the SAS's pointing holds the other two); a target in the
 * same island that does not manoeuvre. It says so, and fails, on anything else.
 */
import type { ControlInputs, PlayerCommands, CommandResult } from '@/core/contracts/controls';
import type { DefLibrary, DockingPortModuleDef, ScenarioDef } from '@/core/contracts/defs';
import type { DockingPortState, PartSnapshot, SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { quat, type Quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { PilotCore, type PilotLogEntry } from './core';

export interface DockingPilotOptions {
  /** Part key (`craftId/instanceId`) of the own docking port. */
  ownPort: string;
  /** Where the approach begins and a missed one goes back to: this far in front of the target port, m. Default 8. */
  standoff?: number;
  /** Seconds to stay docked before undocking again; null = stay docked (the flight ends at the hard dock). Default 3. */
  stay?: number | null;
  /** Approaches allowed before the pilot gives up. Default 3. */
  attempts?: number;
  /** Seconds the craft may wait at the gate for the offset and the flags before it backs off for another approach. Default 60. */
  gateWait?: number;
  /** The share of the craft's RCS propellant (at the pilot's start) one flight may spend before the pilot gives up. Default 0.15. */
  propellantBudget?: number;
}

/** What a docking flight did, counted from what the own port went through. */
export interface DockingReport {
  undocks: number;
  captures: number;
  docks: number;
  /** Every capture that was missed or lost, as the event named it, and every approach given up at the gate. */
  lost: string[];
  approaches: number;
  /** The instrument's numbers at the last look before the capture: what the latches were handed. */
  atCapture: { axial: number; lateral: number; angleDeg: number; rollDeg: number; closing: number; lateralSpeed: number; rateDegPerS: number } | null;
  /** RCS propellant fraction used over the flight. */
  propellantUsed: number;
}

export interface DockingPilot {
  update(snapshot: SimSnapshot, commands: PlayerCommands, dt: number): ControlInputs;
  readonly phase: string;
  readonly done: boolean;
  readonly failure: string | null;
  readonly log: PilotLogEntry[];
  readonly report: DockingReport;
  onLog: ((e: PilotLogEntry) => void) | null;
}

const keyOf = (p: PartSnapshot): string => `${p.craftId}/${p.instanceId}`;
const clamp = (x: number, lo: number, hi: number): number => (x < lo ? lo : x > hi ? hi : x);

/** A velocity error of this size is full lever, m/s; below the dead band the thrusters stay shut. */
const LEVER_FULL = 0.06;
const LEVER_DEADBAND = 0.004;
/** The lateral offset is flown out at this fraction of itself per second, and no faster than these speeds far and near, m/s. */
const LATERAL_GAIN = 0.15;
const LATERAL_SPEED_FAR = 0.25;
const LATERAL_SPEED_NEAR = 0.04;
/** The integral term of the lateral loop: its gain (1/s^2: a critically damped pair with `LATERAL_GAIN`), the offset under which it runs (m), the largest share of the wanted speed it may make (m/s), and the time it bleeds away in outside its zone (s). */
const LATERAL_INTEGRAL = (LATERAL_GAIN * LATERAL_GAIN) / 4;
const INTEGRAL_ZONE = 0.3;
const INTEGRAL_MAX = 0.01;
const INTEGRAL_BLEED = 5;
/** Inside this distance the approach is "near": the gate of the envelope is held, m. */
const NEAR = 2.5;
/** The gate's hysteresis, as shares of the envelope's lateral limit: the craft starts to close at or under the first, stops over the second. */
const GATE_IN = 0.25;
const GATE_OUT = 0.5;
/** Inside this distance a closed gate backs the craft away instead of holding it, m, and how fast, m/s. */
const GATE_BACK = 0.6;
const GATE_BACK_SPEED = 0.05;
/** "Stopped": the velocity against the target port's frame under this, m/s. */
const STOPPED = 0.03;
/** Roll: rate asked per radian of error, the largest rate, rad/s, and the rate error that is full lever. */
const ROLL_GAIN = 0.4;
const ROLL_RATE_MAX = 4 * DEG;
const ROLL_LEVER_FULL = 2 * DEG;
/** The stated times of the phases, s. */
const DEPART_TIME = 180;
const ALIGN_TIME = 240;
const APPROACH_TIME = 300;
/** Giving up (review 2's finding 6): the time to null the closing rate and back off to the stand-off, s. */
const SAFE_TIME = 120;
/** The phases a failure is flown out of (the craft near the target and moving against it), not dropped. */
const SAFED: ReadonlySet<string> = new Set(['depart', 'retreat', 'align', 'approach']);

/** The face of a part's docking port in its vessel's axes (the port module's own node, as the island measures it: `portFrame`). */
interface Face {
  pos: Vec3;
  n: Vec3;
  module: DockingPortModuleDef;
}

/** What the pilot measures at a look: the own port's face against the target port's, IN THE TARGET PORT'S FRAME (axes of the island; ROOT). */
interface Look {
  /** The target port's outward axis. */
  n: Vec3;
  /** The own face's distance in front of the target's face along `n`, m, and its offset across it (a vector across `n`), with its length. */
  axial: number;
  lateral: Vec3;
  offset: number;
  /** The own face's velocity against the point of the target's frame it stands at (the target's turn taken off), m/s; its closing part (toward the face). */
  u: Vec3;
  closing: number;
  /** The target's rate of turn, rad/s, ROOT axes. */
  spin: Vec3;
  /** The own craft's attitude (VES -> ROOT): the levers' frame. */
  q: Quat;
  /** The pair's capture envelope (of every limit the tighter of the two ports'). */
  envelope: DockingPortModuleDef['capture'];
}

class Pilot extends PilotCore implements DockingPilot {
  readonly report: DockingReport = { undocks: 0, captures: 0, docks: 0, lost: [], approaches: 0, atCapture: null, propellantUsed: 0 };
  private readonly standoff: number;
  private readonly stay: number | null;
  private readonly attempts: number;
  private readonly gateWait: number;
  private readonly propellantBudget: number;
  /** The port the own one is, or was, docked to, and the vessel it is a part of once the two are apart. */
  private peerKey: string | null = null;
  /** The own port's axis in the craft's axes (unit). */
  private axis: Vec3 = { x: 0, y: 1, z: 0 };
  /** The RCS propellant of the pilot's own craft at the start, kg (`ownRcs`). */
  private rcsAtStart: number | null = null;
  /** The failure being flown out (`safe`): the craft backs off before the pilot lets go. */
  private giveUp: string | null = null;
  private steady = 0;
  /** The lateral loop's integral (ROOT axes, across the target port's axis), m s. */
  private integral: Vec3 = v3.zero();
  /** The gate: open (the craft closes) or shut (it waits), and how long it has been shut at this approach, s. */
  private gateOpen = false;
  private gateShut = 0;
  /** The own port's state at the last look (`count`). */
  private portWas: DockingPortState['state'] | null = null;

  constructor(
    defs: DefLibrary,
    scenario: Pick<ScenarioDef, 'milestones'>,
    private readonly o: DockingPilotOptions,
  ) {
    super(defs, scenario);
    this.standoff = o.standoff ?? 8;
    this.stay = o.stay === undefined ? 3 : o.stay;
    this.attempts = o.attempts ?? 3;
    this.gateWait = o.gateWait ?? 60;
    this.propellantBudget = o.propellantBudget ?? 0.15;
    this.physicsWarp = false;
  }

  // ------------------------------------------------------------------------------------ what it reads

  private ownPart(): PartSnapshot | null {
    return this.v.parts.find((p) => keyOf(p) === this.o.ownPort) ?? null;
  }

  private portState(part: PartSnapshot | null): DockingPortState | null {
    const m = part?.modules.find((x): x is DockingPortState => x.type === 'dockingPort');
    return m ?? null;
  }

  /** The vessel, other than the pilot's, that has the peer port as a part. */
  private peerVessel(): VesselSnapshot | null {
    if (this.peerKey === null) return null;
    return this.s.vessels.find((x) => x.id !== this.s.activeVesselId && x.parts.some((p) => keyOf(p) === this.peerKey)) ?? null;
  }

  private faceOf(part: PartSnapshot): Face | null {
    const def = this.defs.parts[part.def];
    const module = def?.modules.find((m): m is DockingPortModuleDef => m.type === 'dockingPort');
    const node = module ? def!.attachNodes.find((n) => n.id === module.node) : undefined;
    if (!module || !node) return null;
    const n = v3.normalize(quat.rotate(part.localRot, { x: node.dir[0], y: node.dir[1], z: node.dir[2] }));
    const pos = v3.add(part.localPos, quat.rotate(part.localRot, { x: node.pos[0], y: node.pos[1], z: node.pos[2] }));
    return { pos, n, module };
  }

  /**
   * The own port against the target port, from the two vessels as the snapshot shows them: the island's measure
   * (`measurePorts`, the target port's frame), with the velocity taken against the target's frame AS IT TURNS. Null
   * while the target port is no part of another vessel about the same body.
   */
  private look(): Look | null {
    const b = this.peerVessel();
    const own = this.ownPart();
    const theirs = b?.parts.find((p) => keyOf(p) === this.peerKey);
    if (!b || !own || !theirs || b.bodyId !== this.v.bodyId) return null;
    const fa = this.faceOf(own);
    const fb = this.faceOf(theirs);
    if (!fa || !fb) return null;
    const a = this.v;
    const pa = quat.rotate(a.q, fa.pos);
    const pb = quat.rotate(b.q, fb.pos);
    const wa = quat.rotate(a.q, a.w);
    const wb = quat.rotate(b.q, b.w);
    // (The difference of the two origins first: two states of one frame.)
    const x = v3.add(v3.sub(a.r, b.r), v3.sub(pa, pb));
    const rel = v3.add(v3.sub(a.v, b.v), v3.sub(v3.cross(wa, pa), v3.cross(wb, pb)));
    const u = v3.sub(rel, v3.cross(wb, x));
    const n = quat.rotate(b.q, fb.n);
    const axial = v3.dot(x, n);
    const lateral = v3.addScaled(x, n, -axial);
    const p = fb.module.capture;
    const q = fa.module.capture;
    const envelope = {
      range: Math.min(p.range, q.range),
      maxLateral: Math.min(p.maxLateral, q.maxLateral),
      maxAngleDeg: Math.min(p.maxAngleDeg, q.maxAngleDeg),
      maxRollDeg: Math.min(p.maxRollDeg, q.maxRollDeg),
      rollStepDeg: Math.max(p.rollStepDeg, q.rollStepDeg),
      minClosing: Math.max(p.minClosing, q.minClosing),
      maxClosing: Math.min(p.maxClosing, q.maxClosing),
      maxLateralSpeed: Math.min(p.maxLateralSpeed, q.maxLateralSpeed),
      maxRateDegPerS: Math.min(p.maxRateDegPerS, q.maxRateDegPerS),
    };
    return { n, axial, lateral, offset: v3.len(lateral), u, closing: -v3.dot(u, n), spin: wb, q: a.q, envelope };
  }

  /** Where the craft stands, in words (for a failure). */
  private where(l: Look | null): string {
    if (!l) return 'the target port not in view';
    return `${l.axial.toFixed(2)} m in front of the port, ${l.offset.toFixed(2)} m off its axis, ${v3.len(l.u).toFixed(3)} m/s against it, the target turning at ${(v3.len(l.spin) / DEG).toFixed(2)} deg/s`;
  }

  // ------------------------------------------------------------------------------------- what it does

  private must(r: CommandResult | undefined, what: string): boolean {
    if (r === undefined) {
      this.fail(`the session has no command to ${what}`);
      return false;
    }
    if (!r.ok) {
      this.fail(`could not ${what}: ${r.reason ?? 'refused'}`);
      return false;
    }
    return true;
  }

  /** The velocity across the axis that flies the offset out (ROOT), no faster than `max`; the integral runs when `integrate` (see the header). */
  private lateralWant(l: Look, max: number, integrate: boolean): Vec3 {
    // (The integral lives across the axis: a target that turns carries it round with its frame.)
    this.integral = v3.reject(this.integral, l.n);
    const proportional = l.offset * LATERAL_GAIN;
    if (integrate && l.offset < INTEGRAL_ZONE && proportional < max) this.integral = v3.addScaled(this.integral, l.lateral, this.dt);
    else this.integral = v3.scale(this.integral, Math.max(0, 1 - this.dt / INTEGRAL_BLEED));
    const share = v3.len(this.integral) * LATERAL_INTEGRAL;
    if (share > INTEGRAL_MAX) this.integral = v3.scale(this.integral, INTEGRAL_MAX / share);
    let want = v3.scale(v3.addScaled(v3.scale(l.lateral, LATERAL_GAIN), this.integral, LATERAL_INTEGRAL), -1);
    const speed = v3.len(want);
    if (speed > max) want = v3.scale(want, max / speed);
    return want;
  }

  /** The translation levers for the velocity `want` against the target's frame (ROOT): the error turned into the craft's axes. */
  private drive(l: Look, want: Vec3): void {
    const e = quat.rotateInv(l.q, v3.sub(want, l.u));
    const lever = (x: number): number => (Math.abs(x) < LEVER_DEADBAND ? 0 : clamp(x / LEVER_FULL, -1, 1));
    this.out.translate = { x: lever(e.x), y: lever(e.y), z: lever(e.z) };
  }

  /** Fly: `closing` toward the face along the axis (negative: away), the offset flown out no faster than `lateralMax`. */
  private fly(l: Look, closing: number, lateralMax: number, integrate: boolean): void {
    this.drive(l, v3.addScaled(this.lateralWant(l, lateralMax, integrate), l.n, -closing));
  }

  /** The roll lever: the roll to the nearest allowed step is flown out about the port's axis (a positive roll of the craft about its nose lowers the instrument's roll), on top of the target's own turn about the craft's axis. */
  private roll(l: Look): void {
    const dk = this.rd.docking;
    if (!dk) return;
    const follow = quat.rotateInv(l.q, l.spin).y;
    const want = clamp(ROLL_GAIN * dk.rollDeg * DEG, -ROLL_RATE_MAX, ROLL_RATE_MAX) + follow;
    const error = want - this.v.w.y;
    this.out.roll = Math.abs(dk.rollDeg) < 0.3 && Math.abs(this.v.w.y - follow) < 0.05 * DEG ? 0 : clamp(error / ROLL_LEVER_FULL, -1, 1);
  }

  /** The capture that the last snapshot lost, if any (the event of the own port). */
  private lostCapture(): string | null {
    for (const e of this.s.events) {
      if (e.type === 'captureLost' && e.partId === this.o.ownPort) return e.reason === 'envelope' ? `outside the envelope (${e.limit ?? '?'})` : e.reason;
    }
    return null;
  }

  private count(): void {
    // BY THE PORT'S STATE, NOT BY THE EVENTS: a pilot looks at control ticks, and an event that came between two of
    // them went to the frame's snapshot, which takes it out of the queue. The state is there at every look.
    const now = this.portState(this.ownPart())?.state ?? null;
    if (now !== null && now !== this.portWas) {
      if (this.portWas === 'hard') this.report.undocks++;
      if (now === 'soft' || (now === 'hard' && this.portWas !== 'soft')) this.report.captures++;
      if (now === 'hard') this.report.docks++;
      this.portWas = now;
    }
    // THE FERRY'S OWN TANKS ON BOTH SIDES OF AN UNDOCK (review 2's finding 6: the vessel's fraction was the assembly's
    // before the undock and the ferry's after it - a full station made a ferry at 60 % "spend" 20.9 % in 0.1 s).
    const rcs = this.ownRcs();
    if (rcs !== null) {
      if (this.rcsAtStart === null) this.rcsAtStart = rcs.kg;
      this.report.propellantUsed = (this.rcsAtStart - rcs.kg) / rcs.cap;
    }
  }

  /** The RCS propellant OF THE PILOT'S OWN CRAFT (the parts of the craft its port is of, docked or not), kg, and what its tanks hold full. Null: none. */
  private ownRcs(): { kg: number; cap: number } | null {
    const own = this.ownPart();
    if (!own) return null;
    const names = new Set<string>();
    for (const p of this.v.parts) if (p.craftId === own.craftId) for (const m of this.defs.parts[p.def]?.modules ?? []) if (m.type === 'rcs') names.add(m.resource);
    let kg = 0;
    let cap = 0;
    for (const p of this.v.parts) {
      if (p.craftId !== own.craftId) continue;
      for (const r of this.defs.parts[p.def]?.resources ?? []) {
        if (!names.has(r.resource)) continue;
        kg += p.resources[r.resource] ?? 0;
        cap += r.capacity;
      }
    }
    return cap > 0 ? { kg, cap } : null;
  }

  /** The target port is armed by its owner, as the snapshot shows it; null while it is not in view. */
  private targetArmed(): boolean | null {
    const b = this.peerVessel();
    const part = b?.parts.find((p) => keyOf(p) === this.peerKey) ?? null;
    const port = this.portState(part);
    return port === null ? null : port.armed;
  }

  /** The target port disarmed by its owner (read at every look of an approach: review 2's finding 6): said at once, and the craft backs off. */
  private disarmed(): boolean {
    if (this.targetArmed() !== false) return false;
    this.fail(`the target port ${this.peerKey} is not armed by its owner (disarmed during the ${this.phase}): no capture can be made`);
    return true;
  }

  /**
   * A FAILURE IS FLOWN OUT, NOT DROPPED (review 2's finding 6: a pilot that gave up left its craft closing, and it met the
   * turning station): a failure in a phase that flies near the target and against it (`SAFED`) first nulls the closing
   * rate and backs off to the stand-off in the target port's turning frame (`safe`), and only then is the failure, saying
   * where the craft stands; any other failure is at once.
   */
  protected override fail(reason: string): void {
    if (this.giveUp === null && this.failure === null && SAFED.has(this.phase) && this.look() !== null) {
      this.giveUp = reason;
      this.enter('safe', SAFE_TIME + 30, `giving up (${reason}): the closing rate nulled, back to the stand-off`);
      return;
    }
    super.fail(this.giveUp !== null && this.phase === 'safe' ? `${this.giveUp}; ${reason}` : reason);
  }

  /** Giving up: back to the stand-off on the target port's axis and stopped there, then the failure in words. */
  private safe(): void {
    const l = this.look();
    if (!l) {
      this.fail('the target port went out of view while backing off');
      return;
    }
    if (this.late(SAFE_TIME, 'not backed off to the stand-off', l)) return;
    this.ensureSas('stability');
    const short = this.standoff - l.axial;
    const closing = short > 0.3 ? -clamp(0.15 * short, 0.08, 0.3) : 0;
    this.fly(l, closing, 0, false);
    if (short <= 0.3 && v3.len(l.u) < STOPPED) this.fail(`GIVEN UP: the closing rate nulled, backed off to ${l.axial.toFixed(1)} m in front of the port and stopped there (${v3.len(l.u).toFixed(3)} m/s against it)`);
  }

  /** Target the peer port on the vessel that has it now. */
  private acquire(): boolean {
    const other = this.peerVessel();
    if (!other || this.peerKey === null) return false;
    if (this.rd.target?.ref.kind === 'port' && this.rd.target.ref.portId === this.peerKey && this.rd.target.ref.vesselId === other.id) return true;
    return this.must(this.cmd.setTarget({ kind: 'port', vesselId: other.id, portId: this.peerKey }), 'target the port');
  }

  /** A new phase with its stated time: the integral and the gate begin again. */
  private enter(phase: string, seconds: number, note: string): void {
    this.integral = v3.zero();
    this.gateOpen = false;
    this.gateShut = 0;
    this.steady = 0;
    this.go(phase, seconds, note);
  }

  /** Past the phase's stated time: the failure, in words, with where the craft stands. */
  private late(seconds: number, what: string, l: Look | null): boolean {
    if (this.phaseTime <= seconds) return false;
    this.fail(`${what} in ${seconds} s: ${this.where(l)}`);
    return true;
  }

  /** The target turns faster than this pilot follows (the pair's envelope rate): said, and the flight given up before an approach. */
  private tooFast(l: Look): boolean {
    const rate = v3.len(l.spin) / DEG;
    if (rate <= l.envelope.maxRateDegPerS) return false;
    this.fail(`the target turns at ${rate.toFixed(3)} deg/s, faster than the ${l.envelope.maxRateDegPerS.toFixed(3)} deg/s of the ports' capture envelope that this pilot follows: no approach (${this.where(l)})`);
    return true;
  }

  // -------------------------------------------------------------------------------------- the phases

  protected start(): void {
    const part = this.ownPart();
    const port = this.portState(part);
    const face = part ? this.faceOf(part) : null;
    if (!part || !port) {
      this.fail(`the vessel has no docking port "${this.o.ownPort}"`);
      return;
    }
    if (!face) {
      this.fail(`part "${part.def}" has no node for its docking port`);
      return;
    }
    this.portWas = port.state;
    this.axis = face.n;
    if (this.axis.y < Math.cos(20 * DEG)) {
      this.fail('this pilot docks with a port on the nose (the port\'s axis within 20 degrees of the craft\'s +Y)');
      return;
    }
    if (!this.must(this.cmd.setControlPoint?.(this.o.ownPort), 'control from the port')) return;
    if (!this.must(this.cmd.setRcsEnabled(true), 'enable the thrusters')) return;
    if (!this.must(this.cmd.setSasEnabled(true), 'enable the SAS')) return;
    if (!this.must(this.cmd.armPort?.(this.o.ownPort, true), 'arm the own port')) return;
    if (port.state === 'hard' && port.peer !== null) {
      // DOCKED: the port it is docked to is a part of this vessel while the two are one. CRAFT SOVEREIGNTY: a pilot arms
      // only her own craft's ports, so the port docked to must have been armed by its owner (the scenario's start); one
      // that is not could never capture her again, and the pilot says so before it lets go.
      this.peerKey = port.peer.partKey;
      const peer = this.portState(this.v.parts.find((p) => keyOf(p) === this.peerKey) ?? null);
      if (!peer?.armed) {
        this.fail(`the port docked to (${this.peerKey}) is not armed by its owner: a pilot arms only her own craft's ports`);
        return;
      }
      // The target will turn as the pair turns now: one that this pilot would not follow is not let go of.
      const peerPart = this.v.parts.find((p) => keyOf(p) === this.peerKey);
      const peerFace = peerPart ? this.faceOf(peerPart) : null;
      const limit = peerFace ? Math.min(peerFace.module.capture.maxRateDegPerS, face.module.capture.maxRateDegPerS) : 0;
      const rate = v3.len(this.v.w) / DEG;
      if (rate > limit) {
        this.fail(`the pair turns at ${rate.toFixed(3)} deg/s, and its target would turn so once undocked: faster than the ${limit.toFixed(3)} deg/s of the ports' capture envelope that this pilot follows; not undocked`);
        return;
      }
      if (!this.must(this.cmd.undock?.(this.o.ownPort), 'undock')) return;
      this.enter('depart', DEPART_TIME + 30, `undocked from ${this.peerKey}`);
      return;
    }
    const t = this.rd.target;
    if (!t || t.ref.kind !== 'port') {
      this.fail('the craft is not docked and no port is targeted');
      return;
    }
    this.peerKey = t.ref.portId;
    this.enter('depart', DEPART_TIME + 30, `to ${this.peerKey}`);
  }

  protected tick(): void {
    this.count();
    if (this.phase !== 'safe' && this.report.propellantUsed > this.propellantBudget) {
      this.fail(`spent ${(100 * this.report.propellantUsed).toFixed(1)} % of the RCS propellant, more than the ${(100 * this.propellantBudget).toFixed(0)} % one docking may: ${this.where(this.look())}`);
      return;
    }
    switch (this.phase) {
      case 'depart':
      case 'retreat':
        return this.depart();
      case 'align':
        return this.align();
      case 'approach':
        return this.approach();
      case 'capture':
        return this.capture();
      case 'docked':
        return this.docked();
      case 'leave':
        return this.leave();
      case 'safe':
        return this.safe();
      default:
        this.fail(`unknown phase "${this.phase}"`);
    }
  }

  /** Back to the stand-off distance in front of the target port (on its axis, in its turning frame), and stop there. */
  private depart(): void {
    if (!this.acquire()) return;
    // (The first snapshots after the undock show the target only once it is selected.)
    const l = this.look();
    if (this.late(DEPART_TIME, `not stopped at the stand-off of ${this.standoff} m`, l)) return;
    if (!l) return;
    if (this.tooFast(l)) return;
    this.ensureSas('portAlign');
    this.roll(l);
    const short = this.standoff - l.axial;
    // Away at up to 0.4 m/s, slowing into the stand-off; never toward the port from here.
    const closing = short > 0.3 ? -clamp(0.15 * short, 0.08, 0.4) : short < -1 ? clamp(0.1 * -short, 0.05, 0.3) : 0;
    this.fly(l, closing, LATERAL_SPEED_FAR, false);
    if (Math.abs(short) <= 1 && v3.len(l.u) < STOPPED) this.enter('align', ALIGN_TIME + 30, `at ${l.axial.toFixed(1)} m, ${l.offset.toFixed(2)} m off the axis`);
  }

  /** Hold the place; the SAS brings the port's axis round, the roll lever the roll, the thrusters the offset. */
  private align(): void {
    if (!this.acquire()) return;
    const l = this.look();
    const dk = this.rd.docking;
    if (this.late(ALIGN_TIME, 'not aligned at the stand-off', l)) return;
    if (!l || !dk) return;
    if (this.tooFast(l) || this.disarmed()) return;
    this.ensureSas('portAlign');
    this.roll(l);
    this.fly(l, 0, LATERAL_SPEED_FAR, true);
    const aligned = Math.hypot(dk.angleDeg[0], dk.angleDeg[1]) < 1 && Math.abs(dk.rollDeg) < 1.5 && dk.rateDegPerS < 0.2 && v3.len(l.u) < STOPPED && l.offset < 0.5;
    this.steady = aligned ? this.steady + this.dt : 0;
    if (this.steady >= 1) {
      this.report.approaches++;
      this.enter('approach', APPROACH_TIME + 30, `approach ${this.report.approaches}: aligned to ${Math.hypot(dk.angleDeg[0], dk.angleDeg[1]).toFixed(2)} deg, roll ${dk.rollDeg.toFixed(2)} deg, ${l.offset.toFixed(3)} m off the axis`);
    }
  }

  private approach(): void {
    const lost = this.lostCapture();
    if (lost !== null) return this.missed(lost);
    const dk = this.rd.docking;
    if (dk?.phase === 'soft') {
      // THE LATCHES HAVE IT: hands off the levers; THE SAS STAYS ON, holding the own port's axis against the target's.
      this.enter('capture', 120, `soft capture: closing ${this.report.atCapture?.closing.toFixed(3) ?? '?'} m/s, lateral ${this.report.atCapture?.lateral.toFixed(3) ?? '?'} m; the SAS holds the port's axis`);
      return;
    }
    if (!this.acquire()) return;
    const l = this.look();
    if (this.late(APPROACH_TIME, 'no capture', l)) return;
    if (!l || !dk) return;
    if (this.tooFast(l) || this.disarmed()) return;
    this.ensureSas('portAlign');
    this.roll(l);
    const near = l.axial < NEAR;
    // The closing speed by the distance: down to a decimetre a second for the last metres (the middle of a type C
    // port's band of 0.03 to 0.30 m/s, and inside a type H port's 0.01 to 0.15).
    let closing = clamp(0.08 * l.axial, 0.1, 0.5);
    // THE GATE, with its hysteresis: near the port the craft goes on only on the axis and aligned, and once going it
    // stops only when the offset is over half the envelope's limit or a flag goes red.
    const green = dk.within.lateral && dk.within.angle && dk.within.roll && dk.within.rate && dk.within.lateralSpeed;
    if (!near) this.gateOpen = false;
    else if (this.gateOpen) this.gateOpen = green && l.offset <= GATE_OUT * l.envelope.maxLateral;
    else this.gateOpen = green && l.offset <= GATE_IN * l.envelope.maxLateral;
    if (near && !this.gateOpen) {
      closing = l.axial < GATE_BACK ? -GATE_BACK_SPEED : 0;
      this.gateShut += this.dt;
      if (this.gateShut > this.gateWait) {
        const why = `held at the gate for ${this.gateWait} s (${l.offset.toFixed(3)} m off the axis, flags ${Object.entries(dk.within).filter(([, ok]) => !ok).map(([k]) => k).join(', ') || 'green'})`;
        return this.missed(why);
      }
    }
    this.fly(l, closing, near ? LATERAL_SPEED_NEAR : LATERAL_SPEED_FAR, true);
    this.report.atCapture = { axial: dk.axial, lateral: Math.hypot(dk.lateral[0], dk.lateral[1]), angleDeg: Math.hypot(dk.angleDeg[0], dk.angleDeg[1]), rollDeg: dk.rollDeg, closing: dk.closing, lateralSpeed: dk.lateralSpeed, rateDegPerS: dk.rateDegPerS };
  }

  /** A capture missed or lost, or an approach given up at the gate: back to the stand-off for another, or the failure after the last. */
  private missed(why: string): void {
    this.report.lost.push(why);
    if (this.report.approaches >= this.attempts) {
      this.fail(`no capture in ${this.attempts} approaches (the last: ${why}): ${this.where(this.look())}`);
      return;
    }
    this.cmd.setSasEnabled(true);
    this.enter('retreat', DEPART_TIME + 30, `approach ${this.report.approaches} ended (${why}): back to the stand-off`);
  }

  /** The latches have it: hands off the levers, the SAS on, until the hard dock; then the SAS holds the assembly. */
  private capture(): void {
    const lost = this.lostCapture();
    if (lost !== null) return this.missed(lost);
    if (this.portState(this.ownPart())?.state === 'hard') {
      // ONE VESSEL: the target is a part of it now, so the SAS holds the assembly's attitude as it is.
      this.ensureSas('stability');
      this.go('docked', (this.stay ?? 0) + 60, 'hard dock: the SAS holds the assembly');
      if (this.stay === null) this.done = true;
      return;
    }
    // (The latches let go and the event that says why was not seen.)
    if (this.portState(this.ownPart())?.state !== 'soft') return this.missed('the latches let go');
    if (this.rd.target?.ref.kind === 'port') this.ensureSas('portAlign');
  }

  private docked(): void {
    if (this.stay === null || this.phaseTime < this.stay) return;
    if (!this.must(this.cmd.undock?.(this.o.ownPort), 'undock')) return;
    this.cmd.setSasEnabled(true);
    this.enter('leave', 120, 'undocked again');
  }

  /**
   * Away from the port it has just left, BY THE TARGET CARD: the port it left is a part of another vessel again
   * from the tick of the undock (the vessel it was docked to, under its own id again), which is targeted as it
   * was before the dock. The craft holds its axis on that port and backs out along it until the range along the
   * axis is the stand-off, pushing away while it is short of it and braking only a motion TOWARD the port (a light
   * target that the port's spring sent off is not followed): done when it is that far and not closing.
   */
  private leave(): void {
    if (!this.acquire()) return;
    const l = this.look();
    // (The first snapshots after the undock show the target only once the port is selected on its vessel.)
    if (!l) return;
    this.ensureSas('portAlign');
    const short = this.standoff - l.axial;
    const want = short > 0.3 ? -clamp(0.15 * short, 0.08, 0.4) : Math.min(l.closing, 0);
    // Along the axis only: the motion across it is left as it is.
    this.drive(l, v3.addScaled(v3.reject(l.u, l.n), l.n, -want));
    if (short <= 1 && l.closing <= 0.03) {
      this.out.translate = v3.zero();
      this.note(`clear of the port: ${l.axial.toFixed(1)} m off it by the target card, ${(-l.closing).toFixed(2)} m/s away from it`);
      this.done = true;
    }
  }
}

/** A docking pilot for the craft the snapshots are of. `scenario`: the session's (the pilot reads its milestones as every pilot does; a docking flight has none). */
export function createDockingPilot(defs: DefLibrary, scenario: Pick<ScenarioDef, 'milestones'>, options: DockingPilotOptions): DockingPilot {
  return new Pilot(defs, scenario, options);
}

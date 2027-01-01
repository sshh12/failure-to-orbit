/**
 * The pilot's seat as the view drives it (7.1 "View"; 7.2 "nothing reaches an island except
 * as a tick-stamped input"). The plan is the view's and is no island state: what the island must know of it
 * travels in the pilot's inputs. The hold direction of a 'maneuver' or target SAS mode goes with the
 * controls, the velocity the prograde / normal / radial holds refer to is the `reference` input (it follows
 * the navball's mode), a flown node ends its SAS mode by a command, and the predicted impact point is a
 * terrain hint. A host calls this around its steps; nothing here advances time.
 */
import { NEUTRAL_CONTROLS, SAS_TARGET_MODES, type ControlInputs, type SasMode } from '@/core/contracts/controls';
import { TICKS_PER_SECOND, type TargetRef } from '@/core/contracts/net';
import { PHYSICS_DT } from '@/core/contracts/defs';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { dirFromLatLon } from '../frames/bodyFrames';
import type { InputReceipt, Island, SeatWord } from '../island';
import type { BodyFrames } from '../island/frames';
import { IMPACT_DISC_RADIUS, IMPACT_HINT_DWELL } from '../island/terrainPolicy';
import type { Vessel } from '../vessel';
import type { Planning } from './planning';
import type { Presenter } from './presenter';
import { comOf } from './snapshot';

/** What the pilot says from the seat (the seat stamps it for the island's tick). */
export type PilotInput = SeatWord;

/** What the seat reads of its host. */
export interface SeatHost {
  readonly frames: BodyFrames;
  readonly island: Island;
  /**
   * Where the seat's inputs are applied when that is not the island itself: a host that keeps a journal of its
   * island hands out what writes the row and applies the input. Everything the seat READS it reads of `island`.
   */
  readonly inputs?: Pick<Island, 'applyInput'>;
  readonly plan: Planning;
  readonly view: Presenter;
  /** The pilot's vessel; null while the host has none (a universe nobody has entered: nothing of the seat is then asked). */
  readonly active: Vessel | null;
  /** The state a snapshot shows changed. */
  touch(): void;
  /** The plan changed: the limits of the clock must be looked at again. */
  relimit(): void;
  /** A live control input arrived (a host on rails warp leaves it). */
  liveInput(): void;
}

export class PilotSeat {
  constructor(
    private readonly h: SeatHost,
    readonly accountId: string,
  ) {}

  /** The pilot's vessel (the seat is asked only by a host that has one). */
  private get craft(): Vessel {
    const a = this.h.active;
    if (a === null) throw new Error('the seat has no vessel');
    return a;
  }

  /**
   * THE SEAT'S VESSEL IS GONE (the lead's rule of 2026-12-03):
   * the host still names a vessel as the pilot's, the view has not been told that it is lost, and nothing holds
   * it any more: an operation of the island destroyed it, or a hard dock merged it into another vessel. From the
   * step in which that happens until the host has said what the pilot has now (the wreck in view, a survivor,
   * the assembly that absorbed the craft) THE SEAT READS NOTHING OF THE VESSEL AND THROWS NOTHING: every call of
   * a host around its steps (`beforeStep`, `afterStep`, `afterAdvance`, `hintImpact`, `frameChanged`, `setTarget`)
   * finds the seat vacant and does nothing, and what the seat held for the vessel is let go once (`release`).
   * A host reads `vacant` to say that nobody sits in a vessel (`SimSnapshot.activeVesselId` null: the contract's
   * word after a seat is left); the seat seats nobody anywhere by itself.
   */
  get vacant(): boolean {
    const h = this.h;
    const a = h.active;
    if (a === null || !h.view.present) return false;
    // (The pilot's island first: its member is this very vessel in every step of a flight.)
    const m = h.island.member(a.id);
    if (m && m.vessel === a) return false;
    return h.view.entry(a) === null;
  }

  /** `vacant`, as the seat's own calls ask it: what was held for the vessel is let go at the first of them. */
  private gone(): boolean {
    if (!this.vacant) return false;
    this.release(this.craft);
    return true;
  }

  /** The vessel whose things were let go (once for a vessel that is gone). */
  private released: Vessel | null = null;

  /**
   * What the seat held for a vessel that is gone is let go: the impact hint (the disc it kept for the vessel is
   * given back), the hold direction the island latched with the pilot's levers and the 'maneuver' mode that has
   * nothing left to hold (where the island moved the pilot's seat to the vessel that absorbed this one, and the
   * pilot is at its helm: a seat the island no longer has holds nothing), the nodes and the burn of the plan.
   */
  private release(a: Vessel): void {
    if (this.released === a) return;
    this.released = a;
    const h = this.h;
    if (this.hinted !== null) h.island.hintImpact(this.hinted, null);
    this.hinted = null;
    this.seen = null;
    const seat = h.island.seatOf(this.accountId);
    if (seat) {
      const stamp = { tick: h.island.tick, seq: 0 };
      const to = h.inputs ?? h.island;
      if (seat.sasHold !== null) to.applyInput(h.island.inputOf(this.accountId, { kind: 'controls', controls: seat.controls, sasHold: null }, stamp));
      if (h.island.member(seat.vesselId)?.vessel.sas.mode === 'maneuver') to.applyInput(h.island.inputOf(this.accountId, { kind: 'command', command: { kind: 'sasMode', mode: 'stability' } }, stamp));
    }
    h.plan.clear();
    h.relimit();
    h.touch();
  }

  /** Give the seat an input stamped for the island's tick (applied at once). */
  input(i: PilotInput): InputReceipt {
    const { island } = this.h;
    return (this.h.inputs ?? island).applyInput(island.inputOf(this.accountId, i, { tick: island.tick, seq: 0 }));
  }

  /** The pilot's continuous controls: latched by the island for the seat. */
  setControls(inputs: ControlInputs): void {
    const h = this.h;
    const seat = h.island.seatOf(this.accountId);
    const before = seat?.controls ?? NEUTRAL_CONTROLS;
    const p = { ...before, translate: { ...before.translate } };
    const c = inputs;
    const live = (x: number): boolean => Number.isFinite(x) && x !== 0;
    // (While a plan flies, a lever that merely stands where the hand left it is no hand.)
    const stands = seat?.station?.goal != null && Math.abs(c.throttle - seat.hand.controls.throttle) < 1e-3;
    if ((!stands && Number.isFinite(c.throttle) && c.throttle > 0) || live(c.pitch) || live(c.yaw) || live(c.roll) || live(c.translate.x) || live(c.translate.y) || live(c.translate.z)) h.liveInput();
    if (!h.view.present) return;
    this.input({ kind: 'controls', controls: inputs, sasHold: h.island.seatOf(this.accountId)?.sasHold ?? null });
    // (An island that has no seat for the pilot latched nothing: the levers were refused there, and nothing a snapshot shows changed.)
    const n = h.island.seatOf(this.accountId)?.controls;
    if (!n) return;
    if (p.throttle !== n.throttle || p.pitch !== n.pitch || p.yaw !== n.yaw || p.roll !== n.roll || p.translate.x !== n.translate.x || p.translate.y !== n.translate.y || p.translate.z !== n.translate.z) h.touch();
  }

  /** The way along or against the drift to a target that is held, and the mode that holds it. */
  private drift: { mode: SasMode; way: Vec3 } | null = null;

  /**
   * Prograde and retrograde while the ball shows the target: along and against the drift. A burn that has stopped the drift
   * and goes on turns it round; the hold does not follow that until the lever is closed, or the ship would turn round with
   * its engines running.
   */
  private driftHold(mode: SasMode): Vec3 | null {
    const way = this.h.plan.navballMode === 'target' && (mode === 'prograde' || mode === 'retrograde') ? this.h.view.targetHold(mode) : null;
    if (way === null || this.drift?.mode !== mode || v3.dot(way, this.drift.way) > 0 || this.craft.throttle === 0) this.drift = way && { mode, way };
    return this.drift?.way ?? null;
  }

  /** The hold direction of the 'maneuver' mode and of the holds that refer to a target reaches the island with the pilot's controls. */
  private sendHold(): void {
    const h = this.h;
    const seat = h.view.present ? h.island.seatOf(this.accountId) : null;
    // (Not at the helm of its craft: a hold steers nothing there - the island records a seat's levers off the helm and the
    // helm alone steers, request contact-docking-16 - so nothing is resent for it; request contact-docking-6.)
    if (!seat || seat.vesselId !== this.craft.id || h.island.member(this.craft.id)?.pilot !== this.accountId) return;
    const mode = this.craft.sas.mode;
    const hold = mode === 'maneuver' ? h.plan.maneuverHold() : (SAS_TARGET_MODES as readonly SasMode[]).includes(mode) ? h.view.targetHold(mode) : this.driftHold(mode);
    // (Of what a plan has, the levers as the hands have them: its own said back would be a hand that takes them.)
    if (hold !== null || seat.sasHold !== null) this.input({ kind: 'controls', controls: seat.hand.controls, sasHold: hold });
  }

  /** The velocity the pilot's holds refer to follows the navball's mode. */
  sendReference(): void {
    const h = this.h;
    if (!h.view.present) return;
    // (A seat that is not at the helm of its craft cannot change the reference: the island refuses it 'Not at the helm'.
    // Nothing is sent - request contact-docking-6: a refused input forced a step a replica was never told of.)
    const seat = h.island.seatOf(this.accountId);
    if (seat === null || seat.vesselId !== this.craft.id || h.island.member(this.craft.id)?.pilot !== this.accountId) return;
    const reference = h.plan.navballMode === 'surface' ? 'surface' : 'orbit';
    if (seat.reference !== reference) this.input({ kind: 'reference', reference });
  }

  /**
   * Select a target (null = none); the caller has checked that it exists. A SAS target mode and a navball in
   * target mode end with the vessel or port they referred to.
   */
  setTarget(ref: TargetRef | null): void {
    const h = this.h;
    // (A seat whose vessel is gone selects nothing: a target is chosen from a vessel.)
    if (this.gone()) return;
    const a = h.view.focus();
    h.plan.setTarget(ref, h.frames.altitudeAt(a.bodyId, comOf(a).r, h.island.ut), h.frames.base(a.bodyId).def.navballSwitchAltitude);
    const mode = this.craft.sas.mode;
    const needsPort = mode === 'portAlign' && h.plan.targetCraft?.portId == null;
    if (h.view.present && (SAS_TARGET_MODES as readonly SasMode[]).includes(mode) && (h.plan.targetCraft === null || needsPort)) this.input({ kind: 'command', command: { kind: 'sasMode', mode: 'stability' } });
    this.sendReference();
    h.relimit();
    h.touch();
  }

  /** The vessel whose predicted impact point the island was last given (taken back when the pilot leaves that vessel). */
  private hinted: string | null = null;

  /**
   * The terrain disc at the predicted impact point of the pilot's vessel (the island does the rest of the terrain
   * work itself). It is a PREFETCH of the full-detail ground where the craft is predicted to come down, so that
   * the disc of the terrain regime is in memory when it gets there; nothing reads a height through it (the marker
   * itself, the plan and the read-outs take the stable surface, or the top of the range of a body that is not
   * held). So THE HINT HOLDS NO BODY (review 2 of solar-system-sim, N2): it is given only where the marker
   * stands on ground the craft HAS (a home body, or the island's own away body while the island holds it for the
   * craft: `Island.hasGround`), and the island is told `null` at every look at which there is no such marker
   * (the plan has no impact any more, the marker went over to a body nobody holds, the vessel stands on the
   * ground, the pilot left it), so that the hint's slot is let go and with it whatever it kept in memory. A marker
   * on a body the island does not hold was decided against the top of that body's range: no load is made for
   * it; the island asks for the body when the craft comes within reach of its ground, the plan is made again on
   * its surface, and the hint follows then.
   */
  hintImpact(): void {
    const h = this.h;
    // (A vessel that is gone has no marker: its hint was taken back when the seat found it gone.)
    if (this.gone()) return;
    const id = this.craft.id;
    if (this.hinted !== null && this.hinted !== id) h.island.hintImpact(this.hinted, null);
    const marker = h.view.present && this.craft.hold === null ? h.plan.impactMarker() : null;
    const given = marker !== null && (h.frames.base(marker.bodyId).home || (marker.bodyId === h.island.bodyId && h.island.hasGround(id))) ? marker : null;
    // A MARKER THAT RUNS IS NOT FOLLOWED (`IMPACT_HINT_DWELL`): the island keeps the hint it has (the disc of where
    // the marker last stood) until the marker stands again or is gone. A prefetch only: no height is read through it.
    if (given !== null && this.markerSpeed(given) > IMPACT_DISC_RADIUS / IMPACT_HINT_DWELL) return;
    if (given === null) this.seen = null;
    h.island.hintImpact(id, given);
    this.hinted = given !== null ? id : null;
  }

  /** The marker as it was last seen to move (the plan makes a new one every few steps), and its speed over the ground between the two last places, m/s. */
  private seen: { bodyId: string; latitude: number; longitude: number; tick: number; speed: number } | null = null;

  /** The speed of the impact marker over the ground: 0 for one first seen on its body; of no state of the island (the plan is the view's). */
  private markerSpeed(m: { bodyId: string; latitude: number; longitude: number }): number {
    const tick = this.h.island.tick;
    const s = this.seen;
    if (s === null || s.bodyId !== m.bodyId) {
      this.seen = { bodyId: m.bodyId, latitude: m.latitude, longitude: m.longitude, tick, speed: 0 };
      return 0;
    }
    if (s.latitude !== m.latitude || s.longitude !== m.longitude) {
      const moved = v3.angle(dirFromLatLon(s.latitude, s.longitude), dirFromLatLon(m.latitude, m.longitude)) * this.h.frames.info(m.bodyId).radius;
      // (A marker made anew at the tick of the last one has no speed to state: it is taken as running until the next.)
      s.speed = tick > s.tick ? (moved * TICKS_PER_SECOND) / (tick - s.tick) : Infinity;
      s.latitude = m.latitude;
      s.longitude = m.longitude;
      s.tick = tick;
    }
    return s.speed;
  }

  /** Remove a node: the event of a flown one, the SAS mode that has nothing left to hold. (Under power the nose does not swing over to the next burn, which is still to come.) */
  dropNode(id: string, completed: boolean): void {
    const h = this.h;
    const broken = h.plan.burn?.nodeId === id && h.view.present && this.craft.throttle > 0;
    if (!h.plan.dropNode(id)) return;
    if (completed) h.view.push({ type: 'nodeCompleted', ut: h.island.ut, vesselId: this.craft.id, nodeId: id });
    if ((h.plan.nodes.length === 0 || broken) && h.view.present && this.craft.sas.mode === 'maneuver') this.input({ kind: 'command', command: { kind: 'sasMode', mode: 'stability' } });
    h.relimit();
    h.touch();
  }

  /**
   * Before a step of the island: the plan is current, the impact hint is given at a control tick, the hold
   * direction is sent. Returns the attitude the step starts from while a node's burn is being counted down.
   */
  beforeStep(controlTick: boolean): Quat | null {
    const h = this.h;
    if (this.gone()) return null;
    h.plan.ensurePatches(h.view.subject());
    if (controlTick) this.hintImpact();
    this.sendHold();
    this.coasted = this.onConic();
    return h.view.present && h.plan.burn ? quat.clone(this.craft.q) : null;
  }

  /** Whether the craft was on its conic when the step in hand began. */
  private coasted = false;

  private onConic(): boolean {
    return (this.h.island.member(this.craft.id)?.orbit ?? null) !== null;
  }

  /** After that step: the burn's remaining delta-v falls by the thrust acceleration of the step. */
  afterStep(qStart: Quat | null): void {
    // (The step may have been the vessel's last: nothing of it is read, and no burn is counted on.)
    if (this.gone()) return;
    const a = this.craft;
    // (Thrusters that only turn a coasting craft push it sideways a little. It stays on its conic, so that push is no part of the burn.)
    if (this.coasted && this.onConic()) return;
    if (qStart && this.h.view.present && a.thrust > 0) this.h.plan.burnStep(quat.rotate(qStart, a.properAccel), PHYSICS_DT);
  }

  /**
   * After any advance, with the pilot's vessel present: the navball's automatic mode, the reference, the node in
   * hand. False when the seat is `vacant` (the advance ended the pilot's vessel, or merged it into another):
   * nothing was read, and what the seat held for the vessel is let go.
   */
  afterAdvance(): boolean {
    const h = this.h;
    if (this.gone()) return false;
    const a = h.view.focus();
    const alt = h.frames.altitudeAt(a.bodyId, comOf(a).r, h.island.ut);
    const { def } = h.frames.base(a.bodyId);
    h.plan.followAltitude(alt, def.navballSwitchAltitude, def.atmosphere !== null);
    this.sendReference();
    // A targeted vessel that is gone is no target.
    if (h.plan.targetCraft && h.view.target() === null) this.setTarget(null);
    const dropped = h.plan.updateBurn(h.view.subject());
    if (dropped) this.dropNode(dropped.id, dropped.completed);
    return true;
  }

  /** The pilot's vessel changed frame: the plan starts over about the new body. Returns the instant the plan had predicted for the change, when it had. */
  frameChanged(fromBodyId: string, toBodyId: string): number | null {
    const h = this.h;
    if (this.gone()) return null;
    const to = h.frames.info(toBodyId);
    const predicted = h.plan.frameChanged(fromBodyId, toBodyId, v3.len(h.view.focus().r) - to.radius, to.def.navballSwitchAltitude);
    this.sendReference();
    return predicted;
  }
}

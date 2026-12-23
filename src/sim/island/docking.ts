/**
 * Docking inside one island (docs/research/v2/fleet-docking.md 3.2 to 3.5; work package
 * contact-docking): what stands between two ports as the island's items (`Island.captures`, in its codec), the
 * capture, the soft capture's timers, the hard dock, the undock and the strength of a docked link.
 *
 * THE ITEMS (`CaptureConstraint`; `CaptureState` of src/sim/contact/capture.ts): at most one between two
 * vessels (`a` < `b` by id): 'soft' (a soft capture under way: the pair takes the sub-stepped path and the
 * pair pass holds the compliant constraint between the two port frames) or 'cooldown' (the two ports have let
 * go of each other and refuse each other for `docking.portCooldownTime`, or until their faces are
 * `docking.portCooldownDistance` apart); and 'strain' on ONE vessel (`a` = `b`): a docked link loaded beyond
 * its strength, which breaks when that has lasted `docking.linkBreakTime`.
 *
 * WHO DECIDES WHAT. The AUTHORITATIVE island alone decides a capture, a missed capture, the end of a soft
 * capture (clamped, timed out), the end of a cooldown, the hard dock and the break of a link; each is an
 * OPERATION a replica applies at its stamp (`capture`: an item is made or changed; `release` with two vessels:
 * an item is gone; `merge`: the hard dock; `release` on one vessel: its link between the two ports is cut
 * without the spring) and an event for both parties. BOTH kinds of island make by themselves what is a
 * function of their own state and their inputs: the age of every item, the progress of a soft capture, the
 * strain count of a link (a count only: the break is the server's), and an UNDOCK, which is a command (an
 * input every holder of the island applies at its tick): the link is removed, the forest divides, the spring
 * acts at the port point, both ports go into cooldown and the pieces are a nascent pair.
 *
 * WHAT THE ISLAND REPORTS FOR THE DIRECTORY'S ROWS (the island keeps no row):
 *  - a hard dock: the `merge` operation (`vesselId` = the base by the id it had BEFORE; the absorbed member's
 *    slot; the two port part indices; the roll step) stamped with the tick of the merge, and ONE event
 *    `docked { vesselId: the merged vessel's id (the assembly's), partId, otherPartId: the two ports' part
 *    keys (base first), absorbedVesselId }`. The absorbed vessel is no member any more and is NOT among the
 *    report's departures (nothing left the island); its craft are in the merged vessel with `joinedTick` =
 *    the merge tick, every seat that was in it is a seat in the merged vessel;
 *  - an undock: the event `undocked { vesselId: the piece that keeps the vessel object (the helm's), partId,
 *    otherPartId, newVesselIds }` and one `arrivals` entry per new piece (`fromVesselId` = that vessel);
 *  - a capture: `dockCapture` for each party; a capture that did not happen or let go: `captureLost` for each
 *    party with the reason ('envelope' with the limit, 'occupied', 'clamped', 'timeout').
 */
import type { DockingPortModuleDef } from '@/core/contracts/defs';
import type { DockingPortState, SimEvent } from '@/core/contracts/sim';
import { quat, type Quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { CONTROL_TICKS, TICKS_PER_SECOND } from '../clock';
import {
  CAPTURE_STATE_BYTES,
  decodeCaptureOp,
  decodeCaptureState,
  encodeCaptureOp,
  encodeCaptureState,
  measurePorts,
  missedLimit,
  pairEnvelope,
  portFrame,
  portsCompatible,
  type CapturePhase,
  type CaptureState,
  type PortFrame,
  type PortMeasure,
} from '../contact/capture';
import type { SoftSpec } from '../contact/pass';
import { dockBase, dockMerge, undock } from '../vessel/dock';
import { findPartByKey, partKeyOf } from '../vessel/ids';
import { computeMassProps, partMass } from '../vessel/massProps';
import { derivedPortState } from '../vessel/modules/dockingPortState';
import { structureOf } from '../vessel/structure';
import type { StepContext, Vessel } from '../vessel/types';
import type { AppliedOp, CaptureConstraint, IslandOp } from './api';
import { absorbed as memberAbsorbed, divided as memberDivided } from './divisions';
import type { IslandImpl } from './island';
import { fresh, type Rec } from './members';
import { IslandOpError } from './ops';
import { exempt } from './pairs';
import { envAt } from './reference';
import { pushEvents, pushOp } from './report';

const byId = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const utf8 = new TextEncoder();
const fromUtf8 = new TextDecoder();

/** One docking port of a vessel: the part, the module, its definition and its stored state. */
export interface PortRef {
  part: number;
  module: number;
  def: DockingPortModuleDef;
  state: DockingPortState;
}

const portCache = new WeakMap<object, PortRef[]>();

/** The docking ports of a vessel, in part order (derived with the structure cache: a change of the part set makes it again). */
export function portsOf(vessel: Vessel): readonly PortRef[] {
  const key = structureOf(vessel);
  let list = portCache.get(key);
  if (list === undefined) {
    list = [];
    for (let i = 0; i < vessel.parts.length; i++) {
      const p = vessel.parts[i]!;
      for (let m = 0; m < p.def.modules.length; m++) {
        const def = p.def.modules[m]!;
        const state = p.modules[m];
        if (def.type === 'dockingPort' && state !== undefined && state.type === 'dockingPort') list.push({ part: i, module: m, def, state });
      }
    }
    portCache.set(key, list);
  }
  return list;
}

function portAt(vessel: Vessel, part: number, module: number): PortRef | null {
  const p = vessel.parts[part];
  const def = p?.def.modules[module];
  const state = p?.modules[module];
  if (!p || def?.type !== 'dockingPort' || state?.type !== 'dockingPort') return null;
  return { part, module, def, state };
}

/** Put a port back to what its vessel's structure says of it (out of 'soft' and 'cooldown'). */
function settlePort(vessel: Vessel, port: PortRef): void {
  port.state.state = 'disabled';
  port.state.peer = null;
  port.state.progress = 0;
  port.state.state = derivedPortState(vessel, port.part, port.module);
}

function setPort(port: PortRef, state: 'soft' | 'cooldown', other: Vessel, otherPort: number): void {
  port.state.state = state;
  port.state.peer = state === 'soft' ? { vesselId: other.id, partKey: partKeyOf(other, otherPort) } : null;
  port.state.progress = 0;
}

/** The two ends of an item as they stand: the members and the two ports; null when a member or a port is gone. */
interface Ends {
  a: Rec;
  b: Rec;
  pa: PortRef;
  pb: PortRef;
  state: CaptureState;
}

function endsOf(island: IslandImpl, c: CaptureConstraint): Ends | null {
  const a = island.rec(c.a);
  const b = island.rec(c.b);
  if (!a || !b) return null;
  fresh(island, a);
  fresh(island, b);
  const state = decodeCaptureState(c.state);
  const pa = portAt(a.vessel, c.aPort, state.aModule);
  const pb = portAt(b.vessel, c.bPort, state.bModule);
  if (!pa || !pb) return null;
  return { a, b, pa, pb, state };
}

const ticksOf = (seconds: number): number => Math.round(seconds * TICKS_PER_SECOND);

/**
 * An item of this module's making (`CaptureState`). A slot whose state is of another form (the island's API
 * lets a host or a test set any: `Island.setCapture`) is carried in the island's bytes as it is and is not
 * looked at here: no age, no judgement, no drop but with its member.
 */
const ours = (c: CaptureConstraint): boolean => c.state.length === CAPTURE_STATE_BYTES && c.state[0]! <= 2;
const SOFT = 0;
const COOLDOWN = 1;

/** The target gap of a soft capture at its age: the gap at capture, retracted at the slower of the two ports' rates. */
function gapAt(e: Ends, ageTicks: number): number {
  const rate = Math.min(e.pa.def.soft.retractRate, e.pb.def.soft.retractRate);
  return Math.max(0, e.state.gap - (rate * ageTicks) / TICKS_PER_SECOND);
}

/** The soft capture between two members as the pair pass takes it (`PairPass.soft`), or null. */
export function softSpecOf(island: IslandImpl, a: Rec, b: Rec): SoftSpec | null {
  if (island.captures.length === 0) return null;
  const ia = a.vessel.id;
  const ib = b.vessel.id;
  for (const c of island.captures) {
    if (c.a !== ia || c.b !== ib || !ours(c) || c.state[0] !== SOFT) continue;
    const e = endsOf(island, c);
    if (!e) return null;
    const step = pairEnvelope(e.pa.def, e.pb.def).rollStepDeg * DEG;
    return {
      aPort: c.aPort,
      bPort: c.bPort,
      fa: portFrame(a.vessel.parts[c.aPort]!, e.pa.def),
      fb: portFrame(b.vessel.parts[c.bPort]!, e.pb.def),
      gap: gapAt(e, c.ageTicks),
      roll: step > 0 ? e.state.rollStep * step : null,
      frequencyHz: Math.min(e.pa.def.soft.frequencyHz, e.pb.def.soft.frequencyHz),
      damping: Math.max(e.pa.def.soft.damping, e.pb.def.soft.damping),
      maxForce: Math.min(e.pa.def.soft.maxForce, e.pb.def.soft.maxForce),
      maxTorque: Math.min(e.pa.def.soft.maxTorque, e.pb.def.soft.maxTorque),
    };
  }
  return null;
}

/** The measure between the two ports of an item as the vessels stand. */
function measureOf(e: Ends): PortMeasure {
  const env = pairEnvelope(e.pa.def, e.pb.def);
  return measurePorts(e.a.vessel, portFrame(e.a.vessel.parts[e.pa.part]!, e.pa.def), e.b.vessel, portFrame(e.b.vessel.parts[e.pb.part]!, e.pb.def), env.rollStepDeg);
}

// --------------------------------------------------------------------------------- the list of items

function slotIndex(island: IslandImpl, a: string, b: string): number {
  return island.captures.findIndex((x) => x.a === a && x.b === b);
}

function putSlot(island: IslandImpl, c: CaptureConstraint): void {
  const i = slotIndex(island, c.a, c.b);
  if (i >= 0) island.captures.splice(i, 1);
  island.captures.push(c);
  island.captures.sort((x, y) => byId(x.a, y.a) || byId(x.b, y.b));
}

/** Take an item out of the list; ports that still stand in the state it gave them go back to what their vessel says. */
function dropSlot(island: IslandImpl, c: CaptureConstraint): void {
  const i = island.captures.indexOf(c);
  if (i >= 0) island.captures.splice(i, 1);
  if (!ours(c)) return;
  const state = decodeCaptureState(c.state);
  if (state.phase === 'strain') return;
  const want = state.phase;
  for (const [id, part, module] of [
    [c.a, c.aPort, state.aModule],
    [c.b, c.bPort, state.bModule],
  ] as const) {
    const rec = island.rec(id);
    const port = rec ? portAt(rec.vessel, part, module) : null;
    if (rec && port && port.state.state === want) settlePort(rec.vessel, port);
  }
}

/**
 * The items of a member whose part set changed, or that left: an item whose port is no longer where it was is
 * gone (a soft capture lets go without an event of its own: the structural change has its events).
 */
export function dockingStructureChanged(island: IslandImpl, vesselId: string): void {
  for (const c of island.captures.slice()) {
    if ((c.a !== vesselId && c.b !== vesselId) || !ours(c)) continue;
    const e = endsOf(island, c);
    const state = decodeCaptureState(c.state);
    const holds = e !== null && (state.phase === 'strain' ? e.a.vessel.links.some((l) => (l.a === c.aPort && l.b === c.bPort) || (l.a === c.bPort && l.b === c.aPort)) : e.pa.state.state === state.phase && e.pb.state.state === state.phase);
    if (!holds) dropSlot(island, c);
  }
  // A port of the vessel that an item left in 'soft' or 'cooldown' and that no item names any more (its part moved
  // in the part list) goes back to what the vessel says of it.
  const rec = island.rec(vesselId);
  if (!rec) return;
  for (const port of portsOf(rec.vessel)) {
    if (port.state.state !== 'soft' && port.state.state !== 'cooldown') continue;
    const named = island.captures.some((c) => (c.a === vesselId && c.aPort === port.part) || (c.b === vesselId && c.bPort === port.part));
    if (!named) settlePort(rec.vessel, port);
  }
}

/** A member's vessel id changed: its items follow (the two ends of an item are in id order), and so does the peer the other port of a soft capture names. */
export function dockingRenamed(island: IslandImpl, oldId: string, newId: string): void {
  let moved = false;
  for (const c of island.captures) {
    if (c.a !== oldId && c.b !== oldId) continue;
    moved = true;
    const a = c.a === oldId ? newId : c.a;
    const b = c.b === oldId ? newId : c.b;
    if (byId(a, b) <= 0) {
      c.a = a;
      c.b = b;
    } else {
      c.a = b;
      c.b = a;
      [c.aPort, c.bPort] = [c.bPort, c.aPort];
      if (ours(c)) {
        const s = decodeCaptureState(c.state);
        c.state = encodeCaptureState({ ...s, aModule: s.bModule, bModule: s.aModule });
      }
    }
    for (const id of [c.a, c.b]) {
      const rec = island.rec(id);
      if (!rec) continue;
      for (const port of portsOf(rec.vessel)) if (port.state.peer !== null && port.state.peer.vesselId === oldId && port.state.state === 'soft') port.state.peer = { vesselId: newId, partKey: port.state.peer.partKey };
    }
  }
  if (moved) island.captures.sort((x, y) => byId(x.a, y.a) || byId(x.b, y.b));
}

/** A member is gone: its items go, and the ports they held on the vessels that stay are free again. */
export function dockingMemberGone(island: IslandImpl, vesselId: string): void {
  for (const c of island.captures.slice()) if (c.a === vesselId || c.b === vesselId) dropSlot(island, c);
}

function slotOp(island: IslandImpl, c: CaptureConstraint): AppliedOp {
  const a = island.rec(c.a)!;
  const b = island.rec(c.b)!;
  // The blob: the item's state, its timers, and the second vessel BY ID (a slot is good only on the island that made it).
  const head = encodeCaptureOp(c.state, c.clampTicks, c.ageTicks, c.dwellTicks);
  const id = utf8.encode(c.b);
  const state = new Uint8Array(head.length + id.length);
  state.set(head);
  state.set(id, head.length);
  return { tick: island.tick, vesselId: c.a, body: { op: 'capture', a: a.slot, aPort: c.aPort, b: b.slot, bPort: c.bPort, state }, checksum: island.checksumOf(c.a) };
}

function report(island: IslandImpl, c: CaptureConstraint): void {
  if (island.recordOps) pushOp(island, slotOp(island, c));
}

function reportRelease(island: IslandImpl, c: CaptureConstraint): void {
  if (!island.recordOps) return;
  const a = island.rec(c.a);
  const b = island.rec(c.b);
  if (!a || !b) return;
  pushOp(island, { tick: island.tick, vesselId: c.a, body: { op: 'release', a: a.slot, aPort: c.aPort, b: b.slot, bPort: c.bPort }, checksum: island.checksumOf(c.a) });
}

function makeSlot(a: Rec, b: Rec, pa: PortRef, pb: PortRef, phase: CapturePhase, rollStep: number, gap: number): CaptureConstraint {
  return { a: a.vessel.id, b: b.vessel.id, aPort: pa.part, bPort: pb.part, state: encodeCaptureState({ phase, aModule: pa.module, bModule: pb.module, rollStep, gap }), clampTicks: 0, ageTicks: 0, dwellTicks: 0 };
}

/** Both ports of two members go into cooldown: the item, the port states, the operation. */
function coolDown(island: IslandImpl, a: Rec, b: Rec, pa: PortRef, pb: PortRef, tell: boolean): void {
  const [x, y, px, py] = byId(a.vessel.id, b.vessel.id) < 0 ? [a, b, pa, pb] : [b, a, pb, pa];
  // (A port that is in a soft capture with another craft keeps it: only a port that was free is cooled.)
  if (px.state.state !== 'soft' && px.state.state !== 'hard') setPort(px, 'cooldown', y.vessel, py.part);
  if (py.state.state !== 'soft' && py.state.state !== 'hard') setPort(py, 'cooldown', x.vessel, px.part);
  const c = makeSlot(x, y, px, py, 'cooldown', 0, 0);
  putSlot(island, c);
  if (tell) report(island, c);
}

// ------------------------------------------------------------------------- the head of a step: captures

/** Two ports face each other closely enough to be judged: inside the capture range along the first port's axis, the rings over each other, the faces opposed. */
function atTheFaces(m: PortMeasure, range: number, reach: number): boolean {
  return m.axial <= range && m.axial >= -range && m.lateral <= reach && m.angle < Math.PI / 2;
}

/**
 * At the head of a step of the AUTHORITATIVE island, on the states of the tick: cooldowns that are over, and
 * every pair of ports that has come to the faces (`atTheFaces`) is judged ONCE: inside the envelope it is
 * captured; outside, both ports cool down and the event names the limit; a port that another craft has taken
 * (in this very step: the pairs are judged in the order of the vessel ids) answers
 * 'occupied'. All of it stamped with the tick.
 */
export function dockingHead(island: IslandImpl): void {
  const rules = island.deps.rules.docking;
  // The cooldowns that are over.
  if (island.captures.length > 0) {
    const cooldownTicks = ticksOf(rules.portCooldownTime);
    for (const c of island.captures.slice()) {
      if (!ours(c) || c.state[0] !== COOLDOWN) continue;
      const e = endsOf(island, c);
      let over = e === null || c.ageTicks >= cooldownTicks;
      if (!over && e) {
        const m = measureOf(e);
        over = Math.hypot(m.axial, m.lateral) >= rules.portCooldownDistance;
      }
      if (!over) continue;
      reportRelease(island, c);
      dropSlot(island, c);
    }
  }
  const active = island.active;
  if (active.length < 2) return;
  const ut = island.ut;
  for (let i = 0; i < active.length; i++) {
    const a = active[i]!;
    if (a.tier !== 'full' || a.removed) continue;
    const portsA = portsOf(a.vessel);
    if (portsA.length === 0) continue;
    for (let j = i + 1; j < active.length; j++) {
      const b = active[j]!;
      if (b.tier !== 'full' || b.removed) continue;
      const portsB = portsOf(b.vessel);
      if (portsB.length === 0) continue;
      // Farther apart than their bounding spheres: no faces meet.
      const sa = structureOf(a.vessel);
      const sb = structureOf(b.vessel);
      if (v3.dist(a.vessel.r, b.vessel.r) > sa.boundingRadius + sb.boundingRadius + 1) continue;
      if (exempt(island, a.vessel.id, b.vessel.id) || slotIndex(island, a.vessel.id, b.vessel.id) >= 0) continue;
      judge: for (const pa of portsA) {
        if (pa.state.state !== 'ready' && pa.state.state !== 'soft') continue;
        for (const pb of portsB) {
          if (pb.state.state !== 'ready' && pb.state.state !== 'soft') continue;
          if (pa.state.state === 'soft' && pb.state.state === 'soft') continue;
          if (!portsCompatible(pa.def, pb.def)) continue;
          const env = pairEnvelope(pa.def, pb.def);
          const fa = portFrame(a.vessel.parts[pa.part]!, pa.def);
          const fb = portFrame(b.vessel.parts[pb.part]!, pb.def);
          const m = measurePorts(a.vessel, fa, b.vessel, fb, env.rollStepDeg);
          const reach = a.vessel.parts[pa.part]!.def.bounds.radius + b.vessel.parts[pb.part]!.def.bounds.radius;
          if (!atTheFaces(m, env.range, reach)) continue;
          const keyA = partKeyOf(a.vessel, pa.part);
          const keyB = partKeyOf(b.vessel, pb.part);
          const lost = (reason: 'envelope' | 'occupied', limit: ReturnType<typeof missedLimit>, to: 'both' | 'a' | 'b'): void => {
            const extra = limit !== null ? { limit } : {};
            const events: SimEvent[] = [];
            if (to !== 'b') events.push({ type: 'captureLost', ut, vesselId: a.vessel.id, partId: keyA, otherVesselId: b.vessel.id, reason, ...extra });
            if (to !== 'a') events.push({ type: 'captureLost', ut, vesselId: b.vessel.id, partId: keyB, otherVesselId: a.vessel.id, reason, ...extra });
            pushEvents(island, events);
            coolDown(island, a, b, pa, pb, true);
          };
          // The port is taken by another craft's capture (this step's, or one under way): the one that came second is told so.
          if (pa.state.state === 'soft' || pb.state.state === 'soft') {
            lost('occupied', null, pa.state.state === 'soft' ? 'b' : 'a');
            break judge;
          }
          const missed = missedLimit(m, env);
          if (missed !== null) {
            lost('envelope', missed, 'both');
            break judge;
          }
          // An assembly beyond the rules' limits is not made.
          if (a.vessel.crafts.length + b.vessel.crafts.length > rules.maxCraftPerAssembly || a.vessel.parts.length + b.vessel.parts.length > rules.maxPartsPerAssembly) {
            lost('occupied', null, 'both');
            break judge;
          }
          // CAPTURE: the latches close; the pair is in soft capture from this tick.
          setPort(pa, 'soft', b.vessel, pb.part);
          setPort(pb, 'soft', a.vessel, pa.part);
          const c = makeSlot(a, b, pa, pb, 'soft', m.rollStep, Math.max(0, m.axial));
          putSlot(island, c);
          pushEvents(island, [
            { type: 'dockCapture', ut, vesselId: a.vessel.id, partId: keyA, otherVesselId: b.vessel.id, otherPartId: keyB },
            { type: 'dockCapture', ut, vesselId: b.vessel.id, partId: keyB, otherVesselId: a.vessel.id, otherPartId: keyA },
          ]);
          report(island, c);
          break judge;
        }
      }
    }
  }
}

// ------------------------------------------------------------------- the tail of a step: timers, the dock

/**
 * When a step is over and the island stands at the new tick: every item is a tick older; of a soft capture
 * the ports' progress (both kinds of island); and on the AUTHORITATIVE island the clamp and dwell counts of a
 * soft capture, its end ('clamped', 'timeout': both ports cool down) and THE HARD DOCK when the residuals
 * have stayed under the rules' thresholds for the dwell. `clamped(a, b)`: the pair pass reached the
 * constraint's clamp between the two vessels in the step.
 */
export function dockingTail(island: IslandImpl, clamped: (a: string, b: string) => boolean): void {
  if (island.captures.length === 0) return;
  const rules = island.deps.rules.docking;
  const authoritative = island.mode === 'authoritative';
  const ut = island.ut;
  for (const c of island.captures.slice()) {
    if (!ours(c)) continue;
    c.ageTicks += 1;
    if (c.state[0] !== SOFT) continue;
    const e = endsOf(island, c);
    if (!e) {
      if (authoritative) dropSlot(island, c);
      continue;
    }
    // Progress: how much of the gap at capture has been retracted (1 when the faces were together at capture).
    const progress = e.state.gap > 0 ? 1 - gapAt(e, c.ageTicks) / e.state.gap : 1;
    e.pa.state.progress = progress;
    e.pb.state.progress = progress;
    if (!authoritative) continue;
    const keyA = partKeyOf(e.a.vessel, e.pa.part);
    const keyB = partKeyOf(e.b.vessel, e.pb.part);
    const before = { clamp: c.clampTicks, dwell: c.dwellTicks };
    c.clampTicks = clamped(c.a, c.b) ? c.clampTicks + 1 : 0;
    const timeout = Math.min(e.pa.def.soft.timeout, e.pb.def.soft.timeout);
    const reason = c.clampTicks > ticksOf(rules.softCaptureClampTime) ? 'clamped' : c.ageTicks > ticksOf(timeout) ? 'timeout' : null;
    if (reason !== null) {
      // The latches let go: both parties are told, both ports cool down.
      pushEvents(island, [
        { type: 'captureLost', ut, vesselId: e.a.vessel.id, partId: keyA, otherVesselId: e.b.vessel.id, reason },
        { type: 'captureLost', ut, vesselId: e.b.vessel.id, partId: keyB, otherVesselId: e.a.vessel.id, reason },
      ]);
      dropSlot(island, c);
      coolDown(island, e.a, e.b, e.pa, e.pb, true);
      continue;
    }
    const m = measureOf(e);
    const inside = Math.hypot(m.axial, m.lateral) < rules.hardDockOffset && m.angle < rules.hardDockAngleDeg * DEG && Math.abs(m.roll) < rules.hardDockAngleDeg * DEG && Math.hypot(m.closing, m.lateralSpeed) < rules.hardDockSpeed;
    c.dwellTicks = inside ? c.dwellTicks + 1 : 0;
    if (c.dwellTicks >= ticksOf(rules.hardDockDwell)) {
      hardDock(island, c, e, true);
      continue;
    }
    // What a replica cannot count by itself (the clamp, the dwell) is told at the control ticks at which it changed.
    if (island.tick % CONTROL_TICKS === 0 && (c.clampTicks !== 0 || c.dwellTicks !== 0 || before.clamp !== 0 || before.dwell !== 0)) report(island, c);
  }
}

/** The pose of `other`'s VES in `base`'s that mates the two port frames exactly: faces together, axes opposed, the roll at its step. */
function matedPose(base: Vessel, fa: PortFrame, other: Vessel, fb: PortFrame, roll: number | null): { pos: Vec3; rot: Quat } {
  const measured = quat.normalize(quat.mul(quat.conj(base.q), other.q));
  // Other's axis onto the opposite of the base's, by the least turn from where it is.
  const now = quat.rotate(measured, fb.n);
  let rot = quat.normalize(quat.mul(quat.fromTo(now, v3.neg(fa.n)), measured));
  if (roll !== null) {
    // Then other's roll reference onto the base's turned by the roll, about the base's axis.
    const want = v3.add(v3.scale(fa.u, Math.cos(roll)), v3.scale(v3.cross(fa.n, fa.u), Math.sin(roll)));
    const have = v3.normalize(v3.reject(quat.rotate(rot, fb.u), fa.n));
    const turn = Math.atan2(v3.dot(v3.cross(have, want), fa.n), v3.dot(have, want));
    rot = quat.normalize(quat.mul(quat.fromAxisAngle(fa.n, turn), rot));
  }
  return { pos: v3.sub(fa.pos, quat.rotate(rot, fb.pos)), rot };
}

/**
 * THE HARD DOCK at the island's tick: the heavier vessel is the base (equal mass: the lower id); the other's
 * parts are re-expressed in the base's VES with the two port frames mated exactly, a link joins the ports,
 * linear and angular momentum are those of the two (`dockMerge`); the absorbed member is gone, its seats are
 * seats of the merged vessel; a vacant helm of the base goes to the absorbed vessel's pilot.
 */
function hardDock(island: IslandImpl, c: CaptureConstraint, e: Ends, tell: boolean): void {
  computeMassProps(e.a.vessel);
  computeMassProps(e.b.vessel);
  const baseIsA = dockBase(e.a.vessel, e.b.vessel) === e.a.vessel;
  const base = baseIsA ? e.a : e.b;
  const other = baseIsA ? e.b : e.a;
  const pBase = baseIsA ? e.pa : e.pb;
  const pOther = baseIsA ? e.pb : e.pa;
  const step = pairEnvelope(e.pa.def, e.pb.def).rollStepDeg * DEG;
  const idBefore = base.vessel.id;
  const absorbed = other.vessel.id;
  const keyBase = partKeyOf(base.vessel, pBase.part);
  const keyOther = partKeyOf(other.vessel, pOther.part);
  const fBase = portFrame(base.vessel.parts[pBase.part]!, pBase.def);
  const fOther = portFrame(other.vessel.parts[pOther.part]!, pOther.def);
  const op: AppliedOp = { tick: island.tick, vesselId: idBefore, body: { op: 'merge', base: base.slot, other: other.slot, basePort: pBase.part, otherPort: pOther.part, rollStep: e.state.rollStep }, checksum: null };
  // The item goes first (the ports are 'hard' by the link from here).
  const i = island.captures.indexOf(c);
  if (i >= 0) island.captures.splice(i, 1);
  for (const p of [e.pa, e.pb]) {
    p.state.state = 'disabled';
    p.state.peer = null;
    p.state.progress = 0;
  }
  // A PILOT STAYS WITH HER CRAFT (the lead's rule of 2026-12-03). A base whose helm is
  // vacant is flown, from the dock on, by the absorbed vessel's pilot (`absorbed`): THE HELM SHE HAD COMES WITH HER
  // - her craft's stage stack and the part she flies from, where the merged vessel has them - and not the base's
  // (a station's own control part and stage stack, which nobody was flying). An undock then finds the helm in the
  // piece that holds her part, and she leaves in it (`divided`). A base with a pilot of its own keeps its helm.
  const hers = base.pilot === null && other.pilot !== null ? { craft: base.vessel.crafts.length + other.vessel.helm.craft, controlPart: base.vessel.parts.length + other.vessel.helm.controlPart } : null;
  // (The roll is measured from port A to port B about A's axis, and is the same seen from B: `measurePorts`.)
  dockMerge(base.vessel, other.vessel, pBase.part, pOther.part, island.tick, matedPose(base.vessel, fBase, other.vessel, fOther, step > 0 ? e.state.rollStep * step : null));
  if (hers !== null) base.vessel.helm = hers;
  memberAbsorbed(island, base, other, idBefore, absorbed);
  pushEvents(island, [{ type: 'docked', ut: island.ut, vesselId: base.vessel.id, partId: keyBase, otherPartId: keyOther, absorbedVesselId: absorbed }]);
  if (tell && island.recordOps) {
    op.checksum = island.checksumOf(base.vessel.id);
    pushOp(island, op);
  }
}

// --------------------------------------------------------------------------------------- the undock

function undockImpulseOf(vessel: Vessel, part: number): number {
  for (const m of vessel.parts[part]!.def.modules) if (m.type === 'dockingPort') return m.undockImpulse;
  return 0;
}

/** After an `undocked` event of a member: the two ports, wherever they are now, cool down against each other. */
export function afterUndocked(island: IslandImpl, keyA: string, keyB: string): void {
  let at: { rec: Rec; port: PortRef }[] = [];
  for (const key of [keyA, keyB]) {
    for (const rec of island.recs) {
      const i = findPartByKey(rec.vessel, key);
      if (i < 0) continue;
      const port = portsOf(rec.vessel).find((p) => p.part === i);
      if (port) at.push({ rec, port });
      break;
    }
  }
  if (at.length !== 2 || at[0]!.rec === at[1]!.rec) return;
  at = at.sort((x, y) => byId(x.rec.vessel.id, y.rec.vessel.id));
  for (const x of at) settlePort(x.rec.vessel, x.port);
  // (No operation: an undock is a command, which every holder of the island applies by itself.)
  coolDown(island, at[0]!.rec, at[1]!.rec, at[0]!.port, at[1]!.port, false);
}

/**
 * UNDOCK the docked joint of port part `part` of a member (the command; `impulse` false = a link that broke:
 * no spring). Returns null, or why not. The link is removed, the forest divides (`undock` of the vessel
 * package: momentum kept by construction, the spring equal and opposite AT THE PORT POINT), the pieces are
 * members and nascent pairs, both ports cool down. A link of a ring separates nothing: only the link is gone.
 */
export function undockPort(island: IslandImpl, rec: Rec, part: number, impulse = true): string | null {
  const v = rec.vessel;
  const k = v.links.findIndex((l) => l.a === part || l.b === part);
  if (k < 0) return 'Not docked';
  const link = v.links[k]!;
  const keyA = partKeyOf(v, link.a);
  const keyB = partKeyOf(v, link.b);
  const idBefore = v.id;
  // (The strain counts of the vessel's links are of the part list as it was: they begin again on the pieces.)
  for (const c of island.captures.slice()) if (c.a === idBefore && c.b === idBefore) dropSlot(island, c);
  const ctx: StepContext = { ut: island.ut, env: envAt(island, rec, island.ut), instant: false, events: [], spawned: [] };
  // (The part the helm is flown from, by its key: the helm's pilot goes with the piece that holds it, `divided`.)
  const controlKey = v.helm.controlPart >= 0 && v.helm.controlPart < v.parts.length ? partKeyOf(v, v.helm.controlPart) : null;
  // The spring of the port that was commanded (the two of a pair have one value).
  undock(v, k, impulse ? undockImpulseOf(v, part) : 0, ctx);
  memberDivided(island, rec, idBefore, ctx.spawned, ctx.events, controlKey);
  pushEvents(island, ctx.events);
  if (ctx.spawned.length > 0) afterUndocked(island, keyA, keyB);
  return null;
}

// ------------------------------------------------------------------------------ the strength of a link

/**
 * The strength of the docked links of a member after its step (fleet-docking.md 3.4): the
 * assembly is rigid, so the load through a link is what accelerates the LIGHTER of the two sides it joins:
 * the force `m_side x |proper acceleration|` against `hard.maxForce`, and the torque `I_side x |angular
 * acceleration|` (I_side: that side's parts as point masses about its own centre of mass; the angular
 * acceleration: the change of the body rate over the step) against `hard.maxTorque`, each the weaker port's.
 * Over the limit for `docking.linkBreakTime` in a row, the link breaks: the island's `release` operation on
 * the vessel (no spring), a `jointBroken` event, the pieces nascent. A link of a ring (its removal divides
 * nothing) carries no load by this rule. Both kinds of island keep the count; only the authoritative breaks.
 */
export function strainOf(island: IslandImpl, rec: Rec): void {
  const v = rec.vessel;
  const id = v.id;
  const had = island.captures.some((c) => c.a === id && c.b === id);
  if (v.links.length === 0) {
    if (had) for (const c of island.captures.slice()) if (c.a === id && c.b === id) dropSlot(island, c);
    return;
  }
  const accel = v3.len(v.properAccel);
  const alpha = v3.dist(v.w, rec.prevW) * TICKS_PER_SECOND;
  // (A vessel that neither thrusts nor is turned loads no link: the common case costs two comparisons.)
  if (!had && accel < 1e-3 && alpha < 1e-6) return;
  const breakTicks = ticksOf(island.deps.rules.docking.linkBreakTime);
  let broke: number | null = null;
  for (let k = 0; k < v.links.length; k++) {
    const l = v.links[k]!;
    const slot = island.captures.find((c) => c.a === id && c.b === id && c.aPort === l.a && c.bPort === l.b);
    const pa = portsOf(v).find((p) => p.part === l.a);
    const pb = portsOf(v).find((p) => p.part === l.b);
    let over = false;
    if (pa && pb) {
      const side = lighterSide(v, k);
      if (side !== null) over = side.mass * accel > Math.min(pa.def.hard.maxForce, pb.def.hard.maxForce) || side.inertia * alpha > Math.min(pa.def.hard.maxTorque, pb.def.hard.maxTorque);
    }
    if (!over) {
      if (slot) dropSlot(island, slot);
      continue;
    }
    if (!slot) {
      island.captures.push({ a: id, b: id, aPort: l.a, bPort: l.b, state: encodeCaptureState({ phase: 'strain', aModule: pa!.module, bModule: pb!.module, rollStep: 0, gap: 0 }), clampTicks: 1, ageTicks: 0, dwellTicks: 0 });
      island.captures.sort((x, y) => byId(x.a, y.a) || byId(x.b, y.b) || x.aPort - y.aPort || x.bPort - y.bPort);
      continue;
    }
    slot.clampTicks += 1;
    if (island.mode === 'authoritative' && slot.clampTicks >= breakTicks && broke === null) broke = k;
  }
  if (broke === null) return;
  const l = v.links[broke]!;
  const op: IslandOp = { op: 'release', a: rec.slot, aPort: l.a, b: rec.slot, bPort: l.b };
  pushEvents(island, [{ type: 'jointBroken', ut: island.ut, vesselId: id, partId: partKeyOf(v, l.a) }]);
  if (island.recordOps) pushOp(island, { tick: island.tick, vesselId: id, body: op, checksum: null });
  undockPort(island, rec, l.a, false);
}

/** The lighter of the two sides link `k` joins (mass, kg; its parts as point masses about its own centre of mass: kg m^2), or null when its removal divides nothing (a ring). */
function lighterSide(v: Vessel, k: number): { mass: number; inertia: number } | null {
  const n = v.parts.length;
  // Connected components without the link: the tree's joints and every other link.
  const group = new Int32Array(n).fill(-1);
  const adj: number[][] = Array.from({ length: n }, () => []);
  for (let i = 0; i < n; i++) {
    const p = v.parts[i]!.parent;
    if (p >= 0) {
      adj[i]!.push(p);
      adj[p]!.push(i);
    }
  }
  for (let j = 0; j < v.links.length; j++) {
    if (j === k) continue;
    adj[v.links[j]!.a]!.push(v.links[j]!.b);
    adj[v.links[j]!.b]!.push(v.links[j]!.a);
  }
  const l = v.links[k]!;
  const stack = [l.a];
  group[l.a] = 0;
  while (stack.length > 0) {
    const i = stack.pop()!;
    for (const j of adj[i]!) {
      if (group[j] === 0) continue;
      group[j] = 0;
      stack.push(j);
    }
  }
  if (group[l.b] === 0) return null;
  const sides = [
    { mass: 0, sum: v3.zero() },
    { mass: 0, sum: v3.zero() },
  ];
  for (let i = 0; i < n; i++) {
    const s = sides[group[i] === 0 ? 0 : 1]!;
    const m = partMass(v.parts[i]!);
    s.mass += m;
    s.sum = v3.addScaled(s.sum, v.parts[i]!.pos, m);
  }
  const light = sides[0]!.mass <= sides[1]!.mass ? 0 : 1;
  const s = sides[light]!;
  if (!(s.mass > 0)) return null;
  const com = v3.scale(s.sum, 1 / s.mass);
  let inertia = 0;
  for (let i = 0; i < n; i++) {
    if ((group[i] === 0 ? 0 : 1) !== light) continue;
    const d = v3.dist(v.parts[i]!.pos, com);
    inertia += partMass(v.parts[i]!) * d * d;
  }
  return { mass: s.mass, inertia };
}

// -------------------------------------------------------------------------------------- operations

/** The second vessel of a `capture` blob, by id. */
function secondOf(island: IslandImpl, blob: Uint8Array, head: number): Rec {
  const id = fromUtf8.decode(blob.subarray(head));
  const rec = island.rec(id);
  if (!rec) throw new IslandOpError('slot', `the capture names the vessel "${id}", which is no member`);
  return rec;
}

/** `capture`: the item between the two ports is made, or changed, as the sender has it after the operation. */
export function applyCaptureOp(island: IslandImpl, op: Extract<IslandOp, { op: 'capture' }>, a: Rec): void {
  const HEAD = 24;
  if (op.state.length < HEAD) throw new IslandOpError('format', `a capture blob of ${op.state.length} bytes`);
  const { state, clampTicks, ageTicks, dwellTicks } = decodeCaptureOp(op.state.subarray(0, HEAD));
  const b = op.state.length > HEAD ? secondOf(island, op.state, HEAD) : island.recs[op.b];
  if (!b) throw new IslandOpError('slot', `no member at slot ${op.b}`);
  const s = decodeCaptureState(state);
  const pa = portAt(a.vessel, op.aPort, s.aModule);
  const pb = portAt(b.vessel, op.bPort, s.bModule);
  if (!pa || !pb) throw new IslandOpError('slot', `the capture names part ${op.aPort} of "${a.vessel.id}" and part ${op.bPort} of "${b.vessel.id}": not two docking ports`);
  if (byId(a.vessel.id, b.vessel.id) >= 0) throw new IslandOpError('ids', `a capture is stated from the vessel of the lower id ("${a.vessel.id}", "${b.vessel.id}")`);
  const had = island.captures[slotIndex(island, a.vessel.id, b.vessel.id)];
  if (had && had.state[0] !== state[0]) dropSlot(island, had);
  if (s.phase === 'soft') {
    if (pa.state.state !== 'soft') setPort(pa, 'soft', b.vessel, pb.part);
    if (pb.state.state !== 'soft') setPort(pb, 'soft', a.vessel, pa.part);
  } else if (s.phase === 'cooldown') {
    if (pa.state.state !== 'soft' && pa.state.state !== 'hard') setPort(pa, 'cooldown', b.vessel, pb.part);
    if (pb.state.state !== 'soft' && pb.state.state !== 'hard') setPort(pb, 'cooldown', a.vessel, pa.part);
  }
  putSlot(island, { a: a.vessel.id, b: b.vessel.id, aPort: op.aPort, bPort: op.bPort, state, clampTicks, ageTicks, dwellTicks });
}

/** `release`: between two vessels the item is gone; on one vessel its link between the two ports is cut without the spring. */
export function applyReleaseOp(island: IslandImpl, op: Extract<IslandOp, { op: 'release' }>, a: Rec): void {
  if (op.a === op.b) {
    const k = a.vessel.links.findIndex((l) => (l.a === op.aPort && l.b === op.bPort) || (l.a === op.bPort && l.b === op.aPort));
    if (k < 0) throw new IslandOpError('slot', `"${a.vessel.id}" has no docked link between parts ${op.aPort} and ${op.bPort}`);
    pushEvents(island, [{ type: 'jointBroken', ut: island.ut, vesselId: a.vessel.id, partId: partKeyOf(a.vessel, a.vessel.links[k]!.a) }]);
    undockPort(island, a, op.aPort, false);
    return;
  }
  const c = island.captures.find((x) => x.a === a.vessel.id && x.aPort === op.aPort && x.bPort === op.bPort && x.b !== x.a);
  if (!c) throw new IslandOpError('slot', `"${a.vessel.id}" holds nothing at part ${op.aPort} against a part ${op.bPort}`);
  dropSlot(island, c);
}

/** `merge`: the hard dock of the soft capture the base holds at these two ports. */
export function applyMergeOp(island: IslandImpl, op: Extract<IslandOp, { op: 'merge' }>, base: Rec): void {
  const id = base.vessel.id;
  const c = island.captures.find((x) => ours(x) && x.state[0] === SOFT && ((x.a === id && x.aPort === op.basePort && x.bPort === op.otherPort) || (x.b === id && x.bPort === op.basePort && x.aPort === op.otherPort)));
  if (!c) throw new IslandOpError('slot', `"${id}" is in no soft capture at part ${op.basePort} with a part ${op.otherPort}`);
  const e = endsOf(island, c);
  if (!e) throw new IslandOpError('slot', `the soft capture of "${c.a}" and "${c.b}" has lost a port`);
  // (The base is the sender's: its vessel was the heavier there, and is here unless the two masses are within rounding of each other.)
  computeMassProps(e.a.vessel);
  computeMassProps(e.b.vessel);
  if (dockBase(e.a.vessel, e.b.vessel).id !== id) throw new IslandOpError('ids', `the merge names "${id}" as its base; by mass and id the base here is "${dockBase(e.a.vessel, e.b.vessel).id}"`);
  hardDock(island, c, e, false);
}

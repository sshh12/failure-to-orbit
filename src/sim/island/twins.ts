/**
 * WHAT A REPLICA HOLDS OF A MEMBER: a twin of each member in contact, stepped and cut as a replica steps and cuts its copy, so that
 * the island knows when its replicas are wrong and by which numbers.
 */
import type { ControlInputs } from '@/core/contracts/controls';
import type { SimEvent } from '@/core/contracts/sim';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { SUN_SAMPLE_TICKS, TICKS_PER_SECOND } from '../clock';
import { destroyParts, EXPLOSION_ENERGY_PER_KG, EXPLOSION_MAX_DELTA_V, presentedArea } from '../dynamics/failure';
import { abort as abortVessel, fireNextStage, setFineControl, setRcsEnabled, setSasEnabled, setSasMode, stepVessel, structureOf, toggleLights, type Vessel } from '../vessel';
import { vesselLeaves } from '../vessel/leaves';
import { computeMassProps } from '../vessel/massProps';
import { applyImpulse, separateVessel } from '../vessel/split';
import type { StepContext, StructuralRecord } from '../vessel/types';
import type { StepOptions } from '../dynamics/integrator';
import type { ChannelSource } from '../modules';
import type { SeatCommand } from '../control/words';
import type { IslandInput, ReferenceOrbit } from './api';
import { encodeMember, memberVessel } from './codec';
import { takeIssuedIds } from './divisions';
import { burdenOf, lone, meetAll } from './carriers';
import type { IslandImpl } from './island';
import { byId, fresh, newRec, type Rec } from './members';
import { envAt, refreshSun } from './reference';
import { channelsNow, channelsOf, controlsOf, type Seat, seatFor, updateSasHold } from './seats';

/**
 * What a replica holds of a member in contact (`contactOutcomes`): the member as its last outcome
 * stated it, stepped alone since. `rec` is a record of its own, never a member; the rest is what the shadow
 * was made under (a change of any of them voids it).
 */
export interface Shadow {
  rec: Rec;
  parts: number;
  id: string;
  reference: ReferenceOrbit | null;
  bodyId: string;
  ok: boolean;
  /** The tick the twin is a state of (one made inside a step from a state of the step's end is not stepped in that step). */
  tick: number;
  /** The member took the sub-stepped path with another while it was followed: a replica holds it within the tolerances, not to the bit (`inContact`). */
  touch: boolean;
  /** The separations the twin made by itself in its last step: a replica's own copies, which the server's report of them does not make again (`followOps`). */
  own: readonly StructuralRecord[] | null;
  /** The member whose twin this one was cut from by a reported operation: what is not known of the one is not known of the other (`replicaLost`). */
  from: Rec | null;
  /** The member's controls and helm seat as the step under way began with them (a member that leaves inside the step loses its seat; a replica stepped it with them). */
  controls: ControlInputs | null;
  /** And where the channels of its stations stood. */
  channel: ChannelSource | null;
  seat: Seat | null;
  /** The tick until which the member is followed whatever else holds (the rules' `outcomeFollowTime` after a threshold outcome or a break it was cut by). */
  until: number;
  /** The control tick at which a piece of debris that was in a contact was first found out of it (it is followed on for the rules' `outcomeFollowTime`: `contactOutcomes`); undefined while it touches. */
  apart?: number;
  /** A piece of debris within the debris tolerances (`contactDue`): how far it stood from the twin at the last control tick's look, m, and the tick that distance last changed. */
  off?: number;
  still?: number;
  /**
   * The twin took an operation or a blast since the member's last outcome (or was cut by one): a replica has what
   * the twin has only when that operation has reached it, so a POSE of the member meanwhile is no correction
   * (`outcomePending`: true until the outcome is reported, as for a member the island does not follow).
   */
  moved?: boolean;
}

/** A twin that does not take an operation as the server's member did (`followOps`): its joint, part or issued ids are not the twin's. */
class TwinRefusal extends Error {
  constructor(what: 'joint' | 'part' | 'ids') {
    super(`the twin does not take the operation: ${what}`);
    this.name = 'TwinRefusal';
  }
}

const sameNumbers = (a: readonly number[], b: readonly number[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

const sameStrings = (a: readonly string[], b: readonly string[]): boolean => a.length === b.length && a.every((x, i) => x === b[i]);

/** The shadow is still of the member as it stands: the same parts, id and frame. */
export function shadowKept(island: IslandImpl, rec: Rec, s: Shadow): boolean {
  return rec.vessel.parts.length === s.parts && rec.vessel.id === s.id && island.reference === s.reference && island.bodyId === s.bodyId;
}

/** The shadow is the member's pose to the bit (a member that left contact is put right once unless it is: `contactOutcomes`; within the tolerances while in contact: `contactDue`). */
export function shadowExact(island: IslandImpl, rec: Rec, s: Shadow): boolean {
  const a = rec.vessel;
  const b = s.rec.vessel;
  if (a.parts.length !== s.parts || a.id !== s.id || island.reference !== s.reference || island.bodyId !== s.bodyId) return false;
  return v3.dist(a.r, b.r) === 0 && v3.dist(a.v, b.v) === 0 && a.q.x === b.q.x && a.q.y === b.q.y && a.q.z === b.q.z && a.q.w === b.q.w && v3.dist(a.w, b.w) === 0;
}

/** The twin is the member to the bit: the same shape, every leaf the same bits (`vesselLeaves`). */
export function shadowIs(island: IslandImpl, rec: Rec, s: Shadow): boolean {
  const a: number[] = [];
  const b: number[] = [];
  if (vesselLeaves(rec.vessel, a) !== vesselLeaves(s.rec.vessel, b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (!Object.is(a[i], b[i])) return false;
  return true;
}

/** Begin (again) to follow what a replica holds of a member: the member an outcome's blob states. */
export function shadowFrom(island: IslandImpl, rec: Rec, member: Uint8Array): Shadow {
  return shadowOf(island, rec, memberVessel(island, member), rec.bornTick, null);
}

/** Follow `vessel` as what a replica holds of the member `rec` (a state of the island's tick; `from`: the member it was cut from). */
function shadowOf(island: IslandImpl, rec: Rec, vessel: Vessel, bornTick: number, from: Rec | null): Shadow {
  const twin = newRec(island, vessel, { bornTick });
  twin.env.sunDir = vessel.sun.dir;
  twin.env.sunVisibility = vessel.sun.visibility;
  const s: Shadow = { rec: twin, parts: vessel.parts.length, id: vessel.id, reference: island.reference, bodyId: island.bodyId, ok: true, tick: island.tick, touch: false, own: null, from, controls: controlsOf(island, rec), channel: channelsNow(island, rec), seat: seatFor(island, rec), until: from !== null ? island.tick + island.followTicks : 0 };
  island.shadows.set(rec, s);
  return s;
}

/**
 * THE ISLAND FOLLOWS WHAT A REPLICA MAKES OF A BREAK-UP (`compactOutcomes`, an authoritative island that records
 * its operations and runs the pass). Then a shadow is not only stepped as a replica steps its member: it takes
 * every operation of the step a replica applies to that member (`followOps`), so that a piece born of a break
 * has a shadow too and is told in the state form like any other member.
 */
export function following(island: IslandImpl): boolean {
  return island.compactOutcomes && island.recordOps && island.mode === 'authoritative' && island.hook === island.pass;
}

/** What a replica makes of a member is known: its twin is, or that of the one it broke off in this step (its own is cut from that when the step is over, `followOps`). */
export function followed(island: IslandImpl, rec: Rec): boolean {
  for (let r: Rec | undefined = rec; r !== undefined; r = island.bornSince.find((b) => b.child === r)?.parent) {
    const s = island.shadows.get(r);
    if (s) return s.ok;
  }
  return false;
}

/** What a twin runs into is not what its member runs into (`meet`). */
const TWIN = '~twin';

const heard = (channel: ChannelSource | null): Partial<StepOptions> => (channel === null ? {} : { channel });

/** One step of every shadow, as a replica steps the member it stands for: alone, in the predict mode, under the member's controls. */
export function stepShadows(island: IslandImpl, ut0: number, dt: number): void {
  const follow = following(island);
  for (const [rec, s] of Array.from(island.shadows)) {
    if (!s.ok) continue;
    // (A twin made inside this step from a state of its end, `blast`: it is at the new tick already.)
    if (s.tick !== island.tick) continue;
    const v = rec.vessel;
    const twin = s.rec.vessel;
    s.own = null;
    // The frame, the rest on the body: where one of them changed, the replica is told the member whole. And the
    // structure, unless the shadow follows the operations that change it (judged then when they are applied).
    if (island.reference !== s.reference || island.bodyId !== s.bodyId || (!follow && (rec.removed || v.hold !== null || v.parts.length !== s.parts || v.id !== s.id))) {
      s.ok = false;
      continue;
    }
    const env = envAt(island, s.rec, ut0);
    if (island.tick % SUN_SAMPLE_TICKS === 0) refreshSun(island, s.rec, ut0);
    // (The hold direction is the helm's, made at the head of a step from the member's own state: the replica's from its own.)
    const seat = follow ? s.seat : seatFor(island, rec);
    if (seat) updateSasHold(island, s.rec, seat);
    const res = stepVessel(twin, env, follow && s.controls !== null ? s.controls : controlsOf(island, rec), dt, { mode: 'predict', records: true, rest: island.deps.rules.support, ...burdenOf(island, rec), ...lone(island, s.rec, meetAll(island, s.rec, env, TWIN)).options, ...heard(follow && s.controls !== null ? s.channel : channelsOf(island, rec)) });
    twin.age = (island.tick + 1 - s.rec.bornTick) / TICKS_PER_SECOND;
    s.tick = island.tick + 1;
    if (res.broken || twin.id !== s.id || twin.destroyed || (!follow && (twin.hold !== null || res.spawned.length > 0))) s.ok = false;
    else if (res.spawned.length > 0) {
      // A SEPARATION THE REPLICA MAKES BY ITSELF (a stage sequence on its timer): the server's step made the same one,
      // and each piece is followed as the replica has it: made inside the parent's step and stepped once in this tick.
      s.own = res.records ?? null;
      s.parts = twin.parts.length;
      for (const piece of res.spawned) {
        const child = island.byVesselId.get(piece.id);
        if (!child || child.removed || island.shadows.has(child)) continue;
        const t = shadowOf(island, child, piece, island.tick, rec);
        const pieceEnv = envAt(island, t.rec, ut0);
        if (island.tick % SUN_SAMPLE_TICKS === 0) refreshSun(island, t.rec, ut0);
        const r2 = stepVessel(piece, pieceEnv, controlsOf(island, child), dt, { mode: 'predict', records: true, rest: island.deps.rules.support, ...lone(island, t.rec, meetAll(island, t.rec, pieceEnv, TWIN)).options, ...heard(channelsOf(island, child)) });
        piece.age = 1 / TICKS_PER_SECOND;
        t.tick = island.tick + 1;
        if (r2.spawned.length > 0 || piece.id !== t.id || piece.destroyed || piece.hold !== null) t.ok = false;
      }
    } else if (!follow && twin.parts.length !== s.parts) s.ok = false;
  }
}

/** The impulse a replica's blast gives a vessel it holds (the rule of `blast`, on the replica's copy), or null when it does not reach it. */
function blastOn(island: IslandImpl, v: Vessel, ev: Extract<SimEvent, { type: 'explosion' }>): Vec3 | null {
  const impulse = (ev.energy / EXPLOSION_ENERGY_PER_KG) * island.deps.rules.contact.explosionImpulsePerKg;
  if (!(v.mp.mass > 0)) computeMassProps(v);
  if (!(v.mp.mass > 0)) return null;
  const area = presentedArea(v);
  const com = v3.add(v.r, quat.rotate(v.q, v.mp.com));
  const d = v3.sub(com, ev.posRoot);
  const l = v3.len(d);
  const dist = Math.max(l, Math.sqrt(area / Math.PI));
  const push = Math.min((impulse * area) / (4 * Math.PI * dist * dist), EXPLOSION_MAX_DELTA_V * v.mp.mass);
  if (push < island.tuning.explosionReachMinDeltaV * v.mp.mass) return null;
  const dir = l > 1e-6 ? v3.scale(d, 1 / l) : quat.rotate(v.q, { x: 0, y: 1, z: 0 });
  return v3.scale(dir, push);
}

/**
 * THE SHADOWS TAKE THE STEP'S OPERATIONS AS A REPLICA DOES (`following`). A replica steps its members alone to the new tick and then applies the operations
 * stamped with it in the order of the report: a `split` it did not make
 * itself cuts its copy of the member, a `destroy` destroys the parts of its copy and its blast pushes the other
 * members it holds. The same is done here on the twins, with the vessel code's own functions from the twin's
 * own state, exactly as `applyIslandOp` does it on a replica: the pieces a twin is cut into are what the replica
 * holds of the server's pieces of the same ids, and each is followed from its birth. So a piece born of a break
 * whose state the server's contact, its ground or a blast then changed is told by the leaves in which it differs
 * (`encodeStateOutcome`, with its proof), not whole.
 *
 * WHAT STAYS UNKNOWN, AND IS TOLD WHOLE: a piece cut from a member that was not followed when it broke (no
 * threshold watch and no contact before the step that broke it: the replica cut its piece from a state held at
 * its limits which the island has no copy of); a member that an explosion of such a member pushed; a piece
 * whose twin does not come out with the stated ids or parts; every member of an operation that is neither a
 * `split` nor a `destroy` (a capture, a release, a hard dock: the vessel's ports and structure change).
 */
export function followOps(island: IslandImpl, from: number): void {
  const ops = island.report.ops;
  const byId = new Map<string, Shadow>();
  for (const s of island.shadows.values()) if (s.ok) byId.set(s.rec.vessel.id, s);
  const born: { s: Shadow; id: string }[] = [];
  const cut = (piece: Vessel, parent: Shadow, source: Rec | null): void => {
    // (As `adopt` on a replica: born at the tick it stands at, with the sun sample of the vessel it left. Its structure
    // is made here, a cache that changes no byte: the state ordered like it, `Vessel.carried`, is the piece's from its first
    // step, as on a replica.)
    structureOf(piece);
    const twin = newRec(island, piece, { bornTick: island.tick });
    twin.env.sunDir = piece.sun.dir;
    twin.env.sunVisibility = piece.sun.visibility;
    const t: Shadow = { rec: twin, parts: piece.parts.length, id: piece.id, reference: parent.reference, bodyId: parent.bodyId, ok: true, tick: island.tick, touch: false, own: null, from: source, controls: null, channel: null, seat: null, until: island.tick + island.followTicks };
    t.moved = true;
    byId.set(piece.id, t);
    born.push({ s: t, id: piece.id });
  };
  for (let k = from; k < ops.length && byId.size > 0; k++) {
    const op = ops[k]!;
    const b = op.body;
    if (op.tick !== island.tick || b.op === 'outcome') continue;
    const s = byId.get(op.vesselId);
    const source = island.opSource.get(op) ?? null;
    if (b.op !== 'split' && b.op !== 'destroy') {
      if (s) s.ok = false;
      continue;
    }
    if (!s || !s.ok) {
      // An explosion of a member the island does not follow: how a replica's copy of it pushed the others is not known.
      if (b.op === 'destroy' && source !== null) for (const other of island.pushedBy.get(source) ?? []) voidShadow(island, other);
      continue;
    }
    const twin = s.rec.vessel;
    try {
      if (b.op === 'split') {
        // The replica's own copy (a separation on its timer, made by its own step: `applyReported` does not make it again).
        if (s.own !== null && s.own.some((r) => r.op === 'split' && r.vesselId === op.vesselId && sameNumbers(r.cut, b.cutJoints) && sameStrings(r.newVesselIds, b.newVesselIds))) continue;
        for (const i of b.cutJoints) if (!(i >= 0 && i < twin.parts.length) || twin.parts[i]!.parent < 0) throw new TwinRefusal('joint');
        const ctx: StepContext = { ut: island.ut, env: envAt(island, s.rec, island.ut), instant: false, events: [], spawned: [] };
        const created = separateVessel(twin, b.cutJoints, [], ctx);
        // (The pieces' ids are the vessel package's, as on the server; where the server's guard named one anew, as it did.)
        if (!takeIssuedIds(created, b.newVesselIds)) throw new TwinRefusal('ids');
        for (const piece of created) cut(piece, s, source);
        structureOf(twin);
      } else {
        for (const i of b.parts) if (!(i >= 0 && i < twin.parts.length)) throw new TwinRefusal('part');
        const ctx: StepContext = { ut: island.ut, env: envAt(island, s.rec, island.ut), instant: false, events: [], spawned: [] };
        destroyParts(twin, b.parts, b.cause, ctx);
        // (The ids of the pieces as the server issued them, where the step's record of the operation states them.)
        const stated = island.opBorn.get(op);
        if (stated !== undefined && !takeIssuedIds(ctx.spawned, stated)) throw new TwinRefusal('ids');
        for (const piece of ctx.spawned) cut(piece, s, source);
        // The replica's blast, from the state its copy was destroyed in: on every other vessel it holds.
        for (const ev of ctx.events) {
          if (ev.type !== 'explosion') continue;
          for (const t of byId.values()) {
            const v = t.rec.vessel;
            if (t === s || !t.ok || v.hold !== null || v.destroyed || v.parts.length === 0 || ctx.spawned.includes(v)) continue;
            const j = blastOn(island, v, ev);
            if (j === null) continue;
            applyImpulse(v, j.x, j.y, j.z);
            t.moved = true;
          }
          // A member the replica holds to the bit (not followed, nothing due) that ITS blast reaches where the server's did
          // not: it is followed from here, and told.
          for (const other of island.recs.slice()) {
            const v = other.vessel;
            if (other === source || other.removed || island.shadows.has(other) || island.outcomes.has(other) || byId.has(v.id) || v.hold !== null || v.destroyed || v.parts.length === 0) continue;
            fresh(island, other);
            if (blastOn(island, v, ev) === null) continue;
            const t = shadowFrom(island, other, encodeMember(island, other));
            const j = blastOn(island, t.rec.vessel, ev)!;
            applyImpulse(t.rec.vessel, j.x, j.y, j.z);
            t.moved = true;
            byId.set(v.id, t);
            island.outcomes.set(other, []);
          }
        }
        if (twin.destroyed || twin.parts.length === 0) {
          s.ok = false;
          byId.delete(op.vesselId);
        } else structureOf(twin);
      }
      s.parts = twin.parts.length;
      s.moved = true;
    } catch (e) {
      // The twin does not take the operation as the server's member did (its joint, its part or the ids the server issued
      // are not the twin's: `TwinRefusal`): what a replica made of it is not known, nor of what it pushed. ANY OTHER
      // EXCEPTION is a fault of the vessel code and is not taken for that.
      if (!(e instanceof TwinRefusal)) throw e;
      s.ok = false;
      if (source !== null) for (const other of island.pushedBy.get(source) ?? []) voidShadow(island, other);
    }
  }
  // Each piece a twin was cut into is what a replica holds of the member of that id, when the island has one of the same parts.
  for (const { s, id } of born) {
    const rec = island.byVesselId.get(id);
    if (s.ok && s.rec.vessel.id === id && rec && !rec.removed && !island.shadows.has(rec) && rec.vessel.parts.length === s.rec.vessel.parts.length) {
      s.parts = s.rec.vessel.parts.length;
      island.shadows.set(rec, s);
    }
  }
  // A member that left inside the step was followed to here for what its end did to the others.
  for (const [rec, s] of island.shadows) {
    if (rec.removed) island.shadows.delete(rec);
    else if (s.ok && (s.rec.vessel.parts.length !== rec.vessel.parts.length || s.rec.vessel.id !== rec.vessel.id)) s.ok = false;
  }
  island.opSource.clear();
  island.opBorn.clear();
  island.pushedBy.clear();
}

/** What a replica holds of a member is no longer known, nor of any member whose twin was cut from its twin: each is told whole next. */
export function voidShadow(island: IslandImpl, rec: Rec): void {
  const s = island.shadows.get(rec);
  if (s) s.ok = false;
  const lost = new Set<Rec>([rec]);
  for (let grew = true; grew; ) {
    grew = false;
    for (const [r, t] of island.shadows) {
      if (!t.ok || t.from === null || !lost.has(t.from)) continue;
      t.ok = false;
      lost.add(r);
      grew = true;
    }
  }
}

/** Every shadow is void (an operation, a command or a seat changed a member otherwise than its own step does): the members in contact are told whole at the next control tick. */
export function voidShadows(island: IslandImpl): void {
  for (const s of island.shadows.values()) s.ok = false;
}

/**
 * A command executed on a member's twin as a replica executes it on its copy (`command`): a switch of the vessel;
 * a stage or an abort, whose pieces are what the replica holds of the member's pieces of the same ids. False:
 * the twin did not take it as the member did (or it is another command): the replica's copy is not known.
 */
export function commandOnTwin(island: IslandImpl, rec: Rec, s: Shadow, c: SeatCommand, craftId: string | null): boolean {
  const twin = s.rec.vessel;
  switch (c.kind) {
    case 'stage':
    case 'abort': {
      const env = envAt(island, s.rec, island.ut);
      // (Her craft's stack, as on the member: `command`.)
      const craft = craftId === null ? twin.helm.craft : twin.crafts.findIndex((x) => x.craftId === craftId);
      if (craft < 0) return false;
      const res = c.kind === 'stage' ? fireNextStage(twin, env, craft) : abortVessel(twin, env, craft);
      if (!res.ok || twin.id !== rec.vessel.id) return false;
      for (const piece of res.spawned) {
        const child = island.byVesselId.get(piece.id);
        if (!child || island.shadows.has(child)) return false;
        shadowOf(island, child, piece, island.tick, rec);
      }
      structureOf(twin);
      s.parts = twin.parts.length;
      return twin.parts.length === rec.vessel.parts.length;
    }
    case 'sas':
      setSasEnabled(twin, c.on);
      return true;
    case 'sasMode':
      setSasMode(twin, c.mode);
      return true;
    case 'rcs':
      setRcsEnabled(twin, c.on);
      return true;
    case 'lights': {
      const craft = craftId === null ? twin.helm.craft : twin.crafts.findIndex((x) => x.craftId === craftId);
      if (craft < 0) return false;
      toggleLights(twin, craft);
      return true;
    }
    case 'fineControl':
      setFineControl(twin, c.on);
      return true;
    default:
      return false;
  }
}

/** What an input other than the levers leaves of what is known of the replicas' copies, where the island follows the break-ups (`following`); `target`: its address (`addressOf`). */
export function inputVoids(island: IslandImpl, input: IslandInput, target: Rec | null): void {
  switch (input.kind) {
    case 'rate':
    case 'mergeAt':
    case 'reservation':
    case 'protect':
    case 'add':
    case 'act':
    case 'settle':
    case 'clearing':
    case 'jump':
      // Nothing of another member's vessel, and of its own nothing a replica is not given the same way (an act is seen to where it is executed).
      return;
    case 'flow':
    case 'station':
    case 'exit':
    case 'helm':
    case 'timer':
    case 'remove': {
      // Who steers the member, or that it is here: how a replica learns it is the host's. (A seat's member is its address.)
      if (target) voidShadow(island, target);
      return;
    }
    default:
      voidShadows(island);
  }
}

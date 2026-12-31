/**
 * WHAT A COLLISION, A BROKEN JOINT AND AN EXPLOSION DO TO THE MEMBERS.
 */
import type { SimEvent } from '@/core/contracts/sim';
import { quat } from '@/core/math/quat';
import { G0 } from '@/core/math/scalar';
import { v3 } from '@/core/math/vec3';
import { TICKS_PER_SECOND, utOfTick } from '../clock';
import { type CollisionPlan, planCollision } from '../contact/damage';
import type { PairImpacts } from '../contact/pass';
import { blastTime, destroyParts, EXPLOSION_ENERGY_PER_KG, EXPLOSION_MAX_DELTA_V, loseCrewToBlow, presentedArea } from '../dynamics/failure';
import { holdHere } from '../support/hold';
import { isControllable, settleStored, type StepResult, type Vessel } from '../vessel';
import { eventPartId, findPartOfLineage, partKeyOf } from '../vessel/ids';
import { computeMassProps } from '../vessel/massProps';
import { applyImpulse, crewAliveOf, separateVessel } from '../vessel/split';
import type { StepContext } from '../vessel/types';
import type { AppliedOp } from './api';
import { encodeMember } from './codec';
import { leaveRails } from './conics';
import { issue } from './divisions';
import type { IslandImpl } from './island';
import { adopt, afterStructureChange, byId, depart, fresh, type Rec, wake } from './members';
import { checksumOfVessel, opFromRecord } from './ops';
import { OUTCOME_ORDER } from './outcomes';
import { envAt } from './reference';
import { pushOp, reportRecords } from './report';
import { reseat } from './seats';
import { following, shadowFrom } from './twins';
import { ownersOf } from './welds';

/** A part by what does not move: another blow of the tick may have changed the list it stands in. */
interface PartName {
  craftId: string;
  instanceId: string;
}
const namesOf = (v: Vessel, parts: readonly number[]): PartName[] => parts.map((i) => ({ craftId: v.crafts[v.parts[i]!.craft]!.craftId, instanceId: v.parts[i]!.instanceId }));
const partsNamed = (v: Vessel, names: readonly PartName[]): number[] => names.map((n) => findPartOfLineage(v, n.craftId, n.instanceId)).filter((i) => i >= 0).sort((p, q) => p - q);

/** What a group's collisions leave to do once its vessels' steps are closed (`collide`). */
export interface Collided {
  /** Parts to destroy on vessels that the collisions brought into being (by index in the piece), in the order they were decided. */
  later: Map<Vessel, number[]>;
  /** What the blows do to members that were not solved with the one that struck them. */
  struck: { vessel: Vessel; destroy: PartName[]; cut: PartName[]; crew: PartName[] }[];
  /** The members of the destructive collisions. */
  whole: Rec[];
}

/**
 * A step's collector for what is made when the step is over (a collision's damage): the same lists of events,
 * new vessels and records, at the instant the step ends (the pieces' craft join at that tick, the events are
 * of it), as a replica that applies the operations at their stamp has them.
 */
function atStepEnd(ctx: StepContext, ut: number): StepContext {
  const out: StepContext = { ut, env: ctx.env, instant: false, events: ctx.events, spawned: ctx.spawned };
  if (ctx.records) out.records = ctx.records;
  return out;
}

/** A piece of a vessel that was held when a joint broke: asleep pieces wake, a piece without a closed clamp is no longer held by the clamps. */
function releaseHold(v: Vessel, held: Vessel['hold']): void {
  if (held?.kind === 'asleep') v.hold = null;
  else if (held?.kind === 'clamps') {
    const clamped = v.parts.some((p) => p.modules.some((m) => m.type === 'launchClamp' && !m.released));
    v.hold = clamped ? holdHere('clamps') : null;
    if (!clamped) v.surface = 'none';
    // (Off the clamps an antenna is out on its own: `settleStored`.)
    settleStored(v);
  }
}

/**
 * The damage of the tick's collisions (src/sim/contact/damage.ts): for every pair of the
 * group with impacts, in the island's pair order, what the rules destroy and break is made on the two vessels
 * through their own steps' collectors, so that the events, the new vessels and the operations (`destroy` with
 * the cause 'collision', `split` for broken joints) leave with the step like every other structural change.
 * Both parties get one `collision` event with the same numbers; a pair that goes on striking and breaks nothing gets one
 * an interval (`PairPass.tells`). Returns what is left to do once the pieces
 * are members: parts of cut-off pieces to destroy, fragments beyond the rules' count, the vessels whose state
 * a replica is sent whole.
 *
 * EVERY PLAN OF THE TICK IS MADE ON THE TICK'S STATE, THEN EACH VESSEL IS CHANGED ONCE. An impact names its two parts
 * by their index in the part list the pass looked at (`lists`), and so does a plan: a vessel in two pairs of one tick
 * whose list the first pair's plan had rebuilt would lose, by the second, whatever part stands at the index then. So:
 *  1. every pair's plan is made first, in the island's pair order, on the vessels as the tick left them (an
 *     impact on a part the vessel's own step has shed or destroyed since the pass looked destroys nothing:
 *     it is no longer this vessel's part);
 *  2. what the plans of ALL its pairs destroy and cut of one vessel is one list (a joint is cut when any of
 *     its pairs' accelerations breaks it and neither of its two parts is destroyed), applied ONCE, when the
 *     first pair that names the vessel is reached in the pair order (its new vessels count among that pair's
 *     fragments);
 *  3. a part is named, from the plan to its end, by WHAT DOES NOT MOVE (`applyPlan`): what a `collision` event
 *     says was destroyed IS destroyed, in whichever piece the same tick's cuts left it.
 */
export function collide(island: IslandImpl, group: Rec[], pairs: [Rec, Rec][], results: StepResult[], lists: readonly Vessel['parts'][], ut: number): Collided | null {
  interface Planned {
    a: Rec;
    b: Rec;
    idA: string;
    idB: string;
    plan: CollisionPlan;
    relSpeed: number;
    /** The fastest meeting of the tick's impacts. */
    meet: number;
    destroyed: string[];
    twoOwners: boolean;
  }
  const planned: Planned[] = [];
  const share = new Map<Rec, { k: number; destroy: Set<number>; cut: Set<number>; crew: Set<number>; done: boolean }>();
  // The parts of an impact, by their index in the vessel as it stands now (-1: no longer a part of it).
  const now = (k: number, v: Vessel, i: number): number => {
    const was = lists[k]!;
    return was[i] === v.parts[i] ? i : was[i] === undefined ? -1 : v.parts.indexOf(was[i]!);
  };
  for (const [a, b] of pairs) {
    const ia = group.indexOf(a);
    const ib = group.indexOf(b);
    if (ia < 0 || ib < 0) continue;
    const va = a.vessel;
    const vb = b.vessel;
    const hits = island.pass.take(va.id, vb.id);
    if (hits === null || hits.impacts.length === 0) continue;
    if (va.destroyed || vb.destroyed || va.parts.length === 0 || vb.parts.length === 0) continue;
    for (const im of hits.impacts) {
      im.partA = now(ia, va, im.partA);
      im.partB = now(ib, vb, im.partB);
    }
    const plan = planCollision(island.deps.rules, va, vb, hits);
    planned.push({ a, b, idA: va.id, idB: vb.id, plan, relSpeed: hits.relSpeed, meet: Math.max(...hits.impacts.map((i) => i.speed)), destroyed: plan.destroyA.map((i) => partKeyOf(va, i)).concat(plan.destroyB.map((i) => partKeyOf(vb, i))), twoOwners: ownersOf(va) !== ownersOf(vb) });
    for (const [rec, k, destroy, cut, crew] of [[a, ia, plan.destroyA, plan.cutA, plan.crewA], [b, ib, plan.destroyB, plan.cutB, plan.crewB]] as const) {
      let s = share.get(rec);
      if (!s) share.set(rec, (s = { k, destroy: new Set(), cut: new Set(), crew: new Set(), done: false }));
      for (const i of destroy) s.destroy.add(i);
      for (const i of cut) s.cut.add(i);
      for (const i of crew) s.crew.add(i);
    }
  }
  if (planned.length === 0) return null;
  const out: Collided = { later: new Map(), struck: [], whole: [] };
  for (const p of planned) {
    const made: Vessel[] = [];
    for (const rec of [p.a, p.b]) {
      const s = share.get(rec)!;
      if (s.done) continue;
      s.done = true;
      const v = rec.vessel;
      const destroy = [...s.destroy].sort((x, y) => x - y);
      const cut = [...s.cut].filter((i) => !s.destroy.has(i) && !s.destroy.has(v.parts[i]!.parent)).sort((x, y) => x - y);
      const crew = [...s.crew].filter((i) => !s.destroy.has(i)).sort((x, y) => x - y);
      applyPlan(island, v, atStepEnd(results[s.k] as StepContext, ut), destroy, cut, crew, out.later, made);
    }
    keepLargest(island, made, out);
    const told = island.pass.tells(p.idA, p.idB, island.tick, p.meet);
    if (told || p.plan.regime !== 'contact') {
      island.report.events.push({ type: 'collision', ut, vesselId: p.idA, otherVesselId: p.idB, relSpeed: p.relSpeed, partsDestroyed: p.destroyed });
      island.report.events.push({ type: 'collision', ut, vesselId: p.idB, otherVesselId: p.idA, relSpeed: p.relSpeed, partsDestroyed: p.destroyed.slice() });
    }
    if (p.plan.regime !== 'contact') {
      out.whole.push(p.a, p.b);
      // Destructive between two owners: the host commits it at once.
      if (p.twoOwners) island.report.flushNow = true;
    }
  }
  return out;
}

/** At most `maxFragmentsPerCollision` of the vessels a collision made: the heaviest stay (ties by id), the rest become effects. */
function keepLargest(island: IslandImpl, made: readonly Vessel[], out: Collided): void {
  const cap = island.deps.rules.contact.maxFragmentsPerCollision;
  for (const v of made) island.late.add(v);
  if (made.length <= cap) return;
  for (const v of made) if (v.parts.length > 0 && !(v.mp.mass > 0)) computeMassProps(v);
  const order = made.slice().sort((x, y) => y.mp.mass - x.mp.mass || byId(x.id, y.id));
  for (const v of order.slice(cap)) out.later.set(v, v.parts.map((_, i) => i));
}

/**
 * The same law for a craft that ran into what does not feel it: `by` is that, or stands for what was built. What the blow does to
 * something built is not made here; of a member of the island it destroys what it would have if the two had been solved together. `was`:
 * the parts of the craft as the impacts name them; those it has lost since are no longer its own.
 */
export function struckFixed(island: IslandImpl, rec: Rec, hits: readonly { id: string; by: Vessel; hit: PairImpacts; member?: boolean }[], was: Vessel['parts'], res: StepResult, ut: number): Collided | null {
  const v = rec.vessel;
  if (v.destroyed || v.parts.length === 0) return null;
  const destroy = new Set<number>();
  const cut = new Set<number>();
  const crew = new Set<number>();
  const out: Collided = { later: new Map(), struck: [], whole: [] };
  const told: { id: string; plan: CollisionPlan; speed: number; meet: number; names: string[]; member: boolean }[] = [];
  for (const { id, by, hit, member = false } of hits) {
    for (const im of hit.impacts) im.partA = v.parts.indexOf(was[im.partA]!);
    const plan = planCollision(island.deps.rules, v, by, hit);
    told.push({ id, plan, speed: hit.relSpeed, meet: Math.max(...hit.impacts.map((i) => i.speed)), names: [...plan.destroyA.map((i) => partKeyOf(v, i)), ...(member ? plan.destroyB.map((i) => partKeyOf(by, i)) : [])], member });
    if (member && plan.destroyB.length + plan.cutB.length + plan.crewB.length > 0) out.struck.push({ vessel: by, destroy: namesOf(by, plan.destroyB), cut: namesOf(by, plan.cutB), crew: namesOf(by, plan.crewB) });
    for (const i of plan.destroyA) destroy.add(i);
    for (const i of plan.cutA) cut.add(i);
    for (const i of plan.crewA) crew.add(i);
  }
  const vesselId = v.id;
  const made: Vessel[] = [];
  const up = (s: Set<number>): number[] => [...s].sort((x, y) => x - y);
  applyPlan(island, v, atStepEnd(res as StepContext, ut), up(destroy), up(cut).filter((i) => !destroy.has(i) && !destroy.has(v.parts[i]!.parent)), up(crew).filter((i) => !destroy.has(i)), out.later, made);
  keepLargest(island, made, out);
  for (const t of told) {
    const broke = destroy.size + cut.size + crew.size > 0;
    if (broke) out.whole[0] = rec;
    if (!island.pass.tells(vesselId, t.id, island.tick, t.meet) && !broke) continue;
    island.report.events.push({ type: 'collision', ut, vesselId, otherVesselId: t.id, relSpeed: t.speed, partsDestroyed: t.names });
    if (t.member) island.report.events.push({ type: 'collision', ut, vesselId: t.id, otherVesselId: vesselId, relSpeed: t.speed, partsDestroyed: t.names.slice() });
  }
  return out;
}

/**
 * Break the joints and destroy the parts the tick's collision plans name on one vessel, inside its step. Parts
 * that left with a cut-off piece are destroyed when the piece is a member (`later`). A PART IS NAMED BY WHAT
 * DOES NOT MOVE: its instance id and the craft it was of before the cut (`findPartOfLineage`) - the piece that
 * takes it away is a new craft, and its part KEY there is another (by the key the part was looked for and
 * not found, and flew on whole in the piece while both players were told it was destroyed).
 */
function applyPlan(island: IslandImpl, v: Vessel, ctx: StepContext, destroy: readonly number[], cut: readonly number[], crew: readonly number[], later: Map<Vessel, number[]>, made: Vessel[]): void {
  if (crew.length > 0) takeCrews(v, crew, ctx.ut, ctx.events);
  if (destroy.length === 0 && cut.length === 0) return;
  const before = ctx.spawned.length;
  const names = namesOf(v, destroy);
  const on = (x: Vessel): number[] => partsNamed(x, names);
  let pieces: Vessel[] = [];
  if (cut.length > 0) {
    const held = v.hold;
    for (const i of cut) ctx.events.push({ type: 'jointBroken', ut: ctx.ut, vesselId: v.id, partId: eventPartId(v, v.parts[i]!) });
    pieces = separateVessel(v, cut, [], ctx);
    for (const x of [v, ...pieces]) releaseHold(x, held);
  }
  if (names.length > 0) {
    // (The pieces first: destroying parts of the vessel may make more of them, which hold none of the named parts.)
    for (const piece of pieces) {
      const there = on(piece);
      if (there.length > 0) later.set(piece, there);
    }
    const own = on(v);
    if (own.length > 0) destroyParts(v, own, 'collision', ctx);
  }
  for (let k = before; k < ctx.spawned.length; k++) made.push(ctx.spawned[k]!);
}

/** The crews a blow takes (the plan's `crewA` / `crewB`: the crew's rule 3), on the vessel as the plan saw it. */
function takeCrews(v: Vessel, crew: readonly number[], ut: number, events: SimEvent[]): void {
  for (const i of crew) for (const m of v.parts[i]!.modules) if (m.type === 'command' && m.crew > 0) m.crewAlive = false;
  v.crewAlive = crewAliveOf(v.parts);
  // (The structure names the seats the load is felt in: the living crews'.)
  v.struct = null;
  events.push({ type: 'crewLost', ut, vesselId: v.id, cause: 'Collision' });
}

/** What a blow does to a member whose own step is over. */
function strike(island: IslandImpl, rec: Rec, s: Collided['struck'][number]): void {
  const v = rec.vessel;
  const [crew, cut] = [partsNamed(v, s.crew), partsNamed(v, s.cut).filter((i) => v.parts[i]!.parent >= 0)];
  if (crew.length > 0) {
    takeCrews(v, crew, utOfTick(island.tick + 1), island.report.events);
    rec.controllable = isControllable(v);
    if (island.recordOps && !island.outcomes.has(rec)) island.outcomes.set(rec, []);
  }
  const all = [rec, ...(cut.length > 0 ? breakJoints(island, rec, cut, true) : [])];
  for (const r of all) {
    const there = partsNamed(r.vessel, s.destroy);
    if (there.length > 0 && !r.removed) destroyMember(island, r, there);
  }
}

export function afterCollisions(island: IslandImpl, c: Collided): void {
  for (const s of c.struck) {
    const rec = island.byVesselId.get(s.vessel.id);
    if (rec && !rec.removed && rec.vessel === s.vessel) strike(island, rec, s);
  }
  for (const [vessel, parts] of c.later) {
    const rec = island.byVesselId.get(vessel.id);
    if (rec && !rec.removed && rec.vessel === vessel) destroyMember(island, rec, parts);
  }
  // Both vessels of a destructive collision are sent whole at the control tick: a replica that held them at their limits has their states from there.
  if (island.recordOps) for (const rec of c.whole) if (!rec.removed && !island.outcomes.has(rec)) island.outcomes.set(rec, []);
}

/** Destroy parts of a member inside the step under way (cause 'collision'): events, pieces, the operation stamped with the step's end. */
function destroyMember(island: IslandImpl, rec: Rec, parts: readonly number[]): void {
  const v = rec.vessel;
  const ctx: StepContext = { ut: utOfTick(island.tick + 1), env: envAt(island, rec, island.ut), instant: false, events: [], spawned: [] };
  if (island.recordOps) ctx.records = [];
  const idBefore = v.id;
  destroyParts(v, parts, 'collision', ctx);
  issue(island, rec, idBefore, ctx.spawned, ctx.events, ctx.records);
  for (const e of ctx.events) island.report.events.push(e);
  if (ctx.records) reportRecords(island, rec, ctx.records);
  const pieces: Rec[] = [];
  for (const s of ctx.spawned) {
    // (Made when the step was over: at the new tick, not stepped in this one.)
    const child = adopt(island, s, rec);
    child.bornTick = island.tick + 1;
    if (island.recordOps && !island.outcomes.has(child)) island.outcomes.set(child, []);
    pieces.push(child);
  }
  // A seat goes with its craft (`reseat`), before a vessel that is gone departs.
  if (pieces.length > 0 && island.seats.size > 0) reseat(island, rec, pieces, null);
  queueBlast(island, rec, ctx.events, ctx.spawned);
  if (v.destroyed || v.parts.length === 0) depart(island, rec, 'impact', utOfTick(island.tick + 1));
  else {
    afterStructureChange(island, rec);
    if (island.recordOps && !island.outcomes.has(rec)) island.outcomes.set(rec, ['partDestroyed']);
  }
}

/**
 * Break joints of a member outside its own step (a blast from another vessel): the pieces become members,
 * the operation is the island's (`split`), stamped with the end of the step under way, or with the tick
 * when no step is. Returns the pieces.
 */
function breakJoints(island: IslandImpl, rec: Rec, cut: readonly number[], inStep: boolean): Rec[] {
  const v = rec.vessel;
  const ctx: StepContext = { ut: inStep ? utOfTick(island.tick + 1) : island.ut, env: envAt(island, rec, island.ut), instant: false, events: [], spawned: [] };
  if (island.recordOps) ctx.records = [];
  const held = v.hold;
  for (const i of cut) ctx.events.push({ type: 'jointBroken', ut: ctx.ut, vesselId: v.id, partId: eventPartId(v, v.parts[i]!) });
  const idBefore = v.id;
  const pieces = separateVessel(v, cut, [], ctx);
  issue(island, rec, idBefore, pieces, ctx.events, ctx.records);
  for (const x of [v, ...pieces]) releaseHold(x, held);
  for (const e of ctx.events) island.report.events.push(e);
  if (ctx.records) {
    for (const r of ctx.records) {
      const applied: AppliedOp = { tick: inStep ? island.tick + 1 : island.tick, vesselId: r.vesselId, body: opFromRecord(r, rec.slot), checksum: checksumOfVessel(v) };
      pushOp(island, applied);
      if (inStep && following(island)) island.opSource.set(applied, rec);
    }
  }
  const whole = inStep && island.recordOps;
  const adopted: Rec[] = [];
  for (const s of ctx.spawned) {
    const child = adopt(island, s, rec);
    // (The blasts of a step are made when every member has been stepped: the pieces are of the new tick.)
    if (inStep) child.bornTick = island.tick + 1;
    if (whole && !island.outcomes.has(child)) island.outcomes.set(child, []);
    adopted.push(child);
  }
  // A seat goes with its craft (`reseat`).
  if (adopted.length > 0 && island.seats.size > 0) reseat(island, rec, adopted, null);
  afterStructureChange(island, rec);
  if (whole) island.outcomes.set(rec, OUTCOME_ORDER.filter((o) => o === 'jointBroken' || (island.outcomes.get(rec) ?? []).includes(o)));
  return adopted;
}

export function queueBlast(island: IslandImpl, source: Rec, events: readonly SimEvent[], pieces: readonly Vessel[]): void {
  if (island.mode !== 'authoritative') return;
  const explosions = events.filter((e) => e.type === 'explosion');
  if (explosions.length > 0) island.blasts.push({ source, events: explosions, pieces: pieces.slice() });
}

/**
 * An explosion reaches the other vessels of the island:
 * each `explosion` event among `events` (made by `source`'s parts; the pieces of `source` were pushed
 * where the parts were destroyed) gives every other free member the share of its impulse that the member's
 * presented area cuts out of the sphere at its distance, capped like a piece's, when that changes its
 * velocity by at least the reach threshold. Members in slot order; a member on a conic leaves it. The
 * velocity change, taken over the time the blast takes to push the whole member (`blastTime`), is an acceleration: every
 * joint of the member that is weaker breaks (the rule of a collision's joints). The blasts of a step are made when every member has been
 * stepped (`queueBlast`): on states of the new tick, in the order their explosions happened.
 *
 * WHO MAKES IT. The authoritative island: for the explosions of a step when the step is over; for those of an
 * applied `destroy` (a destruct) at once. A REPLICA: when it applies a `destroy` it was sent, from the state it
 * applies it to. That is the state the server's blast acted on (a step's operations are stamped with the
 * tick the step ended at, and the server's blast is made on the states of that tick), so the push is the
 * same and the replica has it at the stamp, not three ticks later. Where it is not the same (two explosions
 * in one step: the server's first blast meets the pieces of the second break-up, the replica's the vessel
 * still whole; a member the replica held elsewhere) the members a step's blast moved are sent whole at the
 * control tick like every member with a threshold outcome. Whether a JOINT breaks is the authoritative
 * island's to say: its `split` follows the `destroy` in the report, and a replica takes it from there.
 */
export function blast(island: IslandImpl, source: Rec, events: readonly SimEvent[], pieces: readonly Vessel[], inStep: boolean): void {
  if (inStep && island.mode !== 'authoritative') return;
  for (const ev of events) {
    if (ev.type !== 'explosion') continue;
    const impulse = (ev.energy / EXPLOSION_ENERGY_PER_KG) * island.deps.rules.contact.explosionImpulsePerKg;
    for (const other of island.recs.slice()) {
      const v = other.vessel;
      if (other === source || other.removed || v.hold !== null || v.destroyed || v.parts.length === 0 || pieces.includes(v)) continue;
      fresh(island, other);
      if (!(v.mp.mass > 0)) computeMassProps(v);
      if (!(v.mp.mass > 0)) continue;
      const area = presentedArea(v);
      const com = v3.add(v.r, quat.rotate(v.q, v.mp.com));
      const d = v3.sub(com, ev.posRoot);
      const l = v3.len(d);
      const dist = Math.max(l, Math.sqrt(area / Math.PI));
      const push = Math.min((impulse * area) / (4 * Math.PI * dist * dist), EXPLOSION_MAX_DELTA_V * v.mp.mass);
      if (push < island.tuning.explosionReachMinDeltaV * v.mp.mass) continue;
      const dir = l > 1e-6 ? v3.scale(d, 1 / l) : quat.rotate(v.q, { x: 0, y: 1, z: 0 });
      if (inStep && following(island)) {
        // WHAT A REPLICA HOLDS OF A MEMBER A BLAST REACHES is the member as it stands here, at the end of its step and
        // before the push (nothing was due of it): its twin takes the replica's own blast when the step's operations
        // are followed (`followOps`), where the source is followed too.
        let list = island.pushedBy.get(source);
        if (!list) island.pushedBy.set(source, (list = []));
        list.push(other);
        if (!island.shadows.has(other) && !island.outcomes.has(other) && island.shadows.get(source)?.ok === true) {
          const s = shadowFrom(island, other, encodeMember(island, other));
          s.tick = island.tick + 1;
          s.moved = true;
          s.rec.vessel.age = (island.tick + 1 - other.bornTick) / TICKS_PER_SECOND;
        }
      }
      wake(island, other);
      if (other.mode === 'rails') leaveRails(island, other);
      other.coastTime = 0;
      applyImpulse(v, dir.x * push, dir.y * push, dir.z * push);
      // The push is a blow to its crew (the crew's rule 3, src/sim/dynamics/failure.ts): made wherever the push is, as the
      // push is - a pure function of the state it acts on.
      if (loseCrewToBlow(v, push / v.mp.mass, 'Impact', ev.ut, island.report.events)) other.controllable = isControllable(v);
      island.report.replan.push(v.id);
      if (inStep && island.recordOps && !island.outcomes.has(other)) island.outcomes.set(other, []);
      if (island.mode !== 'authoritative') continue;
      const g = push / v.mp.mass / blastTime(dist) / G0;
      const cut: number[] = [];
      for (let i = 0; i < v.parts.length; i++) if (v.parts[i]!.parent >= 0 && g > v.parts[i]!.def.joint.maxAccelG) cut.push(i);
      if (cut.length > 0) breakJoints(island, other, cut, inStep);
    }
  }
}

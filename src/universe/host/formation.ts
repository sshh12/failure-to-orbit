/** The look at a control tick: the report, the reservations, who joins an island and who leaves it. */
import { CONTROL_TICK_STEPS } from '@/core/contracts/sim';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { FarSet, isDebris, type Island, type IslandInput, type IslandMember } from '@/sim/island';
import { anyEngineBurning } from '@/sim/modules/engine';
import { holdOn, landed } from '@/sim/support/hold';
import { anyPending, structureOf, type Vessel } from '@/sim/vessel';
import type { HostImpl } from '../host';
import type { VesselReport } from '../islands';
import { isCraft } from '../kinds';
import { DIRECTORY_ACCOUNT, TPS } from '../records';
import { absorb } from './absorb';
import { onClock } from './advance';
import { byId, type HostedIsland, inIdOrder } from './api';
import { drain } from './effects';
import { epochOf, giveInput, writeRow } from './journal';
import { admitStrangers, putNear, restingBy } from './neighbours';
import { keepRange } from './range';
import { canBeFlown, carriersOf, inAir, rowRadius, rowState } from './states';
import { touch } from './store';
import { reconcile } from './transfers';
import { besideWalkers } from './walkers';
import { farSetOf, inOrder, protects, reportFar } from './world';

/** Control-tick cadence: the report, the reservations, formation, the Reduced pieces of the clock, the range. */
export function upkeep(host: HostImpl, h: HostedIsland): void {
  const before = h.upkeepTick;
  h.upkeepTick = h.island.tick;
  touch(host, h);
  onClock(host, h);
  // On its way to the tick the directory holds it at (a jump it could not make on rails: `landJump`): it reports
  // and forms when it stands there, not before.
  if ((host.u.islands.get(h.id)?.tick ?? h.island.tick) > h.island.tick) {
    putNear(host, h);
    return;
  }
  reportIsland(host, h);
  drain(host);
  if (!host.islands.has(h.id)) return;
  reconcile(host, h);
  protectMembers(host, h);
  reserveCopies(host, h, host.u.islands.get(h.id)?.heldFor.has('reservation') ?? false);
  formAbout(host, h);
  reportFar(host, h.clockId, h.island.tick);
  if (host.padDuties && host.islands.has(h.id)) keepRange(host, h, before);
  expireFragments(host, h);
  // The expiry sweep when it is due (its budgets are the directory's; nothing else calls it here).
  host.u.sweepIfDue();
  drain(host);
  farSetOf(host, h.clockId).compact();
  if (host.islands.get(h.id) === h) putNear(host, h);
}

/**
 * THE EXECUTOR'S OWN LOOK (`upkeep`) IS DUE WHERE FORMATION HAS NOT LOOKED SINCE THE LAST CONTROL TICK THE ISLAND STOOD AT OR
 * PASSED: an island it has never looked at (opened, arrived by value, restored), and one that came past a control tick by a road
 * that does not look (`afterAdvance` looks when an advance lands on one, on a rails landing and at a pending merge tick). One
 * report per island per control tick.
 * AN ISLAND THAT IS NOT BEING INTEGRATED IS LOOKED AT WHERE IT STANDS BEFORE IT RESTS OR GOES ON RAILS: what stopped its stepping
 * may have changed who is in it (the directory took its pilot's craft out between two control ticks and left a piece that formation
 * lets go: the island must be closed there, and what was queued for its pilot told dropped), and an island that rests is one the
 * directory holds where it stands.
 */
export function lookDue(h: HostedIsland): boolean {
  const tick = h.island.tick;
  if (h.upkeepTick === tick) return false;
  if (!h.island.mustIntegrate()) return true;
  return h.upkeepTick < tick - (tick % CONTROL_TICK_STEPS);
}

/** Tell the directory where the island stands (its members that are not Armed: an Armed member is on the conic its row holds). */
export function reportIsland(host: HostImpl, h: HostedIsland): boolean {
  const rec = host.u.islands.get(h.id);
  if (!rec) return false;
  const island = h.island;
  const reports: VesselReport[] = [];
  // (By vessel id: the order of a record's set is the order things happened in, which a restored directory does not have.)
  for (const id of inIdOrder(rec.vessels)) {
    const replan = h.replan.has(id);
    if (!replan && island.tierOf(id) === 'armed') continue;
    const m = island.member(id);
    if (m) reports.push(reportOf(host, island, m, replan));
  }
  if (h.replan.size > 0) h.replan.clear();
  touch(host, h);
  let ok = host.u.holder.report(h.id, rec.epoch, island.tick, reports, island.thresholdWatch());
  if (!ok && rec.heldFor.has('reservation')) {
    // U4: it holds at its tick until the reservation is answered; in process the answer is immediate.
    reserveCopies(host, h, true);
    ok = host.u.holder.report(h.id, rec.epoch, island.tick, reports, island.thresholdWatch());
  }
  return ok;
}

/** What the directory is told of a member at the island's tick. */
export function reportOf(host: HostImpl, island: Island, m: IslandMember, replan: boolean): VesselReport {
  const v = m.vessel;
  const s = island.stateOf(v.id)!;
  const state = rowState(host, v, island.bodyId, s.r, s.v, island.tick, carriersOf(host, island, v));
  const free = !landed(v);
  // Not coasting: something of its own acts on it (a stage sequence, an engine), or the air does.
  const integrated = anyPending(v) || anyEngineBurning(v) || (free && inAir(host, island.bodyId, state.r, island.ut));
  // (What integrates it, by the island's own names: nothing, or only who is near, or a run that was asked for.)
  const cause = island.integrationCause(v.id);
  const coasts = !integrated && (cause === null || cause === 'margin' || cause === 'entry');
  return { vesselId: v.id, bodyId: island.bodyId, landed: state.landed, r: state.r, v: state.v, integrated, inContact: free && v.contact.anyContact, softCapture: island.captures.some((c) => c.a === v.id || c.b === v.id), replan, radius: rowRadius(v), massKg: v.mp.mass, foot: state.foot, still: host.cadence !== null && m.mode !== 'integrated', coasts };
}

/**
 * U4 RESERVE: before a copy may leave the Armed tier (a member is inside its armed margin: the island's own test, at control ticks)
 * the island asks for the vessel's reservation. `all`: the directory holds the island for one: every copy without a grant is asked
 * for.
 */
export function reserveCopies(host: HostImpl, h: HostedIsland, all: boolean): void {
  const rec = host.u.islands.get(h.id);
  if (!rec) return;
  for (const copy of [...rec.copies.values()].sort((a, b) => (a.vesselId < b.vesselId ? -1 : a.vesselId > b.vesselId ? 1 : 0))) {
    if (copy.reservation === 'granted') continue;
    if (!all && h.island.integrationCause(copy.vesselId) !== 'margin') continue;
    host.u.beginReservation(h.id, copy.vesselId);
    host.u.holder.reserve(h.id, rec.epoch, copy.vesselId);
    drain(host);
  }
}

/**
 * WHAT THE HOST KEEPS APART FROM EVERY WELD. The island's `protect` input sets the member's flag, which is island state. What the
 * island cannot read off a member and the host can: a vessel some pilot targets or sits in, or that the host's own hook names
 * (`protects`). At the look, for every member that is a piece of debris (one craft that came off another, without command
 * authority: the only kind a weld takes), the flag is set where it is wanted and taken back where it is not, by one journaled input
 * each, in vessel-id order.
 */
export function protectMembers(host: HostImpl, h: HostedIsland): void {
  const island = h.island;
  const changes: { vesselId: string; on: boolean }[] = [];
  for (const m of island.members) {
    const v = m.vessel;
    const piece = v.crafts.length === 1 && v.crafts[0]!.parent !== null && isDebris(v);
    if (!piece && !m.protected) continue;
    // (`protects`: the host's hook, or any pilot that targets or sits in it; asked only of a piece.)
    const want = piece && protects(host, v);
    if (want !== m.protected) changes.push({ vesselId: v.id, on: want });
  }
  // THE ISLAND'S PROTECTION CAP (contact's 0563925c: at most `contactPairBudget`
  // pieces protected at once, a `protect` beyond it refused): a refused protection is not asked again - and not
  // journaled again - every look, but once more when a place frees (the island protects fewer than when it refused).
  // Transient: a restored host asks once again.
  const protectedNow = island.members.filter((m) => m.protected).length;
  if (h.protectRefused && protectedNow < h.protectRefused.protectedCount) h.protectRefused = undefined;
  const asked = changes.filter((c) => !(c.on && h.protectRefused?.ids.has(c.vesselId)));
  if (asked.length === 0) return;
  for (const c of asked.sort((a, b) => byId(a.vesselId, b.vesselId))) {
    const input: IslandInput = { tick: island.tick, accountId: DIRECTORY_ACCOUNT, seq: host.u.nextInputSeq(h.id) ?? 0, kind: 'protect', vesselId: c.vesselId, on: c.on };
    const receipt = giveInput(host, h, input);
    if (receipt.report) absorb(host, h, receipt.report);
    if (c.on && island.member(c.vesselId)?.protected !== true) {
      h.protectRefused ??= { ids: new Set(), protectedCount: 0 };
      h.protectRefused.ids.add(c.vesselId);
      h.protectRefused.protectedCount = island.members.filter((m) => m.protected).length;
    }
  }
  touch(host, h);
}

/** Formation about an island (the module comment). */
export function formAbout(host: HostImpl, h: HostedIsland): void {
  const island = h.island;
  const u = host.u;
  const rec = u.islands.get(h.id);
  if (!rec) return;
  const far = farSetOf(host, h.clockId);
  const members = island.members;
  let changed = false;
  if (members.length > 1 || !members[0]?.attended) {
    const keep = new Set<string>();
    const groups: Set<string>[] = [];
    for (const m of members) {
      if (!m.attended || keep.has(m.vessel.id)) continue;
      const group = new Set(island.linkedTo(m.vessel.id));
      groups.push(group);
      for (const id of group) keep.add(id);
    }
    // Attended vessels that have parted from each other: the island splits, ON THE SAME CLOCK. The group of the anchor stays; every
    // other group is an island of its own from this tick.
    if (groups.length > 1) {
      const anchor = island.anchorId;
      for (const group of groups) {
        if (anchor !== null && group.has(anchor)) continue;
        if (u.holder.split(h.id, [...group].filter((id) => rec.vessels.has(id)).sort(), epochOf(host, h.id))) changed = true;
        drain(host);
      }
      if (!host.islands.has(h.id)) return;
    }
    // (Beside whoever walks there it stays, with the copies of what it is linked to, and makes no island of its own.)
    for (const id of besideWalkers(host, h)) {
      keep.add(id);
      for (const x of island.linkedTo(id)) if (rec.copies.has(x)) keep.add(x);
    }
    const beside = besideThoseThatStay(host, h, far, keep);
    for (const m of members.slice()) {
      const v = m.vessel;
      if (keep.has(v.id) || anyPending(v) || anyEngineBurning(v)) continue;
      if (beside.has(v.id) && !rec.copies.has(v.id) && goesReduced(host, h, far, m)) continue;
      if (partMember(host, h, far, m)) changed = true;
      if (!host.islands.has(h.id)) return;
    }
  }
  // Joining: every object of the clock that moves by itself, and every one at rest that a member could be near, is
  // brought to the tick; one about the island's body inside the join distance of a member enters it, in the far
  // set's order, each seeing the members that joined before it.
  const tick = island.tick;
  const moving = far.moving.slice();
  let judged = inOrder(moving, restingBy(host, h.clockId, island, 0));
  for (let i = 0; i < judged.length; i++) {
    const o = judged[i]!;
    if (o.removed) continue;
    far.sync(o, tick);
    if (o.removed || o.waiting || o.bodyId !== island.bodyId) continue;
    // A Reduced piece that another island of the clock has stepped PAST this tick (the far set is stepped by whichever island is
    // ahead in the pass) is not judged here: its state is of a later tick than the members it would be measured against, and it
    // cannot enter an island that stands before it (U1). The island looks again at its next control tick.
    if (o.tier === 'reduced' && o.reducedTick > tick) continue;
    const at = far.stateAt(o, tick);
    const reach = island.reach({ r: at.r, v: at.v, radius: structureOf(o.vessel).boundingRadius });
    if (!reach.joins) continue;
    const row = u.vessels.get(o.vessel.id);
    if (!row) continue;
    const ok = row.status === 'passive' ? u.holder.admit(h.id, row.id, { gap: reach.distance, closingSpeed: reach.closingSpeed }, epochOf(host, h.id)).ok : row.status === 'reduced' ? u.holder.absorb(h.id, row.id, epochOf(host, h.id)) : false;
    if (!ok) continue;
    drain(host);
    changed = true;
    // (The island reaches further from here: what rests near the member that joined is judged too, in its turn.)
    judged = inOrder(moving, restingBy(host, h.clockId, island, 0)).filter((x) => x.order > o.order);
    i = -1;
  }
  if (host.islands.has(h.id) && admitStrangers(host, h)) changed = true;
  if (changed && host.islands.has(h.id)) {
    island.refreshMargins();
    writeRow(host, h, 'margins', island.tick, null);
  }
}

/** The member is debris in the air: let go of, it goes on in the Reduced tier. */
function goesReduced(host: HostImpl, h: HostedIsland, far: FarSet, m: IslandMember): boolean {
  if (m.vessel.hold !== null || !far.reducible(m.vessel)) return false;
  const { island } = h;
  const s = island.stateOf(m.vessel.id)!;
  return inAir(host, island.bodyId, v3.add(s.r, quat.rotate(m.vessel.q, m.vessel.mp.com)), island.ut);
}

/**
 * WHAT FALLS BESIDE A SHIP THAT NOBODY ATTENDS STAYS WITH IT until they have parted, as beside one somebody flies. The ship is in
 * the island to its fate: debris next to it that was put out was taken back in the same look, every look, each time with its
 * rows for the store and its ground.
 */
function besideThoseThatStay(host: HostImpl, h: HostedIsland, far: FarSet, keep: ReadonlySet<string>): ReadonlySet<string> {
  const beside = new Set<string>();
  const { island } = h;
  if (island.members.length < 2) return beside;
  for (const m of island.members) {
    const v = m.vessel;
    if (keep.has(v.id) || beside.has(v.id) || v.hold !== null) continue;
    const flown = anyPending(v) || anyEngineBurning(v) || (!far.reducible(v) && inAir(host, island.bodyId, island.stateOf(v.id)!.r, island.ut));
    if (flown) for (const id of island.linkedTo(v.id)) beside.add(id);
  }
  return beside;
}

/**
 * A member that has parted leaves its island, as far as the directory and the far set take it. True when it left. `waits`: a
 * ship in the air leaves too, and its flight waits for somebody (`fates.fatesGoOn`).
 */
export function partMember(host: HostImpl, h: HostedIsland, far: FarSet, m: IslandMember, waits = false): boolean {
  const u = host.u;
  const island = h.island;
  const v = m.vessel;
  const id = v.id;
  const rec = u.islands.get(h.id);
  if (rec?.copies.has(id)) {
    // An uncommitted copy: released, and the vessel is exactly as it was (U4).
    const ok = u.holder.release(h.id, id, epochOf(host, h.id));
    drain(host);
    return ok;
  }
  const row = u.vessels.get(id);
  if (!row || row.islandId !== h.id) return false;
  let ok: boolean;
  // The row follows the vessel before the directory judges it: where it is, whether anybody can command it,
  // and that nothing acts on it (the island's own rule let it go: nothing pending, nothing burning).
  const s = island.stateOf(id)!;
  const state = rowState(host, v, island.bodyId, s.r, s.v, island.tick, carriersOf(host, island, v));
  const settleRow = (): void => u.rowSettled(id, island.tick, island.bodyId, state.landed, state.r, state.v, state.foot, canBeFlown(v));
  const epoch = epochOf(host, h.id);
  if (landed(v)) {
    settleRow();
    ok = u.holder.toPassive(id, epoch);
  } else {
    const com = v3.add(s.r, quat.rotate(v.q, v.mp.com));
    // Debris in the air goes on in the Reduced tier; a ship in the air stays, at full fidelity.
    const flies = inAir(host, island.bodyId, com, island.ut);
    if (flies && (far.reducible(v) || !waits)) ok = far.reducible(v) && u.holder.toReduced(id, true, epoch);
    // A SHIP AT ITS HORIZON STAYS TOO (U13): the island the directory opened for its fate stands at the last whole tick before the
    // air, where the ship is "not in the air" yet. Let go there it is passive, its fate begins at once in the next island, and no
    // island ever flies it.
    else if (!waits && u.atHorizon(id, island.tick)) ok = false;
    else {
      settleRow();
      ok = u.holder.toPassive(id, epoch, waits);
    }
  }
  drain(host);
  return ok;
}

/**
 * MEMBERS PUT TO REST ON THEIR BODY, WHATEVER STILL MOVES ON THEM (./host/forcedRest.ts): held as ones that fell asleep
 * there. All of them before the first leaves the island (`parkMember`): each row says which of the others carries it.
 */
export function holdStill(host: HostImpl, h: HostedIsland, vesselIds: readonly string[]): void {
  const { island } = h;
  const turned = host.frames.orientAt(island.bodyId, island.ut);
  for (const id of vesselIds) {
    const v = island.member(id)!.vessel;
    if (landed(v)) continue;
    v.hold = holdOn('asleep', { kind: 'body', body: island.bodyId }, quat.rotateInv(turned, island.stateOf(id)!.r), quat.normalize(quat.mul(quat.conj(turned), v.q)));
    v.surface = 'landed';
  }
  island.refreshSupports();
  reportStill(host, h, vesselIds);
}

/** The rows of members on which nothing acts from here, whatever the island says. */
export function reportStill(host: HostImpl, h: HostedIsland, vesselIds: readonly string[]): void {
  host.u.holder.report(h.id, epochOf(host, h.id), h.island.tick, vesselIds.map((id) => ({ ...reportOf(host, h.island, h.island.member(id)!, false), integrated: false, inContact: false, softCapture: false })));
}

/**
 * A MEMBER LEAVES ITS ISLAND WHERE IT IS: held on its body (`holdStill`), let go on its conic, or, `waits`, left in the air until
 * somebody is there. The row is told first that nothing acts on it. True when it left the island.
 */
export function parkMember(host: HostImpl, h: HostedIsland, vesselId: string, waits = false): boolean {
  const m = h.island.member(vesselId);
  if (!m) return false;
  reportStill(host, h, [vesselId]);
  return partMember(host, h, farSetOf(host, h.clockId), m, waits);
}

/**
 * An uncontrollable fragment lighter than `contact.fragmentMassLimit` lives `contact.fragmentLifetime` of simulation, in an island
 * or outside it: the host removes what it holds of the island's clock when that is over.
 */
export function expireFragments(host: HostImpl, h: HostedIsland): void {
  const c = host.u.rules.contact;
  const over = (v: Vessel, age: number): boolean => v.mp.mass < c.fragmentMassLimit && age > c.fragmentLifetime;
  const gone: string[] = [];
  if (host.islands.has(h.id)) for (const m of h.island.members) if (!m.attended && !m.controllable && over(m.vessel, m.vessel.age)) gone.push(m.vessel.id);
  // (What somebody made or put down is no fragment, however light it is.)
  const kept = (id: string): boolean => host.u.vessels.get(id)?.crafts.some((c) => isCraft(host.u, c)) === true;
  // (An object outside the islands is as old as the island's tick says, by the far set's own rule (`FarSet.stampAges`):
  // the age its vessel was last stamped with is of whichever island of the clock stepped last.)
  const tick = h.island.tick;
  const far = farSetOf(host, h.clockId);
  for (const o of inOrder(far.moving, far.lighterAtRest(c.fragmentMassLimit))) if (!o.removed && !o.controllable && over(o.vessel, ((o.waiting ? o.reducedTick : tick) - o.bornTick) / TPS)) gone.push(o.vessel.id);
  for (const id of gone) if (!kept(id)) host.u.remove(id, 'expired', true);
  if (gone.length > 0) drain(host);
}

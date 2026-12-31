/** A vessel passes by value between islands and far sets; a copy enters an island of another clock and leaves it again. */
import type { StoredValue } from '@/core/contracts/universe';
import { v3 } from '@/core/math/vec3';
import { type AddOptions, orbitOf, railsEventOf, setFromCom } from '@/sim/island';
import { cloneVessel, type Vessel } from '@/sim/vessel';
import { hangs } from '../footprint';
import type { HostImpl } from '../host';
import type { Effect } from '../records';
import { absorb } from './absorb';
import { byId, type HostedIsland } from './api';
import { dropQueued } from './inputs';
import { addMember, epochOf, giveInput, markCopy, writeRow } from './journal';
import { type CarriedSeat, putCarried, reseat, seatsOf } from './seats';
import { putDoc, touch } from './store';
import { takeAlong } from './walkers';
import { farObject, farSetOf, islandOfMember, loadRow, orderOf } from './world';

/** A vessel entered for a seat, or on its way between two islands at one tick, that no island has taken in yet. */
export interface Arriving {
  vessel: Vessel;
  bodyId: string;
  tick: number;
  member?: AddOptions;
  seats?: CarriedSeat[];
}

/** A vessel the directory handed to an island enters it by value, from the island or the far set that held it. */
export function moveIn(host: HostImpl, h: HostedIsland, vesselId: string, tick: number): void {
  const island = h.island;
  if (island.member(vesselId)) return;
  const holding = islandOfMember(host, vesselId);
  // (An island of ANOTHER clock may hold a copy of it, made for that island by value (U4): that is not the
  // vessel. The vessel itself is where its pacing clock keeps it, and the copy leaves its island when the
  // directory drops it: `reconcile`.)
  const from = holding && holding !== h && !host.clones.has(holding.island.member(vesselId)!.vessel) ? holding : null;
  if (from) {
    const m = from.island.member(vesselId)!;
    // (Who flies it and who is aboard move with the vessel: a merge or a split changes no seat.)
    const options: AddOptions = { bornTick: m.bornTick, revision: m.revision, conic: m.orbit ? { orbit: m.orbit, event: m.railsEvent } : undefined, ...(m.pilot !== null ? { pilot: m.pilot } : {}), ...(m.attended ? { attended: true } : {}) };
    const seats = seatsOf(host, from.island, vesselId);
    writeRow(host, from, 'remove', from.island.tick, { vesselId, reason: 'left' });
    // (What the island it leaves still holds of its pilot's inputs stays in that island's queue: never applied.)
    if (host.queuedInputs.size > 0) dropQueued(host, from, vesselId);
    const vessel = from.island.remove(vesselId, 'left')!;
    takeAlong(host, from, vessel);
    addMember(host, h, vessel, options);
    reseat(host, h, vesselId, seats);
    return;
  }
  const arriving = host.arriving.get(vesselId);
  if (arriving) {
    host.arriving.delete(vesselId);
    addMember(host, h, arriving.vessel, arriving.member ?? { bornTick: arriving.tick, revision: 0 });
    // (The seats the directory gave while the vessel was on its way, `carried`, are taken with those it came with, each in the
    // craft it names.)
    let seats = arriving.seats ?? [];
    const given = host.carried.get(vesselId);
    if (given) {
      host.carried.delete(vesselId);
      putCarried(host, vesselId);
      const more = given.seats.filter((s) => !seats.some((t) => t.accountId === s.accountId) && host.u.pilots.get(s.accountId)?.vesselId === vesselId && host.u.pilots.get(s.accountId)?.holding !== true);
      seats = [...seats, ...more.map((s) => ({ ...s, helm: false }))];
    }
    reseat(host, h, vesselId, seats);
    return;
  }
  const row = host.u.vessels.get(vesselId);
  const at = farObject(host, vesselId) ?? (row ? loadRow(host, row) : null);
  if (!at) return;
  const waited = at.object.waiting;
  const o = at.far.take(vesselId, tick);
  if (!o) {
    // A MOVE-IN THAT CANNOT HAPPEN NOW HAPPENS WHEN IT CAN. The far set does not give up an object that waits for the ground of its
    // body (it is not at the tick). The island the directory opened for it is NOT LEFT WITHOUT ITS VESSEL: the move-in waits
    // (`movingIn`), the island is held meanwhile (`awaitsMoveIn`), and it is made when the body is in, at the tick the island
    // stands at, with every input the directory stamped for the vessel in between (its pilot's seat among them).
    if (!at.object.removed && at.far.lagging(at.object)) {
      host.movingIn.set(vesselId, { islandId: h.id, inputs: host.movingIn.get(vesselId)?.inputs ?? [] });
      putMovingIn(host, vesselId);
    }
    return;
  }
  // (`unsupported`: what it stood on went while the directory held it.)
  const unsupported = row !== undefined && hangs(host.u, row) ? { unsupported: true } : {};
  // The pilots who stayed aboard while the directory held it (`carried`) are at their seats again, the helm with
  // what it had latched; one who has left since is not.
  const kept = host.carried.get(vesselId);
  host.carried.delete(vesselId);
  putCarried(host, vesselId);
  const seats = kept ? kept.seats.filter((s) => host.u.pilots.get(s.accountId)?.vesselId === vesselId) : [];
  const helm = kept && kept.pilot !== null && seats.some((s) => s.accountId === kept.pilot) ? kept.pilot : null;
  addMember(host, h, o.vessel, {
    bornTick: o.bornTick,
    revision: o.revision,
    conic: o.orbit ? { orbit: o.orbit, event: o.railsEvent } : undefined,
    entering: waited || o.waiting ? true : undefined,
    ...unsupported,
    ...(helm !== null ? { pilot: helm } : {}),
    ...(seats.length > 0 && kept?.attended ? { attended: true } : {}),
  });
  reseat(host, h, vesselId, helm !== null ? seats : seats.map((s) => ({ ...s, helm: false })));
  // (The island asks for the ground its new member needs while the body the far set held for it is still in
  // memory, `handingOver`: asking is the request, and the island makes it at its next look in any case.)
  if (host.handOvers.size > 0) island.terrainPending();
}

/** The body whose ground a hand-over of this effect passes between an island and a far set (`handingOver`); null when the effect hands nothing over. */
export function handOverBody(host: HostImpl, e: Effect): string | null {
  switch (e.kind) {
    case 'islandInput':
      return e.input.kind === 'remove' ? host.islands.get(e.islandId)?.island.bodyId ?? null : null;
    case 'islandClosed':
      return host.islands.get(e.islandId)?.island.bodyId ?? null;
    case 'handover':
      return (e.from.kind === 'island' ? host.islands.get(e.from.islandId)?.island.bodyId : undefined) ?? farObject(host, e.vesselId)?.object.bodyId ?? null;
    case 'absorbed':
      return farObject(host, e.vesselId)?.object.bodyId ?? null;
    case 'islandOpen':
      for (const id of e.vesselIds) {
        const bodyId = farObject(host, id)?.object.bodyId ?? islandOfMember(host, id)?.island.bodyId;
        if (bodyId !== undefined) return bodyId;
      }
      return null;
    default:
      return null;
  }
}

/**
 * THE HOLD OF AN AWAY BODY IS HANDED OVER, NOT DROPPED AND ASKED FOR AGAIN. An island and a far set hold a body's ground under two
 * names; where a vessel passes from one to the other the first lets go before the second has asked, the authority gives the body
 * back, and it is read again while every clock that needs it stands. For the length of `move` the host holds the body under a name
 * of its own: the holder that takes the vessel asks while the body is still in memory. Nothing for a home body, whose ground is
 * always in.
 */
export function handingOver<T>(host: HostImpl, bodyId: string, move: () => T): T {
  const base = host.frames.base(bodyId);
  if (base.home || !base.hasTerrain || base.noSurface) return move();
  const slot = `handover:${bodyId}`;
  const depth = host.handOvers.get(bodyId) ?? 0;
  if (depth === 0) host.policy.hold(slot, bodyId);
  host.handOvers.set(bodyId, depth + 1);
  try {
    return move();
  } finally {
    if (depth === 0) {
      host.handOvers.delete(bodyId);
      host.policy.drop(slot);
    } else host.handOvers.set(bodyId, depth);
  }
}

export function putMovingIn(host: HostImpl, vesselId: string): void {
  const w = host.movingIn.get(vesselId);
  putDoc(host, 'host', `movein/${vesselId}`, w ? { islandId: w.islandId, inputs: w.inputs as unknown as StoredValue[] } : null);
}

/**
 * THE MOVE-INS THAT WAITED FOR A BODY (`moveIn`): each is made when its body is in, at the tick its island stands
 * at (the island did not move: `awaitsMoveIn`), followed by the inputs the directory stamped for the vessel while
 * it waited, in their order, and the margins as after every member that comes. One whose island is gone, whose
 * row is no longer that island's, or whose vessel is gone, is dropped: nothing waits for it.
 */
export function moveInWaiting(host: HostImpl): void {
  for (const [vesselId, w] of [...host.movingIn].sort((a, b) => byId(a[0], b[0]))) {
    const h = host.islands.get(w.islandId);
    const at = farObject(host, vesselId);
    if (!h || h.island.member(vesselId) || !at || at.object.removed || host.u.vessels.get(vesselId)?.islandId !== w.islandId) {
      host.movingIn.delete(vesselId);
      putMovingIn(host, vesselId);
      continue;
    }
    if (at.far.lagging(at.object)) continue;
    host.movingIn.delete(vesselId);
    // UNDER THE HOST'S HAND-OVER HOLD: the far set's slot was the body's last holder, and `take` lets go of it before the island
    // has asked.
    handingOver(host, at.object.bodyId, () => moveIn(host, h, vesselId, h.island.tick));
    if (!h.island.member(vesselId)) {
      // (Not given up after all: it waits again with what was kept for it, or it is gone and nothing waits.)
      const again = host.movingIn.get(vesselId);
      if (again) again.inputs = w.inputs;
      putMovingIn(host, vesselId);
      continue;
    }
    putMovingIn(host, vesselId);
    for (const input of w.inputs) {
      const receipt = giveInput(host, h, input);
      if (receipt.report) absorb(host, h, receipt.report);
    }
    h.island.refreshMargins();
    writeRow(host, h, 'margins', h.island.tick, null);
  }
}

/** True while a vessel the directory handed to this island still waits in a far set for its body (`moveIn`): the island does not move. Asking makes the move-ins that can be made now. */
export function awaitsMoveIn(host: HostImpl, h: HostedIsland): boolean {
  if (host.restoring) {
    // (A host that is being restored decides and writes nothing: it waits for the body like every other holder,
    // and the move-in is made by the first look after the restore.)
    for (const [vesselId, w] of host.movingIn) {
      const at = w.islandId === h.id ? farObject(host, vesselId) : null;
      if (at && !at.object.removed && at.far.lagging(at.object)) return true;
    }
    return false;
  }
  moveInWaiting(host);
  for (const w of host.movingIn.values()) if (w.islandId === h.id) return true;
  return false;
}

/** A member leaves its island for the far set of the clock that paces it: on its conic, held on its body, or in the Reduced tier. */
export function moveOut(host: HostImpl, h: HostedIsland, vesselId: string): void {
  const rec = host.u.vessels.get(vesselId);
  const clockId = rec?.clockId ?? h.clockId;
  writeRow(host, h, 'remove', h.island.tick, { vesselId, reason: 'left' });
  // (An input of its seat that the island holds for a later tick is never applied: its pilot is told, `dropQueued`.)
  if (host.queuedInputs.size > 0) dropQueued(host, h, vesselId);
  // (`unhosted`: the directory has decided; a ship that is in the air then waits there for the run it is given.)
  const { vessel } = h.island.member(vesselId)!;
  const o = farSetOf(host, clockId).receive(h.island, vesselId, orderOf(host, vesselId), true);
  takeAlong(host, h, vessel);
  if (o) host.home.set(vesselId, clockId);
  h.replan.delete(vesselId);
}

/** A copy enters an island (U4 ADMIT): the object itself for an island of its pacing clock, a clone at the island's tick otherwise. */
export function admitCopy(host: HostImpl, h: HostedIsland, vesselId: string, admittedFromHead: number): void {
  const island = h.island;
  const rec = host.u.vessels.get(vesselId);
  if (!rec || island.member(vesselId)) return;
  const at = farObject(host, vesselId) ?? loadRow(host, rec);
  // (One that hangs in the air is the island's already: `claims.admit`.)
  const unsupported = rec.status !== 'passive' && hangs(host.u, rec) ? { unsupported: true } : {};
  if (at && at.clockId === h.clockId) {
    const o = at.far.take(vesselId, island.tick);
    if (!o) return;
    addMember(host, h, o.vessel, { bornTick: o.bornTick, revision: o.revision, conic: o.orbit ? { orbit: o.orbit, event: o.railsEvent } : undefined, admittedFromHead, ...unsupported });
    return;
  }
  // An island of another clock: the vessel as it is at THAT island's tick on its committed coast, by value. The
  // vessel itself is in the directory's far set, or an Armed copy in an island of the clock that paces it.
  const held = at ? null : islandOfMember(host, vesselId);
  // (A vessel at rest rides its body: the copy is taken of it where the body has carried it at the island's tick,
  // attitude and all, not where whoever looked at it last left it.)
  if (at && at.object.vessel.hold !== null && !at.object.waiting) at.far.sync(at.object, island.tick);
  const source = at ? { vessel: at.object.vessel, bornTick: at.object.bornTick, revision: at.object.revision } : held ? held.island.member(vesselId)! : null;
  if (!source) {
    // The host has no vessel for the row (nothing stored of it): the island cannot hold a copy, and says so.
    host.u.holder.release(h.id, vesselId, epochOf(host, h.id));
    return;
  }
  const copy = cloneVessel(source.vessel);
  host.clones.add(copy);
  const options: AddOptions = { bornTick: source.bornTick, revision: source.revision, admittedFromHead, ...unsupported };
  if (rec.landed) {
    // At rest on its body: it rides the body, so its state at the island's tick is where the body has carried it.
    const s = host.u.stateAt(rec, island.tick);
    const about = host.u.system.stateRoot(island.bodyId, island.ut);
    if (s) {
      copy.r = v3.sub(s.r, about.r);
      copy.v = v3.sub(s.v, about.v);
    }
  } else {
    const s = host.u.localState(rec, island.tick);
    if (!s || s.bodyId !== island.bodyId) return;
    setFromCom(copy, s.r, s.v);
    const orbit = orbitOf(host.frames, island.bodyId, s, island.ut);
    // (A conic that comes below the top of an away body is never searched in the call that makes it: 'terrain'.)
    options.conic = { orbit, event: railsEventOf(host.frames, island.bodyId, orbit, island.ut, false) };
  }
  addMember(host, h, copy, options);
}

/** A copy that was committed is the vessel itself from here: what the directory's far set held of it is no longer. */
export function copyCommitted(host: HostImpl, h: HostedIsland, vesselId: string): void {
  const m = h.island.member(vesselId);
  if (m) host.clones.delete(m.vessel);
  markCopy(host, h.id, vesselId, false);
  touch(host, h);
  const at = farObject(host, vesselId);
  if (at) at.far.discard(at.object);
  host.home.delete(vesselId);
}

/**
 * What the island holds that the directory no longer counts among its vessels or its copies (a copy whose
 * vessel was committed by an island of another clock, or went on to its fate): it leaves, as a copy does.
 */
export function reconcile(host: HostImpl, h: HostedIsland): void {
  const rec = host.u.islands.get(h.id);
  if (!rec) return;
  let any = false;
  for (const m of h.island.members.slice()) {
    const id = m.vessel.id;
    if (rec.vessels.has(id) || rec.copies.has(id)) continue;
    const row = host.u.vessels.get(id);
    // (A vessel born in this very tick is entered by `absorb`; anything else here is a copy that is no longer one.)
    if (!row || m.admittedFromHead === null) continue;
    if (host.clones.has(m.vessel) || row.status !== 'passive') {
      writeRow(host, h, 'remove', h.island.tick, { vesselId: id, reason: 'left' });
      h.island.remove(id, 'left');
    } else giveBack(host, h, id);
    any = true;
  }
  if (any) {
    h.island.refreshMargins();
    writeRow(host, h, 'margins', h.island.tick, null);
  }
}

/** An uncommitted copy leaves its island: the object goes back to the far set it came from; a clone is dropped. */
export function giveBack(host: HostImpl, h: HostedIsland, vesselId: string): void {
  const m = h.island.member(vesselId);
  if (!m) return;
  writeRow(host, h, 'remove', h.island.tick, { vesselId, reason: 'left' });
  if (host.clones.has(m.vessel) || farObject(host, vesselId)) {
    // A copy made for this island: the vessel itself never left the clock that paces it.
    h.island.remove(vesselId, 'left');
    takeAlong(host, h, m.vessel);
    return;
  }
  const rec = host.u.vessels.get(vesselId);
  const clockId = rec?.clockId ?? h.clockId;
  const o = farSetOf(host, clockId).receive(h.island, vesselId, orderOf(host, vesselId), true);
  takeAlong(host, h, m.vessel);
  if (o) host.home.set(vesselId, clockId);
}

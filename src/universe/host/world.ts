/** The vessels a host holds outside its islands: the far sets, who is where, and what became of those that are gone. */
import { CONTROL_TICK_STEPS, type SimEvent } from '@/core/contracts/sim';
import type { StoredValue } from '@/core/contracts/universe';
import type { VesselDoc } from '@/core/contracts/versions';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { type FarObject, FarSet, IslandEnv, railsStateAt, setFromCom } from '@/sim/island';
import { orbitClearForEver } from '@/sim/orbit/conjunction';
import { standsAt } from '@/sim/support/hold';
import { holdOnGround, structureOf, type Vessel } from '@/sim/vessel';
import { restsAs } from '../footprint';
import type { HostImpl } from '../host';
import { isCraft } from '../kinds';
import type { PortVessel } from '../port';
import { TPS, type VesselRec } from '../records';
import { builtThing, isThing } from '../rosterKeeper';
import { byId, type HostedIsland, type HostFate, inIdOrder } from './api';
import type { Away, Figures } from './documents';
import { drain, farSaid, settle } from './effects';
import { comesToCoast, lookOf, stillAt } from './neighbours';
import { putCarried } from './seats';
import { canBeFlown, carriersNear, craftsOf, figuresOf, rowRadius, rowState, vesselKind } from './states';
import { changedAtRest, farRowOf, orbitOfRow, putDoc, putIds, restoreFar } from './store';
import { unbookLanding } from './terrain';

/** Objects of one far set from two lists of it, in the set's order. */
export function inOrder(moving: readonly FarObject[], resting: readonly FarObject[] | undefined): readonly FarObject[] {
  return resting === undefined || resting.length === 0 ? moving : [...moving, ...resting].sort((a, b) => a.order - b.order);
}

// ------------------------------------------------------------------------------------ the far sets

/** The far set of a clock: the vessels the directory holds that this clock paces, by value. */
export function farSetOf(host: HostImpl, clockId: string): FarSet {
  let far = host.fars.get(clockId);
  if (!far) {
    // (While a host is being restored the sets say nothing: what they would tell of was told, and decided, before.)
    far = new FarSet(host.frames, {
      event: (e) => void (host.restoring || host.deferredCalls.push(() => farEvent(host, clockId, e))),
      removed: (o, reason, ut) => void (host.restoring || farGone(host, o, reason, ut)),
      needsRun: (o, tick) => void (host.restoring || host.deferredCalls.push(() => void host.u.fateBegan(o.vessel.id, tick))),
    }, { policy: host.policy, id: clockId, changed: (id) => void host.farTouched.add(id), ...(host.cadence === null ? {} : {
      settle: (v, bodyId, tick, bornTick) => host.documents.settle(v, bodyId, tick, bornTick),
      clear: (orbit) => orbitClearForEver(host.u.system, orbit),
      coasts: (o) => void (host.restoring || comesToCoast(host, clockId, o)),
    }) });
    far.protect = (vessel) => protects(host, vessel);
    host.fars.set(clockId, far);
  }
  // (Whoever asks for the set may change it: it is looked at when the next batch is written.)
  host.unwrittenFars.add(clockId);
  return far;
}

/** The far set that holds a vessel now, with the object; null when the host does not hold it outside an island. */
export function farObject(host: HostImpl, vesselId: string): { far: FarSet; object: FarObject; clockId: string } | null {
  const clockId = host.home.get(vesselId);
  if (clockId === undefined) return null;
  const found = host.fars.get(clockId)?.find(vesselId);
  const away = found ? undefined : host.documents.awayAs(vesselId);
  if (!found && !away) return null;
  const at = found ? { far: host.fars.get(clockId)!, object: found } : woken(host, vesselId, away!.text);
  if (at.object.resting && host.cadence !== null) {
    host.awake.delete(vesselId);
    host.awake.set(vesselId, host.u.up);
  }
  host.unwrittenFars.add(clockId);
  return { ...at, clockId };
}

/** A craft of a vessel outside every island changed hands: what is held of it says whose it is, and its document does with the next batch. */
export function changeHands(host: HostImpl, vesselId: string): void {
  const at = farObject(host, vesselId);
  const rec = host.u.vessels.get(vesselId);
  if (!at || !rec) return;
  for (const c of at.object.vessel.crafts) c.ownerId = rec.crafts.find((x) => x.craftId === c.craftId)?.ownerId ?? null;
  changedAtRest(host, vesselId, at.clockId);
}

/** A vessel that was nothing but its document, built again by what the store holds of it, as after a restart. */
function woken(host: HostImpl, vesselId: string, text: string): { far: FarSet; object: FarObject } {
  const { restoring } = host;
  host.restoring = true;
  try {
    return restoreFar(host, vesselId, farRowOf(host, vesselId) as StoredValue, text)!;
  } finally {
    host.restoring = restoring;
  }
}

export function farEvent(host: HostImpl, clockId: string, e: SimEvent): void {
  const at = farObject(host, e.vesselId);
  host.tell('events', { islandId: null, clockId, bodyId: at?.object.bodyId ?? host.u.system.rootId, tick: Math.round(e.ut * TPS) }, [e]);
}

export function farGone(host: HostImpl, o: FarObject, reason: 'burnedUp' | 'impact', ut: number): void {
  const fate = fateOf(host, o.vessel, o.bodyId, o.vessel.r, reason, ut);
  host.fates.set(o.vessel.id, fate);
  host.deferredCalls.push(() => {
    if (host.u.remove(o.vessel.id, reason, true) === 'none') forget(host, o.vessel.id, fate);
  });
}

export function protects(host: HostImpl, vessel: Vessel): boolean {
  if (host.protect(vessel)) return true;
  for (const p of host.u.pilots.values()) if (p.target === vessel.id || p.vesselId === vessel.id) return true;
  // (Nobody can fly it now, and it is a craft all the same: an empty cabin, a module made without a command part.)
  const row = host.u.vessels.get(vessel.id);
  return row !== undefined && row.crafts.some((c) => (c.command ? canBeFlown(vessel) : isCraft(host.u, c)));
}

/** The order a vessel came into being in. */
export function orderOf(host: HostImpl, vesselId: string): number {
  let n = host.orders.get(vesselId);
  if (n === undefined) {
    host.orders.set(vesselId, (n = host.arrivals++));
    // (The order is the host's own count: written with the decision that used the number, like every id.)
    putDoc(host, 'host', `order/${vesselId}`, n);
    putIds(host);
  }
  return n;
}

/**
 * A vessel enters the universe by value, held by the directory: a row at `tick` and the vessel in the far
 * set of `clockId` (the clock that will pace it; default the live clock). `vessel` is given in BCI of
 * `bodyId`. A session then takes its seat with `Universe.attach`.
 */
export function enterVessel(host: HostImpl, vessel: Vessel, bodyId: string, tick: number, clockId: string = host.u.live.id, options: { seated?: boolean } = {}): VesselRec {
  if (!(vessel.mp.mass > 0)) structureOf(vessel);
  const crafts = craftsOf(host, vessel);
  // (`seated`: the craft a session is about to be seated in is its pilot's whether or not it has authority yet.)
  if (options.seated && !crafts.some((c) => c.command)) crafts[0]!.command = true;
  const s = rowState(host, vessel, bodyId, vessel.r, vessel.v, tick, carriersNear(host, vessel, bodyId, tick));
  const rec = host.u.addPassive({ id: vessel.id, kind: vesselKind(host, vessel, crafts), crafts, tick, bodyId, landed: s.landed, r: s.r, v: s.v, radius: rowRadius(vessel), massKg: vessel.mp.mass, foot: s.foot }, clockId);
  orderOf(host, vessel.id);
  // `seated`: the vessel goes into the island of the seat exactly as it was given (no far set touches it between).
  if (options.seated) host.arriving.set(vessel.id, { vessel, bodyId, tick });
  else {
    farSetOf(host, clockId).add(vessel, bodyId, tick, { bornTick: tick, revision: 0, orbit: null, railsEvent: null, order: orderOf(host, vessel.id) });
    host.home.set(vessel.id, clockId);
  }
  settle(host);
  return rec;
}

/**
 * A row the host holds no vessel for yet (a universe restored from its store, a row entered at the directory
 * alone): the vessel is asked for (`HostOptions.materialise`) and held from here like every other; one of the
 * world's things that has just been taken is built from its file. Null when nothing is stored of it.
 */
export function loadRow(host: HostImpl, rec: PortVessel): { far: FarSet; object: FarObject; clockId: string } | null {
  if (rec.status === 'tombstone') return null;
  const given = host.materialise?.(rec) ?? null;
  const vessel = given ?? takenFromHome(host, rec);
  if (!vessel) return null;
  if (!(vessel.mp.mass > 0)) structureOf(vessel);
  const clockId = rec.clockId ?? host.u.live.id;
  const s = host.u.stateAt(rec, rec.headTick);
  if (s) {
    const about = host.u.system.stateRoot(rec.bodyId, rec.headTick / TPS);
    if (rec.landed) {
      vessel.r = v3.sub(s.r, about.r);
      vessel.v = v3.sub(s.v, about.v);
    } else setFromCom(vessel, v3.sub(s.r, about.r), v3.sub(s.v, about.v));
  }
  if (given === null) stand(host, vessel, rec);
  farSetOf(host, clockId).add(vessel, rec.bodyId, rec.headTick, { bornTick: rec.headTick, revision: 0, orbit: null, railsEvent: null, order: orderOf(host, rec.id) });
  host.home.set(rec.id, clockId);
  return farObject(host, rec.id);
}

/** One of the world's things whose row the directory has just made of its place at home; null: the row is none of those. */
function takenFromHome(host: HostImpl, rec: PortVessel): Vessel | null {
  const craft = rec.crafts[0];
  if (!craft || rec.crafts.length > 1 || !isThing(host.u, craft) || !rec.landed || rec.pad !== null) return null;
  return builtThing(host.u, craft, rec.id);
}

/** It rests where its row has it, turned as that says. */
function stand(host: HostImpl, vessel: Vessel, rec: PortVessel): void {
  const ut = rec.headTick / TPS;
  vessel.q = quat.normalize(quat.mul(host.frames.orientAt(rec.bodyId, ut), restsAs(rec)));
  holdOnGround(vessel, host.frames.aim(new IslandEnv(host.frames.terrain, null), rec.bodyId, vessel.r, ut));
  vessel.sun = host.frames.sunSample(rec.bodyId, vessel.r, ut);
}

/**
 * A vessel of a row of the directory that the host holds nowhere at this moment (it was taken out of its island
 * or its far set by value) is held again in the far set of `clockId`, given in BCI of `bodyId` at `tick`. For
 * the debug mutators of an in-process session (./sessionSupport.ts); nothing of the host itself calls it.
 */
export function holdVessel(host: HostImpl, vessel: Vessel, bodyId: string, tick: number, clockId: string, from: { bornTick: number; revision: number }): FarObject {
  const o = farSetOf(host, clockId).add(vessel, bodyId, tick, { bornTick: from.bornTick, revision: from.revision, orbit: null, railsEvent: null, order: orderOf(host, vessel.id) });
  host.home.set(vessel.id, clockId);
  return o;
}

/** Move the far object of a vessel to the far set of another clock (its pacing clock changed). */
export function rehome(host: HostImpl, vesselId: string, clockId: string): void {
  const at = farObject(host, vesselId);
  if (!at || at.clockId === clockId) return;
  const o = at.object;
  const to = farSetOf(host, clockId);
  if (o.ground && !o.removed) {
    // AN OBJECT WITHIN REACH OF THE GROUND OF AN AWAY BODY TAKES ITS HOLD WITH IT: the set it leaves held the body FOR IT, and the
    // set it enters must hold it, or it would wait there for a body nobody asked for. The set it enters takes it by value and asks
    // first; the set it leaves lets go after (two holders of one body: the body is not given back in between, nor read again).
    to.adopt(o.vessel, o.bodyId, { tier: o.tier, waiting: o.waiting, orbit: o.orbit, railsEvent: o.railsEvent, reducedTick: o.reducedTick, bornTick: o.bornTick, revision: o.revision, order: o.order });
    at.far.discard(o);
    at.far.withdraw(o);
    host.home.set(vesselId, clockId);
    return;
  }
  at.far.withdraw(o);
  to.accept(o);
  host.home.set(vesselId, clockId);
}

/** The vessel `vesselId` wherever the host holds it: in an island or in a far set. Null when it is gone. */
export function vesselOf(host: HostImpl, vesselId: string): { vessel: Vessel; islandId: string | null; bodyId: string } | null {
  for (const h of host.islands.values()) {
    const m = h.island.member(vesselId);
    if (m) return { vessel: m.vessel, islandId: h.id, bodyId: h.island.bodyId };
  }
  const at = farObject(host, vesselId);
  return at ? { vessel: at.object.vessel, islandId: null, bodyId: at.object.bodyId } : null;
}

/** The figures of the vessel `vesselId` wherever the host holds it; null when it is gone. Whoever has their list of ships open asks for all of them again and again: none is built for it, or kept built. */
export function figuresHeld(host: HostImpl, vesselId: string): Figures | null {
  const h = islandOfMember(host, vesselId);
  if (h) return figuresOf(h.island.member(vesselId)!.vessel, h.island.environmentOf(vesselId)!);
  if (host.documents.awayAs(vesselId)) return farRowOf(host, vesselId)[11];
  const clockId = host.home.get(vesselId);
  const far = clockId !== undefined ? host.fars.get(clockId) : undefined;
  const o = far?.find(vesselId);
  return far && o ? figuresOf(o.vessel, far.envOf(o, o.reducedTick / TPS)) : null;
}

/**
 * The hosted island that holds a member `vesselId`: the island the directory names as its holder; else THE ISLAND THAT HOLDS THE
 * VESSEL ITSELF (an island of its pacing clock holds the object, as a member or as an Armed copy); else an island of another clock
 * that holds a copy made for it by value (`clones`): not the first found, for while a vessel passes from one island to another its
 * row names the island it is going to.
 */
export function islandOfMember(host: HostImpl, vesselId: string): HostedIsland | null {
  const rec = host.u.vessels.get(vesselId);
  if (rec && rec.islandId !== null) {
    const h = host.islands.get(rec.islandId);
    if (h && h.island.member(vesselId)) return h;
  }
  let copy: HostedIsland | null = null;
  for (const h of host.islands.values()) {
    const m = h.island.member(vesselId);
    if (!m) continue;
    if (!host.clones.has(m.vessel)) return h;
    copy ??= h;
  }
  return copy;
}

/** Which members of an island are copies made for it by value (the vessel itself is elsewhere), by id: for whoever checks the host against the directory. */
export function copiesOf(host: HostImpl, islandId: string): string[] {
  return [...(host.cloneIds.get(islandId) ?? [])].sort(byId);
}

export function forget(host: HostImpl, vesselId: string, fate: HostFate): void {
  host.fates.delete(vesselId);
  host.documents.gone(vesselId);
  host.home.delete(vesselId);
  host.carried.delete(vesselId);
  putCarried(host, vesselId);
  // (Its place in the order of arrivals goes with it from a host that writes it ahead: an id is never issued again.)
  if (host.cadence !== null && host.orders.delete(vesselId)) putDoc(host, 'host', `order/${vesselId}`, null);
  unbookLanding(host, vesselId);
  host.policy.drop(`vessel:${vesselId}`);
  host.tell('gone', fate);
}

/**
 * The fate of a vessel the directory removes while the host holds it outside every island: the vessel BY VALUE
 * in its last state about its body, at an instant that state is of. At rest: where it stands (its body-fixed
 * anchor says so at any instant). On its conic: the conic's state at the tick of the removal, else at the tick
 * of the clock that paces it. In the Reduced tier: the state of its last step.
 */
export function farFate(host: HostImpl, at: { far: FarSet; object: FarObject; clockId: string }, reason: HostFate['reason'], tick: number | null): HostFate {
  const o = at.object;
  const v = o.vessel;
  const then = o.tier === 'reduced' ? o.reducedTick : (tick ?? paced(host, at.clockId, o.reducedTick));
  if (v.hold === null && o.tier !== 'reduced' && o.orbit !== null) {
    const s = railsStateAt(o.orbit, then / TPS);
    setFromCom(v, s.r, s.v);
  } else if (o.resting) at.far.sync(o, then);
  return fateOf(host, v, o.bodyId, v.r, reason, then / TPS);
}

/** The same of one that was nothing but its document: it is not built to say where it was. */
export function awayFate(host: HostImpl, vesselId: string, { text }: Away, reason: HostFate['reason'], tick: number | null): HostFate {
  const doc = JSON.parse(text) as VesselDoc;
  const row = farRowOf(host, vesselId);
  const [clockId, bodyId] = row;
  const then = tick ?? paced(host, clockId, doc.tick);
  const { r } = stillAt(host, lookOf(doc, orbitOfRow(row)), bodyId, then);
  return { vesselId, name: doc.name, vessel: null, crafts: doc.crafts.map((c) => ({ ownerId: c.owner })), bodyId, ut: then / TPS, reason, ...pointUnder(quat.rotateInv(host.frames.orientAt(bodyId, then / TPS), v3.normalize(r))), from: 'outside' };
}

/** The tick a clock stands at; `otherwise` when it is no more. */
function paced(host: HostImpl, clockId: string, otherwise: number): number {
  const clock = host.u.clocks.get(clockId);
  return clock ? host.u.tickOf(clock) : otherwise;
}

/** The point of a body under a direction fixed to it. */
function pointUnder({ x, y, z }: Vec3): { latitude: number; longitude: number } {
  return { latitude: Math.atan2(z, Math.hypot(x, y)), longitude: Math.atan2(y, x) };
}

export function fateOf(host: HostImpl, vessel: Vessel, bodyId: string, r: Vec3, reason: HostFate['reason'], ut: number): HostFate {
  // (Held on its body: the point is under its anchor, whatever the instant.)
  const h = standsAt(vessel);
  const fixed = h !== null ? v3.normalize(h.p) : quat.rotateInv(host.frames.orientAt(bodyId, ut), v3.normalize(r));
  return { vesselId: vessel.id, name: vessel.name, vessel, crafts: vessel.crafts, bodyId, ut, reason, ...pointUnder(fixed), from: 'outside' };
}

/** The objects of a clock that has no island to step them with: brought to `tick` (a session whose pilot's vessel is gone goes on with its clock). */
export function tickFar(host: HostImpl, clockId: string, tick: number, rails: boolean): void {
  const far = farSetOf(host, clockId);
  // (An object that waits for its body holds the clock that paces it.)
  if (far.terrainHeld()) return;
  if (rails) far.advanceTo(tick);
  else far.step(tick);
  host.clockDriver?.(clockId, tick);
  farSaid(host);
  far.stampAges(tick);
  if (rails || tick % CONTROL_TICK_STEPS === 0) {
    reportFar(host, clockId, tick);
    far.compact();
  }
  settle(host);
}

/** How far the objects of a set that move by themselves have come. */
export function farTick(far: FarSet): number {
  let tick = 0;
  for (const o of far.moving) if (!o.removed) tick = Math.max(tick, o.reducedTick);
  return tick;
}

/** The Reduced pieces of a clock, told to the directory at `tick`: where each is, and which have left the air on a coast. */
export function reportFar(host: HostImpl, clockId: string, tick: number): void {
  const far = host.fars.get(clockId);
  const clock = host.u.clocks.get(clockId);
  if (!far || !clock) return;
  host.unwrittenFars.add(clockId);
  // (At most control ticks there is none, and nothing to put in order.)
  let any = false;
  for (const o of far.objects) if (host.u.vessels.get(o.vessel.id)?.status === 'reduced') any = true;
  if (!any) return;
  for (const id of inIdOrder(clock.vessels)) {
    const row = host.u.vessels.get(id);
    if (!row || row.status !== 'reduced') continue;
    const o = far.find(id);
    if (!o) continue;
    far.sync(o, tick);
    if (o.removed || o.waiting) continue;
    const at = o.tier === 'reduced' ? o.reducedTick : tick;
    const state = rowState(host, o.vessel, o.bodyId, o.vessel.r, o.vessel.v, at);
    if (host.u.reportReduced(id, Math.max(at, row.headTick), { bodyId: o.bodyId, ...state }, o.tier !== 'reduced')) drain(host);
  }
}

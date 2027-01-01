/**
 * THE RANGE: what may stand near a pad, what is cleared and what is towed, and the one case in which it destroys.
 *
 * The ground around a pad is open: anybody walks, drives, lands and parks there. A pad is blocked only by what stands on
 * its MOUNT. Wreckage in the keep-out is cleared; a craft is never deleted: it is towed to the pad's parking row when a
 * launch is about to need the place.
 *
 * A failed launcher does not fall on the next player's rocket: that is all range safety protects. It destroys only a
 * launch (or a piece of one) that has not left the range yet, that comes down, and whose impact point lies in the
 * keep-out of a pad where another vehicle stands, and only after a warning.
 */
import { isAssemblyId, launchedCraftId } from '@/sim/vessel';
import { ownersBehind } from './access';
import { releaseCopy } from './claims';
import type { UniverseCore } from './core';
import { removeVessel } from './removal';
import { pileOf } from './footprint';
import { appeared, islandInput, stamp, toPassive } from './islands';
import { hasCraft } from './kinds';
import { padsOf, standsOnPad } from './pads';
import { sessionOf } from './principal';
import { ticksOf, type PadRec, type VesselRec } from './records';
import { endSeat } from './sessions';

/** The great-circle distance of a point from a pad, on the body's reference sphere: the one measure of every radius of a pad. */
function distanceFrom(u: Pick<UniverseCore, 'system'>, pad: Pick<PadRec, 'bodyId' | 'latitude' | 'longitude'>, latitude: number, longitude: number): number {
  const c = Math.sin(latitude) * Math.sin(pad.latitude) + Math.cos(latitude) * Math.cos(pad.latitude) * Math.cos(longitude - pad.longitude);
  return Math.acos(Math.max(-1, Math.min(1, c))) * u.system.body(pad.bodyId).radius;
}

/** True when a landed row stands within `radius` of the pad's mount. */
function standsWithin(u: UniverseCore, pad: PadRec, rec: VesselRec, radius: number): boolean {
  return rec.landed && rec.bodyId === pad.bodyId && distanceFrom(u, pad, rec.x, rec.y) <= radius;
}

export const onMount = (u: UniverseCore, pad: PadRec, rec: VesselRec): boolean => standsWithin(u, pad, rec, pad.mountRadius);

/** A point on the ground is inside a pad's keep-out radius. */
export function inKeepOut(u: Pick<UniverseCore, 'system'>, pad: Pick<PadRec, 'bodyId' | 'latitude' | 'longitude' | 'keepOutRadius'>, point: { latitude: number; longitude: number }): boolean {
  return distanceFrom(u, pad, point.latitude, point.longitude) <= pad.keepOutRadius;
}

/**
 * What rests on the ground near any of `pads` and stands on no pad of its own, by id: the passive rows that may lie
 * within the named radius of one (who asks measures each), those that carry a time of the range wherever they are, and
 * the landed vessels of the islands, whoever is aboard.
 */
export function restingRows(u: UniverseCore, pads: Iterable<PadRec>, within: 'mountRadius' | 'keepOutRadius' = 'mountRadius'): VesselRec[] {
  const near = new Set<string>(u.resting.timed);
  for (const pad of pads) for (const id of u.resting.around(pad.bodyId, pad.latitude, pad.longitude, Math.max(pad.mountRadius, pad[within]))) near.add(id);
  const out: VesselRec[] = [];
  for (const id of near) {
    const rec = u.vessels.get(id);
    if (rec && rec.pad === null) out.push(rec);
  }
  for (const island of u.islands.values()) {
    if (island.dissolved) continue;
    for (const id of island.vessels) {
      const rec = u.vessels.get(id);
      // (A vehicle that has cleared its pad is at rest again when its island SAYS so, in a report after the clearance.)
      if (rec && rec.landed && rec.pad === null && (rec.clearedTick === null || rec.headTick > rec.clearedTick)) out.push(rec);
    }
  }
  return out.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/** How long what stands on the pad's mount still blocks it, ticks: until the range takes the last of it away, and a safing at least while anything is there; 0 when it is clear. */
export function mountWait(u: UniverseCore, pad: PadRec, tick: number, resting: readonly VesselRec[] = restingRows(u, [pad])): number {
  const after = ticksOf(u.rules.pads.restRecoveryTime);
  let wait = 0;
  for (const rec of resting) {
    if (rec.headTick > tick || !onMount(u, pad, rec)) continue;
    const island = rec.islandId !== null ? u.islandRec(rec.islandId) : null;
    const rested = island ? (rec.restSinceTick === null ? 0 : island.tick - rec.restSinceTick) : tick - rec.headTick;
    wait = Math.max(wait, after - rested, ticksOf(u.rules.pads.safingTime));
  }
  return wait;
}

/** True when anything stands on the pad's mount at `tick`: the pad takes no vehicle then. */
export function mountBlocked(u: UniverseCore, pad: PadRec, tick: number, resting: readonly VesselRec[] = restingRows(u, [pad])): boolean {
  return resting.some((rec) => rec.headTick <= tick && onMount(u, pad, rec));
}

/** Clear wreckage: a reserved piece waits for its release (U4). */
function clearAway(u: UniverseCore, rec: VesselRec): boolean {
  if (rec.reservation !== null) {
    const list = u.deferred.get(rec.id) ?? [];
    if (!list.some((d) => d.kind === 'safing')) list.push({ kind: 'safing', reason: 'recovered' });
    u.deferred.set(rec.id, list);
    return false;
  }
  return removeVessel(u, rec, 'recovered', rec.islandId !== null) === 'removed';
}

/** The safing of a pad: the wreckage at rest inside its keep-out goes. Craft stay where they stand. */
export function clearWreckage(u: UniverseCore, pad: PadRec, tick: number): void {
  for (const rec of restingRows(u, [pad], 'keepOutRadius')) {
    if (rec.headTick > tick || !standsWithin(u, pad, rec, pad.keepOutRadius) || hasCraft(u, rec) || u.pilotsAboard(rec.id, true).length > 0) continue;
    clearAway(u, rec);
  }
}

/** The first stand of the pad's parking row with room for what reaches `radius` around it beside what is parked, and off every mount; a full row goes on in its direction. Null when the pad has none. */
function freeStand(u: UniverseCore, pad: PadRec, pile: readonly VesselRec[], radius: number): { latitude: number; longitude: number } | null {
  const row = pad.parking;
  if (!row) return null;
  const metre = 1 / u.system.body(pad.bodyId).radius;
  const parked = [...u.vessels.values()].filter((o) => !pile.includes(o) && o.status !== 'tombstone' && o.landed && o.bodyId === pad.bodyId);
  const pads = [...padsOf(u).values()].filter((p) => p.bodyId === pad.bodyId);
  const along = (row.rowDeg * Math.PI) / 180;
  // Two craft stand clear of each other's bounds, however wide, and no closer than the row is laid out for.
  const gap = (o: VesselRec): number => Math.max(row.spacing * 0.8, radius + o.radius + row.spacing * 0.2);
  // (What keeps the row from a stand reaches so many of them at most: past the last of these one is free.)
  const reach = (metres: number): number => Math.ceil((2 * metres) / row.spacing) + 1;
  const stands = parked.reduce((n, o) => n + reach(gap(o)), 0) + pads.reduce((n, p) => n + reach(p.mountRadius + radius), 0);
  for (let k = 0; k <= stands; k++) {
    const east = row.offsetEnu[0] + Math.sin(along) * row.spacing * k;
    const north = row.offsetEnu[1] + Math.cos(along) * row.spacing * k;
    const at = { latitude: pad.latitude + north * metre, longitude: pad.longitude + (east * metre) / Math.cos(pad.latitude) };
    const from = { bodyId: pad.bodyId, ...at };
    if (!parked.some((o) => distanceFrom(u, from, o.x, o.y) < gap(o)) && !pads.some((p) => distanceFrom(u, from, p.latitude, p.longitude) < p.mountRadius + radius)) return at;
  }
  return null;
}

/** Off what a pile is towed, and where to. */
export interface Tow {
  bodyId: string;
  /** A free place for what reaches `radius` about its middle, `rise` above where it stands now; null: there is none. */
  stand(pile: readonly VesselRec[], radius: number): { latitude: number; longitude: number; rise?: number } | null;
  off: string;
  said(craft: string, metres: number): string;
}

const offPad = (u: UniverseCore, pad: PadRec): Tow => ({
  bodyId: pad.bodyId,
  stand: (pile, radius) => freeStand(u, pad, pile, radius),
  off: pad.key,
  said: (craft, metres) => `RANGE: ${craft} stood too near pad ${pad.padId} and was towed ${metres} m to its parking row`,
});

/**
 * TOW a craft nobody sits in to a pad's parking row, or wherever else `pad` says, WITH ALL IT STANDS ON AND ALL THAT STANDS ON IT, as they stand: a
 * loaded truck arrives loaded. Every island that shows one of them lets its copy go first, and a member of an island is
 * taken out of it. Returns the ids of what was towed: none when the pile cannot be moved now (one of it moves, is boarded or
 * stands on a pad of its own, another island has committed it, or there is no room): it stays where it stands, and the range
 * looks again a second later. `unseat`: who sits in it is put out of the seat, once nothing else is in the way.
 */
export function tow(u: UniverseCore, rec: VesselRec, pad: Tow, tick: number, unseat = false): string[] {
  const pile = pileOf(u, rec);
  if (pile.some((m) => m.pad !== null || m.headTick > tick || (m.reservation?.committed ?? false) || u.busy.has(m.id))) return [];
  // (The one at the bottom goes to the stand, the others keep their places about it.)
  const base = pile.find((m) => m.foot === null || m.foot.on.length === 0) ?? rec;
  const from = { bodyId: pad.bodyId, latitude: base.x, longitude: base.y };
  const to = pad.stand(pile, Math.max(...pile.map((m) => distanceFrom(u, from, m.x, m.y) + m.radius)));
  if (!to) return [];
  if (unseat) for (const m of pile) for (const p of u.pilotsAboard(m.id, true)) endSeat(u, p.principal, true);
  if (pile.some((m) => u.vessels.get(m.id) !== m || u.pilotsAboard(m.id, true).length > 0)) return [];
  for (const m of pile) if (m.status !== 'passive' && !toPassive(u, m.id)) return [];
  const islands = [...u.islands.values()].sort((a, b) => (a.id < b.id ? -1 : 1));
  for (const m of pile) for (const island of islands) if (island.copies.has(m.id)) releaseCopy(u, island, m.id, 'parted');
  if (pile.some((m) => u.vessels.get(m.id) !== m || m.reservation !== null)) return [];
  const distance = distanceFrom(u, from, to.latitude, to.longitude);
  const wider = Math.cos(from.latitude) / Math.cos(to.latitude);
  for (const m of pile) u.unindexPassive(m);
  for (const m of pile) {
    // (The pad's ground is level: the height over the reference sphere stays, and the host that holds the vessels states it
    // exactly. Nothing is turned: the footprints stay, and what stands on what.)
    const at = { x: to.latitude + (m.x - from.latitude), y: to.longitude + (m.y - from.longitude) * wider, z: m.z + (to.rise ?? 0) };
    // (What it only touched from the side stays behind.)
    const foot = m.foot === null ? null : { ...m.foot, by: m.foot.by.filter((id) => pile.some((o) => o.id === id)) };
    u.setState(m, Math.max(m.headTick, tick), m.bodyId, true, at, { x: 0, y: 0, z: 0 }, foot);
    m.restSinceTick = null;
    u.chains.delete(m.id);
    u.indexPassive(m);
    u.writeRow(m);
  }
  for (const m of pile) {
    appeared(u, m, null);
    u.effect({ kind: 'towed', vesselId: m.id, from: { latitude: from.latitude, longitude: from.longitude }, to: { latitude: to.latitude, longitude: to.longitude }, tick: m.headTick });
    for (const c of m.crafts) {
      const told = c.ownerId === null ? [] : ownersBehind(u, c.ownerId).filter((a) => sessionOf(u, a)?.connected);
      if (told.length === 0) continue;
      u.effect({ kind: 'notice', accountIds: told, notice: 'range', text: pad.said(c.name, Math.round(distance)), vesselIds: [m.id], untilUpMs: null });
    }
    u.rangeMoved(m, pad.off, distance);
  }
  return pile.map((m) => m.id);
}

/**
 * The count of a pad has begun, on the clock `clockId`: the pilots of that clock inside its keep-out are told once, and
 * what stands unattended within its tow radius is towed. A LAUNCH AT ANOTHER TIME THAN THE LIVE CLOCK'S MOVES NOTHING: a
 * tow is stamped with a tick, and would take what strangers have parked there along into that time.
 */
export function clearForLaunch(u: UniverseCore, pad: PadRec, launcher: VesselRec, clockId: string, tick: number, tell: boolean): void {
  const near: string[] = [];
  const live = clockId === u.live.id;
  for (const rec of restingRows(u, [pad], 'keepOutRadius')) {
    // (One that was towed with what it stands on is out of the way by now.)
    if (rec.id === launcher.id || rec.headTick > tick || !standsWithin(u, pad, rec, pad.keepOutRadius)) continue;
    const aboard = u.pilotsAboard(rec.id, true);
    for (const p of aboard) if (p.clockId === clockId) near.push(p.accountId);
    if (live && aboard.length === 0 && hasCraft(u, rec) && standsWithin(u, pad, rec, pad.towRadius)) tow(u, rec, offPad(u, pad), tick);
  }
  if (tell && near.length > 0) u.effect({ kind: 'notice', accountIds: near.sort(), notice: 'range', text: `RANGE: a launch from pad ${pad.padId} is about to begin: stand clear`, vesselIds: [launcher.id], untilUpMs: null });
}

/**
 * The range's look at what rests near its pads, once a second: wreckage in a keep-out is cleared `restRecoveryTime`
 * after it came to rest; a craft left on a mount is towed then, its pilot told first and put out of the seat. Returns
 * the ids of what was cleared or towed.
 */
export function recoverResting(u: UniverseCore): string[] {
  const out: string[] = [];
  const after = ticksOf(u.rules.pads.restRecoveryTime);
  const pads = [...padsOf(u).values()];
  for (const rec of restingRows(u, pads, 'keepOutRadius')) {
    const craft = hasCraft(u, rec);
    const pad = pads.find((p) => standsWithin(u, p, rec, craft ? p.mountRadius : p.keepOutRadius));
    if (!pad) {
      rec.restSinceTick = null;
      u.resting.mark(rec);
      continue;
    }
    // When it came to rest there, on the clock it is on: a passive row at its head; a vessel of an island at the tick
    // this pass first found it (its head moves with every report of its island).
    const island = rec.islandId !== null ? u.islandRec(rec.islandId) : null;
    const now = island ? island.tick : u.liveTick();
    if (island && rec.restSinceTick === null) {
      rec.restSinceTick = now;
      const pilots = pileOf(u, rec).flatMap((m) => u.pilotsAboard(m.id).map((p) => p.accountId));
      if (pilots.length > 0) u.effect({ kind: 'notice', accountIds: pilots, notice: 'range', text: `RANGE: you stand on the mount of pad ${pad.padId}: move off, or the craft is towed in ${Math.round(u.rules.pads.restRecoveryTime)} s`, vesselIds: [rec.id], untilUpMs: null });
    }
    if (now - (island ? rec.restSinceTick! : rec.headTick) < after) continue;
    if (!craft) {
      if (clearAway(u, rec)) out.push(rec.id);
      continue;
    }
    out.push(...tow(u, rec, offPad(u, pad), now, true));
  }
  return out;
}

/**
 * The launched craft at the top of the lineage of everything a row is made of: a launched craft is its own (its vessel
 * id is its craft id); a piece it shed is named after it (`<launched craft>~<root part>`, its craft
 * `<launched craft>.<root part>`); an assembly has those of its craft.
 */
function launchersOf(rec: Pick<VesselRec, 'id' | 'crafts'>): Set<string> {
  const out = new Set<string>([rec.id]);
  for (const c of rec.crafts) out.add(launchedCraftId(c.craftId));
  const tilde = rec.id.indexOf('~');
  if (tilde > 0 && !isAssemblyId(rec.id)) out.add(rec.id.slice(0, tilde));
  return out;
}

/** A piece of a launch that the range still judges is judged too (called where a vessel is divided). */
export function inheritRange(u: UniverseCore, piece: VesselRec): void {
  if (!piece.landed && [...launchersOf(piece)].some((id) => u.vessels.get(id)?.underRange)) piece.underRange = true;
}

/** The pad an impact point threatens: another vehicle stands on it at `tick` (the timetable is one line of ticks across all clocks). */
function threatenedPad(u: UniverseCore, rec: VesselRec, tick: number, impact: { latitude: number; longitude: number }): PadRec | null {
  const own = launchersOf(rec);
  for (const pad of padsOf(u).values()) {
    if (pad.bodyId !== rec.bodyId || pad.key === rec.pad || !inKeepOut(u, pad, impact)) continue;
    const at = pad.timetable.at(tick);
    const there = at?.vesselId != null && !own.has(at.vesselId) ? u.vessels.get(at.vesselId) : undefined;
    if (there && standsOnPad(there)) return pad;
  }
  return null;
}

/**
 * RANGE SAFETY, at a look of the host of the vessel's island. `altitude` over the reference sphere; `falling`: it comes
 * down; `impact`: where it would come down if nothing acted on it from here on. True when it was destroyed: a journaled
 * `destruct` input of its island, and a notice that says so. While it climbs nothing is said: the impact point of a
 * launch that goes well sweeps over the pads beside its own.
 */
export function rangeSafety(u: UniverseCore, vesselId: string, altitude: number, falling: boolean, impact: { latitude: number; longitude: number } | null): boolean {
  const rec = u.vessels.get(vesselId);
  const island = rec?.islandId ? u.islandRec(rec.islandId) : null;
  if (!rec || !island || !rec.underRange || altitude >= u.rules.pads.rangeSafetyAltitude) return false;
  const pad = impact && falling ? threatenedPad(u, rec, island.tick, impact) : null;
  if (!pad) {
    rec.rangeWarnedTick = null;
    return false;
  }
  const pilots = u.pilotsAboard(vesselId).map((p) => p.accountId);
  if (rec.rangeWarnedTick === null) {
    rec.rangeWarnedTick = island.tick;
    if (pilots.length > 0) u.effect({ kind: 'notice', accountIds: pilots, notice: 'range', text: `RANGE: you fall toward pad ${pad.padId}, where another vehicle stands: turn away, or the range destroys the craft`, vesselIds: [vesselId], untilUpMs: null });
  }
  if (island.tick - rec.rangeWarnedTick < ticksOf(u.rules.pads.rangeWarning)) return false;
  islandInput(u, island, { ...stamp(island), kind: 'destruct', vesselId });
  u.effect({ kind: 'notice', accountIds: pilots, notice: 'range', text: `RANGE SAFETY: destroyed, it was falling on the vehicle that stands on pad ${pad.padId}`, vesselIds: [vesselId], untilUpMs: null });
  u.effect({ kind: 'log', what: 'rangeSafety', detail: `${vesselId} over ${pad.key}` });
  return true;
}

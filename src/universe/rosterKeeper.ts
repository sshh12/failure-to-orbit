/**
 * THE WORLD'S THINGS WHILE SOMEBODY USES THEM. At home a thing is a formula (@/sim/world/roster) and costs nothing. Whoever takes a
 * station of one makes a vessel of it where the formula has it; left alone and out of everybody's sight it is a formula again. It
 * never comes or goes before anybody's eyes, at neither end: not where it was left, nor where it goes.
 *
 * What was destroyed is replaced some minutes later under the next number: a name in a log or in somebody's list means one thing for ever.
 *
 * Nothing here has a timer. It is looked at while somebody is there to see the outcome, and what should have gone home while the server
 * slept is home when the first player looks.
 */
import { WORLD_OWNER, type CraftId } from '@/core/contracts/ids';
import type { RosterEntry, RosterSlot } from '@/core/contracts/things';
import type { DocumentFormat } from '@/core/contracts/versions';
import { craftOfView, type View } from '@/core/contracts/view';
import { thingsOf } from '@/core/defs/world';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { dirFromLatLon, fixedPosition } from '@/sim/frames/bodyFrames';
import { assembleVessel, parseSoloId, setRooted, soloIdFor, type Vessel } from '@/sim/vessel';
import { craftIdOf } from '@/sim/world/roster';
import { findCraft } from './access';
import type { UniverseCore } from './core';
import { footprintOf, groundBetween, standing, type Footing } from './footprint';
import { rowRadius } from './host/states';
import { appeared } from './islands';
import { capAllowsLaunch } from './keep';
import { isCraft } from './kinds';
import { TPS, type Craft, type VesselRec } from './records';
import { removeVessel } from './removal';
import { inBody } from './spots';
import type { GroundDue } from './stands';

/** A place is filled again this long after its thing was lost, ms of up-time. */
const RESTOCK_MS = 5 * 60_000;
/** While somebody uses a thing it is written down as used no more often than this, ms. */
const USED_MS = 30_000;

export const ROSTER_SLOT_DOCUMENT: DocumentFormat<RosterSlot & { format: 1 }> = {
  kind: 'rosterSlot',
  format: 1,
  upgrade: {},
  check(doc): doc is RosterSlot & { format: 1 } {
    const { entry, k, n, state, sinceUpMs } = (doc ?? {}) as Partial<RosterSlot>;
    return typeof entry === 'string' && Number.isInteger(k) && Number.isInteger(n) && (state === 'home' || state === 'out' || state === 'away') && typeof sinceUpMs === 'number';
  },
};

/** Where somebody looks from, in the axes that turn with a body. */
export interface Eye {
  body: string;
  p: Vec3;
}

type Refused = { ok: false; reason: string };
const refuse = (reason: string): Refused => ({ ok: false, reason });

const entryOf = (u: UniverseCore, id: string): RosterEntry => u.defs.world!.roster[id]!;
const nameOf = (u: UniverseCore, e: RosterEntry): string => e.name ?? u.defs.vehicles[e.vehicle]!.name;
const slotsOf = (u: UniverseCore, e: RosterEntry): Readonly<RosterSlot>[] => Array.from({ length: thingsOf(e) }, (_, k) => u.roster.slot(e.id, k));
const nextOf = (u: UniverseCore, e: RosterEntry): number => Math.max(...slotsOf(u, e).map((s) => s.n)) + 1;

/** (An untouched world has no slots: one that is as the data has it is not written down.) */
function put(u: UniverseCore, e: RosterEntry, k: number, n: number, state: RosterSlot['state'], sinceUpMs = u.up): void {
  const key = `${e.id}/${k}`;
  if (state === 'home' && n === k) u.slots.delete(key);
  else u.slots.set(key, { entry: e.id, k, n, state, sinceUpMs });
}

// -------------------------------------------------------------------------------------------------- as a vessel

/** Each vehicle as its file builds it, to be measured: nobody flies this one. */
const measures = new WeakMap<object, Map<string, Vessel>>();
function measureOf(u: UniverseCore, vehicle: string): Vessel {
  let known = measures.get(u.defs);
  if (!known) measures.set(u.defs, (known = new Map()));
  let vessel = known.get(vehicle);
  if (!vessel) known.set(vehicle, (vessel = assembleVessel(u.defs, vehicle)));
  return vessel;
}

/** A craft that the world's own data puts there. */
export const isThing = (u: Pick<UniverseCore, 'defs'>, craft: Pick<Craft, 'craftId' | 'ownerId'>): boolean => craft.ownerId === WORLD_OWNER && Object.hasOwn(u.defs.world?.roster ?? {}, craft.craftId.split('#', 1)[0]!);

/** One of the world's things, new from its file, under the id its row has. */
export function builtThing(u: Pick<UniverseCore, 'defs'>, craft: Pick<Craft, 'craftId' | 'vehicleId' | 'name' | 'joinedTick'>, vesselId: string): Vessel {
  const vessel = assembleVessel(u.defs, craft.vehicleId, { craft: { craftId: craft.craftId, ownerId: WORLD_OWNER, name: craft.name, joinedTick: craft.joinedTick } });
  const count = parseSoloId(vesselId)?.count;
  if (vesselId !== vessel.id && count !== undefined) {
    const own = vessel.crafts[0]!;
    own.solo = vessel.id = vesselId;
    setRooted(own, vessel.parts.find((p) => p.instanceId === own.root)!, count);
  }
  return vessel;
}

/** The id of the next vessel a thing is. No id is used twice, and a thing goes out again and again: each time after the first it bears the next id of a craft that is alone again. */
function vesselIdFor(u: UniverseCore, craft: CraftId, vehicle: string): string {
  if (!u.issuedIds.has(craft)) return craft;
  for (let m = 2; ; m++) {
    const id = soloIdFor(craft, rootOf(u, vehicle), m);
    if (!u.issuedIds.has(id)) return id;
  }
}

const rootOf = (u: UniverseCore, vehicle: string): string => u.defs.vehicles[vehicle]!.parts.find((p) => p.parent === null)!.id;

/** Something of it broke off: what breaks off the next vessel of this craft would bear the names of these pieces. */
function shedPieces(u: UniverseCore, craft: CraftId, vehicle: string, vesselId: string): boolean {
  const count = parseSoloId(vesselId)?.count ?? 1;
  return u.defs.vehicles[vehicle]!.parts.some((p) => u.issuedIds.has(soloIdFor(craft, p.id, 1))) || u.issuedIds.has(soloIdFor(craft, rootOf(u, vehicle), count + 1));
}

/** Where a thing stands at its place `k`, as a row at rest has it; null: the place is under way, or its ground is not loaded. */
function restingAt(u: UniverseCore, e: RosterEntry, k: number): { bodyId: string; p: Vec3; r: Vec3; foot: Footing } | null {
  const home = u.roster.homePose(e.id, k, u.liveTick());
  if (!home || home.frame.kind !== 'body' || v3.len(home.v) > 0) return null;
  const { p, q, frame } = home;
  const far = v3.len(p);
  const r = { x: Math.asin(p.z / far), y: Math.atan2(p.y, p.x), z: far - u.system.body(frame.body).radius };
  return { bodyId: frame.body, p, r, foot: { reach: footprintOf(measureOf(u, e.vehicle), q, r.x, r.y), on: [], by: [], q: standing(q) } };
}

/** Ground without which nobody can say where a thing at home stands. Null: none, or it is not at home. */
export function groundUnder(u: UniverseCore, craft: CraftId): { body: string; dir: Vec3 } | null {
  const slot = u.roster.find(craft);
  return slot?.state === 'home' ? u.roster.groundDue(slot.entry, slot.k) : null;
}

// ------------------------------------------------------------------------------------------- what stands where

export const reachOf = (rec: VesselRec): number => (rec.foot ? Math.max(...rec.foot.reach) : rec.radius);

/** What stands within `reach` of a point of a body, as far along the ground as each itself reaches. Its height is not asked: that of the ground there may not be known. */
export function standsNear(u: UniverseCore, body: string, dir: Vec3, reach: number): VesselRec[] {
  const { radius } = u.system.body(body);
  const ids = new Set(u.resting.around(body, Math.asin(dir.z), Math.atan2(dir.y, dir.x), reach + u.resting.widestOn(body)));
  for (const island of u.islands.values()) if (!island.dissolved) for (const id of island.vessels) ids.add(id);
  return [...ids].sort().flatMap((id) => {
    const rec = u.vessels.get(id);
    return rec && rec.landed && rec.status !== 'tombstone' && rec.bodyId === body && v3.dist(dirFromLatLon(rec.x, rec.y), dir) * radius < reach + reachOf(rec) ? [rec] : [];
  });
}

interface Stall {
  name: string;
  dir: Vec3;
  reach: number;
}

/** Where on a body place `k` of an entry is, whether the ground there is loaded or not: one, or none. */
function stallOn(u: UniverseCore, body: string, e: RosterEntry, k: number): Stall[] {
  const at = u.roster.homeInBody(e.id, k, u.liveTick());
  const near = at ? { body: at.body, dir: v3.normalize(at.p) } : u.roster.groundDue(e.id, k);
  return near?.body === body ? [{ name: nameOf(u, e), dir: near.dir, reach: rowRadius(measureOf(u, e.vehicle)) }] : [];
}

/** The world's things that are at home on a body. */
export const homesOn = (u: UniverseCore, body: string): Stall[] => u.roster.entries.flatMap((e) => slotsOf(u, e).flatMap((s) => (s.state === 'home' ? stallOn(u, body, e, s.k) : [])));

/** Whoever is about on foot walks up to things that stand so far away before it is looked again, m. */
const WALK = 200;

/** Ground without which nobody can say where the things at home stand that somebody on foot is near. */
export function groundsAbout(u: UniverseCore): GroundDue[] {
  const walkers = [...u.persons.values()].flatMap((p) => (p.island === null ? [] : (u.present?.whereIs(p.doc.id) ?? [])));
  if (walkers.length === 0) return [];
  const dues = u.roster.entries.flatMap((e) => slotsOf(u, e).flatMap((s) => (s.state === 'home' ? (u.roster.groundDue(e.id, s.k) ?? []) : [])));
  return dues.filter(({ body, dir }) => walkers.some((w) => w.bodyId === body && v3.dist(v3.normalize(w.p), dir) * u.system.body(body).radius < WALK));
}

/** The places the world's things have on the ground of a body, also of those that are out. */
export const stallsOn = (u: UniverseCore, body: string): Stall[] => u.roster.entries.flatMap((e) => ('at' in e.home ? slotsOf(u, e).flatMap((s) => stallOn(u, body, e, s.k)) : []));

// -------------------------------------------------------------------------------------------------------- taken

/**
 * A thing at home becomes a vessel, where it stands and as it stands. It stays the world's. `cameras`: see `tendRoster`; `tick`: where
 * the island stands that takes it.
 *
 * What is under way, and what stands on something under way, is not taken: a vessel of its own would have nothing to swim or stand on.
 */
export function wake(u: UniverseCore, craftId: CraftId, cameras: readonly Eye[] = [], tick = u.liveTick()): { ok: true; rec: VesselRec } | Refused {
  const slot = u.roster.find(craftId);
  if (!slot || slot.state !== 'home') return refuse('No such ship');
  const e = entryOf(u, slot.entry);
  const name = nameOf(u, e);
  const at = restingAt(u, e, slot.k);
  if (!at) return refuse(groundUnder(u, craftId) ? `The ground under ${name} is still being loaded: try again in a moment` : `${name} is under way: it cannot be taken from here`);
  if (!mayGoOut(u, e, cameras)) return refuse(`Every ${u.defs.vehicles[e.vehicle]!.name} of this place is out: try again when one is back`);
  const cap = capAllowsLaunch(u);
  if (!cap.ok) return cap;
  const vessel = measureOf(u, e.vehicle);
  const command = vessel.parts.some((p) => p.modules.some((m) => m.type === 'command'));
  const craft: Craft = { craftId, parent: null, ownerId: WORLD_OWNER, vehicleId: e.vehicle, name, command, station: false, advanceLimit: null, abandonedBy: null, joinedTick: tick };
  const rec = u.addVessel({ id: vesselIdFor(u, craftId, e.vehicle), kind: 'ship', crafts: [craft], tick, bodyId: at.bodyId, landed: true, r: at.r, v: v3.zero(), radius: rowRadius(vessel), massKg: vessel.mp.mass, foot: at.foot });
  put(u, e, slot.k, slot.n, 'out');
  appeared(u, rec, u.live.id);
  return { ok: true, rec };
}

/** There is room for another of an entry outside. At its limit the one unused longest is put away first, if nobody sees it go. */
function mayGoOut(u: UniverseCore, e: RosterEntry, cameras: readonly Eye[]): boolean {
  const out = slotsOf(u, e).filter((s) => s.state === 'out');
  if (out.length < e.out) return true;
  const eyes = [...cameras, ...eyesIn(u)];
  const idle = out.flatMap((s) => findCraft(u, craftIdOf(e.id, s.n))?.rec ?? []).filter((rec) => !inUse(u, rec) && !seen(eyes, e, placeOf(u, rec)));
  idle.sort((a, b) => a.expiryBaseWallMs - b.expiryBaseWallMs || (a.id < b.id ? -1 : 1));
  // (Whoever asks stands where these are at home, and would see it come back.)
  return idle.some((rec) => goHome(u, rec, eyes, true));
}

// --------------------------------------------------------------------------------------------------- left again

/** Where a row is, in the axes that turn with its body. */
const placeOf = (u: UniverseCore, rec: VesselRec): Eye => ({
  body: rec.bodyId,
  p: rec.landed ? fixedPosition(rec.x, rec.y, u.system.body(rec.bodyId).radius + rec.z) : quat.rotateInv(u.system.orientation(rec.bodyId, rec.headTick / TPS), { x: rec.x, y: rec.y, z: rec.z }),
});

const seen = (eyes: readonly Eye[], e: Pick<RosterEntry, 'sight'>, at: Eye): boolean => eyes.some((eye) => eye.body === at.body && v3.dist(eye.p, at.p) < e.sight);

/** Whoever is in the world sees what is about them, whatever time they are at. */
function eyesIn(u: UniverseCore): Eye[] {
  const out: Eye[] = [];
  for (const p of u.pilots.values()) {
    // (A goal flies with nobody aboard: it looks at nothing.)
    const rec = p.kind === 'goal' || p.vesselId === null ? null : u.vessel(p.vesselId);
    if (rec) out.push(placeOf(u, rec));
  }
  for (const [id, { doc, island, goneUpMs }] of u.persons) {
    if (goneUpMs !== null && island === null) continue;
    const at = u.present?.whereIs(id);
    const eye = at ? { body: at.bodyId, p: at.p } : inBody(u, doc.frame, doc.p);
    if (eye) out.push(eye);
  }
  return out;
}

/** Where a camera is that stands somewhere without its player: null: it goes with them, or with nothing that is there. */
export function eyeOfView(u: UniverseCore, view: View): Eye | null {
  const craft = craftOfView(view);
  if (craft !== null) {
    const row = findCraft(u, craft)?.rec;
    if (row) return placeOf(u, row);
    const room = u.towns?.frame({ kind: 'part', craft, part: '' });
    if (room) return { body: room.bodyId, p: room.p };
    const home = u.roster.find(craft);
    const at = home && u.roster.homeInBody(home.entry, home.k, u.liveTick());
    return at && { body: at.body, p: at.p };
  }
  if (view.mode !== 'free' || view.frame.kind === 'part') return null;
  const p = v3.fromTuple(view.pos);
  return { body: view.frame.body, p: view.frame.kind === 'body' ? p : quat.rotateInv(u.system.orientation(view.frame.body, u.liveTick() / TPS), p) };
}

/** Somebody walks or sits in a vessel. */
export function hasPeople(u: UniverseCore, rec: VesselRec): boolean {
  if (u.pilotsAboard(rec.id, true).length > 0) return true;
  for (const { doc, island, goneUpMs } of u.persons.values()) {
    const { frame } = doc;
    if ((goneUpMs === null || island !== null) && frame.kind === 'part' && rec.crafts.some((c) => c.craftId === frame.craft)) return true;
  }
  return false;
}

/** Somebody owns a craft of the vessel. */
const isOwned = (u: UniverseCore, vesselId: string): boolean => u.vessels.get(vesselId)?.crafts.some((c) => c.ownerId !== WORLD_OWNER) === true;

/** An island has it, somebody is in it, it is joined to something, or it lies on something of somebody's: it is not left standing about. */
const inUse = (u: UniverseCore, rec: VesselRec): boolean => rec.status !== 'passive' || rec.reservation !== null || rec.crafts.length > 1 || (rec.foot !== null && rec.foot.on.some((id) => isOwned(u, id))) || hasPeople(u, rec);

const carriesAnything = (u: UniverseCore, rec: VesselRec): boolean => [...u.vessels.values()].some((o) => o.status !== 'tombstone' && o.foot !== null && o.foot.on.includes(rec.id));

/** Taken, and not moved: whoever laid out the stands gave each its room, and a footprint is wider than the thing. */
function atItsPlace(u: UniverseCore, rec: VesselRec): boolean {
  const slot = rec.crafts.length === 1 && isThing(u, rec.crafts[0]!) ? u.roster.find(rec.crafts[0]!.craftId) : null;
  const at = slot && restingAt(u, entryOf(u, slot.entry), slot.k);
  return at !== null && at.bodyId === rec.bodyId && v3.dist(at.p, placeOf(u, rec).p) < 1;
}

/** The same of a place whose ground is not loaded, because nobody is about it: nothing at all may stand there, at whatever height. */
function farFree(u: UniverseCore, e: RosterEntry, k: number, eyes: readonly Eye[] | null, but: VesselRec | null): boolean {
  const spot = 'at' in e.home ? u.roster.spot(u.defs.world!.places[e.home.at]!, k) : null;
  if (!spot || !('unloaded' in spot)) return false;
  const { body, dir } = spot.unloaded;
  if (eyes !== null && eyes.some((eye) => eye.body === body && v3.dist(v3.scale(dir, v3.len(eye.p)), eye.p) < e.sight)) return false;
  return standsNear(u, body, dir, rowRadius(measureOf(u, e.vehicle))).every((rec) => rec === but);
}

/** Nobody sees place `k` of an entry, and nothing stands where its thing will (`but`: itself). */
function placeFree(u: UniverseCore, e: RosterEntry, k: number, eyes: readonly Eye[] | null, but: VesselRec | null): boolean {
  const at = restingAt(u, e, k);
  if (!at) return farFree(u, e, k, eyes, but);
  if (eyes !== null && seen(eyes, e, { body: at.bodyId, p: at.p })) return false;
  const radius = rowRadius(measureOf(u, e.vehicle));
  const there = { id: '', status: 'passive' as const, mergedInto: null, landed: true, bodyId: at.bodyId, x: at.r.x, y: at.r.y, z: at.r.z, radius, foot: at.foot, pad: null };
  return u.resting.nearFixed(at.bodyId, at.p, radius + u.resting.widestOn(at.bodyId)).every((id) => {
    const rec = u.vessels.get(id);
    return !rec || rec === but || atItsPlace(u, rec) || groundBetween(u.system.body(at.bodyId).radius, there, rec) >= 0;
  });
}

/**
 * Its vessel is no more, and it is at its place again; where something stands there, or somebody looks on, at another empty one of its
 * entry. False: there is none now. `eyes` null: whoever looks on sees it go. `anyhow`: with no such place it is gone from here all the
 * same, and at home as soon as nobody would see it come.
 */
export function goHome(u: UniverseCore, rec: VesselRec, eyes: readonly Eye[] | null, anyhow = false): boolean {
  const craft = rec.crafts[0]!;
  const slot = u.roster.find(craft.craftId);
  if (!slot || slot.state !== 'out' || rec.reservation !== null || carriesAnything(u, rec)) return false;
  const e = entryOf(u, slot.entry);
  const places = slotsOf(u, e).filter((s) => s.state !== 'home').sort((a, b) => Number(b.k === slot.k) - Number(a.k === slot.k) || a.k - b.k);
  const to = places.find((s) => placeFree(u, e, s.k, eyes, rec));
  if (!to && !anyhow) return false;
  const n = shedPieces(u, craft.craftId, e.vehicle, rec.id) ? nextOf(u, e) : slot.n;
  removeVessel(u, rec, 'recovered', true);
  if (!to) {
    put(u, e, slot.k, n, 'away', Math.max(0, u.up - RESTOCK_MS));
    return true;
  }
  // (Whoever stood there first has the place it leaves empty.)
  if (to.k !== slot.k) put(u, e, slot.k, to.n, to.state, to.sinceUpMs);
  put(u, e, to.k, n, 'home');
  return true;
}

/** What is out is brought home, given up or replaced, as far as nobody sees it. `cameras`: where anybody looks from whose person is not there. */
export function tendRoster(u: UniverseCore, cameras: readonly Eye[]): void {
  const due = [...u.slots.entries()].filter(([, s]) => s.state !== 'home').sort(([a], [b]) => (a < b ? -1 : 1));
  if (due.length === 0) return;
  const eyes = [...cameras, ...eyesIn(u)];
  for (const [key] of due) {
    // (One that came home to another's place has moved that one's slot.)
    const s = u.slots.get(key);
    const e = s && u.defs.world?.roster[s.entry];
    if (!s) continue;
    if (!e || s.k >= thingsOf(e)) u.slots.delete(key);
    else if (s.state === 'out') tendOut(u, e, s, eyes);
    else if (s.state === 'away' && u.up - s.sinceUpMs >= RESTOCK_MS && placeFree(u, e, s.k, eyes, null)) put(u, e, s.k, s.n, 'home');
  }
}

function tendOut(u: UniverseCore, e: RosterEntry, s: RosterSlot, eyes: readonly Eye[]): void {
  const found = findCraft(u, craftIdOf(e.id, s.n));
  if (!found || !isCraft(u, found.craft)) return put(u, e, s.k, nextOf(u, e), 'away');
  const { rec } = found;
  if (inUse(u, rec)) {
    // (What is in an island is used until it leaves that: `leftEveryIsland` says when.)
    if (rec.status === 'passive' && u.wall - rec.expiryBaseWallMs >= USED_MS) {
      rec.expiryBaseWallMs = u.wall;
      u.touchRow(rec);
    }
  } else if (u.wall - rec.expiryBaseWallMs >= e.idle * 1000 && !seen(eyes, e, placeOf(u, rec))) goHome(u, rec, eyes);
}

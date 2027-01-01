/**
 * THE WORLD A PLAN IS GIVEN (`PlanWorld`), made here for whoever has a universe: the server and practice say where their craft are and
 * which towns stand, and everything that follows from that is worked out once and the same for both. Where things are on the ground is
 * said in the axes that turn with their body, for as long as a thing stands, floats or sails; what flies is said in orbit axes.
 */
import type { BodyDef, DefLibrary, LaunchSiteDef, PartDef } from '@/core/contracts/defs';
import type { FrameRef, Motion, Pose } from '@/core/contracts/frames';
import type { CraftId, PartKey, SettlementId } from '@/core/contracts/ids';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { Errand, PlaceRef, PlanWorld, Resolved, SeenCraft, SeenThing, Strip } from '@/core/contracts/plan';
import type { SettlementDoc, SettlementModule } from '@/core/contracts/settlement';
import type { TerrainProvider } from '@/core/contracts/terrain';
import type { Booking } from '@/core/contracts/things';
import { latLonToDir } from '@/core/geo/cubeSphere';
import { calmsOf } from '@/core/geo/oceanSwell';
import { tangentFrame } from '@/core/geo/tangentPlane';
import { quat, type Quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { BodySystem } from '@/sim/bodies';
import { dirFromLatLon } from '@/sim/frames/bodyFrames';
import { makeOrbit, propagate } from '@/sim/orbit';
import { standing } from '@/sim/settlement/build';
import { makersFor } from '@/sim/settlement/makers';
import { inSlot, keepOut, resolveSlot } from '@/sim/settlement/plan';
import { landed } from '@/sim/support/hold';
import { assembleVessel, structureOf, type Vessel } from '@/sim/vessel';
import { findPart } from '@/sim/vessel/ids';
import { carried, craftIdOf, type WorldRoster } from '@/sim/world/roster';
import { directed, pointAt, stripsOfSite, stripsOfVehicle } from '@/sim/world/strips';
import type { Wall } from '@/sim/world/walls';
import { hasGround } from './body';
import type { Built, Country, Use } from './country';
import { feelerOf, type Lie } from './lie';
import { type Atlas, type Grounds, keptIn, roomsOver, routesOver } from './routes';
import { extentOf, isWith, portsSeen } from './state';
import { groundOf } from './world';

/** Craft further away than this, m, are in nobody's way. */
const NEAR = 1000;
/** Sites and towns further from both ends of a way than this, m, have no road on it. */
const ROADS = 50e3;
/** Slower than this over the ground, m/s, a thing on it stands. */
const STANDS = 0.05;
/** What stands about a way is looked for so far round it, m, and no farther than this from its middle. */
const ROUND = 150;
const FAR = 2000;

/** Where a craft is and what it consists of, for a plan that is not its own. */
export interface CraftAt {
  vessel: Vessel;
  /** Which of the craft joined together. */
  craft: number;
  body: string;
  /** Of the vessel's origin, about its body, in axes that do not turn. */
  r: Vec3;
  v: Vec3;
  q: Quat;
  /** The tick it is there at: that which was asked for, or the last at which anybody knows. */
  tick: number;
}

export interface WorldDeps {
  defs: DefLibrary;
  system: BodySystem;
  terrain: TerrainProvider;
  liveTick(): number;
  /** Any craft that is out, at a tick or as near to it as is known. */
  craftAt(id: CraftId, tick: number): CraftAt | null;
  /** One craft of each vessel that may be within `reach` metres of a point about a body at a tick, but of the one `but` is part of. */
  about(body: string, r: Vec3, tick: number, reach: number, but: CraftId): Iterable<CraftId>;
  /** What the goal that flies a craft, or one joined to it, does at another. Without it no goal flies anything here but the one that asks. */
  errand?(id: CraftId): Errand | null;
  /** The town or station of that name as it stands now. */
  town(id: SettlementId): SettlementDoc | null;
  /** All towns and stations. */
  towns(): readonly SettlementDoc[];
  /** Up-time now, ms: by which a slot is somebody's. */
  upMs(): number;
  /** The world's own things while nobody uses them, and its places. */
  roster: WorldRoster;
  /** Whether nothing stands or lies on the ground within `distance` metres of a place, on whatever clock. */
  empty(body: string, lat: number, lon: number, distance: number): boolean;
  free(place: Booking['place'], span: Booking['span']): boolean;
}

/** Its centre of mass, by which every distance between two craft is reckoned. */
const middleOf = ({ vessel, r, q }: CraftAt): Vec3 => v3.add(r, quat.rotate(q, vessel.mp.com));

/** It stands, floats or sails: its ground carries it round with it. */
const isDown = ({ vessel }: CraftAt): boolean => vessel.hold !== null || vessel.surface !== 'none' || vessel.contact.waterSubmersion > 0;

const utOf = (tick: number): number => tick / TICKS_PER_SECOND;

/** How a craft that is down lies and moves in the axes that turn with its body, at its own tick. */
function onBody(system: BodySystem, { vessel, body, r, v, q, tick }: CraftAt): Motion {
  const turned = system.orientation(body, utOf(tick));
  const spin = system.spin(body);
  const own = quat.normalize(quat.mul(quat.conj(turned), q));
  return {
    p: quat.rotateInv(turned, r),
    q: own,
    v: quat.rotateInv(turned, v3.sub(v, v3.cross(spin, r))),
    w: v3.sub(vessel.w, quat.rotateInv(q, spin)),
  };
}

/** A thing on the ground or the water `dt` seconds on: straight ahead over the round of its body, as level as it was. */
function further(m: Motion, dt: number): Motion {
  const axis = v3.cross(m.p, m.v);
  const over = v3.lenSq(m.p);
  if (dt === 0 || v3.len(m.v) < STANDS) return m;
  const turn = quat.fromRotVec(v3.scale(axis, dt / over));
  return { p: quat.rotate(turn, m.p), q: quat.normalize(quat.mul(turn, m.q)), v: quat.rotate(turn, m.v), w: m.w };
}

/** A craft as it will be at a tick, by where it is known to be: what is down goes with its body, what flies falls. */
export function carry(system: BodySystem, at: CraftAt, tick: number): CraftAt {
  if (at.tick === tick) return at;
  const { vessel, body } = at;
  if (isDown(at)) {
    const m = further(onBody(system, at), utOf(tick - at.tick));
    const turned = system.orientation(body, utOf(tick));
    const r = quat.rotate(turned, m.p);
    return { ...at, tick, r, v: v3.add(quat.rotate(turned, m.v), v3.cross(system.spin(body), r)), q: quat.normalize(quat.mul(turned, m.q)) };
  }
  // (Its centre of mass falls; it keeps the way it points.)
  const arm = quat.rotate(at.q, vessel.mp.com);
  const swing = quat.rotate(at.q, v3.cross(vessel.w, vessel.mp.com));
  const { r, v } = propagate(makeOrbit(body, system.body(body).mu, v3.add(at.r, arm), v3.add(at.v, swing), utOf(at.tick)), utOf(tick));
  return { ...at, tick, r: v3.sub(r, arm), v: v3.sub(v, swing) };
}

/** A craft, and all it is joined to, as what one may run into. */
export function thingAt(at: Pick<CraftAt, 'vessel' | 'r' | 'v' | 'q'>): SeenThing {
  const { lo, hi } = extentOf(at.vessel);
  return { r: at.r, v: at.v, q: at.q, box: { at: v3.toTuple(v3.lerp(lo, hi, 0.5)), half: v3.toTuple(v3.scale(v3.sub(hi, lo), 0.5)) } };
}

/** A craft as others see it. */
export function seenAs(at: CraftAt): SeenCraft {
  const { vessel, craft, body, v, q } = at;
  const { com } = vessel.mp;
  const hull = vessel.parts.flatMap((p) => p.def.modules).find((m) => m.type === 'hull');
  return {
    r: middleOf(at), v: v3.add(v, quat.rotate(q, v3.cross(vessel.w, com))), q, w: { ...vessel.w }, body, radius: structureOf(vessel).boundingRadius, ports: portsSeen(vessel, craft),
    ...(hull && { waterline: { length: hull.waterline.length, beam: hull.waterline.beam } }),
  };
}

/** Compass heading of a direction at a point of a body, rad. */
function headingOf(p: Vec3, way: Vec3): number {
  const { east, north } = tangentFrame(v3.normalize(p));
  const a = Math.atan2(v3.dot(way, east), v3.dot(way, north));
  return a < 0 ? a + 2 * Math.PI : a;
}

/** A part of something, how it lies in the axes that turn with its body, and what its craft is one of. */
interface Placed {
  key: PartKey;
  body: string;
  at: Motion;
  vehicle: string;
  /** Rides on nothing but its own keel or wheels, or on something that does. */
  loose: boolean;
}

const countries = new WeakMap<DefLibrary, Map<string, Country>>();
/** The ground of the same places as it was felt: it is the provider's. */
const lies = new WeakMap<TerrainProvider, Map<string, Lie>>();

function mapOf<K extends object, T>(all: WeakMap<K, Map<string, T>>, of: K): Map<string, T> {
  let known = all.get(of);
  if (known === undefined) all.set(of, (known = new Map()));
  return known;
}

const built = new WeakMap<DefLibrary, Map<string, Vessel>>();

/** What a craft takes up on the ground: the sides of its box that are not its height, round the axis that is nearest to upright. */
function footOf(vessel: Vessel, p: Vec3, q: Quat): Vec3[] {
  const { lo, hi } = extentOf(vessel);
  const up = quat.rotateInv(q, v3.normalize(p));
  const axes = (['x', 'y', 'z'] as const).slice().sort((a, b) => Math.abs(up[a]) - Math.abs(up[b]));
  const [a, b] = axes as ['x', 'y', 'z'];
  return ([[0, 0], [1, 0], [1, 1], [0, 1]] as const).map(([i, k]) => {
    const c = v3.lerp(lo, hi, 0.5);
    c[a] = i === 0 ? lo[a] : hi[a];
    c[b] = k === 0 ? lo[b] : hi[b];
    return v3.normalize(v3.add(p, quat.rotate(q, c)));
  });
}

const AT_ORIGIN: Motion = { p: v3.zero(), q: quat.identity(), v: v3.zero(), w: v3.zero() };

/** The universe as an argument of the planner. */
export function worldOf(deps: WorldDeps): PlanWorld & { ways: Grounds } {
  const { defs, system, terrain, liveTick, about, town, towns, roster, empty, free } = deps;
  const make = makersFor(defs);
  /** (One for all of its kind, to be looked at only.) */
  const builtAs = (vehicle: string): Vessel => keptIn(mapOf(built, defs), vehicle, () => assembleVessel(defs, vehicle));
  const loaded = (body: string, dir: Vec3): boolean => terrain.bodyLoaded(body) && terrain.residency(body, dir).complete;
  const craftAt = (id: CraftId, tick: number): CraftAt | null => {
    const at = deps.craftAt(id, tick);
    return at && carry(system, at, tick);
  };

  /** (Ground that is not in has no height to stand at.) */
  const onGround = (body: string, up: Vec3, heading: number | null): Resolved | null => {
    const def = defs.bodies[body];
    if (!def || !terrain.bodyLoaded(body)) return null;
    return { frame: { kind: 'body', body }, p: v3.scale(up, def.radius + terrain.stableHeightAt(body, up, 0)), v: v3.zero(), up, heading, strip: null, moving: false };
  };

  // ---------------------------------------------------------------------------------------------- what stands, floats or sails

  /** A part of something that is down: of a craft that is out, of a thing of the world at home, of a town. `part` null: its root. */
  const placed = (craft: CraftId, part: string | null, tick: number): Placed | null => {
    const out = craftAt(craft, tick);
    if (out !== null) {
      if (!isDown(out)) return null;
      const { vessel, craft: i, body } = out;
      const own = vessel.crafts[i]!;
      const key = { craft, part: part ?? own.root };
      const p = vessel.parts[findPart(vessel, key)];
      const at = onBody(system, out);
      const loose = vessel.hold === null ? vessel.surface === 'splashed' || v3.len(at.v) >= STANDS : !landed(vessel);
      return p ? { key, body, at: carried(at, { p: p.pos, q: p.rot }, AT_ORIGIN), vehicle: own.vehicleId, loose } : null;
    }
    const home = roster.find(craft);
    if (home !== null && home.state === 'home' && craftIdOf(home.entry, home.n) === craft) {
      const { vehicle, home: where } = roster.entries.find((e) => e.id === home.entry)!;
      const key = { craft, part: part ?? defs.vehicles[vehicle]!.parts.find((p) => p.parent === null)!.id };
      const at = roster.inBody({ frame: { kind: 'part', ...key }, ...AT_ORIGIN }, tick);
      return at && { key, body: at.body, at, vehicle, loose: 'route' in where || 'on' in where };
    }
    for (const doc of towns()) {
      const m = doc.modules.find((x) => x.craft === craft);
      const pose = m && partOfModule(m, part ?? m.root);
      if (m && pose) return { key: { craft, part: part ?? m.root }, body: doc.body, at: { ...AT_ORIGIN, ...pose }, vehicle: m.vehicle, loose: false };
    }
    return null;
  };

  /** Where a part of a module lies in the axes that turn with the body. */
  const partOfModule = (m: SettlementModule, part: string): Pose | null => {
    const own = standing(m, make).sets.find((x) => x.part === part);
    if (!own) return null;
    const q = quat.fromTuple(m.q);
    return { p: v3.add(v3.fromTuple(m.p), quat.rotate(q, own.p)), q: quat.normalize(quat.mul(q, own.q)) };
  };

  const riding = (at: Motion, p: Vec3): { p: Vec3; v: Vec3 } => {
    const m = carried(at, { p: v3.zero(), q: quat.identity() }, { ...AT_ORIGIN, p });
    return { p: m.p, v: m.v };
  };

  /** A strip of its form, a point beside or on it, or its own place. */
  const ofCraft = ({ craft, offset, drive }: Extract<PlaceRef, { kind: 'craft' }> & { craft: CraftId }, tick: number): Resolved | null => {
    const root = placed(craft, null, tick);
    if (root === null) return drive === undefined ? inOrbit(craft, tick, offset === undefined ? null : v3.fromTuple(offset)) : null;
    const def = defs.vehicles[root.vehicle];
    const frame: FrameRef = { kind: 'body', body: root.body };
    if (drive !== undefined) {
      const strip = def && stripsOfVehicle(defs, root.vehicle).find((s) => s.id === drive);
      const deck = strip && placed(craft, strip.part, tick);
      if (!strip || !deck) return null;
      const { p: at, ahead } = pointOf(strip);
      const { p, v } = riding(deck.at, at);
      const level = v3.normalize(p);
      return {
        frame, p, v, up: outOfFloor(defs, deck, strip.id, level), heading: headingOf(p, quat.rotate(deck.at.q, ahead)), strip, moving: deck.loose, deck: { part: deck.key, at: deck.at },
        ...(strip.role === 'berth' ? { berth: { out: quayside(defs, deck, strip, level), calm: calmAt(root.body, p) } } : {}),
      };
    }
    const { p, v } = riding(root.at, offset === undefined ? v3.zero() : v3.fromTuple(offset));
    // (What stands on its tail looks nowhere.)
    const looks = def !== undefined && def.kind !== 'launcher' && def.kind !== 'spacecraft';
    return { frame, p, v, up: v3.normalize(p), heading: looks ? headingOf(p, quat.rotate(root.at.q, v3.unitY())) : null, strip: null, moving: root.loose, deck: { part: root.key, at: root.at } };
  };

  const inOrbit = (id: CraftId, tick: number, offset: Vec3 | null = null): Resolved | null => {
    const at = craftAt(id, tick);
    if (at === null) return null;
    const { vessel, craft, body, r, v, q } = at;
    let [p, moves] = [r, v];
    if (offset !== null) {
      const root = vessel.parts[findPart(vessel, { craft: id, part: vessel.crafts[craft]!.root })];
      if (!root) return null;
      const arm = v3.add(root.pos, quat.rotate(root.rot, offset));
      p = v3.add(r, quat.rotate(q, arm));
      moves = v3.add(v, quat.rotate(q, v3.cross(vessel.w, arm)));
    }
    return { frame: { kind: 'orbit', body }, p, v: moves, up: v3.normalize(p), heading: null, strip: null, moving: true };
  };

  /** The calm water a place of a body's sea is in. */
  const calmAt = (body: string, p: Vec3): NonNullable<Resolved['berth']>['calm'] => {
    const def = defs.bodies[body]!;
    const radius = def.radius + (def.ocean?.seaLevel ?? 0);
    const dir = v3.normalize(p);
    const calms = calmsOf(sitesOn(body)).map((c) => ({ ...c, off: radius * v3.dist(c.dir, dir) })).filter((c) => c.off < c.outer);
    const best = calms.sort((a, b) => a.off - b.off)[0];
    return best ? { p: v3.scale(best.dir, radius), inner: best.inner, outer: best.outer, factor: best.factor } : null;
  };

  // ---------------------------------------------------------------------------------------------- places of a site and a plan

  const sitesOn = (body: string): LaunchSiteDef[] => Object.values(defs.sites).filter((s) => s.bodyId === body);

  const ofSite = ({ site: id, id: name, from }: Extract<PlaceRef, { kind: 'strip' }>): Resolved | null => {
    const site = defs.sites[id];
    const body = site && defs.bodies[site.bodyId];
    const found = body && stripsOfSite(body, site).find((s) => s.id === name);
    if (!found) return null;
    const { id: stripId, role, width, aim, glide, levelled } = directed(found, from);
    const axis = levelled ? found.axis : found.axis.map((p) => laidOn(body, p));
    const strip: Strip = { id: stripId, role, width, aim, glide, axis: from === 'start' ? axis : [...axis].reverse() };
    const { p, ahead } = pointOf(strip);
    return { frame: { kind: 'body', body: body.id }, p, v: v3.zero(), up: v3.normalize(p), heading: headingOf(p, ahead), strip, moving: false };
  };

  /** A point of a work that is laid on the ground as it is; where that is not loaded it stays at the level of its pad. */
  const laidOn = (body: BodyDef, p: Vec3): Vec3 => {
    const dir = v3.normalize(p);
    return loaded(body.id, dir) ? v3.scale(dir, body.radius + terrain.heightAt(body.id, dir)) : p;
  };

  const ofPlace = (id: string, tick: number): Resolved | null => {
    const place = defs.world?.places[id];
    if (!place) return null;
    const spot = roster.spot(place, 0);
    if ('away' in spot) return null;
    // (Seen from afar, before its ground is there.)
    if ('unloaded' in spot) return onGround(spot.unloaded.body, spot.unloaded.dir, 'body' in place.frame ? place.headingDeg * DEG : null);
    const { frame, p, ahead, up } = spot;
    if (frame.kind === 'body') return { frame, p, v: v3.zero(), up, heading: headingOf(p, ahead), strip: null, moving: false };
    if (frame.kind !== 'part') return null;
    const deck = placed(frame.craft, frame.part, tick);
    if (deck === null) return null;
    const at = riding(deck.at, p);
    return { frame: { kind: 'body', body: deck.body }, ...at, up: quat.rotate(deck.at.q, up), heading: headingOf(at.p, quat.rotate(deck.at.q, ahead)), strip: null, moving: deck.loose, deck: { part: deck.key, at: deck.at } };
  };

  const slotOf = (settlement: SettlementId, id: string, tick: number): Resolved | { wait: string; nth: number } | null => {
    const doc = town(settlement);
    const plan = doc?.plan == null ? undefined : defs.plans?.[doc.plan];
    const at = doc && plan ? resolveSlot(doc, plan, id, defs.bodies[doc.body]!.radius) : null;
    if (doc === null || at === null) return null;
    const by = inSlot(doc, id);
    const nth = plan!.slots.findIndex((s) => s.id === id);
    if (at.kind === 'ground') {
      const place = onGround(doc.body, dirFromLatLon(at.at.lat, at.at.lon), at.at.heading);
      return place && { ...place, slot: { by, dock: null, orbit: null } };
    }
    if (at.kind === 'port') {
      const place = inOrbit(at.host.craft, tick);
      return place && { ...place, slot: { by, dock: { host: at.host, own: at.own }, orbit: null, nth } };
    }
    if (by === null && at.wait !== null) return { wait: at.wait, nth };
    // (The first piece is what says where on that orbit the station is: until it is there, no point of it is.)
    const { body, altitude, inclinationDeg } = at.orbit;
    const place = by === null ? null : inOrbit(by, tick);
    return { ...(place ?? { frame: { kind: 'orbit', body }, p: v3.zero(), v: v3.zero(), up: v3.unitZ(), heading: null, strip: null, moving: true }), slot: { by, dock: null, orbit: { altitude, incl: inclinationDeg * DEG } } };
  };

  // ---------------------------------------------------------------------------------------------- ways

  /** What of a town is driven on, and what is driven round. What ships lie at is in their way all the same. */
  const builtIn = (docs: readonly SettlementDoc[], body: BodyDef, use: Use): Built => {
    const lanes: Strip[] = [];
    const walls: Wall[] = [];
    for (const doc of docs) {
      const driven = new Set<CraftId>();
      for (const m of doc.modules) {
        if (!defs.vehicles[m.vehicle]) continue;
        for (const strip of stripsOfVehicle(defs, m.vehicle)) {
          const at = partOfModule(m, strip.part);
          if (strip.role !== 'lane' || at === null) continue;
          driven.add(m.craft);
          const { id, role, width, aim, glide, axis } = strip;
          lanes.push({ id: `${m.craft}/${id}`, role, width, aim, glide, axis: axis.map((p) => v3.add(at.p, quat.rotate(at.q, p))) });
        }
      }
      /** The stands and decks of a module, as rings on the ground: whoever is bound for one is let in. */
      const stands = (id: CraftId): Vec3[][] => {
        const m = doc.modules.find((x) => x.craft === id)!;
        return stripsOfVehicle(defs, m.vehicle).flatMap(({ id: drive, role, part }) => {
          const at = role === 'parking' || role === 'landing' ? partOfModule(m, part) : null;
          return at === null ? [] : [cornersOf(defs, m.vehicle, part, drive).map((p) => v3.normalize(v3.add(at.p, quat.rotate(at.q, p))))];
        });
      };
      const plan = doc.plan === null ? null : (defs.plans?.[doc.plan] ?? null);
      for (const { what, corners } of keepOut(doc, plan, make, deps.upMs(), body.radius, () => null)) {
        // (What nobody can touch is in nobody's way.)
        if (!corners.every(v3.isFinite) || (use !== 'sea' && 'craft' in what && driven.has(what.craft))) continue;
        const line = corners.map(v3.normalize);
        // (A place that is kept for somebody is kept for what is brought there.)
        walls.push({ line, solid: true, bridged: false, into: use === 'sea' ? [] : 'slot' in what ? [line] : stands(what.craft) });
      }
    }
    return { lanes, walls };
  };

  /** What is built near one of two places, and a point near both. */
  const nearby = (use: Use, body: BodyDef, from: Vec3, to: Vec3): { sites: LaunchSiteDef[]; docs: SettlementDoc[]; middle: Vec3 } => {
    const near = (p: Vec3): boolean => [from, to].some((end) => v3.dist(v3.normalize(end), p) * body.radius <= ROADS);
    const sites = sitesOn(body.id).filter((s) => near(latLonToDir(s.location.latDeg * DEG, s.location.lonDeg * DEG)));
    const docs = towns().filter((d) => d.site !== null && d.body === body.id && near(latLonToDir(d.site.lat, d.site.lon))).sort((a, b) => (a.id < b.id ? -1 : 1));
    const town = docs[0]?.site;
    const middle = sites[0] ? latLonToDir(sites[0].location.latDeg * DEG, sites[0].location.lonDeg * DEG) : town ? latLonToDir(town.lat, town.lon) : v3.normalize(use === 'road' ? to : v3.add(from, to));
    return { sites, docs, middle };
  };

  /** What stands about a way and may be gone again tomorrow, as walls: craft that are out, and the world's own things at home. */
  const standingAbout = (body: BodyDef, from: Vec3, to: Vec3, but: CraftId): Wall[] => {
    const tick = liveTick();
    const out = new Map<CraftId, Wall>();
    const add = (craft: CraftId, vessel: Vessel, { p, q, v }: Pick<Motion, 'p' | 'q' | 'v'>): void => {
      if (v3.len(v) < STANDS) out.set(craft, { line: footOf(vessel, p, q), solid: true, bridged: false, into: [] });
    };
    // (Of a long way only its ends: what stands in between is found by whoever comes there.)
    const all = v3.dist(from, to) / 2 + ROUND;
    for (const [middle, reach] of all <= FAR ? ([[v3.lerp(from, to, 0.5), all]] as const) : ([[from, FAR], [to, FAR]] as const)) {
      for (const id of about(body.id, quat.rotate(system.orientation(body.id, utOf(tick)), middle), tick, reach, but)) {
        const at = craftAt(id, tick);
        if (at !== null && isDown(at)) add(id, at.vessel, onBody(system, at));
      }
      for (const { entry, craft, at } of roster.near(body.id, middle, reach, tick)) if (craft !== but) add(craft, builtAs(roster.entries.find((e) => e.id === entry)!.vehicle), at);
    }
    return [...out.values()];
  };

  const ways: Grounds = {
    scene: (use, id, from, to, but) => {
      const body = defs.bodies[id];
      if (!body || !hasGround(body)) return { why: 'There is no ground there.' };
      if (!terrain.bodyLoaded(id)) return { why: 'The ground there is not known yet.' };
      const { sites, docs, middle } = nearby(use, body, from, to);
      const ground = JSON.stringify([id, sites.map((s) => s.id), v3.toTuple(middle)]);
      const country = JSON.stringify([ground, use, docs.map((d) => [d.id, d.revision, ...d.claims.map((c) => c.slot + (c.untilUpMs > deps.upMs() ? '' : '-'))])]);
      return { middle, key: sites.length === 0 && docs.length === 0 ? null : { country, ground }, things: but === null ? [] : standingAbout(body, from, to, but) };
    },
    built: (use, id, from, to) => {
      const body = defs.bodies[id]!;
      const { sites, docs } = nearby(use, body, from, to);
      return { sites, built: builtIn(docs, body, use) };
    },
    feel: (id, middle, pitch, what, at) => feelerOf(terrain, id, defs.bodies[id]!.radius, tangentFrame(middle), pitch)(what, at),
  };

  const atlas: Atlas = { country: (...at) => keptIn(mapOf(countries, defs), ...at), lie: (...at) => keptIn(mapOf(lies, terrain), ...at) };

  return {
    get liveTick() {
      return liveTick();
    },
    system,
    ground: groundOf(defs, terrain),
    resolve: (at, tick) => {
      switch (at.kind) {
        case 'point':
          return onGround(at.body, dirFromLatLon(at.lat, at.lon), at.heading ?? null);
        case 'slot':
          return slotOf(at.settlement, at.slot, tick);
        case 'place':
          return ofPlace(at.id, tick);
        case 'strip':
          return ofSite(at);
        case 'port':
          return typeof at.key.craft === 'string' ? ofCraft({ kind: 'craft', craft: at.key.craft }, tick) : null;
        case 'craft':
          return typeof at.craft === 'string' ? ofCraft({ ...at, craft: at.craft }, tick) : null;
      }
    },
    near: (s) => {
      let [nearest, id]: [number, CraftId | null] = [NEAR, null];
      const look = (other: CraftId): void => {
        const there = craftAt(other, s.tick);
        const away = there?.body === s.body ? v3.dist(middleOf(there), s.r) : Infinity;
        if (away < nearest) [nearest, id] = [away, other];
      };
      const left = craftAt(s.craft, s.tick)?.vessel.crafts.find((c) => !isWith(s, c.craftId))?.craftId;
      if (left !== undefined) look(left);
      for (const other of about(s.body, s.r, s.tick, NEAR, s.craft)) look(other);
      return id;
    },
    around: (id, tick, reach) => {
      const middle = craftAt(id, tick);
      if (middle === null) return [];
      const from = middleOf(middle);
      return [...about(middle.body, from, tick, reach, id)].flatMap((other) => {
        const there = craftAt(other, tick);
        return there?.body === middle.body && v3.dist(middleOf(there), from) < reach ? [{ craft: other, errand: deps.errand?.(other) ?? null }] : [];
      });
    },
    craft: (id, tick) => {
      const at = craftAt(id, tick);
      return at && seenAs(at);
    },
    empty,
    free,
    record: () => ({ flown: 0, succeeded: 0, dvBias: 0, dvSigma: 0 }),
    ways,
    route: routesOver(ways, (id) => defs.bodies[id], atlas, 1),
    room: roomsOver(ways, (id) => defs.bodies[id], atlas),
  };
}

/** The point of a strip that is come to, and the way it goes there. */
function pointOf({ role, axis, aim }: Strip): { p: Vec3; ahead: Vec3 } {
  const length = axis.reduce((sum, p, i) => (i === 0 ? 0 : sum + v3.dist(p, axis[i - 1]!)), 0);
  return pointAt(axis, role === 'landing' ? aim : role === 'parking' ? length : role === 'berth' ? length / 2 : 0);
}

/** The corners of the floor of a strip; a berth along fenders has none. */
const cornersOf = (defs: DefLibrary, vehicle: string, part: string, id: string): Vec3[] => {
  const def = defs.vehicles[vehicle]!.parts.find((p) => p.id === part)!.def;
  return ((defs.parts[def] as PartDef).form!.drive.find((d) => d.id === id)?.outline ?? []).map(v3.fromTuple);
};

/** Out of the floor of a strip, on the side that is up. */
function outOfFloor(defs: DefLibrary, deck: Placed, id: string, level: Vec3): Vec3 {
  const o = cornersOf(defs, deck.vehicle, deck.key.part, id);
  let n = v3.zero();
  for (let i = 1; i + 1 < o.length; i++) n = v3.add(n, v3.cross(v3.sub(o[i]!, o[0]!), v3.sub(o[i + 1]!, o[0]!)));
  if (v3.len(n) < 1e-9) return level;
  const up = quat.rotate(deck.at.q, v3.normalize(n));
  return v3.dot(up, level) < 0 ? v3.neg(up) : up;
}

/** From a pier to where ships lie: away from the middle of the part that the berth is at; where that is on its line, towards the middle of the water it takes up. */
function quayside(defs: DefLibrary, deck: Placed, { id, axis }: Strip, level: Vec3): Vec3 {
  const outline = cornersOf(defs, deck.vehicle, deck.key.part, id);
  const along = v3.normalize(v3.sub(axis[axis.length - 1]!, axis[0]!));
  const aside = (p: Vec3): Vec3 => v3.reject(v3.reject(quat.rotate(deck.at.q, v3.reject(v3.sub(p, axis[0]!), along)), level), quat.rotate(deck.at.q, along));
  const out = v3.neg(aside(v3.zero()));
  return v3.normalize(v3.len(out) > 0.1 ? out : aside(v3.scale(outline.reduce(v3.add, v3.zero()), 1 / Math.max(1, outline.length))));
}

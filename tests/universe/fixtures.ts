/**
 * Fixtures of the universe suites: the real definition library and its bodies, a universe on a time source
 * the test moves, and small builders for ships, debris and pilots. Nothing here knows the directory's
 * internals beyond its public state; the tests drive `Universe` as a host does.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import { homeBodyId, homeMoonId } from '@/core/defs/home';
import { DEFAULT_UNIVERSE_RULES, type UniverseRules } from '@/core/contracts/net';
import { v3, type Vec3 } from '@/core/math/vec3';
import { createBodySystem, type BodySystem } from '@/sim/bodies/bodySystem';
import { makeOrbit, propagate } from '@/sim/orbit';
import type { VesselReport } from '@/universe/islands';
import { ManualTime, MemoryStorage } from '@/universe/memory';
import { padsOf } from '@/universe/pads';
import type { Craft, Effect, VehicleFacts, VesselRec } from '@/universe/records';
import { Universe } from '@/universe/universe';
import { loadLibrary } from '../../tools/sim/realWorld';
import { auditing } from './restore-audit';

export const TPS = 120;
/** The lobby epoch of the tests: a tick on the grid in 2029. */
export const EPOCH = 112_588_900_000;
export const DAY = 86400 * TPS;
/** What a host would measure of a small launcher that every light pad takes, and of one only a heavy pad takes (a spawn is given facts, never a vehicle). */
export const LIGHT_FACTS: VehicleFacts = { vehicleId: 'light-test', massKg: 40_000, diameter: 2, radius: 12, command: true };
export const HEAVY_FACTS: VehicleFacts = { vehicleId: 'heavy-test', massKg: 2_500_000, diameter: 9.4, radius: 55, command: true };

/**
 * A PAD CROWD: every heavy pad of the site that has the most of them is taken by a heavy vehicle on the live
 * clock (`first` on the first pad, `fill-<n>` on the others), so that the next heavy request of that site
 * waits. Returns the site, its heavy pads and the vessel `first` is seated in.
 */
export function heavyCrowd(rg: Rig, first: string): { siteId: string; pads: string[]; seat: string } {
  const bySite = new Map<string, string[]>();
  for (const p of padsOf(rg.u).values()) if (p.class === 'heavy') bySite.set(p.siteId, [...(bySite.get(p.siteId) ?? []), p.padId]);
  const [siteId, pads] = [...bySite.entries()].sort((a, b) => b[1].length - a[1].length || (a[0] < b[0] ? -1 : 1))[0]!;
  pads.sort();
  let seat = '';
  pads.forEach((pad, i) => {
    const account = i === 0 ? first : `fill-${i}`;
    rg.u.connect(account);
    const a = rg.u.spawn(account, 1000 + i, { vehicleId: HEAVY_FACTS.vehicleId, name: `craft of ${account}`, site: siteId, pad, slot: { kind: 'live' } }, HEAVY_FACTS);
    if (a.state !== 'seated') throw new Error(`heavyCrowd: ${account} was not seated on ${siteId}/${pad}: ${JSON.stringify(a)}`);
    if (i === 0) seat = a.vesselId;
  });
  return { siteId, pads, seat };
}

/** A heavy launch request of `account` for the first heavy pad of a site that `heavyCrowd` filled. */
export function heavyRequest(rg: Rig, account: string, crowd: { siteId: string; pads: string[] }, reqId: number): ReturnType<Universe['spawn']> {
  if (!rg.u.pilots.has(account)) rg.u.connect(account);
  return rg.u.spawn(account, reqId, { vehicleId: HEAVY_FACTS.vehicleId, name: `craft of ${account}`, site: crowd.siteId, pad: crowd.pads[0]!, slot: { kind: 'live' } }, HEAVY_FACTS);
}
export const YEAR = 365.25 * DAY;

let cached: Promise<{ defs: DefLibrary; system: BodySystem }> | null = null;
export function world(): Promise<{ defs: DefLibrary; system: BodySystem }> {
  cached ??= loadLibrary().then((defs) => ({ defs, system: createBodySystem(defs) }));
  return cached;
}

export interface Rig {
  u: Universe;
  time: ManualTime;
  storage: MemoryStorage;
  defs: DefLibrary;
  system: BodySystem;
  earth: string;
  moon: string;
  mu: number;
  /** Move up-time and the wall clock, then let the due timers act. */
  wait(seconds: number): void;
  /** The effects since the last call. */
  effects(): Effect[];
}

/**
 * THE STATE OF A ROW AT `tick` ABOUT THE BODY IT IS ABOUT: what a report, a row and an island's own `stateOf`
 * state. `Universe.stateAt` answers in the ROOT frame; the two were one while the suites' library was rooted at
 * its home body, and are not on the Sun-rooted one (builder F9, at the activation of the 32 bodies: a test that
 * took `stateAt` for a state about the Earth reported its ship an astronomical unit away). Null where `stateAt` is.
 */
export function aboutBody(rg: { u: Universe; system: BodySystem }, rec: VesselRec, tick: number): { r: Vec3; v: Vec3; bodyId: string } | null {
  const s = rg.u.stateAt(rec, tick);
  if (!s) return null;
  const about = rg.system.stateRoot(s.bodyId, tick / TPS);
  return { r: v3.sub(s.r, about.r), v: v3.sub(s.v, about.v), bodyId: s.bodyId };
}

/** Rules with some fields replaced, group by group. */
export function rulesWith(over: { [K in keyof UniverseRules]?: Partial<UniverseRules[K]> }): UniverseRules {
  const base = structuredClone(DEFAULT_UNIVERSE_RULES) as unknown as Record<string, unknown>;
  for (const [group, fields] of Object.entries(over)) {
    if (typeof fields === 'object' && fields !== null) base[group] = { ...(base[group] as object), ...(fields as object) };
    else base[group] = fields;
  }
  return base as unknown as UniverseRules;
}

/** Owners who let others take their parked ships ahead with them: 30 days, and 6 years for a station part. (The default lends nothing.) */
export const LENT = rulesWith({ time: { advanceLimitDefault: 30 * 86400, advanceLimitStation: 6 * 365.25 * 86400 } });

/** `storage`: the store of the rig (a measurement of the DIRECTORY's memory hands in one that keeps no state: `new MemoryStorage(n)`). */
export async function rig(rules: UniverseRules = DEFAULT_UNIVERSE_RULES, wallMs = 1_900_000_000_000, storage = new MemoryStorage(), given: { defs: DefLibrary; system: BodySystem; epochTick: number } | null = null, shared = false, warmsPads = false): Promise<Rig> {
  // (`given`: another world than the suites' library: the staged, Sun-rooted one of the away bodies.)
  const { defs, system } = given ?? (await world());
  const time = new ManualTime(1_000_000, wallMs);
  // (`shared`: a directory of a shared universe, `UniverseDeps.shared` - the server's; ./hostRig.ts makes one with its shared hosts.
  // `warmsPads`: its host warms a pad's ground before a launch is seated, `UniverseDeps.warmsPads`: request universe-directory-45.)
  const u = new Universe({ defs, system, rules, time, storage, epochTick: given ? given.epochTick : EPOCH, ...(shared ? { shared } : {}), ...(warmsPads ? { warmsPads } : {}) });
  // THE BODY THE SUITES FLY ABOUT IS THE LIBRARY'S HOME BODY, BY ROLE (`homeBodyId`: the body of the launch
  // sites; `homeMoonId`: its first moon), WHEREVER IT STANDS IN THE TREE (builder F9, at the activation of the 32
  // bodies; the lead's word: by role, not by name). It was "the root body", which the three-body library made
  // the Earth and the Sun-rooted one makes the Sun: a low orbit of the fixtures lay inside the Sun, and 161
  // tests of this directory were red on the live library. A `given` world names its own root, as before.
  const earth = given ? system.rootId : homeBodyId(defs);
  // (Under RESTORE_AUDIT=1 every rig compares its directory with the one restored from its store, after every batch, run and drain: ./restore-audit.ts.)
  return auditing({
    u,
    time,
    storage,
    defs,
    system,
    earth,
    moon: (given ? null : homeMoonId(defs)) ?? system.body(earth).childIds[0]!,
    mu: system.body(earth).mu,
    // (Through the rig as it is when they are called: a suite that restores the directory puts the restored one, its clocks and its store in the rig.)
    wait(this: Rig, seconds: number): void {
      this.time.advance(Math.round(seconds * 1000));
      this.u.run();
    },
    effects(this: Rig): Effect[] {
      return this.u.drainEffects();
    },
  });
}

/** State on a circular orbit about the Earth: radius, inclination, node and argument of latitude. */
export function circular(mu: number, r: number, inc = 0.5, lan = 0, arg = 0): { r: Vec3; v: Vec3 } {
  const speed = Math.sqrt(mu / r);
  const cu = Math.cos(arg);
  const su = Math.sin(arg);
  const ci = Math.cos(inc);
  const si = Math.sin(inc);
  const cl = Math.cos(lan);
  const sl = Math.sin(lan);
  const p = { x: cl * cu - sl * su * ci, y: sl * cu + cl * su * ci, z: su * si };
  const q = { x: -cl * su - sl * cu * ci, y: -sl * su + cl * cu * ci, z: cu * si };
  return { r: v3.scale(p, r), v: v3.scale(q, speed) };
}

/** The state `seconds` later on the same coast. */
export function coast(rg: Rig, s: { r: Vec3; v: Vec3 }, fromTick: number, toTick: number): { r: Vec3; v: Vec3 } {
  const o = makeOrbit(rg.earth, rg.mu, s.r, s.v, fromTick / TPS);
  const at = propagate(o, toTick / TPS);
  return { r: at.r, v: at.v };
}

/**
 * The state at `fromTick` of an object that passes `miss` metres above where the coast of `s` (from
 * `fromTick`) is at `atTick`, on a plane turned by `turn` radians about the position vector: a crossing.
 */
export function crossing(rg: Rig, s: { r: Vec3; v: Vec3 }, fromTick: number, atTick: number, miss: number, turn = 1.1): { r: Vec3; v: Vec3 } {
  const meet = coast(rg, s, fromTick, atTick);
  const up = v3.normalize(meet.r);
  const v = v3.add(v3.scale(meet.v, Math.cos(turn)), v3.scale(v3.cross(up, meet.v), Math.sin(turn)));
  const o = makeOrbit(rg.earth, rg.mu, v3.add(meet.r, v3.scale(up, miss)), v, atTick / TPS);
  const back = propagate(o, fromTick / TPS);
  return { r: back.r, v: back.v };
}

/**
 * A state at `tick` on an ellipse from a low periapsis whose apoapsis meets the root body's first moon: the
 * coast enters that moon's sphere of influence some days later (a forecast chain of several patches).
 */
export function towardMoon(rg: Rig, tick = rg.u.liveTick()): { r: Vec3; v: Vec3 } {
  const rp = 6_771_000;
  let half = 5 * 86400;
  let out = { r: v3.zero(), v: v3.zero() };
  for (let i = 0; i < 4; i++) {
    const moonAt = rg.system.stateRelParent(rg.moon, tick / TPS + half);
    const a = (rp + v3.len(moonAt.r)) / 2;
    half = Math.PI * Math.sqrt((a * a * a) / rg.mu);
    const dir = v3.normalize(moonAt.r);
    const n = v3.normalize(v3.cross(moonAt.r, moonAt.v));
    out = { r: v3.scale(dir, -rp), v: v3.scale(v3.cross(n, v3.scale(dir, -1)), Math.sqrt(rg.mu * (2 / rp - 1 / a))) };
  }
  return out;
}

/** A state `offset` metres from `s` (BCI axes) with `dv` added to its velocity. */
export const beside = (s: { r: Vec3; v: Vec3 }, offset: Vec3, dv: Vec3 = v3.zero()): { r: Vec3; v: Vec3 } => ({ r: v3.add(s.r, offset), v: v3.add(s.v, dv) });

export function craft(id: string, ownerId: string | null, over: Partial<Craft> = {}): Craft {
  return { craftId: id, parent: null, ownerId, vehicleId: 'meridian-lunar', name: id, command: true, station: false, advanceLimit: null, abandonedBy: null, joinedTick: EPOCH, ...over };
}

/** A passive ship on a conic about the Earth at `tick` (default: the live tick). */
export function ship(rg: Rig, id: string, ownerId: string | null, s: { r: Vec3; v: Vec3 }, tick = rg.u.liveTick(), over: Partial<Craft> = {}, radius = 5, pacingClockId: string | null = 'live'): VesselRec {
  return rg.u.addPassive({ id, kind: 'ship', crafts: [craft(id, ownerId, over)], tick, bodyId: rg.earth, landed: false, r: s.r, v: s.v, radius, massKg: 10_000 }, pacingClockId);
}

/** A passive piece of debris (no command part, no owner unless given). */
export function debris(rg: Rig, id: string, s: { r: Vec3; v: Vec3 }, tick = rg.u.liveTick(), ownerId: string | null = null, pacingClockId: string | null = 'live'): VesselRec {
  return rg.u.addPassive({ id, kind: 'debris', crafts: [craft(id, ownerId, { command: false })], tick, bodyId: rg.earth, landed: false, r: s.r, v: s.v, radius: 2, massKg: 500 }, pacingClockId);
}

/** A pilot with a session, seated in its own ship (U8b decides the clock). */
export function fly(rg: Rig, accountId: string, vesselId: string, clockId: string | null = null): { clockId: string; islandId: string | null } {
  rg.u.connect(accountId, accountId.toUpperCase());
  const seat = rg.u.attach(accountId, vesselId, clockId);
  if (!seat.ok) throw new Error(`fixture: ${accountId} could not be seated in ${vesselId}: ${seat.reason}`);
  return { clockId: seat.clockId, islandId: rg.u.vessel(vesselId)!.islandId };
}

/** A report of one coasting vessel at a state. */
export function at(vesselId: string, bodyId: string, s: { r: Vec3; v: Vec3 }, over: Partial<VesselReport> = {}): VesselReport {
  return { vesselId, bodyId, landed: false, r: s.r, v: s.v, integrated: false, inContact: false, softCapture: false, replan: false, ...over };
}

/** Step an island's clock by `seconds` and report every vessel of it at where its own coast puts it. */
export function coastIsland(rg: Rig, islandId: string, seconds: number): number {
  rg.wait(seconds);
  const island = rg.u.islands.get(islandId);
  if (!island) throw new Error(`fixture: no island ${islandId}`);
  const clock = rg.u.clocks.get(island.clockId)!;
  const tick = rg.u.tickOf(clock);
  const reports: VesselReport[] = [];
  for (const id of island.vessels) {
    const rec = rg.u.vessels.get(id)!;
    if (rec.landed) {
      reports.push({ vesselId: id, bodyId: rec.bodyId, landed: true, r: { x: rec.x, y: rec.y, z: rec.z }, v: v3.zero(), integrated: false, inContact: false, softCapture: false, replan: false });
      continue;
    }
    const s = coast(rg, { r: { x: rec.x, y: rec.y, z: rec.z }, v: { x: rec.vx, y: rec.vy, z: rec.vz } }, rec.headTick, tick);
    reports.push(at(id, rec.bodyId, s, { integrated: rec.integrated }));
  }
  if (!rg.u.report(islandId, island.epoch, tick, reports)) throw new Error(`fixture: the report of ${islandId} at ${tick} was refused`);
  return tick;
}

export const kinds = (effects: Effect[]): string[] => effects.map((e) => e.kind);
export function pick<K extends Effect['kind']>(effects: Effect[], kind: K): Extract<Effect, { kind: K }>[] {
  return effects.filter((e) => e.kind === kind) as Extract<Effect, { kind: K }>[];
}

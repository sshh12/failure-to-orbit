/**
 * The rig of the suites that drive REAL ISLANDS: a universe, its host (`UniverseHost`), a terrain authority
 * without tiles, and real vessels of the definition library on orbits about the root body. The tests move
 * up-time and let the host's executor bring every island to its plan, as a shard does.
 *
 * ITS STORE KEEPS ITS OWN COPY of everything it is handed (`MemoryStorage`, `apart`), as a database does, and
 * refuses what no document keeps: every suite on real islands holds the host to the storage contract, and
 * `restore` reads back nothing the universe that wrote it still holds. `restore` IS A RESTART OF THE PROCESS:
 * the directory made again from the store (`restoreUniverse`), the host over it (`restoreHost`), on clocks
 * that stand where the store's last batch was written; the rig is that universe from there on.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import { DEFAULT_UNIVERSE_RULES, type UniverseRules } from '@/core/contracts/net';
import type { BodySystem } from '@/sim/bodies/bodySystem';
import type { SimEvent } from '@/core/contracts/sim';
import type { TerrainProvider } from '@/core/contracts/terrain';
import type { JournalRow, StoredUniverse } from '@/core/contracts/universe';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { Island } from '@/sim/island';
import { computeMassProps, type Vessel } from '@/sim/vessel';
import { restoreHost, UniverseHost, type HostFate, type HostOptions } from '@/universe/host';
import { ManualTime, MemoryStorage } from '@/universe/memory';
import type { Effect, VesselRec } from '@/universe/records';
import { restoreUniverse } from '@/universe/universe';
import { orbiter } from '../unit/sim-island/helpers';
import { flatTerrain } from '../unit/session/fixtures';
import { EPOCH, rig, TPS, type Rig } from './fixtures';

/** Stages of the test vehicle that are gone: a capsule alone, and a ferry with an engine and propellant. */
export const CAPSULE = 7;
export const FERRY = 4;

export interface HostRig extends Rig {
  host: UniverseHost;
  /**
   * WHETHER THE RIG'S HOSTS ARE HOSTS OF A SHARED UNIVERSE (`HostOptions.shared`: the case's own, else
   * `HOST_RIG_SHARED=1`).
   */
  shared: boolean;
  /** Radius of the low orbit the fixtures stand on, m. */
  leo: number;
  /** Events, fates and effects the host handed out, in order. */
  events: SimEvent[];
  fates: HostFate[];
  seen: Effect[];
  acks: { accountId: string; islandId: string; seq: number; stampTick: number; appliedTick: number }[];
  /** The vessels born inside an island (a division of a member: a stage, an undock, a break), as the host told them, in order. */
  born: { islandId: string; vesselId: string; fromVesselId: string }[];
  /** A real vessel of `owner` on the low orbit, `offset` metres from its reference point with `dv` added, entered as a passive row. */
  ship(id: string, owner: string | null, offset?: Vec3, dv?: Vec3, stagesFired?: number): { rec: VesselRec; vessel: Vessel };
  /**
   * A real vessel of `owner` ON the low orbit itself, `ahead` metres ahead of the orbit's reference point along
   * it, entered as a passive row with its head at `tick`: two such vessels keep their distance at every tick,
   * whatever their heads (the scenarios that meet days ahead stand on it). `along` adds speed along the orbit.
   */
  parked(id: string, owner: string | null, ahead: number, tick?: number, stagesFired?: number, along?: number): { rec: VesselRec; vessel: Vessel };
  /** Connect a pilot and seat it in its ship; returns the island the directory opened. */
  seat(accountId: string, vesselId: string, clockId?: string | null): { islandId: string; island: Island; clockId: string };
  /** Move up-time by `seconds` and let the executor bring every island to its plan. */
  run(seconds: number, options?: { maxSteps?: number }): void;
  /** The same with the await protocol of the terrain (7.6): for islands near the ground. `each` is called after every slice of a tenth of a second. */
  fly(seconds: number, each?: () => void): Promise<void>;
  island(vesselId: string): Island | null;
  journal(islandId: string): JournalRow[];
  /**
   * THE PROCESS DIES AND STARTS AGAIN: the directory and its host are made again from `stored` (default: what
   * the rig's store holds now, after a last batch of what is pending), with a terrain authority that holds
   * nothing (`terrain`: the one the restarted process is given; default a new one of the rig's kind). The rig
   * is that universe from here; its lists of events, fates, effects and acknowledgements go on. Nothing is
   * said of the restart itself (`Universe.restarted`): that is the caller's.
   */
  restore(stored?: StoredUniverse, terrain?: TerrainProvider): Promise<void>;
}

export async function hostRig(rules: UniverseRules = DEFAULT_UNIVERSE_RULES, asked: Partial<Omit<HostOptions, 'universe'>> & { sharedDirectory?: boolean; /** The directory's `UniverseDeps.warmsPads`: a launch waits for its pad's ground. */ warmsPads?: boolean } = {}, given: { defs: DefLibrary; system: BodySystem; epochTick: number } | null = null): Promise<HostRig> {
  const { sharedDirectory: askedDirectory, warmsPads = false, ...options } = asked;
  // (`HOST_RIG_SHARED=1`: every host of the rig is a host of a shared universe, as the server's are - the rules' work
  // bound and THE CANONICAL CUT - unless the case states `shared` itself: the suites and the fuzz lanes flown so.)
  if (options.shared === undefined && process.env.HOST_RIG_SHARED === '1') options.shared = true;
  // (`sharedDirectory`: the directory is a shared universe's, `UniverseDeps.shared` - the rate change's lead, request
  // universe-directory-49 B. BY DEFAULT WHERE THE RIG'S HOSTS ARE SHARED (F23), as the server's directory and hosts are one
  // shared universe; a case may still state it. F22 held it off after canonical-cut.test.ts's 'RATE 1,000, THEN 50' found
  // Bob's replica not the island with it on: traced by F23 to ./replica.ts, which placed a carried queued input by the
  // server's tick at the take rather than by its route - the lead's input, queued 0.4 s ahead, was missing from the
  // replica's queue at every landing a long pass made before its tick.)
  const sharedDirectory = askedDirectory ?? options.shared === true;
  const base = await rig(rules, undefined, new MemoryStorage(Infinity, null, true), given, sharedDirectory, warmsPads);
  const epochTick = given ? given.epochTick : EPOCH;
  const terrainOf = (): TerrainProvider => options.terrain ?? flatTerrain(base.defs);
  const leo = base.system.body(base.earth).radius + 400_000;
  /**
   * The island `islandId` as the host holds it NOW, whenever it is asked: a restored rig holds new islands. An
   * island that is gone answers as the last one that was held under the id.
   */
  const live = (islandId: string): Island => {
    let last = out.host.islands.get(islandId)!.island;
    return new Proxy(last, {
      get: (_target, prop) => {
        last = out.host.islands.get(islandId)?.island ?? last;
        const value = Reflect.get(last, prop, last) as unknown;
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(last) : value;
      },
      set: (_target, prop, value) => Reflect.set(out.host.islands.get(islandId)?.island ?? last, prop, value),
    });
  };
  const listen = (host: UniverseHost): void => {
    host.listener = {
      events: (_source, events) => void out.events.push(...events),
      gone: (fate) => void out.fates.push(fate),
      effect: (e) => void out.seen.push(e),
      inputApplied: (accountId, islandId, seq, stampTick, appliedTick) => void out.acks.push({ accountId, islandId, seq, stampTick, appliedTick }),
      born: (islandId, vesselId, fromVesselId) => void out.born.push({ islandId, vesselId, fromVesselId }),
    };
  };
  const out: HostRig = {
    ...base,
    host: new UniverseHost({ universe: base.u, ...options, terrain: terrainOf() }),
    shared: options.shared ?? false,
    leo,
    events: [],
    fates: [],
    seen: [],
    acks: [],
    born: [],
    ship(id, owner, offset = v3.zero(), dv = v3.zero(), stagesFired = CAPSULE) {
      const vessel = orbiter(base.defs, id, stagesFired, base.mu, leo, offset, dv);
      for (const c of vessel.crafts) c.ownerId = owner;
      // An owned craft has an account behind it (the expiry sweep, which the host runs when it is due, counts from its last session).
      if (owner !== null) out.u.account(owner);
      out.host.enter(vessel, base.earth, out.u.liveTick());
      // (The row is the directory's own, and the vessel the one the host holds.)
      return { rec: out.u.row(id)!, vessel: out.host.farObject(id)?.object.vessel ?? vessel };
    },
    parked(id, owner, ahead, tick = out.u.liveTick(), stagesFired = CAPSULE, along = 0) {
      const vessel = orbiter(base.defs, id, stagesFired, base.mu, leo);
      for (const c of vessel.crafts) c.ownerId = owner;
      if (owner !== null) out.u.account(owner);
      // The reference point is at angle 0 at the lobby epoch and goes round at the orbit's mean motion.
      const speed = Math.sqrt(base.mu / leo);
      const angle = (speed / leo) * ((tick - EPOCH) / TPS) + ahead / leo;
      vessel.r = { x: leo * Math.cos(angle), y: leo * Math.sin(angle), z: 0 };
      // (`along`: metres a second more along the orbit: it closes on what is ahead of it, for the minutes a test looks at.)
      vessel.v = { x: -(speed + along) * Math.sin(angle), y: (speed + along) * Math.cos(angle), z: 0 };
      // (Off the pad, the clamps it brought along weigh something.)
      computeMassProps(vessel);
      out.host.enter(vessel, base.earth, tick);
      return { rec: out.u.row(id)!, vessel: out.host.farObject(id)?.object.vessel ?? vessel };
    },
    seat(accountId, vesselId, clockId = null) {
      out.u.connect(accountId, accountId.toUpperCase());
      const seat = out.u.attach(accountId, vesselId, clockId);
      if (!seat.ok) throw new Error(`host rig: ${accountId} could not be seated in ${vesselId}: ${seat.reason}`);
      out.host.settle();
      const islandId = out.u.vessel(vesselId)!.islandId;
      const hosted = islandId !== null ? out.host.islands.get(islandId) : null;
      if (!hosted) throw new Error(`host rig: no island was opened for ${vesselId}`);
      return { islandId: hosted.id, island: live(hosted.id), clockId: seat.clockId };
    },
    run(seconds, runOptions = {}) {
      // In slices of a tenth of a second (a whole number of milliseconds and of ticks), so that islands of one
      // clock keep step with each other as on a shard.
      const total = Math.round(seconds * 1000);
      for (let done = 0; done < total; ) {
        const slice = Math.min(100, total - done);
        out.time.advance(slice);
        done += slice;
        out.host.run({ upMs: out.time.upMs() }, runOptions);
      }
    },
    async fly(seconds, each) {
      const total = Math.round(seconds * 1000);
      for (let done = 0; done < total; ) {
        const slice = Math.min(100, total - done);
        out.time.advance(slice);
        done += slice;
        await out.host.runAwaited({ upMs: out.time.upMs() });
        each?.();
      }
    },
    island(vesselId) {
      const hosted = out.host.islandOfMember(vesselId);
      return hosted ? live(hosted.id) : null;
    },
    journal(islandId) {
      return out.host.journalOf(islandId);
    },
    wait(seconds: number): void {
      out.time.advance(Math.round(seconds * 1000));
      out.host.settle();
    },
    async restore(given, terrain) {
      // (A last batch, written even when nothing is pending: the store then holds the up-time of this moment, which
      // is where the restored universe goes on. What a crash loses of up-time is the time since the last batch.)
      if (!given) out.u.flush(true);
      const stored = given ?? out.storage.read();
      if (!stored) throw new Error('host rig: nothing was ever written: there is nothing to restore');
      const rulesNow = out.u.rules;
      // (The process that held them is gone: what its islands held of the terrain authority goes with it.)
      out.host.dispose();
      out.time = new ManualTime(stored.upMs, stored.wallMs);
      out.storage = new MemoryStorage(Infinity, stored, true);
      out.u = restoreUniverse({ defs: base.defs, system: base.system, rules: rulesNow, time: out.time, storage: out.storage, epochTick, ...(sharedDirectory ? { shared: true } : {}), ...(warmsPads ? { warmsPads: true } : {}) }, stored);
      out.host = await restoreHost({ universe: out.u, ...options, terrain: terrain ?? terrainOf() }, stored);
      // EVERY RESTORE OF EVERY SUITE IS EXACT: the fallback that brings an island to its journal's ticks when its
      // replay lands an advance elsewhere (`UniverseHost.restoredInexact`) is an emergency path of a deploy, and
      // must be taken by nothing here.
      if (out.host.restoredInexact.length > 0) throw new Error(`host rig: ${out.host.restoredInexact.length} island(s) were not replayed exactly: ${out.host.restoredInexact.join('; ')}`);
      listen(out.host);
    },
  };
  listen(out.host);
  return out;
}

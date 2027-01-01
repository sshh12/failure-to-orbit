/**
 * A SHARD'S CORE: the universe of src/universe run on real time. It is
 * what a worker isolate holds (`./isolate.ts`), and nothing in it knows a thread, a socket or a database: it
 * is told things (`ToShard`), says things (`FromShard`), and is asked for one pass at a time. NO RULE OF THE
 * GAME IS HERE: the directory (`Universe`) decides, its host (`UniverseHost`) steps real islands and keeps the
 * journal, `HostMessages` words what each session must be sent; this file carries a client's messages to
 * those calls and their answers back, and moves up-time.
 *
 * This core holds the host and its islands and reaches the one `Universe` two ways: the host's port
 * (`DirectoryPort`) and the door (`./directory.ts`, `DirectoryDoor`: what a session says to the directory, the
 * batches, the join of a session's stream, the documents).
 *
 * The DIRECTORY ROLE of 16.1, the lease, the single writer and the read of a restart, is the process's; it hands
 * a shard what the store held and is handed every batch.
 *
 * A PASS (`pass`): what arrived is carried out in the order it arrived; up-time is read once and stands for
 * the pass; `host.run` brings every island to its plan at that up-time (an island that needs ground which is not in
 * stands, alone: no pass awaits a tile); every session is handed what it must be sent
 * (`IslandStream.take` joined with `DirectoryDocuments.take`: written, then told) and what each part of
 * `./out` has for it; the batches the directory made go out with it. Between passes the caller SLEEPS to the next
 * control-tick boundary, or, when nothing flies and nobody is connected, to the directory's earliest timer (the
 * idle state of 6.2).
 */
import { CONTROL_TICK_STEPS } from '@/core/contracts/sim';
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import { TICKS_PER_SECOND, type UniverseRules } from '@/core/contracts/net';
import type { SpawnRequest } from '@/core/contracts/session';
import { terrainRefusalText, type TerrainLoadResult, type TerrainProvider } from '@/core/contracts/terrain';
import type { EnterRequest } from '@/core/contracts/things';
import type { CheckpointCadence, StoredUniverse, UniverseTimeSource } from '@/core/contracts/universe';
import { WATCHER_MESSAGES, type ClientMessage, type EnteredMessage, type ServerMessage } from '@/core/contracts/wire';
import { composeLaunch } from '@/core/defs/loads';
import { padOf, padsOf as sitePads } from '@/core/defs/sites';
import { hashLibrary } from '@/core/defs/hash';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { canonicalPoseOp, decodeFrame } from '@/net';
import { createBodySystem, type BodySystem } from '@/sim/bodies/bodySystem';
import { utOfTick } from '@/sim/clock';
import { dirFromLatLon } from '@/sim/frames/bodyFrames';
import { LAST_STATION } from '@/sim/island';
import { BodyFrames } from '@/sim/island/frames';
import { placeStart, warmStartSurface } from '@/sim/island/start';
import { assembleVessel, structureOf, vesselBaseY, type Vessel } from '@/sim/vessel';
import { analyzeVehicle } from '@/sim/vessel/analyze';
import type { AwaitGround } from '@/universe/enter';
import { ladenFacts, launchOfRows } from '@/universe/launch';
import { unfitForPads } from '@/universe/pads';
import { restoreHost, UniverseHost, UnreadableRow, type HostOptions } from '@/universe/host';
import { Restless, restlessBy } from '@/universe/host/forcedRest';
import { commandResultOf, islandNumber, IslandStream, shipFiguresOf } from '@/universe/messages';
import type { DirectoryPort, PortVessel } from '@/universe/port';
import type { VehicleFacts } from '@/universe/records';
import { Settlements } from '@/universe/settlements';
import type { FromShard, IslandLine, LiveAnswer, ShardMetrics, ToShard } from '../link/messages';
import { atMost } from '../roles/leaving';
import { AgentHost } from './agentHost';
import type { CraftLook, Planner } from './agents';
import { ClosingWatch, type ClosingMark } from './closing';
import { own, refusalOf } from './validate';
import { decodeSweep, type DecodeSweepReport, type RefusedRow, type UnreadDocument } from './decodeSweep';
import { setAside } from './setAside';
import { Deeds } from './deeds';
import { figuresOf } from './figures';
import { DirectoryCore, rulesOfSettings, type IslandPart, type SessionPart } from './directory';
import { homeGround, ShardGround, type PadGround } from './ground';
import { LaneExecutor } from './lanes';
import { WantedOut } from './out/documents';
import { IslandOut, SlowOut } from './out/island';
import { NearOut } from './out/near';
import { PersonsOut } from './out/persons';
import { Beat, type Out, type ShardSession } from './out/out';
import { RecordsOut } from './out/records';
import { seedVessels } from './seed';

export interface ShardSettings {
  /** The rule set of the lobby, by its id in the library (`RULES`); `default` without a file is the contract's defaults. */
  rulesName: string;
  /** The rules document of a rehearsal, when the lobby's rules are not one of the library's sets (null: `rulesName` names a set of the library). */
  rulesDoc: UniverseRules | null;
  /** The lobby's epoch: the live tick at first start (a deployment setting on the tick grid). */
  epochTick: number;
  cadence: CheckpointCadence;
  /** Seconds between the heartbeat batches of an idle universe (what a crash loses of up-time while nothing flies). */
  idleHeartbeatS: number;
  /**
   * THE IDLE STATE (6.2), the WARM level's interval: seconds without an island, a session or a vessel on a clock
   * after which the shard RESTS: every residency but the launch bodies' pyramids is let go (`./ground.ts`).
   */
  idleReleaseS: number;
  /** How long before the directory's earliest timer a resting shard has its ground back, s (6.2: "ready 60 s before it"). */
  readyAheadS: number;
  /** With nobody connected, a vessel that is not in flight and will not rest for this long is put to rest where it is; after the second, one that still moves at all, s (absent: never). */
  forcedRestS?: number;
  forcedRestAllS?: number;
  /** The trailing lane's batch, ticks (`./lanes.ts`; it steps nothing in batches while `rules.time.lagCap` is 0, the default). */
  trailingBatchTicks: number;
  /** How often a connected pilot is sent its ships without a change of a seat, s (My Ships states the orbit): a deployment's setting (`SHIPS_EVERY_S`). */
  shipsEveryS: number;
  /** How far beyond a pad's blend radius the ground must be final before a craft is put on the pad, m: a deployment's setting of the terrain's residency (`PAD_GROUND_MARGIN_M`). */
  padGroundMarginM: number;
}

export interface ShardDeps {
  defs: DefLibrary;
  terrain: TerrainProvider;
  settings: ShardSettings;
  /** Who makes the plans of goals; absent: this thread. */
  plan?: Planner;
  /** A monotonic clock, ms, and the wall clock, ms since the Unix epoch. */
  now: () => number;
  wall: () => number;
  /** One batch of what the shard says (called at most once per pass, and once per answer outside a pass). */
  send: (messages: FromShard[]) => void;
  log: (event: string, fields?: Record<string, unknown>) => void;
}

/**
 * WRITE, THEN TELL, for what THIS CORE passes on of the directory's answers (a seat, a command's result, the
 * acknowledgement of an input): held with the number of the batch that holds the decision, told when the store
 * says that batch is durable. (`DirectoryDocuments` holds the directory's own messages by the same rule.)
 */
class Told<T> {
  private readonly held: { at: number; item: T }[] = [];

  constructor(private readonly port: () => DirectoryPort) {}

  /** Something the directory just decided, to be told once it is durable. Call it right after the call that decided it. */
  hold(item: T): void {
    this.held.push({ at: this.port().writeSeq, item });
  }

  /** Hand the batch of what was decided so far to the store; what is durable comes out, in the order it was held. */
  release(): T[] {
    const port = this.port();
    // (Nothing waits to be told, so nothing asks for a batch ahead of the host's own cadence: it keeps one for its islands,
    // and only a directory that decides something without any has nobody else to write it.)
    if (this.held.length === 0 && (port.islands.size > 0 || !port.decided)) return [];
    port.flush();
    const durable = port.durableSeq;
    let n = 0;
    while (n < this.held.length && this.held[n]!.at <= durable) n++;
    return this.held.splice(0, n).map((h) => h.item);
  }

  /** How many are waiting for their batch. */
  get waiting(): number {
    return this.held.length;
  }
}

type EnterMessage = Extract<ClientMessage, { type: 'enter' }>;
type LaunchRequest = Extract<EnterRequest, { kind: 'craft' }>;

/** How often a shard that is about to be replaced looks what is still under way, ms of up-time. */
const LEAVING_LOOK_MS = 200;

/** Over how long the 95th percentile of the passes is taken, ms: a burst of slow ones is over by then, and no longer keeps anybody out. */
const PASSES_OVER_MS = 10_000;
const FEWEST_PASSES = 100;

/** How often a shard with nobody connected looks again for what will not come to rest, ms of up-time. */
const RESTLESS_LOOK_MS = 10_000;

/** How long somebody waits for the ground of a place before they are told that it does not come, ms of up-time. */
const GROUND_WAIT_MS = 90_000;
const NO_GROUND = 'The ground there could not be loaded in time: try again in a moment.';

const CONTROL_MS = (CONTROL_TICK_STEPS * 1000) / TICKS_PER_SECOND;
/** How many long or late passes the metrics keep. */
const SLOW_PASSES_KEPT = 32;
/** A wait of an island for ground is logged from this long, ms (a shorter one is a few frames of one flight). */
const WAIT_WORTH_A_LINE_MS = 100;
/** A pass that holds the isolate's thread is logged from this long, ms. */
const PASS_WORTH_A_LINE_MS = 1000;
/** How many of an account's newest lever samples are remembered by the host's number (five seconds of sixty a second: the input buffer's span). */
const HOST_SEQS_KEPT = 300;
type ActAnswer = Extract<FromShard, { t: 'cmd' }>;
/** How many accounts the count of refused messages is kept for (`ShardCore.refuseClient`): emptied past it. */
const CLIENT_REFUSALS_KEPT = 4096;
/**
 * THE COLLISION SURFACE UNDER A PAD IS WARMED IN SLICES BEFORE A CRAFT IS BUILT ON IT (`awaitPadSurface`; builder 17
 * of server-persistence, the lead's item 4: "a spawn's pass holds the shard's thread 40 to 60 ms"). The craft's own
 * `warmStartSurface` (src/sim/island/start.ts) builds the collision surface under it in the pass that seats it, and
 * on a pad whose surface is cold that is the whole of the pass's length: 65 to 85 ms of the development machine on
 * the baked tiles for the stack's vehicle (about 15,000 vertices; the vehicle's build, the pad's height and the
 * directory's part under 2 ms together; tests/unit/server/padSurface.test.ts). A request that names such a pad waits
 * instead, and every pass evaluates at most this many vertices of it (`TerrainProvider.prewarmCollision`'s own count
 * budget: about 4.5 ms of that machine, some 4.4 us a vertex) until none is missing; then it is carried out, and the
 * craft's warm-up finds the surface built. A count, not a time: the passes stay a function of their inputs.
 */
export const PAD_WARM_SLICE = 1024;
/**
 * How much wider than the craft's own disc the pad's is warmed, m. The direction of a craft placed on a pad, read in
 * the body's frame, is the same at every tick but for the last bits of its floats (1.6e-12 between two ticks, some
 * 20 micrometres on Earth), and the terrain's collision memo is not a function of the point to that bit: the craft's
 * own warm-up a few micrometres aside found 2,628 of its 15,000 vertices missing on a disc warmed whole, and 248 on a
 * disc a metre wider (measured, tests/unit/server/padSurface.test.ts): under a quarter of a slice, in the pass that
 * builds the craft and in no slice's.
 */
const PAD_WARM_MARGIN = 1;

/** The disc of collision surface a craft of one vehicle on one pad has built under it (`warmStartSurface`): its body, its direction in the body's frame, its radius, m. */
interface PadDisc {
  bodyId: string;
  dir: Vec3;
  radius: number;
}
export class ShardCore {
  /** The directory's up-time and wall time as this isolate reads them: they stand for the length of a pass. */
  readonly time: UniverseTimeSource;
  /** The directory's half (`./directory.ts`). */
  private readonly dir: DirectoryCore;
  private system!: BodySystem;
  private rules!: UniverseRules;
  /** The host's port: the `Universe` itself. Made when the universe stands. */
  private port!: DirectoryPort;
  private host!: UniverseHost;
  /** The sessions' stream of the host's islands, made where the host stands. */
  private stream!: IslandStream;
  private readonly gate = new Told<FromShard>(() => this.port);
  private lanes!: LaneExecutor;
  private frames!: BodyFrames;
  private ground!: ShardGround;
  private readonly padGrounds = new Map<string, PadGround[]>();
  /** What waited for ground that is in now (or was refused): carried out by the next pass, after what arrived. */
  private ready: (() => void)[] = [];
  /** Requests that wait for the ground of a site. */
  private groundWaits = 0;
  /** Those of them that are still to be answered, with the up-time each has waited since. */
  private readonly groundAsks = new Set<{ since: number; s: ShardSession; reqId: number }>();
  /** Up-time since when nothing flies, nobody is connected and no vessel is on a clock; null while something is. */
  private quietSinceUp: number | null = null;
  /** Up-time since when the server could sleep for all that is here (`calm`). */
  private calmSinceUp: number | null = null;
  /** Since when nobody has been connected; and since when nobody has played, whoever looks on. */
  private aloneSinceUp: number | null = null;
  private unplayedSinceUp: number | null = null;
  private readonly restless = new Restless();
  private restlessLookUp = -Infinity;
  /** The process asked to end this isolate (`ToShard` `sleep`: how far ahead no timer may be due), and it was told that it may. */
  private sleepAsked: number | null = null;
  private slept = false;
  /** The server is about to be replaced (`ToShard` `leave`), at this up-time at the latest, ms (null: it is not); when it was last looked what is under way, and what was said of it. */
  private leavesUp: number | null = null;
  private leavingLookUp = -Infinity;
  private saidUnderWay: string | null = null;
  private readonly inbox: ToShard[] = [];
  private readonly sessions = new Map<number, ShardSession>();
  private readonly byAccount = new Map<string, ShardSession>();
  /** What a session is told of the island it is in and of what flies near, by part (./out), made with the host. */
  private islandOut!: IslandOut;
  private records!: RecordsOut;
  private wantedOut!: WantedOut;
  private towns!: Settlements;
  private outs: readonly Out[] = [];
  /** Those of them that only draw a picture: nothing for a page nobody looks at. */
  private seen: ReadonlySet<Out> = new Set();
  /** The goals and their pilots (./agentHost.ts), made with the host. */
  private house!: AgentHost;
  private deeds!: Deeds;
  private readonly feedBeat = new Beat(() => 1000);
  private started = false;
  private frozen: 'drain' | 'recovering' | null = null;
  private freezeAsked: 'drain' | 'recovering' | null = null;
  private lastHeartbeatUp = 0;
  private lastMetricsAt = 0;
  private passMs: number[] = [];
  private recentPasses: { at: number; ms: number }[] = [];
  /** When the pass before asked to be woken (`deps.now`; null: by an arrival or never), the largest lateness since the last report, and the long or late passes kept (`ShardMetrics.slow`). */
  private dueAt: number | null = null;
  private lateMax = 0;
  private lateNow = 0;
  private readonly slow: ShardMetrics['slow'] = [];
  /** What this pass carried out that can take long (`ShardMetrics.slow`). */
  private readonly carried = new Set<string>();
  /** Members a gateway session was not sent a state-form outcome of, told to their island (`ToShard` `replicaLost`: `Island.outcomeLost`). */
  private replicasLost = 0;
  /** Messages of sessions `refusalOf` refused (./validate.ts): in all, by account, and when the last was logged (up-time, ms). */
  private clientRefused = 0;
  private readonly clientRefusals = new Map<string, number>();
  private clientRefusalLoggedUp = -Infinity;
  /** THE ENDS OF FOLLOWINGS of the host's islands (`watch`, ./closing.ts), and the marks of this pass that every session is told before its frame (`partOf`). */
  private closing: ClosingWatch | null = null;
  private closingMarks: ClosingMark[] = [];
  /** What a pad is asked to take of each vehicle on each launch body (`spawn`): measured once. */
  private readonly vehicleFacts = new Map<string, VehicleFacts>();
  /** The collision disc under a craft of a vehicle on a pad (`padDisc`), by `<vehicle>@<site>/<pad>`; null: nothing to build there (no terrain). Made once. */
  private readonly padDiscs = new Map<string, PadDisc | null>();
  /**
   * What waits for the surface under a pad, in arrival order: an attach (`awaitPadSurface`), or no request (`ask` null)
   * for a craft that stands there with nobody aboard and is about to be shown (`materialise`).
   */
  private readonly padWaits: { key: string; disc: PadDisc; ask: { s: ShardSession; m: EnterMessage } | null }[] = [];
  /** The sites whose ground a booked pad asked for and that is not in yet (`warmPadGround`). */
  private readonly padSitesAsked = new Set<string>();
  /** The vehicle each account last asked to launch (`spawn`; replaced by its next, gone with its cancel or an answer that is no wait): what a booked pad is warmed for (`bookedDisc`). */
  private readonly spawnVehicles = new Map<string, string>();
  /** What the last report said of `idle` and `frozen` (a change of either is reported at once). */
  private saidIdle = false;
  private saidCalm = false;
  private saidFrozen = false;
  /** An advance of this pass asked for its journal to be committed at once (`watch`), and how often one did. */
  private flushNowAsked = false;
  private flushNows = 0;
  private passes = 0;
  private busyMs = 0;
  /** What the pass under way is at, and since when it runs (`whereabouts`). */
  private doing = 'before the first pass';
  private passSince: number | null = null;
  private wake: (() => void) | null = null;
  private inputsRefused = 0;
  private refusalLoggedUp = -Infinity;
  private readonly inputCounts = { applied: 0, noSession: 0, noSeat: 0, acksTold: 0, droppedQueued: 0, ackedThenDropped: 0, droppedCommands: 0 };
  /** Per account, the host's number of each command the island queued for its stamp -> the client's `cmdId`, and whether it still waits for its answer (the newest). */
  private readonly hostCmds = new Map<string, Map<number, { cmdId: number; awaited: boolean }>>();
  /** Per account, the acts and goals its session (`token`) has given and what each was answered (null: not yet), the newest. A line that broke before the answer has them sent again, and pressed once is done once. */
  private readonly actsTaken = new Map<string, { token: string; answers: Map<number, ActAnswer | null> }>();
  /** Per account, the host's number of each lever sample the island took -> the client's own number of it (the newest `HOST_SEQS_KEPT`). */
  private readonly hostSeqs = new Map<string, Map<number, number>>();
  /** The client's number of the newest sample of its hands that was dealt with, whatever came of it. */
  private readonly heard = new WeakMap<ShardSession, number>();
  /**
   * THE ACCOUNTS WITH NO SESSION, by the up-time their last one ended (`lost`, not taken over): THEIR `hostSeqs` AND
   * `hostCmds` GO ONCE THE RECONNECT GRACE HAS PASSED WITH NONE BACK (`forgetGone`; review 2's finding 9: they were kept for
   * ever, up to 300 entries each, for every account that ever flew). A drop the universe tells after that names an input of
   * a session that can no longer be resumed: nobody is there to be told it.
   */
  private readonly accountsGone = new Map<string, number>();
  /** Acknowledgements withdrawn before they were told (`session:seq`), and per session the client's numbers that were told acknowledged (the newest). */
  private readonly withdrawn = new Set<string>();
  private readonly acksTold = new Map<number, Set<number>>();
  private readonly resyncs = { done: 0, stale: 0 };
  /** The isolate's time in its passes since it started, ms: in all, in the universe's stepping (`host.run`) and in what the sessions are handed (`tell`: the take, the key or the delta, the slow and the second's messages, their encoding). */
  private readonly totals = { busyMs: 0, stepMs: 0, tellMs: 0 };
  /** Sweeps the shard ran in a pass because a session was open and one was due (6.2). */
  private readonly sweeps = { inPass: 0 };
  /** The vessels the seeding step of this process's life made (`./seed.ts`; their craft carry the mark in their names for good). */
  private readonly seeded: string[] = [];

  constructor(private readonly deps: ShardDeps) {
    this.dir = new DirectoryCore({ defs: deps.defs, settings: deps.settings, now: deps.now, wall: deps.wall, send: deps.send, log: deps.log, vehicleFacts: (vehicleId, siteId) => this.factsOf(vehicleId, siteId), ground: (bodyId, dir) => this.ground.heightAt(bodyId, dir) });
    this.time = this.dir.time;
  }

  /** Something arrived: it is carried out by the next pass (`onWake` is told, so that an idle shard does not sleep on). */
  receive(messages: readonly ToShard[]): void {
    for (const m of messages) this.inbox.push(m);
    this.wake?.();
  }

  set onWake(fn: (() => void) | null) {
    this.wake = fn;
  }

  private say(m: FromShard): void {
    this.dir.say(m);
  }

  /** A line of the log that the process counts too. */
  private deed(event: string, fields: Record<string, unknown> = {}): void {
    this.deps.log(event, fields);
    this.say({ t: 'deed', event, fields });
  }

  private flushOut(): void {
    // (A flush that an advance asked for: what the universe has not written yet is written now, and the batch
    // that holds it, the last of this pass, is marked.)
    if (this.flushNowAsked && this.started && !this.frozen) this.port.flush(true);
    if (this.dir.flushOut(this.flushNowAsked)) {
      this.flushNowAsked = false;
      this.flushNows++;
    }
  }

  // ------------------------------------------------------------------------------------------ start

  /**
   * The pads of a site with ground under them: where each stands and the disc that must be final there for a
   * craft to be put on it (`./ground.ts` holds them from the first request that names the site until the shard
   * rests: a craft is put on its pad the moment the directory seats it, and a seat is not a thing that can wait
   * for a tile, so the REQUEST waits: `awaitGround`).
   */
  private padGround(siteId: string): PadGround[] {
    const known = this.padGrounds.get(siteId);
    if (known) return known;
    const out: PadGround[] = [];
    const site = own(this.deps.defs.sites, siteId);
    if (site && this.frames.base(site.bodyId).hasTerrain) {
      const pads = this.port.padPoints();
      for (const pad of sitePads(site)) {
        const at = pads.get(`${site.id}/${pad.id}`);
        if (at) out.push({ key: `${site.id}/${pad.id}`, bodyId: site.bodyId, dir: dirFromLatLon(at.latitude, at.longitude), radius: padOf(site, pad.id).blendRadius + this.deps.settings.padGroundMarginM });
      }
    }
    this.padGrounds.set(siteId, out);
    return out;
  }

  /** The ground of the sites on whose pads a row of the directory stands (a restored universe): in before any host takes such a row. */
  private async holdSeatedPads(): Promise<void> {
    const sites = new Set<string>();
    for (const rec of this.port.vessels.values()) if (rec.pad !== null && rec.pad !== undefined) sites.add(rec.pad.slice(0, rec.pad.indexOf('/')));
    for (const siteId of [...sites].sort()) {
      const r = await this.ground.site(siteId);
      if (!r.ok) throw new Error(`shard: the ground under the pads of "${siteId}", where a stored craft stands, is not in (${r.reason === 'overBudget' ? terrainRefusalText(r) : r.reason})`);
    }
  }

  /**
   * A request that names a site waits until the ground under the site's pads is in (true: it is carried out again
   * by a later pass, or refused with the authority's sentence when the budget does not hold the pads). Nothing
   * else waits with it: the passes go on.
   */
  private awaitGround(s: ShardSession, m: EnterMessage, siteId: string): boolean {
    if (own(this.deps.defs.sites, siteId) === undefined || this.ground.siteIn(siteId)) return false;
    this.askAgainWhen(this.ground.site(siteId), s, m);
    return true;
  }

  /** The same for the ground where somebody comes in on foot. */
  private awaitSpot(s: ShardSession, m: EnterMessage, at: AwaitGround): void {
    const { hasTerrain, noSurface } = this.frames.base(at.body);
    if (!hasTerrain || noSurface) return this.refuseEnter(s, m.reqId, 'There is no ground to stand on');
    this.askAgainWhen(this.ground.spot(at.body, at.dir, this.system.body(at.body).radius), s, m);
  }

  private askAgainWhen(ground: Promise<TerrainLoadResult>, s: ShardSession, m: EnterMessage): void {
    this.groundWaits++;
    const ask = { since: this.time.upMs(), s, reqId: m.reqId };
    this.groundAsks.add(ask);
    const settle = (fn: () => void): void => {
      this.groundWaits--;
      this.ready.push(() => {
        // (One that has waited too long was told so.)
        if (this.groundAsks.delete(ask)) fn();
      });
      this.wake?.();
    };
    ground.then(
      (r) =>
        settle(() => {
          if (this.sessions.get(s.n) !== s) return;
          if (!r.ok && r.reason === 'overBudget') this.refuseEnter(s, m.reqId, terrainRefusalText(r));
          else this.client(s, m);
        }),
      (e: unknown) =>
        settle(() => {
          this.groundFault(e);
          if (this.sessions.get(s.n) === s) this.refuseEnter(s, m.reqId, NO_GROUND);
        }),
    );
  }

  /** Ground that cannot be read is its asker's to do without: everybody else flies on. */
  private groundFault(e: unknown): void {
    this.deps.log('ground-fault', { error: e instanceof Error ? (e.stack ?? e.message) : String(e) });
  }

  /** Nobody waits for ground for ever. */
  private groundLate(up: number): void {
    for (const ask of this.groundAsks) {
      if (up - ask.since < GROUND_WAIT_MS) continue;
      this.groundAsks.delete(ask);
      if (this.sessions.get(ask.s.n) === ask.s) this.refuseEnter(ask.s, ask.reqId, NO_GROUND);
    }
  }

  /**
   * The disc of collision surface a craft of `vehicleId` on the pad has built under it when it is put there
   * (`warmStartSurface`: the direction of the craft's origin in the body's frame, a quarter of its structure's
   * bounding radius and 3 m, at least 8 m), found by placing one as `materialise` does (`placeStart`, about half a
   * millisecond; the direction in the body's frame is the same at every tick). Null when there is nothing to build
   * (an unknown vehicle or pad, a body without terrain). Made once a vehicle and pad.
   */
  private padDisc(vehicleId: string, siteId: string, padId: string): PadDisc | null {
    const key = `${vehicleId}@${siteId}/${padId}`;
    const known = this.padDiscs.get(key);
    if (known !== undefined) return known;
    const defs = this.deps.defs;
    const site = own(defs.sites, siteId);
    let disc: PadDisc | null = null;
    if (site && own(defs.vehicles, vehicleId) && sitePads(site).some((p) => p.id === padId) && this.frames.base(site.bodyId).hasTerrain) {
      const tick = this.deps.settings.epochTick;
      const ut = utOfTick(tick);
      const sc: ScenarioDef = { id: `pad-surface:${key}`, name: key, vehicle: vehicleId, site: siteId, pad: padId, startUt: ut, start: { kind: 'pad' }, stagesAlreadyFired: 0, target: null, suggestedLanding: null, milestones: [] };
      const { vessel } = placeStart(defs, this.host.frames, sc, padId, { craftId: 'pad-surface', ids: { next: (v: string) => `pad-surface~${v}` } }, tick, true);
      disc = { bodyId: site.bodyId, dir: quat.rotateInv(this.host.frames.orientAt(site.bodyId, ut), v3.normalize(vessel.r)), radius: Math.max(8, structureOf(vessel).boundingRadius * 0.25 + 3) + PAD_WARM_MARGIN };
    }
    this.padDiscs.set(key, disc);
    return disc;
  }

  /**
   * THE SEAT OF A CRAFT THAT STANDS ON A PAD AND NO HOST HOLDS (an attach) WAITS WHILE THE COLLISION SURFACE UNDER THE
   * PAD IS COLD (`PAD_WARM_SLICE`): true, it is carried out again by the pass in which `warmPads` has finished the
   * surface. A request behind another for the same pad waits with it. Its site's ground is in (`awaitGround` before
   * it). (A spawn waited here too until request universe-directory-45: its pad is booked and warmed before the seat
   * now, `warmPadGround`.)
   */
  private awaitPadSurface(ask: { s: ShardSession; m: EnterMessage } | null, vehicleId: string, siteId: string, padId: string): boolean {
    const disc = this.padDisc(vehicleId, siteId, padId);
    if (disc === null) return false;
    const key = `${vehicleId}@${siteId}/${padId}`;
    const waits = this.padWaits.some((w) => w.key === key);
    if (!waits && this.host.frames.terrain.prewarmCollision(disc.bodyId, disc.dir, disc.radius, 0) === 0) return false;
    if (ask !== null || !waits) this.padWaits.push({ key, disc, ask });
    return true;
  }

  /** Ask for the ground under a site's pads; a later pass finds it in. */
  private askSite(siteId: string): void {
    if (this.padSitesAsked.has(siteId)) return;
    this.padSitesAsked.add(siteId);
    const done = (): void => {
      this.padSitesAsked.delete(siteId);
      this.wake?.();
    };
    this.ground.site(siteId).then(done, done);
  }

  /**
   * THE GROUND UNDER A BOOKED PAD IS MADE READY BEFORE ITS SEAT (the universe's
   * d793d042; `HostOptions.warmPad`, asked once a pass for every pad the host was told of and has not seen warm, at the
   * start of the run before any island flies): the site's ground first (`ShardGround.site`; answered by a later pass),
   * then A SLICE of the collision surface under the pad a call (`PAD_WARM_SLICE` vertices, what `awaitPadSurface`'s wait
   * did for a spawn until this), true in the call whose slice leaves none missing - the directory seats the launch in
   * that pass (`padWarm`) and the host builds the craft right after (`materialise`) on a warm surface. The disc is the
   * widest a craft of the vehicles asked for builds there (`bookedDisc`: a booking names no vehicle).
   */
  private warmPadGround(pad: { siteId: string; padId: string }): boolean {
    if (!this.ground.siteIn(pad.siteId)) {
      this.askSite(pad.siteId);
      return false;
    }
    const disc = this.bookedDisc(pad.siteId, pad.padId);
    if (disc === null) return true;
    this.carried.add('pad surface');
    return this.host.frames.terrain.prewarmCollision(disc.bodyId, disc.dir, disc.radius, PAD_WARM_SLICE) === 0;
  }

  /**
   * The disc a booked pad is warmed over: the widest a craft builds under it on the pad (`padDisc`) OF THE VEHICLES THE
   * SESSIONS OF THIS SHARD HAVE ASKED TO LAUNCH (`spawnVehicles`: a booking names no vehicle, and the queue may give a
   * request another pad than it asked for) - every vehicle of the library when none is known (a directory restored with a
   * booking). Null where none builds one. (Over the library's widest, the stack's Ka Lae pad took 214 slices where its
   * own vehicle takes some 16: builder 20's first form.)
   */
  private bookedDisc(siteId: string, padId: string): PadDisc | null {
    const asked = [...new Set(this.spawnVehicles.values())].sort();
    const vehicles = asked.length > 0 ? asked : Object.keys(this.deps.defs.vehicles).sort();
    let widest: PadDisc | null = null;
    for (const vehicleId of vehicles) {
      const d = this.padDisc(vehicleId, siteId, padId);
      if (d !== null && (widest === null || d.radius > widest.radius)) widest = d;
    }
    return widest;
  }

  /**
   * One slice of the surface under the pad the first waiting request names (`PAD_WARM_SLICE` vertices); in the pass
   * after the one that left none missing, every request that waits for it is carried out, in arrival order (the
   * build, and the few vertices the craft's own warm-up still finds, `PAD_WARM_MARGIN`, are never added to a slice).
   */
  private warmPads(): void {
    const first = this.padWaits[0];
    if (!first) return;
    this.carried.add('pad surface');
    const terrain = this.host.frames.terrain;
    if (terrain.prewarmCollision(first.disc.bodyId, first.disc.dir, first.disc.radius, 0) > 0) {
      terrain.prewarmCollision(first.disc.bodyId, first.disc.dir, first.disc.radius, PAD_WARM_SLICE);
      return;
    }
    const go = this.padWaits.filter((w) => w.key === first.key);
    const rest = this.padWaits.filter((w) => w.key !== first.key);
    this.padWaits.length = 0;
    this.padWaits.push(...rest);
    for (const { ask } of go) if (ask !== null && this.sessions.get(ask.s.n) === ask.s) this.client(ask.s, ask.m);
  }

  /**
   * The craft of a row the directory seated on a pad and no host holds yet: built from its vehicle, on the pad's
   * final surface, at the row's tick. Built HERE, where the frames and the ground are; the craft ids and the
   * row's state are the directory's, by two calls of the door (a host writes into no record it read).
   */
  private materialise(rec: PortVessel): Vessel | null {
    if (rec.pad === null || rec.pad === undefined || !rec.landed) return null;
    const launch = rec.crafts.length === 1 ? undefined : launchOfRows(this.deps.defs, rec.crafts);
    if (launch === null) return null;
    const craft = rec.crafts[0]!;
    const slash = rec.pad.indexOf('/');
    const siteId = rec.pad.slice(0, slash);
    const padId = rec.pad.slice(slash + 1);
    const site = own(this.deps.defs.sites, siteId);
    if (!site || !own(this.deps.defs.vehicles, craft.vehicleId)) return null;
    if (this.port.pilotsAboard(rec.id).length === 0) {
      // (It stands there with nobody aboard, and somebody comes near: it is shown when the ground under it is in, and
      // the surface under it is made a slice a pass like that of any pad.)
      if (!this.ground.siteIn(siteId)) {
        this.askSite(siteId);
        return null;
      }
      if (this.awaitPadSurface(null, craft.vehicleId, siteId, padId)) return null;
    }
    // (Never a height that is not the pad's. Whoever was seated there before the ground was in has no ship: it goes back, and nobody else hears of it.)
    if (!this.ground.siteIn(siteId)) {
      this.deps.log('pad-ground-missing', { vesselId: rec.id, pad: rec.pad });
      this.askSite(siteId);
      this.ready.push(() => {
        this.dir.u.remove(rec.id, 'rolledBack', true);
        this.host.settle();
      });
      return null;
    }
    const tick = rec.headTick;
    const sc: ScenarioDef = { id: `spawn:${craft.craftId}`, name: craft.name, vehicle: craft.vehicleId, site: siteId, pad: padId, startUt: utOfTick(tick), start: { kind: 'pad' }, stagesAlreadyFired: 0, target: null, suggestedLanding: null, milestones: [] };
    const placed = placeStart(this.deps.defs, this.host.frames, sc, padId, { craftId: craft.craftId, ids: { next: (vehicleId: string) => this.dir.craftId(vehicleId) }, ...(launch ? { launch } : {}) }, tick, true);
    const vessel = placed.vessel;
    if (launch) vessel.id = rec.id;
    const name = craft.name.trim();
    if (name !== '') vessel.name = name;
    for (const c of vessel.crafts) {
      const row = rec.crafts.find((r) => r.craftId === c.craftId);
      c.ownerId = (row ?? craft).ownerId;
      if (row && row.name.trim() !== '') c.name = row.name.trim();
    }
    // The row stands where the craft does: the directory entered it at the pad's point, the craft's own origin
    // is above it by its build, and a host that takes a row's vessel in puts it where the row says.
    const fixed = quat.rotateInv(this.host.frames.orientAt(rec.bodyId, utOfTick(tick)), vessel.r);
    const radius = v3.len(vessel.r);
    this.dir.setState(rec.id, tick, rec.bodyId, true, { x: Math.asin(fixed.z / radius), y: Math.atan2(fixed.y, fixed.x), z: radius - this.host.frames.info(rec.bodyId).radius }, { x: 0, y: 0, z: 0 });
    warmStartSurface(this.host.frames, rec.bodyId, vessel, utOfTick(tick));
    return vessel;
  }

  private async start({ stored, buildChanged, inputs = [], foreignTails = [], upMs }: Extract<ToShard, { t: 'start' }>): Promise<void> {
    const t0 = this.deps.now();
    const defs = this.deps.defs;
    const defsHash = hashLibrary(defs);
    this.system = createBodySystem(defs);
    this.rules = rulesOfSettings(defs, this.deps.settings);
    // (The pilots' last durable input numbers, up-time going on from the store's, the store's durable number: the directory's.)
    this.dir.begin(stored, inputs, upMs);
    // A HOST OF A SHARED UNIVERSE (`HostOptions.shared`): it reads the rules' bound of an
    // island's work (`contact.islandWorkPerTick`, a bucket) and lands its islands on the canonical cut.
    const options = { terrain: this.deps.terrain, recordOps: true, shared: true, canonicalPose: canonicalPoseOp, checkpoints: this.deps.settings.cadence, materialise: (rec: PortVessel) => this.materialise(rec), warmPad: (pad: { siteId: string; padId: string }) => this.warmPadGround(pad), settlements: (id: string, revision: number) => this.towns.body(id, revision) };
    // THE GROUND THE SIMULATION IS PROMISED (`./ground.ts`): which bodies are home is `BodyFrames`' statement of the
    // library, read here and decided nowhere in server/. Every home body is in before anything of the universe is made.
    this.frames = new BodyFrames(this.system, this.deps.terrain);
    this.ground = new ShardGround({ terrain: this.deps.terrain, ...homeGround(this.frames), pads: (siteId) => this.padGround(siteId), now: this.deps.now, log: this.deps.log });
    await this.ground.wake();
    let outageMs = 0;
    let restoredLines: IslandLine[] = [];
    const sweep: DecodeSweepReport | null = stored ? decodeSweep(defs, stored, { defs, system: this.system, terrain: this.deps.terrain, rules: this.rules }, this.deps.now) : null;
    this.dir.makeUniverse();
    this.port = this.dir.u;
    this.towns = new Settlements(this.dir.u, stored);
    if (stored) {
      for (const { id, error } of sweep!.unread) this.deps.log('document-unread', { vesselId: id, error });
      for (const row of sweep!.refused) this.setAside(stored, row, sweep!.unread);
      this.host = await this.restoredHost(stored, options, foreignTails, sweep!.unread);
      this.stream = this.streamOf(this.host);
      this.towns.attach(this.host);
      // (The islands as they were restored, before anything is said to them: what `ready` states, and what a
      // drain's `frozen` is compared with. The restart itself is an input: every pilot's socket is lost.)
      restoredLines = this.islandLines();
      // The restart, said once (15.4): the outage, the resume window, every session's socket lost.
      // (A universe that slept was never down: what fell due meanwhile is done now, each at its own instant.)
      if (upMs === undefined) outageMs = this.dir.restarted(buildChanged);
      else this.dir.beginPass();
      this.host.settle();
    } else {
      this.host = new UniverseHost({ universe: this.port, ...options });
      this.stream = this.streamOf(this.host);
      this.towns.attach(this.host);
    }
    this.house = this.houseOf(this.host);
    if (stored) this.house.restore(stored);
    this.deeds = new Deeds(this.dir.u, (event, fields) => this.deed(event, fields));
    this.host.taps.push({ effect: (e) => this.deeds.heard(e) });
    this.outs = [...this.outs, this.house];
    this.lanes = new LaneExecutor(this.port, this.host, this.deps.settings.trailingBatchTicks);
    this.watch(this.host);
    if (this.host.restoredInexact.length > 0) this.deps.log('restore-inexact', { islands: this.host.restoredInexact });
    this.port.flush(true);
    this.lastHeartbeatUp = this.time.upMs();
    this.dir.tendStanding();
    this.started = true;
    const live = this.dir.liveClock();
    this.say({ t: 'ready', restored: stored !== null, restoreMs: this.deps.now() - t0, outageMs, rules: this.rules, defsHash, liveClock: live, upMs: this.dir.time.instantMs(), islands: restoredLines, restoredInexact: [...this.host.restoredInexact], sweep });
  }

  /** A stored row that cannot be read leaves the universe before it opens (`./setAside.ts`): kept by the store, named in the log. */
  private setAside(stored: StoredUniverse, row: RefusedRow, unread: readonly UnreadDocument[]): void {
    this.say({ t: 'setAside', row: setAside(this.port, this.frames, stored, row, unread) });
  }

  /** The host of what the store holds. A row the restore finds it cannot read (a journal that does not replay) is set aside, and the host is made again without it. */
  private async restoredHost(stored: StoredUniverse, options: Omit<HostOptions, 'universe'>, foreignTails: readonly string[], unread: readonly UnreadDocument[]): Promise<UniverseHost> {
    for (;;) {
      let row: RefusedRow;
      try {
        await this.holdSeatedPads();
        const host = await restoreHost({ universe: this.port, ...options }, stored);
        // A tail another build wrote may have broken a ship into other pieces than the directory knows: such an island cannot go on.
        const strange = foreignTails.find((id) => host.islands.has(id) && !this.sameMembers(host, id));
        if (strange === undefined) return host;
        host.dispose();
        row = { table: 'island_ckpt', key: strange, error: 'its journal, written by another build, replays to other vessels than the directory has' };
      } catch (e) {
        if (!(e instanceof UnreadableRow) || !(e.table === 'island_ckpt' ? stored.islands : stored.vessels).has(e.key)) throw e;
        row = { table: e.table, key: e.key, error: e.message };
      }
      this.setAside(stored, row, unread);
    }
  }

  private sameMembers(host: UniverseHost, islandId: string): boolean {
    const known = this.port.islands.get(islandId);
    const members = new Set(host.islands.get(islandId)!.island.members.map((m) => m.vessel.id));
    return known !== undefined && [...known.vessels].every((id) => members.has(id)) && [...members].every((id) => known.vessels.has(id) || known.copies.has(id));
  }

  /**
   * The sessions' stream of a host's islands and the parts that ask it, made where the host stands. What the directory
   * decided for a session is not the stream's to word: it says where it was told, to the directory's half.
   */
  private streamOf(host: UniverseHost): IslandStream {
    const stream = new IslandStream(host, { told: (e, at) => this.dir.effect(e, at) });
    this.islandOut = new IslandOut(host, stream);
    this.records = new RecordsOut(this.port, stream);
    this.wantedOut = new WantedOut({ structure: stream.structures.source, ...this.towns.sources });
    this.towns.onChange = (change) => this.wantedOut.changed(change);
    this.towns.onState = (id) => this.wantedOut.stirred(id);
    const picture = [this.wantedOut, this.islandOut, new NearOut(stream, () => this.rules.limits, this.wantedOut), new PersonsOut(stream, () => this.rules.limits, (s) => this.heard.get(s) ?? 0), new SlowOut(stream)];
    this.seen = new Set(picture);
    this.outs = [...picture, this.records];
    return stream;
  }

  /** The house of goals on a host: what it needs of the ground, the pads and the sessions. */
  private houseOf(host: UniverseHost): AgentHost {
    return new AgentHost({
      defs: this.deps.defs, terrain: this.deps.terrain, u: this.dir.u, host, plan: this.deps.plan, now: this.deps.now, log: (event, fields) => this.deed(event, fields),
      leaving: () => this.leavesUp !== null,
      siteReady: (siteId) => {
        if (this.ground.siteIn(siteId)) return true;
        this.askSite(siteId);
        return false;
      },
      padReady: (pad, vehicleId) => {
        const slash = pad.indexOf('/');
        const siteId = pad.slice(0, slash);
        if (this.ground.siteIn(siteId)) return !this.awaitPadSurface(null, vehicleId, siteId, pad.slice(slash + 1));
        this.askSite(siteId);
        return false;
      },
      launch: (who, r) => {
        const asked = this.askedOf(r);
        if (typeof asked === 'string') return asked;
        this.spawnVehicles.set(who, r.vehicle);
        const answer = this.dir.spawn(who, 1, asked.request, asked.facts);
        this.host.settle();
        if (answer.state !== 'refused') return null;
        this.spawnVehicles.delete(who);
        return answer.reason;
      },
      launchOver: (who) => {
        this.spawnVehicles.delete(who);
        this.dir.cancelSpawn(who);
        this.host.settle();
      },
      stand: (r) => this.stand(r),
      towns: this.towns,
      viewed: (clockId) => [...this.sessions.values()].some((s) => this.stream.viewedClock(s.accountId) === clockId),
    });
  }

  /** Puts the craft of a launch on its pad as it would stand there now, for a look at what it could do from there; or why it would not. */
  private stand(r: LaunchRequest): (() => CraftLook) | string {
    const { defs } = this.deps;
    const vehicle = own(defs.vehicles, r.vehicle);
    const site = own(defs.sites, r.site);
    const padId = r.pad ?? (site && sitePads(site)[0]?.id);
    if (!vehicle || !site || padId === undefined) return 'There is no such launch.';
    if (!this.ground.siteIn(site.id)) {
      this.askSite(site.id);
      return 'The ground there is being loaded: ask again in a moment.';
    }
    const asked = this.askedOf(r);
    if (typeof asked === 'string') return asked;
    const no = unfitForPads(this.dir.u, asked.facts);
    if (no !== null) return no;
    const launch = r.load?.length ? composeLaunch(vehicle, r.load, defs) : undefined;
    if (typeof launch === 'string') return launch;
    launch?.crafts.forEach((c, i) => (c.craftId = `asked-${i}`));
    return () => {
      const tick = Math.ceil(this.port.liveTick());
      const sc: ScenarioDef = { id: `asked:${vehicle.id}`, name: r.name, vehicle: vehicle.id, site: site.id, pad: padId, startUt: utOfTick(tick), start: { kind: 'pad' }, stagesAlreadyFired: 0, target: null, suggestedLanding: null, milestones: [] };
      const { vessel, env } = placeStart(defs, this.host.frames, sc, padId, { craftId: 'asked-0', ids: { next: (v: string) => `asked~${v}` }, ...(launch ? { launch } : {}) }, tick, true);
      return { vessel, craft: 0, env, tick };
    };
  }

  /**
   * Flush now: an island's advance says so when a collision
   * destroyed a part or broke a joint between vessels of two owners (`AdvanceReport.flushNow`: the island's rule,
   * read here and decided nowhere in server/). The pass that hears it makes its batch at once and marks it: the
   * writer commits it without waiting for its interval (`FromShard` `batch.now`).
   */
  private watch(host: UniverseHost): void {
    // (A HOST KEEPS EVERY ISLAND'S JOURNAL IN MEMORY UNLESS IT IS TOLD NOT TO, `UniverseHost.retainJournal`: for a
    // caller that replays it, `journalOf`. Nothing of a shard does: the rows go to the store, and until builder 9
    // every row of every island stayed in the isolate for the island's life as well.)
    host.retainJournal = false;
    // THE ENDS OF FOLLOWINGS (./closing.ts): read where the islands are stepped,
    // told to every session before its frame (`partOf`), each outcome that ends one sent as a record.
    const closing = new ClosingWatch((id) => host.islands.get(id)?.island ?? null);
    this.closing = closing;
    host.taps.push({
      advanced: (islandId, report) => {
        if (report.flushNow) this.flushNowAsked = true;
        closing.advanced(islandId);
      },
      ops: (islandId, ops) => closing.ops(islandId, ops),
      islandClosed: (islandId) => closing.closed(islandId),
    });
  }

  private islandLines(): IslandLine[] {
    const out: IslandLine[] = [];
    for (const h of [...this.host.islands.values()].sort((a, b) => (a.id < b.id ? -1 : 1))) {
      const members = h.island.members.map((m) => m.vessel.id);
      const pilots: IslandLine['pilots'] = [];
      for (const p of this.port.pilots.values()) if (p.vesselId !== null && members.includes(p.vesselId)) pilots.push({ accountId: p.accountId, connected: p.connected });
      out.push({ islandId: h.id, clockId: h.clockId, tick: h.island.tick, hash: h.island.hash(), seq: h.seq, members, behind: h.behind, held: (this.port.islands.get(h.id)?.heldFor.size ?? 0) > 0, pilots });
    }
    return out;
  }

  // ---------------------------------------------------------------------------------------- sessions

  private open(m: Extract<ToShard, { t: 'open' }>): void {
    if (m.watches) {
      const s: ShardSession = { n: m.session, accountId: `watch#${m.session}`, token: m.token, watches: m.accountId };
      this.sessions.set(s.n, s);
      this.dir.watches(s);
      return;
    }
    const before = this.port.pilots.get(m.accountId);
    if (m.resume && (!before || before.sessionId !== m.token)) {
      this.say({ t: 'opened', session: m.session, ok: false, text: 'The session ended.' });
      return;
    }
    const old = this.byAccount.get(m.accountId);
    if (old) {
      this.sessions.delete(old.n);
      this.acksTold.delete(old.n);
    }
    // (A second session of the account takes the first over; a resume is the same session's socket back.)
    this.dir.connect(m.accountId, m.callsign, m.token);
    this.host.settle();
    const s: ShardSession = { n: m.session, accountId: m.accountId, token: m.token };
    this.sessions.set(s.n, s);
    this.byAccount.set(s.accountId, s);
    // Whatever replica the client holds is not the server's island any more: its next messages hold the island.
    this.stream.resync(m.accountId);
    // (A page says itself what it looks at, also when it comes back.)
    this.stream.look(m.accountId, { mode: 'ride' });
    // (`opened` with the seat as it stands now, the pilot's clock, the rules: said where the directory stands.)
    this.dir.opened(m.session, m.accountId, m.token, m.resume);
  }

  private lost(m: Extract<ToShard, { t: 'lost' }>): void {
    const s = this.sessions.get(m.session);
    if (!s) return;
    this.sessions.delete(m.session);
    if (s.watches !== undefined) {
      this.stream.drop(s.accountId);
      this.dir.lost(m.session, false);
      return;
    }
    this.acksTold.delete(m.session);
    if (this.byAccount.get(s.accountId) === s) this.byAccount.delete(s.accountId);
    if (!this.byAccount.has(s.accountId)) this.accountsGone.set(s.accountId, this.time.upMs());
    // (Its page knows nobody when it is back: what befalls those it saw is kept for nobody until then.)
    this.stream.meetsAnew(s.accountId);
    // Declared at once unless another session of the account took this one over (U16; D84, D89): the latches
    // and the grace begin, a waiting launch request is passed over.
    this.dir.lost(m.session, m.over);
    if (m.over) return;
    this.host.settle();
  }

  /** The host-number maps of accounts with no session past the reconnect grace go (`accountsGone`); an account back in time is no longer gone. */
  private forgetGone(up: number): void {
    if (this.accountsGone.size === 0) return;
    const graceMs = this.rules.disconnect.reconnectGrace * 1000;
    for (const [accountId, at] of this.accountsGone) {
      if (this.byAccount.has(accountId)) this.accountsGone.delete(accountId);
      else if (up - at >= graceMs) {
        this.hostSeqs.delete(accountId);
        this.hostCmds.delete(accountId);
        this.actsTaken.delete(accountId);
        this.accountsGone.delete(accountId);
      }
    }
  }

  private entered(s: ShardSession, reqId: number, result: EnteredMessage['result']): void {
    this.dir.shipsDue(s.n);
    this.gate.hold({ t: 'entered', session: s.n, reqId, result });
  }

  private refuseEnter(s: ShardSession, reqId: number, reason: string, instead: EnterRequest | null = null): void {
    this.entered(s, reqId, { ok: false, reason, instead });
  }

  /** What a pad is asked to take of a vehicle at a site: a function of the library and the rules, measured once and kept. Null when either is unknown. */
  private factsOf(vehicleId: string, siteId: string): VehicleFacts | null {
    const site = own(this.deps.defs.sites, siteId);
    const vehicle = own(this.deps.defs.vehicles, vehicleId);
    if (!site || !vehicle) return null;
    const key = `${vehicle.id}@${site.bodyId}`;
    let facts = this.vehicleFacts.get(key);
    if (!facts) {
      const caps = analyzeVehicle(this.deps.defs, vehicle, { rules: this.rules, launchBodyId: site.bodyId });
      const built = assembleVessel(this.deps.defs, vehicle.id, { craft: { craftId: 'facts', joinedTick: 0, ids: { next: (v: string) => `facts~${v}` } } });
      facts = { vehicleId: vehicle.id, massKg: caps.massWet, diameter: caps.diameter, radius: Math.max(caps.height, caps.diameter) / 2, originHeight: -vesselBaseY(built), command: true };
      this.vehicleFacts.set(key, facts);
    }
    return facts;
  }

  /** Somebody asks to be somewhere: at the helm of a ship from a pad, in a seat of one that is there, or on their feet. */
  private enter(s: ShardSession, m: EnterMessage): void {
    const r = m.request;
    if (r.kind === 'craft') return this.launch(s, m, r);
    this.carried.add(r.kind);
    let now = this.dir.enter(s.accountId, r);
    if ('wait' in now && now.wait === 'pad') {
      // (A craft that stands on a pad and no host holds is built on the pad's ground when its seat is taken.)
      const slash = now.pad.indexOf('/');
      const siteId = now.pad.slice(0, slash);
      if (this.awaitGround(s, m, siteId) || this.awaitPadSurface({ s, m }, now.vehicleId, siteId, now.pad.slice(slash + 1))) return;
      now = this.dir.enter(s.accountId, r, true);
    }
    if ('wait' in now) {
      if (now.wait === 'ground') this.awaitSpot(s, m, now);
      return;
    }
    this.host.settle();
    this.entered(s, m.reqId, now);
  }

  /** A launch as the directory is asked for it: with what its vehicle and its loads ask of a pad. A sentence: it cannot go up like this. */
  private askedOf(r: LaunchRequest): { request: SpawnRequest; facts: VehicleFacts } | string {
    const bare = this.factsOf(r.vehicle, r.site)!;
    const facts = r.load?.length ? ladenFacts(this.deps.defs, this.deps.defs.vehicles[r.vehicle]!, r.load, bare) : bare;
    if (typeof facts === 'string') return facts;
    // (No pad named: the smallest that is free and takes it.)
    return { request: { vehicleId: r.vehicle, site: r.site, pad: r.pad ?? '', slot: r.slot, name: r.name, ...(r.owner !== undefined ? { owner: r.owner } : {}), ...(r.access ? { access: r.access } : {}), ...(r.load?.length ? { load: r.load } : {}) }, facts };
  }

  private launch(s: ShardSession, m: EnterMessage, r: LaunchRequest): void {
    if (this.leavesUp !== null) return this.refuseEnter(s, m.reqId, `The server is about to be updated: launches go on after that, ${atMost(this.leavesUp - this.time.upMs())}.`);
    // (The surface under its pad is not waited for here: the directory books the pad and holds the launch first in its queue until this
    // host's `warmPad` says the ground is ready, `warmPadGround`. The site's ground is in before the directory is asked.)
    if (this.awaitGround(s, m, r.site)) return;
    // (A launch's pass holds every island of the isolate for as long as it lasts: what it took is in the metrics, `slow`.)
    this.carried.add('launch');
    const t0 = this.deps.now();
    const asked = this.askedOf(r);
    if (typeof asked === 'string') return this.refuseEnter(s, m.reqId, asked);
    const t1 = this.deps.now();
    // (The vehicle a booked pad is warmed for, until the launch is answered otherwise or cancelled: `bookedDisc`.)
    this.spawnVehicles.set(s.accountId, r.vehicle);
    const answer = this.dir.spawn(s.accountId, m.reqId, asked.request, asked.facts);
    if (answer.state !== 'queued') this.spawnVehicles.delete(s.accountId);
    this.host.settle();
    this.carried.add(`launch: the vehicle's measure ${(t1 - t0).toFixed(0)} ms, the directory and the craft on its pad ${(this.deps.now() - t1).toFixed(0)} ms`);
    if (answer.state === 'seated') this.entered(s, m.reqId, this.dir.entered(s.accountId, m.reqId, { ok: true, vesselId: answer.vesselId, clockId: answer.clockId }));
    else if (answer.state === 'refused') this.refuseEnter(s, m.reqId, answer.reason, answer.alternative && { ...r, site: answer.alternative.site, pad: answer.alternative.pad, slot: answer.alternative.slot });
    // (A request that waits is told its place by the directory's own effects, and its seat when its turn comes.)
  }


  private answer(s: ShardSession, cmdId: number, refused: string | null, appliedTick: number | null = null, founded?: string): void {
    this.gate.hold({ t: 'cmd', session: s.n, cmdId, ok: refused === null, appliedTick, reason: refused, alternative: null, ...(founded === undefined ? {} : { founded }) });
  }

  /** A goal is given, held, taken up again or called off; how its plan went is told with the goals. */
  private goal(s: ShardSession, { ask, cmdId }: Extract<ClientMessage, { type: 'goal' }>): void {
    const by = { page: s.token, id: cmdId };
    if (this.sentAgain(s, cmdId)) return this.house.again(s.accountId, by);
    const enter = ask.kind === 'set' || ask.kind === 'preview' ? ask.enter : null;
    // (A launch is judged as if its owner had asked for it themselves.)
    const no = enter === null ? null : refusalOf({ type: 'enter', reqId: 0, request: enter }, this.deps.defs, this.port.clocks);
    this.carried.add('goal');
    const reason = no ?? this.house.ask(s.accountId, ask, by);
    this.answerAct(s, { t: 'cmd', session: s.n, cmdId, ok: reason === null, appliedTick: null, reason, alternative: null });
    this.host.settle();
    this.dir.shipsDue(s.n);
  }

  /** What concerns the directory and no tick. */
  private manage(s: ShardSession, m: Extract<ClientMessage, { type: 'manage' }>): void {
    const { ask } = m;
    if (ask.kind === 'scrap') {
      const refused = this.towns.scrap(s.accountId, ask.craft);
      this.dir.shipsDue(s.n);
      return this.answer(s, m.cmdId, refused);
    }
    if (ask.kind === 'settlement') {
      const answer = this.towns.ask(s.accountId, ask.settlement, ask.op);
      this.dir.shipsDue(s.n);
      return answer.ok ? this.answer(s, m.cmdId, null, null, ask.op.op === 'found' ? answer.settlement : undefined) : this.answer(s, m.cmdId, answer.reason);
    }
    if (ask.kind === 'thing' || ask.kind === 'crew' || ask.kind === 'claim') {
      const done = this.dir.manage(s.accountId, ask);
      if (done.ok && ask.kind === 'claim') this.deed('claim', { by: s.accountId, craft: ask.craft });
      if (done.ok && ask.kind === 'crew') this.deed('crew', { by: s.accountId, crew: ask.crew, ask: Object.keys(ask).filter((k) => k !== 'kind' && k !== 'crew') });
      this.host.settle();
      this.dir.shipsDue(s.n);
      return this.answer(s, m.cmdId, done.ok ? null : done.reason);
    }
    if (ask.kind !== 'prepare') return this.answer(s, m.cmdId, 'The game cannot do that yet');
    if (ask.load?.length) return this.answer(s, m.cmdId, 'A vehicle is prepared with nothing in its bays for now');
    const answer = this.dir.prepare(s.accountId, { site: ask.site, pad: ask.pad, name: ask.name, access: ask.access }, this.factsOf(ask.vehicle, ask.site)!);
    this.host.settle();
    this.dir.shipsDue(s.n);
    this.answer(s, m.cmdId, answer.ok ? null : answer.reason);
  }

  /** A button of the station the session says it is at, or of a body on foot: the island judges at the tick whether it is. */
  private act(s: ShardSession, m: Extract<ClientMessage, { type: 'act' }>): void {
    const vesselId = this.port.pilots.get(s.accountId)?.vesselId ?? '';
    if (vesselId === '' && !this.host.walks(s.accountId)) return this.answer(s, m.cmdId, 'You are not in the world yet');
    let cmds = this.hostCmds.get(s.accountId);
    if (this.sentAgain(s, m.cmdId)) return;
    this.flown(s);
    const answer = this.host.input(s.accountId, { kind: 'act', vesselId, station: m.station, action: m.action, arg: m.arg }, m.tick);
    const r = commandResultOf(m.cmdId, answer);
    const awaited = r.ok && answer.awaited;
    // (What is only judged at its tick is answered then: nobody is told that it was done before it was.)
    if (!awaited) this.answerAct(s, { t: 'cmd', session: s.n, cmdId: m.cmdId, ok: r.ok, appliedTick: r.appliedTick, reason: r.reason, alternative: r.alternative });
    // (One the island queued for its stamp: the host's number of it, for what the universe may still tell of it.)
    if (r.ok && answer.fate === 'queued') {
      if (!cmds) this.hostCmds.set(s.accountId, (cmds = new Map()));
      cmds.set(answer.seq, { cmdId: m.cmdId, awaited });
      if (cmds.size > HOST_SEQS_KEPT) cmds.delete(cmds.keys().next().value!);
    }
  }

  /** True: it was given before the line broke, and its answer, if there is one, goes out once more. */
  private sentAgain(s: ShardSession, cmdId: number): boolean {
    let taken = this.actsTaken.get(s.accountId);
    if (taken?.token !== s.token) this.actsTaken.set(s.accountId, (taken = { token: s.token, answers: new Map() }));
    const before = taken.answers.get(cmdId);
    if (before !== undefined) {
      if (before !== null) this.gate.hold({ ...before, session: s.n });
      return true;
    }
    taken.answers.set(cmdId, null);
    if (taken.answers.size > HOST_SEQS_KEPT) taken.answers.delete(taken.answers.keys().next().value!);
    return false;
  }

  /** An act or a goal is answered, and the answer kept for a session that asks again. The later word on one is the truth. */
  private answerAct(s: ShardSession, answer: ActAnswer): void {
    const taken = this.actsTaken.get(s.accountId);
    if (taken?.token === s.token && taken.answers.has(answer.cmdId)) taken.answers.set(answer.cmdId, answer);
    this.gate.hold(answer);
  }

  /**
   * An input the directory or the island did not take (counted; logged once a second at most: a client can send
   * sixty a second). ITS CLIENT IS TOLD AT ONCE (`drop`: the session's `inputDropped`, protocol 7): the sample
   * will never be applied, and a predicting client flies on it until it hears. One for a station its hand has left says so.
   */
  private refusedInput(s: ShardSession, seq: number, reason: string): void {
    this.inputsRefused++;
    this.say({ t: 'drop', session: s.n, seq, reason: reason === LAST_STATION ? 'station' : 'refused' });
    const up = this.time.upMs();
    if (up - this.refusalLoggedUp < 1000) return;
    this.refusalLoggedUp = up;
    this.deps.log('input-refused', { session: s.n, reason, refused: this.inputsRefused });
  }

  /**
   * A MESSAGE `refusalOf` REFUSED (./validate.ts): its sender is told why where the message has an answer (an
   * `enter`: `entered`; an act, a time request, whatever is managed: `cmd`; an input: `drop`), and the refusal is counted against the
   * account (`clientRefusals`, the metrics' `clientRefused`) and logged once a second at most. Nothing else is done.
   */
  private refuseClient(s: ShardSession, m: ClientMessage, reason: string): void {
    this.clientRefused++;
    if (this.clientRefusals.size >= CLIENT_REFUSALS_KEPT && !this.clientRefusals.has(s.accountId)) this.clientRefusals.clear();
    this.clientRefusals.set(s.accountId, (this.clientRefusals.get(s.accountId) ?? 0) + 1);
    switch (m.type) {
      case 'enter':
        this.refuseEnter(s, m.reqId, reason);
        break;
      case 'act':
      case 'time':
      case 'manage':
      case 'goal':
        this.answer(s, m.cmdId, reason);
        break;
      case 'input':
        for (const sample of m.samples) this.say({ t: 'drop', session: s.n, seq: sample.seq, reason: 'refused' });
        break;
      default:
        break;
    }
    const up = this.time.upMs();
    if (up - this.clientRefusalLoggedUp < 1000) return;
    this.clientRefusalLoggedUp = up;
    this.deps.log('client-refused', { session: s.n, accountId: s.accountId, type: m.type, reason: reason.slice(0, 200), refused: this.clientRefused, byAccount: this.clientRefusals.get(s.accountId) });
  }

  /** How many of an account's messages were refused by `refusalOf` (`refuseClient`; bounded, emptied past `CLIENT_REFUSALS_KEPT` accounts). */
  refusalsOf(accountId: string): number {
    return this.clientRefusals.get(accountId) ?? 0;
  }

  /** The session flies the craft it was seated in (its first input): the stay on the pad counts from here (9.4). */
  private flown(s: ShardSession): void {
    const pilot = this.port.pilots.get(s.accountId);
    if (!pilot || pilot.flown || pilot.vesselId === null) return;
    this.dir.flownTo(s.accountId);
    // (Its record says from now on until when the pad is the ship's.)
    this.dir.shipsDue(s.n);
  }

  private client(s: ShardSession, m: ClientMessage): void {
    const u = this.port;
    if (s.watches !== undefined && !WATCHER_MESSAGES.includes(m.type)) return;
    switch (m.type) {
      case 'input': {
        const pilot = u.pilots.get(s.accountId);
        const newest = m.samples.at(-1);
        if (newest !== undefined) this.heard.set(s, newest.seq);
        if (!pilot || (pilot.vesselId === null && !this.host.walks(s.accountId))) {
          this.inputCounts.noSeat += m.samples.length;
          for (const sample of m.samples) this.say({ t: 'drop', session: s.n, seq: sample.seq, reason: 'refused' });
          return;
        }
        this.flown(s);
        for (const sample of m.samples) {
          const r = this.host.input(s.accountId, { kind: 'sample', vesselId: pilot.vesselId ?? '', station: sample.station, controls: sample.controls }, sample.applyTick);
          // WRITTEN, THEN TOLD: the acknowledgement promises an applied tick, so it waits for the batch that holds
          // the input's journal row (`Told`: the batch still to be made counts). It is told in the CLIENT's
          // number of the input: the host numbers an account's inputs itself, commands included.
          if (r.acceptance.accepted && r.receipt?.accepted) {
            this.inputCounts.applied++;
            // (The host's number of the sample, for what the universe says of it later: `dropped`.)
            let seqs = this.hostSeqs.get(s.accountId);
            if (!seqs) this.hostSeqs.set(s.accountId, (seqs = new Map()));
            seqs.set(r.seq, sample.seq);
            if (seqs.size > HOST_SEQS_KEPT) seqs.delete(seqs.keys().next().value!);
            this.dir.inputRow({ at: u.writeSeq, accountId: s.accountId, session: s.token, seq: sample.seq });
            // (THE ROUTE, request server-persistence-5 A: `atOnce` = the island stood at the stamp or past it and applied the sample within the call; else it waits in the island's queue for its stamp.)
            this.gate.hold({ t: 'ack', session: s.n, seq: sample.seq, tick: r.receipt.appliedTick, atOnce: r.fate === 'atOnce' });
          } else this.refusedInput(s, sample.seq, r.acceptance.accepted ? r.receipt?.reason ?? 'not applied' : r.acceptance.reason);
        }
        return;
      }
      case 'act':
        this.act(s, m);
        return;
      case 'enter':
        this.enter(s, m);
        return;
      case 'enterCancel':
        this.spawnVehicles.delete(s.accountId);
        this.dir.cancelSpawn(s.accountId);
        this.host.settle();
        return;
      case 'exit': {
        const a = this.dir.leave(s.accountId);
        this.stream.leaves(s.accountId);
        this.host.settle();
        this.dir.shipsDue(s.n);
        this.answer(s, m.reqId, a.ok ? null : (a.reason ?? 'No seat to leave'), a.ok ? u.liveTick() : null);
        return;
      }
      case 'manage':
        this.manage(s, m);
        return;
      case 'goal':
        this.goal(s, m);
        return;
      case 'time': {
        const answer = this.dir.timeRequest(s.accountId, m.tick, m.request);
        if (m.request.kind === 'home' && !answer.ok) this.deed('home-refused', { by: s.accountId, why: answer.why ?? null, reason: answer.reason ?? null });
        this.host.settle();
        // (Worded of the directory's records as they stand once the host has carried out what the request decided.)
        const r = this.dir.timeResult(s.accountId, m.cmdId, answer);
        this.gate.hold({ t: 'cmd', session: s.n, cmdId: m.cmdId, ok: r.ok, appliedTick: r.appliedTick, reason: r.reason, alternative: r.alternative });
        return;
      }
      case 'target':
        this.dir.setTarget(s.accountId, m.ref === null ? null : m.ref.kind === 'vessel' ? m.ref.id : m.ref.kind === 'port' ? m.ref.vesselId : null);
        return;
      case 'quick':
        this.dir.quick(s.n, m.phrase, m.toAccountId);
        return;
      case 'subscribe':
        this.dir.subscribe(s.n, m.change);
        return;
      case 'names':
        this.dir.names(s.n, m.vessels, m.accounts);
        return;
      case 'rates':
        s.rates = m.rates;
        return;
      case 'away':
        s.away = m.on;
        if (!m.on) this.stream.resync(s.accountId);
        return;
      case 'want':
        this.wantedOut.want(s, m.docs);
        return;
      case 'view':
        this.stream.look(s.accountId, m.view);
        this.dir.looks(s.n, m.view);
        return;
      case 'resync': {
        // The client's replica cannot be reconciled (protocol 7): the island is in the session's next frame. One
        // that names an island or an epoch the session is no longer in is dropped: the enter of the new one is
        // already on its way.
        const islandId = this.stream.islandOf(s.accountId);
        if (islandId === null || islandNumber(islandId) !== m.island || u.islands.get(islandId)?.epoch !== m.epoch) {
          this.resyncs.stale++;
          return;
        }
        this.resyncs.done++;
        this.stream.resync(s.accountId);
        return;
      }
      default:
        // (What a client can take changes nothing here; pings and the time sync never leave the gateway.)
        return;
    }
  }

  private carryOut(m: ToShard): void {
    switch (m.t) {
      case 'open':
        this.open(m);
        return;
      case 'client': {
        const s = this.sessions.get(m.session);
        const decoded = decodeFrame(m.frame, { source: 'client' });
        if (!s) {
          for (const c of decoded.messages as ClientMessage[]) if (c.type === 'input') this.inputCounts.noSession += c.samples.length;
          return;
        }
        for (const c of decoded.messages as ClientMessage[]) {
          // A CLIENT'S MESSAGE IS VALIDATED WHOLE BEFORE IT TOUCHES STATE (./validate.ts, review 2's finding 1): one that
          // names what is not, or a number its field cannot mean, is refused to its sender and counted against her; it
          // has changed nothing.
          const why = refusalOf(c, this.deps.defs, this.port.clocks);
          if (why !== null) this.refuseClient(s, c, why);
          else this.client(s, c);
        }
        if (!decoded.ok) this.deps.log('link-frame-bad', { session: m.session, error: decoded.error.code });
        return;
      }
      case 'lost':
        this.lost(m);
        return;
      case 'durable':
        this.dir.durable(m.seq);
        return;
      case 'replicaLost': {
        // A session was not sent a state-form outcome of this member (its budget let it go): THE ISLAND IS TOLD THAT
        // A SENDER DID NOT DELIVER AN OUTCOME (`Island.outcomeLost`, contact-docking's d3dced20):
        // it no longer knows what a replica holds of the member and reports it whole next,
        // AND A MEMBER IT HAS NO TWIN OF (a piece it no longer follows: its
        // last word was the one that was let go) OR THAT IS HELD ON THE BODY IS DUE A WHOLE OUTCOME AT ONCE: nothing
        // else would ever put that replica right, and the member's next state form would be against a state the
        // replica never had. (`Island.replicaLost` is the other word, of a session that was SENT THE ISLAND WHOLE:
        // `islandEnter` below; nothing is due of a member such a replica holds to the bit.)
        for (const h of this.host.islands.values()) {
          if (islandNumber(h.id) !== m.island) continue;
          h.island.outcomeLost(m.vesselId);
          this.replicasLost++;
        }
        return;
      }
      case 'sleep':
        this.sleepAsked = m.aheadMs;
        return;
      case 'leave':
        this.leavesUp = m.untilUpMs;
        this.dir.u.launchesHeld = true;
        this.leavingLookUp = -Infinity;
        return;
      case 'freeze':
        // (Carried out when the islands of this pass stand at its up-time: `pass`.)
        if (!this.frozen) this.freezeAsked = m.reason;
        return;
      case 'thaw':
        if (this.frozen === 'recovering') {
          this.frozen = null;
          this.dir.goTime();
        }
        return;
      case 'ask': {
        if (m.what === 'census') {
          // (The expiry sweep before the first document, then the census at its bounded cost: a request beyond the
          // pass's one build waits in the inbox for the next pass.)
          const census = this.dir.census(m.soi ?? '', m.since ?? null, this.frozen !== null);
          if (census === null) this.inbox.push(m);
          else this.say({ t: 'answer', id: m.id, data: census });
          return;
        }
        this.say({ t: 'answer', id: m.id, data: m.what === 'islands' ? this.islandLines() : m.what === 'state' ? this.state() : m.what === 'figures' ? figuresOf(this.dir.u) : this.dir.document(m.what, this.frozen !== null) });
        return;
      }
      case 'seed': {
        // THE SEEDING STEP (`./seed.ts`; the operator switch is the process's to check): refused while frozen.
        const answer = this.frozen ? { tick: Math.ceil(this.port.liveTick()), made: m.seeds.map(() => ({ ok: false as const, error: 'the universe is frozen' })) } : seedVessels({ defs: this.deps.defs, u: this.port, ids: { next: (vehicleId: string) => this.dir.craftId(vehicleId) }, host: this.host, log: this.deps.log }, m.seeds);
        for (const made of answer.made) if (made.ok) this.seeded.push(made.vesselId);
        this.say({ t: 'answer', id: m.id, data: answer });
        return;
      }
      case 'start':
        return;
    }
  }

  /** The operator's state: the directory's part (its rows, its documents, its batch) and this isolate's (its islands, its lanes, its ground). */
  private state(): Record<string, unknown> {
    return {
      ...this.dir.state(),
      lanes: { ...this.lanes.counts, lagCap: this.port.rules.time.lagCap, trailingBatchTicks: this.deps.settings.trailingBatchTicks },
      sweepsInPass: this.sweeps.inPass,
      flushNows: this.flushNows,
      replicasLost: this.replicasLost,
      seeded: [...this.seeded],
      frozen: this.frozen,
      resting: this.resting,
      heldSites: this.ground.heldSites(),
      islands: this.islandLines(),
      sessions: this.sessions.size,
      terrainRefusals: this.host.terrainRefusals(),
    };
  }

  /**
   * The freeze of a drain or of a lost database (15.4): the islands stand at this tick boundary, each is
   * checkpointed, and a last batch holds this up-time. It is called when the pass has brought every island to its
   * up-time, and up-time stands THERE: a restored island is then where its clock is, and takes no step before
   * its clock runs again (an island frozen a pass behind its clock made that step at the restore, without its pilot).
   */
  private freeze(reason: 'drain' | 'recovering'): void {
    if (this.frozen) return;
    const t0 = this.deps.now();
    this.dir.stopTime();
    this.frozen = reason;
    this.host.settle();
    this.host.checkpointAll();
    const seq = this.port.flush(true);
    this.say({ t: 'frozen', seq, freezeMs: this.deps.now() - t0, liveTick: this.port.liveTick(), islands: this.islandLines() });
  }

  // ------------------------------------------------------------------------------------------- a pass

  /**
   * What a session is sent of this pass: THE ISLAND'S PART, made here where the host stands (the stream's take with every entry's place,
   * then whatever the parts of ./out have for it, and the feed's lines), handed to the directory's half, which joins it with what the
   * directory decided for the session, adds its documents and says the frame (`DirectoryDoor.tellAll`: every session's part in one call).
   */
  private partOf(s: ShardSession, up: number): IslandPart {
    const stream = this.stream.take(s.accountId, this.islandOut.frames(s));
    this.islandOut.taken(s, stream);
    const messages: ServerMessage[] = [];
    // (What moves is not told to a page that is hidden: it is sent the island whole when it is back. The numbers of frames are said once, whoever looks.)
    const away = s.away === true;
    if (away) stream.entries = stream.entries.filter(({ place, message }) => place.part !== 2 || message.type === 'frames');
    for (const o of this.outs) if (!(away && this.seen.has(o)) && o.due(s, up)) o.push(s, messages);
    return {
      stream,
      away,
      debris: this.records.debris(s, stream),
      closing: this.closingMarks.length > 0 ? this.closingMarks : null,
      members: this.islandOut.members(s),
      messages,
      // (Without their callsigns: accounts are the directory's.)
      viewed: this.stream.viewedClock(s.accountId),
      lines: this.feedBeat.take(s, up) ? this.stream.feedOf(s.accountId) : null,
    };
  }

  /** Whether the universe stands and this core makes passes of it (it was started or took a dead isolate's islands over): a pass of such a core begins with the pass's time. */
  get running(): boolean {
    return this.started;
  }

  /** Whether nothing flies and nobody is connected: the tick loop may stop (6.2). */
  get idle(): boolean {
    return this.quiet && this.inbox.length === 0;
  }

  /**
   * Nothing flies, nobody is connected and nothing waits for ground: what the metrics state as `idle`. (Not the
   * inbox: a question of the operator's page that arrives while a pass awaits, a rest takes half a second, is in
   * the inbox when that pass's sample is made, and the sample of a resting shard is the heartbeat's only one.)
   */
  private get quiet(): boolean {
    return this.started && this.host.islands.size === 0 && this.sessions.size === 0 && this.ready.length === 0 && this.groundWaits === 0 && this.padWaits.length === 0 && !this.host.falling && this.house.flying() === 0;
  }

  /**
   * The server could sleep for all that is here: nothing flies, nobody is connected, no flight is on a clock. (A parked ship
   * whose path ends in the air is paced by a clock too: its fate is a timer, and the server is back for it.)
   */
  private get calm(): boolean {
    if (!this.quiet) return false;
    for (const clock of this.port.clocks.values()) for (const id of clock.vessels) if (this.flies(id)) return false;
    return true;
  }

  private flies(vesselId: string): boolean {
    const rec = this.port.vessels.get(vesselId);
    return rec !== undefined && rec.clockId !== null && rec.status !== 'passive' && rec.status !== 'tombstone';
  }

  /** What keeps this shard from being calm, in words. */
  private holds(): string {
    const out: string[] = [];
    const watching = [...this.sessions.values()].filter((s) => s.watches !== undefined).length;
    if (this.sessions.size > watching) out.push(`${this.sessions.size - watching} connected`);
    if (watching > 0) out.push(`${watching} watching`);
    for (const h of this.host.islands.values()) {
      for (const m of h.island.members) {
        const by = restlessBy(h.island, m.vessel);
        out.push(`${m.vessel.name} (${m.vessel.id}): ${by.cause}${by.module === null ? '' : `, ${by.module} on ${by.parts.slice(0, 4).join(', ')}`}`);
      }
    }
    for (const clock of this.port.clocks.values()) for (const id of clock.vessels) if (this.flies(id) && this.port.vessels.get(id)!.islandId === null) out.push(`${id} is ${this.port.vessels.get(id)!.status} on clock ${clock.id}`);
    const goals = this.house.flying();
    if (goals > 0) out.push(`${goals} goals under way`);
    if (this.groundWaits > 0 || this.padWaits.length > 0 || this.ready.length > 0) out.push('a request waits for ground');
    return out.length === 0 ? 'nothing that has a name' : [...out.slice(0, 8), ...(out.length > 8 ? [`and ${out.length - 8} more`] : [])].join('; ');
  }

  /**
   * NOBODY IS THERE AND SOMETHING STILL MOVES (src/universe/host/forcedRest.ts): put to rest, and named to the operator. The
   * server then sleeps at once: it has been without anybody for longer than it waits for somebody.
   */
  private restlessPutToRest(up: number): void {
    const { forcedRestS, forcedRestAllS } = this.deps.settings;
    if (forcedRestS === undefined || this.frozen) return;
    if (this.unplayedSinceUp === null) return this.restless.forget();
    if (this.calm || up - this.restlessLookUp < RESTLESS_LOOK_MS) return;
    this.restlessLookUp = up;
    const vessels = this.restless.look(this.host, { restS: forcedRestS, allS: forcedRestAllS ?? Infinity });
    if (vessels.length === 0) return;
    for (const v of vessels) this.deps.log('forced-rest', { ...v });
    this.say({ t: 'forcedRest', vessels });
    this.port.flush(true);
    if (this.calm) this.calmSinceUp = this.aloneSinceUp;
  }

  /** What a build that cannot read the islands would put back to where it last stood or coasted. (A piece nobody can fly is not waited for.) */
  private sayUnderWay(up: number): void {
    if (this.leavesUp === null || this.frozen || up - this.leavingLookUp < LEAVING_LOOK_MS) return;
    this.leavingLookUp = up;
    const vessels = this.host.underWay().flatMap(({ vessel, island }) => {
      const rec = this.port.vessels.get(vessel.id);
      return rec && rec.crafts.some((c) => c.command) ? [{ vesselId: vessel.id, name: vessel.name, why: restlessBy(island, vessel).cause }] : [];
    });
    const now = JSON.stringify(vessels);
    if (now === this.saidUnderWay) return;
    this.saidUnderWay = now;
    this.say({ t: 'underWay', vessels });
  }

  /** The answer to `sleep`: when nothing holds the universe its last batch is the last word of this isolate. */
  private async answerSleep(aheadMs: number, up: number): Promise<void> {
    const wakes = this.dir.nextWaking();
    const why = this.frozen ? 'the clocks stand' : !this.calm || this.inbox.length > 0 ? this.holds() : wakes !== null && wakes.upMs - up <= aheadMs ? `${wakes.kind} is due in ${Math.round((wakes.upMs - up) / 1000)} s` : null;
    if (why !== null) return this.say({ t: 'awake', why });
    // (An isolate ended with its ground still loaded leaves some of that memory with the process, now and then hundreds of MB.)
    if (this.ground.awake) await this.ground.rest();
    // (Without the expiry sweep: it runs before the first document of a universe that is awake.)
    const live = this.dir.document('live', true) as LiveAnswer;
    this.say({ t: 'slept', seq: this.port.flush(true), upMs: up, wakes, live, figures: figuresOf(this.dir.u) });
    this.slept = true;
  }

  /** The shard rests (6.2, the warm level): only the launch bodies' pyramids are resident, and nothing is stepped. */
  get resting(): boolean {
    return this.started && !this.ground.awake;
  }

  /** A vessel is on a clock or paced by one (a piece in the air outside any island, a passive vessel whose fate a clock paces): its ground may be asked. */
  private onClock(): boolean {
    // (Asked every pass of a shard that is about to rest: of what can have a clock, not of all that is parked.)
    const { clocks, vessels, wanderers } = this.port;
    const has = (id: string): boolean => (vessels.get(id)?.clockId ?? null) !== null;
    for (const clock of clocks.values()) for (const id of clock.vessels) if (has(id)) return true;
    for (const id of wanderers) if (has(id)) return true;
    return false;
  }

  /** What the terrain authority says of itself, where it does (the baked authority; a stand-in has no account). */
  private terrainAccount(): ShardMetrics['terrain'] {
    const terrain = this.deps.terrain as TerrainProvider & { diagnostics?: () => { cache: { tiles: number; bytes: number; charged: number; booked: number; budget: number; ceiling: number }; collisionMemoBytes: Record<string, number>; residency: Record<string, { state: string; bytes: number }> } };
    if (typeof terrain.diagnostics !== 'function') return null;
    const d = terrain.diagnostics();
    const bodies: Record<string, { state: string; bytes: number }> = {};
    for (const [id, r] of Object.entries(d.residency)) if (r.state !== 'unloaded') bodies[id] = { state: r.state, bytes: r.bytes };
    return { tiles: d.cache.tiles, bytes: d.cache.bytes, charged: d.cache.charged, booked: d.cache.booked, budget: d.cache.budget, ceiling: d.cache.ceiling, memoBytes: Object.values(d.collisionMemoBytes).reduce((a, b) => a + b, 0), bodies };
  }

  /**
   * One pass. Returns how long the caller may sleep, ms: to the next control-tick boundary while anything
   * flies or anybody is connected, else to the directory's earliest timer or the idle heartbeat.
   */
  async pass(): Promise<number> {
    const t0 = this.deps.now();
    this.passSince = t0;
    // (How late this pass begins against the boundary the pass before asked for: `ShardMetrics.lateMax`.)
    this.lateNow = this.dueAt === null ? 0 : Math.max(0, t0 - this.dueAt);
    if (this.lateNow > this.lateMax) this.lateMax = this.lateNow;
    const wait = await this.passOnce(t0);
    this.dueAt = Number.isFinite(wait) && !this.idle ? this.deps.now() + wait : null;
    this.passSince = null;
    this.doing = 'between passes';
    return wait;
  }

  /** What the shard is at, for whoever asks while a pass holds its thread (./whereabouts.ts). A read. */
  whereabouts(): Record<string, unknown> {
    const island = this.host?.underway ?? null;
    return {
      doing: this.doing,
      passMs: this.passSince === null ? null : Math.round(this.deps.now() - this.passSince),
      carried: [...this.carried],
      island: island === null ? null : { id: island.id, tick: island.tick, bodies: island.members.length, vessels: island.members.slice(0, 12).map((m) => m.vessel.id) },
      islands: this.host?.islands.size ?? 0,
      groundAsked: (this.host?.terrainPending() ?? null) !== null,
    };
  }

  private async passOnce(t0: number): Promise<number> {
    if (!this.started) {
      const first = this.inbox.findIndex((m) => m.t === 'start');
      if (first < 0) return Infinity;
      const [m] = this.inbox.splice(first, 1) as [Extract<ToShard, { t: 'start' }>];
      this.doing = 'the start';
      await this.start(m);
      this.flushOut();
      return 0;
    }
    // (Its last batch has left: only the freeze of a drain that came at the same moment is still answered.)
    if (this.slept && !this.inbox.some((m) => m.t === 'freeze')) return Infinity;
    this.slept = false;
    // (Up-time and the wall clock are read once, where the directory stands, and stand for the pass.)
    this.dir.beginPass();
    const up = this.time.upMs();
    const lead = this.deps.settings.readyAheadS * 1000;
    // A RESTING SHARD HAS ITS GROUND BACK BEFORE ANYTHING IS CARRIED OUT OR STEPPED: for what arrived (a socket),
    // and ahead of the directory's earliest timer (6.2: "a worker and the terrain it needs are ready 60 s before it").
    if (!this.ground.awake) {
      this.doing = 'waking the ground';
      const due = this.dir.nextDueUpMs();
      if (this.inbox.some((m) => m.t === 'open' || m.t === 'client' || m.t === 'lost' || m.t === 'seed') || (due !== null && due - up <= lead)) {
        await this.ground.wake();
        this.quietSinceUp = null;
        this.deps.log('ground-awake', { ms: Math.round(this.ground.counts.lastWakeMs), forTimer: due !== null && due - up <= lead });
      }
    }
    if (this.groundWaits > 0) this.carried.add('loading');
    this.doing = 'what arrived';
    for (const m of this.inbox.splice(0)) {
      if (m.t === 'open' || m.t === 'seed') this.carried.add(m.t);
      this.carryOut(m);
    }
    this.forgetGone(up);
    this.groundLate(up);
    // (What waited for the ground of a site: in arrival order, after what arrived in this pass.)
    for (const fn of this.ready.splice(0)) {
      this.carried.add('ground');
      fn();
    }
    // (A slice of the surface under the pad a request waits for, and what waited for it once it is whole: `warmPads`.)
    if (this.ground.awake) this.warmPads();
    // (A resting shard steps nothing: no island, no session, no vessel on a clock and no timer within the lead.)
    if (!this.frozen && this.ground.awake) {
      const tStep = this.deps.now();
      this.doing = 'the goals';
      this.house.pass(up);
      this.doing = 'the islands';
      // (A contact that changed nothing of a member but its state is told in some 230 bytes where the whole member is 2,760.)
      for (const h of this.host.islands.values()) h.island.compactOutcomes = true;
      // (The lanes' executor: every island to its clock while `lagCap` is 0; a freeze that was asked brings them there in any lane.)
      this.lanes.pass(up, this.freezeAsked !== null);
      this.towns.pass();
      for (const b of this.host.takeBrokenFlights()) this.deps.log('broken-step', { ...b });
      for (const w of this.host.takeTerrainWaits()) if (w.behind || w.ms >= WAIT_WORTH_A_LINE_MS) this.deps.log('terrain-wait', { island: w.islandId, vessels: w.vesselIds.slice(0, 8), ms: Math.round(w.ms), behind: w.behind, over: w.over });
      // THE EXPIRY SWEEP WHILE A SESSION IS OPEN (6.2: it "is skipped while no session is open and no public document
      // is requested"): the universe runs it after an island's step, at a connect, a spawn and a census; a pilot in
      // the menu with nothing in the air is none of those, and what was past its date stood in My Ships until
      // somebody flew. When it is due and anybody is connected, it runs in the pass.
      if (this.sessions.size > 0 && this.dir.sweepDue()) {
        const report = this.port.sweepIfDue();
        if (report) {
          this.host.settle();
          this.sweeps.inPass++;
        }
      }
      this.deeds.look(up);
      const wanted = this.dir.tendThings();
      if (wanted) this.host.settle();
      // (It looks again in a moment: a ground that is refused or cannot be read is asked for then.)
      for (const { body, dir } of wanted ?? []) this.ground.spot(body, dir, this.system.body(body).radius).catch((e: unknown) => this.groundFault(e));
      this.totals.stepMs += this.deps.now() - tStep;
    }
    // AN INPUT THAT WAS QUEUED FOR ITS TICK AND WHOSE VESSEL LEFT ITS ISLAND BEFORE IT IS NEVER APPLIED (request
    // server-persistence-5 B): the universe says so (`IslandStream.dropped`, in the host's numbers). A LEVER SAMPLE:
    // its acknowledgement that still waits for its batch is withdrawn, and the client is told `drop` in its own
    // number; one whose acknowledgement has left already is told dropped all the same (the later word is the
    // truth; counted: `ackedThenDropped`). A COMMAND: its `commandResult` is said again, not ok.
    for (const s of this.sessions.values()) {
      for (const c of this.stream.outcomes(s.accountId)) {
        const cmds = this.hostCmds.get(s.accountId);
        const cmd = cmds?.get(c.seq);
        cmds?.delete(c.seq);
        // (Of one that was answered when it was queued, only that nothing came of it.)
        if (cmd !== undefined && (cmd.awaited || !c.ok)) this.answerAct(s, { t: 'cmd', session: s.n, cmdId: cmd.cmdId, ok: c.ok, appliedTick: c.ok ? c.tick : null, reason: c.ok ? null : (c.reason ?? 'Refused'), alternative: null });
      }
      const dropped = this.stream.dropped(s.accountId);
      if (dropped.length === 0) continue;
      const seqs = this.hostSeqs.get(s.accountId);
      const cmds = this.hostCmds.get(s.accountId);
      for (const d of dropped) {
        const cmdId = cmds?.get(d.seq)?.cmdId;
        if (cmdId !== undefined) {
          cmds!.delete(d.seq);
          this.inputCounts.droppedCommands++;
          this.answerAct(s, { t: 'cmd', session: s.n, cmdId, ok: false, appliedTick: null, reason: d.reason === 'station' ? 'You sat down elsewhere before it was done' : 'The craft left its island before it was done', alternative: null });
          continue;
        }
        const seq = seqs?.get(d.seq);
        if (seq === undefined) continue;
        seqs!.delete(d.seq);
        if (this.acksTold.get(s.n)?.has(seq)) this.inputCounts.ackedThenDropped++;
        else this.withdrawn.add(`${s.n}:${seq}`);
        this.inputCounts.droppedQueued++;
        this.say({ t: 'drop', session: s.n, seq, reason: d.reason });
      }
    }
    // Written, then told: the answers of the calls that are durable now.
    for (const told of this.gate.release()) {
      if (told.t === 'ack') {
        if (this.withdrawn.delete(`${told.session}:${told.seq}`)) continue;
        this.inputCounts.acksTold++;
        let recent = this.acksTold.get(told.session);
        if (!recent) this.acksTold.set(told.session, (recent = new Set()));
        recent.add(told.seq);
        if (recent.size > HOST_SEQS_KEPT) recent.delete(recent.values().next().value!);
      }
      this.say(told);
    }
    // (The input numbers whose batch is durable are what a resume retires: kept where the batches leave, `DirectoryCore.flushOut`.)
    const tTell = this.deps.now();
    this.doing = 'telling the sessions';
    // EVERY SESSION'S ISLAND PART IS MADE FIRST, THEN ALL ARE HANDED OVER IN ONE CALL (making a
    // session's documents writes no row, so the session after it finds nothing provisional that it left). THE
    // ACCOUNT'S SHIPS, when the directory's half finds a session's due: the two figures of a ship that only the
    // holder of its vessel has (its crew, the delta-v it has left) are made here for the rows it names,
    // that session's frame leaves with them, and the sessions after it are told on.
    const parts: SessionPart[] = [];
    // (The ends of followings the islands told since the last pass: every session is told them before its frame.)
    this.closingMarks = this.closing?.take() ?? [];
    for (const s of this.sessions.values()) parts.push({ session: s.n, part: this.partOf(s, up) });
    if (parts.length > 0) for (let due = this.dir.tellAll(parts); due !== null; due = this.dir.tellShips(due.session, shipFiguresOf(this.host, due.ids)));
    this.totals.tellMs += this.deps.now() - tTell;
    this.dir.tickLines(this.stream.takeNews());
    this.doing = 'the rest and the store';
    this.aloneSinceUp = this.sessions.size > 0 ? null : (this.aloneSinceUp ?? up);
    // (Whoever only looks on is no reason for anything to go on moving.)
    this.unplayedSinceUp = this.byAccount.size > 0 ? null : (this.unplayedSinceUp ?? up);
    if (this.ground.awake) this.restlessPutToRest(up);
    this.sayUnderWay(up);
    if (this.calm) this.calmSinceUp ??= up;
    else this.calmSinceUp = null;
    // The heartbeat (the contract: a restored universe goes on from the up-time of the store's last batch).
    const beat = (this.idle ? this.deps.settings.idleHeartbeatS : 1) * 1000;
    if (!this.frozen && up - this.lastHeartbeatUp >= beat) {
      this.port.flush(true);
      this.lastHeartbeatUp = up;
    }
    // A freeze that was asked: the islands stand at this pass's up-time and its sessions were told of it; the
    // freeze's batch is the last of the pass.
    if (this.freezeAsked !== null) {
      this.freeze(this.freezeAsked);
      this.freezeAsked = null;
    }
    // THE IDLE STATE (6.2): nothing flies, nobody is connected and no vessel is on a clock for the interval, and
    // the directory's earliest timer is farther than the lead: the shard rests.
    const release = this.deps.settings.idleReleaseS * 1000;
    if (this.ground.awake && !this.frozen) {
      if (this.idle && !this.onClock()) {
        this.quietSinceUp ??= up;
        const due = this.dir.nextDueUpMs();
        if (up - this.quietSinceUp >= release && (due === null || due - up > lead)) {
          await this.ground.rest();
          this.deps.log('ground-rest', { ms: Math.round(this.ground.counts.lastRestMs), quietS: (up - this.quietSinceUp) / 1000 });
        }
      } else this.quietSinceUp = null;
    }
    if (this.sleepAsked !== null) await this.answerSleep(this.sleepAsked, up);
    this.sleepAsked = null;
    this.metrics(t0);
    this.flushOut();
    if (this.slept) return Infinity;
    // (Frozen: nothing moves until it is told to; what arrived while this pass awaited is carried out at once.)
    if (this.frozen) return this.inbox.length > 0 ? 0 : Infinity;
    if (!this.idle) return Math.max(0, (Math.floor(up / CONTROL_MS) + 1) * CONTROL_MS - (this.time.upMs() + (this.deps.now() - t0)));
    // ONE TIMER (6.2): the directory's earliest (a resting shard is back the lead before it), the heartbeat, and the rest itself.
    const due = this.dir.nextDueUpMs();
    const timer = due === null ? Infinity : this.ground.awake ? due : Math.max(up, due - lead);
    const rest = this.ground.awake && this.quietSinceUp !== null ? this.quietSinceUp + release : Infinity;
    return Math.max(0, Math.min(timer, rest, this.lastHeartbeatUp + beat) - up);
  }

  private metrics(t0: number): void {
    const now = this.deps.now();
    const ms = now - t0;
    this.passMs.push(ms);
    this.recentPasses.push({ at: now, ms });
    this.busyMs += ms;
    this.passes++;
    this.totals.busyMs += ms;
    this.house?.passed(ms, this.time.upMs());
    // (One that holds the thread this long says so itself: past `ISOLATE_SILENCE_MS` the process ends for it.)
    if (ms >= PASS_WORTH_A_LINE_MS) this.deps.log('pass-slow', { ms: Math.round(ms), what: [...this.carried].sort(), islands: this.host.islands.size, vessels: [...this.host.islands.values()].flatMap((h) => h.island.members.map((m) => m.vessel.id)).slice(0, 12) });
    // (A pass that was long or late by more than half a control tick is kept with what it carried out.)
    if (ms > CONTROL_MS / 2 || this.lateNow > CONTROL_MS / 2) {
      this.slow.push({ upMs: this.time.upMs(), passMs: ms, lateMs: this.lateNow, what: [...this.carried].sort() });
      if (this.slow.length > SLOW_PASSES_KEPT) this.slow.shift();
    }
    this.carried.clear();
    // A report a second, and AT ONCE WHEN THE SHARD GOES IDLE OR IS FROZEN (or leaves either): the process watches
    // for an isolate that has work and reports nothing (review 1, finding 14), and "has work" is the last report's word.
    const calm = this.calmSinceUp !== null;
    if (now - this.lastMetricsAt < 1000 && this.quiet === this.saidIdle && calm === this.saidCalm && (this.frozen !== null) === this.saidFrozen) return;
    this.saidIdle = this.quiet;
    this.saidCalm = calm;
    this.saidFrozen = this.frozen !== null;
    this.recentPasses = this.recentPasses.filter((p) => now - p.at < PASSES_OVER_MS);
    const longest = this.recentPasses.map((p) => p.ms).sort((a, b) => b - a);
    const span = this.lastMetricsAt === 0 ? 1000 : now - this.lastMetricsAt;
    const sorted = this.passMs.slice().sort((a, b) => a - b);
    const at = (q: number): number => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
    const heap = process.memoryUsage();
    const metrics: ShardMetrics = {
      // (Not the pass's: the process keeps this clock while the universe sleeps, and a pass that puts the ground to rest takes a second.)
      upMs: this.dir.time.instantMs(),
      liveTick: this.port.liveTick(),
      islands: this.host.islands.size,
      sessions: this.sessions.size,
      passes: this.passes,
      passP50: at(0.5),
      // (Of a shard that hardly makes passes one long one is no load: those it did not make were short.)
      passP95: longest[Math.floor(Math.max(longest.length, FEWEST_PASSES) * 0.05)] ?? 0,
      passP99: at(0.99),
      passMax: sorted[sorted.length - 1] ?? 0,
      lateMax: this.lateMax,
      slow: this.slow.slice(),
      // (A report made at once after another, at an idle flip: no interval to divide by.)
      busy: span > 0 ? this.busyMs / span : 0,
      idle: this.quiet,
      frozen: this.frozen !== null,
      heapUsedBytes: heap.heapUsed,
      heapTotalBytes: heap.heapTotal,
      batches: this.dir.batchCount(),
      restoredInexact: this.host.restoredInexact.length,
      inputs: { applied: this.inputCounts.applied, refused: this.inputsRefused, noSession: this.inputCounts.noSession, noSeat: this.inputCounts.noSeat, acksTold: this.inputCounts.acksTold, acksWaiting: this.gate.waiting, droppedQueued: this.inputCounts.droppedQueued, ackedThenDropped: this.inputCounts.ackedThenDropped, droppedCommands: this.inputCounts.droppedCommands },
      resyncs: { ...this.resyncs },
      totals: { ...this.totals, passes: this.passes },
      goals: this.house.figures(),
      ground: { awake: this.ground.awake, sites: this.ground.heldSites(), wakes: this.ground.counts.wakes, rests: this.ground.counts.rests, lastWakeMs: this.ground.counts.lastWakeMs, lastRestMs: this.ground.counts.lastRestMs, lastSiteMs: this.ground.counts.lastSiteMs, sitesRefused: this.ground.counts.sitesRefused, waiting: this.groundWaits, waits: { ...this.host.terrainWaits } },
      terrain: this.terrainAccount(),
      rest: { calmSinceUpMs: this.calmSinceUp, aloneSinceUpMs: this.aloneSinceUp, holds: this.aloneSinceUp !== null && !calm ? this.holds() : null },
      kept: { hostSeqs: this.hostSeqs.size, hostCmds: this.hostCmds.size, accountsGone: this.accountsGone.size },
    };
    this.say({ t: 'metrics', metrics });
    this.passMs = [];
    this.lateMax = 0;
    this.busyMs = 0;
    this.lastMetricsAt = now;
  }
}

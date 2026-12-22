/**
 * A SHARD'S CORE (docs/ARCHITECTURE.md 6.2, 15.4, 16.1): the universe of src/universe run on real time. It is
 * what a worker isolate holds (`./isolate.ts`), and nothing in it knows a thread, a socket or a database: it
 * is told things (`ToShard`), says things (`FromShard`), and is asked for one pass at a time. NO RULE OF THE
 * GAME IS HERE: the directory (`Universe`) decides, its host (`UniverseHost`) steps real islands and keeps the
 * journal, `HostMessages` words what each session must be sent; this file carries a client's messages to
 * those calls and their answers back, and moves up-time.
 *
 * WHERE THE DIRECTORY'S RECORDS LIVE (the directory seam's stage 5). This core holds THE HOST AND ITS ISLANDS and
 * reaches the one `Universe` two ways, and by nothing else: THE HOST'S PORT (`DirectoryPort`: the records as a
 * host reads them and the calls a host makes) and THE DOOR (`./directory.ts`, `DirectoryDoor`: what a session
 * says to the directory, the batches, the join of a session's stream, the documents).
 *
 *   ONE ISOLATE   (`new ShardCore(deps)` with no `directory`) the core makes the directory's half itself: the
 *                 port IS the `Universe`, the door is an object, and nothing crosses anything.
 *   IN A WORKER   (`deps.directory`, `./split.ts`) the `Universe` stands on the process's main thread: the port
 *                 is a mirror kept by the directory's replies, the door's calls are calls this isolate waits
 *                 for, and the session's stream is made HERE of the host alone (`IslandStream`) and joined
 *                 THERE with what the directory decided (`TakeJoin`).
 *
 * The DIRECTORY ROLE of 16.1, the lease, the single writer and the read of a restart, is the process's; it hands
 * a shard what the store held and is handed every batch.
 *
 * A PASS (`pass`): what arrived is carried out in the order it arrived; up-time is read once and stands for
 * the pass; `host.runAwaited` brings every island to its plan at that up-time (it awaits ground that is on its
 * way and never a refusal: a held island holds itself only); every session is handed what it must be sent
 * (`IslandStream.take` joined with `DirectoryDocuments.take`: written, then told), a delta of its island, and a
 * key once a second; the batches the directory made go out with it. Between passes the caller SLEEPS to the next
 * control-tick boundary, or, when nothing flies and nobody is connected, to the directory's earliest timer (the
 * idle state of 6.2).
 */
import { CONTROL_TICK_STEPS } from '@/core/contracts/sim';
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import { TICKS_PER_SECOND, type ClientMessage, type ServerMessage, type UniverseRules, type WireCommand } from '@/core/contracts/net';
import type { SeatResult } from '@/core/contracts/session';
import { terrainRefusalText, type TerrainProvider } from '@/core/contracts/terrain';
import type { CheckpointCadence, StoredUniverse, UniverseTimeSource } from '@/core/contracts/universe';
import { padOf, padsOf as sitePads } from '@/core/defs/sites';
import { hashLibrary } from '@/core/defs/hash';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { canonicalPoseOp, decodeFrame, isControlFrame, nearAttitude, quantizePose } from '@/net';
import { createBodySystem, type BodySystem } from '@/sim/bodies/bodySystem';
import { utOfTick } from '@/sim/clock';
import { dirFromLatLon } from '@/sim/frames/bodyFrames';
import { ISLAND_CODEC_VERSION, type IslandCommand } from '@/sim/island';
import { BodyFrames } from '@/sim/island/frames';
import { placeStart, warmStartSurface } from '@/sim/island/start';
import { cloneVessel, structureOf, type Vessel } from '@/sim/vessel';
import { analyzeVehicle } from '@/sim/vessel/analyze';
import { CODEC_VERSION } from '@/sim/vessel/codec';
import type { MigrationRegistry } from '@/sim/vessel/migrations';
import { restoreHost, UniverseHost, UnreadableRow, type HostOptions, type SeatInput } from '@/universe/host';
import { commandResultOf, controlsOfWire, islandNumber, IslandStream, shipFiguresOf, type SessionKey } from '@/universe/messages';
import type { DirectoryPort, PortVessel } from '@/universe/port';
import type { Effect, VehicleFacts } from '@/universe/records';
import type { SessionInput } from '../db/store';
import type { FromShard, IslandLine, ShardMetrics, ToShard } from '../link/messages';
import { ClosingWatch, type ClosingMark } from './closing';
import { own, refusalOf } from './validate';
import { decodeSweep, type DecodeSweepReport, type RefusedRow } from './decodeSweep';
import { setAside } from './setAside';
import { DirectoryCore, rulesOfSettings, type DirectoryDoor, type IslandPart, type SessionPart } from './directory';
import { homeGround, ShardGround, type PadGround } from './ground';
import { LaneExecutor } from './lanes';
import { seedVessels } from './seed';

export interface ShardSettings {
  /** The rule set of the lobby, by its id in the library (`RULES`); `default` without a file is the contract's defaults. */
  rulesName: string;
  /** The rules document of a rehearsal, when the lobby's rules are not one of the library's sets (null: `rulesName` names a set of the library). */
  rulesDoc: UniverseRules | null;
  /** The lobby's epoch: the live tick at first start (a deployment setting on the tick grid; ARCHITECTURE 5.2). */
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
  /** The trailing lane's batch, ticks (`./lanes.ts`; it steps nothing in batches while `rules.time.lagCap` is 0, the default). */
  trailingBatchTicks: number;
  /** How often a connected pilot is sent its ships without a change of a seat, s (My Ships states the orbit): a deployment's setting (`SHIPS_EVERY_S`). */
  shipsEveryS: number;
  /** How far beyond a pad's blend radius the ground must be final before a craft is put on the pad, m: a deployment's setting of the terrain's residency (`PAD_GROUND_MARGIN_M`). */
  padGroundMarginM: number;
  /** THE COMPACT CONTACT OUTCOME (`COMPACT_OUTCOMES=on`): this shard's islands report state-form outcomes where they are exact (absent or false: every outcome is a whole member). */
  compactOutcomes?: boolean;
  /** NO POSE OF A MEMBER WHOSE OUTCOME IS DUE (`WITHHOLD_POSES`; the host's half of the setting: `MessagesOptions.withholdDuePoses`; the session layer's half is the gateway's). Absent or false: every pose is stated. */
  withholdPoses?: boolean;
}

export interface ShardDeps {
  defs: DefLibrary;
  terrain: TerrainProvider;
  settings: ShardSettings;
  /** A monotonic clock, ms, and the wall clock, ms since the Unix epoch. */
  now: () => number;
  wall: () => number;
  /** The migration registry the decode sweep reads stored vessels through (absent: the released one, as every decode of the build). */
  migrations?: MigrationRegistry;
  /** One batch of what the shard says (called at most once per pass, and once per answer outside a pass). Not read where `directory` is given: what is said leaves where the directory stands. */
  send: (messages: FromShard[]) => void;
  log: (event: string, fields?: Record<string, unknown>) => void;
  /**
   * THE DIRECTORY STANDS ELSEWHERE (the process's main thread; `./split.ts`): the door to it, the port a host of
   * this isolate reaches it through (made when the universe stands: a mirror's first exchange asks for every
   * record), where the stream of that host hands on what the directory decided for a session
   * (`MirrorPort.told`), and the directory's up-time and wall time as this isolate reads them (shared memory).
   * Absent: the directory stands here, and this core makes it.
   */
  directory?: { door: DirectoryDoor; port: () => DirectoryPort; told: (effect: Effect, at: number) => void; time: UniverseTimeSource };
}

/**
 * WRITE, THEN TELL (15.1; review 1, finding 3), for what THIS CORE passes on of the directory's answers (a seat,
 * a command's result, the acknowledgement of an input): held with the number of the batch that holds the
 * decision, told when the store says that batch is durable. Over the host's port (the universe's own `ToldGate`
 * is the same rule beside a `Universe`): in a worker the batch's number is the mirror's and the durable number
 * the one the writer's thread sets on shared memory.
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

/** What this core keeps of a session: its island's frames and their cadence (what the directory decided for it and its documents are kept where the directory stands). */
interface Session {
  n: number;
  accountId: string;
  token: string;
  key: SessionKey | null;
  /** The island tick the session was last sent a frame of (framed again at the same tick after a take that carried an input: `partOf`). */
  frameTick: number;
  ownSlot: number | null | undefined;
  /** Up-time of the last once-a-second work (the relevant set, `durable`, the pads, the ships). */
  secondAt: number;
  halfAt: number;
  /** Up-time of the last sample of each band of the near tier. */
  nearAt: number;
  farAt: number;
  /** The vessels the session's gateway was told are debris (`FromShard` `debris`). */
  debrisTold: Set<string>;
}

const CONTROL_MS = (CONTROL_TICK_STEPS * 1000) / TICKS_PER_SECOND;
const SLOW_VALUES = 24;
/** How many long or late passes the metrics keep. */
const SLOW_PASSES_KEPT = 32;
/** How many vessel names a session's gateway is remembered to have been told are debris. */
const DEBRIS_TOLD_KEPT = 4096;
/** How many of an account's newest lever samples are remembered by the host's number (five seconds of sixty a second: the input buffer's span). */
const HOST_SEQS_KEPT = 300;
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
/** The commands of a seat the island executes (`IslandCommand`); the rest of `WireCommand` has no mechanics yet (contact-docking). */
// (`armPort` and `undock` since contact-docking's 505f6c08: docking inside one island. What a port does with them is the island's.
// `controlPoint`, "control from here", since request server-persistence-14: the helm's control part becomes a command part or a
// docking port of the craft the helm is on, null that craft's own command part; the island refuses a part that is neither.)
const ISLAND_COMMANDS = new Set(['stage', 'abort', 'sas', 'sasMode', 'rcs', 'legs', 'lights', 'fineControl', 'armPort', 'undock', 'controlPoint']);

export class ShardCore {
  /** The directory's up-time and wall time as this isolate reads them: they stand for the length of a pass. */
  readonly time: UniverseTimeSource;
  /** THE DOOR to the directory's half (`./directory.ts`): an object of this isolate, or calls a worker waits for. */
  private readonly dir: DirectoryDoor;
  /** The directory's half itself, where it stands in this isolate (null: it stands on another thread). */
  private readonly local: DirectoryCore | null;
  private system!: BodySystem;
  private rules!: UniverseRules;
  /** THE HOST'S PORT: the `Universe` itself in one isolate, a mirror of it in a worker. Made when the universe stands. */
  private port!: DirectoryPort;
  private host!: UniverseHost;
  /** The sessions' stream of the host's islands, made where the host stands. */
  private stream!: IslandStream;
  private readonly gate = new Told<FromShard>(() => this.port);
  private lanes!: LaneExecutor;
  /** What every host of this isolate is made with (`migrate` makes a second). */
  private hostOptions!: { terrain: TerrainProvider; recordOps: boolean; shared: boolean; canonicalPose: typeof canonicalPoseOp; checkpoints: CheckpointCadence; materialise: (rec: PortVessel) => Vessel | null; warmPad: (pad: { siteId: string; padId: string }) => boolean };
  private migrations = 0;
  private frames!: BodyFrames;
  private ground!: ShardGround;
  private readonly padGrounds = new Map<string, PadGround[]>();
  /** What waited for ground that is in now (or was refused): carried out by the next pass, after what arrived. */
  private ready: (() => void)[] = [];
  /** Requests that wait for the ground of a site. */
  private groundWaits = 0;
  /** Up-time since when nothing flies, nobody is connected and no vessel is on a clock; null while something is. */
  private quietSinceUp: number | null = null;
  private readonly inbox: ToShard[] = [];
  private readonly sessions = new Map<number, Session>();
  private readonly byAccount = new Map<string, Session>();
  private started = false;
  private frozen: 'drain' | 'recovering' | null = null;
  private freezeAsked: 'drain' | 'recovering' | null = null;
  private lastHeartbeatUp = 0;
  private lastMetricsAt = 0;
  private passMs: number[] = [];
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
  /** The attaches that wait for the surface under their craft's pad (`awaitPadSurface`), in arrival order. */
  private readonly padWaits: { key: string; disc: PadDisc; s: Session; m: Extract<ClientMessage, { type: 'spawn' | 'attach' }> }[] = [];
  /** The sites whose ground a booked pad asked for and that is not in yet (`warmPadGround`). */
  private readonly padSitesAsked = new Set<string>();
  /** The vehicle each account last asked to launch (`spawn`; replaced by its next, gone with its cancel or an answer that is no wait): what a booked pad is warmed for (`bookedDisc`). */
  private readonly spawnVehicles = new Map<string, string>();
  /** What the last report said of `idle` and `frozen` (a change of either is reported at once). */
  private saidIdle = false;
  private saidFrozen = false;
  /** An advance of this pass asked for its journal to be committed at once (`watch`), and how often one did. */
  private flushNowAsked = false;
  private flushNows = 0;
  private passes = 0;
  private busyMs = 0;
  private wake: (() => void) | null = null;
  private inputsRefused = 0;
  private refusalLoggedUp = -Infinity;
  private readonly inputCounts = { applied: 0, noSession: 0, noSeat: 0, acksTold: 0, droppedQueued: 0, ackedThenDropped: 0, droppedCommands: 0 };
  /** Per account, the host's number of each command the island queued for its stamp -> the client's `cmdId` (the newest). */
  private readonly hostCmds = new Map<string, Map<number, number>>();
  /** Per account, the host's number of each lever sample the island took -> the client's own number of it (the newest `HOST_SEQS_KEPT`). */
  private readonly hostSeqs = new Map<string, Map<number, number>>();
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
  /** The isolate's time in its passes since it started, ms: in all, in the universe's stepping (`runAwaited`) and in what the sessions are handed (`tell`: the take, the key or the delta, the slow and the second's messages, their encoding). */
  private readonly totals = { busyMs: 0, stepMs: 0, tellMs: 0 };
  /** Sweeps the shard ran in a pass because a session was open and one was due (6.2). */
  private readonly sweeps = { inPass: 0 };
  /** The vessels the seeding step of this process's life made (`./seed.ts`; their craft carry the mark in their names for good). */
  private readonly seeded: string[] = [];

  constructor(private readonly deps: ShardDeps) {
    if (deps.directory) {
      this.local = null;
      this.dir = deps.directory.door;
      this.time = deps.directory.time;
    } else {
      this.local = new DirectoryCore({ defs: deps.defs, settings: deps.settings, now: deps.now, wall: deps.wall, send: deps.send, log: deps.log });
      this.dir = this.local;
      this.time = this.local.time;
    }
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
  private awaitGround(s: Session, m: Extract<ClientMessage, { type: 'spawn' | 'attach' }>, siteId: string): boolean {
    if (own(this.deps.defs.sites, siteId) === undefined || this.ground.siteIn(siteId)) return false;
    this.groundWaits++;
    const settle = (fn: () => void): void => {
      this.groundWaits--;
      this.ready.push(fn);
      this.wake?.();
    };
    this.ground.site(siteId).then(
      (r) =>
        settle(() => {
          if (this.sessions.get(s.n) !== s) return;
          if (!r.ok && r.reason === 'overBudget') this.seat(s, m.reqId, { ok: false, reason: terrainRefusalText(r), alternative: null });
          else this.client(s, m);
        }),
      (e: unknown) =>
        settle(() => {
          throw e instanceof Error ? e : new Error(String(e));
        }),
    );
    return true;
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
  private awaitPadSurface(s: Session, m: Extract<ClientMessage, { type: 'spawn' | 'attach' }>, vehicleId: string, siteId: string, padId: string): boolean {
    const disc = this.padDisc(vehicleId, siteId, padId);
    if (disc === null) return false;
    const key = `${vehicleId}@${siteId}/${padId}`;
    if (!this.padWaits.some((w) => w.key === key) && this.host.frames.terrain.prewarmCollision(disc.bodyId, disc.dir, disc.radius, 0) === 0) return false;
    this.padWaits.push({ key, disc, s, m });
    return true;
  }

  /**
   * THE GROUND UNDER A BOOKED PAD IS MADE READY BEFORE ITS SEAT (request universe-directory-45 way (a), the universe's
   * d793d042; `HostOptions.warmPad`, asked once a pass for every pad the host was told of and has not seen warm, at the
   * start of the run before any island flies): the site's ground first (`ShardGround.site`; answered by a later pass),
   * then A SLICE of the collision surface under the pad a call (`PAD_WARM_SLICE` vertices, what `awaitPadSurface`'s wait
   * did for a spawn until this), true in the call whose slice leaves none missing - the directory seats the launch in
   * that pass (`padWarm`) and the host builds the craft right after (`materialise`) on a warm surface. The disc is the
   * widest a craft of the vehicles asked for builds there (`bookedDisc`: a booking names no vehicle).
   */
  private warmPadGround(pad: { siteId: string; padId: string }): boolean {
    if (!this.ground.siteIn(pad.siteId)) {
      if (!this.padSitesAsked.has(pad.siteId)) {
        this.padSitesAsked.add(pad.siteId);
        const done = (): void => {
          this.padSitesAsked.delete(pad.siteId);
          this.wake?.();
        };
        this.ground.site(pad.siteId).then(done, done);
      }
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
    for (const w of go) if (this.sessions.get(w.s.n) === w.s) this.client(w.s, w.m);
  }

  /**
   * The craft of a row the directory seated on a pad and no host holds yet: built from its vehicle, on the pad's
   * final surface, at the row's tick. Built HERE, where the frames and the ground are; the craft ids and the
   * row's state are the directory's, by two calls of the door (a host writes into no record it read: over a
   * mirror the row it is handed is the mirror's copy).
   */
  private materialise(rec: PortVessel): Vessel | null {
    if (rec.pad === null || rec.pad === undefined || !rec.landed || rec.crafts.length !== 1) return null;
    const craft = rec.crafts[0]!;
    const slash = rec.pad.indexOf('/');
    const siteId = rec.pad.slice(0, slash);
    const padId = rec.pad.slice(slash + 1);
    const site = own(this.deps.defs.sites, siteId);
    if (!site || !own(this.deps.defs.vehicles, craft.vehicleId)) return null;
    // (Never a height that is not the pad's: a path that seats a craft on a site nobody waited for is a fault that names itself.)
    if (!this.ground.siteIn(siteId)) throw new Error(`shard: a craft is seated on ${rec.pad} and the ground under the pads of "${siteId}" is not in`);
    const tick = rec.headTick;
    const sc: ScenarioDef = { id: `spawn:${craft.craftId}`, name: craft.name, vehicle: craft.vehicleId, site: siteId, pad: padId, startUt: utOfTick(tick), start: { kind: 'pad' }, stagesAlreadyFired: 0, target: null, suggestedLanding: null, milestones: [] };
    const placed = placeStart(this.deps.defs, this.host.frames, sc, padId, { craftId: craft.craftId, ids: { next: (vehicleId: string) => this.dir.craftId(vehicleId) } }, tick, true);
    const vessel = placed.vessel;
    const name = craft.name.trim();
    if (name !== '') vessel.name = name;
    for (const c of vessel.crafts) {
      c.ownerId = craft.ownerId;
      if (c.craftId === craft.craftId && name !== '') c.name = name;
    }
    // The row stands where the craft does: the directory entered it at the pad's point, the craft's own origin
    // is above it by its build, and a host that takes a row's vessel in puts it where the row says.
    const fixed = quat.rotateInv(this.host.frames.orientAt(rec.bodyId, utOfTick(tick)), vessel.r);
    const radius = v3.len(vessel.r);
    this.dir.setState(rec.id, tick, rec.bodyId, true, { x: Math.asin(fixed.z / radius), y: Math.atan2(fixed.y, fixed.x), z: radius - this.host.frames.info(rec.bodyId).radius }, { x: 0, y: 0, z: 0 });
    warmStartSurface(this.host.frames, rec.bodyId, vessel, utOfTick(tick));
    return vessel;
  }

  private async start(stored: StoredUniverse | null, buildChanged: boolean, inputs: readonly SessionInput[], foreignTails: readonly string[]): Promise<void> {
    const t0 = this.deps.now();
    const defs = this.deps.defs;
    this.system = createBodySystem(defs);
    this.rules = rulesOfSettings(defs, this.deps.settings);
    // (The pilots' last durable input numbers, up-time going on from the store's, the store's durable number: the directory's.)
    this.dir.begin(stored, inputs);
    // A HOST OF A SHARED UNIVERSE (request server-persistence-17; `HostOptions.shared`): it reads the rules' bound of an
    // island's work (`contact.islandWorkPerTick`, a bucket) and lands its islands on the canonical cut.
    const options = { terrain: this.deps.terrain, recordOps: true, shared: true, canonicalPose: canonicalPoseOp, checkpoints: this.deps.settings.cadence, materialise: (rec: PortVessel) => this.materialise(rec), warmPad: (pad: { siteId: string; padId: string }) => this.warmPadGround(pad) };
    this.hostOptions = options;
    // THE GROUND THE SIMULATION IS PROMISED (`./ground.ts`): which bodies are home is `BodyFrames`' statement of the
    // library, read here and decided nowhere in server/. Every home body is in before anything of the universe is made.
    this.frames = new BodyFrames(this.system, this.deps.terrain);
    this.ground = new ShardGround({ terrain: this.deps.terrain, ...homeGround(this.frames), pads: (siteId) => this.padGround(siteId), now: this.deps.now, log: this.deps.log });
    await this.ground.wake();
    let outageMs = 0;
    let restoredLines: IslandLine[] = [];
    const sweep: DecodeSweepReport | null = stored ? decodeSweep(defs, hashLibrary(defs), stored, { defs, system: this.system, terrain: this.deps.terrain, rules: this.rules }, this.deps.now, this.deps.migrations) : null;
    // THE ONE UNIVERSE IS MADE WHERE THE DIRECTORY STANDS (new, or restored of what the store held), and this
    // isolate's hosts reach it through their port from here on.
    this.dir.makeUniverse();
    this.port = this.deps.directory ? this.deps.directory.port() : this.local!.u;
    if (stored) {
      for (const row of sweep!.refused) this.setAside(stored, row);
      this.host = await this.restoredHost(stored, options, foreignTails);
      this.stream = this.streamOf(this.host);
      // (The islands as they were restored, before anything is said to them: what `ready` states, and what a
      // drain's `frozen` is compared with. The restart itself is an input: every pilot's socket is lost.)
      restoredLines = this.islandLines();
      // The restart, said once (15.4): the outage, the resume window, every session's socket lost.
      outageMs = this.dir.restarted(buildChanged);
      this.host.settle();
    } else {
      this.host = new UniverseHost({ universe: this.port, ...options });
      this.stream = this.streamOf(this.host);
    }
    this.lanes = new LaneExecutor(this.port, this.host, this.deps.settings.trailingBatchTicks);
    this.watch(this.host);
    if (this.host.restoredInexact.length > 0) this.deps.log('restore-inexact', { islands: this.host.restoredInexact });
    this.port.flush(true);
    this.lastHeartbeatUp = this.time.upMs();
    this.started = true;
    const live = this.dir.liveClock();
    this.say({ t: 'ready', restored: stored !== null, restoreMs: this.deps.now() - t0, outageMs, rules: this.rules, defsHash: hashLibrary(defs), codec: { vessel: CODEC_VERSION, island: ISLAND_CODEC_VERSION }, liveClock: live, upMs: this.time.upMs(), islands: restoredLines, restoredInexact: [...this.host.restoredInexact], sweep });
  }

  /** A stored row that cannot be read leaves the universe before it opens (`./setAside.ts`): kept by the store, named in the log. */
  private setAside(stored: StoredUniverse, row: RefusedRow): void {
    this.say({ t: 'setAside', row: setAside(this.port, stored, row) });
  }

  /** The host of what the store holds. A row the restore finds it cannot read (a journal that does not replay) is set aside, and the host is made again without it. */
  private async restoredHost(stored: StoredUniverse, options: Omit<HostOptions, 'universe'>, foreignTails: readonly string[]): Promise<UniverseHost> {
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
      this.setAside(stored, row);
    }
  }

  private sameMembers(host: UniverseHost, islandId: string): boolean {
    const known = this.port.islands.get(islandId);
    const members = new Set(host.islands.get(islandId)!.island.members.map((m) => m.vessel.id));
    return known !== undefined && [...known.vessels].every((id) => members.has(id)) && [...members].every((id) => known.vessels.has(id) || known.copies.has(id));
  }

  /**
   * THE ISOLATE THAT HELD THE ISLANDS IS GONE AND THE DIRECTORY LIVES: THIS ONE TAKES THEM OVER (15.4; the
   * universe's rule for a host that is gone, src/universe/hostGone.ts). The universe is not made: it stands, with
   * its clocks, its seats and its sessions, and holds the islands named, fenced, for this host. This isolate's
   * port to it is made, the ground is held, THE ISLANDS NAMED AND NO OTHERS ARE RESTORED FROM WHAT THE STORE HOLDS
   * (`restoreHost(.., { islands })`), each at its last durable tick, and the sessions that stand are this core's
   * to tell: none of them lost its socket, so nothing is said to the directory of them, and each is sent its
   * island whole next (the stream that knew what it held is gone with the host). THE HOST'S FIRST LOOK
   * (`settle`) SAYS WHERE THE ISLANDS STAND (`holder.restored`): the directory follows each back and releases
   * it, its pilots behind the clock they were on, on a clock of their own, with the rejoin offered; an island
   * with nobody aboard is brought to its clock by the passes that follow. Nothing is run fast for anybody.
   */
  private async takeOver(m: Extract<ToShard, { t: 'takeover' }>): Promise<void> {
    if (!this.deps.directory) throw new Error('shard: a takeover was told to a core whose directory stands in its own isolate (it ended with it)');
    const t0 = this.deps.now();
    const defs = this.deps.defs;
    this.system = createBodySystem(defs);
    this.rules = rulesOfSettings(defs, this.deps.settings);
    const options = { terrain: this.deps.terrain, recordOps: true, shared: true, canonicalPose: canonicalPoseOp, checkpoints: this.deps.settings.cadence, materialise: (rec: PortVessel) => this.materialise(rec), warmPad: (pad: { siteId: string; padId: string }) => this.warmPadGround(pad) };
    this.hostOptions = options;
    this.frames = new BodyFrames(this.system, this.deps.terrain);
    this.ground = new ShardGround({ terrain: this.deps.terrain, ...homeGround(this.frames), pads: (siteId) => this.padGround(siteId), now: this.deps.now, log: this.deps.log });
    await this.ground.wake();
    this.port = this.deps.directory.port();
    await this.holdSeatedPads();
    this.host = await restoreHost({ universe: this.port, ...options }, m.stored, { islands: m.islands });
    this.stream = this.streamOf(this.host);
    this.lanes = new LaneExecutor(this.port, this.host, this.deps.settings.trailingBatchTicks);
    this.watch(this.host);
    if (this.host.restoredInexact.length > 0) this.deps.log('restore-inexact', { islands: this.host.restoredInexact });
    const restored = this.islandLines();
    for (const s of m.sessions) {
      const session: Session = { n: s.session, accountId: s.accountId, token: s.token, key: null, frameTick: -1, ownSlot: undefined, secondAt: -Infinity, halfAt: -Infinity, nearAt: -Infinity, farAt: -Infinity, debrisTold: new Set() };
      this.sessions.set(session.n, session);
      this.byAccount.set(session.accountId, session);
      // (Whatever replica the client holds was made of the dead host's stream: its next messages hold the island.)
      this.stream.resync(session.accountId);
    }
    // THE UNIVERSE'S TIME IS READ ANEW BEFORE THE ISLANDS ARE RELEASED: the restore took wall time in which no pass
    // read it (the ground, the islands: a second on a stack), and a pilot's clock runs again from the moment her
    // island is released. Released at the time of the last pass before the restore, her clock would stand that
    // much ahead of her island at the next pass, and the island would be run fast by it.
    this.dir.beginPass();
    this.host.settle();
    this.port.flush(true);
    this.lastHeartbeatUp = this.time.upMs();
    // (A universe that stood frozen when its isolate ended stands frozen: up-time is the directory's and did not run.)
    this.frozen = m.frozen;
    this.started = true;
    this.say({ t: 'tookOver', restoreMs: this.deps.now() - t0, islands: restored, restoredInexact: [...this.host.restoredInexact] });
  }

  /**
   * FLUSH NOW (ARCHITECTURE 7.4, 15.1; review 1, finding 12): an island's advance says so when a collision
   * destroyed a part or broke a joint between vessels of two owners (`AdvanceReport.flushNow`: the island's rule,
   * read here and decided nowhere in server/). The pass that hears it makes its batch at once and marks it: the
   * writer commits it without waiting for its interval (`FromShard` `batch.now`).
   */
  /**
   * The sessions' stream of a host's islands, made where the host stands, with the host's half of `WITHHOLD_POSES`
   * (no pose of a member whose outcome is due: the universe's rule, a setting of this shard). What the directory
   * decided for a session is not the stream's to word: it says where it was told, to the directory's half (in
   * one isolate a call; in a worker one exchange of the host's mirror, `MirrorPort.told`).
   */
  private streamOf(host: UniverseHost): IslandStream {
    const local = this.local;
    // PROTOCOL 10's CARRIER (request server-persistence-20): every input the island takes of a carried kind is an
    // `input` operation in place of the island said again; the session layer sends it as a control record
    // (src/net/session/budget.ts, "CARRIED INPUTS").
    return new IslandStream(host, { withholdDuePoses: this.deps.settings.withholdPoses === true, carryInputs: true, told: local ? (e, at) => local.effect(e, at) : this.deps.directory!.told });
  }

  private watch(host: UniverseHost): void {
    // (A HOST KEEPS EVERY ISLAND'S JOURNAL IN MEMORY UNLESS IT IS TOLD NOT TO, `UniverseHost.retainJournal`: for a
    // caller that replays it, `journalOf`. Nothing of a shard does: the rows go to the store, and until builder 9
    // every row of every island stayed in the isolate for the island's life as well.)
    host.retainJournal = false;
    // THE ENDS OF FOLLOWINGS (request server-persistence-25 point 1; ./closing.ts): read where the islands are stepped,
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
    const s: Session = { n: m.session, accountId: m.accountId, token: m.token, key: null, frameTick: -1, ownSlot: undefined, secondAt: -Infinity, halfAt: -Infinity, nearAt: -Infinity, farAt: -Infinity, debrisTold: new Set() };
    this.sessions.set(s.n, s);
    this.byAccount.set(s.accountId, s);
    // Whatever replica the client holds is not the server's island any more: its next messages hold the island.
    this.stream.resync(m.accountId);
    // (`opened` with the seat as it stands now, the pilot's clock, the rules: said where the directory stands.)
    this.dir.opened(m.session, m.accountId, m.token, m.resume);
  }

  private lost(m: Extract<ToShard, { t: 'lost' }>): void {
    const s = this.sessions.get(m.session);
    if (!s) return;
    this.sessions.delete(m.session);
    this.acksTold.delete(m.session);
    if (this.byAccount.get(s.accountId) === s) this.byAccount.delete(s.accountId);
    if (!this.byAccount.has(s.accountId)) this.accountsGone.set(s.accountId, this.time.upMs());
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
        this.accountsGone.delete(accountId);
      }
    }
  }

  private seat(s: Session, reqId: number, result: SeatResult): void {
    this.dir.shipsDue(s.n);
    this.gate.hold({ t: 'seat', session: s.n, reqId, result });
  }

  private spawn(s: Session, m: Extract<ClientMessage, { type: 'spawn' }>): void {
    const defs = this.deps.defs;
    const site = own(defs.sites, m.request.site);
    const vehicle = own(defs.vehicles, m.request.vehicleId);
    if (!site || !vehicle) {
      this.seat(s, m.reqId, { ok: false, reason: site ? `No such vehicle: ${m.request.vehicleId}` : `No such site: ${m.request.site}`, alternative: null });
      return;
    }
    // What a pad is asked to take is measured on the vehicle (9.3): the limits are the rules'. (The measure of a
    // vehicle on a launch body is a function of the library and the rules: made once, kept. A spawn's pass holds
    // every island of the isolate for as long as it lasts: what it took is in the metrics, `slow`.)
    const t0 = this.deps.now();
    const factsKey = `${vehicle.id}@${site.bodyId}`;
    let facts = this.vehicleFacts.get(factsKey);
    if (!facts) {
      const caps = analyzeVehicle(defs, vehicle, { rules: this.rules, launchBodyId: site.bodyId });
      facts = { vehicleId: vehicle.id, massKg: caps.massWet, diameter: caps.diameter, radius: Math.max(caps.height, caps.diameter) / 2, command: true };
      this.vehicleFacts.set(factsKey, facts);
    }
    const t1 = this.deps.now();
    // (The vehicle a booked pad is warmed for, until the launch is answered otherwise or cancelled: `bookedDisc`.)
    this.spawnVehicles.set(s.accountId, vehicle.id);
    const answer = this.dir.spawn(s.accountId, m.reqId, m.request, facts);
    if (answer.state !== 'queued') this.spawnVehicles.delete(s.accountId);
    this.host.settle();
    this.carried.add(`spawn: the vehicle's measure ${(t1 - t0).toFixed(0)} ms, the directory and the craft on its pad ${(this.deps.now() - t1).toFixed(0)} ms`);
    if (answer.state === 'seated') this.seat(s, m.reqId, { ok: true, vesselId: answer.vesselId, clockId: answer.clockId });
    else if (answer.state === 'refused') this.seat(s, m.reqId, { ok: false, reason: answer.reason, alternative: answer.alternative });
    // (A request that waits is told its place by the directory's own effects, and its seat when its turn comes.)
  }

  private command(s: Session, m: Extract<ClientMessage, { type: 'command' }>): void {
    const pilot = this.port.pilots.get(s.accountId);
    const refuse = (reason: string): void => void this.gate.hold({ t: 'cmd', session: s.n, cmdId: m.cmdId, ok: false, appliedTick: null, reason, alternative: null });
    const c: WireCommand = m.command;
    if (c.kind === 'abandon') {
      const ok = this.dir.abandon(s.accountId, c.craftId);
      this.host.settle();
      this.dir.shipsDue(s.n);
      this.gate.hold({ t: 'cmd', session: s.n, cmdId: m.cmdId, ok, appliedTick: null, reason: ok ? null : 'That craft cannot be abandoned', alternative: null });
      return;
    }
    if (!pilot || pilot.vesselId === null) return refuse('Not aboard a vessel');
    let input: SeatInput;
    if (c.kind === 'velocityReference') input = { kind: 'reference', vesselId: pilot.vesselId, reference: c.reference };
    else if (ISLAND_COMMANDS.has(c.kind)) input = { kind: 'command', vesselId: pilot.vesselId, command: c as IslandCommand };
    else return refuse(`The command "${c.kind}" has no mechanics on this server yet`);
    this.flown(s.accountId);
    const answer = this.host.input(s.accountId, input, m.tick);
    const r = commandResultOf(m.cmdId, answer);
    this.gate.hold({ t: 'cmd', session: s.n, cmdId: m.cmdId, ok: r.ok, appliedTick: r.appliedTick, reason: r.reason, alternative: r.alternative });
    // (A command the island queued for its stamp: the host's number of it, for a drop the universe may still tell.)
    if (r.ok && answer.fate === 'queued') {
      let cmds = this.hostCmds.get(s.accountId);
      if (!cmds) this.hostCmds.set(s.accountId, (cmds = new Map()));
      cmds.set(answer.seq, m.cmdId);
      if (cmds.size > HOST_SEQS_KEPT) cmds.delete(cmds.keys().next().value!);
    }
  }

  /**
   * An input the directory or the island did not take (counted; logged once a second at most: a client can send
   * sixty a second). ITS CLIENT IS TOLD AT ONCE (`drop`: the session's `inputDropped`, protocol 7): the sample
   * will never be applied, and a predicting client flies on it until it hears.
   */
  private refusedInput(s: Session, seq: number, reason: string): void {
    this.inputsRefused++;
    this.say({ t: 'drop', session: s.n, seq });
    const up = this.time.upMs();
    if (up - this.refusalLoggedUp < 1000) return;
    this.refusalLoggedUp = up;
    this.deps.log('input-refused', { session: s.n, reason, refused: this.inputsRefused });
  }

  /**
   * A MESSAGE `refusalOf` REFUSED (./validate.ts): its sender is told why where the message has an answer (a launch or a
   * seat: `seat`; a command, a time request, a detach: `cmd`; an input: `drop`), and the refusal is counted against the
   * account (`clientRefusals`, the metrics' `clientRefused`) and logged once a second at most. Nothing else is done.
   */
  private refuseClient(s: Session, m: ClientMessage, reason: string): void {
    this.clientRefused++;
    if (this.clientRefusals.size >= CLIENT_REFUSALS_KEPT && !this.clientRefusals.has(s.accountId)) this.clientRefusals.clear();
    this.clientRefusals.set(s.accountId, (this.clientRefusals.get(s.accountId) ?? 0) + 1);
    switch (m.type) {
      case 'spawn':
      case 'attach':
        this.seat(s, m.reqId, { ok: false, reason, alternative: null });
        break;
      case 'command':
      case 'time':
        this.gate.hold({ t: 'cmd', session: s.n, cmdId: m.cmdId, ok: false, appliedTick: null, reason, alternative: null });
        break;
      case 'detach':
        this.gate.hold({ t: 'cmd', session: s.n, cmdId: m.reqId, ok: false, appliedTick: null, reason, alternative: null });
        break;
      case 'input':
        for (const sample of m.samples) this.say({ t: 'drop', session: s.n, seq: sample.seq });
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
  private flown(accountId: string): void {
    const pilot = this.port.pilots.get(accountId);
    if (pilot && !pilot.flown && pilot.vesselId !== null) this.dir.flownTo(accountId);
  }

  private client(s: Session, m: ClientMessage): void {
    const u = this.port;
    switch (m.type) {
      case 'input': {
        const pilot = u.pilots.get(s.accountId);
        if (!pilot || pilot.vesselId === null) {
          this.inputCounts.noSeat += m.samples.length;
          for (const sample of m.samples) this.say({ t: 'drop', session: s.n, seq: sample.seq });
          return;
        }
        this.flown(s.accountId);
        for (const sample of m.samples) {
          const r = this.host.input(s.accountId, { kind: 'controls', vesselId: pilot.vesselId, controls: controlsOfWire(sample), sasHold: sample.sasHold }, sample.applyTick);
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
            this.dir.inputRow({ at: u.writeSeq, accountId: s.accountId, session: s.token, seq: sample.seq, tick: r.receipt.appliedTick, atOnce: r.fate === 'atOnce' });
            // (THE ROUTE, request server-persistence-5 A: `atOnce` = the island stood at the stamp or past it and applied the sample within the call; else it waits in the island's queue for its stamp.)
            this.gate.hold({ t: 'ack', session: s.n, seq: sample.seq, tick: r.receipt.appliedTick, atOnce: r.fate === 'atOnce' });
          } else this.refusedInput(s, sample.seq, r.acceptance.accepted ? r.receipt?.reason ?? 'not applied' : r.acceptance.reason);
        }
        return;
      }
      case 'command':
        this.command(s, m);
        return;
      case 'spawn':
        // (THE SURFACE UNDER ITS PAD IS NOT WAITED FOR HERE ANY MORE - request universe-directory-45 way (a): the directory
        // books the pad and holds the launch first in its queue until this host's `warmPad` says the ground is ready,
        // `warmPadGround`; the site's ground is still in before the directory is asked.)
        if (this.awaitGround(s, m, m.request.site)) return;
        this.carried.add('spawn');
        this.spawn(s, m);
        return;
      case 'spawnCancel': {
        this.spawnVehicles.delete(s.accountId);
        this.dir.cancelSpawn(s.accountId);
        this.host.settle();
        return;
      }
      case 'attach': {
        // (A craft that stands on a pad and no host holds is built on the pad's ground when its seat is taken.)
        const row = u.vessels.get(m.vesselId);
        const pad = row?.pad ?? null;
        if (pad !== null && this.awaitGround(s, m, pad.slice(0, pad.indexOf('/')))) return;
        if (pad !== null && row!.crafts.length === 1 && this.awaitPadSurface(s, m, row!.crafts[0]!.vehicleId, pad.slice(0, pad.indexOf('/')), pad.slice(pad.indexOf('/') + 1))) return;
        this.carried.add('attach');
        const a = this.dir.attach(s.accountId, m.vesselId, m.clockId);
        this.host.settle();
        this.seat(s, m.reqId, a.ok ? { ok: true, vesselId: a.vesselId, clockId: a.clockId } : { ok: false, reason: a.reason, alternative: null });
        return;
      }
      case 'detach': {
        const a = this.dir.leave(s.accountId);
        this.host.settle();
        this.dir.shipsDue(s.n);
        this.gate.hold({ t: 'cmd', session: s.n, cmdId: m.reqId, ok: a.ok, appliedTick: a.ok ? u.liveTick() : null, reason: a.ok ? null : a.reason ?? 'No seat to leave', alternative: null });
        return;
      }
      case 'time': {
        const answer = this.dir.timeRequest(s.accountId, m.tick, m.request);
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
        s.secondAt = -Infinity;
        return;
      case 'names':
        this.dir.names(s.n, m.vessels, m.accounts);
        return;
      case 'resync': {
        // The client's replica cannot be reconciled (protocol 7): the island is in the session's next frame. One
        // that names an island or an epoch the session is no longer in is dropped: the enter of the new one is
        // already on its way.
        const vesselId = u.pilots.get(s.accountId)?.vesselId ?? null;
        const islandId = vesselId !== null ? u.vessels.get(vesselId)?.islandId ?? null : null;
        if (islandId === null || islandNumber(islandId) !== m.island || u.islands.get(islandId)?.epoch !== m.epoch) {
          this.resyncs.stale++;
          return;
        }
        this.resyncs.done++;
        this.stream.resync(s.accountId);
        return;
      }
      default:
        // `plan` is not carried by this server yet; pings and the time sync never leave the gateway.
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
        // A SENDER DID NOT DELIVER AN OUTCOME (`Island.outcomeLost`, contact-docking's d3dced20; request
        // server-persistence-16): it no longer knows what a replica holds of the member and reports it whole next
        // (docs/requests/server-persistence-9.md), AND A MEMBER IT HAS NO TWIN OF (a piece it no longer follows: its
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
        this.say({ t: 'answer', id: m.id, data: m.what === 'islands' ? this.islandLines() : m.what === 'state' ? this.state() : this.dir.document(m.what, this.frozen !== null) });
        return;
      }
      case 'migrate':
        this.say({ t: 'answer', id: m.id, data: this.migrate() });
        return;
      case 'seed': {
        // THE SEEDING STEP (`./seed.ts`; the operator switch is the process's to check): refused while frozen.
        const answer = this.frozen ? { tick: Math.ceil(this.port.liveTick()), made: m.seeds.map(() => ({ ok: false as const, error: 'the universe is frozen' })) } : seedVessels({ defs: this.deps.defs, u: this.port, ids: { next: (vehicleId: string) => this.dir.craftId(vehicleId) }, host: this.host, log: this.deps.log }, m.seeds);
        for (const made of answer.made) if (made.ok) this.seeded.push(made.vesselId);
        this.say({ t: 'answer', id: m.id, data: answer });
        return;
      }
      case 'start':
      case 'takeover':
        return;
    }
  }

  /** The operator's state: the directory's part (its rows, its documents, its batch) and this isolate's (its islands, its lanes, its ground). */
  private state(): Record<string, unknown> {
    return {
      ...this.dir.state(),
      lanes: { ...this.lanes.counts, lagCap: this.port.rules.time.lagCap, trailingBatchTicks: this.deps.settings.trailingBatchTicks, migrations: this.migrations },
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
   * MIGRATION BY VALUE BETWEEN TWO HOSTS OF THIS ISOLATE (7.3; the lanes' row of the brief): every island leaves
   * the host that holds it as its bytes in the island codec (`UniverseHost.emigrate`) and goes on in a NEW host
   * over the same directory (`immigrate`: the same tick, the same hash, its queue with it, its checkpoint in the
   * store the bytes that arrived); the vessels the directory holds outside islands are handed over as they stand.
   * All or nothing: while any island has a pair in contact or soft capture nothing moves (the universe refuses
   * such an island) and the islands that could not are named. Every session is sent its island whole next (its
   * replica is of the host that let go). WHICH worker an island should be on, and when, is the directory seam's
   * real worker's to decide: this is the move itself, behind the operator's hand until then.
   */
  private migrate(): { moved: { islandId: string; tick: number; hash: string; bytes: number }[]; refused: string[] } {
    const first = this.host;
    const refused = [...first.islands.values()].filter((h) => h.island.captures.length > 0 || h.island.members.some((m) => m.vessel.hold === null && m.vessel.contact.anyContact)).map((h) => h.id).sort();
    if (this.frozen || refused.length > 0) return { moved: [], refused: this.frozen ? [...first.islands.keys()].sort() : refused };
    first.settle();
    const second = new UniverseHost({
      universe: this.port,
      ...this.hostOptions,
      materialise: (rec: PortVessel) => {
        const at = first.vesselOf(rec.id);
        return at ? cloneVessel(at.vessel) : this.materialise(rec);
      },
    });
    const moved: { islandId: string; tick: number; hash: string; bytes: number }[] = [];
    for (const id of [...first.islands.keys()].sort()) {
      const m = first.emigrate(id);
      if (m === null) throw new Error(`shard: island "${id}" was refused its migration after it was found free to go`);
      // (Counted before the island arrives: its bytes are the checkpoint the receiving host writes, and over a
      // mirror a checkpoint's bytes are handed over to the directory's thread, not copied.)
      const bytes = m.bytes.length;
      const h = second.immigrate(m);
      moved.push({ islandId: id, tick: h.island.tick, hash: h.island.hash(), bytes });
    }
    first.dispose();
    this.host = second;
    this.watch(second);
    // (The stream of the new host; what the directory's half kept for the sessions of the old one goes with it.)
    this.dir.streamRenewed();
    this.stream = this.streamOf(second);
    this.lanes = new LaneExecutor(this.port, second, this.deps.settings.trailingBatchTicks);
    for (const s of this.sessions.values()) {
      s.key = null;
      s.frameTick = -1;
      this.stream.resync(s.accountId);
    }
    second.settle();
    this.migrations++;
    this.deps.log('migrated', { islands: moved.length, bytes: moved.reduce((n, m) => n + m.bytes, 0) });
    return { moved, refused: [] };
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
    this.dir.stopTime(reason);
    this.frozen = reason;
    this.host.settle();
    this.host.checkpointAll();
    const seq = this.port.flush(true);
    this.say({ t: 'frozen', seq, freezeMs: this.deps.now() - t0, liveTick: this.port.liveTick(), islands: this.islandLines() });
  }

  // ------------------------------------------------------------------------------------------- a pass

  /**
   * What a session is sent of this pass: THE ISLAND'S PART, made here where the host stands (the stream's take
   * with every entry's place, the key or the delta, the near tier, the slow values, the durable tick and the
   * feed's lines), handed to the directory's half, which joins it with what the directory decided for the
   * session, adds its documents and says the frame (`DirectoryDoor.tellAll`: every session's part of the pass
   * in one call).
   */
  private partOf(s: Session, second: boolean, half: boolean): IslandPart {
    const u = this.port;
    const part: IslandPart = { stream: this.stream.take(s.accountId, s.key ? { key: s.key, quantise: quantizePose } : null), debris: null, closing: this.closingMarks.length > 0 ? this.closingMarks : null, key: null, delta: null, near: [], slow: null, second: null };
    for (const { message: m } of part.stream.entries) {
      // The island sent whole (entered, moved, a new epoch, asked for again by `resync`): the replica made from
      // it holds no key, so the frame of this pass is a KEY, never a delta against the key of the replica it replaces.
      if (m.type === 'islandEnter') {
        s.key = null;
        // THE STATE FORM IS A DIFFERENCE AGAINST WHAT A REPLICA HOLDS (docs/requests/server-persistence-9.md): a
        // session that is sent the island whole (it joined, it asked again, the island moved) holds another
        // replica than the one the island's differences are against, so the island is told that it no longer
        // knows what a replica holds of these members: each one's next outcome is whole.
        if (this.deps.settings.compactOutcomes) {
          const h = this.host.islands.get(m.islandId);
          if (h) for (const id of m.members) h.island.replicaLost(id);
        }
      }
      // An outcome of a vessel that is debris or a wreck by the directory's row: the session is told so before the
      // frame (its budget gives such an outcome its turn after every other member's; `ServerSession.setDebris`).
      if (m.type === 'islandOp' && m.body.op === 'outcome' && !s.debrisTold.has(m.vesselId)) {
        const kind = u.vessels.get(m.vesselId)?.kind;
        if (kind === 'debris' || kind === 'wreck') {
          if (s.debrisTold.size >= DEBRIS_TOLD_KEPT) s.debrisTold.clear();
          s.debrisTold.add(m.vesselId);
          (part.debris ??= []).push(m.vesselId);
        }
      }
    }
    const pilot = u.pilots.get(s.accountId);
    const islandId = pilot?.vesselId ? u.vessels.get(pilot.vesselId)?.islandId ?? null : null;
    const h = islandId !== null ? this.host.islands.get(islandId) : null;
    // A FRAME AFTER EVERY TAKE THAT HANDED THE SESSION A CARRIED INPUT (the lead's ruling of 2026-12-08, until the
    // wire states a take's tick itself): the client places another pilot's input by where the server stood when it
    // took it, and reads that from the frame that follows the take - the `tick` of a key or of a delta (a delta
    // states it with no group changed, no pose in it). Otherwise a session is framed when its island has moved
    // since its last frame; a take in a pass in which the island stood (the input queued ahead, carried out in the
    // pass after the one that framed the island's tick) had no frame after it. Framed again at the same tick then.
    const carried = part.stream.entries.some(({ message: m }) => m.type === 'islandOp' && m.body.op === 'input');
    if (h && (h.island.tick !== s.frameTick || carried)) {
      const tick = h.island.tick;
      part.delta = s.key !== null && tick - s.key.message.tick < TICKS_PER_SECOND ? this.stream.delta(s.accountId, s.key, quantizePose) : null;
      // (A delta of one member that states its controls alone has the shape of a control frame, whose tick is the
      // change's, not the island's (`isControlFrame`): after a carried input the frame is then a key.)
      if (carried && part.delta !== null && isControlFrame(part.delta)) part.delta = null;
      if (part.delta === null) {
        const key = this.stream.key(s.accountId);
        if (key) {
          // (The slot of the session's own vessel in its island's keys, when it is another, and the key's members by
          // id: both are said before the frame that carries the key, where the frame is said.)
          const ownSlotChanged = key.ownSlot !== s.ownSlot;
          s.ownSlot = key.ownSlot;
          s.key = key;
          part.key = { message: key.message, ids: key.vesselIds, ownSlot: key.ownSlot, ownSlotChanged };
        }
      }
      s.frameTick = tick;
    } else if (!h) {
      s.key = null;
      s.frameTick = -1;
    }
    // THE NEAR TIER (14, tier B; request server-persistence-4): the vessels of the other islands of the pilot's
    // clock and the objects outside every island within the tier's reach of its vessel, the near band at 10 Hz
    // and the far band at 2 Hz, each its own message; EVERY NEW REFERENCE ORBIT FIRST (a sample is an offset from
    // its island's orbit: the gateway's queues keep that order to the socket, src/net/session/budget.ts). Every
    // number of it is the rules' (`UniverseRules.limits`, protocol 8).
    {
      const tier = this.rules.limits;
      const up = this.time.upMs();
      const nearDue = up - s.nearAt >= 1000 / tier.nearRate;
      const farDue = up - s.farAt >= 1000 / tier.nearFarRate;
      if ((nearDue || farDue) && pilot?.vesselId) {
        // (The tier's reach, band and warm-up are the rules', read by the stream itself: request server-persistence-10.)
        const n = this.stream.near(s.accountId, { attitude: nearAttitude });
        for (const o of n.origins) part.near.push(o);
        if (nearDue) {
          s.nearAt = up;
          if (n.near) part.near.push(n.near);
        }
        if (farDue) {
          s.farAt = up;
          if (n.far) part.near.push(n.far);
        }
      }
    }
    if (half) part.slow = this.stream.slow(s.accountId, SLOW_VALUES);
    // (The second's part of the island: the durable tick, and the feed's lines as the stream made them, without
    // their callsigns: accounts are the directory's.)
    if (second) part.second = { durable: this.stream.durable(s.accountId), lines: this.stream.feedOf(s.accountId) };
    return part;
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
    return this.started && this.host.islands.size === 0 && this.sessions.size === 0 && this.ready.length === 0 && this.groundWaits === 0 && this.padWaits.length === 0;
  }

  /** The shard rests (6.2, the warm level): only the launch bodies' pyramids are resident, and nothing is stepped. */
  get resting(): boolean {
    return this.started && !this.ground.awake;
  }

  /** A vessel is on a clock or paced by one (a piece in the air outside any island, a passive vessel whose fate a clock paces): its ground may be asked. */
  private onClock(): boolean {
    for (const rec of this.port.vessels.values()) if (rec.clockId !== null) return true;
    return false;
  }

  /** What the terrain authority says of itself, where it does (the baked authority; a stand-in has no account). */
  private terrainAccount(): ShardMetrics['terrain'] {
    const terrain = this.deps.terrain as TerrainProvider & { diagnostics?: () => { cache: { tiles: number; bytes: number; charged: number; budget: number }; collisionMemoBytes: Record<string, number>; residency: Record<string, { state: string; bytes: number }> } };
    if (typeof terrain.diagnostics !== 'function') return null;
    const d = terrain.diagnostics();
    const bodies: Record<string, { state: string; bytes: number }> = {};
    for (const [id, r] of Object.entries(d.residency)) if (r.state !== 'unloaded') bodies[id] = { state: r.state, bytes: r.bytes };
    return { tiles: d.cache.tiles, bytes: d.cache.bytes, charged: d.cache.charged, budget: d.cache.budget, memoBytes: Object.values(d.collisionMemoBytes).reduce((a, b) => a + b, 0), bodies };
  }

  /**
   * One pass. Returns how long the caller may sleep, ms: to the next control-tick boundary while anything
   * flies or anybody is connected, else to the directory's earliest timer or the idle heartbeat.
   */
  async pass(): Promise<number> {
    const t0 = this.deps.now();
    // (How late this pass begins against the boundary the pass before asked for: `ShardMetrics.lateMax`.)
    this.lateNow = this.dueAt === null ? 0 : Math.max(0, t0 - this.dueAt);
    if (this.lateNow > this.lateMax) this.lateMax = this.lateNow;
    const wait = await this.passOnce(t0);
    this.dueAt = Number.isFinite(wait) && !this.idle ? this.deps.now() + wait : null;
    return wait;
  }

  private async passOnce(t0: number): Promise<number> {
    if (!this.started) {
      const first = this.inbox.findIndex((m) => m.t === 'start' || m.t === 'takeover');
      if (first < 0) return Infinity;
      const [m] = this.inbox.splice(first, 1) as [Extract<ToShard, { t: 'start' | 'takeover' }>];
      if (m.t === 'start') await this.start(m.stored, m.buildChanged, m.inputs ?? [], m.foreignTails ?? []);
      else await this.takeOver(m);
      this.flushOut();
      return 0;
    }
    // (Up-time and the wall clock are read once, where the directory stands, and stand for the pass.)
    this.dir.beginPass();
    const up = this.time.upMs();
    const lead = this.deps.settings.readyAheadS * 1000;
    // A RESTING SHARD HAS ITS GROUND BACK BEFORE ANYTHING IS CARRIED OUT OR STEPPED: for what arrived (a socket),
    // and ahead of the directory's earliest timer (6.2: "a worker and the terrain it needs are ready 60 s before it").
    if (!this.ground.awake) {
      const due = this.dir.nextDueUpMs();
      if (this.inbox.some((m) => m.t === 'open' || m.t === 'client' || m.t === 'lost' || m.t === 'seed') || (due !== null && due - up <= lead)) {
        await this.ground.wake();
        this.quietSinceUp = null;
        this.deps.log('ground-awake', { ms: Math.round(this.ground.counts.lastWakeMs), forTimer: due !== null && due - up <= lead });
      }
    }
    if (this.groundWaits > 0) this.carried.add('loading');
    for (const m of this.inbox.splice(0)) {
      if (m.t === 'open' || m.t === 'seed') this.carried.add(m.t);
      this.carryOut(m);
    }
    this.forgetGone(up);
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
      // THE COMPACT CONTACT OUTCOME (`COMPACT_OUTCOMES`; contact-docking's 9788028f): the islands of this shard
      // report a contact that changed nothing but the member's state in the codec's state form. The island's
      // switch, set here on every island the host holds (a host's setting like `recordOps`; the universe's
      // `HostOptions` has no word for it yet).
      if (this.deps.settings.compactOutcomes) for (const h of this.host.islands.values()) if (!h.island.compactOutcomes) h.island.compactOutcomes = true;
      // (The lanes' executor: every island to its clock while `lagCap` is 0; a freeze that was asked brings them there in any lane.)
      await this.lanes.pass(up, this.freezeAsked !== null);
      // THE EXPIRY SWEEP WHILE A SESSION IS OPEN (6.2: it "is skipped while no session is open and no public document
      // is requested"): the universe runs it after an island's step, at a connect, a spawn and a census; a pilot in
      // the menu with nothing in the air is none of those, and what was past its date stood in My Ships until
      // somebody flew. When it is due and anybody is connected, it runs in the pass.
      // (Whether one is due the directory beside this core says; a core in a worker asks its port alone, which
      // answers "none is due" of the directory's last status and this pass's wall time without a message.)
      if (this.sessions.size > 0 && (this.local === null || this.local.sweepDue())) {
        const report = this.port.sweepIfDue();
        if (report) {
          this.host.settle();
          this.sweeps.inPass++;
        }
      }
      this.totals.stepMs += this.deps.now() - tStep;
    }
    // AN INPUT THAT WAS QUEUED FOR ITS TICK AND WHOSE VESSEL LEFT ITS ISLAND BEFORE IT IS NEVER APPLIED (request
    // server-persistence-5 B): the universe says so (`IslandStream.dropped`, in the host's numbers). A LEVER SAMPLE:
    // its acknowledgement that still waits for its batch is withdrawn, and the client is told `drop` in its own
    // number; one whose acknowledgement has left already is told dropped all the same (the later word is the
    // truth; counted: `ackedThenDropped`). A COMMAND: its `commandResult` is said again, not ok.
    for (const s of this.sessions.values()) {
      const dropped = this.stream.dropped(s.accountId);
      if (dropped.length === 0) continue;
      const seqs = this.hostSeqs.get(s.accountId);
      const cmds = this.hostCmds.get(s.accountId);
      for (const d of dropped) {
        const cmdId = cmds?.get(d.seq);
        if (cmdId !== undefined) {
          cmds!.delete(d.seq);
          this.inputCounts.droppedCommands++;
          this.gate.hold({ t: 'cmd', session: s.n, cmdId, ok: false, appliedTick: null, reason: 'The craft left its island before the command was applied', alternative: null });
          continue;
        }
        const seq = seqs?.get(d.seq);
        if (seq === undefined) continue;
        seqs!.delete(d.seq);
        if (this.acksTold.get(s.n)?.has(seq)) this.inputCounts.ackedThenDropped++;
        else this.withdrawn.add(`${s.n}:${seq}`);
        this.inputCounts.droppedQueued++;
        this.say({ t: 'drop', session: s.n, seq });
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
    const second = (s: Session): boolean => (up - s.secondAt >= 1000 ? ((s.secondAt = up), true) : false);
    const half = (s: Session): boolean => (up - s.halfAt >= 500 ? ((s.halfAt = up), true) : false);
    const tTell = this.deps.now();
    // EVERY SESSION'S ISLAND PART IS MADE FIRST, THEN ALL ARE HANDED OVER IN ONE CALL (a core in a worker waits for
    // the directory's thread once a pass, not once a session; safe since the universe's d5c6ee43: making a
    // session's documents writes no row, so the session after it finds nothing provisional that it left). THE
    // ACCOUNT'S SHIPS, when the directory's half finds a session's due: the two figures of a ship that only the
    // holder of its vessel has (its crew, the delta-v it has left) are made here for the rows it names (request
    // universe-directory-30), that session's frame leaves with them, and the sessions after it are told on.
    const parts: SessionPart[] = [];
    // (The ends of followings the islands told since the last pass: every session is told them before its frame.)
    this.closingMarks = this.closing?.take() ?? [];
    for (const s of this.sessions.values()) parts.push({ session: s.n, part: this.partOf(s, second(s), half(s)) });
    if (parts.length > 0) for (let due = this.dir.tellAll(parts); due !== null; due = this.dir.tellShips(due.session, shipFiguresOf(this.host, due.ids)));
    this.totals.tellMs += this.deps.now() - tTell;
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
    this.metrics(t0);
    this.flushOut();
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
    this.busyMs += ms;
    this.passes++;
    this.totals.busyMs += ms;
    // (A pass that was long or late by more than half a control tick is kept with what it carried out.)
    if (ms > CONTROL_MS / 2 || this.lateNow > CONTROL_MS / 2) {
      this.slow.push({ upMs: this.time.upMs(), passMs: ms, lateMs: this.lateNow, what: [...this.carried].sort() });
      if (this.slow.length > SLOW_PASSES_KEPT) this.slow.shift();
    }
    this.carried.clear();
    // A report a second, and AT ONCE WHEN THE SHARD GOES IDLE OR IS FROZEN (or leaves either): the process watches
    // for an isolate that has work and reports nothing (review 1, finding 14), and "has work" is the last report's word.
    if (now - this.lastMetricsAt < 1000 && this.quiet === this.saidIdle && (this.frozen !== null) === this.saidFrozen) return;
    this.saidIdle = this.quiet;
    this.saidFrozen = this.frozen !== null;
    const span = this.lastMetricsAt === 0 ? 1000 : now - this.lastMetricsAt;
    const sorted = this.passMs.slice().sort((a, b) => a - b);
    const at = (q: number): number => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
    const heap = process.memoryUsage();
    const metrics: ShardMetrics = {
      upMs: this.time.upMs(),
      liveTick: this.port.liveTick(),
      islands: this.host.islands.size,
      sessions: this.sessions.size,
      passes: this.passes,
      passP50: at(0.5),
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
      ground: { awake: this.ground.awake, sites: this.ground.heldSites(), wakes: this.ground.counts.wakes, rests: this.ground.counts.rests, lastWakeMs: this.ground.counts.lastWakeMs, lastRestMs: this.ground.counts.lastRestMs, lastSiteMs: this.ground.counts.lastSiteMs, sitesRefused: this.ground.counts.sitesRefused, waiting: this.groundWaits },
      terrain: this.terrainAccount(),
      kept: { hostSeqs: this.hostSeqs.size, hostCmds: this.hostCmds.size, accountsGone: this.accountsGone.size },
    };
    this.say({ t: 'metrics', metrics });
    this.passMs = [];
    this.lateMax = 0;
    this.busyMs = 0;
    this.lastMetricsAt = now;
  }
}

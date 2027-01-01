/**
 * THE WORLD OF THE CLIENT'S SUITES: one in-process server (./server.ts), any number of headless `NetSession`
 * bots, each behind the latency injector of src/net on its own loopback socket, all on one virtual clock.
 *
 * The loop (`World.run`) moves the clock from event to event: the server's executor every control tick of
 * up-time (it awaits terrain, so it is no timer), each bot's frame at 60 Hz (`advance`, then `snapshot`, as
 * the app's loop does), and whatever the sockets, the injector and the session
 * machines scheduled between. Nothing reads a real clock: a run is a function of its seeds.
 *
 * What a bot records of its flight is what the acceptance asks of the client:
 *   - WHAT IT DREW AGAINST THE SERVER'S STATE AT THE SAME TICK: at every frame the state of every member of
 *     its replica at the predicted tick, compared, once the server has stood at that tick, with the server's
 *     state of the same vessel there (`Bot.drawn`: the largest error per tier);
 *   - the replica against the server bit for bit: the hash of the replica's island at every control tick that
 *     has left the reach of a correction, against the server's hash of that island at that tick (`Bot.hashes`);
 *   - the event stream the view emitted, the pieces drawn, and the session's own count of reversals.
 */
import type { ControlInputs, PlayerCommands } from '@/core/contracts/controls';
import type { DefLibrary } from '@/core/contracts/defs';
import { DEFAULT_UNIVERSE_RULES, TICKS_PER_SECOND, type UniverseRules } from '@/core/contracts/net';
import type { ServerMessage } from '@/core/contracts/wire';
import type { SimEvent, SimSnapshot } from '@/core/contracts/sim';
import type { TerrainProvider } from '@/core/contracts/terrain';
import { ClientLink, type ClientLinkOptions } from '@/client/link';
import { createNetStores, NetSession, type NetSessionOptions, type NetStats } from '@/client/net';
import { codecCopier } from '@/client/net/replica';
import { createLoopbackPair, injectTransport, ManualScheduler, roundTripProfile, type InjectedTransport, type InjectorProfile, type Transport } from '@/net';
import { tickOfInstant } from '@/sim/clock';
import { islandHash } from '@/sim/island';
import { scenarioOf } from '@/sim/island/start';
import { v3 } from '@/core/math/vec3';
import { loadLibrary } from '../../../../tools/sim/realWorld';
import { flatTerrain } from '../../../unit/session/fixtures';
import { judgeTick, KINDS, type KindCounts, type OutcomeLog, type ReportedOutcome, type ServerTick } from './compare';
import { InProcessServer, type ServerPose } from './server';

/**
 * WHAT THE WORLD AND ITS BOTS READ OF THEIR SERVER (builder 16; the lead's item 3: the product's two halves flown together -
 * a world's server is the harness's own, `InProcessServer`, or the rig's, the product's shard behind the product's gateway):
 * the socket's server end, the executor's slice, the server's own record of its islands that every comparison of a bot is
 * made against, and the settings a session must share with it. Every field is read, never written, by `Bot` and `World`.
 */
export interface WorldServer {
  /** What a session states in its hello, and what the server's islands land by (`NetSessionOptions.canonicalCut`). */
  readonly build: string;
  readonly defsHash: string;
  readonly cut: boolean;
  /** The contact stream's settings (`contactSettings`): `afterMerge` is a kind of the stated-pose stream only. */
  readonly contact: { readonly compact: boolean };
  /** A client's socket arrives (the server's end of a transport) at the gateway `gateway`. */
  accept(transport: Transport, gateway?: string): void;
  /** The shard's executor for one slice of up-time (awaited: it may wait for terrain; called by `World.run` at 30 Hz). */
  pump(): Promise<void>;
  /** The server's hash of every island at every tick of its frames' grid, by `<islandId>@<tick>`. */
  readonly hashes: ReadonlyMap<string, string>;
  /** Every member's state at every tick an island stood at, by `<vesselId>@<tick>`. */
  readonly poses: ReadonlyMap<string, ServerPose>;
  /** The parts every island held in all at every tick it stood at, by `<islandId>@<tick>`. */
  readonly islandParts: ReadonlyMap<string, number>;
  /** The server's island at a tick of `hashes`, bytes and all (what a comparison decodes where the hashes differ: ./compare.ts); undefined beyond the record's window. */
  tickRecord(key: string): ServerTick | undefined;
  /** Every outcome the islands reported, in order (a tick one of them will still change is not settled). */
  readonly outcomes: OutcomeLog;
  /** The ticks at which the island followed a member through a contact, by `<islandId>@<tick>` (what the frames drew of it: `Bot.grind`). */
  readonly contactTicks: ReadonlySet<string>;
  /** What the islands did to their pieces (a member that gained parts, a vessel that ceased to be a member), and the hard docks. */
  readonly welded: readonly { vesselId: string; tick: number; parts: number }[];
  readonly ended: readonly { vesselId: string; tick: number }[];
  /** Who was let go alive by the island it was in, and at which tick last: it is in the world, and not among `islandParts`. */
  readonly left: ReadonlyMap<string, number>;
  /** What the server's islands said happened, by the tick it happened at. */
  readonly events: readonly { tick: number; event: SimEvent }[];
  readonly merges: readonly { islandId: string; vesselId: string; tick: number; afterContact: boolean }[];
  /** The tick the island of the account's pilot's vessel stands at; -Infinity while the pilot has no vessel in an island. */
  pilotIslandTick(accountId: string): number;
}

/** What a world gives the server it is built on: the library, the rules, the one virtual clock, and the lobby's epoch. */
export interface WorldServerContext {
  defs: DefLibrary;
  rules: UniverseRules;
  scheduler: ManualScheduler;
  epochTick: number;
  /** Where the ground of a body lies, m; absent: at 0. */
  heights?: Record<string, number>;
}

/**
 * `NET_RING_STRIDE=<n>` in the environment of a run: every bot's session keeps one state of its ring in `n`
 * ticks (`ReplicaOptions.ringStride`), so that the flights and the zero-reversal line can be flown on another
 * ring than the session's default without an edit. Unset: the session's default. A test that sets
 * `World.botOptions` itself says what it runs on.
 */
const RING_STRIDE_OF_RUN: number | null = process.env['NET_RING_STRIDE'] ? Number(process.env['NET_RING_STRIDE']) : null;

/**
 * `NET_COPIER=codec` in the environment of a run: every bot's ring copies its island with the codec
 * (`codecCopier`: the proof's copier, what every line up to fdde4338 was flown on) and not with the island's
 * state copy, the session's default: the same lines on both show that the state copy moved nothing.
 */
const CODEC_COPIER_OF_RUN = process.env['NET_COPIER'] === 'codec';
const optionsOfRun = (): Partial<Pick<NetSessionOptions, 'ringStride' | 'copier'>> => ({
  ...(RING_STRIDE_OF_RUN !== null ? { ringStride: RING_STRIDE_OF_RUN } : {}),
  ...(CODEC_COPIER_OF_RUN ? { copier: codecCopier } : {}),
});

/** How long before the picture leaves a vessel out the server may have ended it for the absence to be the server's (`Bot.reappeared`): the reach of a session's ring (its tail, 6 s), ticks. */
const PIECE_LATE_TICKS = 6 * TICKS_PER_SECOND;

/**
 * How far behind its tick something that ADDS parts to the server's island may reach the picture before a frame
 * without it is held against the picture (`Bot.partsMissing`): a second, ticks. The one thing that adds parts
 * is a fairing jettisoned into its panels (one part becomes four pieces), and it is the pilot's own stage: under
 * the presentation rule a structural command is shown where the server's answer says (a re-time), and behind a
 * stalled link that answer comes after the picture has drawn the tick (seed 66 at 150 ms with stalls: the stage
 * of tick ..850 shown with the picture at ..858; frames of ..850 to ..853 drew the fairing whole, 42 parts where
 * the server's island held 45).
 */
const PARTS_LATE_TICKS = TICKS_PER_SECOND;

/** A SLIDE (`Bot.grind`): a member in contact drawn more than this far from the server's (the debris tolerance of position, m), for longer than this many ticks on end; "near" is within this many metres of the pilot's craft. */
const SLIDE_M = 0.25;
const SLIDE_TICKS = TICKS_PER_SECOND;
const SLIDE_NEAR_M = 100;

/** The latency profiles of the acceptance: round trips of 0, 50, 150 and 300 ms, and the same with 5 % of the sends stalling for 200 ms. */
export const PROFILE_NAMES = ['rtt0', 'rtt50', 'rtt150', 'rtt300', 'rtt150-stalls', 'rtt300-stalls'] as const;
export type ProfileName = (typeof PROFILE_NAMES)[number];

export function profileOf(name: ProfileName, seed = 1): InjectorProfile {
  const stalls = name.endsWith('-stalls') ? { stallChance: 0.05, stallMs: 200 } : {};
  const rtt = Number(/^rtt(\d+)/.exec(name)![1]);
  return roundTripProfile(rtt, { ...stalls, seed });
}

/** A scripted pilot of a bot: called at every control tick with the state at the predicted tick. */
export type BotPilot = (s: SimSnapshot, commands: PlayerCommands, session: NetSession) => ControlInputs | null;

export interface DrawnBounds {
  /** Largest position error of what was drawn against the server's state at the same tick, m, by tier; and the ticks compared. */
  ownCoasting: number;
  ownThrusting: number;
  otherCoasting: number;
  otherThrusting: number;
  compared: number;
  /** Frames whose tick the server never stood at (its island coasted over it): not compared. */
  uncompared: number;
}

export class Bot {
  readonly session: NetSession;
  /** The session's link to the server; `link`: its sockets. */
  readonly line: ClientLink;
  readonly link: InjectedTransport[] = [];
  pilot: BotPilot | null = null;
  /** Called with every presented frame (after `advance` and `snapshot`), for a test's own record of what was drawn. */
  onFrame: ((snapshot: SimSnapshot, session: NetSession) => void) | null = null;
  /** Every event the view emitted, with the scheduler's time. */
  readonly events: { atMs: number; event: SimEvent }[] = [];
  readonly drawn: DrawnBounds = { ownCoasting: 0, ownThrusting: 0, otherCoasting: 0, otherThrusting: 0, compared: 0, uncompared: 0 };
  /**
   * THE REPLICA AGAINST THE SERVER's ISLAND AT EVERY SETTLED TICK THE SERVER HASHED (`compare`; THE LAW is ./compare.ts's, the
   * lead's ruling 4 of request netcode-client-17): `compared` every one of them (the ticks at which an input waits in either
   * queue included); `equal` those that are the server's (by hash, or in the replicated form); `different` those at which
   * something differs that no kind names (with the first few, the tick and what differs: `first`); `kinds` the ticks at which
   * each kind named a difference (a tick may count under more than one; every kind has a ceiling per flight that the case
   * flying it holds, `holdComparison`); `unjudged` settled ticks whose server bytes were no longer kept (held at 0);
   * `unsettled` ticks the flight ended on before an outcome stamped at or before them reached the session (never compared);
   * `afterMergeLargest` the largest offsets of an assembly explained as `afterMerge`; `byWhat` the unexplained ticks by what
   * differs (the names and numbers left out), each with its first tick and its count.
   */
  readonly hashes = { compared: 0, equal: 0, different: 0, kinds: Object.fromEntries(KINDS.map((k) => [k, 0])) as KindCounts, unjudged: 0, unsettled: 0, afterMergeLargest: { position: 0, velocity: 0 }, first: [] as string[], byWhat: new Map<string, { first: string; count: number }>() };
  /**
   * WHAT REACHED THE SESSION OF THE ISLANDS' OUTCOMES: the stamps of every `outcome` operation its
   * stream handed it, by island number and member, read where the session takes a message (before its gate, its replica or a
   * test's tap on either acts on it); the outcomes the server's islands reported that are not settled for this bot yet
   * (`pendingOutcomes`, read from `WorldServer.outcomes` after `outcomesRead`); and the spans of a member whose outcome the
   * session's budget replaced by a later one (`replacedSpans`: the member from `from` to before `to`).
   */
  /**
   * A CASE's OWN READING OF WHAT DIFFERS (builder 20): `detailAll` judges every unexplained tick in detail (what differs named by
   * path, not the first few ticks alone: a case that holds WHICH fields may differ reads them all), and `onUnexplained` is handed
   * each unexplained tick's key and words as the comparison judged it.
   */
  detailAll = false;
  onUnexplained: ((key: string, words: readonly string[]) => void) | null = null;
  private readonly delivered = new Map<number, Map<string, number[]>>();
  private pendingOutcomes: ReportedOutcome[] = [];
  private outcomesRead = 0;
  private replacedSpans: { islandId: string; vesselId: string; from: number; to: number }[] = [];
  /**
   * THE PIECES ON SCREEN, HELD AGAINST THE SERVER'S ISLAND AT THE SAME TICK (review 1, finding 5: on the simulation
   * with the pile, contact-docking's 57c41887, a server WELD was counted as "pieces rejoined" and a weld the
   * server split again a tick later as "a vessel drawn again"). WHAT A WELD IS IN THE PICTURE: two pieces of
   * wreckage become one body, by the server's own operations (the welded piece's `remove`, the other's
   * `replace` with its parts): the vessel that takes it gains its parts, the vessel that was welded is gone, and
   * should the server split them again the piece is back under its id. None of that is a reversal: it is what
   * the server's island does, shown at its tick. What IS a fault is the picture doing it WITHOUT the server:
   *   `rejoined`     a vessel drawn with more parts than a frame before where the server's island had NOT welded
   *                  that vessel to as many parts by that tick (`InProcessServer.welded`: pieces that rejoined
   *                  on screen and not on the server; a weld shown late, when its operations arrive, is the
   *                  server's);
   *   `reappeared`   a vessel that was drawn, was not drawn for some frames and is drawn again, while the
   *                  server's island HELD it at a tick the picture left it out at and had not ended it within
   *                  the reach of the ring before (`InProcessServer.ended`: it vanished on screen and not on
   *                  the server; a piece the server welded away and split off again is the server's);
   *   `partsMissing` frames that drew FEWER PARTS IN ALL than the server's island held at that tick AND AT EVERY
   *                  TICK OF THE SECOND BEFORE IT: a part of the server's that is nowhere on screen (a weld's
   *                  `remove` shown without its `replace`, a piece that is back and not drawn). Parts are
   *                  counted, not named: a weld renames them.
   *   `partsLate`    (stated, not a fault) frames that drew fewer parts than the server's island held at their
   *                  tick while the server's island held as few within the second before: parts the server's
   *                  island GAINED (a fairing jettisoned into its panels) by something that had not reached
   *                  the picture when it drew the tick (`PARTS_LATE_TICKS`). Nothing that was drawn is gone.
   *   `partsDoubled` frames that drew MORE PARTS IN ALL than the server's island held at that tick and at every
   *                  tick of the second before it: parts drawn twice (a weld's `replace` shown with the welded
   *                  piece still there). A part the server destroyed within that second and the picture has
   *                  not heard of is the link's lateness, not this, also where the server's island gained as many
   *                  meanwhile (the stage that opens the fairing knocks a clamp to pieces at the same tick).
   * A WELD IS ONE EVENT IN THE PICTURE (its two operations, the welded piece's `remove` and the other's `replace`,
   * at one tick): no frame between the two, which would be one of `partsMissing` or one of `partsDoubled`.
   * Judged in `compare`, when the server has stood at the frame's tick; a tick the server never stood at is not.
   */
  reappeared = 0;
  rejoined = 0;
  partsMissing = 0;
  partsLate = 0;
  partsDoubled = 0;
  /** Every vessel id the frames drew, with the tick of the first and of the last frame that drew it (a retired id is never drawn again: tests/unit/client/pile.test.ts). */
  readonly drawnIds = new Map<string, { first: number; last: number }>();
  /** The first few faults of the pieces, in words. */
  readonly pieceFaults: string[] = [];
  /** True: the tab is hidden, no frame is made (`World.run`). */
  hidden = false;
  /** When set: the real time of every frame's `advance` (the pilot's turn included) and `snapshot`, ms (the session's cost on the app's thread). */
  cost: { advance: number[]; snapshot: number[] } | null = null;
  frames = 0;
  last: SimSnapshot | null = null;
  private readonly pendingDrawn: { tick: number; id: string; r: { x: number; y: number; z: number }; own: boolean; thrusting: boolean; near: number }[] = [];
  /**
   * THE MEMBERS IN CONTACT, AS THE REPLICA HELD THEM AT A FRAME, AGAINST THE SERVER'S AT THE SAME TICK (contact-docking's
   * 4565507d: a piece of debris in a lasting contact is told when it has left 0.25 m / 0.25 m/s against what a
   * replica predicts of it, not at every control tick; `Island.contactTolerance` says what a member in contact
   * is held to, and whoever compares a replica with its server while a wreck grinds compares by it). COUNTED,
   * NOT HELD (a frame is drawn ahead of the stream by the lead and a way: an outcome of its tick is not in it):
   * frames of a member other than the pilot's that the server's island held in contact at the frame's tick
   * (`compared`), those further from the server's than that member's tolerance (`beyond`), the largest distance,
   * m; and THE SLIDES (the lead's question): runs of frames that drew such a member more than a quarter of a
   * metre off for longer than a second on end, in all, those within 100 m of the pilot's craft, and the first
   * few with their ticks.
   */
  readonly grind = { compared: 0, beyond: 0, max: 0, slidesInAll: 0, slidesNear: 0, slides: [] as { vesselId: string; fromTick: number; toTick: number; max: number; near: number }[] };
  private readonly sliding = new Map<string, { fromTick: number; toTick: number; max: number; near: number }>();
  private hashedThrough = -Infinity;
  /** The fastest rate the session's clock ran at within the last second of real time, and when it was last seen at it. */
  private fast = { rate: 1, atMs: -Infinity };
  private readonly seen = new Set<string>();
  /** Vessels that were drawn and are not: the ticks of the frames that left each out (the first of them: enough to say whether the server held it meanwhile). */
  private readonly missing = new Map<string, number[]>();
  private lastParts = new Map<string, number>();
  /** The newest tick of the pilot's island on the server while the pilot had a vessel in it: what the server handed the session reaches that far. */
  private handedThrough = -Infinity;
  /** What the frames drew of the pieces, to be held against the server when it has stood at their tick (`compare`). */
  private pendingPieces: ({ kind: 'gained'; tick: number; id: string; parts: number } | { kind: 'back'; tick: number; id: string; missed: number[] } | { kind: 'total'; tick: number; islandId: string; drawn: ReadonlyMap<string, number> })[] = [];
  nextFrameAt: number;

  constructor(
    private readonly world: World<WorldServer>,
    readonly accountId: string,
    readonly profile: InjectorProfile,
    phaseMs: number,
    /** Keep every unit of the link with its scripted arrival (`InjectedTransport.log`: which were stalled, and until when). */
    logUnits = false,
    /** How the session finds its gateway: given the opener of a socket to a named gateway, the session's `connect` (the endpoint reader's `connector`). Default: straight to gateway 'a'. */
    connectVia: ((open: (gateway: string) => Transport) => (attempt: number, nextCandidate: boolean) => Transport) | null = null,
  ) {
    this.nextFrameAt = world.scheduler.now() + phaseMs;
    const open = (gateway: string): Transport => {
      const [a, b] = createLoopbackPair(world.scheduler);
      const injected = injectTransport(a, this.profile, world.scheduler, [], { logUnits });
      this.link.push(injected);
      world.server.accept(b, gateway);
      return injected;
    };
    const { rates, ...options } = world.botOptions(accountId);
    this.line = new ClientLink({
      scheduler: world.scheduler,
      connect: connectVia ? connectVia(open) : () => open('a'),
      identity: { accountId, sign: () => new Uint8Array([1, 2, 3, 4]) },
      build: world.server.build,
      defsHash: world.server.defsHash,
      cpuScore: options.cpuScore ?? null,
      ...(rates ? { rates } : {}),
      random: seeded(hashOf(accountId)),
      stores: createNetStores(world.rules),
    });
    this.session = new NetSession({
      link: this.line,
      defs: world.defs,
      terrain: world.clientTerrain(),
      countBytes: true,
      // (The session lands where its server lands: the two switch together, `cutSetting`.)
      canonicalCut: world.server.cut,
      ...options,
    });
    // (A bot's link is for its one session: it goes with it.)
    const dispose = this.session.dispose.bind(this.session);
    this.session.dispose = (): void => {
      this.line.leave('The session was disposed');
      dispose();
    };
    // (Every message of the link passes its `receive` once, and once more if its gate held it: each is noted once.)
    const line = this.line as unknown as { receive(m: ServerMessage): void };
    const receive = line.receive.bind(this.line);
    const seen = new WeakSet<object>();
    line.receive = (m: ServerMessage): void => {
      if (!seen.has(m)) {
        seen.add(m);
        if (m.type === 'islandOp' && m.body.op === 'outcome') {
          let byMember = this.delivered.get(m.island);
          if (!byMember) this.delivered.set(m.island, (byMember = new Map()));
          const stamps = byMember.get(m.vesselId);
          if (!stamps) byMember.set(m.vesselId, [m.tick]);
          else if (stamps[stamps.length - 1]! <= m.tick) stamps.push(m.tick);
          else stamps.splice(stamps.findIndex((t) => t > m.tick), 0, m.tick);
        }
      }
      receive(m);
    };
  }

  get stats(): NetStats {
    return this.session.netStats();
  }

  /** The newest tick of the pilot's island on the server while she had a vessel in it: as far as the server handed this session that island (what the island does after it is not told). */
  get handed(): number {
    return this.handedThrough;
  }

  /** One frame of the app's loop: `advance`, then `snapshot`. */
  async frame(): Promise<void> {
    const s = this.session;
    if (s.hasIsland && !s.replica.island) return;
    const pending = s.terrainPending();
    if (pending && !s.terrainRefusal()) await pending;
    // (Virtual time does not go by while a document is unpacked.)
    await s.documents.unpacked();
    const t0 = this.cost ? performance.now() : 0;
    s.advance(1 / 60, () => {
      if (!this.pilot) return;
      const c = this.pilot(s.peek(), s.commands, s);
      if (c) s.setControls(c);
    });
    const t1 = this.cost ? performance.now() : 0;
    const snap = s.snapshot();
    if (this.cost) {
      const t2 = performance.now();
      this.cost.advance.push(t1 - t0);
      this.cost.snapshot.push(t2 - t1);
    }
    this.last = snap;
    this.frames++;
    const now = this.world.scheduler.now();
    for (const event of snap.events) this.events.push({ atMs: now, event });
    this.onFrame?.(snap, s);
    // The pieces on screen (judged against the server's island at this tick in `compare`).
    const tick = snap.time.myTick;
    const parts = new Map<string, number>();
    for (const v of snap.vessels) {
      parts.set(v.id, v.parts.length);
      const span = this.drawnIds.get(v.id);
      if (span) span.last = tick;
      else this.drawnIds.set(v.id, { first: tick, last: tick });
      const missed = this.missing.get(v.id);
      if (missed) {
        this.pendingPieces.push({ kind: 'back', tick, id: v.id, missed });
        this.missing.delete(v.id);
      }
      const before = this.lastParts.get(v.id);
      if (before !== undefined && v.parts.length > before) this.pendingPieces.push({ kind: 'gained', tick, id: v.id, parts: v.parts.length });
      this.seen.add(v.id);
    }
    for (const id of this.seen) {
      if (parts.has(id)) continue;
      const missed = this.missing.get(id);
      if (!missed) this.missing.set(id, [tick]);
      else if (missed.length < 64 && missed[missed.length - 1] !== tick) missed.push(tick);
    }
    this.lastParts = parts;
    if (s.replica.islandId !== null) this.pendingPieces.push({ kind: 'total', tick, islandId: s.replica.islandId, drawn: parts });
    // What was drawn, to be compared when the server has stood at that tick.
    const m = s.memberStates();
    if (m) {
      let own: { x: number; y: number; z: number } | null = null;
      for (const st of m.states.values()) if (st.own) own = st.r;
      for (const [id, st] of m.states) this.pendingDrawn.push({ tick: m.tick, id, r: st.r, own: st.own, thrusting: st.thrusting, near: own ? v3.dist(own, st.r) : Infinity });
    }
    this.compare(false);
  }

  /** A run of frames that drew a member in contact more than `SLIDE_M` from the server's ends: kept when it lasted longer than `SLIDE_TICKS` (`grind.slides`). */
  private endSlide(id: string, run: { fromTick: number; toTick: number; max: number; near: number }): void {
    this.sliding.delete(id);
    if (run.toTick - run.fromTick <= SLIDE_TICKS) return;
    this.grind.slidesInAll++;
    if (run.near < SLIDE_NEAR_M) this.grind.slidesNear++;
    if (this.grind.slides.length < 8) this.grind.slides.push({ vesselId: id, fromTick: run.fromTick, toTick: run.toTick, max: run.max, near: run.near });
  }

  /** Compare what was drawn with the server's state at the same tick, as far as the server has come; `final`: what is left is counted as uncompared. */
  compare(final: boolean): void {
    const server = this.world.server;
    const serverTick = this.serverIslandTick();
    const handed = Number.isFinite(serverTick) ? Math.max(this.handedThrough, serverTick) : this.handedThrough;
    let kept = 0;
    for (const d of this.pendingDrawn) {
      if (!final && d.tick > serverTick) {
        this.pendingDrawn[kept++] = d;
        continue;
      }
      const truth = server.poses.get(`${d.id}@${d.tick}`);
      if (!truth) {
        this.drawn.uncompared++;
        continue;
      }
      const error = v3.dist(truth.r, d.r);
      const key = d.own ? (truth.thrusting || d.thrusting ? 'ownThrusting' : 'ownCoasting') : truth.thrusting || d.thrusting ? 'otherThrusting' : 'otherCoasting';
      if (error > this.drawn[key]) this.drawn[key] = error;
      this.drawn.compared++;
      // (Only while the server hands the session that island: after the pilot's craft is gone the wreck on screen is the picture's own.)
      if (d.own || d.tick > handed) continue;
      // A MEMBER THE SERVER'S ISLAND HELD IN CONTACT AT THIS TICK, against what the island holds a replica's copy of it to.
      const run = this.sliding.get(d.id);
      if (truth.tol !== null) {
        this.grind.compared++;
        if (error > truth.tol) this.grind.beyond++;
        if (error > this.grind.max) this.grind.max = error;
      }
      if (truth.tol !== null && error > SLIDE_M) {
        if (run) {
          run.toTick = d.tick;
          run.max = Math.max(run.max, error);
          run.near = Math.min(run.near, d.near);
        } else this.sliding.set(d.id, { fromTick: d.tick, toTick: d.tick, max: error, near: d.near });
      } else if (run) this.endSlide(d.id, run);
    }
    if (final) for (const [id, run] of this.sliding) this.endSlide(id, run);
    this.pendingDrawn.length = kept;
    // The pieces that were drawn, against the server's island at the same tick: WHILE THE SERVER HANDS THE SESSION THAT
    // ISLAND. From the tick at which the pilot has no vessel in it any more (her craft is gone) the stream says
    // nothing of what the island goes on doing to the wreck, and what the picture then holds of it is its own
    // prediction: not held against the server.
    if (Number.isFinite(serverTick)) this.handedThrough = Math.max(this.handedThrough, serverTick);
    const waiting: typeof this.pendingPieces = [];
    const note = (text: string): void => void (this.pieceFaults.length < 8 && this.pieceFaults.push(text));
    for (const p of this.pendingPieces) {
      if (p.tick > this.handedThrough) {
        if (!final) waiting.push(p);
        continue;
      }
      if (p.kind === 'gained') {
        // A JOIN THE SERVER MADE, at this tick or before it (a weld is shown when its operations arrive): the server's.
        if (!server.welded.some((w) => w.vesselId === p.id && w.tick <= p.tick && w.parts >= p.parts)) {
          this.rejoined++;
          note(`"${p.id}" was drawn with ${p.parts} parts at tick ${p.tick}, more than a frame before: the server's island never welded it to that many by then`);
        }
      } else if (p.kind === 'back') {
        // AN ABSENCE THE SERVER MADE (the vessel ceased to be a member, welded into another, within the tail's reach
        // before the picture left it out; it is back because the server split them again): the server's, shown when
        // its operations arrive. A vessel the server's island held ALL ALONG and the picture dropped is the fault.
        const first = p.missed[0]!;
        const held = p.missed.find((t) => server.poses.has(`${p.id}@${t}`));
        if (held !== undefined && !server.ended.some((e) => e.vesselId === p.id && e.tick <= first && e.tick > first - PIECE_LATE_TICKS)) {
          this.reappeared++;
          note(`"${p.id}" was not drawn at tick ${held}, where the server's island held it and had not ended it in the ${PIECE_LATE_TICKS / TICKS_PER_SECOND} s before, and is drawn again at tick ${p.tick}`);
        }
      } else {
        const theirs = server.islandParts.get(`${p.islandId}@${p.tick}`);
        // (A craft the island has let go alive is in view where it goes on: neither a part too many nor one in place of another.)
        let parts = 0;
        for (const [id, n] of p.drawn) if (!(server.left.get(id)! <= p.tick) || server.poses.has(`${id}@${p.tick}`)) parts += n;
        if (theirs !== undefined && parts < theirs) {
          // Fewer than the server holds at this tick. What its island GAINED within the second before may not have
          // reached the picture when it drew the tick (`PARTS_LATE_TICKS`): the fewest it held in that second counts.
          let least = theirs;
          for (let t = p.tick - 1; t >= p.tick - PARTS_LATE_TICKS && least > parts; t--) {
            const n = server.islandParts.get(`${p.islandId}@${t}`);
            if (n !== undefined && n < least) least = n;
          }
          if (parts < least) {
            this.partsMissing++;
            note(`the frame of tick ${p.tick} drew ${parts} parts in all, the server's island holds ${theirs} there and held no fewer than ${least} in the second before`);
          } else this.partsLate++;
        } else if (theirs !== undefined && parts > theirs) {
          // More than the server holds at this tick. What its island LOST within the second before (a part destroyed,
          // a piece that left) may not have reached the picture when it drew the tick: the most it held in that second counts.
          let most = theirs;
          for (let t = p.tick - 1; t >= p.tick - PARTS_LATE_TICKS && most < parts; t--) {
            const n = server.islandParts.get(`${p.islandId}@${t}`);
            if (n !== undefined && n > most) most = n;
          }
          const destroyed = parts > most ? server.events.filter((e) => e.event.type === 'partDestroyed' && e.tick <= p.tick && e.tick >= p.tick - PARTS_LATE_TICKS).length : 0;
          if (parts > Math.max(most, theirs + destroyed)) {
            this.partsDoubled++;
            note(`the frame of tick ${p.tick} drew ${parts} parts in all, the server's island holds ${theirs} there and held no more than ${most} in the second before, in which ${destroyed} were destroyed`);
          }
        }
      }
    }
    this.pendingPieces = waiting;
    // The replica against the server, bit for bit, at the control ticks no correction can reach any more.
    const replica = this.session.replica;
    if (!replica.island || replica.islandId === null) return;
    const ticks = replica.ringTicks();
    // (Half a second of REAL time behind: what a correction can still reach. On a clock that runs faster that is more ticks.)
    const now = this.world.scheduler.now();
    const rate = this.last ? this.last.time.rate : 1;
    if (rate >= this.fast.rate || now - this.fast.atMs > 1000) this.fast = { rate: Math.max(1, rate), atMs: now };
    // (AND NOT PAST AN INPUT OF THE PILOT'S THE SERVER HAS NOT ANSWERED, builder 11: the replica's state after it is its
    // guess of the input's route until the answer comes. Half a second was not always enough: the touchdown at rtt300 with
    // stalls compared ..904 12 ms before the answer to three lever samples the server had applied at once at ..920 after a
    // stall, and the replica's ..904 was the server's to the bit once they were answered.)
    // (AND NOT AT OR AFTER THE STAMP OF AN OUTCOME THAT HAS NOT REACHED THE SESSION, request netcode-client-16: when it arrives
    // the replica rolls back to its stamp - unless its budget replaced it by a later one of the member, `outcomesWaitFrom`.)
    const reach = Math.min(serverTick, replica.tick) - (final ? 0 : (TICKS_PER_SECOND / 2) * this.fast.rate);
    const settled = Math.min(reach, replica.unansweredFrom, this.outcomesWaitFrom(server, replica) - 1);
    const islandId = replica.islandId;
    for (const t of ticks) {
      // (Every state the ring holds that the server hashed: the ticks of the grid its frames are made on.)
      if (t <= this.hashedThrough || t > settled) continue;
      const key = `${islandId}@${t}`;
      const theirs = server.hashes.get(key);
      if (theirs === undefined) continue;
      this.hashedThrough = t;
      this.hashes.compared++;
      const mine = replica.bytesAt(t)!;
      if (islandHash(mine) === theirs) {
        this.hashes.equal++;
        continue;
      }
      const record = server.tickRecord(key);
      if (!record) {
        this.hashes.unjudged++;
        if (this.hashes.first.length < 5) this.hashes.first.push(`${key}: NOT JUDGED (the server's bytes of the tick are no longer kept)`);
        continue;
      }
      const j = judgeTick({ deps: replica.deps, tick: t, server: record, mine, ops: replica.appliedAt(t), entered: replica.enteredAt(t), replaced: this.replacedAt(islandId, t), merged: this.mergedAt(server, replica, t) }, this.detailAll || this.hashes.first.length < 5);
      if (j.equal) {
        this.hashes.equal++;
        continue;
      }
      if (j.unexplained.length > 0) {
        this.hashes.different++;
        this.onUnexplained?.(key, j.unexplained);
        if (this.hashes.first.length < 5) this.hashes.first.push(`${key}: ${j.unexplained.slice(0, 4).join('; ')}`);
        // (By what differs, the numbers left out: the first tick and the count of each, so that a finding that begins later than
        // another's first ticks is seen with its own first tick.)
        const what = j.unexplained.map((s) => s.replace(/"[^"]*"/g, '"_"').replace(/[-+]?\d[\d.e+-]*/g, '#').slice(0, 120)).join('; ').slice(0, 240);
        const c = this.hashes.byWhat.get(what);
        if (c) c.count++;
        else if (this.hashes.byWhat.size < 12) this.hashes.byWhat.set(what, { first: `${key}: ${j.unexplained.slice(0, 2).join('; ').slice(0, 300)}`, count: 1 });
        continue;
      }
      for (const k of j.kinds) this.hashes.kinds[k]++;
      if (j.merge) this.hashes.afterMergeLargest = { position: Math.max(this.hashes.afterMergeLargest.position, j.merge.position), velocity: Math.max(this.hashes.afterMergeLargest.velocity, j.merge.velocity) };
    }
    // (The flight's end: the ring's hashed ticks the server stood at that an outcome not yet arrived left unsettled.)
    if (final) for (const t of ticks) if (t > this.hashedThrough && t <= reach && server.hashes.has(`${islandId}@${t}`)) this.hashes.unsettled++;
  }

  /**
   * REQUEST netcode-client-16: the earliest stamp, at or after the island the replica was sent, of an outcome its island
   * reported that HAS NOT REACHED THE SESSION and that no later outcome of the same member has overtaken (Infinity: none) -
   * every tick from it waits. An outcome a later one of its member overtook was REPLACED in the session's budget (the stream
   * is ordered, and a later outcome of a member takes the place of one that still waits): its member's ticks from its stamp
   * to before the later one's are not the replica's to match (`replacedSpans`, the kind `outcomeReplaced`).
   */
  private outcomesWaitFrom(server: WorldServer, replica: NetSession['replica']): number {
    for (const o of server.outcomes.since(this.outcomesRead)) {
      this.outcomesRead = o.seq;
      if (o.islandId === replica.islandId) this.pendingOutcomes.push(o);
    }
    const byMember = replica.islandNumber === null ? undefined : this.delivered.get(replica.islandNumber);
    const entry = replica.entryTick;
    let from = Infinity;
    const still: ReportedOutcome[] = [];
    for (const o of this.pendingOutcomes) {
      // (Of another island, or in the island that was sent: nothing this replica waits for.)
      if (o.islandId !== replica.islandId || o.tick <= entry) continue;
      const stamps = byMember?.get(o.vesselId);
      if (stamps?.includes(o.tick)) continue;
      const later = stamps?.find((t) => t > o.tick);
      if (later !== undefined) {
        this.replacedSpans.push({ islandId: o.islandId, vesselId: o.vesselId, from: o.tick, to: later });
        continue;
      }
      if (o.tick < from) from = o.tick;
      still.push(o);
    }
    this.pendingOutcomes = still;
    if (this.replacedSpans.length > 0) this.replacedSpans = this.replacedSpans.filter((s) => s.to > this.hashedThrough);
    return from;
  }

  /** The members whose outcome the session's budget replaced, at `tick` (`outcomesWaitFrom`). */
  private replacedAt(islandId: string, tick: number): ReadonlySet<string> {
    const out = new Set<string>();
    for (const s of this.replacedSpans) if (s.islandId === islandId && s.from <= tick && tick < s.to) out.add(s.vesselId);
    return out;
  }

  /**
   * THE KIND `afterMerge` (the lead's decision of 2026-12-08 on builder 10's finding): ON THE STATED-POSE STREAM a member
   * the server follows through a contact is held by a replica to the reconciliation tolerances (its stated poses are
   * corrected only beyond them), and an assembly a hard dock merges from two such copies inherits what they were off by.
   * A settled tick may be of this kind when it is the stream's (not the compact one, whose state forms make the copies the
   * server's), an assembly of the island was merged before it from members the server followed through a contact
   * (`InProcessServer.merges`) and no whole state of the island has been sent since (`enteredSince`): that assembly is
   * then judged by the island's bytes (./compare.ts: its pose within `TOLERANCE`, nothing else of it differing; every other
   * member and item to the bit). The assembly's id, or null.
   */
  private mergedAt(server: WorldServer, replica: NetSession['replica'], t: number): string | null {
    if (server.contact.compact) return null;
    let merge: WorldServer['merges'][number] | null = null;
    for (const m of server.merges) if (m.islandId === replica.islandId && m.tick < t && m.afterContact && (merge === null || m.tick > merge.tick)) merge = m;
    return merge === null || replica.enteredSince(merge.tick) ? null : merge.vesselId;
  }

  private serverIslandTick(): number {
    return this.world.server.pilotIslandTick(this.accountId);
  }

  /** The newest socket of the bot (the tests cut it or stall it). */
  get socket(): InjectedTransport {
    return this.link[this.link.length - 1]!;
  }
}

/**
 * AN OPEN FINDING THE COMPARISON's LAW SURFACED IN A CASE, HELD AT ITS MEASURED COUNT (it is not explained: the lead has it with
 * its first tick and what differs, and a cure takes it to 0): the most unexplained ticks the case allows, and the finding in words.
 */
export interface OpenFinding {
  most: number;
  finding: string;
}

/** A bot's comparison in one line (`Bot.hashes`): what was compared, what differs unexplained with the first few, each kind. */
export function comparisonLine(bot: Bot): string {
  const h = bot.hashes;
  const byWhat = [...h.byWhat.values()].map((x) => `${x.count} from ${x.first}`);
  return `compared ${h.compared} (equal ${h.equal}), UNEXPLAINED ${h.different}${byWhat.length > 0 ? ` BY WHAT DIFFERS {${byWhat.join(' || ')}}` : ''}; kinds ${JSON.stringify(h.kinds)}; unjudged ${h.unjudged}, unsettled ${h.unsettled}`;
}

/**
 * THE LAW HELD FOR ONE BOT's FLIGHT (ruling 4 of request netcode-client-17): at least `least` settled ticks compared, NOTHING
 * UNEXPLAINED, NOTHING UNJUDGED, and EVERY KIND AT OR UNDER THE CEILING THE CASE STATES FOR THE FLIGHT (a kind that may
 * explain without bound explains everything: each is stated, `KindCounts`). The faults in words; empty: held.
 */
export function holdComparison(bot: Bot, ceilings: KindCounts, least: number, open: OpenFinding | null = null): string[] {
  const h = bot.hashes;
  const out: string[] = [];
  if (h.compared < least) out.push(`${bot.accountId}: only ${h.compared} settled ticks compared (at least ${least})`);
  if (h.different > (open?.most ?? 0)) out.push(`${bot.accountId}: ${h.different} settled tick(s) not the server's, unexplained${open ? ` (beyond the open finding's ${open.most}: ${open.finding})` : ''}: ${h.first.join(' | ')}`);
  if (h.unjudged > 0) out.push(`${bot.accountId}: ${h.unjudged} settled tick(s) not judged`);
  for (const k of KINDS) if (h.kinds[k] > ceilings[k]) out.push(`${bot.accountId}: ${h.kinds[k]} tick(s) of the kind ${k}, over its ceiling ${ceilings[k]} for this flight`);
  return out;
}

export interface WorldOptions {
  /** The scenario whose start is the lobby's epoch (its craft is not entered: `server.addScenarioCraft`). */
  scenario: string;
  rules?: UniverseRules;
  defs?: DefLibrary;
  /** Where the ground of a body lies, m. */
  heights?: Record<string, number>;
}

export class World<S extends WorldServer = InProcessServer> {
  readonly scheduler = new ManualScheduler(0);
  readonly server: S;
  readonly bots: Bot[] = [];
  /** Options a test gives the session of a bot it adds (its calibration score, its planning providers, the drain) and its link (what it asks to be sent), by account. */
  botOptions: (accountId: string) => Partial<Pick<NetSessionOptions, 'cpuScore' | 'planning' | 'drainUnderWatch' | 'holdForeseen' | 'renderRoot' | 'ringStride' | 'copier'> & Pick<ClientLinkOptions, 'rates'>> = () => optionsOfRun();
  private nextPumpAt = 0;
  private pumps = 0;

  private constructor(
    readonly defs: DefLibrary,
    readonly rules: UniverseRules,
    scenarioId: string,
    make: (context: WorldServerContext) => S,
    private readonly heights: Record<string, number> = {},
  ) {
    const { scenario } = scenarioOf(defs, scenarioId);
    this.server = make({ defs, rules, scheduler: this.scheduler, epochTick: tickOfInstant(scenario.startUt, `scenarios/${scenarioId}.json: startUt`), heights: this.heights });
  }

  /** A world on the harness's own server (`InProcessServer`): every suite of the client's. */
  static async create(opts: WorldOptions): Promise<World> {
    return World.on(opts, ({ defs, rules, scheduler, epochTick }) => new InProcessServer({ defs, terrain: flatTerrain(defs), scheduler, epochTick, rules }));
  }

  /** A world on a server the caller makes on the world's clock (the rig: the product's shard behind the product's gateway). */
  static async on<T extends WorldServer>(opts: WorldOptions, make: (context: WorldServerContext) => T): Promise<World<T>> {
    const defs = opts.defs ?? (await library());
    return new World<T>(defs, opts.rules ?? DEFAULT_UNIVERSE_RULES, opts.scenario, make, opts.heights);
  }

  /** A terrain authority of a client's own (the same flat ground the server stands on). */
  clientTerrain(): TerrainProvider {
    return flatTerrain(this.defs, this.heights);
  }

  /** A bot behind the injector's profile; its frames are `phaseMs` off the server's control ticks. */
  addBot(accountId: string, profile: InjectorProfile, phaseMs = 5, logUnits = false, connectVia: ConstructorParameters<typeof Bot>[5] = null): Bot {
    const bot = new Bot(this, accountId, profile, phaseMs + this.bots.length * 3, logUnits, connectVia);
    this.bots.push(bot);
    bot.line.start();
    return bot;
  }

  /** Move the clock by `seconds`: the server's executor every control tick of up-time, every bot's frame at 60 Hz. `until` ends the run early. */
  async run(seconds: number, until?: () => boolean): Promise<void> {
    const end = this.scheduler.now() + seconds * 1000;
    for (;;) {
      let next = this.nextPumpAt;
      for (const b of this.bots) if (b.nextFrameAt < next) next = b.nextFrameAt;
      if (next > end) break;
      this.scheduler.advanceTo(next);
      // (Promises of the terrain and of the session machines settle between two events.)
      await Promise.resolve();
      if (next >= this.nextPumpAt) {
        await this.server.pump();
        this.pumps++;
        this.nextPumpAt = (this.pumps * 1000) / 30;
      }
      for (const b of this.bots) {
        if (next < b.nextFrameAt) continue;
        // (A hidden tab gets no animation frame; the timers of its session go on.)
        if (!b.hidden) await b.frame();
        b.nextFrameAt += 1000 / 60;
      }
      if (until?.()) return;
    }
    this.scheduler.advanceTo(end);
  }

  /** Connect a bot and seat it in a vessel; returns when its session holds the island. */
  async seat(bot: Bot, vesselId: string, timeoutSeconds = 10): Promise<void> {
    let result: { ok: boolean; reason?: string } | null = null;
    void bot.session.universe.attach(vesselId).then((r) => (result = r.ok ? { ok: true } : { ok: false, reason: r.reason }));
    let ready = false;
    void bot.session.ready.then(() => (ready = true));
    await this.run(timeoutSeconds, () => ready || (result !== null && !result.ok));
    const r = result as { ok: boolean; reason?: string } | null;
    if (r !== null && !r.ok) throw new Error(`the bot ${bot.accountId} was not seated in ${vesselId}: ${r.reason}`);
    if (!ready) throw new Error(`the bot ${bot.accountId} holds no island ${timeoutSeconds} s after it asked for ${vesselId} (link ${bot.session.stores.link.get().state}: ${bot.session.stores.link.get().reason ?? ''})`);
  }

  /** The end of a flight: every bot's last comparisons. */
  finish(): void {
    for (const b of this.bots) b.compare(true);
  }
}

let cached: Promise<DefLibrary> | null = null;
export function library(): Promise<DefLibrary> {
  cached ??= loadLibrary();
  return cached;
}

function hashOf(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

/** A small seeded generator in [0, 1) (mulberry32): the reconnect jitter of a bot, the seeds of the seeded runs. */
export function seeded(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

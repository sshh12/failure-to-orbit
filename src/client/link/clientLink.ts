/**
 * THE PAGE'S LINK TO ITS SERVER: the session layer on a socket, the stores the panels read, and the requests that need
 * no picture (a launch, a seat, a name). It imports no simulation, terrain or renderer and knows the definitions by
 * their hash only, so it is on line while the rest of the game still loads: *Play* pressed then holds a place.
 *
 * A FLIGHT is attached to it (`attach`) and may come later, or go and another come. What the server says many times a
 * second is dropped while none is there; what it says once is kept and told to the flight that comes; the island of a
 * seat taken before is asked for again.
 */
import type { CommandResult } from '@/core/contracts/controls';
import type { ClockMessage, IslandEnterMessage, LinkState, NearOriginMessage, WireBlob } from '@/core/contracts/net';
import type { LaunchQueueEntry, SeatResult, SpawnRequest, UniverseCommands } from '@/core/contracts/session';
import type { EnterRequest } from '@/core/contracts/things';
import type { PlanAnswer } from '@/core/contracts/plan';
import type { SessionRates, View } from '@/core/contracts/view';
import type { EnteredMessage, ManageMessage, NearSetMessage, ServerMessage, WelcomeMessage } from '@/core/contracts/wire';
import { flyableShips } from '@/core/crews';
import { ClientDriver, ClientSession, RateWindow, type Scheduler, type TimerHandle, type Transport } from '@/net';
import { ClientCensus } from './census';
import { Crews } from './crews';
import { launchOf, seatOf, spawnOf } from './enter';
import { FrameTable } from './frames';
import { handOver, type Handlers } from './handlers';
import { inflate } from './inflate';
import type { Orders, PlanFound, SettledResult } from './orders';
import { People } from './people';
import { applyStoreMessage, type NetStores } from './stores';
import { Viewing } from './view';
import { inForce, tickAt } from './clock';

/** The device identity a session authenticates with (src/client/identity). */
export interface SessionIdentity {
  accountId: string;
  /** Sign nonce || serverId || build with the device key. */
  sign(nonce: Uint8Array, serverId: string, build: string): Uint8Array | Promise<Uint8Array>;
}

export interface ClientLinkOptions {
  /** Open a transport for a connection attempt (`nextCandidate`: the last gateway was in standby; src/client/endpoints). */
  connect(attempt: number, nextCandidate: boolean): Transport;
  identity: SessionIdentity;
  build: string;
  defsHash: string;
  cpuScore?: number | null;
  scheduler: Scheduler;
  /** Random numbers in [0, 1) for the reconnect jitter. */
  random: () => number;
  /** What this device asks for; absent: to play, at all the rules allow. Of the kind 'watch' (`WATCH_RATES`) it only looks on: `NetSession.look` says at what. */
  rates?: SessionRates;
  /** A page keeps one of each for its life - its panels subscribe once - and hands them to every link. The rules in the stores are those the session starts with. */
  stores: NetStores;
  census?: ClientCensus;
}

/** What a flight takes from the link. */
export interface FlightSink {
  /** Every message, in the order it was said. `unpacked`: what its packed island or member holds, an error when it cannot be unpacked; null: nothing in it is packed. */
  message(m: ServerMessage, unpacked: Uint8Array | Error | null): void;
  /** The link has changed: what the stores say of it while a flight is on it. */
  linked(state: LinkState): LinkState;
  /** A seat is asked for now. */
  asking(): void;
  /** The server answered that the player left their seat. */
  left(): void;
  /** What the flight's island knows of a craft's vessel and of a vessel's crafts; null: it does not hold it. */
  vesselOf(craftId: string): string | null;
  craftsOf(vesselId: string): readonly string[] | null;
  /** A message behind a packed one could not be taken. */
  broken(e: unknown): void;
}

/** The parts of the stream that say where things are now, and documents, which a flight asks for itself: worth nothing to one that was not there. */
const PASSING: ReadonlySet<ServerMessage['type']> = new Set<ServerMessage['type']>(['near', 'people', 'document', 'islandEnter', 'islandOp', 'islandKey', 'islandDelta', 'islandSlow', 'inputAck', 'inputDropped']);

const blobOf = (m: ServerMessage): WireBlob | null => (m.type === 'islandEnter' ? m.state : m.type === 'islandOp' && m.body.op === 'outcome' ? m.body.member : null);
const refused = (reason: string): CommandResult => ({ ok: false, reason });

export class ClientLink {
  readonly accountId: string;
  /** Whoever is on this link only looks on: there is no seat for them. */
  readonly watches: boolean;
  readonly scheduler: Scheduler;
  readonly stores: NetStores;
  readonly census: ClientCensus;
  readonly universe: UniverseCommands;
  readonly orders: Orders;
  /** The numbers poses are stated in, and who is near: the server says each once. */
  readonly frames = new FrameTable();
  readonly people: People;
  private readonly crews: Crews;
  readonly viewing = new Viewing((view) => this.view(view));
  readonly client: ClientSession;
  readonly driver: ClientDriver;
  /**
   * The gateway's seat window as this page fills it: every request that takes a place of `limits.seatRequestsPerSecond` there
   * is sent only when it has room, so none is dropped by it.
   */
  readonly seatSends: RateWindow;

  private sink: FlightSink | null = null;
  /** Why the link was left; null: it is on. */
  private over: string | null = null;
  private readonly handlers: readonly Handlers[];
  /** Messages behind one whose blob is being unpacked: the stream's order is the rule. */
  private gate: ServerMessage[] | null = null;
  /** Directory up-time minus the scheduler's time, ms, until the time sync has an estimate. */
  private upOffsetFallback = 0;

  // What a flight that comes later is told.
  private welcome: WelcomeMessage | null = null;
  private ownClock: ClockMessage | null = null;
  private liveClock: ClockMessage | null = null;
  private seat: EnteredMessage | null = null;
  private island: Pick<IslandEnterMessage, 'island' | 'epoch' | 'tick'> | null = null;
  private readonly origins = new Map<number, NearOriginMessage>();
  private readonly near = new Map<string, { came: NearSetMessage['entries'][number] | null; rest: NearSetMessage['entries'][number] | null }>();
  private nearTick = 0;

  /** The seat requests that wait for room in the window, in the order they were made. */
  private readonly seatTurns: { send: () => void; fail: (reason: string) => void; spawn: boolean }[] = [];
  private seatTurnTimer: TimerHandle | null = null;
  private readonly seatWaits = new Map<number, (r: EnteredMessage['result']) => void>();
  private readonly resultWaits = new Map<number, (r: SettledResult) => void>();
  /** Who waits for a way, by the command that asked for it: its answer comes with the goals, before the command's own or after it. */
  private readonly planWaits = new Map<number, PlanFound>();
  private spawnReq: { reqId: number; request: SpawnRequest; resolve: (r: SeatResult) => void } | null = null;
  /** The last answers nobody waited for yet: a session that cannot ask (over its own rate, taken over, refused) answers inside the call. */
  private earlyResult: { id: number; result: SettledResult } | null = null;
  private earlySeat: { id: number; result: EnteredMessage['result'] } | null = null;

  constructor(o: ClientLinkOptions) {
    const rules = o.stores.rules.get();
    this.accountId = o.identity.accountId;
    this.watches = o.rates?.kind === 'watch';
    this.scheduler = o.scheduler;
    this.stores = o.stores;
    this.census = o.census ?? new ClientCensus();
    this.people = new People(this.accountId);
    this.crews = new Crews({
      me: this.accountId,
      callsignOf: (id) => this.census.callsignOf(id) ?? this.stores.roster.get().find((e) => e.accountId === id)?.callsign ?? null,
      askNames: (ids) => this.driver.enter((s) => s.lookupNames([], ids)),
      show: (crews) => this.stores.crews.set(crews),
    });
    this.handlers = [this.frames.handlers, this.people.handlers, this.viewing.handlers, this.crews.handlers, this.censusHandlers()];
    this.seatSends = new RateWindow(rules.limits.seatRequestsPerSecond, 1000);
    this.client = new ClientSession({ build: o.build, defsHash: o.defsHash, cpuScore: o.cpuScore ?? null, accountId: this.accountId, rules, random: o.random, ...(o.rates ? { rates: o.rates } : {}) });
    this.driver = new ClientDriver({
      session: this.client,
      scheduler: o.scheduler,
      connect: o.connect,
      sign: o.identity.sign,
      onMessage: (m) => this.receive(m),
      onLink: (link) => this.linkChanged(link),
    });
    this.universe = this.makeUniverse();
    this.orders = {
      goals: this.stores.goals,
      upNow: () => (this.welcome === null ? null : this.upNow()),
      plans: this.stores.plans,
      goal: (ask, found) => new Promise((resolve) => this.command((s) => s.goal(ask, found !== undefined), resolve, found)),
      takeBack: (found) => {
        const [cmdId] = [...this.planWaits].find(([, x]) => x === found) ?? [];
        if (cmdId === undefined) return Promise.resolve({ ok: true });
        this.planWaits.delete(cmdId);
        return new Promise((resolve) => this.command((s) => s.goal({ kind: 'takeBack', cmdId }), resolve));
      },
      settle: (settlement, op) => new Promise((resolve) => this.command((s) => s.manage({ kind: 'settlement', settlement, op }), resolve)),
    };
  }

  /** Open the socket: the handshake, then whatever was asked meanwhile. */
  start(): void {
    this.driver.start();
  }

  /** Leave for good: no reconnect, every timer stopped, and whoever waits for an answer is told `reason`. */
  leave(reason = 'The session ended'): void {
    if (this.over !== null) return;
    this.failWaits(reason);
    this.driver.enter((s) => s.leave());
    this.over = reason;
    this.gate = null;
    this.driver.stop();
  }

  /** What to look at; kept, and said again after every welcome. */
  view(view: View): void {
    this.driver.enter((s) => s.view(view));
  }

  /** The page is hidden or back. */
  away(on: boolean): void {
    this.driver.enter((s) => s.away(on));
  }

  setRates(rates: SessionRates): void {
    this.driver.enter((s) => s.setRates(rates));
  }

  /**
   * Put a flight on the link: it is told what was said once, then everything as it comes, and the island of a seat that was
   * taken before is asked for again. The answer takes it off; the link, the seat and the stores stay.
   */
  attach(sink: FlightSink): () => void {
    if (this.sink !== null) throw new Error('This link carries a flight already');
    this.sink = sink;
    for (const m of this.saidOnce()) sink.message(m, null);
    if (this.client.phase === 'online' && this.island !== null) {
      this.seatTurn(
        () => {
          const { island } = this;
          if (island !== null && this.sink === sink) this.driver.enter((s) => s.resync(island.island, island.epoch, island.tick, 'operation'));
        },
        () => undefined,
      );
    }
    return () => {
      if (this.sink !== sink) return;
      this.sink = null;
      this.viewing.release();
    };
  }

  // ------------------------------------------------------------------------------------------ the clock

  /** The directory's up-time now, ms. */
  upNow(): number {
    const est = this.client.clock;
    return this.scheduler.now() + (est ? est.upOffsetMs : this.upOffsetFallback);
  }

  /** The player's clock (their own, else the live one) as the server last stated it: its id, its rate and its tick now; null and 0 before it has. */
  get clock(): { id: string | null; rate: number; tickNow(): number | null } {
    const stated = (this.ownClock ?? this.liveClock)?.clock ?? null;
    if (stated === null) return { id: null, rate: 0, tickNow: () => null };
    return { id: stated.id, rate: inForce(stated, this.upNow()).rate, tickNow: () => tickAt(stated, this.upNow()) };
  }

  /** The vessel the player has a seat in, by the server's answer; null: none. */
  get sitsIn(): string | null {
    const seat = this.seat?.result;
    return seat?.ok === true && seat.craft !== null ? this.vesselOf(seat.craft) : null;
  }

  // -------------------------------------------------------------------------------------- the stream

  private linkChanged(link: LinkState): void {
    // (A socket closed as taken over says it without the message.)
    if (link.state === 'takenOver') this.failWaits(link.reason ?? 'The flight was taken over by another session');
    this.stores.link.set(this.sink ? this.sink.linked(link) : link);
    this.stores.launchQueue.set(this.queueEntry());
  }

  private receive(m: ServerMessage): void {
    if (this.over !== null) return;
    if (this.gate) {
      this.gate.push(m);
      return;
    }
    const blob = this.sink ? blobOf(m) : null;
    if (blob === null || blob.encoding === 'raw') {
      this.take(m, blob?.bytes ?? null);
      return;
    }
    // The gate always opens: whatever becomes of what was packed, the stream behind it is taken in its order.
    const gate: ServerMessage[] = [];
    this.gate = gate;
    const open = (unpacked: Uint8Array | Error): void => {
      if (this.over !== null) return;
      if (this.gate === gate) this.gate = null;
      this.take(m, unpacked);
      for (const x of gate) this.receive(x);
    };
    inflate(blob.bytes)
      .then(open, (e: unknown) => open(e instanceof Error ? e : new Error(String(e))))
      .catch((e: unknown) => this.sink?.broken(e));
  }

  private take(m: ServerMessage, unpacked: Uint8Array | Error | null): void {
    this.note(m);
    if (this.sink) this.sink.message(m, unpacked);
    else if (PASSING.has(m.type)) return;
    this.answer(m);
  }

  /** What the link itself makes of a message, before the flight hears of it. */
  private note(m: ServerMessage): void {
    switch (m.type) {
      case 'welcome':
        this.upOffsetFallback = m.upMs - this.scheduler.now();
        this.welcome = m;
        // (The numbers of the frame table and the slots of the people are the socket's.)
        this.frames.clear();
        this.people.clear();
        this.viewing.clear();
        this.near.clear();
        if (m.resumed !== null) return;
        this.ownClock = null;
        this.liveClock = null;
        this.seat = null;
        this.island = null;
        this.origins.clear();
        this.stores.removedShips.set([]);
        this.stores.movedShips.set([]);
        this.stores.goals.set([]);
        this.stores.plans.set(new Map());
        this.crews.clear();
        this.census.forgetRelevant();
        this.stores.census.set(this.census.get());
        return;
      case 'clock':
        if (m.role === 'own') this.ownClock = m;
        else this.liveClock = m;
        return;
      case 'rules':
        this.seatSends.max = m.rules.limits.seatRequestsPerSecond;
        break;
      case 'islandEnter':
        this.island = { island: m.island, epoch: m.epoch, tick: m.tick };
        // (With every island the server says anew what is near, and never that what it had told before has left.)
        this.near.clear();
        return;
      case 'nearOrigin':
        this.origins.set(m.island, m);
        return;
      case 'nearSet':
        this.nearSaid(m);
        return;
      default:
    }
    if (!this.handlers.some((h) => handOver(h, m))) applyStoreMessage(this.stores, m);
  }

  /** Whoever waits for what a message answers. */
  private answer(m: ServerMessage): void {
    switch (m.type) {
      case 'entered': {
        const wait = this.seatWaits.get(m.reqId);
        this.seatWaits.delete(m.reqId);
        if (this.spawnReq?.reqId === m.reqId) this.spawnReq = null;
        this.stores.launchQueue.set(null);
        if (m.result.ok) this.seat = m;
        if (wait) wait(m.result);
        else this.earlySeat = { id: m.reqId, result: m.result };
        return;
      }
      case 'enterQueued':
        this.stores.launchQueue.set(this.queueEntry());
        return;
      case 'commandResult': {
        const result: SettledResult = m.ok ? { ok: true, ...(m.founded === undefined ? {} : { founded: m.founded }) } : refused(m.reason ?? 'Refused');
        const wait = this.resultWaits.get(m.cmdId);
        this.resultWaits.delete(m.cmdId);
        if (wait) wait(result);
        else this.earlyResult = { id: m.cmdId, result };
        // (What was taken on can still be refused: when its session is over, and when it was asked again over a new line.)
        if (!m.ok) this.found(m.cmdId, null);
        return;
      }
      case 'goals': {
        const { plan } = m;
        if (plan !== null && plan.cmdId !== null) this.found(plan.cmdId, plan.answer);
        return;
      }
      case 'rateLimited':
        // (Requests bunched up on the way can still be dropped: the player is told, nobody waits for an answer that never comes.)
        for (const id of m.ids) {
          const reason = 'The server was asked for too much at once. Try again.';
          this.seatWaits.get(id)?.({ ok: false, reason, instead: null });
          this.resultWaits.get(id)?.(refused(reason));
          this.seatWaits.delete(id);
          this.resultWaits.delete(id);
          if (this.spawnReq?.reqId === id) this.spawnReq = null;
        }
        return;
      case 'takenOver':
        this.failWaits('The flight was taken over by another session');
        return;
      case 'bye':
        this.failWaits('The session ended');
        return;
      default:
    }
  }

  private nearSaid(m: NearSetMessage): void {
    this.nearTick = m.tick;
    for (const e of m.entries) {
      if (e.is === 'gone') this.near.delete(e.id);
      else {
        const known = this.near.get(e.id) ?? { came: null, rest: null };
        this.near.set(e.id, e.is === 'came' ? { ...known, came: e } : { ...known, rest: e });
      }
    }
  }

  /** What the server said once and still holds, in the order a new session is told it. */
  private *saidOnce(): Generator<ServerMessage> {
    if (this.welcome !== null) yield this.welcome;
    if (this.liveClock !== null) yield this.liveClock;
    if (this.ownClock !== null) yield this.ownClock;
    yield* this.origins.values();
    const entries = [...this.near.values()].flatMap((n) => [n.came, n.rest]).filter((e) => e !== null);
    if (entries.length > 0) yield { type: 'nearSet', tick: this.nearTick, entries };
    yield* this.people.said();
    if (this.seat !== null) yield this.seat;
  }

  private censusHandlers(): Handlers {
    const shown = (): void => this.stores.census.set(this.census.get());
    return {
      relevantFull: (m) => {
        this.census.full(m);
        shown();
      },
      relevantDelta: (m) => {
        this.census.delta(m);
        shown();
      },
      nameInfo: (m) => {
        this.census.named(m);
        this.crews.renamed();
      },
    };
  }

  // ------------------------------------------------------------------------------------ the requests

  /** The vessel a craft is part of, as far as anything here says; a craft by itself bears its own id. */
  vesselOf(craftId: string): string {
    const flown = this.sink?.vesselOf(craftId) ?? null;
    if (flown !== null) return flown;
    const own = flyableShips(this.stores).find((x) => x.craftId === craftId);
    if (own) return own.vesselId;
    for (const e of this.stores.census.get().values()) if (e.craftIds.includes(craftId)) return e.vesselId;
    return craftId;
  }

  /** The craft a player means by a vessel: the one they fly, own or share in it, else the one that bears its id. */
  craftOf(vesselId: string): string {
    const own = flyableShips(this.stores).find((x) => x.vesselId === vesselId);
    if (own) return own.craftId;
    const crafts = this.sink?.craftsOf(vesselId) ?? this.stores.census.get().get(vesselId)?.craftIds ?? [];
    return crafts.includes(vesselId) ? vesselId : (crafts[0] ?? vesselId);
  }

  private queueEntry(): LaunchQueueEntry | null {
    const q = this.client.launchQueue;
    if (!q) return null;
    const request = this.spawnReq?.reqId === q.reqId ? this.spawnReq.request : spawnOf(q.request);
    if (request === null) return null;
    const old = this.stores.launchQueue.get();
    if (old && old.position === q.position && old.etaSeconds === q.etaSeconds && old.padClass === q.padClass && (old.reason ?? null) === (q.reason ?? null)) return old;
    return { request, padClass: q.padClass, position: q.position, etaSeconds: q.etaSeconds, reason: q.reason ?? null };
  }

  /** Send a seat request when the gateway's window has room for it: at once, or after the ones before it. */
  private seatTurn(send: () => void, fail: (reason: string) => void, spawn = false): void {
    if (this.over !== null) return fail(this.over);
    if (this.watches) return fail('You are only watching.');
    this.seatTurns.push({ send, fail, spawn });
    if (this.seatTurnTimer === null) this.sendSeatTurns();
  }

  private sendSeatTurns(): void {
    this.seatTurnTimer = null;
    while (this.seatTurns.length > 0) {
      const now = this.scheduler.now();
      const free = this.seatSends.nextFreeAt(now);
      if (free > now) {
        // (A millisecond past it: the gateway counts by its own clock.)
        this.seatTurnTimer = this.scheduler.setTimer(free - now + 1, () => this.sendSeatTurns());
        return;
      }
      this.seatSends.admit(now);
      this.seatTurns.shift()!.send();
    }
  }

  private failWaits(reason: string): void {
    this.scheduler.clearTimer(this.seatTurnTimer);
    this.seatTurnTimer = null;
    for (const turn of this.seatTurns.splice(0)) turn.fail(reason);
    for (const [, resolve] of this.seatWaits) resolve({ ok: false, reason, instead: null });
    this.seatWaits.clear();
    for (const [, resolve] of this.resultWaits) resolve(refused(reason));
    this.resultWaits.clear();
    for (const id of [...this.planWaits.keys()]) this.found(id, null);
    this.spawnReq = null;
    this.stores.launchQueue.set(null);
  }

  private command(ask: (s: ClientSession) => number, resolve: (r: SettledResult) => void, found?: PlanFound): void {
    if (this.over !== null) return resolve(refused(this.over));
    let cmdId = 0;
    this.earlyResult = null;
    this.driver.enter((s) => (cmdId = ask(s)));
    if (this.earlyResult !== null && (this.earlyResult as { id: number }).id === cmdId) return resolve((this.earlyResult as { result: SettledResult }).result);
    if (found) this.planWaits.set(cmdId, found);
    this.resultWaits.set(cmdId, (r) => {
      if (!r.ok) this.planWaits.delete(cmdId);
      resolve(r);
    });
  }

  /** Whoever waits for this way has it, or hears that it will not come. */
  private found(id: number, answer: PlanAnswer | null): void {
    const found = this.planWaits.get(id);
    this.planWaits.delete(id);
    found?.(answer);
  }

  private makeUniverse(): UniverseCommands {
    const enter = (request: EnterRequest, resolve: (r: EnteredMessage['result']) => void): number => {
      let reqId = 0;
      this.sink?.asking();
      this.earlySeat = null;
      this.driver.enter((s) => (reqId = s.enter(request)));
      if (this.earlySeat !== null && (this.earlySeat as { id: number }).id === reqId) resolve((this.earlySeat as { result: EnteredMessage['result'] }).result);
      else this.seatWaits.set(reqId, resolve);
      return reqId;
    };
    const seat = (request: EnterRequest, resolve: (r: SeatResult) => void): number => enter(request, (result) => resolve(seatOf(result, (craft) => this.vesselOf(craft))));
    const manage = (ask: ManageMessage['ask']): Promise<CommandResult> => new Promise((resolve) => this.command((s) => s.manage(ask), resolve));
    return {
      spawn: (request) =>
        new Promise<SeatResult>((resolve) => {
          this.seatTurn(
            () => {
              const reqId = seat(launchOf(request), resolve);
              if (this.seatWaits.has(reqId)) this.spawnReq = { reqId, request, resolve };
            },
            (reason) => resolve({ ok: false, reason, alternative: null }),
            true,
          );
        }),
      cancelSpawn: () => {
        const unsent = this.seatTurns.findIndex((t) => t.spawn);
        if (unsent >= 0) {
          this.seatTurns.splice(unsent, 1)[0]!.fail('The launch request was withdrawn');
          return Promise.resolve({ ok: true });
        }
        const waiting = this.spawnReq;
        if (!waiting) return Promise.resolve(refused('No launch request is waiting'));
        this.spawnReq = null;
        this.seatWaits.delete(waiting.reqId);
        this.seatTurn(
          () => this.driver.enter((s) => s.cancelEnter(waiting.reqId)),
          () => undefined,
        );
        this.stores.launchQueue.set(null);
        waiting.resolve({ ok: false, reason: 'The launch request was withdrawn', alternative: null });
        return Promise.resolve({ ok: true });
      },
      attach: (vesselId) =>
        new Promise<SeatResult>((resolve) => {
          this.seatTurn(
            () => void seat({ kind: 'station', craft: this.craftOf(vesselId) }, resolve),
            (reason) => resolve({ ok: false, reason, alternative: null }),
          );
        }),
      enter: (request) =>
        new Promise((resolve) => {
          this.seatTurn(
            () => void enter(request, resolve),
            (reason) => resolve({ ok: false, reason, instead: null }),
          );
        }),
      detach: () => {
        const answered = new Promise<CommandResult>((resolve) => {
          this.seatTurn(
            () => this.command((s) => s.exit(), resolve),
            (reason) => resolve(refused(reason)),
          );
        });
        return answered.then((answer) => {
          if (answer.ok) {
            this.seat = null;
            this.island = null;
            this.sink?.left();
          }
          return answer;
        });
      },
      subscribe: (change) => this.driver.enter((s) => s.subscribe(change)),
      rename: (craftId, name) => manage({ kind: 'thing', craft: craftId, name }),
      abandon: (craftId) => manage({ kind: 'scrap', craft: craftId }),
      prepare: (request) => manage({ kind: 'prepare', vehicle: request.vehicleId, site: request.site, pad: request.pad === '' ? null : request.pad, name: request.name, access: request.access }),
      crew: (ask) => manage({ kind: 'crew', ...ask }),
      give: (craftId, owner) => manage({ kind: 'thing', craft: craftId, owner }),
      quick: (phrase, toAccountId) => this.driver.enter((s) => s.quick(phrase, toAccountId)),
    };
  }
}

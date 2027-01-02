/**
 * Menu stores: the client stores and universe commands a lobby session publishes before and around a flight
 * (frontend-ux 11), as a recorded fixture for developing and testing the menu with no
 * network. Nothing online exists yet (universe-directory, netcode-client and server-persistence fill the same
 * stores later); every menu screen reads only `ClientStores` and calls only `UniverseCommands`, so the screens
 * built against this fixture run unchanged against the real session.
 *
 * What it states. The lobby list (one public universe), presence and the feed; the pads of every site of the
 * library with their states (`padLoad`: 'free' all free, 'busy' the first pad of each site taken and freeing in
 * turn, 'full' every pad taken so a spawn queues); the rules document of the library (`rulesId`); the account's
 * ships (`ships`, given by the caller: they name vehicles of the library); the link (`setLink`).
 *
 * The launch queue as the contract has it (session.ts, `LaunchQueueEntry`): with every pad of the class taken a
 * spawn's promise stays pending while `launchQueue` holds the entry, whose place moves up one every
 * `queueStepSeconds` of `advance` and whose estimate is `position x queueStepSeconds`; at place 1 the next
 * step seats it. `cancelSpawn` leaves the queue (the store is null and the spawn resolves refused, the reason
 * saying the player left); a link set to 'takenOver' or to 'offline' (lost past the grace) loses the place (the
 * spawn resolves refused); while 'reconnecting' the store keeps the last entry. `ackDelaySeconds` holds the
 * answer of a spawn that does not queue that long (a slow acknowledgement: the transit's holding drift);
 * `refuseNext` refuses the next spawn with an alternative (the transit re-targets). Deterministic: time moves
 * only through `advance`.
 *
 * Protocol 5 (2026-12-01). An estimate that GROWS states why (`LaunchQueueEntry.reason`, a `LaunchDelay`: the
 * live lobby's overstaying pad, or `delayQueue`), and states nothing while it is the timetable's plan. What was
 * removed while the account had no session is `removedShips` (`menuRemovedFixture`). The ships of
 * `menuShipsFixture` carry the expiry the directory states to an owner who is online.
 *
 * Protocol 6 (2026-12-02). What the range MOVED while the account had no session is `movedShips`
 * (`menuMovedFixture`; `ClientStores.movedShips`, the twin of `removedShips`): nothing was removed, the craft
 * named there are ships of `menuShipsFixture`.
 */
import type { CommandResult } from '../contracts/controls';
import type { DefLibrary, SiteId } from '../contracts/defs';
import { DEFAULT_UNIVERSE_RULES, TICKS_PER_SECOND, type AssemblyView, type CensusEntry, type FeedEvent, type LaunchDelay, type LinkState, type LobbySummary, type MovedShip, type PadClass, type PadState, type PresenceSummary, type Prompt, type RemovedShip, type RosterEntry, type ShipRecord, type UniverseRules } from '../contracts/net';
import type { ClientStores, LaunchQueueEntry, SeatResult, SpawnRequest, Store, UniverseCommands } from '../contracts/session';
import { DEFAULT_ACCESS } from '../contracts/things';
import { presentableVehicleIds } from '../access/presentable';
import { padOf, padsOf } from '../defs/sites';

class MenuStore<T> implements Store<T> {
  version = 0;
  private readonly listeners = new Set<() => void>();
  constructor(private value: T) {}
  get(): T {
    return this.value;
  }
  set(value: T): void {
    if (value === this.value) return;
    this.value = value;
    this.version++;
    for (const l of [...this.listeners]) l();
  }
  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

export type MenuPadLoad = 'free' | 'busy' | 'full';

export interface MenuStoresOptions {
  /** Rules document of the library the lobby states (default 'default'; the library's document, else the contract's default). */
  rulesId?: string;
  /** Live tick at the start (default 0). */
  liveTick?: number;
  padLoad?: MenuPadLoad;
  /** The account's ships (My Ships). Default none. */
  ships?: ShipRecord[];
  /** What the universe removed while the account had no session (`ShipsMessage.removed`), as the wire states it: oldest first. Default none. */
  removed?: RemovedShip[];
  /** What the range moved while the account had no session (`ShipsMessage.moved`, protocol 6), as the wire states it: oldest first. Default none. */
  moved?: MovedShip[];
  /** Admission state of the lobby (default 'open'); `queued` with a place and an estimate is the admission queue. */
  admission?: { status: LobbySummary['status']; position: number | null; etaSeconds: number | null };
  /** Seconds of `advance` per step of the launch queue (default 30). */
  queueStepSeconds?: number;
  /** Place a queued spawn starts at (default 3). */
  queueStart?: number;
  /** Seconds a spawn that does not queue waits for its answer (default 0: at the next `advance`). */
  ackDelaySeconds?: number;
  /** The link state at the start (default 'online'). */
  link?: LinkState['state'];
  /**
   * LIVE stores (default false: nothing changes at rest). When true every whole second of `advance` publishes
   * what a live lobby publishes: presence counts that move, a round trip that jitters, pad states restated at the
   * new live tick (the taken pads of 'busy' free and fill in turn), a new feed line every few seconds, and a
   * queue estimate that slips back now and then (it GROWS as well as shrinks). Deterministic, from `advance` only.
   */
  live?: boolean;
}

export interface MenuFixture {
  readonly stores: ClientStores;
  readonly universe: UniverseCommands;
  /** Move the fixture's time on by `seconds` (the queue, the acknowledgement delay, the live tick). */
  advance(seconds: number): void;
  setLink(state: LinkState['state'], reason?: string | null): void;
  setPadLoad(load: MenuPadLoad): void;
  setAdmission(admission: { status: LobbySummary['status']; position: number | null; etaSeconds: number | null }): void;
  /** Refuse the next spawn that is not queued, offering `alternative` (or none). */
  refuseNext(reason: string, alternative: { site: SiteId; pad: string } | null): void;
  /** Seconds the next spawn's answer is held. */
  setAckDelay(seconds: number): void;
  /** The next spawn's promise REJECTS with this message (a transport error, not an answer). */
  rejectNext(message: string): void;
  /** The next rename or abandon answers `{ ok: false, reason }`. */
  failNextCommand(reason: string): void;
  /**
   * The next `cancelSpawn` is NOT taken: it answers `{ ok: false, reason }` and the request goes on waiting as it
   * was (a universe that cannot be asked just now). With `answersOk` it answers `{ ok: true }` and the request
   * STILL goes on waiting: a directory that says a request is withdrawn and seats it all the same (what the
   * shell must survive, never what a directory should do).
   */
  failNextCancel(reason: string, answersOk?: boolean): void;
  /** Turn the live stores on or off (`MenuStoresOptions.live`). */
  setLive(on: boolean): void;
  /**
   * What the universe removed of the account's craft while it had no session (`RemovedShip`; the wire's
   * `ShipsMessage.removed`, protocol 5). It is `stores.removedShips`, the member of `ClientStores` since
   * request shell-menu-8 (2026-12-02): THE SAME STORE OBJECT is also kept here, beside `stores`, for as long
   * as the shell's session type reads its stand-in from there. Settable, as a session sets it from a
   * `ships` message.
   */
  readonly removedShips: Store<readonly RemovedShip[]> & { set(value: readonly RemovedShip[]): void };
  /**
   * What the range moved of the account's craft while it had no session (`MovedShip`; the wire's
   * `ShipsMessage.moved`, protocol 6): THE SAME STORE OBJECT as `stores.movedShips`, the member of
   * `ClientStores` that a screen reads; kept here as well because it is settable, as a session sets it from
   * a `ships` message (a test or a lab states a list with `movedShips.set`). Oldest first.
   */
  readonly movedShips: Store<readonly MovedShip[]> & { set(value: readonly MovedShip[]): void };
  /**
   * THE DIRECTORY'S ESTIMATE GROWS (`LaunchDelay`; lead decision F12 of 2026-12-01): the waiting request's wait
   * is `reason.seconds` longer for `reason.kind`, and the entry states that reason until the queue next moves up,
   * when the estimate is the timetable's plan again. Nothing happens while nothing is queued.
   */
  delayQueue(reason: LaunchDelay): void;
  /**
   * THE HOLD OF A SEAT NOBODY FLEW TO (lead decision of 2026-11-30 on request shell-menu-6): a craft that was
   * seated stands on its pad for `rules.pads.reservationHold` seconds of `advance`, counted from the seat. A
   * session that has flown to it says so with `arrived()`; one that gives the seat up calls `detach`. When the
   * hold ends with neither, the directory rolls the craft back (the pad goes to the next launch) and tells the
   * session: every `onRolledBack` listener is called once with the vessel and the craft's name.
   */
  arrived(): void;
  onRolledBack(listener: (vesselId: string, craftName: string) => void): () => void;
  /** The seat that waits to be flown to, with the seconds of its hold that are left; null when none. */
  readonly heldSeat: { vesselId: string; holdLeft: number } | null;
  /** The spawn requests received, in order (test hook). */
  readonly requests: readonly SpawnRequest[];
  readonly liveTick: number;
}

const OTHER_ACCOUNT = 'menu-account-other';
const OTHER_CALLSIGN = 'VEGA';

const link = (state: LinkState['state'], reason: string | null, extra: Partial<LinkState> = {}): LinkState => ({
  state,
  // A round trip is known only while messages come back.
  rttMs: state === 'online' ? 42 : null,
  inputMarginMs: null,
  graceRemaining: null,
  queuePosition: null,
  queueEtaSeconds: null,
  durableTick: null,
  reason,
  ...extra,
});

export function createMenuFixture(defs: DefLibrary, opts: MenuStoresOptions = {}): MenuFixture {
  const rules: UniverseRules = defs.rules?.[opts.rulesId ?? 'default'] ?? DEFAULT_UNIVERSE_RULES;
  const stepSeconds = opts.queueStepSeconds ?? 30;
  let liveTick = opts.liveTick ?? 0;
  let padLoad: MenuPadLoad = opts.padLoad ?? 'free';
  let admission = opts.admission ?? { status: 'open' as const, position: null, etaSeconds: null };
  let ackDelay = opts.ackDelaySeconds ?? 0;
  let refusal: { reason: string; alternative: { site: SiteId; pad: string } | null } | null = null;
  let rejection: string | null = null;
  let commandFailure: string | null = null;
  let cancelFailure: { reason: string; answersOk: boolean } | null = null;
  let live = opts.live ?? false;
  /** Live stores: the whole seconds published so far, the presence drift and the deterministic noise behind both. */
  let liveSeconds = 0;
  let liveClock = 0;
  let drift = 0;
  let noise = 0x2f6e2b1;
  const rand = (): number => {
    noise = (Math.imul(noise, 1664525) + 1013904223) >>> 0;
    return noise / 0x100000000;
  };
  const requests: SpawnRequest[] = [];
  const sites = Object.values(defs.sites).sort((a, b) => a.id.localeCompare(b.id));

  const padStates = (): PadState[] =>
    sites.flatMap((site) =>
      padsOf(site).map((pad, i): PadState => {
        const cycle = (i + 1) * stepSeconds * 4 * TICKS_PER_SECOND;
        // Live: the first pad of a busy site is taken for one cycle and free for the next, in turn.
        const inCycle = live ? liveTick % (2 * cycle) : 0;
        const taken = padLoad === 'full' || (padLoad === 'busy' && i === 0 && inCycle < cycle);
        const freeIn = live && padLoad === 'busy' ? cycle - inCycle : cycle;
        return {
          siteId: site.id,
          padId: pad.id,
          class: pad.class,
          state: taken ? 'occupied' : 'free',
          accountId: taken ? OTHER_ACCOUNT : null,
          callsign: taken ? OTHER_CALLSIGN : null,
          vesselId: taken ? `menu-vessel-${site.id}-${pad.id}` : null,
          freeAtTick: taken ? liveTick + freeIn : null,
          nextLiveTick: padLoad === 'full' ? null : taken ? liveTick + freeIn : liveTick,
          nextCohortTick: padLoad === 'full' ? null : liveTick + Math.round(rules.time.cohortBucket * TICKS_PER_SECOND),
          range: 'open',
          rangeFromTick: null,
          vehicleId: null,
          access: null,
        };
      }),
    );

  const lobby = (): LobbySummary => ({
    id: 'sol-1',
    name: 'Sol · Public universe 1',
    kind: 'public',
    region: 'us-west',
    rttMs: 42,
    online: 1284 + drift,
    softCap: 5000,
    flying: 312 + Math.round(drift / 3),
    shipsSaved: 9412,
    stations: 17,
    liveTick,
    rulesId: rules.id,
    rulesVersion: rules.version,
    timeModelSummary: 'Shared clock at 1x; warp by agreement, alone or on a private clock',
    status: admission.status,
    position: admission.position,
    etaSeconds: admission.etaSeconds,
    buildCompatible: admission.status !== 'incompatible',
  });
  const summary = (): PresenceSummary => ({ online: 1284 + drift, flying: 312 + Math.round(drift / 3), byBody: Object.fromEntries(Object.keys(defs.bodies).slice(0, 2).map((id, i) => [id, i === 0 ? 288 : 24])), queued: admission.status === 'queued' ? (admission.position ?? 0) : 0 });
  const feed: FeedEvent[] = [
    { id: 'f1', wallMs: 0, tick: 0, kind: 'launch', text: `${OTHER_CALLSIGN} lifted off`, vesselIds: [], callsigns: [OTHER_CALLSIGN], provisional: false },
    { id: 'f2', wallMs: 0, tick: 0, kind: 'orbit', text: 'ORION reached orbit · 412 × 398 km', vesselIds: [], callsigns: ['ORION'], provisional: false },
    { id: 'f3', wallMs: 0, tick: 0, kind: 'docked', text: 'ATLAS-1 and KESTREL docked', vesselIds: [], callsigns: ['ATLAS', 'KESTREL'], provisional: false },
  ];

  /** Whoever waits for a place is told their own by their link. */
  const linkAt = (state: LinkState['state'], reason: string | null = null): LinkState => link(state, reason, state === 'queued' ? { queuePosition: admission.position, queueEtaSeconds: admission.etaSeconds } : {});

  const removedShips = new MenuStore<readonly RemovedShip[]>(opts.removed ?? []);
  const movedShips = new MenuStore<readonly MovedShip[]>(opts.moved ?? []);
  const stores: ClientStores & { [K in keyof ClientStores]-?: MenuStore<ReturnType<NonNullable<ClientStores[K]>['get']>> } = {
    census: new MenuStore<ReadonlyMap<string, CensusEntry>>(new Map<string, CensusEntry>()),
    pads: new MenuStore<readonly PadState[]>(padStates()),
    ships: new MenuStore<readonly ShipRecord[]>(opts.ships ?? []),
    borrowed: new MenuStore<ShipRecord | null>(null),
    removedShips,
    movedShips,
    shipSlots: new MenuStore<number>(opts.ships?.length ?? 0),
    assembly: new MenuStore<AssemblyView | null>(null),
    roster: new MenuStore<readonly RosterEntry[]>([]),
    rules: new MenuStore<UniverseRules>(rules),
    presence: new MenuStore<{ lobbies: readonly LobbySummary[]; summary: PresenceSummary }>({ lobbies: [lobby()], summary: summary() }),
    feed: new MenuStore<readonly FeedEvent[]>(feed),
    prompts: new MenuStore<readonly Prompt[]>([]),
    link: new MenuStore<LinkState>(linkAt(admission.status === 'queued' ? 'queued' : (opts.link ?? 'online'))),
    launchQueue: new MenuStore<LaunchQueueEntry | null>(null),
  };

  /**
   * The request that waits for its answer (queued or held by the acknowledgement delay). `slip` is how far the
   * estimate stands over the timetable's plan, s, and `reason` why it last grew (null while it is the plan).
   */
  let waiting: { request: SpawnRequest; resolve: (r: SeatResult) => void; queued: boolean; position: number; clock: number; ackAt: number; slip: number; reason: LaunchDelay | null } | null = null;
  let time = 0;
  let seq = 0;

  const classOfRequest = (request: SpawnRequest): PadClass => padOf(defs.sites[request.site]!, request.pad).class;
  const finish = (result: SeatResult): void => {
    const w = waiting;
    waiting = null;
    stores.launchQueue.set(null);
    w?.resolve(result);
  };
  /** The seated craft nobody has flown to yet, and the time its hold ends. */
  let held: { vesselId: string; craftName: string; until: number } | null = null;
  const rolledBack = new Set<(vesselId: string, craftName: string) => void>();
  const seat = (request: SpawnRequest): void => {
    seq++;
    const vesselId = `menu-launch-${seq}`;
    held = { vesselId, craftName: request.name, until: time + rules.pads.reservationHold };
    finish({ ok: true, vesselId, clockId: null });
  };
  const publishQueue = (): void => {
    if (!waiting?.queued) return;
    const etaSeconds = waiting.position * stepSeconds - waiting.clock + waiting.slip;
    const now = stores.launchQueue.get();
    // A new entry only when the place, the estimate or its reason moved (the estimate is stated in whole seconds).
    if (now && now.request === waiting.request && now.position === waiting.position && Math.round(now.etaSeconds) === Math.round(etaSeconds) && (now.reason ?? null) === waiting.reason) return;
    stores.launchQueue.set({ request: waiting.request, padClass: classOfRequest(waiting.request), position: waiting.position, etaSeconds, reason: waiting.reason });
  };
  /** The estimate grows by `reason.seconds`, and the entry says why (`LaunchQueueEntry.reason`). */
  const grow = (reason: LaunchDelay): void => {
    if (!waiting?.queued) return;
    waiting.slip += reason.seconds;
    waiting.reason = reason;
    publishQueue();
  };
  const publishLive = (): void => {
    liveSeconds++;
    drift = Math.round(18 * Math.sin(liveSeconds / 7) + (rand() - 0.5) * 6);
    stores.presence.set({ lobbies: [lobby()], summary: summary() });
    stores.pads.set(padStates());
    const l = stores.link.get();
    if (l.state === 'online') stores.link.set({ ...l, rttMs: 38 + Math.round(rand() * 9) });
    if (liveSeconds % 6 === 0) {
      const n = stores.feed.get();
      const who = ['ORION', 'VEGA', 'ATLAS', 'KESTREL', 'TERN'][liveSeconds % 5]!;
      const what = ['lifted off', 'reached orbit', 'staged', 'left the pad', 'is on the pad'][Math.floor(rand() * 5)]!;
      const line: FeedEvent = { id: `live-${liveSeconds}`, wallMs: 0, tick: liveTick, kind: 'launch', text: `${who} ${what}`, vesselIds: [], callsigns: [who], provisional: false };
      stores.feed.set([...n, line].slice(-20));
    }
    // A pad that overstays: the estimate slips back (it grows) and the entry says why; it recovers at the next
    // step of the queue. The craft on the pad is still there; a second slip of the same step is its extended
    // stay; now and then a pad of the class is withdrawn instead.
    if (waiting?.queued && liveSeconds % 4 === 0 && rand() < 0.6) {
      const kind: LaunchDelay['kind'] = rand() < 0.2 ? 'padWithdrawn' : waiting.reason === null ? 'padOccupied' : 'stayExtended';
      grow({ kind, seconds: stepSeconds * 0.4 });
    }
  };
  const ships = (): ShipRecord[] => stores.ships.get().slice();
  const command = (apply: () => string | null): Promise<CommandResult> => {
    if (commandFailure !== null) {
      const reason = commandFailure;
      commandFailure = null;
      return Promise.resolve({ ok: false, reason });
    }
    const problem = apply();
    return Promise.resolve(problem === null ? { ok: true } : { ok: false, reason: problem });
  };

  const universe: UniverseCommands = {
    spawn(request) {
      requests.push(request);
      if (waiting) return Promise.resolve({ ok: false, reason: 'A launch request of this session is already waiting.', alternative: null });
      if (rejection !== null) {
        const message = rejection;
        rejection = null;
        return Promise.reject(new Error(message));
      }
      return new Promise<SeatResult>((resolve) => {
        if (refusal) {
          const r = refusal;
          refusal = null;
          resolve({ ok: false, reason: r.reason, alternative: r.alternative ? { site: r.alternative.site, pad: r.alternative.pad, slot: { kind: 'live' } } : null });
          return;
        }
        const queued = padLoad === 'full' && request.slot.kind === 'live';
        waiting = { request, resolve, queued, position: opts.queueStart ?? 3, clock: 0, ackAt: time + ackDelay, slip: 0, reason: null };
        publishQueue();
      });
    },
    // Cancels ANY pending request of the session, queued or not yet answered (lead decision of the fix round;
    // the wire's `spawnCancel` does the same; request shell-menu-6 asks for the contract's words).
    cancelSpawn(): Promise<CommandResult> {
      if (cancelFailure !== null) {
        const f = cancelFailure;
        cancelFailure = null;
        return Promise.resolve(f.answersOk ? { ok: true } : { ok: false, reason: f.reason });
      }
      if (!waiting) return Promise.resolve({ ok: false, reason: 'No launch request is waiting.' });
      finish({ ok: false, reason: waiting.queued ? 'You left the launch queue.' : 'You withdrew the launch request.', alternative: null });
      return Promise.resolve({ ok: true });
    },
    attach: (vesselId) => Promise.resolve({ ok: true, vesselId, clockId: null }),
    enter: () => Promise.resolve({ ok: false, reason: 'There is nowhere to stand here.', instead: null }),
    // Leaving the seat gives a held pad up at once: nothing is rolled back later.
    detach: () => {
      held = null;
      return Promise.resolve({ ok: true });
    },
    subscribe: () => undefined,
    rename: (craftId, name) =>
      command(() => {
        const clean = name.trim();
        if (clean.length === 0) return 'A ship needs a name.';
        const list = ships();
        const i = list.findIndex((s) => s.craftId === craftId);
        if (i < 0) return 'That ship is not yours any more.';
        list[i] = { ...list[i]!, name: clean };
        stores.ships.set(list);
        return null;
      }),
    prepare: (request) =>
      command(() => {
        const free = padStates().find((p) => p.siteId === request.site && (request.pad === null || p.padId === request.pad) && p.state === 'free');
        return free ? null : 'Every pad of this site is taken';
      }),
    abandon: (craftId) =>
      command(() => {
        const list = ships();
        const i = list.findIndex((s) => s.craftId === craftId);
        if (i < 0) return 'That ship is not yours any more.';
        list.splice(i, 1);
        stores.ships.set(list);
        return null;
      }),
    setAccess: (craftId, access) =>
      command(() => {
        const list = ships();
        const i = list.findIndex((s) => s.craftId === craftId);
        if (i < 0) return 'That ship is not yours any more.';
        list[i] = { ...list[i]!, access };
        stores.ships.set(list);
        return null;
      }),
  };

  return {
    stores,
    universe,
    requests,
    get liveTick() {
      return liveTick;
    },
    advance(seconds) {
      time += seconds;
      liveTick += Math.round(seconds * TICKS_PER_SECOND);
      // A seat nobody flew to inside its hold: the craft is rolled back and the session is told (the hold runs in up-time, link or no link).
      if (held && time >= held.until) {
        const gone = held;
        held = null;
        for (const l of [...rolledBack]) l(gone.vesselId, gone.craftName);
      }
      const linkState = stores.link.get().state;
      if (live && (linkState === 'online' || linkState === 'local')) {
        liveClock += seconds;
        while (liveClock >= 1) {
          liveClock -= 1;
          publishLive();
        }
      }
      if (!waiting) return;
      // Nothing of the directory arrives while the link is down: the store keeps its last entry.
      if (linkState !== 'online' && linkState !== 'local') return;
      if (waiting.queued) {
        waiting.clock += seconds;
        while (waiting && waiting.clock >= stepSeconds) {
          waiting.clock -= stepSeconds;
          // The queue moves up: the estimate is the timetable's plan again, with no reason to state.
          waiting.slip = 0;
          waiting.reason = null;
          if (waiting.position <= 1) seat(waiting.request);
          else waiting.position -= 1;
        }
        publishQueue();
      } else if (time >= waiting.ackAt) seat(waiting.request);
    },
    setLink(state, reason = null) {
      stores.link.set(linkAt(state, reason));
      if (waiting && (state === 'takenOver' || state === 'offline')) {
        finish({ ok: false, reason: state === 'takenOver' ? 'This flight is now flown from another session.' : 'The connection was lost past the reconnect grace.', alternative: null });
      }
    },
    setPadLoad(load) {
      padLoad = load;
      stores.pads.set(padStates());
    },
    setAdmission(a) {
      admission = a;
      stores.presence.set({ lobbies: [lobby()], summary: summary() });
      // The one who waits is not in: the line is the link's own state, and it ends with a place.
      if (a.status === 'queued') stores.link.set(linkAt('queued'));
      else if (stores.link.get().state === 'queued') stores.link.set(linkAt('online'));
    },
    refuseNext(reason, alternative) {
      refusal = { reason, alternative };
    },
    setAckDelay(seconds) {
      ackDelay = seconds;
    },
    rejectNext(message) {
      rejection = message;
    },
    failNextCommand(reason) {
      commandFailure = reason;
    },
    failNextCancel(reason, answersOk = false) {
      cancelFailure = { reason, answersOk };
    },
    setLive(on) {
      live = on;
    },
    removedShips,
    movedShips,
    delayQueue(reason) {
      grow(reason);
    },
    arrived() {
      held = null;
    },
    onRolledBack(listener) {
      rolledBack.add(listener);
      return () => rolledBack.delete(listener);
    },
    get heldSeat() {
      return held ? { vesselId: held.vesselId, holdLeft: Math.max(0, held.until - time) } : null;
    },
  };
}

/**
 * Ships for My Ships, naming the first vehicle of the library: one in orbit, one landed, one flown elsewhere.
 * Their expiry is what the directory states to an owner WHO IS ONLINE, as My Ships' reader always is
 * (src/universe/keep.ts `expiryOf`): no date counts while a session of
 * the owner exists ("Kept while its owner is online"; the retention runs from the session's end), and a craft in
 * flight does not expire at all. tests/unit/fakes/menuStoresProtocol5.test.ts holds the sentences to the directory's.
 */
export function menuShipsFixture(defs: DefLibrary, nowWallMs: number): ShipRecord[] {
  // The ships are of a vehicle the library can show (every part has a visual) when it has one: My Ships resumes them.
  const vehicleId = presentableVehicleIds(defs)[0] ?? Object.keys(defs.vehicles).sort()[0] ?? '';
  const bodies = Object.keys(defs.bodies);
  const home = bodies.includes('earth') ? 'earth' : bodies[0]!;
  const moon = bodies.find((b) => b !== home && defs.bodies[b]!.parent === home) ?? home;
  const day = 86400_000;
  const online = { atWallMs: null, rule: 'craftRetention', reasonText: 'Kept while its owner is online', protectedBy: null };
  // (`liftoffTick`, protocol 7: each of the three has left its pad; the fixture's ticks are all 0, its heads among them.)
  const base = { padUntilTick: null, vehicleId, isAssembly: false, members: [], crew: 3, nodesSaved: 0, flownBy: null, headTick: 0, presence: 'solid' as const, liftoffTick: 0, damaged: null, access: DEFAULT_ACCESS };
  const damaged = { cause: 'collision' as const, wallMs: nowWallMs - 26 * 3600_000 };
  return [
    { ...base, craftId: 'ship-1', vesselId: 'ship-1', name: 'Meridian 3', damaged, situation: 'orbiting', bodyId: home, orbit: { apoapsisAltitude: 412_000, periapsisAltitude: 398_000, inclination: 0.33 }, surface: null, deltaVRemaining: 4210, lastFlownWallMs: nowWallMs - 2 * 3600_000, expiry: online, nodesSaved: 2, sessionState: 'idle' },
    { ...base, craftId: 'ship-2', vesselId: 'ship-2', name: 'Lander A', situation: 'landed', bodyId: moon, orbit: null, surface: { latitude: 0.0118, longitude: 0.4096 }, deltaVRemaining: 1840, lastFlownWallMs: nowWallMs - 13 * day, expiry: online, sessionState: 'idle' },
    { ...base, craftId: 'ship-3', vesselId: 'ship-3', name: 'Kite 2', situation: 'suborbital', bodyId: home, orbit: { apoapsisAltitude: 160_000, periapsisAltitude: -2_100_000, inclination: 0.2 }, surface: null, deltaVRemaining: 120, lastFlownWallMs: nowWallMs - 60_000, expiry: { atWallMs: null, rule: 'attended', reasonText: 'In flight: nothing in flight expires', protectedBy: null }, sessionState: 'flownElsewhere' },
  ];
}

/**
 * What a returning owner is told was removed while the account had no session (`ShipsMessage.removed`), as the
 * wire states it: oldest first. Three craft of the vehicle My Ships can show: a ship whose time ran out, a craft
 * that flew on to its end with nobody at the controls, and a craft left standing on its pad.
 */
export function menuRemovedFixture(defs: DefLibrary, nowWallMs: number): RemovedShip[] {
  const vehicleId = presentableVehicleIds(defs)[0] ?? Object.keys(defs.vehicles).sort()[0] ?? '';
  const day = 86400_000;
  return [
    { craftId: 'gone-1', vesselId: 'gone-1', name: 'Meridian 1', vehicleId, reason: 'expired', removedWallMs: nowWallMs - 9 * day, boardable: true },
    { craftId: 'gone-2', vesselId: 'gone-2', name: 'Kite 1', vehicleId, reason: 'burnedUp', removedWallMs: nowWallMs - 3 * day - 5 * 3600_000, boardable: false },
    { craftId: 'gone-3', vesselId: 'gone-3', name: 'Meridian 2', vehicleId, reason: 'rolledBack', removedWallMs: nowWallMs - 26 * 3600_000, boardable: false },
  ];
}

/**
 * What a returning owner is told the range MOVED while the account had no session (`ShipsMessage.moved`,
 * protocol 6), as the wire states it: oldest first. Two ships of
 * `menuShipsFixture`, each still there (a move removes nothing): the landed one, moved 57 m clear of a craft
 * that came down beside it, and the one in orbit, moved 212 m clear of a craft parked where it stood.
 */
export function menuMovedFixture(defs: DefLibrary, nowWallMs: number): MovedShip[] {
  const vehicleId = presentableVehicleIds(defs)[0] ?? Object.keys(defs.vehicles).sort()[0] ?? '';
  const day = 86400_000;
  return [
    { craftId: 'ship-2', vesselId: 'ship-2', name: 'Lander A', vehicleId, awayFromVesselId: 'menu-vessel-neighbour-1', distance: 57, movedWallMs: nowWallMs - 6 * day },
    { craftId: 'ship-1', vesselId: 'ship-1', name: 'Meridian 3', vehicleId, awayFromVesselId: 'menu-vessel-neighbour-2', distance: 212, movedWallMs: nowWallMs - 31 * 3600_000 },
  ];
}

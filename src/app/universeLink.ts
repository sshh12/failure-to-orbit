/**
 * The page's link to the shared universe: where its server is, which build it runs, who the player is, the public
 * documents the menu shows, and the `NetSession` the player flies in.
 *
 * IT IS HERE BEFORE THE GAME IS: the menu asks for this module beside itself, and of the definitions it knows the hash
 * and the rules alone. The socket (`ClientLink`) opens as soon as there is an account and a server, so a launch pressed
 * at once holds its pad. The session is put on it when the program brings what a flight is made of (`flightReady`).
 *
 * The page has ONE set of stores for its life (its panels subscribe once); sessions come and go behind them: a new
 * one when an account is made or recovered, when another tab gave the account back, when the server came back as
 * another build. The socket is open while the page has an account, in the menu too: My Ships are the server's word.
 *
 * WHAT THE PLAYER IS TOLD is `stores.link` and nothing else: a page without an account is 'online' as soon as the
 * server answers its public documents; with one the state is the session's own. A server that cannot be reached is
 * 'offline' with the reason, and asked again.
 *
 * VERSIONS. The gateway takes a client that names the server's own build and an equal definition library. The build is
 * read from `status.json` before every socket, so a server that was only restarted as a newer build is joined again
 * without a reload. A page whose own definitions, protocol or ground differ is older than the server: it reloads itself
 * once for that server build and ground, and says so plainly if that did not help. A server that comes back may stand on
 * other ground as the same build, so its status is read again after every reconnection. No session is made over other
 * ground than the server's.
 */
import { ClientCensus, ClientLink, COMPUTER_RATES, createNetStores, FEED_LINES, MutableStore, OFFLINE_LINK, PHONE_RATES, WATCH_RATES, type NetStores, type Orders } from '@/client/link';
import type { NetSession } from '@/client/net/netSession';
import { Endpoints, TurnedAway, type HttpFetch } from '@/client/endpoints';
import { Handover, httpIdentityApi, type Arrival, type DeviceIdentity, type IdentityApi, type TicketCookie } from '@/client/identity';
import { otherGround } from '@/client/ground';
import type { PlanningProvider } from '@/client/planning';
import { PublicPoller } from '@/client/poll';
import type { DefLibrary } from '@/core/contracts/defs';
import type { CraftId } from '@/core/contracts/ids';
import { TICKS_PER_SECOND, type FeedEvent, type LinkState, type StatusDocument, type UniverseRules } from '@/core/contracts/net';
import type { ClientStores, FlightSession, SeatResult, Store, Subscriptions, UniverseCommands } from '@/core/contracts/session';
import type { VesselEnvironment } from '@/core/contracts/simInternal';
import { terrainRefusalText, type TerrainProvider } from '@/core/contracts/terrain';
import { flyableShips } from '@/core/crews';
import { decodeDocument, type Scheduler, type Transport } from '@/net';
import type { Vessel } from '@/sim/vessel';
import type { FlightEnd, IdentityHost, WatchedFrom } from '@/shell';
import { CALLSIGN_WORDS, callsignProblem, suggestCallsign } from './callsign';

/** What the link needs of the platform (the browser's: universePlatform.ts; a test's own). */
export interface UniversePlatform {
  fetch: HttpFetch;
  /** The absolute address of the page's endpoint document. */
  endpointsUrl: string;
  openSocket(url: string): Transport;
  scheduler: Scheduler;
  /** A phone or a tablet: a session keeps less in memory and is sent less. */
  small?: boolean;
  random(): number;
  /** False: the browser is on no network. */
  online?(): boolean;
  openIdentity(api: IdentityApi): Promise<DeviceIdentity>;
  /** Where this browser and a page installed from it keep their storage apart: which of the two this is, and the cookie between them. */
  apart?: { installed: boolean; cookie: TicketCookie };
  /** What the tab remembers across its own reload (`sessionStorage`); null where the browser refuses it. */
  tab: Pick<Storage, 'getItem' | 'setItem'> | null;
  reload(): void;
}

export interface UniverseLinkOptions {
  /** The hash of the page's definitions, which must be the server's, and their rules documents. */
  defs: { hash: string; rules: Readonly<Record<string, UniverseRules>> };
  platform: UniversePlatform;
  reportError(message: string): void;
  /** The flight ended for a reason of the link or the server (the menu says it and rises back). */
  onFlightEnd(end: FlightEnd): void;
}

/** What a flight is made of. */
export interface FlightParts {
  defs: DefLibrary;
  terrain: TerrainProvider;
  /** The page's own tiles, and the sets of them a pilot meets first: they must be the server's. */
  ground: { sets: readonly string[]; bakeOf(set: string): Promise<string | null> };
  /** The planning worker of a session (the session disposes it). */
  planner?(): PlanningProvider;
}

/** The ship the player sits in, with the craft of it they have the controls of: as the page flies it, at its tick. */
export interface Aboard {
  vessel: Vessel;
  craft: CraftId;
  env: VesselEnvironment;
  tick: number;
}

/** Where the player is in the shared universe: in the seat of a craft, or (`vesselId` null) where their person is, at a place of this name. */
export interface InUniverse {
  vesselId: string | null;
  name: string;
  /** They only look on, from this. */
  watches?: WatchedFrom;
}

export interface UniverseLink {
  readonly stores: ClientStores;
  readonly universe: UniverseCommands;
  readonly orders: Orders;
  /** Who the player is; null until this browser's key store was read. */
  readonly identity: IdentityHost;
  /** The pilot of the browser this page was installed from, on the way here. */
  readonly arrival: Store<Arrival>;
  /** Ask for that pilot again: whether the account is here now. */
  arrive(): Promise<boolean>;
  /** The program is here: a session flies on the link from now on, and on every one that follows. */
  flightReady(parts: FlightParts): Promise<void>;
  /** The live clock's time now, s since J2000, as the server last stated it: a whole tick, for a session starts at no other time; null before it has. */
  liveUt(): number | null;
  /** The session that flies `vesselId`, once its island is here, it holds the pilot's seat and has the ground to move on; null while it is on its way. A seat that will never be is the flight's end. `vesselId` null: that of a player who has come in, wherever they are, or of one who only looks on. */
  seatedIn(vesselId: string | null): FlightSession | null;
  /** The player is in the universe from now (null: no longer); the link then watches over it. */
  fly(into: InUniverse | null): void;
  /**
   * A frame of the session on its way to the pilot's seat, before it is drawn: a seat taken in a ship the page still
   * holds counts from a tick of its island, which has to be reached. The drawn session is the game's to advance.
   */
  advance(realDt: number): void;
  /** The game shows the page's own scene again: sessions kept only for their last picture are let go. */
  shown(session: FlightSession | null): void;
  /** Take the account back from the tab or device that flies it, or play on after only watching. */
  takeBack(): void;
  /**
   * Only watch from here on, beside whoever plays on this account: nothing is taken from them, and every command is refused. What is
   * shown is up to whoever has the `session` (`NetSession.look`).
   */
  watch(): void;
  /** The page is out of sight, or back: a line that nobody needs is closed after a while, and is there again when the page is. */
  setHidden(hidden: boolean): void;
  /** Null: they have no controls in hand. */
  aboard(): Aboard | null;
  /** The network session itself; null while the page has no account, no server or nothing to fly with yet. */
  readonly session: NetSession | null;
  dispose(): void;
}

/** How long the server is given to answer before 'connecting' becomes 'offline', and how often an unreachable one is asked, ms. */
const PATIENCE_MS = 10_000;
const RETRY_MS = 5_000;
const RELOADED_FOR = 'fto.reloadedFor';

const words = (e: unknown): string => (e instanceof Error ? e.message : String(e));

export function createUniverseLink(o: UniverseLinkOptions): UniverseLink {
  const { platform } = o;
  const { scheduler } = platform;
  const stores: NetStores = createNetStores();
  const census = new ClientCensus();
  stores.link.set({ ...OFFLINE_LINK, state: 'connecting' });

  // The feed is the public ticker and the lines the server says to this pilot, by wall time.
  const publicFeed = new MutableStore<readonly FeedEvent[]>([]);
  const ownFeed = new MutableStore<readonly FeedEvent[]>([]);
  const mergeFeeds = (): void => {
    const own = ownFeed.get().filter((e) => !publicFeed.get().some((p) => p.id === e.id));
    stores.feed.set([...publicFeed.get(), ...own].sort((a, b) => a.wallMs - b.wallMs).slice(-FEED_LINES));
  };
  publicFeed.subscribe(mergeFeeds);
  ownFeed.subscribe(mergeFeeds);

  const endpoints = new Endpoints(platform.endpointsUrl, platform.fetch);
  const poller = new PublicPoller({
    endpoints,
    scheduler,
    random: platform.random,
    stores: { ...stores, feed: publicFeed },
    census,
    decodeCensus: (bytes) => {
      const doc = decodeDocument(bytes);
      return doc.ok ? doc.document : null;
    },
    sessionToken: () => line?.client.session ?? null,
  });

  let disposed = false;
  let flight: (FlightParts & { make: typeof NetSession }) | null = null;
  /** The ground of `flight` has been compared with the server's, and is the same. */
  let grounded = false;
  let device: DeviceIdentity | null = null;
  /** The server does not know this browser's key any more: the player chooses a callsign again. */
  let forgotten = false;
  let status: { doc: StatusDocument; atMs: number } | null = null;
  /** What the server said while this browser's key was not read yet: acted on when it is. */
  let met: { doc: StatusDocument; older: string | null } | null = null;
  let line: ClientLink | null = null;
  let lineStatus: StatusDocument | null = null;
  /** The flight on the line. */
  let net: NetSession | null = null;
  let offLink: (() => void) | null = null;
  /** The session the game draws, and sessions that ended while it did: their last picture stands until another one is drawn. */
  let drawn: FlightSession | null = null;
  const retired: NetSession[] = [];
  let flying: (InUniverse & { token: string | null; checking: boolean }) | null = null;
  /** What a flight that cannot be taken up again was: a ship flies on without its pilot; whoever came to a place, or has got up from their seat since, left none behind. */
  const notBack = (f: InUniverse): Pick<FlightEnd, 'cause' | 'craftName'> => {
    if (f.vesselId === null) return { cause: 'notLetIn', craftName: f.name };
    return net?.onFoot ? { cause: 'notLetIn', craftName: null } : { cause: 'sessionLost', craftName: f.name };
  };
  /** The link was lost since the server's status was last read. */
  let away = false;
  /** The account between a browser and the page installed from it; null where they are one. */
  let handover: Handover | null = null;
  const arrival = new MutableStore<Arrival>('none');
  let carrying: Promise<void> | null = null;
  let carryAgain: ReturnType<Scheduler['setTimer']> | null = null;
  let hidden = false;
  /** The page only watches. */
  let watching = false;
  const wanted: Subscriptions = {};
  let retry: ReturnType<Scheduler['setTimer']> | null = null;
  let patience: ReturnType<Scheduler['setTimer']> | null = null;
  let countdown: ReturnType<Scheduler['setTimer']> | null = null;

  const say = (state: LinkState['state'], reason: string | null = null): void => stores.link.set({ ...OFFLINE_LINK, state, reason });
  const noAnswer = (): string => (platform.online?.() === false ? 'No connection. Trying again.' : 'The game server does not answer. Trying again.');
  const account = (): string | null => (forgotten ? null : (device?.accountId ?? null));

  const readStatus = async (): Promise<StatusDocument> => {
    await endpoints.read();
    const out = await endpoints.request('pub', '/status.json');
    if (!out.ok || out.response.status !== 200) throw (!out.ok && out.last && (await TurnedAway.by(out.last))) || new Error('The game server does not answer.');
    const doc = (await out.response.json()) as StatusDocument;
    if (typeof doc.build !== 'string' || typeof doc.defsHash !== 'string') throw new Error('The game server answered with something else than its status.');
    status = { doc, atMs: scheduler.now() };
    const rules = o.defs.rules[doc.rulesId];
    if (!line && rules) stores.rules.set(rules);
    return doc;
  };

  /** What of the server this page is too old for: its build, or its ground once it has any; null when they fit. */
  const newer = async (doc: StatusDocument): Promise<string | null> => {
    if (doc.defsHash !== o.defs.hash) return doc.build;
    if (!flight) return null;
    const { ground } = flight;
    try {
      const sets = await otherGround(doc.tiles, ground.sets, ground.bakeOf);
      grounded = sets.length === 0;
      return grounded ? null : `${doc.build} on ${sets.map((s) => `${s} ${doc.tiles[s] ?? 'none'}`).join(', ')}`;
    } catch (e) {
      // (A page that cannot read its own ground says so where it needs it.)
      o.reportError(`universe: this page's ground could not be compared with the server's: ${words(e)}`);
      grounded = true;
      return null;
    }
  };
  const readServer = async (): Promise<{ doc: StatusDocument; older: string | null }> => {
    const doc = await readStatus();
    return { doc, older: await newer(doc) };
  };

  /** Ask for the server, now or after a wait; open the socket when there is an account to open it for. */
  const reach = (): void => {
    scheduler.clearTimer(retry);
    retry = null;
    met = null;
    readServer().then(
      (server) => enter(server),
      (e: unknown) => {
        if (disposed || line) return;
        unanswered(e);
      },
    );
  };
  const enter = (server: { doc: StatusDocument; older: string | null }): void => {
    if (disposed || line) return;
    const { doc, older } = server;
    if (older !== null) outdated(older);
    else if (device === null) met = server;
    else if (account() !== null) open(doc);
    else {
      if (doc.state === 'open') say('online');
      else say('maintenance', null);
      again(doc.state === 'open' ? 4 * RETRY_MS : RETRY_MS);
    }
  };
  const again = (ms: number): void => {
    scheduler.clearTimer(retry);
    retry = scheduler.setTimer(ms, reach);
  };

  /** No status came: say why, and ask again (a limit that ends at midnight is not asked every few seconds). */
  const unanswered = (e: unknown): void => {
    const limit = e instanceof TurnedAway ? e : null;
    say('offline', limit?.message ?? noAnswer());
    again(Math.min(12 * RETRY_MS, Math.max(RETRY_MS, 1000 * (limit?.retryAfterS ?? 0))));
  };

  /** This page is older than the server: one reload for that server and the page served now, then the plain word until another page is served. */
  const outdated = (server: string): void => {
    const pair = `${server} with page ${endpoints.current?.build ?? 'unknown'}`;
    let reloaded = true;
    try {
      reloaded = platform.tab === null || platform.tab.getItem(RELOADED_FOR) === pair;
      platform.tab?.setItem(RELOADED_FOR, pair);
    } catch {
      // A browser that remembers nothing would reload for ever: say it instead.
    }
    if (!reloaded) {
      say('incompatible', 'A new version is ready. Loading it.');
      platform.reload();
      return;
    }
    say('incompatible', 'The server runs another version than this page, and a reload did not bring the new one. Try again in a few minutes.');
    again(12 * RETRY_MS);
  };

  const close = (): void => {
    offLink?.();
    offLink = null;
    scheduler.clearTimer(patience);
    patience = null;
    scheduler.clearTimer(countdown);
    countdown = null;
    // (Its last word is for whoever still waits for an answer; the picture of a flight that is drawn stands.)
    line?.leave(stores.link.get().reason ?? undefined);
    line = null;
    lineStatus = null;
    if (net && net === drawn) retired.push(net);
    else net?.dispose();
    net = null;
    away = false;
  };

  const open = (doc: StatusDocument): void => {
    if (!device || disposed) return;
    close();
    const link = new MutableStore<LinkState>(OFFLINE_LINK);
    const opened = new ClientLink({
      scheduler,
      connect: endpoints.connector((url) => platform.openSocket(url), scheduler),
      identity: device.sessionIdentity(),
      build: doc.build,
      defsHash: o.defs.hash,
      random: platform.random,
      rates: watching ? WATCH_RATES : platform.small ? PHONE_RATES : COMPUTER_RATES,
      // (The pads are the public document's: every pad of every site, the same for every viewer.)
      stores: { ...stores, link, feed: ownFeed, pads: new MutableStore(stores.pads.get()) },
      census,
    });
    line = opened;
    lineStatus = doc;
    offLink = link.subscribe(() => heard(link.get()));
    say('connecting');
    patience = scheduler.setTimer(PATIENCE_MS, () => {
      patience = null;
      if (line === opened && stores.link.get().state === 'connecting') say('offline', noAnswer());
    });
    if (hidden) opened.away(true);
    opened.start();
    if (Object.keys(wanted).length > 0) opened.universe.subscribe(wanted);
    board();
  };

  /** Put a flight on the line, once the page has both and stands on the server's ground. */
  const board = (): void => {
    if (!line || net || !flight || !grounded) return;
    const { make, defs, terrain } = flight;
    const planner = flight.planner?.();
    net = new make({ link: line, defs, terrain, small: platform.small ?? false, ...(planner ? { planning: { local: planner, now: () => scheduler.now() } } : {}) });
  };

  /** The line's link state has changed. */
  const heard = (link: LinkState): void => {
    if (!line) return;
    if (link.state === 'incompatible') {
      refused(link);
      return;
    }
    // (A server that never answered stays 'offline' while the session tries again.)
    if (link.state === 'connecting' && patience === null) return;
    if (link.state !== 'connecting') {
      scheduler.clearTimer(patience);
      patience = null;
    }
    stores.link.set(link);
    scheduler.clearTimer(countdown);
    countdown = null;
    if (link.state === 'reconnecting' && link.graceRemaining !== null) count(link, scheduler.now());
    if (link.state === 'takenOver' && flying) {
      const craftName = flying.vesselId === null ? null : notBack(flying).craftName;
      flying = null;
      o.onFlightEnd({ cause: 'takenOver', craftName, reason: null });
    }
    if (link.state === 'reconnecting') away = true;
    if (link.state === 'online') {
      poller.signedIn();
      stillAboard();
      if (away) sameGround();
    }
  };

  /** The link is back: the server behind it may have been given other ground meanwhile. */
  const sameGround = (): void => {
    away = false;
    const on = line;
    readServer().then(
      ({ older }) => {
        if (disposed || older === null || line !== on) return;
        close();
        outdated(older);
      },
      // (Lost again: the next return asks.)
      () => (away = true),
    );
  };

  /** The seconds the seat is still held, counted down while the session says nothing new. */
  const count = (link: LinkState, fromMs: number): void => {
    countdown = scheduler.setTimer(1000, () => {
      countdown = null;
      const left = Math.max(0, link.graceRemaining! - (scheduler.now() - fromMs) / 1000);
      stores.link.set({ ...stores.link.get(), graceRemaining: left });
      if (left > 0) count(link, fromMs);
    });
  };

  const refused = (link: LinkState): void => {
    const reason = line!.client.refusal?.reason ?? null;
    if (reason === 'auth') {
      forgotten = true;
      const was = flying && notBack(flying);
      close();
      if (was) {
        flying = null;
        o.onFlightEnd({ ...was, reason: link.reason });
      }
      o.reportError(`universe: ${link.reason ?? 'the server does not know this account'}`);
      say('online');
      again(4 * RETRY_MS);
      return;
    }
    if (reason === null) {
      // The session could not read what the server sent: the word is its own.
      stores.link.set(link);
      return;
    }
    const was = lineStatus?.build ?? '';
    say('connecting', 'The server was updated.');
    readServer().then(
      ({ doc, older }) => {
        if (disposed || !line) return;
        close();
        // (Only the server changed: its new build is joined. The same build refusing means this page is the old one.)
        if (doc.build !== was && older === null && reason !== 'protocol') open(doc);
        else outdated(older ?? doc.build);
      },
      (e: unknown) => {
        if (disposed || !line) return;
        close();
        unanswered(e);
      },
    );
  };

  /**
   * The link is back while the player flies. The same session goes on with its seat. Another one (the page was away for longer than
   * their seat was held, or the server came back as another build) asks, once, to be where their person was; of a craft that is
   * flown from afar nobody's person is aboard, and its helm is asked for. Whoever ends up somewhere else is told why, and their flight is over.
   */
  const stillAboard = (): void => {
    const f = flying;
    const on = line;
    if (!f || !on || f.checking) return;
    const token = on.client.session;
    if (f.token === null) f.token = token;
    if (f.token === token) return;
    f.token = token;
    f.checking = true;
    const was = notBack(f);
    const lost = (reason: string | null): void => {
      if (flying !== f) return;
      flying = null;
      o.onFlightEnd({ ...was, reason });
    };
    const back = async (): Promise<string | null> => {
      if (f.vesselId !== null && !net?.replica.island?.person(on.accountId)) {
        const r = await on.universe.attach(f.vesselId);
        return r.ok ? null : r.reason;
      }
      const r = await on.universe.enter({ kind: 'last' });
      if (!r.ok) return r.reason;
      // (Whoever came in for a place and no ship is where their person is, wherever that is.)
      if (f.vesselId === null || r.say === null || (r.craft !== null && on.vesselOf(r.craft) === f.vesselId)) return null;
      void on.universe.detach();
      return r.say;
    };
    back().then(
      (why) => {
        f.checking = false;
        if (why !== null) lost(why);
      },
      (e: unknown) => {
        f.checking = false;
        lost(words(e));
      },
    );
  };

  /** Another line: to watch, or to play. */
  const turnTo = (only: boolean): void => {
    watching = only;
    flying = null;
    close();
    say('connecting');
    reach();
  };

  // ------------------------------------------------------------------------------------------- the player

  const adopt = (): void => {
    forgotten = false;
    close();
    say('connecting');
    reach();
    void carry();
  };
  /** The browser's ticket is kept good, or the installed page asks for its pilot: at the start, and whenever the page is looked at. */
  const carry = (): Promise<void> => (carrying ??= carryOn().finally(() => (carrying = null)));
  const carryOn = async (): Promise<void> => {
    scheduler.clearTimer(carryAgain);
    carryAgain = null;
    if (!handover || !device || hidden || disposed) return;
    const stranger = device.accountId === null;
    const again = await handover.look();
    if (disposed) return;
    arrival.set(handover.arrival);
    if (stranger && device.accountId !== null && platform.apart?.installed) adopt();
    if (again !== null) carryAgain = scheduler.setTimer(again, () => void carry());
  };
  const noDevice = (): never => {
    throw new Error('This browser gives the game no place to keep its key');
  };
  const identity: IdentityHost = {
    callsign: () => (account() !== null ? device!.callsign() : null),
    check: (name) => {
      const problem = callsignProblem(name);
      return Promise.resolve(problem === null ? { status: 'available' } : { status: 'invalid', reason: problem });
    },
    generate: () => suggestCallsign(platform.random),
    rule: () => CALLSIGN_WORDS,
    async create(name) {
      const d = device ?? noDevice();
      // (Whoever is quicker than the pilot on the way here goes on as that pilot.)
      if (arrival.get() === 'asking') await carry();
      if (account() !== null) return;
      if (forgotten) await d.forget();
      const r = await d.create(name.trim().toUpperCase());
      if (!r.ok) throw new Error(r.reason);
      adopt();
    },
    async recover(code) {
      const r = await (device ?? noDevice()).recover(code);
      if (r.ok) adopt();
      return r;
    },
    renewRecoveryCode: () => (device ?? noDevice()).renewRecoveryCode(),
  };

  platform.openIdentity(httpIdentityApi(endpoints)).then(
    (d) => {
      device = d;
      const server = met;
      met = null;
      if (disposed) {
        d.close();
        return;
      }
      if (server) enter(server);
      if (platform.apart) {
        handover = new Handover({ device: d, ...platform.apart });
        if (platform.apart.installed && d.accountId === null) arrival.set('asking');
        void carry();
      }
    },
    (e: unknown) => o.reportError(`identity: ${words(e)}`),
  );

  // ----------------------------------------------------------------------------------------- the commands

  const live = (): ClientLink => {
    if (!line) throw new Error(stores.link.get().reason ?? 'The universe cannot be reached now');
    return line;
  };
  /** One seat at a time: a craft the account still sits in (this page's before a reload, a pad nobody flew from) is left first. */
  const vacated = async (s: ClientLink, next: string | null): Promise<void> => {
    const sits = flyableShips(stores).find((x) => x.sessionState === 'flownHere')?.vesselId ?? (net === null ? s.sitsIn : net.seated ? net.activeVesselId : null);
    if (sits !== null && sits !== next) await s.universe.detach();
  };
  const seat = async (next: string | null, ask: (s: ClientLink) => Promise<SeatResult>): Promise<SeatResult> => {
    const s = live();
    await vacated(s, next);
    return ask(s);
  };
  const universe: UniverseCommands = {
    spawn: (request) => seat(null, (s) => s.universe.spawn(request)),
    cancelSpawn: async () => live().universe.cancelSpawn(),
    attach: (vesselId, clockId) => seat(vesselId, (s) => s.universe.attach(vesselId, clockId)),
    enter: async (request) => {
      const s = live();
      await vacated(s, request.kind === 'station' ? s.vesselOf(request.craft) : null);
      return s.universe.enter(request);
    },
    detach: async () => live().universe.detach(),
    subscribe(change) {
      const { censusBodies, padSites: _pads, ...rest } = change;
      if (censusBodies) poller.setMap(censusBodies);
      Object.assign(wanted, rest);
      if (Object.keys(rest).length > 0) line?.universe.subscribe(rest);
    },
    rename: async (craftId, name) => live().universe.rename(craftId, name),
    abandon: async (craftId) => live().universe.abandon(craftId),
    prepare: async (request) => live().universe.prepare(request),
    crew: async (ask) => live().universe.crew(ask),
    give: async (craftId, owner) => live().universe.give(craftId, owner),
    quick: (phrase, toAccountId) => line?.universe.quick(phrase, toAccountId),
  };
  const orders: Orders = {
    goals: stores.goals,
    plans: stores.plans,
    upNow: () => line?.orders.upNow() ?? null,
    goal: async (ask, found) => live().orders.goal(ask, found),
    takeBack: async (found) => live().orders.takeBack(found),
    settle: async (settlement, op) => live().orders.settle(settlement, op),
  };

  poller.start();
  reach();

  return {
    stores,
    universe,
    orders,
    identity,
    arrival,
    async arrive() {
      await carry();
      return account() !== null;
    },
    get session() {
      return net;
    },
    aboard() {
      if (net?.seatState.kind !== 'seated') return null;
      const { island } = net;
      const seat = island.seatOf(net.link.accountId);
      const vessel = seat && island.member(seat.vesselId)?.vessel;
      const env = seat && island.environmentOf(seat.vesselId);
      return vessel && env && seat.craftId !== null && seat.profile !== null ? { vessel, craft: seat.craftId, env, tick: island.tick } : null;
    },
    async flightReady(parts) {
      const { NetSession: make } = await import('@/client/net/netSession');
      flight = { ...parts, make };
      grounded = false;
      // (A server that has not answered yet is compared with this ground when it does.)
      if (disposed || !status) return;
      const older = await newer(status.doc);
      if (disposed) return;
      if (older === null) board();
      else {
        close();
        outdated(older);
      }
    },
    liveUt() {
      if (!status) return null;
      const since = status.doc.state === 'open' ? (scheduler.now() - status.atMs) / 1000 : 0;
      // (Whole, whatever the document says: no session starts between two ticks.)
      return Math.round(status.doc.liveTick + since * TICKS_PER_SECOND) / TICKS_PER_SECOND;
    },
    seatedIn(vesselId) {
      if (!net) return null;
      // (Whoever only looks on waits for nothing but the first picture.)
      if (watching) return net.tick > 0 ? net : null;
      const s = net.seatState;
      if (vesselId === null ? s.kind === 'onFoot' || s.kind === 'seated' : s.kind === 'seated' && s.vesselId === vesselId) {
        // (Its first picture asks for the height under the craft: after a reload nothing of the body is in memory yet.)
        if (net === drawn || net.mayMove()) return net;
        const refusal = net.terrainRefusal();
        if (refusal && flying) {
          const { name } = flying;
          flying = null;
          o.onFlightEnd({ cause: vesselId === null ? 'notLetIn' : 'resumeRefused', craftName: name, reason: terrainRefusalText(refusal) });
        }
        return null;
      }
      if (vesselId !== null && (s.kind === 'refused' || s.kind === 'gone') && s.vesselId === vesselId && flying && net !== drawn) {
        const { name } = flying;
        flying = null;
        o.onFlightEnd({ cause: 'resumeRefused', craftName: name, reason: s.kind === 'gone' ? net.peek().mission.failureReason : 'The craft is no longer there to sit in.' });
      }
      return null;
    },
    advance(realDt) {
      if ((flying || watching) && net && net !== drawn) net.advance(realDt);
    },
    fly(craft) {
      flying = craft === null ? null : { ...craft, token: line?.client.session ?? null, checking: false };
    },
    shown(session) {
      drawn = session;
      for (const old of retired.splice(0)) {
        if (old === session) retired.push(old);
        else old.dispose();
      }
    },
    takeBack() {
      if (stores.link.get().state !== 'takenOver' && !watching) return;
      turnTo(false);
    },
    watch() {
      if (!watching) turnTo(true);
    },
    setHidden(on) {
      hidden = on;
      if (net) net.away(on);
      else line?.away(on);
      poller.setHidden(on);
      // (What is still under way was asked before the page was looked away from, perhaps hours ago: it is asked anew after it.)
      if (!on) void (carrying ? carrying.then(carry) : carry());
    },
    dispose() {
      disposed = true;
      scheduler.clearTimer(retry);
      scheduler.clearTimer(carryAgain);
      poller.stop();
      drawn = null;
      close();
      for (const old of retired.splice(0)) old.dispose();
      device?.close();
    },
  };
}

/** The shared universe of a page that has no game server (the dev server's page alone): its stores say so and its commands are refused. */
export function noUniverse(): { stores: ClientStores; universe: UniverseCommands } {
  const reason = 'This page has no game server.';
  const stores = createNetStores();
  stores.link.set({ ...OFFLINE_LINK, reason });
  const no = (): Promise<never> => Promise.reject(new Error(reason));
  return { stores, universe: { spawn: no, cancelSpawn: no, attach: no, enter: no, detach: no, subscribe: () => undefined, rename: no, abandon: no, prepare: no, crew: no, give: no, quick: () => undefined } };
}

/**
 * THE SHELL'S SESSION BEFORE THE SESSION EXISTS.
 *
 * The title must be on the page from the program, the definitions and the type alone (the cold start: 25 MB and
 * 8 s), and the page's local universe cannot be made that early: it needs the height
 * authority, whose pinned pyramid is the largest read of the boot. The shell is made of `{ stores, universe }`
 * (`ShellSession`), so this module gives it those two BEFORE the session: stores that hold what an empty local
 * universe states (no craft, no pad stated yet, nobody else, the rules document a `LocalSession` runs under, the
 * link 'local') and follow the session's own stores from the moment it is handed in (`follow`), each listener
 * told once then; and universe commands that are the session's from then on.
 *
 * Before `follow` a command waits: it is given to the session when it is there. The title's key is offered long before,
 * and a player who is quick is not told no. A LAUNCH also waits for what the page needs before one (`beforeLaunch`: the
 * ground). While it waits here the session has not heard of it, so it is withdrawn here: at once, and for good.
 *
 * Nothing here simulates: there is no craft, no clock and no pad logic. It is the page's wiring between the
 * shell's creation and the session's.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import { DEFAULT_UNIVERSE_RULES, type LinkState, type UniverseRules } from '@/core/contracts/net';
import type { ClientStores, SeatResult, Store, UniverseCommands } from '@/core/contracts/session';

/** A store that holds `initial` until `follow(real)`, then is `real` to its readers; its listeners stay. */
export interface FollowingStore<T> extends Store<T> {
  follow(real: Store<T>): void;
}

export function followingStore<T>(initial: T): FollowingStore<T> {
  let real: Store<T> | null = null;
  let own = 0;
  /** The real store's version when it was taken: this store's version goes on from its own count. */
  let base = 0;
  const listeners = new Set<() => void>();
  const tell = (): void => {
    for (const l of [...listeners]) l();
  };
  return {
    get: () => (real ? real.get() : initial),
    get version() {
      return real ? own + (real.version - base) : own;
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    follow(store) {
      if (real) throw new Error('followingStore: it follows a store already');
      real = store;
      base = store.version;
      // The value changed under every reader (the empty universe's for the session's): one more version, one call.
      own++;
      store.subscribe(tell);
      tell();
    },
  };
}

/** The rules document a `LocalSession` runs under (src/session/local.ts takes the same one). */
export function localRules(defs: Pick<DefLibrary, 'rules'>): UniverseRules {
  return defs.rules?.['local'] ?? DEFAULT_UNIVERSE_RULES;
}

export interface PendingSession {
  readonly stores: ClientStores;
  readonly universe: UniverseCommands;
  /** True once the session was handed in. */
  readonly following: boolean;
  /** The session exists: the stores are its stores and the commands its commands from here; a launch reaches it behind `beforeLaunch`. */
  follow(session: { stores: ClientStores; universe: UniverseCommands }, beforeLaunch?: () => Promise<void>): void;
}

export function createPendingSession(defs: Pick<DefLibrary, 'rules'>): PendingSession {
  const stores = {
    census: followingStore<ReturnType<ClientStores['census']['get']>>(new Map()),
    pads: followingStore<ReturnType<ClientStores['pads']['get']>>([]),
    ships: followingStore<ReturnType<ClientStores['ships']['get']>>([]),
    removedShips: followingStore<ReturnType<NonNullable<ClientStores['removedShips']>['get']>>([]),
    movedShips: followingStore<ReturnType<NonNullable<ClientStores['movedShips']>['get']>>([]),
    sharedShips: followingStore<ReturnType<NonNullable<ClientStores['sharedShips']>['get']>>([]),
    shipSlots: followingStore<number>(0),
    crews: followingStore<ReturnType<NonNullable<ClientStores['crews']>['get']>>(null),
    assembly: followingStore<ReturnType<ClientStores['assembly']['get']>>(null),
    roster: followingStore<ReturnType<ClientStores['roster']['get']>>([]),
    rules: followingStore<UniverseRules>(localRules(defs)),
    presence: followingStore<ReturnType<ClientStores['presence']['get']>>({ lobbies: [], summary: { online: 0, flying: 0, byBody: {}, queued: 0 } }),
    feed: followingStore<ReturnType<ClientStores['feed']['get']>>([]),
    prompts: followingStore<ReturnType<ClientStores['prompts']['get']>>([]),
    link: followingStore<LinkState>({ state: 'local', rttMs: null, inputMarginMs: null, graceRemaining: null, queuePosition: null, queueEtaSeconds: null, durableTick: null, reason: null }),
    launchQueue: followingStore<ReturnType<ClientStores['launchQueue']['get']>>(null),
  };
  let real: UniverseCommands | null = null;
  let made: (session: UniverseCommands) => void = () => undefined;
  const session = new Promise<UniverseCommands>((resolve) => (made = resolve));
  let before: (() => Promise<void>) | null = null;
  /** The launch the session has not heard of yet: how it is answered. */
  let launch: ((answer: SeatResult) => void) | null = null;
  const no = (reason: string): SeatResult => ({ ok: false, reason, alternative: null });
  const universe: UniverseCommands = {
    spawn: (request) =>
      new Promise((resolve, reject) => {
        if (launch) return resolve(no('A launch request of this session is being answered'));
        launch = resolve;
        const go = (s: UniverseCommands): void => {
          if (launch !== resolve) return;
          launch = null;
          s.spawn(request).then(resolve, reject);
        };
        session
          .then((s) => (before && launch === resolve ? before().then(() => go(s)) : go(s)))
          .catch((e: unknown) => {
            if (launch === resolve) launch = null;
            reject(e as Error);
          });
      }),
    cancelSpawn: () => {
      if (!launch) return session.then((s) => s.cancelSpawn());
      launch(no('The launch request was withdrawn by the player'));
      launch = null;
      return Promise.resolve({ ok: true });
    },
    attach: (vesselId, clockId) => session.then((s) => s.attach(vesselId, clockId)),
    enter: (request) => session.then((s) => s.enter(request)),
    detach: () => session.then((s) => s.detach()),
    subscribe: (change) => void session.then((s) => s.subscribe(change)),
    rename: (craftId, name) => session.then((s) => s.rename(craftId, name)),
    abandon: (craftId) => session.then((s) => s.abandon(craftId)),
    prepare: (request) => session.then((s) => s.prepare(request)),
    crew: (ask) => session.then((s) => s.crew(ask)),
    give: (craftId, owner) => session.then((s) => s.give(craftId, owner)),
    quick: (phrase, toAccountId) => real?.quick(phrase, toAccountId),
  };
  return {
    stores,
    universe,
    get following() {
      return real !== null;
    },
    follow(session, beforeLaunch) {
      if (real) throw new Error('pendingSession: a session was handed in already');
      before = beforeLaunch ?? null;
      real = session.universe;
      made(real);
      const from = session.stores as unknown as Record<string, Store<unknown> | undefined>;
      for (const [name, store] of Object.entries(stores) as [string, FollowingStore<unknown>][]) {
        const source = from[name];
        // (`removedShips` and `movedShips` are optional members: a session that states none leaves the empty list.)
        if (source) store.follow(source);
      }
    },
  };
}

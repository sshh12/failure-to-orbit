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
 * Before `follow`: a subscription change is kept and made when the session is there (the shell names the pad
 * sites it shows at its creation); every other command is refused with the reason. The title's key is not
 * offered before the scene is final, long after `follow`, so no command of a player reaches the refusal.
 *
 * Nothing here simulates: there is no craft, no clock and no pad logic. It is the page's wiring between the
 * shell's creation and the session's.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import { DEFAULT_UNIVERSE_RULES, type LinkState, type UniverseRules } from '@/core/contracts/net';
import type { ClientStores, Store, Subscriptions, UniverseCommands } from '@/core/contracts/session';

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
export function localRules(defs: DefLibrary): UniverseRules {
  return defs.rules?.['local'] ?? DEFAULT_UNIVERSE_RULES;
}

export interface PendingSession {
  readonly stores: ClientStores;
  readonly universe: UniverseCommands;
  /** True once the session was handed in. */
  readonly following: boolean;
  /** The session exists: the stores are its stores and the commands its commands from here. */
  follow(session: { stores: ClientStores; universe: UniverseCommands }): void;
}

export function createPendingSession(defs: DefLibrary): PendingSession {
  const stores = {
    census: followingStore<ReturnType<ClientStores['census']['get']>>(new Map()),
    pads: followingStore<ReturnType<ClientStores['pads']['get']>>([]),
    ships: followingStore<ReturnType<ClientStores['ships']['get']>>([]),
    removedShips: followingStore<ReturnType<NonNullable<ClientStores['removedShips']>['get']>>([]),
    movedShips: followingStore<ReturnType<NonNullable<ClientStores['movedShips']>['get']>>([]),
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
  const subscriptions: Subscriptions[] = [];
  const refused = (what: string): Promise<never> => Promise.reject(new Error(`${what}: the universe of this page is still being made`));
  const universe: UniverseCommands = {
    spawn: (request) => (real ? real.spawn(request) : refused('launch')),
    cancelSpawn: () => (real ? real.cancelSpawn() : refused('withdraw a launch')),
    attach: (vesselId, clockId) => (real ? real.attach(vesselId, clockId) : refused('resume')),
    detach: () => (real ? real.detach() : refused('leave')),
    subscribe(change) {
      if (real) real.subscribe(change);
      else subscriptions.push(change);
    },
    rename: (craftId, name) => (real ? real.rename(craftId, name) : refused('rename')),
    abandon: (craftId) => (real ? real.abandon(craftId) : refused('abandon')),
    prepare: (request) => (real ? real.prepare(request) : refused('stand a vehicle ready')),
    quick: (phrase, toAccountId) => real?.quick(phrase, toAccountId),
  };
  return {
    stores,
    universe,
    get following() {
      return real !== null;
    },
    follow(session) {
      if (real) throw new Error('pendingSession: a session was handed in already');
      real = session.universe;
      for (const change of subscriptions.splice(0)) real.subscribe(change);
      const from = session.stores as unknown as Record<string, Store<unknown> | undefined>;
      for (const [name, store] of Object.entries(stores) as [string, FollowingStore<unknown>][]) {
        const source = from[name];
        // (`removedShips` and `movedShips` are optional members: a session that states none leaves the empty list.)
        if (source) store.follow(source);
      }
    },
  };
}

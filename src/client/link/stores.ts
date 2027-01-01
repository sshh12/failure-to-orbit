/**
 * The client stores of a `NetSession` (`ClientStores` of session.ts): what
 * the DOM panels, the map and the menu read, filled from the socket's messages (and, for the census and the
 * presence, from the public documents: the poller of src/client/poll).
 *
 * A store's `get()` returns the same object until it changes; `version` counts the changes.
 */
import { DEFAULT_UNIVERSE_RULES, type AssemblyView, type CensusEntry, type FeedEvent, type LinkState, type LobbySummary, type MovedShip, type PadState, type PresenceSummary, type Prompt, type RemovedShip, type RosterEntry, type SharedShip, type ShipRecord, type UniverseRules } from '@/core/contracts/net';
import type { GoalId } from '@/core/contracts/ids';
import type { FlightPlan, GoalRecord } from '@/core/contracts/plan';
import type { ServerMessage } from '@/core/contracts/wire';
import type { ClientStores, CrewsState, LaunchQueueEntry, Store } from '@/core/contracts/session';

export class MutableStore<T> implements Store<T> {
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
    return () => void this.listeners.delete(listener);
  }
}

/** Feed lines a session keeps (newest last). */
export const FEED_LINES = 200;

const NO_PRESENCE: PresenceSummary = { online: 0, flying: 0, byBody: {}, queued: 0 };

export interface NetStores extends ClientStores {
  census: MutableStore<ReadonlyMap<string, CensusEntry>>;
  pads: MutableStore<readonly PadState[]>;
  ships: MutableStore<readonly ShipRecord[]>;
  removedShips: MutableStore<readonly RemovedShip[]>;
  movedShips: MutableStore<readonly MovedShip[]>;
  sharedShips: MutableStore<readonly SharedShip[]>;
  shipSlots: MutableStore<number>;
  crews: MutableStore<CrewsState | null>;
  assembly: MutableStore<AssemblyView | null>;
  roster: MutableStore<readonly RosterEntry[]>;
  rules: MutableStore<UniverseRules>;
  presence: MutableStore<{ lobbies: readonly LobbySummary[]; summary: PresenceSummary }>;
  feed: MutableStore<readonly FeedEvent[]>;
  prompts: MutableStore<readonly Prompt[]>;
  link: MutableStore<LinkState>;
  launchQueue: MutableStore<LaunchQueueEntry | null>;
  goals: MutableStore<readonly GoalRecord[]>;
  plans: MutableStore<ReadonlyMap<GoalId, FlightPlan>>;
}

export const OFFLINE_LINK: LinkState = { state: 'offline', rttMs: null, inputMarginMs: null, graceRemaining: null, queuePosition: null, queueEtaSeconds: null, durableTick: null, reason: null };

export function createNetStores(rules: UniverseRules = DEFAULT_UNIVERSE_RULES, presence: PresenceSummary = NO_PRESENCE): NetStores {
  return {
    census: new MutableStore<ReadonlyMap<string, CensusEntry>>(new Map()),
    pads: new MutableStore<readonly PadState[]>([]),
    ships: new MutableStore<readonly ShipRecord[]>([]),
    removedShips: new MutableStore<readonly RemovedShip[]>([]),
    movedShips: new MutableStore<readonly MovedShip[]>([]),
    sharedShips: new MutableStore<readonly SharedShip[]>([]),
    shipSlots: new MutableStore<number>(0),
    crews: new MutableStore<CrewsState | null>(null),
    assembly: new MutableStore<AssemblyView | null>(null),
    roster: new MutableStore<readonly RosterEntry[]>([]),
    rules: new MutableStore<UniverseRules>(rules),
    presence: new MutableStore<{ lobbies: readonly LobbySummary[]; summary: PresenceSummary }>({ lobbies: [], summary: presence }),
    feed: new MutableStore<readonly FeedEvent[]>([]),
    prompts: new MutableStore<readonly Prompt[]>([]),
    link: new MutableStore<LinkState>(OFFLINE_LINK),
    launchQueue: new MutableStore<LaunchQueueEntry | null>(null),
    goals: new MutableStore<readonly GoalRecord[]>([]),
    plans: new MutableStore<ReadonlyMap<GoalId, FlightPlan>>(new Map()),
  };
}

/**
 * A view-model message of the socket into its store. Returns true when the message was one of them. `ships`:
 * `removed` and `moved` are told in the first `ships` of a session and until it ends; a message without one
 * keeps what the store has.
 */
export function applyStoreMessage(stores: NetStores, m: ServerMessage): boolean {
  switch (m.type) {
    case 'pads':
      stores.pads.set(m.pads);
      return true;
    case 'ships':
      stores.ships.set(m.ships);
      stores.sharedShips.set(m.shared ?? []);
      stores.shipSlots.set(m.slots);
      if (m.removed) stores.removedShips.set(m.removed);
      if (m.moved) stores.movedShips.set(m.moved);
      return true;
    case 'assembly':
      stores.assembly.set(m.view);
      return true;
    case 'roster':
      stores.roster.set(m.entries);
      return true;
    case 'prompts':
      stores.prompts.set(m.prompts);
      return true;
    case 'feed': {
      const all = [...stores.feed.get(), ...m.events];
      stores.feed.set(all.length > FEED_LINES ? all.slice(all.length - FEED_LINES) : all);
      return true;
    }
    case 'rules':
      stores.rules.set(m.rules);
      return true;
    case 'goals':
      stores.goals.set(m.goals);
      if (m.plan !== null && m.plan.goal !== null && m.plan.answer.ok) {
        const { goal, answer } = m.plan;
        stores.plans.set(new Map([...stores.plans.get(), [goal, answer.plan] as const].filter(([id]) => m.goals.some((g) => g.id === id))));
      }
      return true;
    default:
      return false;
  }
}

/**
 * The client stores of a `LocalSession` (src/core/contracts/session.ts `ClientStores`):
 * what the menu, the map and the HUD read, filled from the in-process directory. A store is LAZY: the
 * session says that what it shows may have changed (`invalidate`), and the value is made again when somebody
 * asks for it, so a headless flight that reads no store pays a flag per change and nothing else. Listeners
 * are told at the session's safe points (`flush`: after a step, an advance or a command, never in the middle
 * of the directory's own work).
 *
 * Every value is JSON-shaped (the types of net.ts): no tick is Infinity or NaN; "no such tick" is null.
 */
import type { PadState } from '@/core/contracts/net';
import type { Store } from '@/core/contracts/session';

// ONE SOURCE OF TRUTH: a census entry, an expiry view, a ship record, the assembly view and a feed line are assembled
// in src/universe/messages.ts, by the functions the host's messages for a socket are made with; a local store shows
// what a client would be sent.
export { assemblyOf, censusEntryOf, expiryViewOf, expiryWallMs, feedEventOf, shipRecordOf, type ShipFacts } from '@/universe/v21/messages';

export class SessionStore<T> implements Store<T> {
  version = 0;
  private value: T | undefined;
  private stale = true;
  private told = 0;
  private readonly listeners = new Set<() => void>();

  constructor(private readonly make: () => T) {}

  get(): T {
    if (this.stale) {
      this.value = this.make();
      this.stale = false;
    }
    return this.value as T;
  }

  /** What the store shows may have changed: a new version; the value is made again at the next `get`. */
  invalidate(): void {
    this.stale = true;
    this.version++;
  }

  /** Tell the listeners of every change since the last call (the session's safe point). */
  flush(): void {
    if (this.told === this.version) return;
    this.told = this.version;
    for (const l of [...this.listeners]) l();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }
}

/** A pad of a practice universe: free unless one of the session's own craft stands on it (Practice has its own pads: no timetable, no slots, no queue). */
export function practicePad(base: PadState, liveTick: number, occupant: { vesselId: string; accountId: string; callsign: string; flown: boolean } | null): PadState {
  if (base.state === 'closed') return { ...base, nextCohortTick: null };
  if (!occupant) return { ...base, state: 'free', accountId: null, callsign: null, vesselId: null, freeAtTick: null, nextLiveTick: liveTick, nextCohortTick: null };
  // Its own craft stands there: 'reserved' until the session has flown to it, 'occupied' after; no tick says when it leaves.
  return { ...base, state: occupant.flown ? 'occupied' : 'reserved', accountId: occupant.accountId, callsign: occupant.callsign, vesselId: occupant.vesselId, freeAtTick: null, nextLiveTick: null, nextCohortTick: null };
}

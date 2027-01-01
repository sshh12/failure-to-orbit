/**
 * WHO IS NEAR ON FOOT OR IN A SEAT, as the server tells it, and its word on the player's own body. Who they are and which seat they took is
 * said once, and where they are seldom while they rest: it is kept here for a flight that is put on the link later (`said`).
 */
import type { PeopleMessage, PersonKeyMessage, PersonOpMessage, PersonsMessage, ServerMessage } from '@/core/contracts/wire';
import type { Handlers } from './handlers';

export type PersonEntry = PersonsMessage['entries'][number];
export type PersonSample = PeopleMessage['samples'][number] & { tick: number; presence: number };

export class People {
  private readonly slots = new Map<number, PersonEntry>();
  private readonly newest = new Map<number, PersonSample>();
  /** The seat somebody was told to take, until they are told to leave it: a sample says that they sit, and not where. */
  private readonly seats = new Map<number, PersonOpMessage>();
  /** The last word on the player's own body on its feet, which no sample tells of. */
  private own: PersonKeyMessage | null = null;

  constructor(private readonly accountId: string) {}

  /** By slot. A slot that is told again is somebody else's, or nobody's. */
  get entries(): ReadonlyMap<number, PersonEntry> {
    return this.slots;
  }

  sample(slot: number): PersonSample | null {
    return this.newest.get(slot) ?? null;
  }

  clear(): void {
    this.slots.clear();
    this.newest.clear();
    this.seats.clear();
    this.own = null;
  }

  /** What whoever comes now has to be told, in this order: who is there, in which seat, and where they were last. */
  *said(): Generator<ServerMessage> {
    if (this.slots.size > 0) yield { type: 'persons', entries: [...this.slots.values()] };
    yield* this.seats.values();
    for (const { tick, presence, ...sample } of this.newest.values()) yield { type: 'people', tick, presence, samples: [sample] };
    if (this.own !== null) yield this.own;
  }

  private forget(slot: number): void {
    if (this.isOwn(slot)) this.own = null;
    this.slots.delete(slot);
    this.newest.delete(slot);
    this.seats.delete(slot);
  }

  private isOwn(slot: number): boolean {
    return this.slots.get(slot)?.account === this.accountId;
  }

  readonly handlers: Handlers = {
    persons: (m) => {
      for (const e of m.entries) {
        if (this.slots.get(e.slot)?.id !== e.id) this.forget(e.slot);
        if (e.id !== '') this.slots.set(e.slot, e);
      }
    },
    people: (m) => {
      for (const s of m.samples) if (m.presence >= (this.newest.get(s.slot)?.presence ?? -Infinity)) this.newest.set(s.slot, { ...s, tick: m.tick, presence: m.presence });
    },
    personOp: (m) => {
      const { op } = m.body;
      if (op === 'station') {
        this.seats.set(m.slot, m);
        // (Where they stood before is no word on where they are now.)
        if (this.isOwn(m.slot)) this.own = null;
      } else if (op === 'leave' || op === 'woke') this.seats.delete(m.slot);
    },
    personKey: (m) => {
      if (m.person.account === this.accountId) this.own = m;
    },
  };
}

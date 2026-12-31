/** WHO IS NEAR ON FOOT OR IN A SEAT, as the server tells it; and what it says of the player's own body. */
import type { PersonOp } from '@/core/contracts/person';
import type { PeopleMessage, PersonKeyMessage, PersonsMessage } from '@/core/contracts/wire';
import type { Handlers } from './handlers';

export type PersonEntry = PersonsMessage['entries'][number];
export type PersonSample = PeopleMessage['samples'][number] & { tick: number; presence: number };

export interface PeopleHost {
  readonly accountId: string;
  /** The server's word on the player's own body. */
  ownKey(m: PersonKeyMessage): void;
}

export class People {
  private readonly slots = new Map<number, PersonEntry>();
  private readonly newest = new Map<number, PersonSample>();
  private readonly ops = new Map<number, { tick: number; body: PersonOp }>();

  constructor(private readonly host: PeopleHost) {}

  /** By slot. A slot that is told again is somebody else's, or nobody's. */
  get entries(): ReadonlyMap<number, PersonEntry> {
    return this.slots;
  }

  sample(slot: number): PersonSample | null {
    return this.newest.get(slot) ?? null;
  }

  /** What last changed their place: boarded, left, fell, woke. */
  lastOp(slot: number): { tick: number; body: PersonOp } | null {
    return this.ops.get(slot) ?? null;
  }

  clear(): void {
    this.slots.clear();
    this.newest.clear();
    this.ops.clear();
  }

  readonly handlers: Handlers = {
    persons: (m) => {
      for (const e of m.entries) {
        if (e.id === '') {
          this.slots.delete(e.slot);
          this.newest.delete(e.slot);
          this.ops.delete(e.slot);
          continue;
        }
        if (this.slots.get(e.slot)?.id !== e.id) {
          this.newest.delete(e.slot);
          this.ops.delete(e.slot);
        }
        this.slots.set(e.slot, e);
      }
    },
    people: (m) => {
      for (const s of m.samples) if (m.presence >= (this.newest.get(s.slot)?.presence ?? -Infinity)) this.newest.set(s.slot, { ...s, tick: m.tick, presence: m.presence });
    },
    personOp: (m) => void this.ops.set(m.slot, { tick: m.tick, body: m.body }),
    personKey: (m) => {
      if (m.person.account === this.host.accountId) this.host.ownKey(m);
    },
  };
}

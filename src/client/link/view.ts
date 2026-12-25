/** WHAT THE SESSION LOOKS AT, told to the server, and the things of the world it tells of that are not where they began. */
import type { RosterSlot } from '@/core/contracts/things';
import type { View } from '@/core/contracts/view';
import type { Handlers } from './handlers';

export class Viewing {
  private readonly slots = new Map<string, RosterSlot>();
  private seq = -1;

  constructor(private readonly tell: (view: View) => void) {}

  /** What is looked at from here on. A person sees what surrounds them without a word. */
  look(view: View): void {
    this.tell(view);
  }

  /** What became of the `k`th thing of an entry of the roster; null: it is at home, by its formula. */
  slot(entry: string, k: number): RosterSlot | null {
    return this.slots.get(`${entry}/${k}`) ?? null;
  }

  clear(): void {
    this.slots.clear();
    this.seq = -1;
  }

  readonly handlers: Handlers = {
    worldThings: (m) => {
      if (m.seq < this.seq) return;
      this.seq = m.seq;
      this.slots.clear();
      for (const s of m.slots) this.slots.set(`${s.entry}/${s.k}`, s);
    },
  };
}

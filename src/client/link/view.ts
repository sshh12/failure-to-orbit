/** WHAT THE SESSION LOOKS AT, told to the server, and the things of the world it tells of that are not where they began. */
import type { RosterSlot } from '@/core/contracts/things';
import type { SessionRates, View } from '@/core/contracts/view';
import type { Handlers } from './handlers';

/** What a device that only watches asks for: nothing is stepped for it, and what it sees comes twice as often. */
export const WATCH_RATES: SessionRates = { kind: 'watch', budget: 30_000, islandHz: 10, nearHz: 20, peopleHz: 10 };

const asAsked = (view: View): View => view;

export class Viewing {
  private readonly slots = new Map<string, RosterSlot>();
  private seq = -1;
  private asked: View = { mode: 'ride' };
  /** As text: whoever calls may move one view about instead of making another. */
  private told = JSON.stringify(this.asked);
  /** Where the server is to look from for a view: from another place than the one asked for when that is no more. */
  from: (asked: View) => View = asAsked;

  constructor(private readonly tell: (view: View) => void) {}

  /** What is looked at now. */
  get at(): View {
    return this.asked;
  }

  /** What is looked at from here on; it may be said with every frame. A person sees what surrounds them without a word. */
  look(view: View): void {
    this.asked = view;
    this.say();
  }

  /** Tell the server where to look from, if that is another place than it was told last. */
  say(): void {
    const view = this.from(this.asked);
    const text = JSON.stringify(view);
    if (text === this.told) return;
    this.told = text;
    this.tell(view);
  }

  /** Whoever knew better where to look from is gone: it is from where is asked again. */
  release(): void {
    this.from = asAsked;
  }

  /** What became of the `k`th thing of an entry of the roster; null: it is at home, by its formula. */
  slot(entry: string, k: number): RosterSlot | null {
    return this.slots.get(`${entry}/${k}`) ?? null;
  }

  /** Another socket counts anew. What the last one told holds until this one has told its own. */
  clear(): void {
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

/** WHAT THE SESSION LOOKS AT, told to the server, and the things of the world it tells of that are not where they began. */
import type { RosterSlot } from '@/core/contracts/things';
import type { View } from '@/core/contracts/view';
import type { Handlers } from './handlers';

/** A free view that moves is told so often, ms: the camera is the client's own, and the server carries the place on by its velocity in between. */
const TOLD_EVERY_MS = 250;

export class Viewing {
  private readonly slots = new Map<string, RosterSlot>();
  private seq = -1;
  private view: View = { mode: 'ride' };
  private toldMs = -Infinity;
  /** The view has moved since it was told. */
  private moved = false;

  constructor(
    private readonly tell: (view: View) => void,
    private readonly now: () => number,
  ) {}

  /** What is looked at now. */
  get at(): View {
    return this.view;
  }

  /** What is looked at from here on; a free view may be given with every frame. A person sees what surrounds them without a word. */
  look(view: View): void {
    const was = this.view;
    this.view = view;
    if (view.mode === 'free' && was.mode === 'free' && isBeside(view, was)) {
      if (!same(view.pos, was.pos) || !same(view.vel, was.vel)) this.moved = true;
      this.tellDue();
    } else this.say();
  }

  /** Say where a view that moved has come to, when it is time to. */
  tellDue(): void {
    if (this.moved && this.now() - this.toldMs >= TOLD_EVERY_MS) this.say();
  }

  private say(): void {
    this.moved = false;
    this.toldMs = this.now();
    this.tell(this.view);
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

type Free = Extract<View, { mode: 'free' }>;

const same = (a: readonly number[], b: readonly number[]): boolean => a.every((x, i) => x === b[i]);
/** Whether both are on one clock and in one frame. */
const isBeside = (a: Free, b: Free): boolean => a.clock === b.clock && JSON.stringify(a.frame) === JSON.stringify(b.frame);

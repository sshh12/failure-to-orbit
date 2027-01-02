/** What a session is told of what became of the world's own things: at the start, and again when it is another. */
import type { ServerMessage } from '@/core/contracts/wire';
import type { Universe } from '@/universe/universe';
import { Beat, type Out, type ShardSession } from './out';

/** (A thing that is taken is a vessel in the same pass: its place at home is to be empty then, not a second later.) */
const EVERY_MS = 100;

export class ThingsOut implements Out {
  private readonly beat = new Beat(() => EVERY_MS);
  /** What each session was last told, as text. */
  private readonly told = new WeakMap<ShardSession, string>();
  /** They are the same for everybody. */
  private things = { atMs: -1, slots: [] as Extract<ServerMessage, { type: 'worldThings' }>['slots'], text: '' };

  constructor(private readonly u: Universe) {}

  due(s: ShardSession, nowMs: number): boolean {
    return this.beat.take(s, nowMs);
  }

  push(s: ShardSession, out: ServerMessage[]): void {
    const { u } = this;
    if (this.things.atMs !== u.up) {
      const slots = structuredClone([...u.slots.values()]);
      this.things = { atMs: u.up, slots, text: JSON.stringify(slots) };
    }
    if (this.told.get(s) === this.things.text) return;
    this.told.set(s, this.things.text);
    // (Up-time goes on over a restart: what is said later has the higher number.)
    out.push({ type: 'worldThings', seq: Math.round(u.up), slots: this.things.slots });
  }
}

/** What a session is told of who shares things with whom (its crews, and those that ask it in) and of what became of the world's own things. Each at the start, and again when it is another. */
import type { ServerMessage } from '@/core/contracts/wire';
import { crewsFor } from '@/universe/crews';
import type { Universe } from '@/universe/universe';
import { Beat, type Out, type ShardSession } from './out';

/** (A thing that is taken is a vessel in the same pass: its place at home is to be empty then, not a second later.) */
const EVERY_MS = 100;

export class CrewsOut implements Out {
  private readonly beat = new Beat(() => EVERY_MS);
  /** What each session was last told of either, as text. */
  private readonly told = new WeakMap<ShardSession, { crews: string; things: string }>();
  /** The world's things are the same for everybody. */
  private things = { atMs: -1, slots: [] as Extract<ServerMessage, { type: 'worldThings' }>['slots'], text: '' };

  constructor(
    private readonly u: Universe,
    /** Whose crews a session is told. */
    private readonly accountOf: (s: ShardSession) => string,
  ) {}

  due(s: ShardSession, nowMs: number): boolean {
    return this.beat.take(s, nowMs);
  }

  push(s: ShardSession, out: ServerMessage[]): void {
    const { u } = this;
    if (this.things.atMs !== u.up) {
      const slots = structuredClone([...u.slots.values()]);
      this.things = { atMs: u.up, slots, text: JSON.stringify(slots) };
    }
    const last = this.told.get(s);
    const crews = crewsFor(u, this.accountOf(s));
    const now = { crews: JSON.stringify(crews), things: this.things.text };
    this.told.set(s, now);
    if (last?.crews !== now.crews) out.push(crews);
    // (Up-time goes on over a restart: what is said later has the higher number.)
    if (last?.things !== now.things) out.push({ type: 'worldThings', seq: Math.round(u.up), slots: this.things.slots });
  }
}

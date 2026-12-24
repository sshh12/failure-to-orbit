/** The people of the game as a session's list of pilots has them: who is online, and where. */
import type { ServerMessage } from '@/core/contracts/wire';
import { rosterOf, type PilotFacts } from '@/universe/pilotList';
import type { Universe } from '@/universe/universe';
import { Beat, type Out, type ShardSession } from './out';

export class PeopleOut implements Out {
  private readonly beat = new Beat(() => 1000);
  /** The list each session was last sent, as text. */
  private readonly told = new WeakMap<ShardSession, string>();

  constructor(
    private readonly u: Universe,
    private readonly online: () => PilotFacts[],
  ) {}

  due(s: ShardSession, nowMs: number): boolean {
    return this.beat.take(s, nowMs);
  }

  push(s: ShardSession, out: ServerMessage[]): void {
    const roster = rosterOf(this.u, s.accountId, this.online());
    const text = JSON.stringify(roster.entries);
    if (text === this.told.get(s)) return;
    this.told.set(s, text);
    out.push(roster);
  }
}

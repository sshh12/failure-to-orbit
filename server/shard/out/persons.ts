/** Who is about on foot or in a seat, and how they move; and to whoever walks themselves, once a second, where the server has them. */
import type { UniverseRules } from '@/core/contracts/net';
import type { ServerMessage } from '@/core/contracts/wire';
import { PERSON_MODES } from '@/net';
import type { IslandStream } from '@/universe/messages';
import { Beat, type Out, type ShardSession } from './out';

export class PersonsOut implements Out {
  private readonly beat: Beat;
  /** The sessions that were told anything: one that comes back on another socket knows nobody. */
  private readonly met = new WeakSet<ShardSession>();
  /** The session asked about last has its turn, and when it was asked. */
  private turn = false;
  private pass = 0;

  /** `heard`: the number a session's page gave the newest sample of its hands that was dealt with; 0: none was. */
  constructor(
    private readonly stream: IslandStream,
    limits: () => UniverseRules['limits'],
    private readonly heard: (s: ShardSession) => number,
  ) {
    this.beat = new Beat((s) => 1000 / Math.min(limits().nearRate, s.rates?.peopleHz ?? Infinity));
  }

  due(s: ShardSession, nowMs: number): boolean {
    this.turn = this.beat.take(s, nowMs);
    this.pass = nowMs;
    // (An act is told before the places of its tick.)
    return this.turn || this.stream.peopleWait(s.accountId);
  }

  push(s: ShardSession, out: ServerMessage[]): void {
    if (!this.met.has(s)) {
      this.met.add(s);
      this.stream.meetsAnew(s.accountId);
    }
    const tier = this.stream.people(s.accountId, { modes: PERSON_MODES, pass: this.pass, heard: this.heard(s), actsOnly: !this.turn });
    if (tier.persons) out.push(tier.persons);
    if (tier.frames) out.push(tier.frames);
    out.push(...tier.ops);
    if (tier.people) out.push(tier.people);
    if (tier.key) out.push(tier.key);
  }
}

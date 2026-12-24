/** What nothing said later replaces: the outcomes of a collision and how far a flight is safe from a crash of the server. */
import type { ServerMessage } from '@/core/contracts/wire';
import type { IslandStream, StreamTake } from '@/universe/messages';
import type { DirectoryPort } from '@/universe/port';
import { Beat, type Out, type ShardSession } from './out';

/** How many pieces a session's gateway is remembered to have been told of. */
const DEBRIS_KEPT = 4096;

export class RecordsOut implements Out {
  private readonly beat = new Beat(() => 1000);
  private readonly debrisTold = new WeakMap<ShardSession, Set<string>>();

  constructor(
    private readonly port: DirectoryPort,
    private readonly stream: IslandStream,
  ) {}

  /** The vessels of a pass's outcomes that are debris or wrecks and were not said to be: their outcomes have their turn after everybody else's. */
  debris(s: ShardSession, take: StreamTake): string[] | null {
    let told = this.debrisTold.get(s);
    if (!told) this.debrisTold.set(s, (told = new Set()));
    const out: string[] = [];
    for (const { message: m } of take.entries) {
      if (m.type !== 'islandOp' || m.body.op !== 'outcome' || told.has(m.vesselId)) continue;
      const kind = this.port.vessels.get(m.vesselId)?.kind;
      if (kind !== 'debris' && kind !== 'wreck') continue;
      if (told.size >= DEBRIS_KEPT) told.clear();
      told.add(m.vesselId);
      out.push(m.vesselId);
    }
    return out.length === 0 ? null : out;
  }

  due(s: ShardSession, nowMs: number): boolean {
    return this.beat.take(s, nowMs);
  }

  push(s: ShardSession, out: ServerMessage[]): void {
    const durable = this.stream.durable(s.accountId);
    if (durable) out.push(durable);
  }
}

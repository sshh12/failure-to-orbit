/** The rows of the directory a session keeps a copy of: whatever is of interest around its vessel, in full first and then what changed. */
import type { ServerMessage } from '@/core/contracts/wire';
import type { DirectoryDocuments } from '@/universe/messages';
import { Beat, type Out, type ShardSession } from './out';

export class DocumentsOut implements Out {
  private readonly beat = new Beat(() => 1000);
  /** How far around, m, by the sessions that asked for another distance than the rules'. */
  private readonly distance = new WeakMap<ShardSession, number>();
  private readonly begun = new WeakSet<ShardSession>();

  constructor(private readonly documents: DirectoryDocuments) {}

  /** The session wants what is within `distance`, m. */
  within(s: ShardSession, distance: number): void {
    this.distance.set(s, distance);
    this.beat.again(s);
  }

  due(s: ShardSession, nowMs: number): boolean {
    return this.beat.take(s, nowMs);
  }

  push(s: ShardSession, out: ServerMessage[]): void {
    const relevant = this.documents.relevant(s.accountId, this.distance.get(s) ?? null, !this.begun.has(s));
    this.begun.add(s);
    if (relevant) out.push(relevant);
  }
}

/**
 * WRITE, THEN TELL (review 1, finding 3; `ToldAt` of the contract). Whatever the
 * directory decided, an answer of a call, an effect, a message made of either, is held here with the number of
 * the batch that holds the decision, and comes out when the store says that batch is durable. A crash before
 * that restores a universe in which the decision was never taken, and nobody was told it was.
 *
 * Who uses it: whoever passes the directory's answers on (a gateway: the answer of `spawn`, of `attach`, of a
 * time request). `HostMessages.take` (./messages.ts) holds the messages it assembles from the directory's
 * effects the same way. With a store that is durable when it takes a batch (the in-process one) everything
 * comes out at the next `release`.
 */
import type { UniverseCore } from './core';

export class ToldGate<T> {
  private readonly held: { at: number; item: T }[] = [];

  constructor(private readonly u: UniverseCore) {}

  /** Something the directory just decided, to be told once it is durable. Call it right after the call that decided it. */
  hold(item: T): void {
    this.held.push({ at: this.u.writeSeq, item });
  }

  /** Hand the batch of what was decided so far to the store; what is durable comes out, in the order it was held. */
  release(): T[] {
    this.u.flush();
    const durable = this.u.storage.durableSeq;
    let n = 0;
    while (n < this.held.length && this.held[n]!.at <= durable) n++;
    return this.held.splice(0, n).map((h) => h.item);
  }

  /** How many are waiting for their batch. */
  get waiting(): number {
    return this.held.length;
  }
}

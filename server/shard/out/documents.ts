/** What a session keeps a copy of: the rows of the directory around its vessel, and the documents things are built from. */
import { deflateRawSync } from 'node:zlib';
import type { SettlementChange } from '@/core/contracts/settlement';
import type { DocumentMessage, ServerMessage, WantMessage } from '@/core/contracts/wire';
import { DocumentDesk, type DocumentSource, type WantedKind } from '@/universe/documentsOut';
import type { DirectoryDocuments } from '@/universe/messages';
import { Beat, type Out, type ShardSession } from './out';

/** The rows of the directory a session keeps a copy of: whatever is of interest around its vessel, in full first and then what changed. */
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

/** Most documents a session may have asked for and not been sent; what it asks beyond them it asks again. */
const WAITING = 128;
/** Changes kept of a settlement for whoever has not been told them yet. Whoever is further behind asks for the whole. */
const CHANGES = 64;

/** What one session asked for, and the settlements it has a copy of: how many of the changes of each it was told. */
interface Copies {
  wanted: Map<string, { kind: WantedKind; id: string }>;
  settlements: Map<string, number>;
}

/**
 * DOCUMENTS ON THEIR WAY: what a session asked for, at once, and every change of a settlement it has a copy of. The changes go
 * with the pass that tells the islands of them, and in front of what the islands say, so a wall is there before somebody is stopped by it.
 */
export class WantedOut implements Out {
  private readonly desk: DocumentDesk;
  private readonly of = new WeakMap<ShardSession, Copies>();
  private readonly changes = new Map<string, { from: number; messages: DocumentMessage[][] }>();

  constructor(sources: Partial<Record<WantedKind, DocumentSource>>) {
    this.desk = new DocumentDesk(sources, (bytes) => deflateRawSync(bytes, { level: 6 }));
  }

  want(s: ShardSession, docs: WantMessage['docs']): void {
    const { wanted } = this.copiesOf(s);
    for (const { kind, id } of docs) if (wanted.size < WAITING) wanted.set(`${kind}/${id}`, { kind, id });
  }

  /** The session has this settlement, or is about to ask for it: it is told every change from now on. */
  holds(s: ShardSession, settlement: string): void {
    const { settlements } = this.copiesOf(s);
    if (!settlements.has(settlement)) settlements.set(settlement, this.endOf(settlement));
  }

  /** It is gone from the session's sight. */
  letsGo(s: ShardSession, settlement: string): void {
    this.of.get(s)?.settlements.delete(settlement);
  }

  changed(change: SettlementChange): void {
    const id = change.settlement;
    let c = this.changes.get(id);
    if (c === undefined) this.changes.set(id, (c = { from: 0, messages: [] }));
    c.messages.push(this.desk.change('settlementOp', id, { revision: change.revision, text: JSON.stringify(change) }));
    if (c.messages.length > CHANGES) c.from += c.messages.splice(0, c.messages.length - CHANGES).length;
  }

  due(s: ShardSession): boolean {
    const c = this.of.get(s);
    if (c === undefined) return false;
    if (c.wanted.size > 0) return true;
    for (const [id, told] of c.settlements) if (told < this.endOf(id)) return true;
    return false;
  }

  push(s: ShardSession, out: ServerMessage[]): void {
    const c = this.of.get(s)!;
    for (const [id, told] of c.settlements) {
      const log = this.changes.get(id);
      if (log === undefined) continue;
      for (const m of log.messages.slice(Math.max(0, told - log.from))) out.push(...m);
      c.settlements.set(id, this.endOf(id));
    }
    for (const { kind, id } of c.wanted.values()) {
      const parts = this.desk.parts(kind, id);
      if (parts === null) continue;
      // (The whole has every change in it that there was up to now.)
      if (kind === 'settlement') c.settlements.set(id, this.endOf(id));
      out.push(...parts);
    }
    c.wanted.clear();
  }

  private copiesOf(s: ShardSession): Copies {
    let c = this.of.get(s);
    if (c === undefined) this.of.set(s, (c = { wanted: new Map(), settlements: new Map() }));
    return c;
  }

  private endOf(settlement: string): number {
    const log = this.changes.get(settlement);
    return log === undefined ? 0 : log.from + log.messages.length;
  }
}

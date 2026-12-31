/**
 * DOCUMENTS OF THE SERVER: how a settlement, a craft or a thing is built. Something names an id and a revision; what is not here is asked
 * for, all of it in one message a control tick, and kept a while. A settlement then goes from revision to revision by its changes.
 */
import type { SettlementChange, SettlementDoc, SettlementState } from '@/core/contracts/settlement';
import type { DocumentMessage, WantMessage } from '@/core/contracts/wire';
import { bodyOf, type Makers } from '@/sim/settlement/build';
import { applyChange, follows } from '@/sim/settlement/change';
import type { StructureDoc } from '@/sim/settlement/structure';
import type { SettlementBody } from '@/sim/settlement/types';
import type { Handlers } from '../link/handlers';
import { inflate } from '../link/inflate';

export type DocumentKind = DocumentMessage['kind'];
type Wanted = WantMessage['docs'][number];
type Kept = Wanted['kind'];

/** How many of each kind are kept, the longest unused go first; a small device keeps half. */
const KEPT: Readonly<Record<Kept, number>> = { settlement: 16, settlementState: 16, structure: 64, thing: 64 };
/** Revisions of a settlement that are kept: the island may still stand at an earlier one, or be put back to it. */
const REVISIONS = 4;
/** Changes kept of a settlement that cannot be applied yet. */
const AHEAD = 32;
/** A document that does not come is asked for again after so long, ms, and then ever less often. */
const AGAIN = 1500;
const AGAIN_MOST = 60_000;

interface Held {
  kind: Kept;
  id: string;
  revision: number;
  doc: unknown;
  /** Of the messages that brought them, the later one is the later document. */
  order: number;
  /** It may be of a time the server has gone back behind: whatever comes next takes its place, whichever its revision is. */
  doubted?: boolean;
}

/** What is asked for and not here. */
interface Missing extends Wanted {
  askAtMs: number;
  waitMs: number;
}

export interface DocumentsOptions {
  /** One document more is here, or a settlement went on to its next revision. */
  arrived(kind: Kept, id: string): void;
  /** One that cannot be read, for the link's record. */
  failed?(kind: DocumentKind, id: string, why: string): void;
  /** Ask the server. */
  want(docs: Wanted[]): void;
  now(): number;
  /** How solids are made of documents. */
  makers: Makers;
  /** The settlements that need no document: those of the world, as the definitions have them. */
  defined?(id: string): SettlementDoc | null;
  /** Settlements that are in use now: they are none of those that go for want of room. */
  inUse?(id: string): boolean;
  small?: boolean;
}

const keyOf = (kind: DocumentKind, id: string): string => `${kind}/${id}`;
const isDoc = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null;

export class Documents {
  private readonly held = new Map<string, Held>();
  /** Earlier revisions of the settlements that are held, newest last. */
  private readonly earlier = new Map<string, SettlementDoc[]>();
  private readonly changes = new Map<string, Map<number, SettlementChange>>();
  private readonly missing = new Map<string, Missing>();
  private readonly coming = new Map<string, { revision: number; order: number; parts: (Uint8Array | null)[] }>();
  private readonly unpacking = new Set<Promise<void>>();
  private order = 0;
  /** What was asked of another session is not this one's. */
  private session = 0;

  constructor(private readonly o: DocumentsOptions) {}

  // -------------------------------------------------------------------------------------------- what is here

  /** The document at just this revision; otherwise null, and it is asked for. */
  private at(kind: Kept, id: string, revision: number): unknown {
    const key = keyOf(kind, id);
    const h = this.held.get(key);
    if (h === undefined || h.revision !== revision) {
      this.need(kind, id, revision);
      return null;
    }
    this.missing.delete(key);
    this.held.delete(key);
    this.held.set(key, h);
    return h.doc;
  }

  /** How a vessel is built. */
  structure(id: string, revision: number): StructureDoc | null {
    return this.at('structure', id, revision) as StructureDoc | null;
  }

  /** A settlement at a revision, one that was a moment ago included; null: it is not here, and is asked for. */
  settlement(id: string, revision: number): SettlementDoc | null {
    if (revision === 0) {
      const known = this.o.defined?.(id) ?? null;
      if (known !== null) return known;
    }
    const newest = this.held.get(keyOf('settlement', id));
    if (newest?.doubted) return null;
    if (newest !== undefined && newest.revision > revision) return this.earlier.get(id)?.find((d) => d.revision === revision) ?? null;
    return this.at('settlement', id, revision) as SettlementDoc | null;
  }

  /**
   * The solids of a settlement at a revision, made once for everybody; null while its document is on its way. For a revision that
   * cannot be had any more the newest that is here: whoever waited for the other would wait for ever.
   */
  body(id: string, revision: number): SettlementBody | null {
    const doc = this.settlement(id, revision) ?? (this.beyond({ id, revision }) ? this.newest(id) : null);
    return doc === null ? null : bodyOf(doc, this.o.makers);
  }

  /**
   * Whether everything these settlements consist of is here: an island takes its first step on a page only then, so nobody ever walks
   * through a town without walls. What is not here is asked for.
   */
  ready(fixtures: Iterable<{ id: string; revision: number }>): boolean {
    let all = true;
    for (const f of fixtures) if (this.settlement(f.id, f.revision) === null && !this.beyond(f)) all = false;
    return all;
  }

  /** A later revision is here and the one asked for was never: it cannot be had any more, and the newest is nearest to it. */
  private beyond(f: { id: string; revision: number }): boolean {
    const newest = this.held.get(keyOf('settlement', f.id));
    return newest !== undefined && !newest.doubted && newest.revision > f.revision;
  }

  /** The newest revision that is here of a settlement: what one goes on with while a later one is on its way. */
  newest(id: string): SettlementDoc | null {
    return (this.held.get(keyOf('settlement', id))?.doc as SettlementDoc | undefined) ?? this.o.defined?.(id) ?? null;
  }

  /** What can be used or read in a settlement, as the server said it last; null: it has not come. It is not asked for. */
  state(id: string): SettlementState | null {
    return (this.held.get(keyOf('settlementState', id))?.doc as SettlementState | undefined) ?? null;
  }

  // ----------------------------------------------------------------------------------------------- asking

  need(kind: Kept, id: string, revision: number): void {
    const key = keyOf(kind, id);
    const m = this.missing.get(key);
    if (m === undefined) this.missing.set(key, { kind, id, revision, askAtMs: this.o.now(), waitMs: AGAIN });
    else if (m.revision !== revision) Object.assign(m, { revision, askAtMs: Math.min(m.askAtMs, this.o.now() + AGAIN / 2) });
  }

  /** Nobody looks at it any more: it is not asked for again. What is here of it stays. */
  forget(kind: Kept, id: string): void {
    this.missing.delete(keyOf(kind, id));
  }

  /** A settlement is out of sight, and nothing more is said of it: what is here of it would soon be wrong. */
  letGo(id: string): void {
    for (const kind of ['settlement', 'settlementState'] as const) {
      this.held.delete(keyOf(kind, id));
      this.missing.delete(keyOf(kind, id));
    }
    this.earlier.delete(id);
    this.changes.delete(id);
  }

  /**
   * The server may have gone back behind what is here of a settlement, and count on from there: the same revision can be another one.
   * It is asked for again, and stays to be looked at until the answer is here; nothing new is built on it.
   */
  doubt(id: string): void {
    for (const kind of ['settlement', 'settlementState'] as const) {
      const key = keyOf(kind, id);
      const h = this.held.get(key);
      if (h === undefined) continue;
      this.held.set(key, { ...h, doubted: true });
      this.missing.delete(key);
      this.need(kind, id, 0);
    }
    this.earlier.delete(id);
    this.changes.delete(id);
  }

  /** The server was started anew, from what it had written down. What the one before it sent and is still being unpacked is no word of this one. */
  serverAnew(): void {
    this.session++;
    this.coming.clear();
    for (const id of new Set([...this.held.values()].flatMap((h) => (h.kind === 'settlement' || h.kind === 'settlementState' ? [h.id] : [])))) this.doubt(id);
  }

  /** Once a control tick: ask for all that is missing and due. */
  ask(): void {
    if (this.missing.size === 0) return;
    const now = this.o.now();
    const docs: Wanted[] = [];
    for (const m of this.missing.values()) {
      if (m.askAtMs > now) continue;
      m.askAtMs = now + m.waitMs;
      m.waitMs = Math.min(AGAIN_MOST, m.waitMs * 2);
      docs.push({ kind: m.kind, id: m.id, revision: m.revision });
    }
    if (docs.length > 0) this.o.want(docs);
  }

  /** The socket is another one: what was asked for on the last may never come, and half of a document is none. */
  askAnew(): void {
    this.coming.clear();
    for (const m of this.missing.values()) Object.assign(m, { askAtMs: this.o.now(), waitMs: AGAIN });
  }

  /** Once everything that has come is unpacked: for whoever's clock stands still meanwhile. */
  async unpacked(): Promise<void> {
    while (this.unpacking.size > 0) await Promise.all(this.unpacking);
  }

  clear(): void {
    this.session++;
    for (const m of [this.held, this.earlier, this.changes, this.missing, this.coming]) m.clear();
  }

  // --------------------------------------------------------------------------------------------- arriving

  private keep(h: Held): void {
    if (!this.store(h)) return;
    if (h.kind === 'settlement') this.goOn(h.id);
    this.o.arrived(h.kind, h.id);
  }

  private store(h: Held): boolean {
    const key = keyOf(h.kind, h.id);
    const old = this.held.get(key);
    // (One that took longer to unpack than its successor. Revisions of a vessel are no count.)
    if (old !== undefined && !old.doubted && (h.kind === 'structure' ? old.order > h.order : old.revision > h.revision)) return false;
    if (h.kind === 'settlement' && old !== undefined && !old.doubted && old.revision !== h.revision) this.earlier.set(h.id, [...(this.earlier.get(h.id) ?? []), old.doc as SettlementDoc].slice(-REVISIONS));
    this.held.delete(key);
    this.held.set(key, h);
    const wanted = this.missing.get(key)?.revision;
    if (wanted === h.revision || (h.kind !== 'structure' && wanted !== undefined && wanted < h.revision)) this.missing.delete(key);
    const most = this.o.small ? KEPT[h.kind] / 2 : KEPT[h.kind];
    const alike = [...this.held.values()].filter((x) => x.kind === h.kind && !((x.kind === 'settlement' || x.kind === 'settlementState') && this.o.inUse?.(x.id) === true));
    for (const x of alike.slice(0, Math.max(0, alike.length - most))) {
      this.held.delete(keyOf(x.kind, x.id));
      if (x.kind === 'settlement') this.earlier.delete(x.id);
    }
    return true;
  }

  /** Every change that follows what is here is applied; while one is missing between them the whole is asked for. */
  private goOn(id: string): void {
    const waiting = this.changes.get(id);
    let doc = this.newest(id);
    if (waiting === undefined || doc === null || this.held.get(keyOf('settlement', id))?.doubted) return;
    for (let change = waiting.get(doc.revision + 1); change !== undefined && follows(doc, change); change = waiting.get(doc.revision + 1)) {
      doc = applyChange(doc, change);
      this.store({ kind: 'settlement', id, revision: doc.revision, doc, order: ++this.order });
    }
    for (const revision of waiting.keys()) if (revision <= doc.revision) waiting.delete(revision);
    if (waiting.size === 0) this.changes.delete(id);
    else this.need('settlement', id, Math.max(...waiting.keys()));
  }

  private changed(id: string, change: SettlementChange): void {
    // (Of a settlement nobody has asked about yet nothing has to be kept: whoever asks gets it as it is then.)
    if (this.newest(id) === null && !this.missing.has(keyOf('settlement', id))) return;
    let waiting = this.changes.get(id);
    if (waiting === undefined) this.changes.set(id, (waiting = new Map()));
    waiting.set(change.revision, change);
    if (waiting.size > AHEAD) waiting.delete(Math.min(...waiting.keys()));
    const was = this.newest(id);
    try {
      this.goOn(id);
    } catch (e) {
      // (What is here is not what the change was made of: only the whole can put that right.)
      this.changes.delete(id);
      this.held.delete(keyOf('settlement', id));
      this.need('settlement', id, change.revision);
      this.o.failed?.('settlementOp', id, e instanceof Error ? e.message : String(e));
    }
    if (this.newest(id) !== was) this.o.arrived('settlement', id);
  }

  private take(m: DocumentMessage): void {
    // (The changes of a settlement each come once and are all needed: two of them may be on their way together.)
    const key = m.kind === 'settlementOp' ? `${keyOf(m.kind, m.id)}/${m.revision}` : keyOf(m.kind, m.id);
    let c = this.coming.get(key);
    if (c === undefined || c.revision !== m.revision || c.parts.length !== m.parts) this.coming.set(key, (c = { revision: m.revision, order: ++this.order, parts: new Array<Uint8Array | null>(m.parts).fill(null) }));
    c.parts[m.part] = m.blob.bytes;
    if (c.parts.some((p) => p === null)) return;
    this.coming.delete(key);
    const { order } = c;
    const { session } = this;
    const whole = joinedUp(c.parts as Uint8Array[]);
    const made = (bytes: Uint8Array): void => {
      if (session !== this.session) return;
      if (bytes.length !== m.blob.rawLength) return this.o.failed?.(m.kind, m.id, `${bytes.length} bytes where ${m.blob.rawLength} were said`);
      const doc: unknown = JSON.parse(new TextDecoder().decode(bytes));
      if (!isDoc(doc)) this.o.failed?.(m.kind, m.id, 'it is no document');
      else if (m.kind === 'settlementOp') this.changed(m.id, doc as unknown as SettlementChange);
      else this.keep({ kind: m.kind, id: m.id, revision: m.revision, doc, order });
    };
    const broken = (e: unknown): void => this.o.failed?.(m.kind, m.id, e instanceof Error ? e.message : String(e));
    if (m.blob.encoding !== 'raw') {
      const work = inflate(whole).then(made).catch(broken).finally(() => this.unpacking.delete(work));
      this.unpacking.add(work);
    } else {
      try {
        made(whole);
      } catch (e) {
        broken(e);
      }
    }
  }

  readonly handlers: Handlers = { document: (m) => this.take(m) };
}

function joinedUp(parts: readonly Uint8Array[]): Uint8Array {
  if (parts.length === 1) return parts[0]!;
  const whole = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    whole.set(p, at);
    at += p.length;
  }
  return whole;
}

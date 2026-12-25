/** DOCUMENTS OF THE SERVER: how a settlement, a craft or a thing is built. They come in parts, one after the other, and are kept a while. */
import type { DocumentMessage } from '@/core/contracts/wire';
import type { Handlers } from './handlers';
import { inflate } from './inflate';

export type DocumentKind = DocumentMessage['kind'];
export interface HeldDocument {
  kind: DocumentKind;
  id: string;
  revision: number;
  bytes: Uint8Array;
}

/** How many of each kind are kept, the longest unused go first. */
const KEPT: Readonly<Record<DocumentKind, number>> = { settlement: 16, settlementOp: 64, settlementState: 16, structure: 64, thing: 64 };

const keyOf = (kind: DocumentKind, id: string): string => `${kind}/${id}`;

export class Documents {
  private readonly held = new Map<string, HeldDocument>();
  private readonly coming = new Map<string, { revision: number; parts: (Uint8Array | null)[] }>();

  /** `arrived`: a document is whole. `failed`: one that cannot be read, for the link's record. */
  constructor(
    private readonly arrived: (d: HeldDocument) => void,
    private readonly failed: (kind: DocumentKind, id: string, why: string) => void = () => undefined,
  ) {}

  get(kind: DocumentKind, id: string): HeldDocument | null {
    const key = keyOf(kind, id);
    const d = this.held.get(key);
    if (d === undefined) return null;
    this.held.delete(key);
    this.held.set(key, d);
    return d;
  }

  clear(): void {
    this.held.clear();
    this.coming.clear();
  }

  private keep(d: HeldDocument): void {
    const key = keyOf(d.kind, d.id);
    // (One that took longer to unpack than its successor.)
    if ((this.held.get(key)?.revision ?? -1) > d.revision) return;
    this.held.delete(key);
    this.held.set(key, d);
    const alike = [...this.held].filter(([, x]) => x.kind === d.kind);
    for (const [old] of alike.slice(0, Math.max(0, alike.length - KEPT[d.kind]))) this.held.delete(old);
    this.arrived(d);
  }

  private take(m: DocumentMessage): void {
    const key = keyOf(m.kind, m.id);
    let c = this.coming.get(key);
    if (c === undefined || c.revision !== m.revision || c.parts.length !== m.parts) this.coming.set(key, (c = { revision: m.revision, parts: new Array<Uint8Array | null>(m.parts).fill(null) }));
    c.parts[m.part] = m.blob.bytes;
    if (c.parts.some((p) => p === null)) return;
    this.coming.delete(key);
    const parts = c.parts as Uint8Array[];
    const whole = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
    let at = 0;
    for (const p of parts) {
      whole.set(p, at);
      at += p.length;
    }
    const made = (bytes: Uint8Array): void => {
      if (bytes.length !== m.blob.rawLength) this.failed(m.kind, m.id, `${bytes.length} bytes where ${m.blob.rawLength} were said`);
      else this.keep({ kind: m.kind, id: m.id, revision: m.revision, bytes });
    };
    if (m.blob.encoding === 'raw') made(whole);
    else inflate(whole).then(made, (e: unknown) => this.failed(m.kind, m.id, e instanceof Error ? e.message : String(e)));
  }

  readonly handlers: Handlers = { document: (m) => this.take(m) };
}

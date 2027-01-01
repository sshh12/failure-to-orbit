/**
 * THE PAGE'S ONE READER OF PACKS: one pack source,
 * asked by many contexts through message ports.
 *
 * Why one. A pack source of its own per context (the page, and each of eight tile workers) reads the pack list
 * and the indexes eight times, fetches every worker's resident pyramid eight times (levels 0..2 of two bodies:
 * 26 MB a worker), fetches a neighbour's tile again in every worker whose bake reads it, has the boot pack in
 * one of them only, and lets only the first context that opened the origin-private cache write to it. Measured
 * on the menu's view from orbit: 5,834 requests and 630 MB for 121.6 MB of different bytes, and on a 50 Mbit/s
 * link the terrain's first view took 278 s for it. One reader holds the boot pack, the indexes, the cache's
 * ownership and a memory of recent reads for all of them: 2,204 requests and 133 MB for the same view.
 *
 *   servePackReader(source, port)   the reader's side: answers the requests that arrive on `port` from `source`.
 *                                   A request may hand over a further port (`connect`), served the same way.
 *   connectPackReader(port)         a reader's side of a port: a `PackTileSource` whose every read is a message.
 *                                   The requests made in one turn travel as ONE message, so the reader's source
 *                                   sees them in one turn and merges neighbouring ranges as it does for a
 *                                   caller of its own (a tile's layers lie next to each other in a pack).
 *
 * Headless: the ports are described by the two members used here (a `MessagePort`, a worker's global scope and a
 * `Worker` all fit; Node's `MessageChannel` in the tests). Bytes travel as transferred buffers: the reader sends a
 * copy of its own (what it holds may be a view into a merged range, the boot pack or its memory of recent reads).
 *
 * THE ANSWERS, PACED (`ReaderPacing`; the page's reader has it, sharedReader.ts): a
 * reader without it posts every answer as a message of its own the moment the source has it - a body's resident
 * pyramid answered from the reader's memory is hundreds of messages in one burst, each a task of the asking
 * thread, all queued ahead of whatever that thread does next (a frame). With it a port has at most `inFlight`
 * messages of answers that its client has not said it has taken (`{ t: 'taken' }`, sent by the client when it has
 * handed a message's answers to their askers); what the source answers meanwhile waits in the reader and leaves
 * with the next message, up to `batchBytes` of bytes in one (one answer at least, however large). Nothing waits
 * that need not: while fewer are in flight an answer leaves the moment it is there, alone. No clock: the client's
 * word is the pace.
 */
import type { TileManifest, TileSource } from '../core/contracts/terrain';
import type { TileKey } from '../core/geo/cubeSphere';
import type { PackList } from './packIndex';
import type { PackSourceStats, PackTileSource, SourceLimits } from './packSource';

/** The part of a message port used here. */
export interface ReaderPort {
  postMessage(message: unknown, transfer?: any[]): void;
  onmessage: ((ev: { data: any }) => void) | null;
}

type Ask =
  | { op: 'manifest'; set: string }
  | { op: 'tile'; set: string; layer: string; key: TileKey; first?: boolean }
  | { op: 'file'; set: string; path: string }
  | { op: 'fileRange'; set: string; path: string; from: number; length: number }
  | { op: 'sets' }
  | { op: 'packList' }
  | { op: 'stats' };

/** Client to reader. `taken`: the answers of one paced message were handed to their askers. */
type ToReader = { t: 'ask'; asks: { id: number; ask: Ask }[] } | { t: 'bootPack'; bytes: Uint8Array } | { t: 'connect'; port: ReaderPort } | { t: 'taken' } | { t: 'limit'; to: SourceLimits };
type Answer = { id: number; ok: boolean; value?: unknown; error?: string };
/** Reader to client. `paced`: the reader waits for this message's `taken`. */
type FromReader = { t: 'answers'; answers: Answer[]; stats: PackSourceStats | null; paced?: true };

/**
 * How a reader paces its answers on a port (`servePackReader`; the module comment). The page's reader has
 * `READER_PACING`; without it every answer is a message of its own, at once.
 */
export interface ReaderPacing {
  /** Most bytes of answers in one message (one answer at least, however large). */
  batchBytes: number;
  /** Most messages of answers a port has posted that its client has not said it has taken. */
  inFlight: number;
}

/**
 * THE PAGE'S PACE: messages of at most 1 MiB of answers (sixteen to twenty height tiles of a pack, about 50 to 65
 * kB each), at most two of them a port in flight - so a thread that asked never has more than two of the reader's
 * messages queued ahead of its next frame, and the second is on its way while the first is taken.
 */
export const READER_PACING: ReaderPacing = { batchBytes: 1024 * 1024, inFlight: 2 };

/** What a reader has posted on its ports so far (`readerCounters`; the probe and the unit proof read it). */
export interface ReaderCounters {
  /** Messages of answers posted, the answers in them and their bytes. */
  messages: number;
  answers: number;
  bytes: number;
  /** The most answers and bytes one message carried. */
  largestAnswers: number;
  largestBytes: number;
  /** The most messages of answers one port had in flight (posted and not said taken); 0 without pacing. */
  mostInFlight: number;
}

/** What a client of the reader has: the pack source's reads, and a further port to the same reader. */
export interface PackReaderClient extends PackTileSource {
  /**
   * The reader's counters as this client last heard them (they come with every answer that leaves the reader
   * with nothing more to answer on this port); `readStats()` asks for them now.
   */
  stats(): PackSourceStats;
  readStats(): Promise<PackSourceStats>;
  /** The reader is gone (its worker failed): every read that waits and every later one rejects with `reason`. */
  fail(reason: string): void;
}

const EMPTY_STATS: PackSourceStats = { requests: {}, bytesReceived: {}, failures: {}, bytesNeeded: 0, fromBoot: 0, fromCache: 0, fromNetwork: 0, fromMemory: 0, memoryBytes: 0, onWay: 0, packListLoads: 0, cacheErrors: 0, bootSetsRefused: [] };

/** A copy with a buffer of its own, fit to be transferred. */
const own = (b: Uint8Array): Uint8Array<ArrayBuffer> => new Uint8Array(b) as Uint8Array<ArrayBuffer>;

/** A served reader: what it has posted on all its ports. */
export interface ServedReader {
  counters(): ReaderCounters;
}

/**
 * Serve `source` on `port`. Ports handed over by a `connect` message are served as well, with the same `pacing`
 * (null: every answer a message of its own, at once) and into the same counters.
 */
export function servePackReader(source: PackTileSource, port: ReaderPort, pacing: ReaderPacing | null = null, counters: ReaderCounters = { messages: 0, answers: 0, bytes: 0, largestAnswers: 0, largestBytes: 0, mostInFlight: 0 }): ServedReader {
  if (pacing !== null && !(pacing.batchBytes > 0 && Number.isInteger(pacing.inFlight) && pacing.inFlight >= 1)) throw new Error(`servePackReader: a pacing needs batchBytes > 0 and inFlight >= 1 (got ${JSON.stringify(pacing)})`);
  let open = 0;
  /** Answers the source has given that have not left (paced only), and the messages in flight. */
  const outbox: { answer: Answer; bytes: number }[] = [];
  let head = 0;
  let inFlight = 0;
  const post = (answers: Answer[], bytes: number, stats: PackSourceStats | null): void => {
    const transfer: ArrayBuffer[] = [];
    for (const a of answers) if (a.value instanceof Uint8Array) transfer.push(a.value.buffer as ArrayBuffer);
    counters.messages++;
    counters.answers += answers.length;
    counters.bytes += bytes;
    if (answers.length > counters.largestAnswers) counters.largestAnswers = answers.length;
    if (bytes > counters.largestBytes) counters.largestBytes = bytes;
    const msg: FromReader = pacing ? { t: 'answers', answers, stats, paced: true } : { t: 'answers', answers, stats };
    if (transfer.length > 0) port.postMessage(msg, transfer);
    else port.postMessage(msg);
  };
  /** Paced: what waits leaves, a message at most `batchBytes` each, while fewer than `inFlight` are out. */
  const pump = (): void => {
    while (pacing && head < outbox.length && inFlight < pacing.inFlight) {
      const answers: Answer[] = [];
      let bytes = 0;
      while (head < outbox.length && (answers.length === 0 || bytes + outbox[head]!.bytes <= pacing.batchBytes)) {
        const w = outbox[head]!;
        outbox[head++] = undefined as unknown as (typeof outbox)[number];
        answers.push(w.answer);
        bytes += w.bytes;
      }
      if (head === outbox.length) {
        outbox.length = 0;
        head = 0;
      }
      inFlight++;
      if (inFlight > counters.mostInFlight) counters.mostInFlight = inFlight;
      post(answers, bytes, open === 0 && head === outbox.length ? source.stats() : null);
    }
  };
  /** An answer of the source: at once, alone (no pacing), or through the outbox. */
  const give = (answer: Answer): void => {
    open--;
    const bytes = answer.value instanceof Uint8Array ? answer.value.byteLength : 0;
    if (!pacing) {
      post([answer], bytes, open === 0 ? source.stats() : null);
      return;
    }
    outbox.push({ answer, bytes });
    pump();
  };
  const run = (ask: Ask): Promise<unknown> => {
    switch (ask.op) {
      case 'manifest':
        return source.manifest(ask.set);
      case 'tile':
        return source.tile(ask.set, ask.layer, ask.key, ask.first);
      case 'file':
        return source.file(ask.set, ask.path);
      case 'fileRange':
        return source.fileRange(ask.set, ask.path, ask.from, ask.length);
      case 'sets':
        return source.sets();
      case 'packList':
        return source.packList();
      case 'stats':
        return Promise.resolve(source.stats());
    }
  };
  port.onmessage = (ev) => {
    const msg = ev.data as ToReader;
    if (msg.t === 'connect') {
      servePackReader(source, msg.port, pacing, counters);
      return;
    }
    if (msg.t === 'bootPack') {
      source.addBootPack(msg.bytes);
      return;
    }
    if (msg.t === 'limit') {
      source.limit(msg.to);
      return;
    }
    if (msg.t === 'taken') {
      if (inFlight > 0) inFlight--;
      pump();
      return;
    }
    // Every ask of the message is started in this one turn: the source batches them together.
    for (const { id, ask } of msg.asks) {
      open++;
      let p: Promise<unknown>;
      try {
        p = run(ask);
      } catch (e) {
        p = Promise.reject(e);
      }
      p.then(
        (value) => give({ id, ok: true, value: value instanceof Uint8Array ? own(value) : value }),
        (e: unknown) => give({ id, ok: false, error: e instanceof Error ? e.message : String(e) }),
      );
    }
  };
  return { counters: () => ({ ...counters }) };
}

/** A pack source whose every read is asked of the reader behind `port`. `makeChannel` gives a new pair of ports (default: `MessageChannel`). */
export function connectPackReader(port: ReaderPort, makeChannel: () => { port1: ReaderPort; port2: ReaderPort } = () => new (globalThis as unknown as { MessageChannel: new () => { port1: ReaderPort; port2: ReaderPort } }).MessageChannel()): PackReaderClient & { connect(): ReaderPort } {
  const waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  let nextId = 1;
  let outbox: { id: number; ask: Ask }[] = [];
  let lastStats: PackSourceStats = structuredClone(EMPTY_STATS);
  const manifests = new Map<string, Promise<TileManifest>>();
  port.onmessage = (ev) => {
    const msg = ev.data as FromReader;
    if (msg.stats) lastStats = msg.stats;
    for (const a of msg.answers) {
      const w = waiting.get(a.id);
      if (!w) continue;
      waiting.delete(a.id);
      if (a.ok) w.resolve(a.value);
      else w.reject(new Error(a.error ?? 'pack reader: failed'));
    }
    // A paced reader sends what waits behind this message when it hears that its answers were handed over.
    if (msg.paced) port.postMessage({ t: 'taken' } satisfies ToReader);
  };
  const flush = (): void => {
    const asks = outbox;
    outbox = [];
    if (asks.length > 0) port.postMessage({ t: 'ask', asks } satisfies ToReader);
  };
  let failed: string | null = null;
  const ask = <T>(a: Ask): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      if (failed !== null) {
        reject(new Error(failed));
        return;
      }
      const id = nextId++;
      waiting.set(id, { resolve, reject });
      // What is asked in one turn leaves as one message at the end of it.
      if (outbox.push({ id, ask: a }) === 1) void Promise.resolve().then(flush);
    });
  const source: TileSource = {
    manifest(set) {
      let p = manifests.get(set);
      if (!p) {
        p = ask<TileManifest>({ op: 'manifest', set });
        p.catch(() => manifests.delete(set));
        manifests.set(set, p);
      }
      return p;
    },
    tile: (set, layer, key, first) => ask<Uint8Array | null>({ op: 'tile', set, layer, key: { face: key.face, level: key.level, x: key.x, y: key.y }, first }),
    file: (set, path) => ask<Uint8Array>({ op: 'file', set, path }),
  };
  return {
    ...source,
    fileRange: (set, path, from, length) => ask<Uint8Array>({ op: 'fileRange', set, path, from, length }),
    addBootPack(bytes) {
      // A copy travels: the caller keeps its own (the boot pack is handed over once).
      const copy = own(bytes);
      port.postMessage({ t: 'bootPack', bytes: copy } satisfies ToReader, [copy.buffer]);
    },
    limit: (to) => port.postMessage({ t: 'limit', to } satisfies ToReader),
    packList: () => ask<PackList>({ op: 'packList' }),
    sets: () => ask<string[]>({ op: 'sets' }),
    stats: () => structuredClone(lastStats),
    readStats: async () => (lastStats = await ask<PackSourceStats>({ op: 'stats' })),
    fail(reason) {
      failed = reason;
      for (const w of waiting.values()) w.reject(new Error(reason));
      waiting.clear();
    },
    connect() {
      const { port1, port2 } = makeChannel();
      port.postMessage({ t: 'connect', port: port2 } satisfies ToReader, [port2]);
      return port1;
    },
  };
}

// ------------------------------------------------------------------------------------------------ the page's reader
/** The description of a pack source (the `pack` kind of `TileSourceSpec`). */
export interface PackSpec {
  packListUrl: string;
  cache?: { kind: 'opfs'; maxBytes: number } | null;
  /** Bytes of recent reads the reader keeps in memory. */
  memoryBytes?: number;
}

let factory: ((spec: PackSpec) => (PackReaderClient & { connect(): ReaderPort }) | null) | null = null;

/**
 * How this context gets THE reader of a pack description (a browser page installs it: src/render/terrain/
 * sharedReader.ts starts one reader worker per description and hands out clients of it). `createTileSource` asks
 * here first; without a factory (Node, a worker) it makes a pack source of its own, as before.
 */
export function setPackReaderFactory(f: typeof factory): void {
  factory = f;
}

/** The page's reader for `spec`, or null where there is none. */
export function packReaderFor(spec: PackSpec): (PackReaderClient & { connect(): ReaderPort }) | null {
  return factory ? factory(spec) : null;
}

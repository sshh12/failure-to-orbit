/**
 * The shard host, the process's side: it starts the shard's worker isolate on demand, hands it what it is told in
 * batches (one per flush interval, `LINK_FLUSH_MS`), and passes on what the isolate says.
 */
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { FromShard, ToShard } from '../link/messages';
import { portLink, type LinkEnd } from '../link/port';
import { ISOLATE_KIND } from './entry';
import type { IsolateInit } from './isolate';
import { supplyOf, type TileOrigin } from './tiles';
import { whereIs, type Whereabouts } from './whereabouts';

/** What an isolate is started with, its tiles by where this process has them from (`./tiles.ts`). */
export type ShardInit = Omit<IsolateInit, 'kind' | 'tiles'> & { tiles: TileOrigin };

export interface ShardHostOptions {
  init: ShardInit;
  flushMs: number;
  /** The isolate's old-generation heap limit, MB (a worker isolate's budget is 200 MB plus what it holds of islands; 16.2). */
  heapLimitMb: number;
  onMessage: (message: FromShard) => void;
  /** The isolate ended (its exit code; an operator's fault command, an error). */
  onExit: (code: number) => void;
  /** The process's side of the link is timed (the main thread's time in the link's containers: `../meter.ts`). */
  timed?: (section: 'link.pack' | 'link.unpack', ms: number) => void;
}

export class ShardHost {
  private worker: Worker | null = null;
  private link: LinkEnd<FromShard, ToShard> | null = null;
  private queue: ToShard[] = [];
  private timer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly opts: ShardHostOptions) {}

  get running(): boolean {
    return this.worker !== null;
  }

  get stats(): LinkEnd<FromShard, ToShard>['stats'] | null {
    return this.link?.stats ?? null;
  }

  start(): void {
    if (this.worker) return;
    // One bundle in the image and on the stack (`main.mjs`: a worker runs the same file); the sources under tsx otherwise.
    const self = fileURLToPath(import.meta.url);
    const bundled = !self.endsWith('.ts');
    const file = bundled ? self : path.join(path.dirname(self), 'entry.ts');
    const { tiles, transfer } = supplyOf(this.opts.init.tiles);
    const worker = new Worker(file, {
      workerData: { ...this.opts.init, tiles, kind: ISOLATE_KIND } satisfies IsolateInit,
      transferList: transfer,
      execArgv: bundled ? [] : ['--import', 'tsx'],
      resourceLimits: { maxOldGenerationSizeMb: this.opts.heapLimitMb },
    });
    this.worker = worker;
    const link = portLink<FromShard, ToShard>(worker, this.opts.timed);
    this.link = link;
    link.onBatch((messages) => {
      // (What an isolate that was ended had still on its way is not the next one's.)
      if (this.worker !== worker) return;
      for (const m of messages) this.opts.onMessage(m);
    });
    worker.on('error', (e) => this.opts.onMessage({ t: 'fatal', error: e.message }));
    worker.on('exit', (code) => {
      if (this.worker !== worker) return;
      this.worker = null;
      this.link = null;
      this.opts.onExit(code);
    });
  }

  /** Something for the shard: it leaves with the next batch. `now`: the batch leaves at once (a start, a freeze). */
  send(message: ToShard, now = false): void {
    this.queue.push(message);
    if (now) this.flush();
    else if (this.timer === null) this.timer = setTimeout(() => this.flush(), this.opts.flushMs);
  }

  flush(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    if (this.queue.length === 0 || !this.link) return;
    const batch = this.queue;
    this.queue = [];
    this.link.send(batch);
  }

  /** Where the isolate stands, though its thread be held; null when it has none or gives no answer in time. */
  whereabouts(withinMs: number): Promise<Whereabouts | null> {
    return this.worker ? whereIs(this.worker.threadId, withinMs) : Promise.resolve(null);
  }

  /** End the isolate without a word (the operator's fault command; the end of a drain). */
  async terminate(): Promise<void> {
    const w = this.worker;
    this.worker = null;
    this.link = null;
    if (this.timer !== null) clearTimeout(this.timer);
    this.timer = null;
    this.queue = [];
    if (w) await w.terminate();
  }
}

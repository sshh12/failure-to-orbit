/**
 * The ocean's pipelines, none of which is created in a frame (the four of the near
 * field were made at their first use, and the display stood for 8.6 to 10.4 s the first time the sea was seen
 * from low down).
 *
 * Every pipeline of the package is added here in the feature's `init`; the first `ready()` (the end of `init`)
 * starts the creation of all of them ahead and asynchronously (`shaders.warm`: `create...PipelineAsync` on the
 * browser's worker threads, counted by `pendingCompilations()`, waited for by `renderer.warm()` and by the boot's
 * status line). A frame asks `ready()` before it uses any of them:
 *
 *  - true: every pipeline is built from the chunks as they are now, and its `get()` creates nothing;
 *  - false: one is not built yet, or a chunk it includes was replaced since (another feature's `init`, a change
 *    of the quality level, a body list with another ocean in it). The creation of what is missing has been
 *    started, asynchronously again; the frame draws the far form of the sea meanwhile (the feature publishes its
 *    near field inactive: the terrain keeps its sea-level sheet and the deferred lighting shades it with
 *    `brdf_water`, as from above the near field) and the feature reports busy.
 *
 * `Tracked` does not say whether its value is current, and its `get()` would build on the spot, so the set keeps
 * the library's own record beside it: the chunks each run of a build included, with their versions at that run
 * (every module of a build goes through `module`, which notes them), adopted as the built value's whenever the
 * item's `generation` has moved.
 */
import type { CoreShaderLibrary, Tracked } from '@/render/core';

/** Creates a shader module through the library (`#include` expansion, error reports) and notes its chunks. */
export type ModuleOf = (label: string, wgsl: string) => GPUShaderModule;

interface Entry {
  item: Tracked<unknown>;
  /** The chunks the latest run of the build included, with their versions at that run. */
  seen: Map<string, number>;
  /** The same of the run whose value the item holds; null = never built. */
  built: Map<string, number> | null;
  generation: number;
}

export class OceanPipelines {
  private readonly entries: Entry[] = [];
  /** A creation ahead is under way. */
  private running = false;
  /** A build threw: reported once, nothing is started again (the far form is drawn). */
  private failed = false;

  constructor(
    private readonly lib: CoreShaderLibrary,
    private readonly report: (message: string) => void,
  ) {}

  /** A pipeline (or several) built from modules made with `module`. Its `get()` is for frames that asked `ready()`. */
  add<T>(build: (module: ModuleOf) => T): Tracked<T> {
    const entry: Entry = { item: null as unknown as Tracked<unknown>, seen: new Map(), built: null, generation: 0 };
    const module: ModuleOf = (label, wgsl) => {
      try {
        for (const n of this.lib.expand(label, wgsl).includes) entry.seen.set(n, this.lib.chunkVersion(n));
      } catch {
        // An unknown chunk: createModule reports it.
      }
      return this.lib.createModule(label, wgsl);
    };
    const item = this.lib.tracked(() => {
      entry.seen = new Map();
      return build(module);
    });
    entry.item = item;
    entry.generation = item.generation;
    this.entries.push(entry);
    return item;
  }

  /** Adopt the record of every build that has run for keeps since the last look. */
  private adopt(): void {
    for (const e of this.entries) {
      if (e.item.generation === e.generation) continue;
      e.generation = e.item.generation;
      e.built = e.seen;
    }
  }

  /** Every pipeline is built from the chunks as they are now. Starts nothing. */
  current(): boolean {
    // (A run for the creation ahead replaces `seen` without building: nothing is adopted while one is under way;
    // its end adopts.)
    if (!this.running) this.adopt();
    for (const e of this.entries) {
      if (e.built === null) return false;
      for (const [n, v] of e.built) if (this.lib.chunkVersion(n) !== v) return false;
    }
    return true;
  }

  /** `current()`; when not, the creation ahead of what is missing is started (once: it follows replaced chunks itself). */
  ready(): boolean {
    if (this.current()) return true;
    if (this.running || this.failed) return false;
    this.running = true;
    const done = (): void => {
      this.running = false;
      this.adopt();
    };
    this.lib.warm(this.entries.map((e) => e.item)).then(done, (e: unknown) => {
      done();
      this.failed = true;
      this.report(`ocean: a pipeline could not be built: ${e instanceof Error ? e.message : String(e)}`);
    });
    return false;
  }

  /** Nothing is being created and nothing will be: the pipelines are current, or a build failed. */
  settled(): boolean {
    return !this.running && (this.failed || this.current());
  }

  /**
   * Build now, on the spot, whatever is not current: for a debug hook that has just replaced a chunk between two
   * frames and whose caller measures the next frame (never called from a frame).
   */
  buildNow(): void {
    this.failed = false;
    for (const e of this.entries) e.item.get();
    if (!this.running) this.adopt();
  }
}

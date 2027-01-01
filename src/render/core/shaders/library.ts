/**
 * WGSL chunk registry: `#include "name"` expansion (each chunk at most once per module), compile-error
 * capture, dependency tracking so that re-registering a chunk rebuilds the pipelines that include it, and
 * `warm`: the pipelines of tracked builds created ahead, off the main thread.
 */
import type { ShaderLibrary } from '@/core/contracts/render';

export interface ExpandResult {
  code: string;
  /** Names of every chunk pulled in, in inclusion order. */
  includes: string[];
}

const INCLUDE_RE = /^[ \t]*#include[ \t]+"([^"]+)"[ \t]*$/gm;

/** Pure include expansion (unit-tested without a GPU). Throws on unknown chunks. */
export function expandIncludes(source: string, chunks: ReadonlyMap<string, string>, label = 'shader'): ExpandResult {
  const included: string[] = [];
  const seen = new Set<string>();
  const expand = (text: string, stack: string[]): string =>
    text.replace(INCLUDE_RE, (_m, name: string) => {
      if (seen.has(name)) return `// (already included: ${name})`;
      const chunk = chunks.get(name);
      if (chunk === undefined) throw new Error(`${label}: unknown shader chunk "${name}"${stack.length ? ` (included from ${stack.join(' > ')})` : ''}`);
      seen.add(name);
      included.push(name);
      return `// ---- begin chunk ${name}\n${expand(chunk, [...stack, name])}\n// ---- end chunk ${name}`;
    });
  return { code: expand(source, []), includes: included };
}

/** A lazily (re)built value that depends on shader chunks: rebuilt when any chunk it included is replaced. */
export interface Tracked<T> {
  get(): T;
  /** Changes whenever the value was rebuilt (lets owners rebuild bind groups that reference layouts). */
  readonly generation: number;
}

export interface CoreShaderLibrary extends ShaderLibrary {
  has(name: string): boolean;
  /** Monotonic version of one chunk (0 = never registered). */
  chunkVersion(name: string): number;
  /** Expanded source of a module (for diagnostics and tests). */
  expand(label: string, wgsl: string): ExpandResult;
  /**
   * Build something from shader modules (typically a pipeline) and rebuild it automatically when a chunk
   * that any `createModule` call inside `build` included is registered again.
   */
  tracked<T>(build: () => T): Tracked<T>;
  /**
   * Shader work that is outstanding: modules whose compilation info has not arrived yet, and pipelines that
   * `warm` is creating (with the `warm` calls that have not built their items yet). 0 = nothing is compiling.
   */
  pendingCompilations(): number;
  /** The same with the number of modules and pipelines started so far, for a progress display. */
  compilations(): { pending: number; total: number };
  /**
   * Create the pipelines of these tracked items ahead, off the main thread, and then build the items.
   * `await shaders.warm([a, b, c])` stands where `a.get(); b.get(); c.get();`
   * stood at the end of an `init`: the items are built when it resolves, and what `get()` returns is what it
   * would have returned without it.
   *
   * How: each item's build is run once without keeping its result, with the device's `createRenderPipeline`
   * and `createComputePipeline` replaced for the length of that call by functions that start
   * `create...PipelineAsync` with the same descriptor; when those have resolved (all items' pipelines compile
   * in parallel on the browser's worker threads while the main thread is free), every item is built by its
   * ordinary `get()`, whose synchronous creations the device answers from its pipeline cache. A build must
   * therefore be repeatable, which it already is: it runs again whenever one of its chunks is replaced. A
   * build that reads from a pipeline it has just created (`getBindGroupLayout`) is run again once that
   * pipeline exists, as often as it takes; so is a build one of whose chunks was replaced while its
   * pipelines were being created (another feature's `init` ran meanwhile): the pipelines of the new source
   * are created ahead as well. An item that is built already costs nothing; a creation that fails
   * asynchronously is left to `get()`, which reports it as it always did; on a device without the
   * asynchronous calls `warm` is the plain `get()`s.
   *
   * A CHUNK REPLACED WHILE AN ITEM'S PIPELINES ARE BEING CREATED IS FOLLOWED AT ONCE: the
   * creation of the new source begins at the registration, beside the stale one, which the browser cannot
   * take back; the stale one is not waited for, it no longer counts as outstanding, and its result is dropped
   * when it comes. (It was waited for: the cold start's run c12 had the deferred lighting created twice, one
   * behind the other, 3 to 4 s each.)
   *
   * Not awaited, the call starts the creations and the items are built when they are there; an owner that
   * calls `get()` earlier (a frame is rendered first) builds synchronously, as without `warm`.
   */
  warm(items: readonly Tracked<unknown>[]): Promise<void>;
  /**
   * These chunks are DEFAULTS: source the core registers so that every module compiles, which a feature that
   * is present replaces with its own in its `init` (the BRDFs of land, regolith and water, which the
   * deferred lighting includes). What `hold` is about.
   */
  declareDefaults(names: readonly string[]): void;
  /**
   * The host starts features side by side and some of them replace defaults (`hold`); every feature of the
   * stage has registered its chunks (`release`). BETWEEN THE TWO, `warm` ONLY NOTES an item whose build
   * includes a default - whether a feature has replaced that default yet or not: the library cannot know who
   * else will - and creates nothing for it; `release` starts what was noted, at once. So a pipeline that
   * includes defaults is created once, from the sources of the stage, and not first from a default that a
   * start of the same stage is about to replace. Items without defaults are created as always, and so is
   * everything outside a hold: a chunk registered after `release` is followed as described at `warm`.
   * A `warm` that holds a noted item counts as outstanding work (`pendingCompilations`), and `get()` of such
   * an item builds on the spot, as it always does. Calls do not nest: one `release` ends the hold.
   */
  hold(): void;
  release(): void;
  /** Between `hold` and `release`. */
  readonly holding: boolean;
  /** Resolves when every `warm` started so far has finished, whether it succeeded or not. */
  warmed(): Promise<void>;
  /**
   * Resolves when THE PIPELINES THE CALLER NAMES exist: every pipeline that a `warm` under way has asked for
   * and whose label `named` accepts has been created, and when all of a `warm`'s creations have ended, its
   * items are built. What else is being created ahead goes on behind the caller's back: it is not waited for
   * (the cold start's run c14: the first frame waited 2.7 s for a pipeline of the near sea that the menu's
   * orbit never draws). For a host that draws its first picture with some of the pipelines begun so far.
   *
   * What it knows a pipeline by is the label of its descriptor. An item that is only noted (`hold`) has shown
   * no label yet and is waited for; a pipeline that a build asks for in a later round only (one that reads
   * from a pipeline it has just created) is known when that round has run. A `warm` whose named pipelines
   * exist while others of the same call are still on their way is not waited for: an owner that asks for a
   * named item of it then (`get()`) is answered from the device's cache - but a `PipelineSet` is ready as a
   * whole, so name every pipeline of a set or none.
   */
  warmedOnly(named: (label: string) => boolean): Promise<void>;
  /** Whether `warmedOnly(named)` would wait now, or a module's compilation info is still to come. */
  compilingOnly(named: (label: string) => boolean): boolean;
  /**
   * From now on `warm` waits for a `turn` whenever it has handed the device a portion of source. The browser reads a module's source on the
   * thread that also puts pictures on the screen: while another renderer is shown, all of a feature's at once would hold that one up. Null:
   * everything at once.
   */
  paceBy(turn: (() => Promise<void>) | null): void;
  /** Pipelines `warm` is creating now and has started creating so far, for a progress display. */
  warming(): { pending: number; total: number };
}

/** Thrown by the stand-in for a pipeline that `warm` has started and a build reads from before it exists. */
const NOT_CREATED_YET = Symbol('pipeline not created yet');
/** Thrown inside a run for `warm` by a module that includes a default while the library holds: the item is only noted. */
const NOTED = Symbol('includes a default while the library holds');

/** Stands for a pipeline whose asynchronous creation is running: it can be passed around, not read. */
function standIn(): unknown {
  return new Proxy(
    {},
    {
      get(_target, key) {
        if (typeof key === 'symbol') return undefined;
        throw NOT_CREATED_YET;
      },
    },
  );
}

/**
 * A build is run again after the pipelines it found have been created at most this often (a pipeline read by
 * its own build); after that `get()` builds what is missing synchronously. A chunk replaced meanwhile begins
 * the count anew: the pipelines are those of another source.
 */
const WARM_ROUNDS = 8;

/** Characters of source between two turns (`paceBy`): about two pictures' time on a fast computer. */
const PORTION = 120_000;

type AnyPipeline = GPURenderPipeline | GPUComputePipeline;
interface WarmEntry {
  promise: Promise<void>;
  pipeline: AnyPipeline | null;
  /** The creation has ended, whichever way. */
  settled: boolean;
  /** Of a source that was replaced meanwhile: not waited for, not counted, its result not kept. */
  dropped: boolean;
}
/** What `warm` knows of one tracked item. */
interface Item {
  build: () => unknown;
  /** Built and none of its chunks replaced since. */
  current: () => boolean;
}
interface DryRun {
  entries: WarmEntry[];
  index: number;
  started: number;
  /** A module of the build includes a default while the library holds: nothing more is made for the item. */
  noted: boolean;
}
/** One item of a `warm` call: the pipelines found for it, and the chunk versions they were found with. */
interface WarmWork {
  item: Item;
  entries: WarmEntry[];
  deps: Map<string, number>;
  done: boolean;
  /** Runs of the build since the item's chunks were as they are (WARM_ROUNDS). */
  rounds: number;
  /** Includes a default and the library holds: waits for `release`. */
  noted: boolean;
  /** The label of every pipeline the item's build has asked for so far (`warmedOnly`). */
  labels: Set<string>;
}
/** One `warm` call under way: its items, and whether it has ended. */
interface WarmRun {
  work: WarmWork[];
  ended: boolean;
}

export interface ShaderLibraryOptions {
  /** False: `warm` creates nothing ahead, it is the plain `get()`s (RendererOptions.pipelineWarm). Default true. */
  warm?: boolean;
}

export function createShaderLibrary(device: GPUDevice, reportError: (message: string) => void, options: ShaderLibraryOptions = {}): CoreShaderLibrary {
  const chunks = new Map<string, string>();
  const versions = new Map<string, number>();
  let pending = 0;
  let total = 0;
  let tracking: Set<string> | null = null;

  const items = new WeakMap<object, Item>();
  /** Set while a build runs for `warm` only: nothing it makes is kept. */
  let dry: DryRun | null = null;
  /** `warm` calls in flight; while there are any, a module of the same label and source is created once. */
  let warms = 0;
  const warmModules = new Map<string, GPUShaderModule>();
  let warmPending = 0;
  let warmTotal = 0;
  /** `paceBy`, the turn that is waited for, and how much source was handed over since the last. */
  let turn: (() => Promise<void>) | null = null;
  let awaited: Promise<void> | null = null;
  let handed = 0;
  const portion = (): Promise<void> =>
    (awaited ??= turn!().then(() => {
      awaited = null;
      handed = 0;
    }));
  let allWarm: Promise<void> = Promise.resolve();
  /** The chunks that are defaults (`declareDefaults`), and whether the host holds (`hold` / `release`). */
  const defaults = new Set<string>();
  let holding = false;
  /** The `warm` runs that wait: woken by a registration and by `release`. */
  const wakers: (() => void)[] = [];
  const wake = (): void => {
    for (const w of wakers.splice(0)) w();
  };
  /** The `warm` calls under way, and those who wait for some of their pipelines (`warmedOnly`): told of every step. */
  const runs = new Set<WarmRun>();
  const watchers: (() => void)[] = [];
  const stepped = (): void => {
    for (const w of watchers.splice(0)) w();
  };

  /**
   * Run the item's build with the device's synchronous pipeline creation replaced; returns how many
   * asynchronous creations it started, and notes the chunks the build included with their versions.
   */
  const dryRun = (w: WarmWork): number => {
    const state: DryRun = { entries: w.entries, index: 0, started: 0, noted: false };
    const patched = device as unknown as Record<string, unknown>;
    const intercept = <D extends { label?: string }>(create: (descriptor: D) => Promise<AnyPipeline>) => (descriptor: D): unknown => {
      w.labels.add(descriptor.label ?? '');
      const known = state.entries[state.index++];
      if (known) return known.pipeline ?? standIn();
      const entry: WarmEntry = { promise: Promise.resolve(), pipeline: null, settled: false, dropped: false };
      warmPending++;
      warmTotal++;
      const settle = (): void => {
        entry.settled = true;
        // (A dropped creation left the count when it was dropped.)
        if (!entry.dropped) warmPending--;
        stepped();
      };
      entry.promise = create(descriptor).then(
        (p) => {
          settle();
          if (!entry.dropped) entry.pipeline = p;
        },
        // Left to the synchronous creation in get(), which reports the error where it always was reported.
        settle,
      );
      state.entries.push(entry);
      state.started++;
      return standIn();
    };
    const names = ['createRenderPipeline', 'createComputePipeline'] as const;
    const saved = names.map((n) => Object.getOwnPropertyDescriptor(device, n));
    patched.createRenderPipeline = intercept((d: GPURenderPipelineDescriptor) => device.createRenderPipelineAsync(d));
    patched.createComputePipeline = intercept((d: GPUComputePipelineDescriptor) => device.createComputePipelineAsync(d));
    const outerTracking = tracking;
    const included = new Set<string>();
    tracking = included;
    dry = state;
    try {
      w.item.build();
    } catch {
      // A pipeline that does not exist yet was read (the next round has it), a module includes a default
      // while the library holds (the item is noted), or the build itself failed (get() will throw the same
      // error where the owner expects it).
    } finally {
      dry = null;
      tracking = outerTracking;
      names.forEach((n, i) => {
        const d = saved[i];
        if (d) Object.defineProperty(device, n, d);
        else delete patched[n];
      });
    }
    w.deps = new Map([...included].map((n) => [n, versions.get(n) ?? 0]));
    w.noted = state.noted;
    return state.started;
  };

  /** One of the chunks the item's pipelines were found with has been registered again. */
  const replaced = (w: WarmWork): boolean => {
    for (const [n, v] of w.deps) if ((versions.get(n) ?? 0) !== v) return true;
    return false;
  };
  /** The item's creations are of a source that is no more: those on their way are not waited for or counted. */
  const drop = (w: WarmWork): void => {
    for (const e of w.entries) {
      if (e.settled || e.dropped) continue;
      e.dropped = true;
      warmPending--;
    }
    w.entries = [];
  };

  /** Is a pipeline that `named` accepts still to be created or built by a `warm` under way? */
  const waitsFor = (named: (label: string) => boolean): boolean => {
    const mine = (w: WarmWork): boolean => w.noted || [...w.labels].some(named);
    for (const run of runs) {
      if (run.ended) continue;
      const live = run.work.filter((w) => !w.done && !w.item.current());
      // Its named pipelines are being created (or it holds an item that is only noted, whose pipelines
      // nobody knows yet); or every creation of it has ended and it is about to build its items, some of
      // them named. A run whose named pipelines exist and whose others are still on their way is not
      // waited for: an owner that asks for a named item is answered from the device's cache.
      if (live.some(mine) || (live.length === 0 && run.work.some(mine))) return true;
    }
    return false;
  };

  const lib: CoreShaderLibrary = {
    register(name, wgsl) {
      chunks.set(name, wgsl);
      versions.set(name, (versions.get(name) ?? 0) + 1);
      // A run for `warm` whose item includes the chunk begins the new source now.
      wake();
    },
    declareDefaults(names) {
      for (const n of names) defaults.add(n);
    },
    hold() {
      holding = true;
    },
    release() {
      if (!holding) return;
      holding = false;
      wake();
    },
    get holding() {
      return holding;
    },
    has: (name) => chunks.has(name),
    chunkVersion: (name) => versions.get(name) ?? 0,
    expand: (label, wgsl) => expandIncludes(wgsl, chunks, label),
    createModule(label, wgsl) {
      let expanded: ExpandResult;
      try {
        expanded = expandIncludes(wgsl, chunks, label);
      } catch (e) {
        reportError(`shader ${label}: ${(e as Error).message}`);
        expanded = { code: '', includes: [] };
      }
      if (tracking) for (const n of expanded.includes) tracking.add(n);
      // A run for `warm` while the host holds: a module that includes a default is not made (its source is
      // about to be replaced) and the item is only noted - the chunks it included so far are its record.
      if (dry && holding && expanded.includes.some((n) => defaults.has(n))) {
        dry.noted = true;
        throw NOTED;
      }
      // During a warm the same module is asked for twice (the run that finds the pipelines, then get()):
      // one module, one compilation, one report of its errors.
      const key = warms > 0 ? `${label}\n${expanded.code}` : null;
      const known = key === null ? undefined : warmModules.get(key);
      if (known) return known;
      handed += expanded.code.length;
      const module = device.createShaderModule({ label, code: expanded.code });
      if (key !== null) warmModules.set(key, module);
      pending++;
      total++;
      module.getCompilationInfo().then(
        (info) => {
          pending--;
          const lines = expanded.code.split('\n');
          for (const m of info.messages) {
            if (m.type !== 'error') continue;
            const src = lines[m.lineNum - 1]?.trim() ?? '';
            reportError(`shader compile error in ${label}:${m.lineNum}:${m.linePos}: ${m.message}  >>  ${src}`);
          }
        },
        () => {
          pending--;
        },
      );
      return module;
    },
    tracked<T>(build: () => T): Tracked<T> {
      let value: T | undefined;
      let built = false;
      let deps = new Map<string, number>();
      const current = (): boolean => {
        if (!built) return false;
        for (const [n, v] of deps) if ((versions.get(n) ?? 0) !== v) return false;
        return true;
      };
      const t = {
        generation: 0,
        get(): T {
          if (current()) return value as T;
          // Inside another item's run for `warm`: its pipelines belong to that run, nothing is kept here.
          if (dry) return build();
          const outer = tracking;
          const mine = new Set<string>();
          tracking = mine;
          try {
            value = build();
          } finally {
            tracking = outer;
          }
          if (outer) for (const n of mine) outer.add(n);
          deps = new Map([...mine].map((n) => [n, versions.get(n) ?? 0]));
          built = true;
          t.generation++;
          return value as T;
        },
      };
      items.set(t, { build, current });
      return t;
    },
    pendingCompilations: () => pending + Math.max(warmPending, warms > 0 ? 1 : 0),
    compilations: () => ({ pending: pending + Math.max(warmPending, warms > 0 ? 1 : 0), total: total + warmTotal }),
    warm(list) {
      const me: WarmRun = { work: [], ended: false };
      runs.add(me);
      const run = (async (): Promise<void> => {
        warms++;
        try {
          const canWarm = options.warm !== false && typeof device.createRenderPipelineAsync === 'function' && typeof device.createComputePipelineAsync === 'function';
          const work: WarmWork[] = [];
          for (const t of list) {
            const item = items.get(t);
            if (canWarm && item && !item.current()) work.push({ item, entries: [], deps: new Map(), done: false, rounds: 0, noted: false, labels: new Set() });
          }
          me.work = work;
          for (;;) {
            for (const w of work) {
              while (turn && handed > PORTION) await portion();
              // Built meanwhile by its owner (a frame was rendered): nothing left to find.
              if (w.item.current()) continue;
              // A chunk of the build was replaced while its pipelines were being created: those are of the
              // old source and are let go; the ones of the new are found now.
              if (replaced(w)) {
                drop(w);
                w.done = false;
                w.rounds = 0;
                w.noted = false;
              }
              if (w.done) continue;
              // Noted and the host still holds: nothing is made until it releases.
              if (w.noted && holding) continue;
              // Its creations are on their way: the build is run again when they are there.
              if (w.entries.some((e) => !e.settled)) continue;
              if (w.rounds >= WARM_ROUNDS) {
                w.done = true;
                continue;
              }
              const started = dryRun(w);
              if (w.noted) continue;
              w.rounds++;
              if (started === 0) w.done = true;
            }
            stepped();
            const live = work.filter((w) => !w.done && !w.item.current());
            if (live.length === 0) break;
            // Until the creations of ONE item that are on their way have all ended (its build is run again
            // then, whatever the other items' creations do) - or a chunk is registered, or the host
            // releases, whichever comes first: the loop then looks again.
            const creations = live.map((w) => w.entries.filter((e) => !e.settled).map((e) => e.promise)).filter((list) => list.length > 0);
            let waker = (): void => {};
            const woken = new Promise<void>((resolve) => {
              waker = resolve;
              wakers.push(resolve);
            });
            await Promise.race([...creations.map((list) => Promise.all(list)), woken]);
            const at = wakers.indexOf(waker);
            if (at >= 0) wakers.splice(at, 1);
          }
          // The pipelines exist: the ordinary builds find them in the device's cache, which holds a pipeline
          // only while something refers to it - `work` does until the builds have run.
          for (const t of list) t.get();
          work.length = 0;
        } finally {
          warms--;
          if (warms === 0) warmModules.clear();
          me.ended = true;
          runs.delete(me);
          stepped();
        }
      })();
      allWarm = Promise.allSettled([allWarm, run]).then(() => undefined);
      return run;
    },
    warmed: () => allWarm,
    async warmedOnly(named) {
      while (waitsFor(named)) await new Promise<void>((resolve) => watchers.push(resolve));
    },
    compilingOnly: (named) => pending > 0 || waitsFor(named),
    paceBy(next) {
      turn = next;
      handed = 0;
    },
    warming: () => ({ pending: warmPending, total: warmTotal }),
  };
  return lib;
}

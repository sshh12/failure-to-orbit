/**
 * Driving the menu path by keyboard (src/app/menu.ts over src/shell), shared by the specs that go through the
 * menu: tests/browser/app/menu.spec.ts and the browser mission started from the title (tests/browser/mission).
 * Every wait is on the menu's own state (`window.__menu.hooks()`), never on a time.
 */
import type { Page } from '@playwright/test';

export interface MenuHooks {
  state: string;
  main: string;
  focus: string | null;
  practice: boolean;
  spawn: string;
  modal: string | null;
  owns: boolean;
  opening: string;
  flown: string | null;
  context: string;
  homeSite: string;
  homePad: string;
  hero: { subject: string; gliding: boolean; arriving: boolean };
  /** The turntable's display craft (a presentation vessel the universe does not hold), while the menu shows one. */
  display: { vehicleId: string; padId: string; explode: number; want: number } | null;
  transit: { u: number; holding: boolean; acknowledged: boolean; site: string; pad: string } | null;
  lastTransit: { steps: number[]; bounds: number[]; frameMs: number[]; handOverEv: number; handOverTarget: number; site: string; pad: string; ground: 'awaited' | 'in' | 'late' } | null;
  /** The shell's next screens rastered ahead while the title stands (shell-menu-12): its state, the screens, and when (the page's clock, ms) they went in and came out. */
  warm?: { state: string; screens: string[]; pictures: number; shownAt: number | null; removedAt: number | null };
}

export const hooks = (page: Page): Promise<MenuHooks> => page.evaluate(() => window.__menu!.hooks() as unknown as MenuHooks);
export const waitMain = (page: Page, main: string, timeout = 60_000): Promise<unknown> => page.waitForFunction((m) => (window.__menu?.hooks() as { main?: string } | undefined)?.main === m, main, { polling: 100, timeout });
export const waitState = (page: Page, state: string, timeout = 60_000): Promise<unknown> => page.waitForFunction((s) => (window.__menu?.hooks() as { state?: string } | undefined)?.state === s, state, { polling: 100, timeout });
export const settle = (page: Page, frames = 40): Promise<void> => page.evaluate((n) => window.__test!.waitFrames(n), frames);

/**
 * The camera has arrived at the screen's hero: no glide, and the exposure where the screen wants it. (Not "the
 * renderer is idle": a turntable that turns streams ground for as long as it turns.) A camera that does not
 * arrive fails with what the host says of it.
 */
export async function heroSettled(page: Page): Promise<void> {
  try {
    await page.waitForFunction(() => {
      const h = (window.__menu!.hooks() as { hero: { gliding: boolean; arriving: boolean } }).hero;
      return !h.gliding && !h.arriving;
    }, undefined, { polling: 200, timeout: 60_000 });
  } catch {
    const h = await hooks(page);
    const exposure = await page.evaluate(() => window.__app!.exposure());
    throw new Error(`the menu's camera did not arrive at ${h.state}: hero ${JSON.stringify(h.hero)}, exposure EV ${exposure.ev100.toFixed(2)} for a target of ${exposure.targetEv100.toFixed(2)}`);
  }
  await settle(page, 30);
}

/**
 * On "Choose a craft": move the focus to the craft `vehicleId` with the arrow keys (the list's row `vehicle-<id>`),
 * as a player would. The list opens on the beginner's craft (easiest first, since 864e750b every vehicle of the
 * fleet is offered): a spec that means a given craft names it here. Throws when the row is not reached.
 */
export async function focusCraft(page: Page, vehicleId: string): Promise<void> {
  const want = `vehicle-${vehicleId}`;
  for (const dir of ['ArrowDown', 'ArrowUp']) {
    for (let i = 0; i < 16; i++) {
      if ((await hooks(page)).focus === want) return;
      await page.keyboard.press(dir);
      await settle(page, 4);
    }
  }
  if ((await hooks(page)).focus !== want) throw new Error(`"Choose a craft": the row ${want} was not reached with the arrow keys (focus ${(await hooks(page)).focus})`);
}

/** Press a key and say where the menu stands afterwards (a flow is read from the log when it goes another way). */
export async function key(page: Page, code: string, expectState?: string): Promise<MenuHooks> {
  await page.keyboard.press(code);
  if (expectState) await waitState(page, expectState, 30_000).catch(async () => Promise.reject(new Error(`after ${code} the menu is at ${JSON.stringify((await hooks(page)).state)} (focus ${(await hooks(page)).focus}, card ${(await hooks(page)).modal}), not at ${expectState}`)));
  await settle(page, 6);
  const h = await hooks(page);
  console.log(`  ${code} -> ${h.state}, focus ${h.focus}${h.modal ? `, card ${h.modal}` : ''}, spawn ${h.spawn}`);
  return h;
}

/**
 * WHAT THE RENDERER MAKES, AND WHEN (call before the page is opened): every shader module and pipeline the page
 * creates is kept with its label and the moment. A pipeline made synchronously at its first use is compiled
 * inside the frame that first draws with it: the display stands still for as long as the compile takes, and no
 * script shows it (a frame of 8.6 to 10.4 s at the first craft in the scene, runs m2).
 */
export async function recordGpuMade(page: Page, opts: { textures?: boolean } = {}): Promise<void> {
  await page.addInitScript((textures) => {
    const made: { kind: string; label: string; at: number }[] = [];
    (window as unknown as { __gpuMade: typeof made }).__gpuMade = made;
    const created: { label: string; from: number; to: number | null; ok: boolean }[] = [];
    (window as unknown as { __gpuCreated: typeof created }).__gpuCreated = created;
    const proto = (globalThis as unknown as { GPUDevice?: { prototype: Record<string, (this: unknown, d: { label?: string }) => unknown> } }).GPUDevice?.prototype;
    if (!proto) return;
    // (`textures`: every texture the page creates as well, with its size - a stall with no script in it may be
    // the GPU process allocating one.)
    for (const kind of ['createShaderModule', 'createRenderPipeline', 'createRenderPipelineAsync', 'createComputePipeline', 'createComputePipelineAsync', ...(textures ? ['createTexture'] : [])]) {
      const create = proto[kind]!;
      proto[kind] = function (d) {
        const size = kind === 'createTexture' ? (d as { size?: number[] | { width: number; height?: number; depthOrArrayLayers?: number } }).size : undefined;
        const dims = size === undefined ? '' : ` ${Array.isArray(size) ? size.join('x') : `${size.width}x${size.height ?? 1}x${size.depthOrArrayLayers ?? 1}`}`;
        const at = performance.now();
        made.push({ kind, label: `${d.label ?? '(no label)'}${dims}`, at });
        const result = create.call(this, d);
        // A pipeline created asynchronously: WHEN IT EXISTED (`__gpuCreated`: its label, the moment it was asked
        // for and the moment its promise settled). The slowest of them is what a wait for "every pipeline made
        // ahead" waits for.
        if (kind.endsWith('Async')) {
          const entry = { label: d.label ?? '(no label)', from: at, to: null as number | null, ok: true };
          created.push(entry);
          (result as Promise<unknown>).then(
            () => void (entry.to = performance.now()),
            () => {
              entry.to = performance.now();
              entry.ok = false;
            },
          );
        }
        return result;
      };
    }
    if (!textures) return;
    // What is WRITTEN to textures, call by call (the terrain's tiles, the models' maps in bands, the cabin's
    // displays): the megapixels a frame hands the GPU process are its work too.
    const queue = (globalThis as unknown as { GPUQueue?: { prototype: Record<string, (this: unknown, ...args: unknown[]) => unknown> } }).GPUQueue?.prototype;
    if (!queue) return;
    for (const kind of ['writeTexture', 'copyExternalImageToTexture']) {
      const write = queue[kind]!;
      queue[kind] = function (...args: unknown[]) {
        const size = args[args.length - 1] as number[] | { width: number; height?: number; depthOrArrayLayers?: number } | undefined;
        const [w, h, n] = Array.isArray(size) ? [size[0] ?? 1, size[1] ?? 1, size[2] ?? 1] : [size?.width ?? 1, size?.height ?? 1, size?.depthOrArrayLayers ?? 1];
        // The destination texture's label after the size (whose the write is; the size stays
        // the second word of the line, which the read-outs sum as megapixels).
        const destination = (kind === 'writeTexture' ? args[0] : args[1]) as { texture?: { label?: string } } | undefined;
        made.push({ kind, label: `${w}x${h}x${n} ${destination?.texture?.label || '(no label)'}`, at: performance.now() });
        return write.apply(this, args);
      };
    }
  }, opts.textures === true);
}

/** What `recordGpuMade` has kept between two moments of the page's clock (ms), with the moment of each: "RenderPipeline <label>", "Texture <label> <size>". */
export async function gpuMadeBetween(page: Page, from: number, to: number): Promise<{ at: number; line: string }[]> {
  return page.evaluate(
    ([a, b]) => ((window as unknown as { __gpuMade?: { kind: string; label: string; at: number }[] }).__gpuMade ?? []).filter((m) => m.at > a! && m.at <= b!).map((m) => ({ at: m.at, line: `${m.kind.replace('create', '')} ${m.label}` })),
    [from, to],
  );
}

/** What `recordGpuMade` has kept since `since` (the page's clock, ms), as lines "ShaderModule <label>", "RenderPipeline <label>", "RenderPipelineAsync <label>"; `now` is the page's clock at the read. */
export async function gpuMadeSince(page: Page, since: number): Promise<{ now: number; lines: string[] }> {
  return page.evaluate((t) => {
    const made = (window as unknown as { __gpuMade?: { kind: string; label: string; at: number }[] }).__gpuMade ?? [];
    return { now: performance.now(), lines: made.filter((m) => m.at > t).map((m) => `${m.kind.replace('create', '')} ${m.label}`) };
  }, since);
}

/**
 * From here on, every task of 50 ms or more on the page's main thread is kept, whoever runs it (a frame of the
 * loop is one kind; a promise's continuation outside a frame, a worker's message, a timer are others the frame's
 * own timing cannot see), and the frame function's own breakdown starts again (`window.__app.cpuSlowest()`,
 * `rafIntervals()`).
 */
export async function watchMainThread(page: Page): Promise<void> {
  await page.evaluate(() => {
    window.__app!.resetCpu();
    const w = window as unknown as { __longTasks: { at: number; ms: number }[]; __longFrames: unknown[]; __watchAt: number; __longTaskObserver?: PerformanceObserver; __longFrameObserver?: PerformanceObserver };
    w.__longTasks = [];
    w.__longFrames = [];
    w.__watchAt = performance.now();
    w.__longTaskObserver?.disconnect();
    w.__longTaskObserver = new PerformanceObserver((list) => {
      for (const e of list.getEntries()) w.__longTasks.push({ at: e.startTime - w.__watchAt, ms: e.duration });
    });
    w.__longTaskObserver.observe({ entryTypes: ['longtask'] });
    // Chrome's long animation frames (a frame of 50 ms or more) name WHAT ran in them: each script of 5 ms or
    // more with its invoker (the frame callback, a worker's message, a promise's continuation, a timer) and its
    // source. A frame no script accounts for is the browser's own work (a collection, a compile, a paint).
    w.__longFrameObserver?.disconnect();
    if (PerformanceObserver.supportedEntryTypes.includes('long-animation-frame')) {
      interface Script { invoker: string; invokerType: string; sourceURL: string; sourceFunctionName: string; duration: number; forcedStyleAndLayoutDuration: number }
      w.__longFrameObserver = new PerformanceObserver((list) => {
        for (const e of list.getEntries() as unknown as { startTime: number; duration: number; blockingDuration: number; renderStart: number; styleAndLayoutStart: number; scripts: Script[] }[]) {
          const end = e.startTime + e.duration;
          w.__longFrames.push({
            at: e.startTime - w.__watchAt,
            ms: e.duration,
            blocking: e.blockingDuration,
            // The frame's three parts as Chrome states them: the tasks before the rendering began, the rendering's
            // own callbacks (the frame callbacks, the observers), and the style and layout that ended it.
            before: e.renderStart > 0 ? e.renderStart - e.startTime : e.duration,
            callbacks: e.renderStart > 0 && e.styleAndLayoutStart > 0 ? e.styleAndLayoutStart - e.renderStart : 0,
            styleAndLayout: e.styleAndLayoutStart > 0 ? end - e.styleAndLayoutStart : 0,
            scripts: e.scripts.map((s) => ({ invoker: s.invoker, type: s.invokerType, source: `${s.sourceURL.split('?')[0]!.split('/').slice(-3).join('/')}${s.sourceFunctionName ? ` ${s.sourceFunctionName}` : ''}`, ms: s.duration, layout: s.forcedStyleAndLayoutDuration })),
          });
        }
      });
      w.__longFrameObserver.observe({ type: 'long-animation-frame' });
    }
  });
}

/** A frame of 50 ms or more as Chrome's long-animation-frame entry states it: when (ms since the watch began), how long, and the scripts that ran in it. */
export interface LongFrame {
  at: number;
  ms: number;
  blocking: number;
  /** Its parts, ms: the tasks before the rendering began; the rendering's callbacks; the style and layout at its end (absent in a record made before these were kept). */
  before?: number;
  callbacks?: number;
  styleAndLayout?: number;
  scripts: { invoker: string; type: string; source: string; ms: number; layout: number }[];
}

/** A long frame in one line: its length and what ran in it, the longest script first. */
export function longFrameLine(f: LongFrame): string {
  const scripts = [...f.scripts].sort((a, b) => b.ms - a.ms).slice(0, 4).map((s) => `${s.ms.toFixed(0)} ms ${s.type} ${s.invoker} (${s.source})${s.layout >= 1 ? `, of which ${s.layout.toFixed(0)} ms forced layout` : ''}`);
  const named = f.scripts.reduce((a, s) => a + s.ms, 0);
  const parts = f.before !== undefined ? ` [before the rendering ${f.before.toFixed(0)} ms, its callbacks ${(f.callbacks ?? 0).toFixed(0)} ms, style and layout ${(f.styleAndLayout ?? 0).toFixed(0)} ms]` : '';
  return `${f.ms.toFixed(0)} ms at ${(f.at / 1000).toFixed(2)} s${parts}: ${scripts.join('; ') || 'no script of 5 ms or more'}${f.ms - named >= 10 ? `; ${(f.ms - named).toFixed(0)} ms in no script (the browser's own work: a collection, a compile, a paint)` : ''}`;
}

/** What `watchMainThread` has kept: the long tasks (ms since the watch began), the long frames with what ran in them, the display's frame intervals, and the frame function's slowest frames. */
export async function mainThreadSince(page: Page): Promise<{ tasks: { at: number; ms: number }[]; longFrames: LongFrame[]; intervals: number[]; slowest: { frame: number; total: number; stages: Record<string, number>; hooks: Record<string, number>; note: string }[]; afterFrame: { frame: number; ms: number }[]; spawnAnswerMs: number | null }> {
  return page.evaluate(() => ({
    // What ran after a frame function in its own task (promise continuations), and of it what the shell did with a launch's answer.
    afterFrame: window.__app!.cpuAfterFrame().slice(0, 4),
    spawnAnswerMs: (window.__menu?.hooks() as { spawnAnswerMs?: number | null } | undefined)?.spawnAnswerMs ?? null,
    tasks: (window as unknown as { __longTasks: { at: number; ms: number }[] }).__longTasks.slice(),
    longFrames: (window as unknown as { __longFrames: { at: number; ms: number; blocking: number; scripts: { invoker: string; type: string; source: string; ms: number; layout: number }[] }[] }).__longFrames.slice(),
    intervals: window.__app!.rafIntervals(),
    slowest: window.__app!.cpuSlowest().slice(0, 5),
  }));
}

/** A slow frame of the frame function in one line: its stages and hooks of half a millisecond or more. */
export function slowFrameLine(f: { frame: number; total: number; stages: Record<string, number>; hooks: Record<string, number>; note: string }): string {
  const parts = (o: Record<string, number>, min: number): string => Object.entries(o).filter(([, v]) => v >= min).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, v]) => `${k} ${v.toFixed(1)}`).join(', ');
  return `slow frame ${f.frame}: ${f.total.toFixed(1)} ms on the main thread; stages ${parts(f.stages, 0.5)}; hooks ${parts(f.hooks, 0.5)}; ${f.note}`;
}

/**
 * THE TERRAIN'S START AND WHAT IT CREATES, AHEAD OR IN A FRAME (the lead's item of 2026-12-03, from the app's cold
 * start on the production build, run c10: the terrain feature's start took 1.54 s before the first frame with ONE
 * TASK OF 1,136 ms - 16 shader modules, 16 pipelines made synchronously and 8 asynchronously).
 *
 * The terrain lab (the terrain alone: every task of the start is the terrain's or the render core's) is opened
 * from orbit. From the page's first script on, every `createShaderModule` and `create*Pipeline[Async]` is kept
 * with its label, its time and whether it was called inside a frame callback (the ocean's pattern,
 * tests/browser/ocean/ahead.perf.spec.ts), and every long task (50 ms or more: the browser's own `longtask`
 * entries) with its start and length. The feature states its start's steps as user-timing measures
 * (`terrain.init.<step>`). Then the view cuts to the ground three times (the pad, the lava field, the lunar site:
 * every material scale arrives, rocks and cover are first drawn, tiles are uploaded in batches of every size).
 *
 * Printed: the start's steps with their lengths, the long tasks inside the start with the step each falls into,
 * every module and pipeline of the terrain with its call and time, and what was created after the page had first
 * settled. Held (unless `TERRAIN_START_REPORT=1`, which prints and asserts nothing: the numbers of a commit before
 * the cure):
 *  - NO SYNCHRONOUS PIPELINE: every pipeline of the terrain is created with the asynchronous call, and a
 *    synchronous call of the same label comes only after it (the device answers it from its cache);
 *  - NOTHING OF THE TERRAIN'S IS CREATED IN A FRAME, and nothing after the page has first settled (the cuts to the
 *    ground, the uploads in batches of every size and the first rocks and cover create no module or pipeline);
 *  - NO TASK OF 50 ms OR MORE INSIDE THE TERRAIN'S START.
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/terrain/start.perf.spec.ts --project=perf
 *
 * Numbers: out/terrain/start-<commit>.json.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { assertDiscreteGpu, expect, expectNoErrors, openPage, test, withGpuLock } from '../harness';
import { LUNAR_SITE, PAD, labUrl, settle } from './util';

test.use({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
test.setTimeout(15 * 60_000);

const REPORT_ONLY = process.env.TERRAIN_START_REPORT === '1';

interface Made {
  kind: string;
  label: string;
  at: number;
  inFrame: boolean;
}
interface Task {
  start: number;
  duration: number;
}
interface Watch {
  made: Made[];
  tasks: Task[];
}
interface Step {
  name: string;
  start: number;
  duration: number;
}

/** Before any script of the page: keep every module and pipeline the page creates, and every long task. */
async function watch(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const w: Watch & { depth: number } = { made: [], tasks: [], depth: 0 };
    (window as unknown as { __terrainStart: typeof w }).__terrainStart = w;
    const raf = window.requestAnimationFrame.bind(window);
    window.requestAnimationFrame = (cb: FrameRequestCallback): number =>
      raf((t) => {
        w.depth++;
        try {
          cb(t);
        } finally {
          w.depth--;
        }
      });
    try {
      new PerformanceObserver((list) => {
        for (const e of list.getEntries()) w.tasks.push({ start: e.startTime, duration: e.duration });
      }).observe({ type: 'longtask', buffered: true });
    } catch {
      // No long-task entries in this browser: the spec says so (it asserts that the observer exists).
      w.tasks.push({ start: -1, duration: -1 });
    }
    const proto = (globalThis as unknown as { GPUDevice?: { prototype: Record<string, (this: unknown, d: { label?: string }) => unknown> } }).GPUDevice?.prototype;
    if (!proto) return;
    for (const kind of ['createShaderModule', 'createRenderPipeline', 'createRenderPipelineAsync', 'createComputePipeline', 'createComputePipelineAsync']) {
      const create = proto[kind]!;
      proto[kind] = function (d) {
        w.made.push({ kind: kind.replace('create', ''), label: d.label ?? '(no label)', at: performance.now(), inFrame: w.depth > 0 });
        return create.call(this, d);
      };
    }
  });
}

const read = (page: Page): Promise<Watch & { steps: Step[]; now: number }> =>
  page.evaluate(() => {
    const w = (window as unknown as { __terrainStart: Watch }).__terrainStart;
    const steps = performance
      .getEntriesByType('measure')
      .filter((m) => m.name.startsWith('terrain.init'))
      .map((m) => ({ name: m.name, start: m.startTime, duration: m.duration }));
    return { made: [...w.made], tasks: [...w.tasks], steps, now: performance.now() };
  });

const isTerrain = (m: Made): boolean => m.label.startsWith('terrain.');
const line = (m: Made): string => `${m.kind} ${m.label} at ${m.at.toFixed(0)} ms${m.inFrame ? ' IN A FRAME' : ''}`;
/** The commit whose pages the run is served (the harness's own word; HEAD may have moved on since the run began). */
const headCommit = (): string => process.env.FTO_HARNESS_COMMIT?.slice(0, 8) ?? spawnSync('git', ['rev-parse', '--short=8', 'HEAD'], { cwd: process.cwd(), encoding: 'utf8' }).stdout.trim();

test('the terrain start: its steps, its long tasks, and every module and pipeline it creates, ahead or in a frame', async ({ page, pageLog }) => {
  const commit = headCommit();
  await watch(page);
  let first!: Awaited<ReturnType<typeof read>>;
  let end!: Awaited<ReturnType<typeof read>>;
  await withGpuLock(async () => {
    await openPage(page, labUrl({ hud: 0, scene: 'lowOrbit', sun: '105,31' }), { timeoutMs: 300_000 });
    await assertDiscreteGpu(page);
    await settle(page, 30);
    first = await read(page);
    // The ground, three times: every material scale, the first rocks and cover, uploads in batches of every size.
    const place = (body: string, lat: number, lon: number, heading: number): Promise<void> => page.evaluate(([b, la, lo, h]) => window.__terrain!.placeCamera(b as string, la as number, lo as number, 1.7, h as number, -6), [body, lat, lon, heading] as const);
    await place('earth', PAD.lat - 0.0004, PAD.lon + 0.0003, 60);
    await settle(page, 30);
    await place('earth', 18.981197, -155.609964, 200);
    await settle(page, 30);
    await place('moon', LUNAR_SITE.lat, LUNAR_SITE.lon, 280);
    await settle(page, 30);
    end = await read(page);
  }, 12 * 60_000);

  const whole = first.steps.find((s) => s.name === 'terrain.init');
  expect(whole, 'the feature states its start (the measure terrain.init)').toBeDefined();
  const from = whole!.start;
  const to = whole!.start + whole!.duration;
  const steps = first.steps.filter((s) => s.name !== 'terrain.init').sort((a, b) => a.start - b.start);
  const stepAt = (t: number): string => steps.find((s) => t >= s.start && t < s.start + s.duration)?.name.replace('terrain.init.', '') ?? '(between steps)';
  expect(first.tasks.every((t) => t.start >= 0), 'the browser reports long tasks').toBe(true);
  const tasks = first.tasks.filter((t) => t.start + t.duration > from && t.start < to);
  console.log(`[start] pages of commit ${commit}: THE TERRAIN'S START took ${whole!.duration.toFixed(0)} ms (from ${from.toFixed(0)} ms of the page). Its steps: ${steps.map((s) => `${s.name.replace('terrain.init.', '')} ${s.duration.toFixed(0)}`).join(', ')} ms`);
  // (A long task is booked where it BEGAN: one that runs on past the end of the start holds what came after it
  // too - in the app, the next features' synchronous starts. The share of it inside the start is printed.)
  const inside = (t: Task): number => Math.min(t.start + t.duration, to) - Math.max(t.start, from);
  const stepsOf = (t: Task): string =>
    steps
      .map((s) => ({ name: s.name.replace('terrain.init.', ''), ms: Math.min(t.start + t.duration, s.start + s.duration) - Math.max(t.start, s.start) }))
      .filter((s) => s.ms >= 1)
      .map((s) => `${s.name} ${s.ms.toFixed(0)}`)
      .join(' + ');
  console.log(
    `[start] LONG TASKS (50 ms or more) inside the start: ${tasks.length === 0 ? 'NONE' : tasks.map((t) => `${t.duration.toFixed(0)} ms at ${t.start.toFixed(0)}, ${inside(t).toFixed(0)} ms of it inside the start (by step, ms: ${stepsOf(t)}; it begins in ${stepAt(t.start)}, ends in ${stepAt(t.start + t.duration)})`).join('; ')}`,
  );
  // (And every long task of the page up to its first rest, with where it lies about the start: one that has
  // only moved to after the start is seen here.)
  const others = first.tasks.filter((t) => !tasks.includes(t));
  console.log(
    `[start] long tasks of the page OUTSIDE the start, up to its first rest (the lab's own start is before the terrain's; what follows it is the first frames): ${
      others.length === 0 ? 'none' : others.map((t) => `${t.duration.toFixed(0)} ms ${t.start < from ? `${(from - t.start).toFixed(0)} ms before the start` : `${(t.start - to).toFixed(0)} ms after its end`}`).join('; ')
    }`,
  );
  const before = first.made.filter(isTerrain);
  const inStart = before.filter((m) => m.at >= from && m.at <= to);
  const count = (list: Made[], kind: (k: string) => boolean): number => list.filter((m) => kind(m.kind)).length;
  console.log(
    `[start] created inside the start: ${count(inStart, (k) => k === 'ShaderModule')} shader modules, ${count(inStart, (k) => k.endsWith('Pipeline'))} pipelines with the synchronous call, ${count(inStart, (k) => k.endsWith('Async'))} with the asynchronous one; ` +
      `before the page first settled, of the terrain's: ${before.length} in all, ${before.filter((m) => m.inFrame).length} of them in a frame`,
  );
  for (const m of before) console.log(`[start]   ${line(m)}`);
  const after = end.made.slice(first.made.length);
  const afterTerrain = after.filter(isTerrain);
  console.log(`[start] created AFTER the page had first settled (three cuts to the ground): ${after.length === 0 ? 'NOTHING' : `${after.length}, ${afterTerrain.length} of them the terrain's`}`);
  for (const m of after) console.log(`[start]   ${line(m)}`);
  const lateTasks = end.tasks.filter((t) => t.start > first.now);
  console.log(`[start] long tasks after the page had first settled (the three cuts): ${lateTasks.length === 0 ? 'none' : lateTasks.map((t) => `${t.duration.toFixed(0)} ms`).join(', ')}`);

  const dir = path.join(process.cwd(), 'out', 'terrain');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, `start-${commit}.json`), JSON.stringify({ when: new Date().toISOString(), commit, start: whole, steps, tasksInStart: tasks, madeBeforeSettled: before, madeAfterSettled: after, lateTasks }, null, 1));

  if (!REPORT_ONLY) {
    const all = end.made.filter(isTerrain);
    const pipelines = new Set(all.filter((m) => m.kind !== 'ShaderModule').map((m) => m.label));
    expect(pipelines.size, "the terrain's pipelines seen").toBeGreaterThanOrEqual(8);
    for (const label of pipelines) {
      const of = all.filter((m) => m.label === label && m.kind !== 'ShaderModule');
      const firstAsync = of.findIndex((m) => m.kind.endsWith('Async'));
      const firstSync = of.findIndex((m) => !m.kind.endsWith('Async'));
      expect.soft(firstAsync, `${label} is created with the asynchronous call (${of.map((m) => m.kind).join(', ')})`).toBeGreaterThanOrEqual(0);
      if (firstSync >= 0) expect.soft(firstSync, `${label}: the asynchronous call comes BEFORE any synchronous call of the label (${of.map((m) => m.kind).join(', ')})`).toBeGreaterThan(firstAsync);
    }
    expect.soft(all.filter((m) => m.inFrame).map(line), "modules and pipelines of the terrain's created inside a frame").toEqual([]);
    expect.soft(afterTerrain.map(line), "modules and pipelines of the terrain's created after the page had first settled").toEqual([]);
    expect.soft(tasks.map((t) => `${t.duration.toFixed(0)} ms in ${stepAt(t.start)}`), "tasks of 50 ms or more inside the terrain's start").toEqual([]);
  }
  await expectNoErrors(page, pageLog);
});

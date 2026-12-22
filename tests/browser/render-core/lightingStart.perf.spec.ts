/**
 * THE DEFERRED LIGHTING'S PIPELINE AT THE START OF A STAGE, AND ITS CREATION MEASURED ALONE,
 * on labs/render-core/start: the terrain's and the ocean's features started side by side as the app's first
 * stage starts them.
 *
 *  1. Without the host's calls (every host of today): every asynchronous pipeline creation by label, with when
 *     it was asked for and when it existed - how often `core.lighting` is created, and whether the creation of
 *     a replaced source begins at the registration or behind the stale one.
 *  2. With `renderer.stageBegins()` / `stageRegistered()`: `core.lighting` is created ONCE, asynchronously,
 *     and not before the host's word (asserted: counts and order, no time).
 *  3. The lighting's pipeline created ALONE, from sources the device has not seen: as the stage has it, with
 *     parts of it taken out (what each part costs the browser's compiler), in the form with one call of the
 *     direct BRDF, and on the core's defaults; with Dawn's own trace events of the GPU process beside it.
 *  4. Two views drawn with the lighting in both forms, frame-exact: how many pixels differ (printed; the image
 *     gate is the judge of a form).
 *
 * Printed and written to out/core-round/lightingStart-<label>.json. No time is asserted (a measurement).
 *
 *   START_LABEL=<label> (default: run)
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/render-core/lightingStart.perf.spec.ts --project=perf
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Page } from '@playwright/test';
import { assertDiscreteGpu, captureDeterministic, expect, expectNoErrors, openPage, pngDiff, test, withGpuLock } from '../harness';
import type { StartCompile, StartTogether, StartVariant } from '../../../labs/render-core/start/main';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const LABEL = process.env.START_LABEL ?? 'run';
const OUT = path.join(ROOT, 'out', 'core-round');
const LAB = '/labs/render-core/start/?hud=0&paused=1';
test.setTimeout(15 * 60_000);

interface Made {
  kind: string;
  label: string;
  /** When it was asked for and when it existed (asynchronous kinds; a synchronous call returns at once), ms of the page's clock. */
  at: number;
  end: number | null;
  failed?: boolean;
}

const r0 = (x: number): number => Math.round(x);
const report: Record<string, unknown> = { label: LABEL };
const save = (): void => {
  fs.mkdirSync(OUT, { recursive: true });
  fs.writeFileSync(path.join(OUT, `lightingStart-${LABEL}.json`), JSON.stringify(report, null, 1));
};

/** Everything the device is asked to make, by label, from the page's first script on. */
async function recordCreations(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const made: { kind: string; label: string; at: number; end: number | null; failed?: boolean }[] = [];
    Object.assign(window, { __made: made });
    const proto = (globalThis as unknown as { GPUDevice?: { prototype: Record<string, (this: unknown, d: { label?: string }) => unknown> } }).GPUDevice?.prototype;
    if (!proto) return;
    for (const kind of ['createShaderModule', 'createRenderPipeline', 'createRenderPipelineAsync', 'createComputePipeline', 'createComputePipelineAsync']) {
      const create = proto[kind]!;
      proto[kind] = function (d) {
        const entry: { kind: string; label: string; at: number; end: number | null; failed?: boolean } = { kind, label: d.label ?? '(no label)', at: performance.now(), end: null };
        made.push(entry);
        const out = create.call(this, d);
        if (kind.endsWith('Async')) {
          (out as Promise<unknown>).then(
            () => {
              entry.end = performance.now();
            },
            () => {
              entry.end = performance.now();
              entry.failed = true;
            },
          );
        }
        return out;
      };
    }
  });
}

interface Timeline {
  made: Made[];
  marks: { name: string; at: number }[];
  starts: { id: string; from: number; to: number }[];
  idleAt: number;
  defaults: Record<string, number>;
}

async function timelineOf(page: Page): Promise<Timeline> {
  const idleAt = await page.evaluate(
    () =>
      new Promise<number>((resolve) => {
        const look = (): void => {
          if (window.__test!.isIdle()) resolve(performance.now());
          else requestAnimationFrame(look);
        };
        look();
      }),
  );
  return page.evaluate((idle) => {
    const w = window as unknown as { __made: Made[] };
    return {
      made: w.__made.map((m) => ({ ...m })),
      marks: performance.getEntriesByType('mark').filter((m) => m.name.startsWith('start.')).map((m) => ({ name: m.name, at: m.startTime })),
      starts: performance.getEntriesByType('measure').filter((m) => m.name.startsWith('lab.start:')).map((m) => ({ id: m.name.slice('lab.start:'.length), from: m.startTime, to: m.startTime + m.duration })),
      idleAt: idle,
      defaults: window.__start!.defaults(),
    };
  }, idleAt);
}

function printTimeline(what: string, t: Timeline): { lighting: Made[]; lightingSync: Made[] } {
  const asyncMade = t.made.filter((m) => m.kind.endsWith('Async'));
  const lighting = asyncMade.filter((m) => m.label === 'core.lighting');
  const lightingSync = t.made.filter((m) => !m.kind.endsWith('Async') && m.kind !== 'createShaderModule' && m.label === 'core.lighting');
  console.log(`[core] ${LABEL}: ${what}: the starts ${t.starts.map((s) => `${s.id} ${r0(s.from)} to ${r0(s.to)} ms`).join(', ')}; idle at ${r0(t.idleAt)} ms; the defaults' versions ${JSON.stringify(t.defaults)}`);
  console.log(`[core] ${LABEL}: ${what}: marks ${t.marks.map((m) => `${m.name} ${r0(m.at)}`).join(', ')}`);
  console.log(`[core] ${LABEL}: ${what}: core.lighting created asynchronously ${lighting.length} time(s): ${lighting.map((m) => `asked ${r0(m.at)} ms, existed ${m.end === null ? 'NOT YET' : `${r0(m.end)} ms (${r0(m.end - m.at)} ms)`}`).join('; ')}; synchronously ${lightingSync.length} time(s)`);
  const slow = asyncMade
    .filter((m) => m.end !== null)
    .sort((a, b) => b.end! - b.at - (a.end! - a.at))
    .slice(0, 8);
  console.log(`[core] ${LABEL}: ${what}: ${asyncMade.length} asynchronous creations, ${t.made.filter((m) => m.kind === 'createRenderPipeline' || m.kind === 'createComputePipeline').length} synchronous, ${t.made.filter((m) => m.kind === 'createShaderModule').length} modules; the longest: ${slow.map((m) => `${m.label} ${r0(m.end! - m.at)} ms (asked ${r0(m.at)})`).join(', ')}`);
  const last = asyncMade.reduce((a, m) => Math.max(a, m.end ?? 0), 0);
  console.log(`[core] ${LABEL}: ${what}: the last asynchronous creation existed at ${r0(last)} ms`);
  return { lighting, lightingSync };
}

test('the stage without the host\'s calls: every asynchronous creation by label; core.lighting, how often and when', async ({ page, pageLog }) => {
  await withGpuLock(async () => {
    await recordCreations(page);
    await openPage(page, `${LAB}&stage=0`, { timeoutMs: 240_000 });
    await assertDiscreteGpu(page);
    const t = await timelineOf(page);
    const { lighting } = printTimeline('no call', t);
    report['noCall'] = { ...t, made: t.made.filter((m) => m.kind !== 'createShaderModule') };
    save();
    // The new source is begun at the registration: every creation of the lighting but the first is asked for
    // before the one before it existed, or after it - printed; what is asserted is that none is synchronous.
    for (let i = 1; i < lighting.length; i++) {
      const before = lighting[i - 1]!;
      console.log(`[core] ${LABEL}: no call: lighting creation ${i + 1} was asked for ${before.end !== null && lighting[i]!.at >= before.end ? 'AFTER' : 'BEFORE'} creation ${i} existed`);
    }
    expect(t.made.filter((m) => m.label === 'core.lighting' && (m.kind === 'createRenderPipeline' || m.kind === 'createComputePipeline')).length, 'the build for keeps (one synchronous call the device answers from its cache)').toBeLessThanOrEqual(1);
    await expectNoErrors(page, pageLog);
  });
});

test('the stage with the host\'s calls: core.lighting is created once, at the host\'s word; then the lighting alone, part by part', async ({ page, pageLog }) => {
  await withGpuLock(async () => {
    await recordCreations(page);
    await openPage(page, `${LAB}&stage=1`, { timeoutMs: 240_000 });
    await assertDiscreteGpu(page);
    const t = await timelineOf(page);
    const { lighting } = printTimeline("the host's calls", t);
    report['staged'] = { ...t, made: t.made.filter((m) => m.kind !== 'createShaderModule') };
    save();
    const registered = t.marks.find((m) => m.name === 'start.stageRegistered');
    expect(registered, 'the page said stageRegistered').toBeDefined();
    expect(lighting.length, 'core.lighting is created asynchronously once').toBe(1);
    expect(lighting[0]!.at, "not before the host's word").toBeGreaterThanOrEqual(registered!.at);
    expect(lighting[0]!.failed ?? false).toBe(false);
    for (const name of ['brdf_terrain', 'brdf_regolith', 'brdf_water']) expect(t.defaults[name], `${name} was replaced once`).toBe(2);

    // ---- the lighting alone
    const direct = (m: string): [string, string] => [`case MATERIAL_${m}: { return brdf${m[0]}${m.slice(1).toLowerCase()}Direct(s, l); }`, `case MATERIAL_${m}: { return brdfStandardDirect(s, l); }`];
    const ambient = (m: string): [string, string] => [`case MATERIAL_${m}: { return brdf${m[0]}${m.slice(1).toLowerCase()}Ambient(s, a); }`, `case MATERIAL_${m}: { return brdfStandardAmbient(s, a); }`];
    const noShine: [string, string] = ['for (var k = 0u; k < 2u; k++) {\n    let sh = frame.shine', 'for (var k = 0u; k < 0u; k++) {\n    let sh = frame.shine'];
    const noLocal: [string, string] = ['for (var i = 0u; i < min(frame.counts.y, MAX_LIGHTS); i++) {\n    let ll', 'for (var i = 0u; i < 0u; i++) {\n    let ll'];
    const variants: StartVariant[] = [
      { name: 'as-the-stage-has-it' },
      { name: 'as-the-stage-has-it-again' },
      { name: 'one-loop', form: 'loop' },
      { name: 'one-loop-again', form: 'loop' },
      { name: 'water-direct-out', edits: [direct('WATER')] },
      { name: 'water-ambient-out', edits: [ambient('WATER')] },
      { name: 'water-out', edits: [direct('WATER'), ambient('WATER')] },
      { name: 'terrain-and-regolith-out', edits: [direct('TERRAIN'), ambient('TERRAIN'), direct('REGOLITH'), ambient('REGOLITH')] },
      { name: 'water-terrain-regolith-out', edits: [direct('WATER'), ambient('WATER'), direct('TERRAIN'), ambient('TERRAIN'), direct('REGOLITH'), ambient('REGOLITH')] },
      { name: 'sun-only-(no-planetshine-no-local-lights)', edits: [noShine, noLocal] },
      { name: 'no-local-lights', edits: [noLocal] },
      { name: 'no-ambient', edits: [['lit += brdfAmbient(s, amb);', '']] },
      { name: 'no-sun-shadow', edits: [['sampleSunShadowSoft(pos, nShadow, pix, soft)', '1.0']] },
      { name: 'no-cloud-light', edits: [['cl = cloudLight(pos, bi, s.up, r, sunDir);', 'cl = vec2f(1.0);']] },
      { name: 'one-loop-water-out', form: 'loop', edits: [direct('WATER'), ambient('WATER')] },
    ];
    const browser = page.context().browser()!;
    await page.evaluate(() => window.__lab!.setLoop(false));
    await page.evaluate(() => window.__lab!.gpu.device.queue.onSubmittedWorkDone());
    await browser.startTracing(page, { categories: ['gpu', 'gpu.dawn', 'disabled-by-default-gpu.dawn', 'disabled-by-default-gpu.graphite.dawn'] });
    const compiled: StartCompile[] = [];
    for (const v of variants) {
      const c = await page.evaluate((variant) => window.__start!.compile(variant), v);
      compiled.push(c);
      console.log(`[core] ${LABEL}: the lighting alone, ${c.name} ('${c.form}'): ${c.chars} characters, ${c.lines} lines; the module ${r0(c.moduleMs)} ms, THE PIPELINE ${r0(c.pipelineMs)} ms${c.error ? `; ERROR ${c.error}` : ''}${c.replaced.length ? `; texts replaced ${c.replaced.join(', ')} time(s)` : ''}`);
    }
    const events = (JSON.parse((await browser.stopTracing()).toString('utf8')) as { traceEvents: { name: string; cat?: string; ph: string; ts: number; dur?: number; pid: number; tid: number }[] }).traceEvents;
    await page.evaluate(() => window.__lab!.setLoop(true));
    // Dawn's own events: by name, how many, their time together and the longest (complete events, and begin / end pairs by thread).
    const byName = new Map<string, { n: number; ms: number; max: number }>();
    const add = (name: string, ms: number): void => {
      const e = byName.get(name) ?? { n: 0, ms: 0, max: 0 };
      e.n++;
      e.ms += ms;
      e.max = Math.max(e.max, ms);
      byName.set(name, e);
    };
    const open = new Map<string, number[]>();
    for (const e of events) {
      if (!/dawn/i.test(e.cat ?? '')) continue;
      if (e.ph === 'X') add(e.name, (e.dur ?? 0) / 1000);
      else if (e.ph === 'B') {
        const key = `${e.pid}:${e.tid}:${e.name}`;
        open.set(key, [...(open.get(key) ?? []), e.ts]);
      } else if (e.ph === 'E') {
        const from = open.get(`${e.pid}:${e.tid}:${e.name}`)?.pop();
        if (from !== undefined) add(e.name, (e.ts - from) / 1000);
      }
    }
    const dawn = [...byName.entries()].sort((a, b) => b[1].ms - a[1].ms).slice(0, 30).map(([name, e]) => ({ name, n: e.n, ms: r0(e.ms), maxMs: r0(e.max) }));
    console.log(`[core] ${LABEL}: Dawn's trace events while the ${variants.length} variants were created (${events.length} events in the trace; by time): ${dawn.length === 0 ? 'NONE of a dawn category' : dawn.map((d) => `${d.name} x${d.n} ${d.ms} ms (longest ${d.maxMs})`).join('; ')}`);
    report['alone'] = { compiled, dawn };
    save();
    for (const c of compiled) expect(c.error, `${c.name} compiles`).toBeNull();
    await expectNoErrors(page, pageLog);
  });
});

test('the lighting alone on the core\'s defaults (no feature), and which compiler the browser uses', async ({ page, pageLog, context }) => {
  await withGpuLock(async () => {
    await openPage(page, `${LAB}&features=`, { timeoutMs: 240_000 });
    await assertDiscreteGpu(page);
    await page.evaluate(() => window.__lab!.setLoop(false));
    const compiled: StartCompile[] = [];
    for (const v of [{ name: 'defaults' }, { name: 'defaults-again' }, { name: 'defaults-one-loop', form: 'loop' }] satisfies StartVariant[]) {
      const c = await page.evaluate((variant) => window.__start!.compile(variant), v);
      compiled.push(c);
      console.log(`[core] ${LABEL}: the lighting alone on the core's defaults, ${c.name} ('${c.form}'): ${c.chars} characters, ${c.lines} lines; the module ${r0(c.moduleMs)} ms, THE PIPELINE ${r0(c.pipelineMs)} ms${c.error ? `; ERROR ${c.error}` : ''}`);
    }
    await page.evaluate(() => window.__lab!.setLoop(true));
    // The browser's own account of its WebGPU backend (chrome://gpu): the toggles that name the compiler.
    let toggles = 'chrome://gpu could not be read';
    try {
      const gpuPage = await context.newPage();
      await gpuPage.goto('chrome://gpu', { timeout: 30_000 });
      await gpuPage.waitForTimeout(3000);
      const text = await gpuPage.evaluate(() => {
        const all: string[] = [];
        const walk = (node: Node): void => {
          if (node.nodeType === Node.TEXT_NODE) all.push(node.textContent ?? '');
          const el = node as Element;
          if (el.shadowRoot) walk(el.shadowRoot);
          for (const c of Array.from(node.childNodes)) walk(c);
        };
        walk(document.documentElement);
        return all.join('\n');
      });
      const lines = text.split('\n').map((l) => l.trim()).filter((l) => l !== '');
      const hits = lines.filter((l) => /use_dxc|dxc|fxc|D3D12|Direct3D 12|Chrome\/|Driver version|GL_RENDERER|ANGLE/i.test(l)).slice(0, 40);
      toggles = hits.length > 0 ? hits.join(' | ') : `no line names the compiler (${lines.length} lines read)`;
      await gpuPage.close();
    } catch (e) {
      toggles = `chrome://gpu could not be read: ${e instanceof Error ? e.message.split('\n')[0] : String(e)}`;
    }
    console.log(`[core] ${LABEL}: chrome://gpu: ${toggles}`);
    const load = spawnSync(process.execPath, [path.join(ROOT, 'tools', 'dev', 'heavy.mjs'), '--status'], { encoding: 'utf8', timeout: 30_000 });
    console.log(`[core] ${LABEL}: the machine beside it: ${`${load.stdout ?? ''}`.trim().replace(/\s+/g, ' ')}`);
    report['defaults'] = { compiled, toggles };
    save();
    for (const c of compiled) expect(c.error, `${c.name} compiles`).toBeNull();
    await expectNoErrors(page, pageLog);
  });
});

/**
 * THE FIRST-FRAME ROUND'S ITEM 1(c): `core.lighting` and `ocean.surface` - each alone, and both begun in the same
 * turn - from sources the device has not seen, with Dawn's `CreatePipelineAsyncEvent::InitializeImpl` of each
 * creation in the GPU process (its thread, its beginning, its length). One behind the other: the second's
 * creation begins on the same thread when the first's ends, and together the later one takes about the sum of the
 * two alone; side by side: two threads, overlapping, each about its own time alone.
 */
test('the lighting and the sea\'s surface: each alone and both begun together, with the GPU process\'s thread of each creation', async ({ page, pageLog }) => {
  await withGpuLock(async () => {
    await openPage(page, `${LAB}&stage=1`, { timeoutMs: 240_000 });
    await assertDiscreteGpu(page);
    await page.evaluate(() => new Promise<void>((resolve) => {
      const look = (): void => (window.__test!.isIdle() ? resolve() : void requestAnimationFrame(look));
      look();
    }));
    const browser = page.context().browser()!;
    await page.evaluate(() => window.__lab!.setLoop(false));
    await page.evaluate(() => window.__lab!.gpu.device.queue.onSubmittedWorkDone());
    await browser.startTracing(page, { categories: ['gpu', 'gpu.dawn', 'disabled-by-default-gpu.dawn'] });
    const rounds: ('lighting' | 'surface')[][] = [['lighting'], ['surface'], ['lighting', 'surface'], ['surface'], ['lighting'], ['surface', 'lighting']];
    const results: { names: string[]; made: StartTogether[] }[] = [];
    for (const names of rounds) {
      const made = await page.evaluate((n) => window.__start!.together(n), names);
      results.push({ names, made });
      console.log(`[core] ${LABEL}: together [${names.join(' + ')}]: ${made.map((m) => `${m.name} ${r0(m.pipelineMs)} ms (${m.chars} characters)${m.error ? ` ERROR ${m.error}` : ''}`).join(', ')}`);
    }
    const events = (JSON.parse((await browser.stopTracing()).toString('utf8')) as { traceEvents: { name: string; ph: string; ts: number; dur?: number; pid: number; tid: number }[] }).traceEvents;
    await page.evaluate(() => window.__lab!.setLoop(true));
    // Every creation's initialisation in the GPU process: complete events, or begin / end pairs by thread.
    const inits: { tid: number; from: number; ms: number }[] = [];
    const open = new Map<string, number[]>();
    for (const e of events) {
      if (e.name !== 'CreatePipelineAsyncEvent::InitializeImpl') continue;
      if (e.ph === 'X') inits.push({ tid: e.tid, from: e.ts / 1000, ms: (e.dur ?? 0) / 1000 });
      else if (e.ph === 'B') open.set(`${e.pid}:${e.tid}`, [...(open.get(`${e.pid}:${e.tid}`) ?? []), e.ts]);
      else if (e.ph === 'E') {
        const from = open.get(`${e.pid}:${e.tid}`)?.pop();
        if (from !== undefined) inits.push({ tid: e.tid, from: from / 1000, ms: (e.ts - from) / 1000 });
      }
    }
    inits.sort((a, b) => a.from - b.from);
    const t0 = inits[0]?.from ?? 0;
    const overlaps = inits.filter((a, i) => inits.some((b, j) => j !== i && b.from < a.from + a.ms && a.from < b.from + b.ms)).length;
    console.log(`[core] ${LABEL}: the GPU process: ${inits.length} pipeline initialisations on ${new Set(inits.map((i) => i.tid)).size} thread(s), ${overlaps} of them overlapping another: ${inits.map((i) => `thread ${i.tid} from ${r0(i.from - t0)} ms for ${r0(i.ms)} ms`).join('; ')}`);
    report['together'] = { results, inits: inits.map((i) => ({ ...i, from: i.from - t0 })) };
    save();
    for (const r of results) for (const m of r.made) expect(m.error, `${m.name} compiles`).toBeNull();
    await expectNoErrors(page, pageLog);
  });
});

/**
 * THE LEAD'S FOLLOW-UP OF THE FIRST-FRAME ROUND: the lighting's creation alone by FORM - the direct BRDF (and with
 * it `brdfWaterDirect`) at three sites ('sites'), at two ('sun-loop': the sun's own, token for token, and one for
 * the other lights) and at one ('loop') - and by two edits of the water's chunk that change no arithmetic (lab
 * only, text edits of the expanded source): the far waves' and the bodies' constant tables as `var<private>`
 * instead of `const` (DXC and indexed constant arrays inside inlined code), and the far waves' loop bound made
 * one the compiler cannot know (no unrolling). Twice each, from sources the device has not seen.
 */
test('the lighting\'s creation by form (three sites, two, one) and with the water\'s tables and loop edited', async ({ page, pageLog }) => {
  await withGpuLock(async () => {
    await openPage(page, `${LAB}&stage=1`, { timeoutMs: 240_000 });
    await assertDiscreteGpu(page);
    // The page's own form, from its address or the run's VITE_CORE_LIGHTING (the address here names none): the
    // proof that a run's environment reaches its pages' renderer (the image gate prints no line that names it).
    const pageForm = await page.evaluate(() => window.__lab!.renderer.lightingForm);
    console.log(`[core] ${LABEL}: the page's own lighting form: '${pageForm}' (VITE_CORE_LIGHTING of this run: ${process.env.VITE_CORE_LIGHTING ?? 'unset'})`);
    report['pageForm'] = { pageForm, env: process.env.VITE_CORE_LIGHTING ?? null };
    if (process.env.VITE_CORE_LIGHTING) expect(pageForm, 'the run\'s VITE_CORE_LIGHTING reaches the page').toBe(process.env.VITE_CORE_LIGHTING);
    await page.evaluate(() => window.__lab!.setLoop(false));
    const tables: [string, string][] =['WATER_FAR_A', 'WATER_FAR_B', 'WATER_BODY'].map((n) => [`const ${n} = array`, `var<private> ${n} = array`]);
    const noUnroll: [string, string] = ['for (var i = 0u; i < WATER_FAR_N; i++) {', 'for (var i = 0u; i < select(WATER_FAR_N, 0u, frame.time.x < -1.0); i++) {'];
    const variants: StartVariant[] = [];
    for (const form of ['sites', 'sun-loop', 'loop'] as const) {
      for (const rep of [1, 2]) variants.push({ name: `${form}-${rep}`, form });
      variants.push({ name: `${form}-tables-private`, form, edits: tables });
      variants.push({ name: `${form}-far-loop-not-unrolled`, form, edits: [noUnroll] });
      variants.push({ name: `${form}-both`, form, edits: [...tables, noUnroll] });
    }
    const compiled: StartCompile[] = [];
    for (const v of variants) {
      const c = await page.evaluate((variant) => window.__start!.compile(variant), v);
      compiled.push(c);
      console.log(`[core] ${LABEL}: ${c.name} ('${c.form}'): ${c.chars} characters; the module ${r0(c.moduleMs)} ms, THE PIPELINE ${r0(c.pipelineMs)} ms${c.error ? `; ERROR ${c.error}` : ''}${c.replaced.length ? `; texts replaced ${c.replaced.join(', ')} time(s)` : ''}`);
    }
    await page.evaluate(() => window.__lab!.setLoop(true));
    report['byForm'] = compiled;
    save();
    for (const c of compiled) expect(c.error, `${c.name} compiles`).toBeNull();
    await expectNoErrors(page, pageLog);
  });
});

test('two views drawn with the lighting in both forms, frame-exact: the pixels that differ (printed)', async ({ page }) => {
  await withGpuLock(async () => {
    const views: Record<string, string> = {
      pad: '&scene=pad&deterministic=1',
      'pad-from-3km': '&scene=pad&orbit=120,8,3000&deterministic=1',
      'low-orbit': '&scene=lowOrbit&deterministic=1',
    };
    const differences: Record<string, unknown> = {};
    fs.mkdirSync(path.join(ROOT, 'out', 'screens', 'core-round'), { recursive: true });
    for (const [name, view] of Object.entries(views)) {
      const shots: Buffer[] = [];
      for (const form of ['sites', 'loop', 'sites']) {
        await openPage(page, `${LAB}&stage=1&corelighting=${form}${view}`, { timeoutMs: 240_000 });
        await assertDiscreteGpu(page);
        const shot = await captureDeterministic(page, 64, 240_000);
        shots.push(shot);
        fs.writeFileSync(path.join(ROOT, 'out', 'screens', 'core-round', `start-${name}-${form}-${shots.length}.png`), shot);
      }
      const ab = pngDiff(shots[0]!, shots[1]!);
      const aa = pngDiff(shots[0]!, shots[2]!);
      differences[name] = { sitesAgainstLoop: ab, sitesAgainstSitesAgain: aa };
      console.log(`[core] ${LABEL}: view ${name}: 'sites' against 'loop': ${(ab.differingFraction * 1280 * 720).toFixed(0)} of 921,600 pixels differ (largest difference ${ab.maxAbsDiff}); 'sites' against a second load of 'sites': ${(aa.differingFraction * 1280 * 720).toFixed(0)} (largest ${aa.maxAbsDiff})`);
    }
    report['forms'] = differences;
    save();
  });
});

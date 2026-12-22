/**
 * THE TERRAIN'S START BESIDE THE READER'S WAIT (from the app's staged cold start, runs
 * c12 and c13: the start stood 1.58 s for the boot pack - 3.52 s with the deployed one - before anything of it
 * was compiled or made). `TerrainFeatureOptions.readerReady` tells the feature when the page's reader has what it
 * answers from; the start waits for it in front of its first read through the reader, and makes everything that
 * needs no data before.
 *
 * The terrain lab is opened with `readerWait=meshes`: its reader is ready ONLY WHEN THE START HAS REACHED THE STEP
 * `meshes` (the last one that needs no data; the lab's height authority waits for the reader as the app's does).
 * A start that needed the reader for anything before that step would never get there, and the page would not
 * open. Held, by order and not by any length of time (every moment is compared with the reader's, the mark
 * `lab.readerReady`):
 *  - NOTHING OF A TILE SET IS READ BEFORE THE READER IS READY, by the page or by a tile worker (every request
 *    under the tiles' address but the list of the sets, with the moment it was sent);
 *  - BESIDE THE WAIT: the two BRDF chunks and all eight pipelines are begun (the asynchronous creations of every
 *    `terrain.*` pipeline come before the reader is ready), the list of the sets and the material sets are asked
 *    for, and the steps `pipelinesBegun`, `streamer`, `buffers`, `tileSets`, `noise` and `meshes` are done;
 *  - BEHIND IT: the step `provider` ends, and the manifests, the bodies and the root tiles follow.
 *
 *   node tools/dev/heavy.mjs --class=gpu-shared -- npx playwright test tests/browser/terrain/start-reader.spec.ts --project=functional
 */
import type { Request } from '@playwright/test';
import { assertDiscreteGpu, expect, expectNoErrors, openPage, test, withGpuLock } from '../harness';
import { labUrl, settle } from './util';

test.use({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
test.setTimeout(10 * 60_000);

interface Created {
  kind: string;
  label: string;
  at: number;
}

test('the start reads nothing of a tile set before the reader is ready, and has made everything that needs no data by then', async ({ page, pageLog }) => {
  // Every pipeline the page creates, with the moment (the page's clock), from before its first script.
  await page.addInitScript(() => {
    const made: Created[] = [];
    (window as unknown as { __terrainCreated: Created[] }).__terrainCreated = made;
    const proto = (globalThis as unknown as { GPUDevice?: { prototype: Record<string, (this: unknown, d: { label?: string }) => unknown> } }).GPUDevice?.prototype;
    if (!proto) return;
    for (const kind of ['createRenderPipeline', 'createRenderPipelineAsync']) {
      const create = proto[kind]!;
      proto[kind] = function (d) {
        made.push({ kind: kind.replace('create', ''), label: d.label ?? '(no label)', at: performance.now() });
        return create.call(this, d);
      };
    }
  });
  // Every request of the page and of its workers, with the wall-clock moment it was sent.
  const requests: { path: string; sent: number }[] = [];
  const keep = (r: Request): void => {
    const sent = r.timing().startTime;
    if (sent > 0) requests.push({ path: new URL(r.url()).pathname, sent });
  };
  page.on('requestfinished', keep);
  page.on('requestfailed', keep);

  await withGpuLock(async () => {
    await openPage(page, labUrl({ hud: 0, scene: 'lowOrbit', sun: '105,31', readerWait: 'meshes' }), { timeoutMs: 300_000 });
    await assertDiscreteGpu(page);
    await settle(page, 30);
  }, 8 * 60_000);

  const seen = await page.evaluate(() => {
    const mark = performance.getEntriesByName('lab.readerReady')[0];
    return {
      origin: performance.timeOrigin,
      ready: mark ? mark.startTime : -1,
      steps: performance
        .getEntriesByType('measure')
        .filter((m) => m.name.startsWith('terrain.init.'))
        .map((m) => ({ name: m.name.replace('terrain.init.', ''), start: m.startTime, end: m.startTime + m.duration })),
      created: (window as unknown as { __terrainCreated: Created[] }).__terrainCreated.filter((m) => m.label.startsWith('terrain.')),
    };
  });
  expect(seen.ready, 'the lab marks the moment its reader is ready (lab.readerReady)').toBeGreaterThan(0);
  const readyWall = seen.origin + seen.ready;
  const step = (name: string): { name: string; start: number; end: number } => {
    const s = seen.steps.find((x) => x.name === name);
    expect(s, `the start states its step ${name}`).toBeDefined();
    return s!;
  };

  // NOTHING OF A TILE SET BEFORE THE READER IS READY (the list of the sets is the page's own request).
  const ofASet = requests.filter((r) => r.path.startsWith('/tiles/') && r.path !== '/tiles/index.json');
  const early = ofASet.filter((r) => r.sent < readyWall);
  console.log(
    `[start-reader] the reader is ready ${seen.ready.toFixed(0)} ms into the page; requests under /tiles/ for a set: ${ofASet.length}, the first ${ofASet.length > 0 ? (Math.min(...ofASet.map((r) => r.sent)) - readyWall).toFixed(0) : '-'} ms after it; before it: ${early.length}`,
  );
  expect(ofASet.length, 'the page and its workers read tile sets (requests under /tiles/ are seen)').toBeGreaterThan(20);
  expect(
    early.map((r) => `${r.path} ${(readyWall - r.sent).toFixed(0)} ms before the reader was ready`),
    'requests for a file of a tile set sent before the reader was ready',
  ).toEqual([]);

  // BESIDE THE WAIT: the list of the sets and the material sets are asked for.
  const listAsked = requests.filter((r) => r.path === '/tiles/index.json' && r.sent < readyWall).length;
  const setsAsked = requests.filter((r) => /^\/assets\/terrain\/[^/]+\/set\.json$/.test(r.path) && r.sent < readyWall).map((r) => r.path);
  console.log(`[start-reader] asked for before the reader was ready: the list of the sets ${listAsked} time(s); material sets ${setsAsked.join(', ') || 'NONE'}`);
  expect(listAsked, 'the list of the sets is asked for beside the wait').toBeGreaterThanOrEqual(1);
  expect(setsAsked.length, 'the material sets are asked for beside the wait').toBeGreaterThanOrEqual(2);

  // BESIDE THE WAIT: every pipeline of the package is begun, with the asynchronous call.
  const begun = seen.created.filter((m) => m.kind.endsWith('Async') && m.at < seen.ready).map((m) => m.label);
  console.log(`[start-reader] pipelines of the terrain begun (asynchronous call) before the reader was ready: ${begun.length}: ${[...begun].sort().join(', ')}`);
  for (const label of ['terrain.gbuffer', 'terrain.water', 'terrain.shadow', 'terrain.rocks.gbuffer', 'terrain.rocks.shadow']) expect.soft(begun, `${label} is begun before the reader is ready`).toContain(label);
  expect.soft(begun.filter((l) => l.startsWith('terrain.cover.')).length, "the ground cover's three pipelines are begun before the reader is ready").toBe(3);
  expect.soft(begun.filter((l) => l.startsWith('terrain.mipgen.')).length, "the tile pools' four mip pipelines are begun before the reader is ready").toBe(4);
  const first = seen.created[0];
  expect.soft(first && first.kind.endsWith('Async'), `the first pipeline of the terrain is created with the asynchronous call (${first ? `${first.kind} ${first.label}` : 'none'})`).toBe(true);

  // THE STEPS: what needs no data is done before the reader is ready; the wait for it ends behind.
  console.log(`[start-reader] the start's steps (ms of the page, start to end): ${[...seen.steps].sort((a, b) => a.start - b.start).map((s) => `${s.name} ${s.start.toFixed(0)}-${s.end.toFixed(0)}`).join(', ')}`);
  for (const name of ['pipelinesBegun', 'streamer', 'buffers', 'tileSets', 'noise', 'meshes']) expect.soft(step(name).end, `the step ${name} is done before the reader is ready`).toBeLessThanOrEqual(seen.ready);
  expect.soft(step('provider').end, 'the wait for the height authority and the reader ends when the reader is ready').toBeGreaterThanOrEqual(seen.ready);
  for (const name of ['manifests', 'rocks', 'cover', 'roots']) expect.soft(step(name).start, `the step ${name} begins behind the reader's wait`).toBeGreaterThanOrEqual(seen.ready);
  await expectNoErrors(page, pageLog);
});

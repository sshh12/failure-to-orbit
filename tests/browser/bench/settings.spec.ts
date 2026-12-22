/**
 * Renderer.setQuality in real Chrome on the integration lab (capability-settings acceptance; `&withart=1`: the
 * library's vehicles without art are left out):
 *  - Ultra is today's picture: a frame-exact capture of the reference checkpoint `pad-noon` is the same to
 *    the bit before any profile, with the Ultra preset applied, and again after Low and back to Ultra;
 *  - every declared setting through every level, then every preset five times over: no GPU error, no leaked
 *    texture or buffer (alive = created less destroyed, by label, before and after), no pipeline created
 *    (every level's pipelines exist from start-up), the bind groups made per cycle steady; a change that has
 *    not finished is seen by isIdle() (review finding 14);
 *  - a 'rebuild' setting (shadows) is applied under the 1 s fade without a reload, and a live one on the
 *    next frame.
 * Pictures: out/screens/capability-settings/settings-*.png (looked at).
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/bench/settings.spec.ts --project=functional
 */
import type { QualityProfile } from '@/core/contracts/render';
import { captureDeterministic, expect, expectNoErrors, imageDifference, openPage, saveScreenshot, assertDiscreteGpu, test } from '../harness';
import { readBaselineManifest } from '../harness';

test.setTimeout(15 * 60_000);

/** The top profile: the display's own pixels (a cap no display reaches), every setting at 'ultra'. */
const ULTRA: QualityProfile = { pixelCap: 1000, renderScaleMin: 0.6, targetFps: 60, levels: {} };

test('Ultra is the picture of before: pad-noon frame-exact with no profile, with Ultra, and after Low and back', async ({ page, pageLog }) => {
  const cp = readBaselineManifest().checkpoints['pad-noon']!;
  await page.setViewportSize({ width: 1280, height: 720 });
  await openPage(page, `${cp.page!}&withart=1`, { timeoutMs: 240_000 });
  await assertDiscreteGpu(page);
  const none = await captureDeterministic(page);
  const ids = await page.evaluate(() => window.__lab!.renderer.core.quality.settings().map((s) => s.setting.id));
  const all = (level: string): QualityProfile => ({ ...ULTRA, levels: Object.fromEntries(ids.map((id) => [id, level])) as QualityProfile['levels'] });
  await page.evaluate((p) => window.__lab!.renderer.setQuality!(p), all('ultra'));
  const ultra = await captureDeterministic(page);
  await page.evaluate((p) => window.__lab!.renderer.setQuality!({ ...p, pixelCap: 0.5, renderScaleMin: 1 }), all('low'));
  const low = await captureDeterministic(page);
  await page.evaluate((p) => window.__lab!.renderer.setQuality!(p), all('ultra'));
  const back = await captureDeterministic(page);
  const d1 = imageDifference(none, ultra);
  const d2 = imageDifference(none, back);
  const d3 = imageDifference(none, low);
  console.log(`[settings] pad-noon: Ultra vs none ${d1.differingFraction}, back vs none ${d2.differingFraction}, Low vs none ${d3.differingFraction.toFixed(4)} (mean ${d3.meanAbs.toFixed(3)})`);
  expect(d1.differingFraction).toBe(0);
  expect(d2.differingFraction).toBe(0);
  expect(d3.differingFraction).toBeGreaterThan(0);
  await saveScreenshot(page, 'capability-settings', 'settings-pad-noon-ultra');
  await expectNoErrors(page, pageLog);
});

/** GPU objects of the page: textures and buffers alive (created less destroyed) by label, pipelines and bind groups created. */
interface GpuCounts {
  textures: Record<string, number>;
  buffers: Record<string, number>;
  pipelines: number;
  bindGroups: number;
}

test('every setting through every level, then every preset five times over: no GPU error, no leaked texture or buffer, no pipeline created, bind groups steady; a pending change is not idle', async ({ page, pageLog }) => {
  await page.addInitScript(() => {
    const live = { textures: new Map<object, string>(), buffers: new Map<object, string>(), pipelines: 0, bindGroups: 0 };
    (window as unknown as { __gpuLive: typeof live }).__gpuLive = live;
    const D = GPUDevice.prototype;
    const createTexture = D.createTexture;
    D.createTexture = function (this: GPUDevice, d: GPUTextureDescriptor) {
      const t = createTexture.call(this, d);
      live.textures.set(t, d.label ?? '(no label)');
      return t;
    };
    const destroyTexture = GPUTexture.prototype.destroy;
    GPUTexture.prototype.destroy = function (this: GPUTexture) {
      live.textures.delete(this);
      return destroyTexture.call(this);
    };
    const createBuffer = D.createBuffer;
    D.createBuffer = function (this: GPUDevice, d: GPUBufferDescriptor) {
      const b = createBuffer.call(this, d);
      live.buffers.set(b, d.label ?? '(no label)');
      return b;
    };
    const destroyBuffer = GPUBuffer.prototype.destroy;
    GPUBuffer.prototype.destroy = function (this: GPUBuffer) {
      live.buffers.delete(this);
      return destroyBuffer.call(this);
    };
    const proto = D as unknown as Record<string, (this: GPUDevice, d: unknown) => unknown>;
    for (const name of ['createRenderPipeline', 'createComputePipeline', 'createRenderPipelineAsync', 'createComputePipelineAsync']) {
      const create = proto[name]!;
      proto[name] = function (this: GPUDevice, d: unknown) {
        live.pipelines++;
        return create.call(this, d);
      };
    }
    const createBindGroup = D.createBindGroup;
    D.createBindGroup = function (this: GPUDevice, d: GPUBindGroupDescriptor) {
      live.bindGroups++;
      return createBindGroup.call(this, d);
    };
  });
  await page.setViewportSize({ width: 1600, height: 900 });
  await openPage(page, '/labs/integration/?scene=pad&stage=1&sun=95,8&sunsite=earth,18.987556,-155.603239&throttle=1&hud=0&withart=1', { timeoutMs: 240_000 });
  await assertDiscreteGpu(page);
  await page.waitForFunction(() => window.__test!.isIdle(), undefined, { timeout: 180_000 });
  const count = (): Promise<GpuCounts> =>
    page.evaluate(() => {
      const live = (window as unknown as { __gpuLive: { textures: Map<object, string>; buffers: Map<object, string>; pipelines: number; bindGroups: number } }).__gpuLive;
      const by = (m: Map<object, string>): Record<string, number> => {
        const out: Record<string, number> = {};
        for (const label of m.values()) out[label] = (out[label] ?? 0) + 1;
        return out;
      };
      return { textures: by(live.textures), buffers: by(live.buffers), pipelines: live.pipelines, bindGroups: live.bindGroups };
    });
  const total = (c: Record<string, number>): number => Object.values(c).reduce((x, y) => x + y, 0);
  const changed = (from: Record<string, number>, to: Record<string, number>): Record<string, number> => {
    const diff: Record<string, number> = {};
    for (const k of new Set([...Object.keys(from), ...Object.keys(to)])) if ((to[k] ?? 0) !== (from[k] ?? 0)) diff[k] = (to[k] ?? 0) - (from[k] ?? 0);
    return diff;
  };
  const settle = async (): Promise<void> => {
    await page.waitForFunction(() => window.__test!.isIdle(), undefined, { timeout: 180_000 });
    await page.evaluate(() => window.__test!.waitFrames(30));
  };
  const settings = await page.evaluate(() => window.__lab!.renderer.core.quality.settings().map((s) => ({ id: s.setting.id, apply: s.setting.apply, levels: s.setting.levels.map((l) => l.name) })));
  expect(settings.map((s) => s.id).sort()).toEqual(['ambientOcclusion', 'atmosphere', 'clouds', 'effects', 'shadows', 'terrain']);

  // A change that has not finished is work in progress: a capture that asks isIdle() meanwhile waits (review finding 14).
  const pendingSeen = await page.evaluate(
    async (p) => {
      const r = window.__lab!.renderer;
      const change = r.setQuality!(p);
      const during = r.isIdle();
      await new Promise((res) => setTimeout(res, 300));
      const inFade = r.isIdle();
      await change;
      return { during, inFade };
    },
    { ...ULTRA, levels: { shadows: 'low' } } as QualityProfile,
  );
  expect(pendingSeen).toEqual({ during: false, inFade: false });
  await page.evaluate((p) => window.__lab!.renderer.setQuality!(p), ULTRA);
  await settle();
  expect(await page.evaluate(() => window.__test!.isIdle())).toBe(true);

  const before = await count();
  const steps: string[] = [];
  for (const s of settings) {
    for (const level of s.levels) {
      const t0 = Date.now();
      await page.evaluate(([p]) => window.__lab!.renderer.setQuality!(p), [{ ...ULTRA, levels: { [s.id]: level } }] as const);
      const ms = Date.now() - t0;
      await page.evaluate(() => window.__test!.waitFrames(6));
      steps.push(`${s.id}=${level} ${ms} ms`);
      if (s.apply === 'rebuild' && level !== 'ultra') expect(ms, `${s.id} ${level}: the rebuild runs under the 1 s fade`).toBeGreaterThanOrEqual(900);
    }
  }
  await page.evaluate((p) => window.__lab!.renderer.setQuality!(p), ULTRA);
  await settle();
  const afterSweep = await count();
  const caps = { low: 0.9, medium: 1.6, high: 2.4, ultra: 1000 };
  const cycles: GpuCounts[] = [];
  const CYCLES = 5;
  for (let cycle = 0; cycle < CYCLES; cycle++) {
    for (const preset of ['low', 'medium', 'high', 'ultra'] as const) {
      await page.evaluate(([p]) => window.__lab!.renderer.setQuality!(p), [{ ...ULTRA, pixelCap: caps[preset], levels: Object.fromEntries(settings.map((s) => [s.id, preset])) }] as const);
      await page.evaluate(() => window.__test!.waitFrames(30));
      if (cycle === 0) {
        await saveScreenshot(page, 'capability-settings', `settings-pad-liftoff-${preset}`);
        steps.push(`preset ${preset}: render scale ${(await page.evaluate(() => window.__perf!.renderScale)).toFixed(3)}`);
      }
    }
    await settle();
    cycles.push(await count());
  }
  const after = cycles.at(-1)!;
  const perCycle = cycles.map((c, i) => {
    const prev = i === 0 ? afterSweep : cycles[i - 1]!;
    return { pipelines: c.pipelines - prev.pipelines, bindGroups: c.bindGroups - prev.bindGroups, textures: total(c.textures), buffers: total(c.buffers) };
  });
  console.log(`[settings] ${steps.join('; ')}`);
  console.log(`[settings] live textures before ${total(before.textures)}, after the sweep ${total(afterSweep.textures)}, after ${CYCLES} preset cycles ${total(after.textures)}; live buffers ${total(before.buffers)} / ${total(afterSweep.buffers)} / ${total(after.buffers)}; changed labels: ${JSON.stringify({ textures: changed(before.textures, after.textures), buffers: changed(before.buffers, after.buffers) })}`);
  console.log(`[settings] per preset cycle (4 changes each): ${JSON.stringify(perCycle)}; pipelines created by the sweep ${afterSweep.pipelines - before.pipelines}`);
  expect(changed(before.textures, after.textures)).toEqual({});
  expect(changed(before.buffers, after.buffers)).toEqual({});
  // Every pipeline a level needs was created at start-up: changing levels compiles nothing.
  expect(after.pipelines - before.pipelines).toBe(0);
  // Bind groups are remade when targets are reallocated; what a cycle makes does not grow from cycle to cycle.
  const made = perCycle.map((c) => c.bindGroups);
  expect(Math.max(...made.slice(1)) - Math.min(...made.slice(1))).toBeLessThanOrEqual(Math.max(8, 0.05 * made[1]!));
  await expectNoErrors(page, pageLog);
});

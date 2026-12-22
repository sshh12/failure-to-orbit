/**
 * THE v2 BUDGET COLUMNS THAT EXIST IN THE INTEGRATED APP ("v2 checkpoints"; app-integration-1's
 * acceptance): MENU / TURNTABLE, TRANSIT and MAP, measured on the menu path in real Chrome on the discrete GPU at
 * 2560 x 1440, the renderer pinned at the Ultra default (`&scale=1&governor=off`: the columns are stated there),
 * under the GPU lock. Per scene: the GPU frame's p99 against the 11.0 ms budget, and each owner's line against
 * the sum of its rows in the column (a feature's own passes plus its share of the core's, `window.__perf`).
 *
 * The scenes: the title over the planet; the turntable ("Choose a craft": the display craft on the home pad);
 * the transit from the launch key to control on the pad (one window over all of it); the map of the craft on
 * the pad. The column "low Mars orbit from a scenario start" is the direct path's (app.perf.spec.ts); the
 * column's "10,000 census objects" need a universe with them and are not this page's scene: the map row is
 * the map of one craft, said in the record.
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/app/menuBudget.perf.spec.ts --project=perf
 *
 * Record: out/app-integration-1/menu-budget.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { assertDiscreteGpu, expect, expectNoErrors, openPage, test, withGpuLock } from '../harness';
import { heroSettled, key, settle, waitMain } from './menuDriver';

test.use({ viewport: { width: 2560, height: 1440 } });
test.setTimeout(20 * 60_000);

const FRAME_BUDGET_MS = 11;
/** The columns by render feature id: the sums of each owner's rows, ms. */
const COLUMNS: Record<string, Record<string, number>> = {
  // core fixed 3.0; terrain G-buffer 1.5 + shadow 0.4; vehicles 0.5 + shadows 0.3; atmosphere 0.9 + clouds 1.3; ocean 0.1; sky 0.3; overlays 0.25
  menu: { core: 3.0, terrain: 1.9, vehicle: 0.8, site: 0, cockpit: 0, atmosphere: 2.2, ocean: 0.1, sky: 0.3, vfx: 0, map: 0.25 },
  turntable: { core: 3.0, terrain: 1.9, vehicle: 0.8, site: 0, cockpit: 0, atmosphere: 2.2, ocean: 0.1, sky: 0.3, vfx: 0, map: 0.25 },
  // terrain 1.5 + 0.5 + rocks 0.15; vehicles 0.8 + 0.4; structures 0.5; atmosphere 0.9 + clouds 1.2; ocean 0.6; sky 0.2; vfx 0.3; overlays 0.15
  transit: { core: 3.0, terrain: 2.15, vehicle: 1.2, site: 0.5, cockpit: 0, atmosphere: 2.1, ocean: 0.6, sky: 0.2, vfx: 0.3, map: 0.15 },
  // terrain 1.2 + 0.3; vehicles 0.3 + 0.1; atmosphere 0.9 + clouds 1.3; ocean 0.1; sky 0.3; overlays and icons 0.4
  map: { core: 3.0, terrain: 1.5, vehicle: 0.4, site: 0, cockpit: 0, atmosphere: 2.2, ocean: 0.1, sky: 0.3, vfx: 0, map: 0.4 },
};

interface Scene {
  frames: number;
  gpu: { p50: number; p99: number };
  raf: { p50: number; p99: number; max: number; over33ms: number; count: number };
  features: Record<string, number>;
}
const begin = (page: Page): Promise<void> => page.evaluate(() => window.__test!.resetPerf());
const read = (page: Page): Promise<Scene> =>
  page.evaluate(() => {
    const p = window.__test!.perf()!;
    return { frames: p.raf.count, gpu: { p50: p.gpu.p50, p99: p.gpu.p99 }, raf: { ...p.raf }, features: Object.fromEntries(Object.entries(p.features).map(([k, v]) => [k, v.gpuMs])) };
  });
const steady = async (page: Page): Promise<Scene> => {
  await begin(page);
  await settle(page, 300);
  return read(page);
};

test('the v2 budget columns of the menu path at the Ultra default: the title, the turntable, the transit, the map', async ({ page, pageLog }) => {
  await withGpuLock(async () => {
    await openPage(page, '/?mute=1&scale=1&governor=off', { timeoutMs: 300_000 });
    await assertDiscreteGpu(page);
    expect((await page.evaluate(() => window.__graphics!())).started, 'a pinned renderer takes no profile: the Ultra default').toBe(false);
    const scenes: Record<string, Scene> = {};
    await heroSettled(page);
    scenes['menu'] = await steady(page);
    await key(page, 'Enter', 'hub/play');
    await key(page, 'Enter', 'deploy/vehicle');
    await heroSettled(page);
    scenes['turntable'] = await steady(page);
    await key(page, 'Enter', 'deploy/pad');
    await heroSettled(page);
    await key(page, 'Enter', 'deploy/briefing');
    await heroSettled(page);
    await begin(page);
    await page.keyboard.press('Enter');
    await waitMain(page, 'flight', 180_000);
    scenes['transit'] = await read(page);
    await settle(page, 120);
    await page.evaluate(() => window.__test!.setView('map'));
    await settle(page, 180);
    scenes['map'] = await steady(page);

    const out = path.resolve('out', 'app-integration-1');
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'menu-budget.json'), JSON.stringify({ at: new Date().toISOString(), viewport: '2560 x 1440', query: 'scale=1&governor=off', note: 'the map is the map of one craft on the pad, not of 10,000 census objects', columns: COLUMNS, scenes }, null, 1));
    for (const [name, s] of Object.entries(scenes)) {
      const col = COLUMNS[name]!;
      const lines = Object.keys(col).map((id) => `${id} ${(s.features[id] ?? 0).toFixed(2)}/${col[id]!.toFixed(2)}${(s.features[id] ?? 0) > col[id]! + 0.05 ? ' OVER' : ''}`);
      console.log(`[budget] ${name}: GPU p50 ${s.gpu.p50.toFixed(2)} / p99 ${s.gpu.p99.toFixed(2)} ms of ${FRAME_BUDGET_MS}; ${s.frames} frames, interval p99 ${s.raf.p99.toFixed(1)} ms, ${s.raf.over33ms} of 33 ms or more; per owner measured/column: ${lines.join(', ')}`);
    }
    for (const [name, s] of Object.entries(scenes)) {
      expect.soft(s.gpu.p99, `${name}: the GPU frame's p99 inside the budget`).toBeLessThanOrEqual(FRAME_BUDGET_MS);
      for (const [id, ms] of Object.entries(COLUMNS[name]!)) expect.soft(s.features[id] ?? 0, `${name}: ${id} against its column`).toBeLessThanOrEqual(ms + 0.05);
    }
    await expectNoErrors(page, pageLog);
  });
});

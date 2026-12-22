/**
 * planet-render rounds 3 and 4: THE FRAME'S COST OF THE DECK'S DETAIL (round 4: its weather), as before | after pairs in
 * ONE job of class gpu-quiet (the lead's request planet-render-1: the frame's p99 with Jupiter's deck filling it was
 * 8.97 ms at round 2's end; not over 9.3 ms after; request planet-render-2: the giants' pass at most 0.45 ms p99). The same scene, settings and ballast as giants.perf.spec.ts (2560 x 1440, quality 1,
 * attribution mode, a ballast at about 7 ms; Jupiter's deck from 1,000 km at phase 30, fov 60; and the limb from
 * 3,000 km), the deck without its detail (`detail=0`, round 2's deck) and with it, in the order off, on, off, on: each
 * arm a fresh page, five windows of 160 frames, the median of the windows' p50 / p99.
 *
 *   node tools/dev/heavy.mjs --class=gpu-quiet -- npx playwright test tests/browser/giants/detail.perf.spec.ts --project=perf
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { assertDiscreteGpu, expect, expectNoErrors, openPage, test, waitIdle, withGpuLock } from '../harness';
import type { GiantView } from '../../../labs/giants/main';

test.use({ viewport: { width: 2560, height: 1440 } });

interface Win {
  passes: Record<string, { p50: number; p99: number }>;
  frame: number;
}

const median = (v: number[]): number => [...v].sort((a, b) => a - b)[v.length >> 1]!;

async function windows(page: Page): Promise<Win[]> {
  const out: Win[] = [];
  for (let w = 0; w < 5; w++) {
    out.push(
      await page.evaluate(async (first) => {
        await window.__test!.waitFrames(first ? 60 : 8);
        window.__test!.resetPerf();
        await window.__test!.waitFrames(160);
        const ps = window.__giants!.app.renderer.passStats();
        const passes: Record<string, { p50: number; p99: number }> = {};
        for (const [n, v] of Object.entries(ps)) passes[n] = { p50: v.p50, p99: v.p99 };
        return { passes, frame: window.__test!.perf()!.gpu.p99 };
      }, w === 0),
    );
  }
  return out;
}

function summarise(ws: Win[], prefix: string): { p50: number; p99: number } {
  const sum = (w: Win, key: 'p50' | 'p99'): number => Object.entries(w.passes).filter(([n]) => n.startsWith(prefix)).reduce((a, [, v]) => a + v[key], 0);
  return { p50: median(ws.map((w) => sum(w, 'p50'))), p99: median(ws.map((w) => sum(w, 'p99'))) };
}

const SCENES: { name: string; view: GiantView }[] = [
  { name: 'jupiter, the deck fills the frame (1,000 km over it)', view: { altitude: 1.0e6, phaseDeg: 30, fovDeg: 60 } },
  { name: 'jupiter, the limb from 3,000 km', view: { altitude: 3.0e6, phaseDeg: 45, look: 'limb', fovDeg: 60 } },
];

test('the frame with Jupiter\'s deck filling it, the deck without and with its detail', async ({ page, pageLog }) => {
  test.setTimeout(9 * 60_000);
  const rows: Record<string, unknown>[] = [];
  await withGpuLock(async () => {
    for (const [arm, detail] of [['off', false], ['on', true], ['off', false], ['on', true]] as const) {
      await openPage(page, `/labs/giants/?giant=jupiter&paused=1&hud=0&perf=features&governor=off&scale=1${detail ? '' : '&detail=0'}`);
      await assertDiscreteGpu(page);
      await waitIdle(page, 30);
      const per = await page.evaluate(async () => {
        window.__giants!.heavy.set(400);
        await window.__test!.waitFrames(90);
        window.__test!.resetPerf();
        await window.__test!.waitFrames(60);
        return (window.__giants!.app.renderer.passStats()['lab-heavy.burn']?.p50 ?? 0) / 400;
      });
      expect(per).toBeGreaterThan(0);
      await page.evaluate((n) => window.__giants!.heavy.set(n), Math.round(7 / per));
      for (const s of SCENES) {
        await page.evaluate((v) => window.__giants!.view(v), s.view);
        await waitIdle(page, 30);
        const ws = await windows(page);
        const row = {
          arm,
          scene: s.name,
          giants: summarise(ws, 'giants.'),
          atmosphere: summarise(ws, 'atmosphere.'),
          lighting: summarise(ws, 'core.lighting'),
          ballast: summarise(ws, 'lab-heavy.'),
          frameP99: median(ws.map((w) => w.frame)),
        };
        rows.push(row);
        console.log(`[${arm}] ${s.name}: giants ${row.giants.p50.toFixed(3)} / ${row.giants.p99.toFixed(3)} ms, atmosphere ${row.atmosphere.p99.toFixed(3)}, lighting ${row.lighting.p99.toFixed(3)}, frame p99 ${row.frameP99.toFixed(2)} (ballast ${row.ballast.p50.toFixed(2)})`);
      }
      await expectNoErrors(page, pageLog);
    }
  });
  // (Round 5: the rows under r5/; round 4's are r4/perf-weather.json.)
  fs.mkdirSync(path.resolve('out/screens/planet-render/r5'), { recursive: true });
  fs.writeFileSync(path.resolve('out/screens/planet-render/r5/perf-weather.json'), JSON.stringify(rows, null, 1));
  for (const r of rows.filter((x) => x['arm'] === 'on' && String(x['scene']).includes('fills'))) {
    // Round 4 (ruling 2 point 6): the giants' pass with Jupiter's deck filling a 1440p frame at
    // most 0.45 ms p99 (round 2: 0.086; round 3: 0.83 to 0.89).
    expect.soft((r['giants'] as { p99: number }).p99, 'the giants\' passes p99 with the deck and its weather filling the frame (ms)').toBeLessThanOrEqual(0.45);
    // Round 3's line: the frame's p99 not over 9.3 ms.
    expect.soft(r['frameP99'] as number, 'frame p99 with the deck and its weather filling the frame (ms)').toBeLessThanOrEqual(9.3);
  }
});

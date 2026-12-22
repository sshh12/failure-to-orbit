/**
 * planet-render round 1, acceptance (e): the frame's cost with a giant filling the screen and with none in view,
 * at 1440p, quality 1, in attribution mode (every feature's hook in its own timed pass), with a ballast that holds
 * the GPU at the clock of a real frame. Reported per pass: the median over windows of each
 * window's p50 and p99. Lines of ARCHITECTURE 29.1's LEO column the giant's passes stand against: the terrain's
 * G-buffer (1.5 ms; the deck is the giant's surface), the atmosphere (0.9 ms); the rings have no line (a package
 * without one may cost 0.1 ms). Class gpu, alone on the GPU.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { assertDiscreteGpu, expect, expectNoErrors, openPage, test, waitIdle, withGpuLock } from '../harness';
import type { GiantView } from '../../../labs/giants/main';

test.use({ viewport: { width: 2560, height: 1440 } });

interface Window {
  passes: Record<string, { p50: number; p99: number }>;
  frame: number;
}

const median = (v: number[]): number => [...v].sort((a, b) => a - b)[v.length >> 1]!;

async function windows(page: Page): Promise<Window[]> {
  const out: Window[] = [];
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

function summarise(ws: Window[], prefix: string): { p50: number; p99: number } {
  const sum = (w: Window, key: 'p50' | 'p99'): number => Object.entries(w.passes).filter(([n]) => n.startsWith(prefix)).reduce((a, [, v]) => a + v[key], 0);
  return { p50: median(ws.map((w) => sum(w, 'p50'))), p99: median(ws.map((w) => sum(w, 'p99'))) };
}

const SCENES: { giant: string; name: string; view: GiantView }[] = [
  { giant: 'jupiter', name: 'jupiter, the deck fills the frame (1,000 km over it)', view: { altitude: 1.0e6, phaseDeg: 30, fovDeg: 60 } },
  { giant: 'jupiter', name: 'jupiter, the limb from 3,000 km', view: { altitude: 3.0e6, phaseDeg: 45, look: 'limb', fovDeg: 60 } },
  { giant: 'saturn', name: 'saturn, the disc and the rings fill the frame', view: { radii: 2.6, phaseDeg: 0, ring: { elevationDeg: 25, azimuthDeg: 20 }, fovDeg: 60 } },
  { giant: 'jupiter', name: 'jupiter behind the camera (none in view)', view: { radii: 20, phaseDeg: 45, fovDeg: 60, aimDeg: [180, 0] } },
];

test('the frame with a giant filling the screen and with none in view', async ({ page, pageLog }) => {
  test.setTimeout(19 * 60_000);
  const rows: unknown[] = [];
  await withGpuLock(async () => {
    for (const giant of ['jupiter', 'saturn']) {
      await openPage(page, `/labs/giants/?giant=${giant}&paused=1&hud=0&perf=features&governor=off&scale=1`);
      await assertDiscreteGpu(page);
      await waitIdle(page, 30);
      // The ballast at about 7 ms, calibrated while it runs.
      const per = await page.evaluate(async () => {
        window.__giants!.heavy.set(400);
        await window.__test!.waitFrames(90);
        window.__test!.resetPerf();
        await window.__test!.waitFrames(60);
        return (window.__giants!.app.renderer.passStats()['lab-heavy.burn']?.p50 ?? 0) / 400;
      });
      expect(per).toBeGreaterThan(0);
      await page.evaluate((n) => window.__giants!.heavy.set(n), Math.round(7 / per));
      for (const s of SCENES.filter((x) => x.giant === giant)) {
        await page.evaluate((v) => window.__giants!.view(v), s.view);
        await waitIdle(page, 30);
        const ws = await windows(page);
        const mid = ws[ws.length >> 1]!;
        const row = {
          scene: s.name,
          giants: summarise(ws, 'giants.'),
          giantsGBuffer: summarise(ws, 'giants.gbuffer'),
          giantsTransparent: summarise(ws, 'giants.transparent'),
          atmosphere: summarise(ws, 'atmosphere.'),
          lighting: summarise(ws, 'core.lighting'),
          ballast: summarise(ws, 'lab-heavy.'),
          frameP99: median(ws.map((w) => w.frame)),
          passes: Object.fromEntries(Object.entries(mid.passes).filter(([, v]) => v.p99 > 0.005)),
        };
        rows.push(row);
        console.log(`${s.name}: giants ${row.giants.p50.toFixed(3)} / ${row.giants.p99.toFixed(3)} ms (G-buffer ${row.giantsGBuffer.p99.toFixed(3)}, transparent ${row.giantsTransparent.p99.toFixed(3)}), atmosphere ${row.atmosphere.p50.toFixed(3)} / ${row.atmosphere.p99.toFixed(3)}, lighting ${row.lighting.p99.toFixed(3)}, frame p99 ${row.frameP99.toFixed(2)} (ballast ${row.ballast.p50.toFixed(2)})`);
      }
      await expectNoErrors(page, pageLog);
    }
  });
  fs.mkdirSync(path.resolve('out/screens/planet-render'), { recursive: true });
  fs.writeFileSync(path.resolve('out/screens/planet-render/perf.json'), JSON.stringify(rows, null, 1));
});

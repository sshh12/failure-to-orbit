import { defineConfig } from '@playwright/test';
import { chromeArgs } from './tests/browser/chromeArgs';

/**
 * Browser tests run in the INSTALLED Chrome (or Edge with E2E_CHANNEL=msedge) in new-headless mode, which has real
 * WebGPU on the discrete GPU. Playwright's bundled headless shell has no WebGPU adapter: never remove `channel`.
 *
 *   functional  everything that asserts no time
 *   perf        *.perf.spec.ts; each test wraps its measurement in withGpuLock()
 *   mission     tests/browser/mission; the long real-time flight
 *   multiplayer tests/browser/multiplayer and tests/browser/start; players on the whole local stack (npm run e2e:multiplayer)
 *
 * tests/browser/globalSetup.ts serves the pages; tests open them with appUrl(). Two WebGPU browsers at once can take the
 * graphics driver down, so start every run through `node tools/dev/heavy.mjs --class=gpu -- ...`.
 */
const runId = (process.env.E2E_RUN_ID ??= `${Date.now()}-${process.pid}`);

export default defineConfig({
  testDir: 'tests/browser',
  globalSetup: './tests/browser/globalSetup.ts',
  outputDir: `test-results/${runId}`,
  timeout: 120_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  forbidOnly: true,
  reporter: [['list']],
  use: {
    channel: process.env.E2E_CHANNEL ?? 'chrome',
    headless: process.env.E2E_HEADED ? false : true,
    viewport: { width: 1280, height: 720 },
    deviceScaleFactor: 1,
    // A page's requests are the page's own in every spec that counts or answers them. What the worker does is tested in tests/unit/shell.
    serviceWorkers: 'block',
    launchOptions: { args: chromeArgs() },
    trace: 'off',
    video: 'off',
  },
  projects: [
    { name: 'functional', testIgnore: ['**/*.perf.spec.ts', 'mission/**', 'multiplayer/**', 'start/**'] },
    { name: 'perf', testMatch: ['**/*.perf.spec.ts'] },
    { name: 'mission', testMatch: ['mission/**/*.spec.ts'], timeout: 3 * 60 * 60_000 },
    { name: 'multiplayer', testMatch: ['multiplayer/**/*.spec.ts', 'start/**/*.spec.ts'], testIgnore: ['**/*.perf.spec.ts'], timeout: 20 * 60_000 },
  ],
});

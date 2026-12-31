import { defineConfig } from '@playwright/test';
import { chromeArgs } from '../../../browser/chromeArgs';

/**
 * THE CLIENT'S BROWSER LINE (brief `netcode-client`: "the same client bundle runs in Node (bots) and in Chrome").
 * The package owns no directory under tests/browser (the root configuration's `testDir`), so its spec lives
 * beside its Node suites and runs with this configuration, which is the root one pointed at this directory:
 * the same installed Chrome with the same arguments, the lead's `globalSetup` (the pages are a SNAPSHOT OF
 * HEAD: PACKAGE_RULES 14a; commit before a run), one worker.
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test -c tests/net/client/browser/playwright.config.ts
 */
const runId = (process.env.E2E_RUN_ID ??= `${Date.now()}-${process.pid}`);
/** The arguments that keep a background tab running at full rate (the harness's and Playwright's): not used by this batch. */
const BACKGROUND = ['--disable-background-timer-throttling', '--disable-renderer-backgrounding', '--disable-backgrounding-occluded-windows', '--disable-features=CalculateNativeWinOcclusion,TcpPortRandomizationWin'];

export default defineConfig({
  testDir: '.',
  globalSetup: '../../../browser/globalSetup.ts',
  outputDir: `../../../../test-results/${runId}`,
  timeout: 240_000,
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
    // A HIDDEN TAB MUST BE A PLAYER'S HIDDEN TAB: the harness's arguments and Playwright's own defaults both switch
    // the throttling of background tabs off (their timers, their renderer's priority, the occlusion check), which
    // is right for a renderer's measurement and wrong here. This batch leaves those as Chrome ships them, so that
    // a tab behind another gets no animation frame and one timer a second: the condition the session's keep-alive
    // worker exists for. (Every other test of the batch has its page in front.)
    launchOptions: { args: chromeArgs().filter((a) => !BACKGROUND.includes(a)), ignoreDefaultArgs: BACKGROUND },
    trace: 'off',
    video: 'off',
  },
  // (THE HIDDEN-TAB LINE drives no page of Playwright's: a page Playwright drives is never hidden, in a window or
  // without one, because of its focus emulation. The test starts the installed Chrome itself, in a window, and
  // speaks the DevTools protocol: net.spec.ts. One project.)
});

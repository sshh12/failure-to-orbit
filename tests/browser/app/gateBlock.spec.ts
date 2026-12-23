/**
 * THE GATE'S BLOCK PAGES STILL DO NOT REQUEST THE PROGRAM (app-integration-1's acceptance), on
 * the page as this package made it: the entry is a 14 kB chunk that asks for the program with `import()`, and a
 * page that passes asks for the endpoint document, the definitions and the boot pack. A visitor the gate turns
 * away must have asked for none of them: not the entry, not the program, not a definition, not a tile.
 *
 * It runs on whichever page the harness serves: the dev server's (the gate inlined by tools/server/gatePlugin.ts,
 * the program as modules under /src), and THE PRODUCTION BUILD when the local stack serves it (the two chunks
 * under /assets):
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/app/gateBlock.spec.ts --project=functional
 *   STACK_NAME=fto-app-integration-1 node tools/dev/heavy.mjs --class=gpu -- npm run stack -- --page=build -- npx playwright test tests/browser/app/gateBlock.spec.ts --project=functional
 *
 * (tests/browser/gate/built.spec.ts holds the same line on a build made in memory, with the gate's other pages.)
 * Pictures: out/screens/app-integration-1/gate-block-*.png (looked at).
 */
import { devices, type BrowserContext, type Page } from '@playwright/test';
import { appUrl, expect, saveScreenshot, test } from '../harness';

/** What only a page that passed the gate may ask for: the entry and the program, the definitions, the endpoint document, the boot pack, any baked data. */
const PROGRAM = /^\/(assets\/[^/]+\.js$|src\/app\/|src\/shell\/|src\/render\/|defs\/|endpoints\.json$|packs\.json$|boot\/|tiles\/|sky\/|assets\/(vehicle|terrain|cockpit|audio)\/)/;
const WHERE = process.env.STACK_URL ? 'the production build on the local stack' : 'the dev server';

async function blocked(context: BrowserContext, name: string): Promise<{ page: Page; asked: string[]; reason: string }> {
  const asked: string[] = [];
  const origin = new URL(appUrl('/')).origin;
  context.on('request', (r) => {
    const url = new URL(r.url());
    if (url.origin === origin) asked.push(url.pathname);
  });
  const page = await context.newPage();
  await page.goto(appUrl('/'));
  await page.waitForSelector('#fto-gate[data-reason]', { timeout: 30_000 });
  await page.waitForLoadState('networkidle');
  // (A page that would go on asks for its program within a moment of the gate's verdict: none may come.)
  await page.waitForTimeout(1500);
  const reason = (await page.locator('#fto-gate').getAttribute('data-reason')) ?? '';
  console.log(`${WHERE}, ${name}: the block page "${reason}" ("${((await page.locator('#fto-gate h1').textContent()) ?? '').trim()}"); asked for ${asked.length} address(es): ${asked.join(', ')}`);
  await saveScreenshot(page, 'app-integration-1', `gate-block-${name}`);
  return { page, asked, reason };
}

test('a phone without WebGPU gets the block page and asks for nothing of the program', async ({ browser }) => {
  const context = await browser.newContext({ ...devices['Pixel 7'] });
  await context.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, 'gpu', { get: () => undefined, configurable: true });
  });
  const { page, asked, reason } = await blocked(context, 'phone');
  expect(reason).toBe('noWebGpu');
  expect(asked.filter((p) => PROGRAM.test(p)), 'nothing of the program was asked for').toEqual([]);
  expect(await page.evaluate(() => typeof window.__menu), 'no program runs').toBe('undefined');
  await context.close();
});

test('a browser without WebGPU gets the block page and asks for nothing of the program', async ({ browser }) => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  await context.addInitScript(() => {
    Object.defineProperty(Navigator.prototype, 'gpu', { get: () => undefined, configurable: true });
  });
  const { page, asked, reason } = await blocked(context, 'no-webgpu');
  expect(reason).not.toBe('');
  expect(asked.filter((p) => PROGRAM.test(p)), 'nothing of the program was asked for').toEqual([]);
  expect(await page.evaluate(() => typeof window.__menu), 'no program runs').toBe('undefined');
  await context.close();
});

/**
 * Cold start (shell-menu): with only the boot set resident (definitions, the type, the
 * LabPlanet instead of the render packages) and the hangar's data held back by the fixture, the title renders,
 * reports real progress per step in its status line, and does not begin on a key; when the hangar's data is
 * resident Play opens and a key begins.
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/menu/coldstart.spec.ts --project=functional
 */
import { assertDiscreteGpu, expect, expectNoErrors, openPage, saveScreenshot, test } from '../harness';
import { clipped, hooks, waitState } from './menuPage';

test.setTimeout(10 * 60_000);

test('the title reports the boot progress and opens Play only when the hangar data is resident', async ({ page, pageLog }) => {
  const asked: string[] = [];
  page.on('request', (r) => asked.push(new URL(r.url()).pathname));
  await openPage(page, '/labs/shell/?governor=off&planet=1&holdboot=1', { timeoutMs: 600_000 });
  await assertDiscreteGpu(page);
  await waitState(page, 'title');
  // One line and one bar under the wordmark, in the player's words: what is loading now, and how far the whole is.
  const status = page.locator('[data-testid="boot-progress"]');
  await expect(status).toBeVisible();
  const seen = new Set<string>();
  // Every step but the hangar finishes; the hangar's stays open and Play with it. The line names each step on the way.
  await page.waitForFunction(() => /loading the hangar · \d+ %/i.test(document.querySelector('[data-testid="boot-progress"]')?.textContent ?? ''), undefined, { timeout: 120_000, polling: 50 });
  seen.add((await status.textContent())!);
  const percent = Number(/(\d+) %/.exec((await status.textContent())!)![1]);
  expect(percent).toBeGreaterThanOrEqual(50);
  expect(percent).toBeLessThan(100);
  await expect(page.locator('[data-testid="begin"]')).toBeHidden();
  expect(await clipped(page)).toEqual([]);
  await saveScreenshot(page, 'shell-menu', 'coldstart-loading-1280');
  await page.keyboard.press('Enter');
  await page.evaluate(() => window.__test!.waitFrames(20));
  expect((await hooks(page)).state).toBe('title');
  // Nothing but the boot set was fetched for the title: of the tiles only the index, the manifests and the
  // low-resolution globals the planet stand-in draws; no tile page, no pack.
  const bootSet = (p: string): boolean => p === '/tiles/index.json' || /^\/tiles\/[^/]+\/manifest\.json$/.test(p) || /^\/tiles\/[^/]+\/globals\//.test(p);
  expect(asked.filter((p) => (p.startsWith('/tiles/') && !bootSet(p)) || p.includes('/packs/'))).toEqual([]);
  await page.evaluate(() => (window.__shell as unknown as { releaseHangar(): void }).releaseHangar());
  await expect(page.locator('[data-testid="begin"]')).toBeVisible({ timeout: 10_000 });
  await expect(page.locator('[data-testid="begin"]')).toContainText('Press any key');
  await expect(status).toBeHidden();
  await page.keyboard.press('Enter');
  await waitState(page, 'hub/play');
  await expectNoErrors(page, pageLog);
});

/**
 * Auto on a phone held upright, 390 x 844 points: from a flight to an order in three taps with one thumb, what cannot be done says why,
 * and nothing that is pressed is smaller than a finger.
 */
import type { Page } from '@playwright/test';
import { appUrl, expect, saveScreenshot, test } from './harness';

const PHONE = { viewport: { width: 390, height: 844 }, screen: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
const SHOTS = 'ui-goals';

/** The box of the first of these that is seen, in points of the glass: a page laid out wider than the phone is drawn small on it. */
async function boxOf(page: Page, selector: string, text?: string): Promise<{ x: number; y: number; width: number; height: number } | null> {
  return page.evaluate(
    ([sel, words]) => {
      const scale = visualViewport?.scale ?? 1;
      for (const e of document.querySelectorAll(sel!)) {
        const r = e.getBoundingClientRect();
        if (r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden' && (!words || e.textContent!.includes(words))) return { x: r.x * scale, y: r.y * scale, width: r.width * scale, height: r.height * scale };
      }
      return null;
    },
    [selector, text ?? ''] as const,
  );
}

/** A flight on the glass, and its goals with it. */
async function open(page: Page, query: string): Promise<void> {
  // (A busy machine runs out of sockets, and a page that was not served a part of itself waits for it for good: it is asked for again.)
  for (let tries = 1; ; tries++) {
    await page.goto(appUrl(query));
    const late = await page.waitForFunction(() => window.__app !== undefined && !window.__app.loading().active, undefined, { timeout: 80_000 }).then(() => null, String);
    if (late === null) break;
    if (tries === 3) throw new Error(`the flight did not open (${late}); still busy: ${JSON.stringify(await page.evaluate(() => window.__app?.busyFeatures()))}`);
  }
  await page.waitForFunction(() => window.__test!.isIdle(), undefined, { timeout: 60_000 });
  await expect(page.getByTestId('goal-panel')).toHaveCount(1);
  // (What a page says of the device it is on is read and put away.)
  const said = page.getByRole('button', { name: 'Dismiss' });
  if (await said.isVisible()) await said.click();
}

/** One tap of a thumb, where a control is really seen: on the glass, and large enough. */
async function tap(page: Page, selector: string, text?: string): Promise<void> {
  await expect.poll(() => boxOf(page, selector, text), { message: `${selector} ${text ?? ''} is on the glass` }).not.toBeNull();
  const b = (await boxOf(page, selector, text))!;
  const at = { x: b.x + b.width / 2, y: b.y + b.height / 2 };
  expect(at.x, `${selector} within the glass`).toBeLessThan(390);
  expect(at.y, `${selector} within the glass`).toBeLessThan(844);
  const over = await page.evaluate(
    ([sel, x, y]) => {
      const scale = visualViewport?.scale ?? 1;
      const top = document.elementFromPoint(x / scale, y / scale);
      return top?.closest(sel) ? null : `${top?.tagName} ${top?.className} ${top?.textContent?.slice(0, 80)}`;
    },
    [selector, at.x, at.y] as const,
  );
  expect(over, `nothing lies over ${selector}`).toBeNull();
  // (The browser takes a tap in the page's own pixels.)
  const scale = await page.evaluate(() => visualViewport?.scale ?? 1);
  await page.touchscreen.tap(at.x / scale, at.y / scale);
}

/** Every control of the goals that is seen and lower or narrower than 44 points. */
const small = (page: Page): Promise<string[]> =>
  page.evaluate(() => {
    const scale = visualViewport?.scale ?? 1;
    return [...document.querySelectorAll('.goal button, .gstep button, .goal input')]
      .map((e) => ({ e, r: e.getBoundingClientRect() }))
      .filter(({ r }) => r.width > 0 && r.height > 0 && Math.min(r.width, r.height) * scale < 43.5)
      .map(({ e, r }) => `${e.textContent || e.tagName} ${Math.round(r.width * scale)}x${Math.round(r.height * scale)}`);
  });

test('Auto, land there: three taps, and the ship back with one', async ({ browser }) => {
  test.setTimeout(300_000);
  const context = await browser.newContext(PHONE);
  const page = await context.newPage();
  await open(page, '/?scenario=qa-lunar-orbit');
  const panel = page.getByTestId('goal-panel');

  await tap(page, '.gpilot', 'Auto');
  await expect(panel).toContainText('Where to?');
  await expect(panel).toContainText('Mare Tranquillitatis');
  await expect(panel).toContainText('Moon, below you');
  expect(await small(page)).toEqual([]);
  await saveScreenshot(page, SHOTS, 'sheet');

  await tap(page, '[data-row="below reach"] .pick', 'Land here');
  await expect(panel).toHaveAttribute('data-state', 'ready');
  await expect(panel).toContainText('Brake to land');
  await expect(panel).toContainText('Set down');
  expect(await small(page)).toEqual([]);
  await saveScreenshot(page, SHOTS, 'plan');

  await tap(page, '[data-focus="goal-auto"]');
  const step = page.getByTestId('goal-step');
  await expect(step).toContainText('AUTO');
  await expect(panel).toBeHidden();
  expect(await small(page)).toEqual([]);
  await saveScreenshot(page, SHOTS, 'flies');

  await tap(page, '[data-focus="goal-step-takeOver"]');
  await expect(step).toContainText('You have the ship.');
  await saveScreenshot(page, SHOTS, 'yours');
  expect(await page.evaluate(() => window.__test!.errors)).toEqual([]);
  await context.close();
});

test('what cannot be done says on the phone what is missing', async ({ browser }) => {
  test.setTimeout(300_000);
  const context = await browser.newContext(PHONE);
  const page = await context.newPage();
  await open(page, '/?scenario=fleet-solstice-kestrel');
  const panel = page.getByTestId('goal-panel');
  await tap(page, '.gpilot', 'Auto');
  await expect(page.locator('[data-row="body moon reach"]')).toContainText('No landing legs.');
  await tap(page, '[data-row="body moon orbit"] .pick');
  await expect(panel).toHaveAttribute('data-state', 'refused');
  await expect(panel).toContainText(/Not possible\. .*m\/s short/);
  await expect(page.locator('[data-focus="goal-auto"]')).toHaveCount(0);
  expect(await small(page)).toEqual([]);
  await saveScreenshot(page, SHOTS, 'refused');
  expect(await page.evaluate(() => window.__test!.errors)).toEqual([]);
  await context.close();
});

test('the way shown to a player at a desk', async ({ page, pageLog }) => {
  test.setTimeout(300_000);
  await open(page, '/?scenario=qa-lunar-orbit');
  await expect(page.locator('.gpilot')).toContainText('Auto');
  await page.keyboard.press('F4');
  await saveScreenshot(page, SHOTS, 'desk-sheet');
  await page.locator('[data-row="body moon orbit"] .pick').click();
  await expect(page.locator('[data-focus="goal-guide"]')).toBeVisible();
  await saveScreenshot(page, SHOTS, 'desk-plan');
  await page.locator('[data-focus="goal-guide"]').click();
  await expect(page.getByTestId('guide')).toContainText('Switch the SAS on');
  await expect(page.getByTestId('guide-lever')).toBeVisible();
  await expect(page.getByTestId('guide-nose')).toBeVisible();
  await saveScreenshot(page, SHOTS, 'desk-guide');
  expect(await page.evaluate(() => window.__test!.errors)).toEqual([]);
  expect(pageLog.messages.filter((m) => m.startsWith('pageerror'))).toEqual([]);
});

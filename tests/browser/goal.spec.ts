/**
 * Auto on a phone held upright, 390 x 844 points: from a flight to an order in three taps with one thumb, what cannot be done says why,
 * and nothing that is pressed is smaller than a finger.
 */
import type { Page } from '@playwright/test';
import { appUrl, expect, saveScreenshot, test } from './harness';

const PHONE = { viewport: { width: 390, height: 844 }, screen: { width: 390, height: 844 }, deviceScaleFactor: 2, isMobile: true, hasTouch: true };
const SHOTS = 'ui-goals';

/** The middle of the first of these that is seen, in points of the glass. */
async function middleOf(page: Page, selector: string, text?: string): Promise<{ x: number; y: number } | null> {
  return page.evaluate(
    ([sel, words]) => {
      for (const e of document.querySelectorAll(sel!)) {
        const r = e.getBoundingClientRect();
        if (r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden' && (!words || e.textContent!.includes(words))) return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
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

/** One tap of a thumb where a control is really seen: on the glass, and nothing else over it. */
async function tap(page: Page, selector: string, text?: string): Promise<void> {
  await expect.poll(() => middleOf(page, selector, text), { message: `${selector} ${text ?? ''} is on the glass` }).not.toBeNull();
  const at = (await middleOf(page, selector, text))!;
  const over = await page.evaluate(
    ([sel, x, y]) => {
      const top = document.elementFromPoint(x, y);
      // (The glass takes the finger for the controls that are drawn on it.)
      return top?.closest(sel) || (top?.matches('.glass') && document.querySelector(sel)?.closest('.glass') === top) ? null : `${top?.tagName} ${top?.className} ${top?.textContent?.slice(0, 80)}`;
    },
    [selector, at.x, at.y] as const,
  );
  expect(over, `nothing lies over ${selector}`).toBeNull();
  await page.touchscreen.tap(at.x, at.y);
}
const AUTO = '.glass [data-slot="auto"]';

/** What a hand would stumble over: controls of the goals lower or narrower than a fingertip, and cards that lie over controls or beyond the glass. */
const faults = (page: Page): Promise<string[]> =>
  page.evaluate(async () => {
    // (A note that is still sliding in is measured where it comes to rest.)
    await Promise.allSettled(document.getAnimations().filter((a) => a.effect?.getTiming().iterations !== Infinity).map((a) => a.finished));
    const seen = (e: Element): boolean => {
      const r = e.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(e).visibility !== 'hidden';
    };
    const name = (e: Element): string => `${e.getAttribute('data-slot') ?? e.className} "${e.textContent!.slice(0, 40)}"`;
    const out = visualViewport!.scale === 1 ? [] : [`the page is drawn at ${visualViewport!.scale} of its size`];
    for (const e of [...document.querySelectorAll('.goal button, .gstep button, .goal input, .gstep-line')].filter(seen)) {
      const r = e.getBoundingClientRect();
      if (Math.min(r.width, r.height) < 43.5) out.push(`${name(e)} is ${Math.round(r.width)} x ${Math.round(r.height)}`);
    }
    const cards = [...document.querySelectorAll('.hud:not(.hud-warm) :is(.gstep, .gcard, .toast)')].filter(seen);
    const controls = [...document.querySelectorAll('.glass .g-c')].filter((e) => seen(e) && e.getAttribute('data-slot') !== 'strip');
    cards.forEach((e, i) => {
      const r = e.getBoundingClientRect();
      if (r.left < 0 || r.top < 0 || r.right > innerWidth || r.bottom > innerHeight) out.push(`${name(e)} is not all on the glass`);
      for (const other of [...controls, ...cards.slice(i + 1)]) {
        const q = other.getBoundingClientRect();
        if (r.left < q.right - 1 && q.left < r.right - 1 && r.top < q.bottom - 1 && q.top < r.bottom - 1) out.push(`${name(e)} lies over ${name(other)}`);
      }
      const box = e.parentElement!.closest('.ph-cards, .ph-notes')?.getBoundingClientRect();
      if (box && r.bottom > box.bottom + 1) out.push(`${name(e)} is cut off`);
    });
    return out;
  });

test('Auto, land there: three taps, and the ship back with one', async ({ browser }) => {
  test.setTimeout(300_000);
  const context = await browser.newContext(PHONE);
  const page = await context.newPage();
  await open(page, '/?scenario=qa-lunar-orbit');
  const panel = page.getByTestId('goal-panel');

  await tap(page, AUTO);
  await expect(panel).toContainText('Where to?');
  await expect(panel).toContainText('Mare Tranquillitatis');
  await expect(panel).toContainText('Moon, below you');
  expect(await faults(page)).toEqual([]);
  await saveScreenshot(page, SHOTS, 'sheet');

  await tap(page, '[data-row="below reach"] .pick', 'Land here');
  await expect(panel).toHaveAttribute('data-state', 'ready');
  await expect(panel).toContainText('Brake to land');
  await expect(panel).toContainText('Set down');
  expect(await faults(page)).toEqual([]);
  await saveScreenshot(page, SHOTS, 'plan');

  await tap(page, '[data-focus="goal-auto"]');
  const step = page.getByTestId('goal-step');
  await expect(step).toContainText('AUTO');
  await expect(panel).toBeHidden();
  expect(await faults(page)).toEqual([]);
  await saveScreenshot(page, SHOTS, 'flies');

  await tap(page, '.gstep-line');
  await expect(page.locator('.gstep .goal-legs')).toContainText('Set down');
  expect(await faults(page)).toEqual([]);
  await saveScreenshot(page, SHOTS, 'steps');
  await tap(page, '.gstep-line');

  await tap(page, AUTO);
  await expect(step).toContainText('You have the ship.');
  expect(await faults(page)).toEqual([]);
  await saveScreenshot(page, SHOTS, 'yours');
  expect(await page.evaluate(() => window.__test!.errors)).toEqual([]);
  await context.close();
});

test('what cannot be done says on the phone what is missing', async ({ browser }) => {
  test.setTimeout(300_000);
  const context = await browser.newContext(PHONE);
  const page = await context.newPage();
  await open(page, '/?scenario=fleet-kestrel-entry');
  const panel = page.getByTestId('goal-panel');
  await tap(page, AUTO);
  await expect(page.locator('[data-row="body moon reach"]')).toContainText('No landing legs.');
  await tap(page, '[data-row="body moon orbit"] .pick');
  await expect(panel).toHaveAttribute('data-state', 'refused');
  await expect(panel).toContainText(/Not possible\. .*m\/s short/);
  await expect(page.locator('[data-focus="goal-auto"]')).toHaveCount(0);
  expect(await faults(page)).toEqual([]);
  await saveScreenshot(page, SHOTS, 'refused');
  expect(await page.evaluate(() => window.__test!.errors)).toEqual([]);
  await context.close();
});

/** Whoever has had the ship from Auto reads so, and can give it back, go elsewhere or be done with it. */
async function theirs(page: Page): Promise<void> {
  await expect(page.getByTestId('goal-step')).toContainText('You have the ship. Auto takes it back from here.');
  for (const act of ['auto', 'other', 'drop']) await expect(page.locator(`[data-focus="goal-step-${act}"]`)).toBeVisible();
}

/** The plan has one button, and it is as wide as the panel. */
async function onlyAuto(page: Page): Promise<void> {
  const button = page.locator('.goal-foot button');
  await expect(button).toHaveText('Auto');
  const [foot, auto] = [await page.locator('.goal-foot').boundingBox(), await button.boundingBox()];
  expect(foot!.width - auto!.width).toBeLessThan(40);
}

/** A tap of somebody who has read what the last one brought: one in a hurry is taken for the last one still. */
async function tapCalmly(page: Page, selector: string): Promise<void> {
  await page.waitForTimeout(800);
  await tap(page, selector);
}

for (const [name, size] of [['upright', { width: 390, height: 844 }], ['across', { width: 844, height: 390 }], ['small', { width: 320, height: 480 }]] as const)
  test(`Auto, the ship back, and Auto again with two thumbs, ${name}`, async ({ browser }) => {
    test.setTimeout(300_000);
    const context = await browser.newContext({ ...PHONE, viewport: size, screen: size });
    const page = await context.newPage();
    await open(page, '/?scenario=qa-lunar-orbit');
    const panel = page.getByTestId('goal-panel');
    const step = page.getByTestId('goal-step');
    await tap(page, AUTO);
    await expect(panel).toContainText('Where to?');
    await saveScreenshot(page, SHOTS, `${name}-sheet`);
    await tap(page, '[data-row="body moon orbit"] .pick');
    await expect(panel).toHaveAttribute('data-state', 'ready');
    await onlyAuto(page);
    await saveScreenshot(page, SHOTS, `${name}-plan`);
    await tapCalmly(page, '[data-focus="goal-auto"]');
    await expect(step).toContainText('AUTO');
    expect(await faults(page)).toEqual([]);
    await saveScreenshot(page, SHOTS, `${name}-flies`);

    await tapCalmly(page, AUTO);
    await expect(step).toContainText('YOU');
    expect(await faults(page)).toEqual([]);
    await saveScreenshot(page, SHOTS, `${name}-yours`);
    await tapCalmly(page, '.gstep-line');
    await theirs(page);
    await saveScreenshot(page, SHOTS, `${name}-yours-open`);
    await tapCalmly(page, '[data-focus="goal-step-auto"]');
    await expect(step).toContainText('AUTO');
    await tapCalmly(page, '[data-focus="goal-step-takeOver"]');
    await theirs(page);
    await tapCalmly(page, '[data-focus="goal-step-drop"]');
    await expect(step).toBeHidden();
    expect(await page.evaluate(() => window.__test!.errors)).toEqual([]);
    await context.close();
  });

test('Auto, a hand at the lever, and Auto again at a desk', async ({ page, pageLog }) => {
  test.setTimeout(300_000);
  await open(page, '/?scenario=qa-lunar-orbit');
  const step = page.getByTestId('goal-step');
  await expect(page.locator('.gpilot')).toContainText('Auto');
  await page.keyboard.press('F4');
  await saveScreenshot(page, SHOTS, 'desk-sheet');
  await page.locator('[data-row="body moon orbit"] .pick').click();
  await onlyAuto(page);
  await saveScreenshot(page, SHOTS, 'desk-plan');
  await page.locator('[data-focus="goal-auto"]').click();
  await expect(step).toContainText('AUTO');
  await saveScreenshot(page, SHOTS, 'desk-flies');
  await page.keyboard.press('ShiftLeft', { delay: 200 });
  await theirs(page);
  await saveScreenshot(page, SHOTS, 'desk-yours');
  await page.locator('[data-focus="goal-step-auto"]').click();
  await expect(step).toContainText('AUTO');
  expect(await page.evaluate(() => window.__test!.errors)).toEqual([]);
  expect(pageLog.messages.filter((m) => m.startsWith('pageerror'))).toEqual([]);
});

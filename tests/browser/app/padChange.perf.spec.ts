/**
 * How long the menu keeps its held picture up when a craft is chosen that stands on another pad: on the page as it opens (the simple
 * picture, while the full one is made behind it), once the full picture has taken over, and on a phone, which stays with the simple one.
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/app/padChange.perf.spec.ts --project=perf
 *   npm run stack -- --page=build --fresh -- <the same>          the page and its packs as players get them
 */
import { devices, type Page } from '@playwright/test';
import { appUrl, expect, test, withGpuLock } from '../harness';
import { hooks, waitState } from './menuDriver';

test.setTimeout(8 * 60_000);

/** The most a pad may take, ms: twice what it should. */
const LIMIT = 4000;
/** One craft of each class of pad. */
const CRAFT = ['solstice-kestrel', 'meridian-albatross', 'azimuth-pathfinder'];

/** Until the stage is seen: ms on the page's clock, and the pad. */
const seen = (page: Page, craft: string | null): Promise<{ at: number; pad: string }> =>
  page
    .waitForFunction(
      (id) => {
        const h = window.__menu!.hooks() as { cover: unknown; hero: { subject: string; arriving: boolean }; display: { vehicleId: string; padId: string } | null };
        return h.cover === null && h.hero.subject === 'turntable' && !h.hero.arriving && h.display && (id === null || h.display.vehicleId === id) && { at: performance.now(), pad: h.display.padId };
      },
      craft,
      { polling: 'raf', timeout: 60_000 },
    )
    .then((r) => r.jsonValue() as Promise<{ at: number; pad: string }>);

async function open(page: Page): Promise<void> {
  await page.goto(appUrl('/?mute=1'));
  await page.waitForFunction(() => window.__app !== undefined && !window.__app.loading().active, undefined, { timeout: 120_000 });
}

/** Each craft chosen as soon as the last is seen. */
async function goRound(page: Page, touch: boolean): Promise<void> {
  let { pad } = await seen(page, null);
  const took: { craft: string; pad: string; ms: number; picture: string }[] = [];
  for (const craft of CRAFT) {
    const row = page.locator(`[data-focus="vehicle-${craft}"]:visible`).first();
    await row.scrollIntoViewIfNeeded();
    const from = await page.evaluate(() => performance.now());
    await (touch ? row.tap() : row.click());
    const to = await seen(page, craft);
    const picture = await page.evaluate(() => document.documentElement.dataset['graphics'] ?? 'full');
    if (to.pad !== pad) took.push({ craft, pad: to.pad, ms: Math.round(to.at - from), picture });
    pad = to.pad;
  }
  console.log(took.map((t) => `${t.craft} on ${t.pad}: ${t.ms} ms (${t.picture})`).join('; '));
  expect(took.length, 'crafts on another pad than the one before').toBeGreaterThan(1);
  for (const t of took) expect(t.ms, `${t.craft} on ${t.pad}, ${t.picture} picture`).toBeLessThan(LIMIT);
}

async function toTheCraft(page: Page): Promise<void> {
  await page.keyboard.press('Enter');
  await waitState(page, 'hub/play');
  await page.keyboard.press('Enter');
  const callsign = page.locator('[data-focus="callsign-confirm"]:visible');
  await expect
    .poll(async () => {
      // (The button waits for an answer about the name, and goes with it.)
      if ((await callsign.count()) > 0) await callsign.click({ timeout: 2000 }).catch(() => undefined);
      return (await hooks(page)).state;
    })
    .toBe('deploy/vehicle');
}

test('a craft on another pad, on the page as it opens', async ({ page }) => {
  await withGpuLock(async () => {
    await open(page);
    await toTheCraft(page);
    await goRound(page, false);
  });
});

test('a craft on another pad, once the full picture has taken over', async ({ page }) => {
  await withGpuLock(async () => {
    await open(page);
    await page.waitForFunction(() => document.documentElement.dataset['graphics'] === 'full', undefined, { timeout: 180_000 });
    await toTheCraft(page);
    await goRound(page, false);
  });
});

test('a craft on another pad, on a phone', async ({ browser }) => {
  await withGpuLock(async () => {
    const context = await browser.newContext({ ...devices['iPhone 14 Pro landscape'], serviceWorkers: 'block' });
    const page = await context.newPage();
    await open(page);
    await page.locator('[data-focus="title-fly"]:visible').tap();
    await waitState(page, 'hub/play');
    await page.locator('[data-focus="craft-change"]:visible').first().tap();
    await waitState(page, 'hub/hangar');
    await goRound(page, true);
    await context.close();
  });
});

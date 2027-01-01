/**
 * How long the menu keeps its held picture up when a craft is chosen that stands on another pad: on the page as it opens (the simple
 * picture, while the full one is made behind it), once the full picture has taken over, and on a phone, which stays with the simple one.
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/app/padChange.perf.spec.ts --project=perf
 *   npm run stack -- --page=build --fresh -- <the same>          the page and its packs as players get them
 */
import { devices, type Page } from '@playwright/test';
import { fsDefSource } from '../../../src/core/defs/fsSource';
import { loadDefs } from '../../../src/core/defs/loader';
import { appUrl, expect, test, withGpuLock } from '../harness';
import { hooks, waitState } from './menuDriver';

test.setTimeout(8 * 60_000);

/** The most a pad may take, ms: what it should, and half as much again for a machine with other work. */
const LIMIT = 3000;
/** Of a craft's parts at least this share is in the first picture of it: a phone leaves out what is under two pixels. */
const PARTS = 0.85;
/** One craft of each class of pad. */
const CRAFT = ['solstice-kestrel', 'meridian-albatross', 'azimuth-pathfinder'];

interface Seen {
  /** ms on the page's clock. */
  at: number;
  pad: string;
  /** Parts of the craft in the picture. Null: the full picture, which draws a craft whole or not at all. */
  parts: number | null;
}

/** Until the stage is seen. */
const seen = (page: Page, craft: string | null): Promise<Seen> =>
  page
    .waitForFunction(
      (id) => {
        const h = window.__menu!.hooks() as { cover: unknown; hero: { subject: string; arriving: boolean }; display: { vehicleId: string; padId: string } | null };
        if (h.cover !== null || h.hero.subject !== 'turntable' || h.hero.arriving || !h.display || (id !== null && h.display.vehicleId !== id)) return false;
        const { stats } = (window as unknown as { __first: { vessels: { stats: { parts: number } } } }).__first.vessels;
        return { at: performance.now(), pad: h.display.padId, parts: document.documentElement.dataset['graphics'] === 'lite' ? stats.parts : null };
      },
      craft,
      { polling: 'raf', timeout: 60_000 },
    )
    .then((r) => r.jsonValue() as Promise<Seen>);

async function open(page: Page): Promise<void> {
  await page.goto(appUrl('/?mute=1&coredebug=1'));
  await page.waitForFunction(() => window.__app !== undefined && !window.__app.loading().active, undefined, { timeout: 120_000 });
  // (The handle goes over to the full picture's features while that is still made unseen.)
  await page.evaluate(() => Object.assign(window, { __first: window.__features }));
}

/** Each craft chosen as soon as the last is seen. */
async function goRound(page: Page, touch: boolean): Promise<void> {
  let { pad } = await seen(page, null);
  const took: { craft: string; pad: string; ms: number; picture: string; parts: Seen['parts'] }[] = [];
  for (const craft of CRAFT) {
    const row = page.locator(`[data-focus="vehicle-${craft}"]:visible`).first();
    await row.scrollIntoViewIfNeeded();
    const from = await page.evaluate(() => performance.now());
    await (touch ? row.tap() : row.click());
    const to = await seen(page, craft);
    const picture = await page.evaluate(() => document.documentElement.dataset['graphics'] ?? 'full');
    if (to.pad !== pad) took.push({ craft, pad: to.pad, ms: Math.round(to.at - from), picture, parts: to.parts });
    pad = to.pad;
  }
  console.log(took.map((t) => `${t.craft} on ${t.pad}: ${t.ms} ms (${t.picture}${t.parts === null ? '' : `, ${t.parts} parts`})`).join('; '));
  expect(took.length, 'crafts on another pad than the one before').toBeGreaterThan(1);
  const { vehicles } = await loadDefs(fsDefSource('data/defs'));
  for (const t of took) {
    expect(t.ms, `${t.craft} on ${t.pad}, ${t.picture} picture`).toBeLessThan(LIMIT);
    if (t.parts !== null) expect(t.parts, `parts of ${t.craft} in the first picture of it`).toBeGreaterThan(vehicles[t.craft]!.parts.length * PARTS);
  }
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

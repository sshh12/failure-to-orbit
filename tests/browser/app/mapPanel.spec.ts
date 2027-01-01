/**
 * The panel of a planned burn takes the mouse: its buttons, what is typed into it, and the keys are the flight's again afterwards.
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/app/mapPanel.spec.ts --project=functional
 */
import { devices } from '@playwright/test';
import { expect, openPage, saveScreenshot, test } from '../harness';

test('a planned burn is changed and taken away by the mouse, and the keys fly the ship again', async ({ page }) => {
  test.setTimeout(180_000);
  await openPage(page, '/?scenario=qa-leo&view=map&pilot=0&mute=1', { timeoutMs: 120_000 });
  await page.waitForFunction(() => window.__app !== undefined && !window.__app.loading().active && window.__app.viewMode() === 'map', undefined, { timeout: 120_000 });
  const plan = () => page.evaluate(() => window.__test!.state()!.nodes.map((n) => n.dv.prograde));
  await page.evaluate(() => {
    const s = window.__test!.state()!;
    window.__test!.commands!.addNode(s.ut + 900);
  });
  // (Taken where it is drawn, once it stands still in the picture and nothing lies over it.)
  const panel = page.locator('.fto-map-panel');
  await expect(async () => {
    const at = await page.evaluate(() => window.__test!.map().find((e) => e.kind === 'node' && e.visible) ?? null);
    expect(at).not.toBeNull();
    await page.mouse.click(at!.x, at!.y);
    await expect(panel).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 30_000 });

  const before = (await plan())[0]!;
  await panel.locator('button[data-nudge="prograde:1"]').click({ timeout: 5000 });
  await expect.poll(async () => (await plan())[0]).toBeCloseTo(before + 1, 6);
  const typed = panel.locator('input[data-field="prograde"]');
  await typed.click({ timeout: 5000 });
  await page.keyboard.type('250');
  await page.keyboard.press('Enter');
  await expect.poll(async () => (await plan())[0]).toBeCloseTo(250, 6);
  await saveScreenshot(page, 'map-panel', 'typed');

  // Typed or pressed, the next key is the flight's.
  const warp = () => page.evaluate(() => window.__test!.state()!.warp.index);
  await page.keyboard.press('Period');
  await expect.poll(warp).toBeGreaterThan(0);
  await panel.locator('button[data-nudge="prograde:-1"]').click({ timeout: 5000 });
  await expect.poll(async () => (await plan())[0]).toBeCloseTo(249, 6);
  await page.keyboard.press('Slash');
  await expect.poll(warp).toBe(0);

  await panel.locator('button[data-action="delete"]').click({ timeout: 5000 });
  await expect.poll(plan).toEqual([]);
  await expect(panel).toBeHidden();
});

test('on a phone every part of the panel has room for a finger, none lies over another, and a number tapped is replaced by the one typed', async ({ browser }) => {
  test.setTimeout(180_000);
  const context = await browser.newContext(devices['iPhone 14 Pro landscape']);
  const page = await context.newPage();
  await openPage(page, '/?scenario=qa-leo&view=map&pilot=0&mute=1', { timeoutMs: 120_000 });
  await page.waitForFunction(() => window.__app !== undefined && !window.__app.loading().active && window.__app.viewMode() === 'map', undefined, { timeout: 120_000 });
  await page.evaluate(() => {
    const s = window.__test!.state()!;
    for (const ahead of [900, 90_000]) window.__test!.commands!.addNode(s.ut + ahead);
  });
  const panel = page.locator('.fto-map-panel');
  await expect(async () => {
    const at = await page.evaluate(() => window.__test!.map().find((e) => e.kind === 'node' && e.visible) ?? null);
    expect(at).not.toBeNull();
    await page.touchscreen.tap(at!.x, at!.y);
    await expect(panel).toBeVisible({ timeout: 1000 });
  }).toPass({ timeout: 30_000 });
  await saveScreenshot(page, 'map-panel', 'phone');
  // (The card of what to do next stands where the panel is: no strip of it looks out from under it.)
  await expect(page.locator('.hud .guide:visible')).toHaveCount(0);

  const { inside, parts } = await page.evaluate(() => {
    const el = document.querySelector('.fto-map-panel')!;
    const box = (e: Element) => {
      const { left, top, right, bottom } = e.getBoundingClientRect();
      return { name: e.getAttribute('data-field') ?? e.getAttribute('data-action') ?? e.getAttribute('data-nudge') ?? '', left, top, right, bottom };
    };
    return { inside: box(el), parts: [...el.querySelectorAll('button, input')].map(box).filter((b) => b.right > b.left) };
  });
  expect(parts.map((p) => p.name)).toEqual(expect.arrayContaining(['prograde', 'normal', 'radial', 'timeTo', 'plusOrbit', 'cuts', 'next', 'delete']));
  for (const [i, a] of parts.entries()) {
    expect(Math.min(a.right - a.left, a.bottom - a.top), a.name).toBeGreaterThanOrEqual(43.9);
    expect(a.left >= inside.left && a.right <= inside.right && a.top >= inside.top && a.bottom <= inside.bottom, `${a.name} is in the panel`).toBe(true);
    for (const b of parts.slice(i + 1)) expect(a.right <= b.left || b.right <= a.left || a.bottom <= b.top || b.bottom <= a.top, `${a.name} and ${b.name}`).toBe(true);
  }

  const { x, y, width, height } = (await panel.locator('input[data-field="prograde"]').boundingBox())!;
  await page.touchscreen.tap(x + width / 2, y + height / 2);
  await page.keyboard.type('-12.5');
  await page.keyboard.press('Enter');
  await expect.poll(() => page.evaluate(() => window.__test!.state()!.nodes.some((n) => n.dv.prograde === -12.5))).toBe(true);

  // Where the goals are asked for they have that place, and the panel is back after them.
  const press = async (selector: string): Promise<void> => {
    const at = (await page.locator(selector).first().boundingBox())!;
    await page.touchscreen.tap(at.x + at.width / 2, at.y + at.height / 2);
  };
  const goals = page.locator('.goal-panel');
  await press('[data-slot="auto"]');
  await expect(goals).toBeVisible();
  await expect(panel).toBeHidden();
  await press('[data-focus="goal-close"]');
  await expect(goals).toBeHidden();
  await expect(panel).toBeVisible();
  await context.close();
});

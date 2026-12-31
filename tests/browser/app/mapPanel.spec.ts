/**
 * The panel of a planned burn takes the mouse: its buttons, what is typed into it, and the keys are the flight's again afterwards.
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/app/mapPanel.spec.ts --project=functional
 */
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
  await typed.fill('250');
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

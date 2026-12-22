/**
 * Settings (frontend-ux 5.14, 9.6; review A16 and finding 31), in real Chrome over the live scene:
 *
 *  - Graphics is capability-settings' model: the profile as chosen for this machine (the adapter named, when it
 *    was calibrated), every setting with its levels and the time each costs, a change applied to the scene behind
 *    the menu AS THE RENDERER APPLIES IT (the profile the renderer has in force is read back; a setting that
 *    restarts the view says so while its fade runs), stored as the player's own choice and said to be one; the
 *    way back to the calibration's values; left and right change a value, Enter at the top starts over, the
 *    mouse has the arrows and the strip.
 *  - What the menu and the graphics settings store is restored on the next visit of the same browser profile.
 *  - A stale calibration is said plainly and its values still apply; with nothing measured no cost is shown.
 *  - The calibration's run holds the menu and comes back with its outcome (this lab plays the run's steps only:
 *    `&calibration=scripted`; without it the page says why it cannot run one).
 *  - The recovery code's way in (Settings > Callsign), and the one honest line about sound.
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/menu/settings.spec.ts --project=functional
 */
import type { Page } from '@playwright/test';
import { expect, expectNoErrors, test } from '../harness';
import { clipped, heroSettled, openLab, press, settle, shot, smallText, waitFocus, waitModal } from './menuPage';

test.setTimeout(15 * 60_000);

const settingsPage = (page: Page, name: string | null): Promise<unknown> => page.waitForFunction((n) => window.__shell!.hooks().settings === n, name, { timeout: 30_000 });
const quality = (page: Page): Promise<{ pixelCap: number; levels: Record<string, string> } | null> => page.evaluate(() => window.__shell!.quality());
const valueOf = (page: Page, row: string): Promise<string> => page.locator(`[data-focus="set-${row}"] .sh-value`).innerText();

async function toSettings(page: Page): Promise<void> {
  await press(page, 'Enter', 'hub/play', 'launch');
  for (const tab of ['hangar', 'ships', 'universe', 'settings']) await press(page, 'KeyE', `hub/${tab}`);
  await settingsPage(page, 'list');
}

async function openGraphics(page: Page): Promise<void> {
  await page.locator('[data-focus="sec-graphics"]').click();
  await settingsPage(page, 'graphics');
  await heroSettled(page, 40);
}

/** Move the focus down or up the rows until it rests on `row`. */
async function focusRow(page: Page, row: string): Promise<void> {
  for (let i = 0; i < 12; i++) {
    if ((await page.evaluate(() => window.__shell!.hooks().focus)) === `set-${row}`) return;
    await page.keyboard.press('ArrowDown');
  }
  for (let i = 0; i < 12; i++) {
    if ((await page.evaluate(() => window.__shell!.hooks().focus)) === `set-${row}`) return;
    await page.keyboard.press('ArrowUp');
  }
  await waitFocus(page, `set-${row}`);
}

const working = (page: Page): Promise<string> => page.locator('[data-testid="graphics-working"]').innerText();
const idle = (page: Page): Promise<unknown> => page.waitForFunction(() => document.querySelector('[data-testid="graphics-working"]')?.textContent === '', undefined, { timeout: 30_000 });

test('Settings > Graphics: the profile of this machine, a change applied to the scene behind and stored as the player own, the way back', async ({ page, pageLog }) => {
  await openLab(page, '&queue=free');
  await toSettings(page);
  // The list: what can be set, with what is in force; one honest line about sound and no row for it.
  await expect(page.locator('[data-focus="sec-graphics"]')).toContainText('Chosen for this machine');
  await expect(page.locator('[data-focus="sec-graphics"]')).toContainText('Ultra');
  // In a player's words, not a builder's (review 2, "developer words on player screens").
  await expect(page.locator('[data-testid="sound-line"]')).toContainText('comes with a later update');
  await expect(page.locator('[data-testid="sound-line"]')).not.toContainText('not built');
  await expect(page.locator('[data-focus^="sec-"]')).toHaveCount(4);
  await shot(page, 'settings-list-1280');
  expect(await clipped(page)).toEqual([]);

  await openGraphics(page);
  const profile = page.locator('[data-testid="graphics-profile"]');
  await expect(profile).toContainText('Chosen for this machine');
  // When: in the menu's one date style, the UT's ("2026-12-01 19:37"), never a locale's own (review 2, N16).
  await expect(profile).toContainText(/ · calibrated \d{4}-\d{2}-\d{2} \d{2}:\d{2}/);
  // The rows are the model's: the preset, the resolution and every setting the renderer's features declare.
  // (This page loads five of the render packages: their settings are the rows; a level the stored profile holds for
  // a feature that is not loaded has no row.)
  const rows = await page.locator('.sh-valuerow').evaluateAll((es) => es.map((e) => (e as HTMLElement).dataset['focus']!.slice(4)));
  expect(rows.slice(0, 2)).toEqual(['preset', 'resolution']);
  const declared = rows.slice(2);
  expect(declared.length).toBeGreaterThanOrEqual(5);
  for (const id of ['shadows', 'ambientOcclusion', 'terrain', 'clouds', 'atmosphere']) expect(declared).toContain(id);
  for (const id of declared) {
    expect(Object.keys((await quality(page))!.levels)).toContain(id);
    await expect(page.locator(`[data-focus="set-${id}"] .sh-row-sub`)).toContainText(/\d ms · (applies at once|the view restarts for a second)/);
  }
  await expect(page.locator('[data-testid="graphics-estimate"]')).toContainText(/\d of 11\.0 ms/);
  // This page cannot fly the calibration and says so in words; the action is there, closed.
  await expect(page.locator('[data-focus="set-calibrate"]')).toHaveAttribute('aria-disabled', 'true');
  await expect(page.locator('[data-testid="graphics-calibration"]')).toContainText('The calibration is not available here');
  // The hero is the craft on its pad: the scene every setting shows in.
  expect((await page.evaluate(() => window.__shell!.hero())).subject).toBe('turntable');
  expect(await clipped(page)).toEqual([]);
  expect(await smallText(page)).toEqual([]);
  await shot(page, 'settings-graphics-1280');

  // The strip: every level of the row in focus with the time it costs; the level in force is marked.
  await focusRow(page, 'clouds');
  const cells = page.locator('[data-testid="level-strip"] [data-focus^="level-"]');
  await expect(cells).toHaveCount(4);
  for (let i = 0; i < 4; i++) await expect(cells.nth(i)).toContainText(/\d ms/);
  await expect(cells.nth(3)).toHaveAttribute('data-on', 'true');

  // LEFT: one level down, applied to the scene at once, stored, and said to be the player's own.
  await page.keyboard.press('ArrowLeft');
  await page.waitForFunction(() => window.__shell!.quality()?.levels['clouds'] === 'high', undefined, { timeout: 15_000 });
  expect(await valueOf(page, 'clouds')).toBe('HIGH');
  await expect(page.locator('.sh-status')).toContainText('Clouds: High · applied to the view behind');
  await expect(profile).toContainText('Your own choice');
  await expect(profile).toContainText('1 setting is your own choice');
  expect(await valueOf(page, 'preset')).toBe('CUSTOM');
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('lab.shell.fto.graphics.v1') ?? '{"records":[]}') as { records: { overrides: { levels: Record<string, string> } }[] });
  expect(stored.records[0]?.overrides.levels['clouds']).toBe('high');
  // The game's own record is never touched by this page.
  expect(await page.evaluate(() => localStorage.getItem('fto.graphics.v1'))).toBeNull();
  await shot(page, 'settings-graphics-own-1280');

  // A setting that restarts the view: the screen says so while the renderer's fade runs, then that it is done.
  await focusRow(page, 'shadows');
  // What the line says is recorded as it changes: on a fast machine the restart is over before a test could read it.
  await page.evaluate(() => {
    const line = document.querySelector('[data-testid="graphics-working"]')!;
    const said: string[] = [];
    (window as unknown as { __said: string[] }).__said = said;
    new MutationObserver(() => said.push(line.textContent ?? '')).observe(line, { childList: true, characterData: true, subtree: true });
  });
  await page.keyboard.press('ArrowLeft');
  await page.waitForFunction(() => window.__shell!.quality()?.levels['shadows'] === 'high', undefined, { timeout: 15_000 });
  await idle(page);
  expect(await page.evaluate(() => (window as unknown as { __said: string[] }).__said)).toContain('Restarting the view');
  expect(await working(page)).toBe('');
  await expect(page.locator('.sh-status')).toContainText('Shadows: High · the view was restarted');

  // The mouse: a level of the strip, and a row's arrow.
  await page.locator('[data-testid="level-strip"] [data-focus="level-0"]').click();
  await page.waitForFunction(() => window.__shell!.quality()?.levels['shadows'] === 'low', undefined, { timeout: 15_000 });
  await idle(page);
  await page.locator('[data-focus="set-clouds"] .sh-arrow').first().click();
  await page.waitForFunction(() => window.__shell!.quality()?.levels['clouds'] === 'medium', undefined, { timeout: 15_000 });

  // R: back to the calibration's values. It ASKS first (review 2, N15: every own choice went at one key): "Keep my choices" changes nothing.
  await page.keyboard.press('KeyR');
  await waitModal(page, 'resetGraphics');
  await expect(page.locator('[data-testid="modal-resetGraphics"]')).toContainText('The 2 settings you changed yourself');
  await page.keyboard.press('Escape');
  await waitModal(page, null);
  expect((await quality(page))?.levels['clouds']).toBe('medium');
  // Confirmed: nothing of the player's is left, and the screen says whose values these are.
  await page.keyboard.press('KeyR');
  await waitModal(page, 'resetGraphics');
  await page.keyboard.press('Enter');
  await waitModal(page, null);
  await page.waitForFunction(() => {
    const l = window.__shell!.quality()?.levels;
    return l?.['clouds'] === 'ultra' && l?.['shadows'] === 'ultra';
  }, undefined, { timeout: 15_000 });
  await idle(page);
  await expect(profile).toContainText('Chosen for this machine');
  await expect(page.locator('[data-focus="set-reset"]')).toBeHidden();
  expect(await valueOf(page, 'preset')).toBe('ULTRA');

  // Enter on a value at its top starts over at the lowest; RIGHT at the top does nothing.
  await focusRow(page, 'clouds');
  await page.keyboard.press('ArrowRight');
  await settle(page, 10);
  expect(await valueOf(page, 'clouds')).toBe('ULTRA');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.__shell!.quality()?.levels['clouds'] === 'low', undefined, { timeout: 15_000 });
  await page.keyboard.press('KeyR');
  await waitModal(page, 'resetGraphics');
  await expect(page.locator('[data-testid="modal-resetGraphics"]')).toContainText('The one setting you changed yourself');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.__shell!.quality()?.levels['clouds'] === 'ultra', undefined, { timeout: 15_000 });

  // Back: the page, then the list, then Play.
  await page.keyboard.press('Escape');
  await settingsPage(page, 'list');
  await waitFocus(page, 'sec-graphics');
  await press(page, 'Escape', 'hub/play');
  await expectNoErrors(page, pageLog);
});

test('what the menu and the graphics settings remember is restored on the next visit', async ({ page, pageLog }) => {
  await openLab(page, '&queue=free');
  await toSettings(page);
  await openGraphics(page);
  await focusRow(page, 'clouds');
  await page.keyboard.press('ArrowLeft');
  await page.waitForFunction(() => window.__shell!.quality()?.levels['clouds'] === 'high', undefined, { timeout: 15_000 });
  await page.keyboard.press('Escape');
  await settingsPage(page, 'list');
  await page.locator('[data-focus="sec-display"]').click();
  await settingsPage(page, 'display');
  // The size of the menu and where a flight starts, changed with RIGHT.
  await waitFocus(page, 'set-scale');
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('[data-focus="set-scale"] .sh-value')).toHaveText('115 %');
  expect(await page.evaluate(() => document.querySelector<HTMLElement>('.sh-root')!.style.getPropertyValue('--sh-scale'))).toBe('1.15');
  await focusRow(page, 'startview');
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('[data-focus="set-startview"] .sh-value')).toHaveText('Cabin');
  await focusRow(page, 'motion');
  await page.keyboard.press('ArrowRight');
  await expect(page.locator('.sh-root')).toHaveAttribute('data-motion', 'reduced');
  expect(await clipped(page)).toEqual([]);
  await shot(page, 'settings-display-1280');

  // The next visit (the same browser profile): the hub opens where it was left, on what was stored.
  await openLab(page, '&queue=free');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.__shell!.hooks().state === 'hub/settings', undefined, { timeout: 30_000 });
  await settingsPage(page, 'list');
  expect(await page.evaluate(() => document.querySelector<HTMLElement>('.sh-root')!.style.getPropertyValue('--sh-scale'))).toBe('1.15');
  await expect(page.locator('.sh-root')).toHaveAttribute('data-motion', 'reduced');
  // The renderer started on the stored profile, the player's choice included, and the list says whose it is.
  expect((await quality(page))!.levels['clouds']).toBe('high');
  await expect(page.locator('[data-focus="sec-graphics"]')).toContainText('Custom');
  await expect(page.locator('[data-focus="sec-graphics"]')).toContainText('your own');
  // The focus rests on the page that was open last.
  await waitFocus(page, 'sec-display');
  await page.keyboard.press('Enter');
  await settingsPage(page, 'display');
  await expect(page.locator('[data-focus="set-startview"] .sh-value')).toHaveText('Cabin');
  await expect(page.locator('[data-focus="set-scale"] .sh-value')).toHaveText('115 %');
  // The briefing starts with the stored view.
  const prefs = await page.evaluate(() => JSON.parse(localStorage.getItem('fto.menu.v1') ?? '{}') as Record<string, unknown>);
  expect(prefs).toMatchObject({ tab: 'settings', section: 'display', startView: 'cockpit', uiScale: 1.15, reducedMotion: true });
  await expectNoErrors(page, pageLog);
});

test('a stale calibration is said plainly; nothing measured shows no cost; the calibration holds the menu and returns; a recovery code', async ({ page, pageLog }) => {
  // Measured on another display: its values still apply, and the screen says to run it again.
  await openLab(page, '&queue=free&graphics=display');
  await toSettings(page);
  await openGraphics(page);
  await expect(page.locator('[data-testid="graphics-profile"]')).toContainText('The calibration was made on another display. Its values still apply; run it again to measure this one.');
  await expect(page.locator('[data-testid="graphics-profile"] .sh-warn')).toHaveCount(1);
  await shot(page, 'settings-graphics-stale-1280');

  // Nothing measured yet: the starting values of the adapter's class, and no number that was not measured.
  await page.evaluate(() => localStorage.clear());
  await openLab(page, '&queue=free&graphics=fresh');
  await toSettings(page);
  await openGraphics(page);
  await expect(page.locator('[data-testid="graphics-profile"]')).toContainText('not calibrated yet');
  await expect(page.locator('[data-testid="graphics-profile"]')).toContainText('Nothing was measured yet');
  await expect(page.locator('[data-testid="graphics-estimate"]')).toContainText('Not measured yet');
  for (const sub of await page.locator('.sh-valuerow[data-focus^="set-"] .sh-row-sub').allInnerTexts()) expect(sub).not.toMatch(/\d ms/);
  await shot(page, 'settings-graphics-fresh-1280');

  // The run: a card says what it does and how long, the menu steps aside while it flies, the outcome comes back.
  await page.evaluate(() => localStorage.clear());
  await openLab(page, '&queue=free&calibration=scripted');
  await toSettings(page);
  await openGraphics(page);
  await expect(page.locator('[data-testid="graphics-calibration"]')).toContainText(/short flights on your graphics card \(.+\), about \d+ s/);
  await page.keyboard.press('KeyF');
  await waitModal(page, 'calibrate');
  await expect(page.locator('.sh-dialog')).toContainText('about');
  await shot(page, 'modal-calibrate-1280');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.__shell!.hooks().side.includes('calibrate'), undefined, { timeout: 15_000 });
  await expect(page.locator('[data-testid="calibrating"]')).toContainText('Flight 2 of 4', { timeout: 20_000 });
  // No key reaches the menu under it.
  await page.keyboard.press('Escape');
  await page.keyboard.press('KeyE');
  expect((await page.evaluate(() => window.__shell!.hooks())).side).toContain('calibrate');
  await shot(page, 'settings-calibrating-1280');
  await waitModal(page, 'calibrated');
  expect((await page.evaluate(() => window.__shell!.hooks())).side).not.toContain('calibrate');
  await expect(page.locator('.sh-dialog')).toContainText('This machine runs Ultra.');
  await page.keyboard.press('Enter');
  await waitModal(page, null);
  await settingsPage(page, 'graphics');

  // Callsign: who the player is here, and the recovery code's way in (a wrong code answers in the service's words).
  await page.keyboard.press('Escape');
  await settingsPage(page, 'list');
  await page.locator('[data-focus="sec-callsign"]').click();
  await settingsPage(page, 'callsign');
  await expect(page.locator('.sh-rail')).toContainText('PLOVER-7');
  await shot(page, 'settings-callsign-1280');
  await page.locator('[data-focus="set-recover"]').click();
  await waitModal(page, 'recover');
  await page.keyboard.type('AAAA-BBBB');
  await page.keyboard.press('Enter');
  await expect(page.locator('.sh-dialog .sh-error')).toContainText('No account has this code');
  await page.locator('.sh-dialog input').fill('7kq2 m9xd 4tpw cc8h r3nv');
  await page.keyboard.press('Enter');
  await waitModal(page, null);
  // THE CODE IS ROTATED ON USE (ARCHITECTURE 25; review 2, N6): the one that was typed is dead, and the new one
  // is shown through the recovery screen exactly as at creation, holding the menu until it is confirmed.
  const hooksNow = (): Promise<{ state: string; lock: string | null }> => page.evaluate(() => window.__shell!.hooks());
  await page.waitForFunction(() => window.__shell!.hooks().lock === 'identity');
  const code = page.locator('[data-testid="recovery-code"]');
  await expect(page.locator('[data-testid="recovery"]')).toContainText('Save your new recovery code');
  await expect(page.locator('[data-testid="recovery"]')).toContainText('Welcome back, KESTREL-41');
  await expect(page.locator('[data-testid="recovery"]')).toContainText('The code you typed is used up');
  const first = (await code.innerText()).trim();
  expect(first).toMatch(/^[0-9A-Z]{4}(-[0-9A-Z]{4}){4}$/);
  expect(first).not.toBe('7KQ2-M9XD-4TPW-CC8H-R3NV');
  expect(await page.evaluate((c) => [window.__shell!.identity.knows('7KQ2-M9XD-4TPW-CC8H-R3NV'), window.__shell!.identity.knows(c)], first)).toEqual([false, true]);
  await shot(page, 'identity-recovery-rotated-1280');
  // No key, tab or Back leaves it; and the page's own edge is guarded while the code is unconfirmed (N7).
  const before = (await hooksNow()).state;
  for (const key of ['Escape', 'Backspace', 'KeyQ', 'KeyE']) await page.keyboard.press(key);
  expect((await hooksNow()).state).toBe(before);
  const leaves = (): Promise<boolean> =>
    page.evaluate(() => {
      const e = new Event('beforeunload', { cancelable: true });
      window.dispatchEvent(e);
      return e.defaultPrevented;
    });
  expect(await leaves()).toBe(true);
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.__shell!.hooks().lock === null);
  await settingsPage(page, 'callsign');
  expect(await leaves()).toBe(false);
  await expect(page.locator('.sh-rail')).toContainText('KESTREL-41');
  await expect(page.locator('.sh-who')).toContainText('KESTREL-41');
  // A new code on request (frontend-ux 5.14): asked first; the old one stops working; shown the same way.
  await page.locator('[data-focus="set-renew-code"]').click();
  await waitModal(page, 'renewCode');
  await expect(page.locator('.sh-dialog')).toContainText('stops working at once');
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.__shell!.hooks().lock === 'identity');
  await expect(page.locator('[data-testid="recovery"]')).toContainText('The code you saved before no longer works');
  const second = (await code.innerText()).trim();
  expect(second).not.toBe(first);
  expect(await page.evaluate(([a, b]) => [window.__shell!.identity.knows(a!), window.__shell!.identity.knows(b!)], [first, second])).toEqual([false, true]);
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.__shell!.hooks().lock === null);
  await settingsPage(page, 'callsign');
  await expect(code).toHaveCount(0);
  await expectNoErrors(page, pageLog);
});

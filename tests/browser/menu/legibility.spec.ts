/**
 * The menu read over the scene (shell-menu): the contrast of EVERY text box of EVERY state over what is behind
 * it (the screens, the queue card and its stale mark, the request chip, the refusal, the cards that hold the
 * menu, the banners, the identity screens, the transit, rows and buttons that cannot act now: nothing is
 * exempt, lead decision 4), by day and at a night pad; the transit's camera on its own path every frame; and the
 * night pad's exposure at the hand-over within 1 EV of where the meter settles. The contrast tables are written
 * to out/screens/shell-menu/contrast-<scene>.json; the pictures with the text taken out (what the text is read
 * against) are saved beside them and looked at.
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/menu/legibility.spec.ts --project=functional
 */
import fs from 'node:fs';
import path from 'node:path';
import { expect, expectNoErrors, test } from '../harness';
import { heroSettled, openLab, press, settle, shot, textContrast, waitFocus, waitMain, waitModal, waitState, type ContrastResult } from './menuPage';

test.setTimeout(25 * 60_000);

const MIN_CONTRAST = 4.5;
const outDir = path.join(process.cwd(), 'out', 'screens', 'shell-menu');

interface ScreenContrast {
  screen: string;
  texts: ContrastResult[];
}

function report(scene: string, screens: ScreenContrast[]): { screen: string; text: string; p2: number }[] {
  fs.mkdirSync(outDir, { recursive: true });
  const rows = screens.map((s) => {
    const texts = s.texts.sort((a, b) => a.p2 - b.p2);
    return { screen: s.screen, worst: texts[0]?.p2 ?? Infinity, worstText: texts[0] ?? null, cannotAct: texts.filter((t) => t.disabled).length, texts };
  });
  fs.writeFileSync(path.join(outDir, `contrast-${scene}.json`), JSON.stringify(rows, null, 1));
  for (const r of rows) console.log(`[contrast ${scene}] ${r.screen}: worst ${r.worst.toFixed(2)}:1 over ${r.texts.length} texts (${r.cannotAct} of them on controls that cannot act now)${r.worstText ? ` ("${r.worstText.text}" ${r.worstText.px}px, worst pixel ${r.worstText.min.toFixed(2)}:1)` : ''}`);
  // Every text is held to the ratio, enabled or not.
  return screens.flatMap((s) => s.texts.filter((t) => t.p2 < MIN_CONTRAST).map((t) => ({ screen: s.screen, text: t.text, p2: Math.round(t.p2 * 100) / 100 })));
}

type P = Parameters<typeof textContrast>[0];
async function measure(page: P, screens: ScreenContrast[], screen: string, scene: string): Promise<void> {
  await settle(page, 30);
  screens.push({ screen, texts: await textContrast(page, { save: `backdrop-${scene}-${screen}` }) });
}

test('every text of every screen is at least 4.5:1 over its backdrop, and the transit stays on its path (day at the pad)', async ({ page, pageLog }) => {
  const screens: ScreenContrast[] = [];
  await openLab(page, '&queue=busy');
  await measure(page, screens, 'title', 'day');
  await press(page, 'Enter', 'hub/play', 'launch');
  await measure(page, screens, 'hub-play', 'day');
  await page.locator('[data-focus^="lobby-"]').first().click();
  await waitState(page, 'hub/play/lobby');
  await measure(page, screens, 'hub-lobby', 'day');
  await press(page, 'Escape', 'hub/play');
  for (const tab of ['hangar', 'ships', 'universe', 'settings', 'credits']) {
    await press(page, 'KeyE', `hub/${tab}`);
    await heroSettled(page, 30);
    await measure(page, screens, `hub-${tab}`, 'day');
    if (tab === 'hangar') {
      // The stages apart: the strip and its cells over the brightest sky.
      await press(page, 'KeyX');
      await page.waitForFunction(() => window.__shell!.hero().explode === 1, undefined, { timeout: 10_000 });
      await measure(page, screens, 'hub-hangar-stages', 'day');
      await press(page, 'KeyX');
    }
    if (tab === 'ships') {
      await page.keyboard.press('Delete');
      await waitModal(page, 'abandon');
      await measure(page, screens, 'modal-abandon', 'day');
      await page.keyboard.press('Escape');
      await waitModal(page, null);
      await page.keyboard.press('KeyR');
      await waitModal(page, 'rename');
      await measure(page, screens, 'modal-rename', 'day');
      await page.keyboard.press('Escape');
      await waitModal(page, null);
    }
    if (tab === 'settings') {
      await page.locator('[data-focus="sec-controls"]').click();
      await waitState(page, 'hub/settings/controls');
      await measure(page, screens, 'hub-controls', 'day');
      await press(page, 'Escape', 'hub/settings');
      // The pages of Settings: the graphics rows and their strip over the craft on its pad, the display rows, the callsign.
      for (const section of ['graphics', 'display', 'callsign']) {
        await page.locator(`[data-focus="sec-${section}"]`).click();
        await page.waitForFunction((s) => window.__shell!.hooks().settings === s, section);
        await heroSettled(page, 30);
        await measure(page, screens, `hub-settings-${section}`, 'day');
        await page.keyboard.press('Escape');
        await page.waitForFunction(() => window.__shell!.hooks().settings === 'list');
      }
    }
  }
  await press(page, 'KeyE', 'hub/play');
  await page.locator('[data-focus="launch"]').hover();
  await waitFocus(page, 'launch');
  await press(page, 'Enter', 'deploy/vehicle', 'vehicle-*');
  await heroSettled(page, 30);
  await measure(page, screens, 'deploy-vehicle', 'day');
  await press(page, 'Enter', 'deploy/pad', 'pad-*');
  await heroSettled(page, 30);
  await measure(page, screens, 'deploy-pad', 'day');
  await press(page, 'Enter', 'deploy/briefing', 'launch-commit');
  await heroSettled(page, 30);
  await measure(page, screens, 'deploy-briefing', 'day');
  await press(page, 'Enter', 'transit');
  await page.waitForFunction(() => (window.__shell!.transit()?.u ?? 1) > 0.3, undefined, { timeout: 60_000 });
  await waitMain(page, 'flight');
  // The camera stood on the transit's path in every frame: no step longer than the path between its two points.
  const tr = (await page.evaluate(() => window.__shell!.lastTransit()))!;
  expect(tr.steps.length).toBeGreaterThan(60);
  const off = tr.steps.map((s, i) => ({ i, s, b: tr.bounds[i]! })).filter((x) => x.s > x.b + 0.01);
  console.log(`[transit day] ${tr.steps.length} frames, largest step ${Math.max(...tr.steps).toFixed(0)} m, off the path: ${off.length}`);
  expect(off).toEqual([]);
  await press(page, 'Escape', 'flightMenu', 'fm-resume');
  await measure(page, screens, 'flight-menu', 'day');
  const low = report('day', screens);
  console.log(`[contrast day] below ${MIN_CONTRAST}:1: ${JSON.stringify(low)}`);
  expect(low).toEqual([]);
  await expectNoErrors(page, pageLog);
});

test('the states of waiting and of trouble are as legible: identity, the queue and its stale mark, the chip, the cards, the banners, the held transit', async ({ page, pageLog }) => {
  const screens: ScreenContrast[] = [];
  await openLab(page, '&queue=full&identity=new&ack=0');
  await press(page, 'Enter', 'hub/play', 'launch');
  await press(page, 'Enter', 'hub/play/identity', 'callsign');
  await page.locator('[data-focus="callsign"]').fill('kestrel-41');
  await expect(page.locator('[data-testid="callsign-verdict"] [data-suggestion]').first()).toBeVisible();
  await measure(page, screens, 'identity-taken', 'states');
  await page.locator('[data-focus="callsign"]').fill('heron-9');
  await expect(page.locator('[data-testid="callsign-verdict"]')).toContainText('✓ HERON-9');
  await measure(page, screens, 'identity-free', 'states');
  await press(page, 'Enter', 'deploy/vehicle', 'vehicle-*');
  await press(page, 'Enter', 'deploy/pad', 'pad-*');
  await heroSettled(page, 30);
  await measure(page, screens, 'deploy-pad-full', 'states');
  await press(page, 'Enter', 'deploy/briefing');
  await press(page, 'Enter');
  await page.waitForFunction(() => window.__shell!.hooks().spawn === 'queued' && window.__shell!.hooks().state === 'deploy/briefing');
  await heroSettled(page, 30);
  await measure(page, screens, 'queue-card', 'states');
  await page.evaluate(() => window.__shell!.fixture.setLink('reconnecting', 'The server is not answering.'));
  await measure(page, screens, 'queue-card-stale-and-banner', 'states');
  await press(page, 'Escape', 'deploy/pad');
  await heroSettled(page, 30);
  await measure(page, screens, 'chip-stale-on-pads', 'states');
  await page.evaluate(() => window.__shell!.fixture.setLink('online'));
  await press(page, 'Escape', 'deploy/vehicle');
  await press(page, 'Escape', 'hub/play');
  await measure(page, screens, 'chip-on-hub', 'states');
  await page.locator('[data-focus="practice"]').hover();
  await waitFocus(page, 'practice');
  await page.keyboard.press('Enter');
  await waitModal(page, 'practiceLeavesRequest');
  await measure(page, screens, 'modal-practice-leaves-request', 'states');
  await page.keyboard.press('Escape');
  await waitModal(page, null);
  await page.evaluate(() => window.__shell!.fixture.advance(120));
  await waitModal(page, 'padReady');
  await measure(page, screens, 'modal-pad-ready', 'states');
  await page.evaluate(() => window.__shell!.shell.update(100_000));
  await waitModal(page, 'padLapsed');
  await measure(page, screens, 'modal-pad-lapsed', 'states');
  await page.keyboard.press('Enter');
  await waitModal(page, null);
  // A refusal with an alternative, on the pad screen; then the queue left, on the briefing.
  await page.evaluate(() => {
    const s = window.__shell!.sites[0]!;
    (window.__shell!.fixture as unknown as { refuseNext(r: string, a: { site: string; pad: string }): void }).refuseNext('The pad was taken a moment before you.', { site: s.id, pad: s.pads[1]!.id });
    window.__shell!.fixture.setPadLoad('free');
  });
  await page.locator('[data-focus="launch"]').hover();
  await waitFocus(page, 'launch');
  await press(page, 'Enter', 'deploy/vehicle', 'vehicle-*');
  await press(page, 'Enter', 'deploy/pad', 'pad-*');
  await press(page, 'Enter', 'deploy/briefing', 'launch-commit');
  await press(page, 'Enter');
  await waitState(page, 'deploy/pad');
  await expect(page.locator('[data-testid="spawn-refused"]')).toContainText('taken a moment before you');
  await waitFocus(page, 'take-alternative');
  await heroSettled(page, 30);
  await shot(page, 'spawn-refused-1280');
  await measure(page, screens, 'spawn-refused', 'states');
  // The universe goes away altogether: the hub with its closed Launch, the banner, the Hangar that offers Practice.
  await press(page, 'Escape', 'deploy/vehicle');
  await press(page, 'Escape', 'hub/play');
  await page.evaluate(() => window.__shell!.fixture.setLink('offline', 'The server cannot be reached.'));
  await expect(page.locator('[data-focus="launch"]')).toHaveAttribute('aria-disabled', 'true');
  await measure(page, screens, 'hub-play-offline', 'states');
  await press(page, 'KeyE', 'hub/hangar');
  await heroSettled(page, 30);
  await expect(page.locator('[data-focus="vehicle-go"]')).toContainText('Practise with this craft');
  await measure(page, screens, 'hub-hangar-offline', 'states');
  await press(page, 'KeyE', 'hub/ships');
  await measure(page, screens, 'hub-ships-offline', 'states');
  await page.evaluate(() => {
    window.__shell!.fixture.setLink('online');
    window.__shell!.fixture.setAckDelay(30);
  });
  // The held transit: its plate and the offer to go back.
  await press(page, 'Escape', 'hub/play');
  await expect(page.locator('[data-focus="launch"]')).not.toHaveAttribute('aria-disabled', 'true');
  await page.locator('[data-focus="launch"]').hover();
  await waitFocus(page, 'launch');
  await press(page, 'Enter', 'deploy/vehicle', 'vehicle-*');
  await press(page, 'Enter', 'deploy/pad', 'pad-*');
  await press(page, 'Enter', 'deploy/briefing', 'launch-commit');
  await heroSettled(page, 30);
  await press(page, 'Enter', 'transit');
  await page.waitForFunction(() => window.__shell!.transit()?.holding === true, undefined, { timeout: 60_000 });
  await expect(page.locator('.sh-prompts')).toContainText('Back to the menu', { timeout: 60_000 });
  await measure(page, screens, 'transit-holding', 'states');
  await waitMain(page, 'flight', 120_000);
  await page.evaluate(() => window.__shell!.endFlight('destroyed', 'Struck the launch tower at 14 m/s.'));
  await waitState(page, 'hub/play');
  await waitModal(page, 'flightEnded');
  await measure(page, screens, 'modal-flight-ended', 'states');
  const low = report('states', screens);
  console.log(`[contrast states] below ${MIN_CONTRAST}:1: ${JSON.stringify(low)}`);
  expect(low).toEqual([]);
  await expectNoErrors(page, pageLog);
});

test('at a night pad: the exposure at the hand-over is within 1 EV of settled, and every text is legible over the dark scene', async ({ page, pageLog }) => {
  const screens: ScreenContrast[] = [];
  await openLab(page, '&queue=free&padhour=1');
  await press(page, 'Enter', 'hub/play', 'launch');
  await press(page, 'Enter', 'deploy/vehicle', 'vehicle-*');
  await heroSettled(page, 30);
  await measure(page, screens, 'deploy-vehicle', 'night');
  await press(page, 'Enter', 'deploy/pad', 'pad-*');
  await heroSettled(page, 30);
  await measure(page, screens, 'deploy-pad', 'night');
  await press(page, 'Enter', 'deploy/briefing', 'launch-commit');
  await heroSettled(page, 30);
  await measure(page, screens, 'deploy-briefing', 'night');
  await press(page, 'Enter', 'transit');
  await waitMain(page, 'flight');
  const at = (await page.evaluate(() => window.__shell!.lastTransit()))!;
  expect(at.handOverEv).not.toBeNull();
  await shot(page, 'flight-night-handover-1280');
  // The meter settles (the flight camera holds still on the pad); compare with the hand-over's exposure.
  await page.waitForFunction(() => (window.__shell!.lastTransit()?.secondsSince ?? 0) > 10, undefined, { timeout: 60_000 });
  const settled = (await page.evaluate(() => window.__shell!.lastTransit()))!;
  const ex = await page.evaluate(() => window.__shell!.exposure());
  console.log(`[night hand-over] EV100 at hand-over ${at.handOverEv!.toFixed(2)} (meter target there ${at.handOverTarget?.toFixed(2)}), settled ${settled.evNow.toFixed(2)} (meter target ${ex.targetEv100.toFixed(2)}), difference ${(settled.evNow - at.handOverEv!).toFixed(2)} EV`);
  expect(Math.abs(settled.evNow - at.handOverEv!)).toBeLessThanOrEqual(1);
  const off = at.steps.map((s, i) => ({ i, s, b: at.bounds[i]! })).filter((x) => x.s > x.b + 0.01);
  expect(off).toEqual([]);
  await shot(page, 'flight-night-settled-1280');
  await press(page, 'Escape', 'flightMenu', 'fm-resume');
  await measure(page, screens, 'flight-menu', 'night');
  await shot(page, 'flight-menu-night-1280');
  const low = report('night', screens);
  console.log(`[contrast night] below ${MIN_CONTRAST}:1: ${JSON.stringify(low)}`);
  expect(low).toEqual([]);
  await press(page, 'Escape', 'flight');
  await waitState(page, 'flight');
  await expectNoErrors(page, pageLog);
});

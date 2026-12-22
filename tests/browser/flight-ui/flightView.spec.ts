/**
 * The flight-view round's pictures (FLIGHT-VIEW), on the product's page
 * (`/?scenario=<id>`), at the mission's picture size (2560 x 1440):
 *  - item 1, THE MAP OPENS ON WHERE THE CRAFT IS: the map opened by the M key alone (no focus, no zoom, no
 *    orbit set by the spec) on the pad, in the parking orbit, after the injection (the transfer to the Moon's
 *    sphere in frame), in lunar orbit, on the lunar surface, on the way back, at the entry; and the case of the
 *    mission: the map opened at the Earth, closed, the craft warped into the Moon's sphere, the map opened again;
 *  - item 2, far bodies unnamed: the same maps (the mission's 05 to 17 named PLUTO, CERES, SATURN, ...);
 *  - item 3, the chase view under drogues and under mains (qa-drogues, then the mains staged).
 * Every picture goes to out/screens/flight-view/ and is looked at by the builder; the focus of each map is asserted.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { assertDiscreteGpu, expect, openPage, saveScreenshot, test } from '../harness';

test.use({ viewport: { width: 2560, height: 1440 }, deviceScaleFactor: 1 });

const SHOTS = 'flight-view';
const notes: Record<string, unknown> = {};

async function open(page: Page, scenario: string): Promise<void> {
  await openPage(page, `/?scenario=${scenario}&view=chase&scale=1&governor=off`, { timeoutMs: 240_000 });
  await assertDiscreteGpu(page);
  await page.waitForFunction(() => window.__app!.viewMode() === 'chase' && !window.__app!.viewBlending(), undefined, { polling: 100, timeout: 120_000 });
  await exposureSettled(page);
}

async function exposureSettled(page: Page): Promise<void> {
  await page.waitForFunction(
    () => {
      const e = window.__app!.exposure();
      return Math.abs(e.ev100 - e.targetEv100) < 0.1;
    },
    undefined,
    { polling: 100, timeout: 60_000 },
  );
}

/** The map's key, pressed as the pilot presses it: nothing else is set. */
async function pressMap(page: Page, want: 'map' | 'chase'): Promise<void> {
  await page.keyboard.press('KeyM');
  await page.waitForFunction((m) => window.__app!.viewMode() === m && !window.__app!.viewBlending(), want, { polling: 100, timeout: 30_000 });
  if (want === 'map') await page.evaluate(() => window.__test!.waitFrames(45));
  else await exposureSettled(page);
}

async function mapShot(page: Page, name: string, focus: string): Promise<void> {
  await pressMap(page, 'map');
  const cam = await page.evaluate(() => {
    const c = window.__test!.camera()!;
    const s = window.__test!.state()!;
    const v = s.vessels.find((x) => x.id === s.followedVesselId);
    return { focusBodyId: c.focusBodyId, focusVesselId: c.focusVesselId, craftBody: v?.bodyId ?? null, situation: v?.situation ?? null, bodiesDrawn: window.__test!.map().filter((e) => e.kind === 'body' && e.visible).map((e) => e.id) };
  });
  notes[name] = cam;
  await saveScreenshot(page, SHOTS, name);
  expect.soft(cam.focusBodyId, `${name}: the map's focus (the craft is in the ${cam.craftBody}'s sphere)`).toBe(focus);
}

test.describe.configure({ mode: 'serial' });
test.setTimeout(8 * 60_000);

test.afterAll(() => {
  const dir = path.resolve('out', 'screens', SHOTS);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'flight-view-notes.json'), JSON.stringify(notes, null, 2));
});

const OPENINGS: [scenario: string, name: string, focus: string][] = [
  ['lunar-direct', 'map-1-pad', 'earth'],
  ['qa-leo', 'map-2-parking-orbit', 'earth'],
  ['qa-lunar-orbit', 'map-4-lunar-orbit', 'moon'],
  ['qa-lunar-surface', 'map-5-lunar-surface', 'moon'],
  ['qa-trans-earth', 'map-6-way-back', 'earth'],
  ['qa-entry', 'map-7-entry', 'earth'],
];

for (const [scenario, name, focus] of OPENINGS) {
  test(`the map opened by its key alone: ${name} (${scenario})`, async ({ page }) => {
    await open(page, scenario);
    await mapShot(page, name, focus);
  });
}

test('after the injection: the map on the Earth with the transfer to the Moon; then, warped into the Moon\'s sphere, the map opened again is on the Moon', async ({ page }) => {
  await open(page, 'qa-translunar');
  await mapShot(page, 'map-3-translunar', 'earth');
  await pressMap(page, 'chase');
  // Into the Moon's sphere at the highest warp the session grants (the chase view, as a pilot would coast).
  const granted = await page.evaluate(() => {
    const out: string[] = [];
    for (let i = 10; i >= 6; i--) {
      const r = window.__test!.commands!.setWarpLevel(i);
      out.push(`${i}: ${JSON.stringify(r)}`);
      if (r.ok) break;
    }
    return out;
  });
  notes['warp-requests'] = granted;
  await page.waitForFunction(() => {
    const s = window.__test!.state()!;
    return s.vessels.find((x) => x.id === s.followedVesselId)?.bodyId === 'moon';
  }, undefined, { polling: 100, timeout: 300_000 });
  await page.evaluate(() => window.__test!.commands!.setWarpLevel(0));
  await page.waitForFunction(() => window.__test!.state()!.warp.factor === 1, undefined, { polling: 100, timeout: 60_000 });
  await exposureSettled(page);
  await mapShot(page, 'map-3b-moon-sphere-after-earth', 'moon');
});

/**
 * Item 1 (round 2: the subject fits the free area of the picture) at the round's two picture sizes: the drogues, then
 * the mains staged - reefed at 8 % (+3 s), reefed at 30 % (+9 s), full (+18 s). Each picture's name carries its size
 * (2560 x 1440 keeps round 1's names). The game passes the HUD's free area to the chase rig only once request
 * app-integration-44 is done; the run's header names the commit.
 */
for (const [w, h] of [[2560, 1440], [1280, 720]] as const) {
  test.describe(`${w} x ${h}`, () => {
    test.use({ viewport: { width: w, height: h }, deviceScaleFactor: 1 });
    const sfx = w === 2560 ? '' : `-${w}x${h}`;
    test(`the chase view under drogues and under mains (qa-drogues, then the mains staged), ${w} x ${h}`, async ({ page }) => {
      await open(page, 'qa-drogues');
      // The canopies open as the page starts: the framing eases onto them over about 1.5 s.
      const ut0 = await page.evaluate(() => window.__test!.state()!.ut);
      await page.waitForFunction((u) => window.__test!.state()!.ut > u + 3, ut0, { polling: 100, timeout: 120_000 });
      await exposureSettled(page);
      notes[`chase-1-drogues${sfx}`] = await page.evaluate(() => window.__app!.chaseFraming());
      await saveScreenshot(page, SHOTS, `chase-1-drogues${sfx}`);
      if (w === 2560) {
        await mapShot(page, 'map-8-drogues', 'earth');
        await pressMap(page, 'chase');
      }
      const staged = await page.evaluate(() => window.__test!.commands!.stage());
      notes[`mains-stage${sfx}`] = staged;
      const ut1 = await page.evaluate(() => window.__test!.state()!.ut);
      for (const [after, name] of [[3, 'chase-2-mains-plus-3s'], [9, 'chase-2b-mains-plus-9s'], [18, 'chase-3-mains-plus-18s']] as const) {
        await page.waitForFunction(([u, a]) => window.__test!.state()!.ut > u + a, [ut1, after] as const, { polling: 100, timeout: 120_000 });
        await exposureSettled(page);
        notes[`${name}${sfx}`] = await page.evaluate(() => window.__app!.chaseFraming());
        await saveScreenshot(page, SHOTS, `${name}${sfx}`);
      }
    });
  });
}

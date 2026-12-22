/**
 * Every craft of the menu's "Choose a craft" on its turntable, one picture each (the game's own menu path over the
 * empty universe: title, hub, Launch, the craft list), for looking at the fleet's models where a player first sees
 * them. Skipped unless FLEET_TURNTABLE=1:
 *
 *   FLEET_TURNTABLE=1 node tools/dev/heavy.mjs --class=gpu-shared -- \
 *     npx playwright test tests/browser/vehicle/fleet-turntable.spec.ts --project=functional
 *
 * Pictures: out/screens/fleet-models/<vehicle>/menu-turntable.png. The list is walked with the arrow key until a
 * craft repeats; each craft is held until the menu's camera has arrived and the display craft is the focused one.
 */
import { openPage, saveScreenshot, test } from '../harness';
import { heroSettled, hooks, key } from '../app/menuDriver';

test.skip(process.env.FLEET_TURNTABLE !== '1', 'set FLEET_TURNTABLE=1');

/** `FLEET_TURNTABLE_ONLY=<vehicle,...>`: a picture of these crafts only; `FLEET_TURNTABLE_DIR=<dir>`: under out/screens/<dir>/<vehicle>/ instead. */
const ONLY = (process.env.FLEET_TURNTABLE_ONLY ?? '').split(',').filter((s) => s.length > 0);
const DIR = process.env.FLEET_TURNTABLE_DIR ?? '';
/**
 * `FLEET_TURNTABLE_STILL=1`: the page prefers reduced motion, so the turntable does not drift by day and every craft
 * is seen as the menu first opens on it (the drift of 3 degrees a second runs on across the crafts of the list).
 */
const STILL = process.env.FLEET_TURNTABLE_STILL === '1';
/**
 * `FLEET_TURNTABLE_LATER_MS=<ms>`: a second picture of each craft that much later (`menu-turntable-later.png`): what
 * of the first is a transition still under way (the previous craft fading out where the new one stands).
 */
const LATER_MS = Number(process.env.FLEET_TURNTABLE_LATER_MS ?? 0);

test('every craft of the menu on its turntable', async ({ page }) => {
  test.setTimeout(900_000);
  if (STILL) await page.emulateMedia({ reducedMotion: 'reduce' });
  await openPage(page, '/?mute=1', { timeoutMs: 300_000 });
  await key(page, 'Enter', 'hub/play');
  await key(page, 'Enter', 'deploy/vehicle');
  await heroSettled(page);
  const seen: string[] = [];
  for (let i = 0; i < 12; i++) {
    // The display craft arrives when its parts are in: wait for it to be the one the list has in focus.
    await page.waitForFunction(() => (window.__menu!.hooks() as { display: unknown }).display !== null, undefined, { timeout: 120_000 });
    await page.waitForFunction(() => window.__test!.isIdle(), undefined, { timeout: 120_000 });
    await heroSettled(page);
    const h = await hooks(page);
    const vehicle = h.display!.vehicleId;
    if (seen.includes(vehicle)) break;
    seen.push(vehicle);
    if (ONLY.length > 0 && !ONLY.includes(vehicle)) {
      await key(page, 'ArrowDown');
      continue;
    }
    const s = await saveScreenshot(page, DIR ? `${DIR}/${vehicle}` : `fleet-models/${vehicle}`, 'menu-turntable');
    console.log(`[turntable] ${vehicle} on ${h.display!.padId}: ${s.file} mean ${s.stats.meanLuma.toFixed(1)} (focus ${h.focus})`);
    if (LATER_MS > 0) {
      await page.waitForTimeout(LATER_MS);
      const later = await saveScreenshot(page, DIR ? `${DIR}/${vehicle}` : `fleet-models/${vehicle}`, 'menu-turntable-later');
      console.log(`[turntable] ${vehicle} ${LATER_MS} ms later: ${later.file} mean ${later.stats.meanLuma.toFixed(1)}`);
    }
    await key(page, 'ArrowDown');
  }
  console.log(`[turntable] crafts offered: ${seen.join(', ')}`);
});

/** From a link to a place until somebody stands there: what the specs of the way in share. */
import type { Page } from '@playwright/test';
import { quat } from '../../../src/core/math/quat';
import { v3, type Vec3 } from '../../../src/core/math/vec3';
import { appUrl } from '../harness';

export const PLACE = 'west-field';
/** The link that leads there. */
export const LINK = `/?mute=1&at=${PLACE}`;

export const begin = (page: Page) => page.locator('[data-testid="begin"]');

/** Somebody is on their feet, and it is them that the keys move. */
export const stands = (page: Page): Promise<unknown> =>
  page.waitForFunction(() => window.__menu?.hooks()['main'] === 'flight' && window.__test?.state()?.viewer?.person?.mode === 'stand', undefined, { polling: 50, timeout: 120_000 });

/** Where they are on the ground, which turns. */
export async function whereabouts(page: Page): Promise<Vec3> {
  const at = await page.evaluate(() => {
    const s = window.__test!.state()!;
    const own = s.people!.find((p) => p.own)!;
    const body = s.bodies.find((b) => own.frame.kind === 'body' && b.id === own.frame.body)!;
    return { p: own.poseRoot.p, r: body.rRoot, q: body.qFixedToRoot };
  });
  return quat.rotate(quat.conj(at.q), v3.sub(at.p, at.r));
}

/** The press of a player, who on a first visit then chooses what to be called. */
export async function comeIn(page: Page, callsign: string | null): Promise<void> {
  await page.keyboard.press('Enter');
  if (callsign === null) return;
  const field = page.locator('[data-focus="callsign"]');
  await field.waitFor({ state: 'visible', timeout: 60_000 });
  await field.fill(callsign);
  await page.locator('[data-focus="callsign-confirm"]:not([aria-disabled="true"])').click({ timeout: 30_000 });
}

export async function firstVisit(page: Page, callsign: string): Promise<void> {
  await page.goto(appUrl(LINK), { waitUntil: 'commit' });
  await begin(page).waitFor({ state: 'visible', timeout: 60_000 });
  await comeIn(page, callsign);
}

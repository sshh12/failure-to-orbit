import type { Page } from '@playwright/test';
import { assertDiscreteGpu, expect, expectNoErrors, openPage, saveScreenshot, test } from '../harness';

/**
 * The flight screen at its fullest - the pilot list open, an invitation asking, the feed talking, a target, a notice, and
 * the launch guide or the docking card - in the windows players have: no part covers another, and every word is inside its
 * frame. Pictures: out/screens/flight-ui/company-*.
 */
const WINDOWS = [
  [1600, 900],
  [1280, 720],
  [1024, 640],
] as const;
const SCENES: [string, string][] = [
  ['launch', 'scene=ascent'],
  ['docking', 'scene=lowOrbit'],
  ['orbit', 'scene=lowOrbit&node=1'],
];

/** The parts of the screen that say something, and where each two of them cover each other by more than a hairline. */
const overlaps = (page: Page): Promise<string[]> =>
  page.evaluate(() => {
    const hud = document.querySelector('.hud:not(.hud-warm)')!;
    const names = ['.lcol > *', '.rcol > *', '.stagewrap > *', '.tr > *', '.tc > *', '.toast', '.fr-list', '.fr-line', '.fr-say', '.guide > *', '.housing', '.bottom .speed', '.node'];
    const parts = [...new Set(names.flatMap((n) => [...hud.querySelectorAll(n)]))]
      .filter((e) => e.getClientRects().length > 0 && getComputedStyle(e).visibility !== 'hidden' && (e as HTMLElement).innerText?.trim() !== '')
      .map((e) => ({ e, r: e.getBoundingClientRect(), name: e.className.toString() || e.tagName }));
    const out: string[] = [];
    for (const { r, name } of parts) if (r.left < -1 || r.top < -1 || r.right > innerWidth + 1 || r.bottom > innerHeight + 1) out.push(`${name} leaves the window: ${[r.left, r.top, r.right, r.bottom].map(Math.round).join(',')}`);
    parts.forEach((a, i) => {
      for (const b of parts.slice(i + 1)) {
        if (a.e.contains(b.e) || b.e.contains(a.e)) continue;
        const w = Math.min(a.r.right, b.r.right) - Math.max(a.r.left, b.r.left);
        const h = Math.min(a.r.bottom, b.r.bottom) - Math.max(a.r.top, b.r.top);
        if (w > 1 && h > 1) out.push(`${a.name} and ${b.name} overlap by ${Math.round(w)} x ${Math.round(h)} px`);
      }
    });
    return out;
  });

/** Words cut off by the box they stand in. */
const cutOff = (page: Page): Promise<string[]> =>
  page.evaluate(() =>
    [...document.querySelectorAll<HTMLElement>('.hud:not(.hud-warm) .fr-list *, .hud:not(.hud-warm) .guide *, .hud:not(.hud-warm) .fr-prompt *, .hud:not(.hud-warm) .fr-say *, .hud:not(.hud-warm) .fr-aim *, .hud:not(.hud-warm) .tr *')]
      .filter((e) => e.getClientRects().length > 0 && !(e instanceof HTMLInputElement) && [...e.childNodes].some((n) => n.nodeType === Node.TEXT_NODE && n.textContent!.trim() !== ''))
      .flatMap((e) => {
        const range = document.createRange();
        range.selectNodeContents(e);
        const t = range.getBoundingClientRect();
        const f = e.closest('.panel, .pill, button')!.getBoundingClientRect();
        return t.left < f.left - 1 || t.right > f.right + 1 || t.top < f.top - 1 || t.bottom > f.bottom + 1 ? [`"${e.textContent}" leaves its frame`] : [];
      }),
  );

for (const [scene, query] of SCENES) {
  test(`${scene}: with company, nothing covers anything in any window`, async ({ page, pageLog }) => {
    const found: Record<string, string[]> = {};
    for (const [width, height] of WINDOWS) {
      await page.setViewportSize({ width, height });
      await openPage(page, `/labs/flight-ui/?${query}&company=${scene}&capturepill=0`);
      if (width === 1600) await assertDiscreteGpu(page);
      await page.evaluate(() => window.__test!.waitFrames(30));
      await page.evaluate(() => window.__flightUi!.notify('You are 3 h 20 min ahead of the live clock. To meet others, press “O” and invite them to your time', 'info'));
      await page.evaluate(() => window.__test!.waitFrames(20));
      await saveScreenshot(page, 'flight-ui', `company-${scene}-${width}`);
      const all = [...(await overlaps(page)), ...(await cutOff(page))];
      if (scene === 'orbit') {
        await page.locator('.hud:not(.hud-warm) .ggoal').first().click();
        await page.evaluate(() => window.__test!.waitFrames(5));
        await saveScreenshot(page, 'flight-ui', `company-goal-${width}`);
        all.push(...(await overlaps(page)), ...(await cutOff(page)));
      }
      found[`${width}x${height}`] = all;
    }
    expect(found).toEqual({ '1600x900': [], '1280x720': [], '1024x640': [] });
    await expectNoErrors(page, pageLog);
  });
}

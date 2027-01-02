/**
 * The menu over the live scene (shell-menu): the deploy flow by keyboard only with a focus assertion per step,
 * the hero of each screen framed in the area that is free, Back from every screen, the credits, the controls
 * reference, the holding drift of a slow acknowledgement, and the closed menu in flight (no DOM, no scrim).
 * The lobby's stores TICK in every test (the lab's default). Pictures in out/screens/shell-menu/, each looked at.
 * The flows of the review's blockers: flows.spec.ts. The sizes: gallery.spec.ts.
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/menu --project=functional
 */
import { expect, expectNoErrors, saveScreenshot, test } from '../harness';
import { clipped, heroSettled, hooks, openLab, press, settle, shot, smallText, waitFocus, waitMain, waitState } from './menuPage';

test.setTimeout(15 * 60_000);

test('the deploy flow by keyboard only, with the focus at every step, to control on the pad and back', async ({ page, pageLog }) => {
  await openLab(page, '&queue=free');
  await shot(page, 'title-1280');
  expect(await clipped(page)).toEqual([]);
  await press(page, 'Enter', 'hub/play', 'launch');
  await shot(page, 'hub-play-1280');
  expect(await clipped(page)).toEqual([]);
  expect(await smallText(page)).toEqual([]);
  await press(page, 'Enter', 'deploy/vehicle', 'vehicle-*');
  // The hero: the WHOLE stack inside the free area, large (review finding 15; lead decision 5).
  await heroSettled(page, 60);
  const h = await page.evaluate(() => ({ ...window.__shell!.hero(), vh: innerHeight }));
  expect(h.subject).toBe('turntable');
  expect(h.stackTop, 'the top of the stack is on the screen').not.toBeNull();
  expect(h.stackBase, 'the base of the stack is on the screen').not.toBeNull();
  for (const p of [h.stackTop!, h.stackBase!]) {
    expect(p.x).toBeGreaterThan(h.free.x0);
    expect(p.x).toBeLessThan(h.free.x1);
    expect(p.y).toBeGreaterThan(h.free.y0);
    expect(p.y).toBeLessThan(h.free.y1);
  }
  expect((h.stackBase!.y - h.stackTop!.y) / h.vh).toBeGreaterThan(0.55);
  await shot(page, 'deploy-vehicle-1280');
  expect(await clipped(page)).toEqual([]);
  await press(page, 'Enter', 'deploy/pad', 'pad-*');
  await heroSettled(page, 40);
  // The site on the globe with its pads marked: every pad the craft can use has its name on the picture, in the free area.
  const marks = await page.evaluate(() => {
    const free = window.__shell!.hero().free;
    return Array.from(document.querySelectorAll<HTMLElement>('.sh-marker:not([data-dim])')).map((m) => {
      const r = m.getBoundingClientRect();
      return { name: m.textContent, inFree: r.left > free.x0 && r.right < free.x1 && r.top > free.y0 && r.bottom < free.y1 };
    });
  });
  expect(marks.length).toBeGreaterThan(0);
  expect(marks.filter((m) => !m.inFree)).toEqual([]);
  await shot(page, 'deploy-pad-1280');
  expect(await clipped(page)).toEqual([]);
  expect(await smallText(page)).toEqual([]);
  await press(page, 'Enter', 'deploy/briefing', 'launch-commit');
  await heroSettled(page, 40);
  await shot(page, 'deploy-briefing-1280');
  expect(await clipped(page)).toEqual([]);
  const chosen = await page.evaluate(() => window.__shell!.hero());
  await press(page, 'Enter', 'transit');
  expect(['requesting', 'seated']).toContain((await hooks(page)).spawn);
  await page.waitForFunction(() => (window.__shell!.transit()?.u ?? 0) > 0.35 || window.__shell!.hooks().main === 'flight', undefined, { timeout: 60_000 });
  await saveScreenshot(page, 'shell-menu', 'transit-1280');
  await waitMain(page, 'flight');
  // The flight went to the pad that was asked for (review finding 17).
  const flown = (await page.evaluate(() => window.__shell!.lastTransit()))!;
  expect({ site: flown.site, pad: flown.pad }).toEqual({ site: chosen.siteId, pad: chosen.padId });
  // A closed menu: nothing of the shell over the canvas, no scrim rectangle published.
  const closed = await page.evaluate(() => ({ hidden: (document.querySelector('.sh-root') as HTMLElement).hidden, scrim: window.__shell!.hooks().scrimRects }));
  expect(closed).toEqual({ hidden: true, scrim: 0 });
  await shot(page, 'flight-1280');
  const vessel = await page.evaluate(() => (window.__shell as unknown as { vessel(): unknown }).vessel());
  console.log(`[vessel] ${JSON.stringify(vessel)}`);
  await press(page, 'Escape', 'flightMenu', 'fm-resume');
  // On the pad the craft is rolled back, not kept (finding 14), and it does not "keep flying" there.
  await expect(page.locator('[data-testid="leave-outcome"]')).toContainText('goes back to the hangar');
  await expect(page.locator('[data-testid="leave-outcome"]')).not.toContainText('kept for');
  await expect(page.locator('.sh-subtitle')).toContainText('stands on the pad');
  await shot(page, 'flight-menu-1280');
  expect(await clipped(page)).toEqual([]);
  await press(page, 'Escape', 'flight');
  // (The keys are the flight's from its next frame on.)
  await settle(page, 2);
  await press(page, 'Escape', 'flightMenu', 'fm-resume');
  for (const id of ['fm-settings', 'fm-controls', 'fm-rules', 'fm-leave']) await press(page, 'ArrowDown', undefined, id);
  await press(page, 'Enter', 'leaving');
  await waitState(page, 'hub/play');
  await expectNoErrors(page, pageLog);
});

test('Back from every screen, every hub tab, the credits, the rules and the controls reference', async ({ page, pageLog }) => {
  await openLab(page, '&queue=busy');
  // Back, Tab and the function keys are not "any key": the title stays (minor 19).
  for (const key of ['Escape', 'Backspace', 'Tab', 'F2', 'Shift']) await page.keyboard.press(key);
  expect((await hooks(page)).state).toBe('title');
  await press(page, 'Space', 'hub/play', 'launch');
  for (const [tab, name] of [
    ['hangar', 'hub-hangar'],
    ['ships', 'hub-ships'],
    ['universe', 'hub-universe'],
    ['settings', 'hub-settings'],
    ['credits', 'hub-credits'],
  ] as const) {
    await press(page, 'KeyE', `hub/${tab}`);
    await heroSettled(page, 30);
    await shot(page, `${name}-1280`);
    expect(await clipped(page), tab).toEqual([]);
    expect(await smallText(page), tab).toEqual([]);
  }
  // Every source and licence line of the credits section is on the Credits screen.
  const credits = await page.evaluate(async () => (await (await fetch('/defs/visuals/credits.json')).json()) as { entries: { id: string; title: string; attribution: string; licence: string }[] });
  const text = await page.locator('[data-testid="credits"]').innerText();
  const flat = (s: string): string => s.replace(/\s+/g, ' ').toLowerCase();
  for (const e of credits.entries) {
    expect(flat(text), e.id).toContain(flat(e.title));
    expect(flat(text), e.id).toContain(flat(e.attribution));
    expect(flat(text), e.id).toContain(flat(e.licence));
  }
  await press(page, 'Escape', 'hub/play');
  await press(page, 'KeyQ', 'hub/credits');
  await press(page, 'Backspace', 'hub/play');
  // The rules: four large read-outs first, a topic's detail beside them; the launches an hour of each class.
  await press(page, 'KeyE', 'hub/hangar');
  await press(page, 'KeyE', 'hub/ships');
  await press(page, 'KeyE', 'hub/universe', 'rule-ships');
  await expect(page.locator('[data-testid="rule-headlines"] .sh-readout')).toHaveCount(4);
  await expect(page.locator('[data-testid="rules"]')).toContainText('after your last visit');
  await expect(page.locator('[data-testid="rules"]')).toContainText('what was left behind goes, the longest left first');
  for (const id of ['rule-time', 'rule-collisions', 'rule-docking', 'rule-pads']) await press(page, 'ArrowDown', undefined, id);
  await expect(page.locator('[data-testid="rules"]')).toContainText('launches an hour from');
  await shot(page, 'hub-universe-pads-1280');
  // The controls reference is reached from Settings, and Back returns there.
  await press(page, 'KeyE', 'hub/settings', 'sec-graphics');
  for (const id of ['sec-performance', 'sec-display', 'sec-sound', 'sec-controls']) await press(page, 'ArrowDown', undefined, id);
  await press(page, 'Enter', 'hub/settings/controls');
  await expect(page.locator('[data-testid="controls"]')).toContainText('Previous tab');
  await shot(page, 'hub-controls-1280');
  expect(await clipped(page)).toEqual([]);
  await press(page, 'Escape', 'hub/settings');
  await press(page, 'Escape', 'hub/play');
  // The universe's own page, and Back from it.
  await page.locator('[data-focus^="lobby-"]').first().click();
  await waitState(page, 'hub/play/lobby');
  await shot(page, 'hub-lobby-1280');
  // Back returns the focus to the row that opened the page (the focus memory of a screen).
  await press(page, 'Escape', 'hub/play', 'lobby-*');
  // The deploy screens go back one at a time, and the browser's Back from the hub reaches the title.
  await page.locator('[data-focus="launch"]').hover();
  await waitFocus(page, 'launch');
  await press(page, 'Enter', 'deploy/vehicle');
  await press(page, 'Enter', 'deploy/pad');
  await press(page, 'Enter', 'deploy/briefing');
  await press(page, 'Escape', 'deploy/pad');
  await press(page, 'Escape', 'deploy/vehicle');
  await press(page, 'Escape', 'hub/play');
  await page.goBack();
  await waitState(page, 'title');
  await press(page, 'Enter', 'hub/play');
  await expectNoErrors(page, pageLog);
});

test('the Hangar: the stages drawn apart and put together, the craft turned, Enter launches the craft in view', async ({ page, pageLog }) => {
  await openLab(page, '&queue=free');
  await press(page, 'Enter', 'hub/play', 'launch');
  await press(page, 'KeyE', 'hub/hangar', 'vehicle-*');
  await heroSettled(page, 90);
  await expect(page.locator('[data-testid="stage-strip"] [data-focus^="stage-"]').first()).toBeVisible();
  // Unavailable craft are ONE line, readable; none is a dead row (lead decision 4).
  expect(await page.locator('[data-focus^="vehicle-"][aria-disabled="true"]').count()).toBe(0);
  await shot(page, 'hub-hangar-turntable-1280');
  const whole = await page.evaluate(() => window.__shell!.hero());
  expect(whole.pieces).toBeGreaterThan(1);
  await press(page, 'KeyX');
  await page.waitForFunction(() => window.__shell!.hero().explode === 1, undefined, { timeout: 10_000 });
  await heroSettled(page, 40);
  const apart = await page.evaluate(() => window.__shell!.hero());
  // Apart, the stack is longer and still whole inside the free area.
  expect(apart.stackTop).not.toBeNull();
  expect(apart.stackBase).not.toBeNull();
  expect(apart.stackTop!.y).toBeGreaterThan(apart.free.y0);
  expect(apart.stackBase!.y).toBeLessThan(apart.free.y1);
  await shot(page, 'hub-hangar-stages-1280');
  await press(page, 'KeyX');
  await page.waitForFunction(() => window.__shell!.hero().explode === 0, undefined, { timeout: 10_000 });
  await press(page, 'KeyL');
  await press(page, 'KeyI');
  await page.evaluate(() => window.__test!.waitFrames(60));
  await shot(page, 'hub-hangar-turntable-turned-1280');
  // Enter on the craft in view goes on with it: straight to its pads.
  await press(page, 'Enter', 'deploy/pad', 'pad-*');
  await expectNoErrors(page, pageLog);
});

test('a slow acknowledgement holds the transit in its drift with the pad in view, never a stall', async ({ page, pageLog }) => {
  await openLab(page, '&queue=free&ack=25');
  await press(page, 'Enter', 'hub/play');
  await press(page, 'Enter', 'deploy/vehicle');
  await press(page, 'Enter', 'deploy/pad');
  await press(page, 'Enter', 'deploy/briefing');
  await heroSettled(page);
  await press(page, 'Enter', 'transit');
  await page.waitForFunction(() => window.__shell!.transit()?.holding === true, undefined, { timeout: 60_000 });
  const a = await page.evaluate(() => window.__shell!.transit()!);
  await page.evaluate(() => window.__test!.waitFrames(30));
  const b = await page.evaluate(() => window.__shell!.transit()!);
  // Holding: the progress stands at the hold while the camera keeps moving (the drift).
  expect(b.u).toBeCloseTo(a.u, 9);
  expect(b.steps.slice(-20).every((s) => s > 0)).toBe(true);
  await expect(page.locator('.sh-transit')).toContainText('Securing the range');
  await saveScreenshot(page, 'shell-menu', 'transit-holding-1280');
  expect(await clipped(page)).toEqual([]);
  await waitMain(page, 'flight', 120_000);
  await expectNoErrors(page, pageLog);
});

for (const [name, width, height] of [['upright', 390, 844], ['sideways', 852, 393]] as const) {
  test.describe(`on a phone held ${name}`, () => {
    // (Less motion: the lab opens when its picture stands still, and a phone's title turns about its craft.)
    test.use({ viewport: { width, height }, screen: { width, height }, deviceScaleFactor: 2, isMobile: true, hasTouch: true, contextOptions: { reducedMotion: 'reduce' } });
    test('the map of the pads by night ends with its picture, and the chosen pad has its whole name on it', async ({ page, pageLog }) => {
      await openLab(page, '&queue=free&padhour=23');
      const tap = async (focus: string, state: string): Promise<void> => {
        await page.locator(`[data-focus="${focus}"]:visible`).tap({ timeout: 30_000 });
        await waitState(page, state);
      };
      await tap('title-fly', 'hub/play');
      await tap('pad-change', 'deploy/pad');
      await heroSettled(page, 40);
      await shot(page, `phone-pads-night-${name}`);
      const seen = await page.evaluate(() => {
        // What is left of a box once everything about it that cuts has cut.
        const left = (e: Element): { x0: number; y0: number; x1: number; y1: number } | null => {
          const r = e.getBoundingClientRect();
          const b = { x0: Math.max(0, r.left), y0: Math.max(0, r.top), x1: Math.min(innerWidth, r.right), y1: Math.min(innerHeight, r.bottom) };
          for (let p = e.parentElement; p; p = p.parentElement) {
            if (getComputedStyle(p).overflow === 'visible') continue;
            const c = p.getBoundingClientRect();
            b.x0 = Math.max(b.x0, c.left);
            b.y0 = Math.max(b.y0, c.top);
            b.x1 = Math.min(b.x1, c.right);
            b.y1 = Math.min(b.y1, c.bottom);
          }
          return b.x1 > b.x0 && b.y1 > b.y0 ? b : null;
        };
        const words = Array.from(document.querySelectorAll('.sh-rail button, .sh-rail .sh-label, .sh-topbar')).map(left);
        const drawn = Array.from(document.querySelectorAll('.sh-stage .sh-map path, .sh-stage .sh-map text, .sh-stage .sh-marker > *'));
        const names = Array.from(document.querySelectorAll<HTMLElement>('.sh-stage .sh-marker span')).filter((e) => e.offsetWidth > 0);
        return {
          map: Number(document.querySelector<SVGSVGElement>('[data-testid="site-map"]')!.style.opacity),
          over: drawn.filter((e) => {
            const b = left(e);
            return b !== null && words.some((w) => w !== null && b.x0 < w.x1 && b.x1 > w.x0 && b.y0 < w.y1 && b.y1 > w.y0);
          }).map((e) => `${e.getAttribute('class') ?? e.tagName} ${e.textContent}`),
          names: names.map((e) => {
            const r = e.getBoundingClientRect();
            const b = left(e);
            const under = Array.from(document.querySelectorAll('.sh-stage .sh-marker i')).filter((i) => {
              const m = i.getBoundingClientRect();
              return m.left < r.right && m.right > r.left && m.top < r.bottom && m.bottom > r.top;
            });
            return { text: e.textContent, whole: b !== null && Math.abs(b.x1 - b.x0 - r.width) < 0.5 && Math.abs(b.y1 - b.y0 - r.height) < 0.5, marksOver: under.length };
          }),
          chosen: document.querySelector('.sh-stage .sh-marker[data-on="true"]')?.textContent,
        };
      });
      expect(seen.map, 'the map is drawn at all').toBeGreaterThan(0.5);
      expect(seen.over).toEqual([]);
      expect(seen.names).toEqual([{ text: seen.chosen, whole: true, marksOver: 0 }]);
      await expectNoErrors(page, pageLog);
    });
  });
}

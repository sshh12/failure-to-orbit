/**
 * A PLAYER'S STRING THROUGH EVERY SCREEN THAT SHOWS ONE (review 1, finding 24; review 2, N13). Callsigns, craft
 * and ship names, a lobby's name, the feed, a refusal's reason, the link's reason and the host's words about an
 * ended flight are other people's text. Two hostile strings are handed in through the stores and the fields, as a
 * session would state them, and every screen that shows one is walked:
 *
 *   MARKUP  a right-to-left override and an element with a handler: it must arrive as TEXT (no element is made
 *           of it, its handler never runs) and isolated from the line it sits in;
 *   WIDE    32 of the widest letter with no break in it: it must break or be cut inside its box, never push out
 *           of a plate, a row, a button or a card.
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/menu/hostile.spec.ts --project=functional
 */
import type { Page } from '@playwright/test';
import { expect, expectNoErrors, test } from '../harness';
import { clipped, heroSettled, openLab, press, settle, waitFocus, waitModal, waitState } from './menuPage';

test.setTimeout(15 * 60_000);

const MARKUP = '‮<img src=x onerror=__pwn()>';
const WIDE = 'W'.repeat(32);

/** What the walk found, screen by screen. */
let problems: string[] = [];

/** The screen as it stands: nothing is made of the string but text, each occurrence is isolated, nothing leaves its box. */
async function check(page: Page, where: string, marker: string, expectShown = true): Promise<void> {
  // The screen as it STANDS: its entrance (a slide of a few pixels) and the camera's glide are over.
  if (where !== 'the transit') await heroSettled(page, 12);
  else await settle(page, 12);
  const found = await page.evaluate((m) => {
    const root = document.querySelector<HTMLElement>('.sh-root')!;
    const out = { shown: 0, loose: [] as string[], made: root.querySelectorAll('img, script, iframe, object, embed').length, ran: (window as unknown as { __pwned?: number }).__pwned ?? 0, wide: [] as string[] };
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let n = walker.nextNode(); n; n = walker.nextNode()) {
      const t = n.textContent ?? '';
      const at = t.indexOf(m);
      const host = n.parentElement;
      if (at < 0 || !host || host.offsetParent === null) continue;
      out.shown++;
      // Isolated: inside a `bdi`, or between the isolate marks in its own run of text.
      const marks = t.lastIndexOf('⁨', at) >= 0 && t.indexOf('⁩', at) >= 0;
      if (host.closest('bdi') === null && !marks) out.loose.push(`${host.className || host.tagName}: ${t.slice(0, 40)}`);
      // Inside its box: the text's own rectangles lie within the nearest plate, rail, card, row or dialog.
      const box = host.closest<HTMLElement>('.sh-dialog, .sh-plate, .sh-row, .sh-card, .sh-btn, .sh-rail, .sh-topbar, .sh-bottombar, .sh-reading, .sh-transit, .sh-title-foot');
      if (box) {
        const b = box.getBoundingClientRect();
        const range = document.createRange();
        range.selectNodeContents(n);
        for (const r of Array.from(range.getClientRects())) {
          const clip = getComputedStyle(host).overflow !== 'visible' ? host.getBoundingClientRect() : null;
          const right = clip ? Math.min(r.right, clip.right) : r.right;
          if (r.width > 1 && (right > b.right + 1 || r.left < b.left - 1)) out.wide.push(`${box.className.split(' ')[0]}: ${Math.round(r.left)}..${Math.round(right)} outside ${Math.round(b.left)}..${Math.round(b.right)}`);
        }
      }
    }
    return out;
  }, marker.replace(/^‮/, ''));
  // Every screen is walked before anything is asserted: one run names every fault, not the first.
  if (expectShown && found.shown === 0) problems.push(`${where}: the string is not on the screen`);
  if (found.made !== 0) problems.push(`${where}: ${found.made} element(s) made of a player's string`);
  if (found.ran !== 0) problems.push(`${where}: a handler in a player's string ran`);
  for (const l of found.loose) problems.push(`${where}: not isolated: ${l}`);
  for (const w of found.wide) problems.push(`${where}: outside its box: ${w}`);
  for (const c of await clipped(page)) problems.push(`${where}: clipped: ${c}`);
}

/** Hand the string in everywhere a session states one. */
async function plant(page: Page, s: string): Promise<void> {
  await page.evaluate((name) => {
    (window as unknown as { __pwn(): void }).__pwn = () => void ((window as unknown as { __pwned: number }).__pwned = 1);
    const f = window.__shell!.fixture as unknown as {
      stores: Record<'ships' | 'presence' | 'feed', { get(): unknown; set(v: unknown): void }>;
      removedShips: { get(): { name: string }[]; set(v: unknown): void };
    };
    f.stores.ships.set((f.stores.ships.get() as { name: string }[]).map((x) => ({ ...x, name })));
    f.removedShips.set(f.removedShips.get().map((x) => ({ ...x, name })));
    const p = f.stores.presence.get() as { lobbies: { name: string }[] };
    f.stores.presence.set({ ...p, lobbies: p.lobbies.map((l) => ({ ...l, name })) });
    const feed = f.stores.feed.get() as { text: string; id: string }[];
    f.stores.feed.set((feed.length > 0 ? feed : [{ id: 'h', wallMs: 0, tick: 0, kind: 'launch', vesselIds: [], callsigns: [], provisional: false, text: '' }]).map((e, i) => ({ ...e, id: `h-${i}`, text: `${name} reached orbit` })));
  }, s);
}

for (const [label, hostile] of [
  ['markup with a handler and a right-to-left override', MARKUP],
  ['32 wide letters with no break', WIDE],
] as const) {
  test(`a hostile string through every screen that shows a player's string: ${label}`, async ({ page, pageLog }) => {
    problems = [];
    // The stores at rest: what the test plants stays planted (the live lobby would write its own names over it).
    await openLab(page, `&queue=full&live=0&callsign=${encodeURIComponent(hostile)}`);
    await plant(page, hostile);
    // The title: the feed's line.
    await check(page, 'title', hostile);
    // Play: the top bar's callsign, the Resume card's ship, the universe's row.
    await press(page, 'Enter', 'hub/play', 'launch');
    await check(page, 'Play', hostile);
    await press(page, 'KeyE', 'hub/hangar');
    await check(page, 'Hangar', hostile);
    // My Ships: the rows, the detail, what was removed; the rename and the abandon cards.
    await press(page, 'KeyE', 'hub/ships');
    await check(page, 'My Ships', hostile);
    await page.keyboard.press('KeyR');
    await waitModal(page, 'rename');
    await check(page, 'the rename card', hostile, false);
    await page.keyboard.press('Escape');
    await waitModal(page, null);
    await page.keyboard.press('Delete');
    await waitModal(page, 'abandon');
    await check(page, 'the abandon card', hostile);
    await page.keyboard.press('Enter');
    await waitModal(page, null);
    await press(page, 'KeyE', 'hub/universe');
    await check(page, 'Universe', hostile);
    await press(page, 'KeyE', 'hub/settings');
    await page.locator('[data-focus="sec-callsign"]').click();
    await page.waitForFunction(() => window.__shell!.hooks().settings === 'callsign');
    await check(page, 'Settings > Callsign', hostile);
    await press(page, 'Escape');
    await page.waitForFunction(() => window.__shell!.hooks().settings === 'list');
    await press(page, 'KeyE', 'hub/credits');
    await press(page, 'KeyE', 'hub/play', 'launch');
    // The lobby's page.
    await page.locator('[data-focus^="lobby-"]').first().click();
    await waitState(page, 'hub/play/lobby');
    await check(page, 'the lobby page', hostile);
    await press(page, 'Escape', 'hub/play');
    // The deploy flow: the craft's name is the player's own; the request carries it to the queue card, the chip and the cards.
    await page.locator('[data-focus="launch"]').click();
    await waitState(page, 'deploy/vehicle');
    await press(page, 'Enter', 'deploy/pad', 'pad-*');
    await press(page, 'Enter', 'deploy/briefing');
    const field = page.locator('.sh-rail input.sh-field').first();
    await field.fill(hostile);
    await field.press('Enter');
    await page.waitForFunction(() => window.__shell!.hooks().spawn === 'queued' && window.__shell!.hooks().state === 'deploy/briefing');
    await check(page, 'the queue card', hostile);
    await press(page, 'Escape', 'deploy/pad');
    await page.waitForFunction(() => window.__shell!.hooks().chip === true);
    await check(page, 'the request chip on the pad screen', hostile);
    // Maintenance: the banner states the server's own reason.
    await page.evaluate((s) => window.__shell!.fixture.setLink('maintenance', s), hostile);
    await page.waitForFunction(() => document.querySelector('[data-testid="link-banner"]') !== null);
    await check(page, 'the link banner', hostile);
    await page.evaluate(() => window.__shell!.fixture.setLink('online'));
    await press(page, 'Escape', 'deploy/vehicle');
    await press(page, 'Escape', 'hub/play');
    // The seat: the ready card, then the ready chip.
    await page.evaluate(() => window.__shell!.fixture.advance(120));
    await waitModal(page, 'padReady');
    await check(page, 'the ready card', hostile);
    await page.keyboard.press('Escape');
    await waitModal(page, null);
    await waitFocus(page, 'chip-go');
    await check(page, 'the ready chip', hostile);
    // The flight, and the host's own words when it ends it: the craft's name and the reason.
    await page.locator('[data-focus="chip-go"]').click();
    await waitState(page, 'transit');
    await check(page, 'the transit', hostile, false);
    await page.waitForFunction(() => window.__shell!.hooks().main === 'flight', undefined, { timeout: 120_000 });
    await page.evaluate((s) => window.__shell!.shell.flightEnded({ cause: 'takenOver', craftName: s, reason: s }), hostile);
    await waitState(page, 'hub/play');
    await waitModal(page, 'flightEnded');
    await check(page, 'the flight-ended card', hostile);
    await page.keyboard.press('Enter');
    await waitModal(page, null);
    expect(problems).toEqual([]);
    await expectNoErrors(page, pageLog);
  });
}

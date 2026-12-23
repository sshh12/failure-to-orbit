/**
 * The three displays of protocol 5 (2026-12-01), each over stores that TICK:
 *   the launch queue's reason   when the estimate GROWS the entry says why as a kind and the seconds it adds
 *                               (`LaunchQueueEntry.reason`, `LaunchDelay`); the queue card and the chip put it
 *                               into words, and it goes when the estimate is the planned one again;
 *   removed while away          what the universe removed while the owner had no session (`ShipsMessage.removed`):
 *                               My Ships lists it, newest first, with when and why in the rules' own numbers;
 *   kept while online           the store states no date for an online owner's ships ("Kept while its owner is
 *                               online"): My Ships and the rules screen say so, and a date the store does state
 *                               is still shown as a time left.
 * The server sends no sentence for any of the three: the words are the menu's (src/shell/notices.ts).
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/menu/displays.spec.ts --project=functional
 */
import { expect, expectNoErrors, test } from '../harness';
import { clipped, heroSettled, hooks, openLab, press, shot, smallText, waitFocus, waitState } from './menuPage';

test.setTimeout(15 * 60_000);

const toBriefing = async (page: Parameters<typeof openLab>[0]): Promise<void> => {
  await press(page, 'Enter', 'hub/play');
  await press(page, 'Enter', 'deploy/vehicle', 'vehicle-*');
  await press(page, 'Enter', 'deploy/pad', 'pad-*');
  await press(page, 'Enter', 'deploy/briefing');
};

const KIND_WORDS = {
  padOccupied: 'The craft on the pad is still there',
  stayExtended: 'The craft on the pad has extended its stay',
  padWithdrawn: 'A pad of this size was taken out of use',
} as const;

test('the launch queue says why its estimate grew, in the menu own words, on the card and on the chip; the reason goes when the queue moves up', async ({ page, pageLog }) => {
  // The lobby's stores at rest and a queue that moves up only when the test says so (a step of ten minutes): the
  // reason is the test's to state.
  await openLab(page, '&queue=full&live=0&queuestep=600');
  await toBriefing(page);
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.__shell!.hooks().spawn === 'queued');
  const card = page.locator('[data-testid="launch-queue"]');
  const reason = page.locator('[data-testid="launch-queue"] [data-testid="queue-reason"]');
  const wait = card.locator('[data-testid="queue-wait"]');
  await expect(card).toContainText('3rd in line');
  // The planned estimate: no reason is shown, and its line takes no room.
  await expect(reason).toBeHidden();
  await expect(wait).toContainText('About 30 min');
  const rebuilds = (await hooks(page)).rebuilds;
  for (const [kind, words] of Object.entries(KIND_WORDS)) {
    await page.evaluate((k) => window.__shell!.fixture.delayQueue({ kind: k as 'padOccupied', seconds: 140 }), kind);
    await expect(reason).toBeVisible();
    await expect(reason).toHaveText(new RegExp(`^${words}: up to 3\\smin more\\.$`));
  }
  // The estimate itself grew with it (three reasons of 140 s on a wait of 30 min), and nothing was rebuilt for it.
  await expect(wait).toContainText(/About 3[67] min/);
  expect((await hooks(page)).rebuilds).toBe(rebuilds);
  // Neutral ink: the warning colour marks a stale place only.
  expect(await reason.evaluate((e) => getComputedStyle(e).color)).not.toBe(await page.evaluate(() => getComputedStyle(document.querySelector('.sh-root')!).getPropertyValue('--warn')));
  expect(await card.getAttribute('data-stale')).toBe('false');
  await heroSettled(page);
  await shot(page, 'launch-queue-reason-1280');
  expect(await clipped(page)).toEqual([]);
  expect(await smallText(page)).toEqual([]);
  // The chip carries it too, away from the briefing.
  await press(page, 'Escape', 'deploy/pad');
  const chip = page.locator('[data-testid="request-chip"]');
  await expect(chip.locator('[data-testid="queue-reason"]')).toHaveText(/^A pad of this size was taken out of use: up to 3\smin more\.$/);
  await heroSettled(page);
  await shot(page, 'request-chip-reason-1280');
  expect(await clipped(page)).toEqual([]);
  // The queue moves up one place: the estimate is the planned one again and the reason is gone, card and chip.
  await page.evaluate(() => window.__shell!.fixture.advance(600));
  await expect(chip).toContainText('2nd in line');
  await expect(chip.locator('[data-testid="queue-reason"]')).toBeHidden();
  await press(page, 'Enter', 'deploy/briefing');
  await expect(card).toContainText('2nd in line');
  await expect(reason).toBeHidden();
  // A reason that adds no time states the cause alone; a kind of a newer wire is not passed off as a known one.
  await page.evaluate(() => window.__shell!.fixture.delayQueue({ kind: 'stayExtended', seconds: 0 }));
  await expect(reason).toHaveText('The craft on the pad has extended its stay.');
  await page.evaluate(() => window.__shell!.fixture.delayQueue({ kind: 'reroutedByWeather' as 'padOccupied', seconds: 60 }));
  await expect(reason).toHaveText('The wait has grown.');
  await expectNoErrors(page, pageLog);
});

test('over ticking stores the queue states a reason whenever its estimate slips back, and patches it in place', async ({ page, pageLog }) => {
  await openLab(page, '&queue=full');
  await toBriefing(page);
  await page.keyboard.press('Enter');
  await page.waitForFunction(() => window.__shell!.hooks().spawn === 'queued');
  const rebuilds = (await hooks(page)).rebuilds;
  // The live lobby lets a pad overstay now and then: within its first steps the entry carries a reason.
  await page.waitForFunction(() => (window.__shell!.fixture.stores.launchQueue.get() as { reason?: { kind: string } | null } | null)?.reason != null, undefined, { timeout: 60_000 });
  // The store and the card read in ONE look at the page: whatever kind the lobby stated, the card words that kind.
  const seen = await page.evaluate(async () => {
    const entry = (): { reason?: { kind: string; seconds: number } | null } | null => window.__shell!.fixture.stores.launchQueue.get() as { reason?: { kind: string; seconds: number } | null } | null;
    const line = (): HTMLElement | null => document.querySelector<HTMLElement>('[data-testid="launch-queue"] [data-testid="queue-reason"]');
    // The menu's text follows the stores at 10 Hz: wait until the card has caught up with the store.
    for (let i = 0; i < 60 && (line()?.hidden ?? true) && entry()?.reason != null; i++) await window.__test!.waitFrames(1);
    const r = entry()?.reason ?? null;
    return { kind: r?.kind ?? null, seconds: r?.seconds ?? null, text: line()?.textContent ?? '', hidden: line()?.hidden ?? true };
  });
  expect(seen.kind, 'the reason was still stated when the card was read').not.toBeNull();
  expect(Object.keys(KIND_WORDS)).toContain(seen.kind);
  expect(seen.seconds).toBeGreaterThan(0);
  expect(seen.hidden).toBe(false);
  expect(seen.text).toContain(KIND_WORDS[seen.kind as keyof typeof KIND_WORDS]);
  expect(seen.text).toMatch(/up to \d+\s(s|min) more\.$/);
  // When the estimate is the planned one again (the queue moved up) no reason stands on the card.
  await page.waitForFunction(() => (window.__shell!.fixture.stores.launchQueue.get() as { reason?: unknown } | null)?.reason == null, undefined, { timeout: 60_000 });
  await expect(page.locator('[data-testid="launch-queue"] [data-testid="queue-reason"]')).toBeHidden();
  expect((await hooks(page)).rebuilds).toBe(rebuilds);
  await expectNoErrors(page, pageLog);
});

test('My Ships states what was removed while the owner was away: when, why with the rule own numbers, newest first, a hostile name as text', async ({ page, pageLog }) => {
  await openLab(page, '&queue=free');
  await press(page, 'Enter', 'hub/play', 'launch');
  await press(page, 'KeyE', 'hub/hangar');
  await press(page, 'KeyE', 'hub/ships', 'ship-ship-1');
  const gone = page.locator('[data-testid="ships-removed"]');
  await expect(gone).toContainText('Ships you no longer have');
  // The fixture's list: newest first, whatever order the store states (the wire's is oldest first).
  const stored = await page.evaluate(() => window.__shell!.fixture.removedShips.get().map((r) => ({ id: r.craftId, at: r.removedWallMs, reason: r.reason })));
  expect(stored.length).toBeGreaterThanOrEqual(3);
  const order = await gone.locator('[data-focus^="gone-"]').evaluateAll((rows) => rows.map((r) => (r as HTMLElement).dataset['focus']!.slice('gone-'.length)));
  expect(order).toEqual([...stored].sort((a, b) => b.at - a.at).map((r) => r.id));
  // Each line: the name, the reason as a label, how long ago.
  const first = gone.locator('[data-focus^="gone-"]').first();
  await expect(first).toContainText(/ago|just now/);
  await expect(first.locator('small')).toHaveText('ended');
  // By key: past the ships and their actions down to the removed craft; each takes the focus and explains itself.
  const reach = async (id: string): Promise<void> => {
    for (let i = 0; i < 14 && (await hooks(page)).focus !== id; i++) await page.keyboard.press('ArrowDown');
    for (let i = 0; i < 14 && (await hooks(page)).focus !== id; i++) await page.keyboard.press('ArrowUp');
    await waitFocus(page, id);
  };
  const expired = stored.find((r) => r.reason === 'expired')!;
  await reach(`gone-${expired.id}`);
  const detail = page.locator('[data-testid="ship-detail"]');
  await expect(detail).toContainText('What became of it');
  // The rule's own number, from the document in force. It is nobody's now and still there: it can be boarded again.
  await expect(detail).toContainText(/You had not visited for 180\sdays/);
  await expect(detail).toContainText('board it, and it is yours again');
  await expect(page.locator('.sh-prompts')).toContainText('Board');
  await expect(page.locator('[data-focus="ship-resume"]')).toHaveAttribute('aria-disabled', 'false');
  await expect(page.locator('[data-focus="ship-resume"]')).toContainText('Board it again');
  await heroSettled(page);
  await shot(page, 'hub-ships-lapsed-1280');
  // A craft that is gone offers nothing but the way back: no Fly, Rename, Abandon or Map, and Enter does nothing.
  const rolled = stored.find((r) => r.reason === 'rolledBack')!;
  await reach(`gone-${rolled.id}`);
  await expect(page.locator('.sh-prompts')).not.toContainText('Fly');
  await expect(page.locator('.sh-prompts')).not.toContainText('Rename');
  await expect(page.locator('.sh-prompts')).not.toContainText('Abandon');
  await expect(page.locator('[data-focus="ship-resume"]')).toHaveAttribute('aria-disabled', 'true');
  await page.keyboard.press('Enter');
  await page.keyboard.press('Delete');
  await page.keyboard.press('KeyR');
  expect((await hooks(page)).state).toBe('hub/ships');
  expect((await hooks(page)).modal).toBeNull();
  // The rule, with the document's number; no clock is named as the one that ran out (review 2, N9).
  await expect(detail).toContainText(/A pad is a pilot's for 5\smin at most/);
  await expect(detail).not.toContainText('longest stay');
  await heroSettled(page);
  await shot(page, 'hub-ships-removed-1280');
  expect(await clipped(page)).toEqual([]);
  expect(await smallText(page)).toEqual([]);
  // Back on a ship that is still there, the detail is the ship's again.
  await reach('ship-ship-1');
  await expect(detail).toContainText('Why it is kept');
  // The news stands at the head of the screen too, whatever the window's height.
  await expect(page.locator('.sh-subtitle')).toContainText('3 you no longer have');
  await expect(page.locator('.sh-prompts')).toContainText('Fly');
  // A hostile name: markup, a right-to-left override and far too long. It is text, isolated and clipped.
  const rebuilds = (await hooks(page)).rebuilds;
  await page.evaluate(() => {
    const f = window.__shell!.fixture;
    const now = Date.now();
    f.removedShips.set([...f.removedShips.get(), { craftId: 'hostile', vesselId: 'hostile', name: `<img src=x onerror="window.__pwned=1">‮gnp.exe ${'W'.repeat(200)}`, vehicleId: f.removedShips.get()[0]!.vehicleId, reason: 'destroyed', removedWallMs: now - 30_000, boardable: false }]);
  });
  // A longer list is another screen: one rebuild, and the newest stands first.
  await page.waitForFunction(() => document.querySelector('[data-focus="gone-hostile"]') !== null);
  expect((await hooks(page)).rebuilds).toBe(rebuilds + 1);
  const hostile = page.locator('[data-focus="gone-hostile"]');
  expect(await gone.locator('[data-focus^="gone-"]').first().getAttribute('data-focus')).toBe('gone-hostile');
  await expect(hostile).toContainText('just now');
  expect(await page.evaluate(() => ({ img: document.querySelectorAll('.sh-root img').length, pwned: (window as unknown as { __pwned?: number }).__pwned ?? null }))).toEqual({ img: 0, pwned: null });
  const name = hostile.locator('bdi').first();
  expect((await name.innerText()).length).toBeLessThanOrEqual(33);
  expect(await name.evaluate((e) => getComputedStyle(e).unicodeBidi)).toBe('isolate');
  expect(await clipped(page)).toEqual([]);
  // Three seconds of ticking stores: the list is patched in place ("ago" moves on), never rebuilt.
  const settledRebuilds = (await hooks(page)).rebuilds;
  await page.evaluate(() => window.__test!.waitFrames(180));
  expect((await hooks(page)).rebuilds).toBe(settledRebuilds);
  // Nothing removed: the section is not there at all.
  await page.evaluate(() => window.__shell!.fixture.removedShips.set([]));
  await expect(gone).toHaveCount(0);
  await expectNoErrors(page, pageLog);
});

test('an online owner: My Ships and the rules say "kept while online" as the store does, and a date the store states is a time left', async ({ page, pageLog }) => {
  await openLab(page, '&queue=free');
  await press(page, 'Enter', 'hub/play', 'launch');
  await press(page, 'KeyE', 'hub/hangar');
  await press(page, 'KeyE', 'hub/ships', 'ship-ship-1');
  // The store's own view of an online owner's ships: no date, and its sentence.
  const stored = await page.evaluate(() => (window.__shell!.fixture.stores.ships.get() as unknown as { vesselId: string; sessionState: string; expiry: { atWallMs: number | null; rule: string; reasonText: string } }[]).map((s) => ({ id: s.vesselId, state: s.sessionState, at: s.expiry.atWallMs, text: s.expiry.reasonText })));
  expect(stored.filter((s) => s.state === 'idle').every((s) => s.at === null && s.text === 'Kept while its owner is online')).toBe(true);
  const row1 = page.locator('[data-focus="ship-ship-1"] .sh-row-right');
  await expect(row1).toContainText('Kept');
  await expect(row1.locator('small')).toHaveText('while you are online');
  await expect(page.locator('[data-focus="ship-ship-3"] .sh-row-right small')).toHaveText('while it is flown');
  const detail = page.locator('[data-testid="ship-detail"]');
  await expect(detail).toContainText('Kept while its owner is online.');
  await expect(detail).toContainText(/kept for 180\sdays after your last visit ends/);
  // What broke it while she was away, on the ship it broke and no other.
  const damage = page.locator('[data-testid="ship-damage"]');
  await expect(damage).toHaveText(/^It lost parts 26\sh ago: it collided with another craft, or a piece of one\.$/);
  await expect(page.locator('[data-focus="ship-ship-1"]')).toContainText('Damaged · Orbiting');
  await heroSettled(page);
  await shot(page, 'hub-ships-online-1280');
  // The store states a date (a ship kept by another owner's visits, in its last day): it is shown as a time left,
  // in the warning colour, patched in place.
  const rebuilds = (await hooks(page)).rebuilds;
  await page.evaluate(() => {
    const store = window.__shell!.fixture.stores.ships as unknown as { get(): { vesselId: string; expiry: object }[]; set(v: unknown): void };
    store.set(store.get().map((s) => (s.vesselId === 'ship-2' ? { ...s, expiry: { atWallMs: Date.now() + 20 * 3600_000, rule: 'pressureFloor', reasonText: 'Kept after its owner was last seen (shortened: the universe is nearly full)', protectedBy: null } } : s)));
  });
  const row2 = page.locator('[data-focus="ship-ship-2"] .sh-row-right');
  await expect(row2).toContainText(/20\sh/);
  await expect(row2.locator('small')).toHaveText('left · expires soon');
  const colours = await page.evaluate(() => {
    const warn = document.createElement('i');
    warn.className = 'sh-warn';
    document.querySelector('.sh-root')!.append(warn);
    const want = getComputedStyle(warn).color;
    warn.remove();
    return { want, got: getComputedStyle(document.querySelector('[data-focus="ship-ship-2"] .sh-row-right > span')!).color };
  });
  expect(colours.got).toBe(colours.want);
  expect((await hooks(page)).rebuilds).toBe(rebuilds);
  await press(page, 'ArrowDown', undefined, 'ship-ship-2');
  await expect(detail).toContainText('shortened: the universe is nearly full');
  await expect(damage).toBeHidden();
  await heroSettled(page);
  await shot(page, 'hub-ships-dated-1280');
  expect(await clipped(page)).toEqual([]);
  // The rules screen follows the store: nothing expires while online, and the time counts from the visit's end.
  await press(page, 'KeyE', 'hub/universe');
  await expect(page.locator('[data-testid="rules"]')).toContainText('Nothing expires while you are online');
  await expect(page.locator('[data-testid="rules"]')).toContainText(/180\sdays/);
  await waitState(page, 'hub/universe');
  await expectNoErrors(page, pageLog);
});

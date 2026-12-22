/**
 * THE MENU PATH of the game in real Chrome on the discrete GPU (app-integration-1): the page without `?scenario=`
 * is the gate, the title over the live scene, the hub and its screens, and a flight where the transit hands it
 * over (src/app/menu.ts over src/shell), on the page's local universe (a `LocalSession`).
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test tests/browser/app/menu.spec.ts --project=functional
 *
 * Screenshots: out/screens/app-integration-1/ (every one is looked at; docs/handoff/app-integration-1.md).
 */
import type { APIRequestContext, Page } from '@playwright/test';
import type { LoadingReport } from '../../../src/app/loading';
import { appUrl, assertDiscreteGpu, assertRealImage, expect, expectNoErrors, openPage, saveScreenshot, test } from '../harness';
import { gpuMadeSince, heroSettled, hooks, key, longFrameLine, mainThreadSince, recordGpuMade, settle, waitMain, waitState, watchMainThread } from './menuDriver';

test.setTimeout(12 * 60_000);

const BOOT_MS = 300_000;
const SHOTS = 'app-integration-1';

async function shoot(page: Page, name: string): Promise<void> {
  const shot = await saveScreenshot(page, SHOTS, name);
  assertRealImage(shot.stats, name);
}

/**
 * The query of the menu path. The menu's universe is the definitions' scenario whose start enters no craft; a
 * library that has none yet is opened on its mission scenario, by name (`&menuscenario=`), and the test says so.
 */
async function menuQuery(request: APIRequestContext): Promise<{ query: string; empty: boolean }> {
  const index = (await (await request.get(appUrl('/defs/index.json'))).json()) as { files: string[] };
  const ids = index.files.filter((f) => f.startsWith('scenarios/')).map((f) => f.replace(/^scenarios\//, '').replace(/\.json$/, ''));
  for (const id of ids.sort()) {
    const s = (await (await request.get(appUrl(`/defs/scenarios/${id}.json`))).json()) as { start: { kind: string } };
    if (s.start.kind === 'none') return { query: 'mute=1', empty: true };
  }
  console.log('the definitions have no scenario whose start enters no craft: the menu is opened on lunar-direct (its craft stands on the home pad)');
  return { query: 'mute=1&menuscenario=lunar-direct', empty: false };
}

const state = async (page: Page): Promise<{ activeVesselId: string | null; vessels: { id: string; name: string }[] }> =>
  page.evaluate(() => {
    const s = window.__test!.state()!;
    return { activeVesselId: s.activeVesselId, vessels: s.vessels.map((v) => ({ id: v.id, name: v.name })) };
  });

test('by keyboard from the title to the pad: craft, pad, briefing, the transit, the hand-over; the flight menu; leaving; the ship is in My Ships and is resumed', async ({ page, pageLog, request }) => {
  const { query, empty } = await menuQuery(request);
  // What the renderer makes, and when (menuDriver.ts `recordGpuMade`): every shader module and pipeline by its label.
  await recordGpuMade(page);
  await openPage(page, `/?${query}`, { timeoutMs: BOOT_MS });
  await assertDiscreteGpu(page);
  const atTitle = await gpuMadeSince(page, Number.POSITIVE_INFINITY);
  const before = await state(page);
  console.log(`before the launch: seated in ${before.activeVesselId}, ${before.vessels.length} vessel(s); the universe is ${empty ? 'empty' : 'the mission scenario with its craft on the home pad'}`);

  // Title, hub, Launch, the craft, the pad, the briefing, commit.
  // THE TITLE'S KEY ONLY SHOWS THE HUB (request app-integration-21): what the hub's first screen asks of the app
  // (the craft's analysis with its reach ladder: 238 to 269 ms in the key's own task when it was made there) is
  // made a piece a frame behind the title, so the key's task is short.
  await watchMainThread(page);
  await key(page, 'Enter', 'hub/play');
  const atHub = await mainThreadSince(page);
  console.log(`  the title's key: tasks of 50 ms or more: ${atHub.tasks.map((x) => `${x.ms.toFixed(0)} ms`).join(', ') || 'none'}${atHub.longFrames.map((f) => `; long frame of ${longFrameLine(f)}`).join('')}`);
  expect.soft(atHub.tasks.map((x) => Math.round(x.ms)), "no task of 50 ms or more at the title's key").toEqual([]);
  await key(page, 'Enter', 'deploy/vehicle');
  await heroSettled(page);
  // The turntable has its craft on the empty universe: the display craft on a pad of the home site, which the
  // universe does not hold (no vessel in the session's snapshot, nobody seated). (Its picture is taken below,
  // after the frame intervals of the way here are read: a screenshot holds the page's frames for its own time.)
  // A SHADER MODULE OR A SYNCHRONOUS PIPELINE MADE HERE IS A COMPILE AT A FIRST USE: the display stands still for
  // it with no script to show (runs m2, m3: 8.6 to 11.1 s at 2560 x 1440, the ocean's four when the sea was first
  // seen from low down; request app-integration-25, answered by the ocean at 3ae41f96: every pipeline of the
  // ocean is made ahead from its start). Nothing may be made on the way to the first craft. (A synchronous call
  // for a pipeline the asynchronous creation has already made is answered from the device's cache and is listed
  // here all the same: the line is that the display does not stand still, which the frame intervals say below.)
  const sinceTitle = await gpuMadeSince(page, atTitle.now);
  console.log(`  made by the renderer between the title's key and the turntable's craft in view: ${sinceTitle.lines.length === 0 ? 'nothing (no shader module, no pipeline)' : sinceTitle.lines.join('; ')}`);
  expect.soft(sinceTitle.lines.filter((l) => l.startsWith('ShaderModule ')), 'no shader module is made on the way to the first craft').toEqual([]);
  const toCraft = await mainThreadSince(page);
  const stalls = toCraft.intervals.filter((ms) => ms >= 250);
  console.log(`  from the title's key to the turntable's craft in view: ${toCraft.intervals.length} frames, ${toCraft.intervals.filter((ms) => ms >= 33).length} of 33 ms or more, the longest ${Math.max(0, ...toCraft.intervals).toFixed(1)} ms${toCraft.longFrames.map((f) => `; long frame of ${longFrameLine(f)}`).join('')}`);
  expect.soft(stalls.map((ms) => Math.round(ms)), 'the display does not stand still for a quarter of a second or more on the way to the first craft').toEqual([]);
  await shoot(page, 'deploy-vehicle');
  const onTurntable = await hooks(page);
  console.log(`  the turntable: hero ${onTurntable.hero.subject}, display craft ${onTurntable.display ? `${onTurntable.display.vehicleId} on ${onTurntable.display.padId}` : 'none'}`);
  if (empty) {
    expect(onTurntable.hero.subject, 'the turntable is the hero of "Choose a craft"').toBe('turntable');
    // (On a pad of its own class, request app-integration-42: the Pathfinder on a light pad, not the home pad's heavy mount.)
    const classes = onTurntable.display as unknown as { craftClass: string | null; padClass: string | null } | null;
    expect(classes?.padClass, 'the display craft stands on a pad of its own class').toBe(classes?.craftClass);
    expect((await state(page)).vessels, 'the display craft is not a craft of the universe').toEqual([]);
  }
  await key(page, 'Enter', 'deploy/pad');
  await heroSettled(page);
  await shoot(page, 'deploy-pad');
  const atPad = await key(page, 'Enter', 'deploy/briefing');
  await heroSettled(page);
  await shoot(page, 'deploy-briefing');
  expect(atPad.context).toBe('menu');
  // From here every frame's main-thread breakdown is kept: the transit may not stall (ARCHITECTURE 23), and a
  // frame that does is named below by what it was made of.
  // (Tasks of 50 ms or more whoever runs them, and the long frames with the scripts that ran in them: menuDriver.ts.)
  await watchMainThread(page);
  await page.keyboard.press('Enter');
  await waitMain(page, 'transit', 30_000);
  expect((await hooks(page)).context, 'the transit has its own key table').toBe('transit');
  // The transit: about ten seconds, with a holding drift while a gate is open; then the flight's rigs have the view.
  await page.waitForFunction(() => ((window.__menu!.hooks() as { transit: { u: number } | null }).transit?.u ?? 1) > 0.35, undefined, { polling: 50, timeout: 60_000 });
  await waitMain(page, 'flight', 180_000);
  const flight = await hooks(page);
  const t = flight.lastTransit!;
  const slowest = await page.evaluate(() => window.__app!.cpuSlowest().slice(0, 3));
  for (const f of slowest) {
    const parts = (o: Record<string, number>, min: number): string => Object.entries(o).filter(([, v]) => v >= min).sort((a, b) => b[1] - a[1]).slice(0, 6).map(([k, v]) => `${k} ${v.toFixed(1)}`).join(', ');
    console.log(`  slow frame ${f.frame}: ${f.total.toFixed(1)} ms on the main thread; stages ${parts(f.stages, 0.5)}; hooks ${parts(f.hooks, 0.5)}; ${f.note}`);
  }
  const worst = Math.max(...t.frameMs);
  const long = t.frameMs.map((ms, i) => ({ i, ms })).filter((f) => f.ms >= 33);
  let at = 0;
  const longAt = long.map((f) => `frame ${f.i} of ${t.frameMs.length} (${(t.frameMs.slice(0, f.i).reduce((a, b) => a + b, 0) / 1000).toFixed(2)} s into the transit): ${f.ms.toFixed(1)} ms`);
  for (const ms of t.frameMs) at += ms;
  const since = await mainThreadSince(page);
  const tasks = since.tasks;
  // WHICH TASK, WHOSE: the frames of 50 ms or more since the launch key, each with what ran in it.
  for (const f of since.longFrames) console.log(`  long frame of ${longFrameLine(f)}`);
  console.log(`  after a frame function, in its own task (promise continuations): ${since.afterFrame.map((a) => `frame ${a.frame} ${a.ms.toFixed(1)} ms`).join(', ') || 'nothing of 1 ms or more'}; of the launch's answer, the shell's continuation: ${since.spawnAnswerMs === null ? 'not measured' : `${since.spawnAnswerMs.toFixed(1)} ms`}`);
  console.log(`  the transit took ${(at / 1000).toFixed(2)} s; display intervals of 33 ms or more: ${longAt.join('; ') || 'none'}`);
  console.log(`  main-thread tasks of 50 ms or more since the launch key: ${tasks.map((x) => `${x.ms.toFixed(0)} ms at ${(x.at / 1000).toFixed(2)} s`).join('; ') || 'none'}`);
  const over = t.steps.filter((s, i) => s > t.bounds[i]! * 1.05 + 0.5).length;
  console.log(`transit to ${t.site}/${t.pad}: ${t.steps.length} frames, the worst ${worst.toFixed(1)} ms, ${t.frameMs.filter((x) => x >= 33).length} of 33 ms or more; ${over} steps over the path's bound; exposure at the hand-over EV ${t.handOverEv.toFixed(2)} for a meter of ${t.handOverTarget.toFixed(2)}`);
  expect(over, "the camera's steps stay on the path").toBe(0);
  expect(flight.owns, 'the flight has the view').toBe(false);
  expect(flight.context).toBe('flight');
  expect(flight.flown, 'the shell named the craft that is flown').not.toBeNull();
  const seated = await state(page);
  expect(seated.activeVesselId, 'the pilot sits in the craft the launch seated').toBe(flight.flown);
  expect(await page.evaluate(() => window.__app!.hudVisible()), 'the HUD comes with the flight').toBe(true);
  await page.waitForFunction(() => !window.__app!.viewBlending(), undefined, { timeout: 20_000 });
  await settle(page, 90);
  expect(await page.evaluate(() => window.__app!.viewMode())).toBe('chase');
  await shoot(page, 'flight-handover');
  // The graphics profile that was started before the title is the one in force in flight (read back).
  const g = await page.evaluate(() => window.__graphics!());
  console.log(`graphics in flight: preset ${g.state?.preset}, cap ${g.applied?.pixelCap} MP, render scale ${g.governor.renderScale.toFixed(3)}`);
  expect(g.applied).not.toBeNull();

  // Esc: the flight menu over the live flight (nothing pauses); "Leave the flight".
  const ut0 = await page.evaluate(() => window.__test!.state()!.ut);
  let h = await key(page, 'Escape', 'flightMenu');
  expect(h.context).toBe('menu');
  await settle(page, 30);
  expect(await page.evaluate(() => window.__test!.state()!.ut), 'the clock runs under the flight menu').toBeGreaterThan(ut0);
  await shoot(page, 'flight-menu');
  for (let i = 0; i < 8 && h.focus !== 'fm-leave'; i++) h = await key(page, 'ArrowDown');
  expect(h.focus).toBe('fm-leave');
  await page.keyboard.press('Enter');
  await waitMain(page, 'hub', 60_000).catch(async () => Promise.reject(new Error(`the leave did not come back to the hub: ${JSON.stringify(await hooks(page))}`)));
  await heroSettled(page);
  const left = await state(page);
  console.log(`after the leave: seated in ${left.activeVesselId}; vessels ${left.vessels.map((v) => v.name).join(', ')}`);
  expect(left.activeVesselId, 'the seat is left').toBeNull();
  expect(await page.evaluate(() => window.__app!.hudVisible())).toBe(false);
  await shoot(page, 'after-leave-hub');

  // The craft never left its pad: it is not one of the account's ships, as the flight menu said ("<name> goes back to
  // the hangar and the pad is released. Nothing is lost, and nothing is added to My Ships.": src/shell/leaveOutcome.ts,
  // request app-integration-43) - and so it is whether it was flown or not, until it has cleared its pad.
  const ships = (await page.evaluate(() => window.__test!.stores!()))!.ships;
  console.log(`My Ships: ${ships.map((s) => `${s.name} (${s.vesselId}, ${s.situation}, ${s.sessionState})`).join('; ') || 'none'}`);
  expect(ships.map((s) => s.vesselId)).not.toContain(flight.flown);
  await expectNoErrors(page, pageLog);
});

/** The keys from the title to a flight on a pad (the flow of the test above, without its pictures); the craft that is flown. */
async function toThePad(page: Page): Promise<string> {
  await key(page, 'Enter', 'hub/play');
  await key(page, 'Enter', 'deploy/vehicle');
  await key(page, 'Enter', 'deploy/pad');
  await key(page, 'Enter', 'deploy/briefing');
  await page.keyboard.press('Enter');
  await waitMain(page, 'flight', 240_000);
  await page.waitForFunction(() => !window.__app!.viewBlending(), undefined, { timeout: 20_000 });
  const flown = (await hooks(page)).flown;
  expect(flown).not.toBeNull();
  return flown!;
}

/** Esc, "Leave the flight": back at the hub with the seat left. What the flight menu said of the leave (its sentences of the craft) is returned. */
async function leaveTheFlight(page: Page): Promise<string> {
  let h = await key(page, 'Escape', 'flightMenu');
  for (let i = 0; i < 8 && h.focus !== 'fm-leave'; i++) h = await key(page, 'ArrowDown');
  expect(h.focus).toBe('fm-leave');
  const said = await page.evaluate(() => (document.body.innerText.replace(/\s+/g, ' ').match(/[^.]*(?:hangar|Practice keeps|stays where it is|flies on|unattended)[^.]*\.(?:[^.]*My Ships[^.]*\.)?/g) ?? []).join(' '));
  await page.keyboard.press('Enter');
  await waitMain(page, 'hub', 60_000);
  await heroSettled(page);
  return said;
}

/** From the hub: the craft, the pad, the briefing, the launch, control on the pad; the craft that is flown. */
async function launchFromHub(page: Page): Promise<string> {
  await key(page, 'Enter', 'deploy/vehicle');
  await heroSettled(page);
  await key(page, 'Enter', 'deploy/pad');
  await heroSettled(page);
  await key(page, 'Enter', 'deploy/briefing');
  await heroSettled(page);
  await page.keyboard.press('Enter');
  await waitMain(page, 'flight', 240_000);
  await page.waitForFunction(() => !window.__app!.viewBlending(), undefined, { timeout: 20_000 });
  const flown = (await hooks(page)).flown;
  expect(flown).not.toBeNull();
  return flown!;
}

/** The pads store's row that names the craft (reserved or occupied); null when it stands on no pad. */
const padOfCraft = (page: Page, vesselId: string): Promise<{ siteId: string; padId: string; state: string } | null> =>
  page.evaluate((id) => (window.__test!.stores!()?.pads ?? []).find((p) => p.vesselId === id && p.state !== 'free') ?? null, vesselId);

/*
 * THE LEAVE RULE ON THE MENU PATH (request app-integration-43, the lead's rulings (a) and (b) of 2026-12-08: one rule in
 * every universe, the line the pad's CLEARANCE - above the rules' `pads.clearAltitude` over the pad's point and more than
 * `pads.clearDistance` from it): a craft that has not cleared its pad goes back to the hangar when its pilot leaves it,
 * flown or not; one that has cleared it is kept, and My Ships resumes it.
 */
test('leave and resume a parked ship: a craft flown on its pad and left goes back to the hangar; one that has cleared its pad is in My Ships, Enter resumes it, the view flies to it and the flight has it again', async ({ page, pageLog, request }) => {
  const { query } = await menuQuery(request);
  await openPage(page, `/?${query}`, { timeoutMs: BOOT_MS });
  await assertDiscreteGpu(page);
  // (b) THE CRAFT FLOWN ON ITS PAD: the throttle lever moved and closed again (a live input; nothing ignites before the
  // first stage), then Leave: it has not cleared its pad, so it goes back to the hangar and the pad is free.
  const onPad = await toThePad(page);
  const padBefore = await padOfCraft(page, onPad);
  await page.keyboard.down('ShiftLeft');
  await page.waitForFunction(() => window.__app!.lever() > 0.05, undefined, { polling: 50, timeout: 10_000 });
  await page.keyboard.up('ShiftLeft');
  await page.keyboard.press('KeyX');
  const saidOnPad = await leaveTheFlight(page);
  const shipsAfter = (await page.evaluate(() => window.__test!.stores!()))!.ships;
  const padAfter = padBefore ? await page.evaluate((p) => (window.__test!.stores!()?.pads ?? []).find((r) => r.siteId === p.siteId && r.padId === p.padId) ?? null, padBefore) : null;
  console.log(`the leave rule: flown on ${padBefore ? `${padBefore.siteId}/${padBefore.padId}` : '(no pad)'} and left; the flight menu said: "${saidOnPad}"; My Ships ${JSON.stringify(shipsAfter.map((s) => s.vesselId))}; the pad ${JSON.stringify(padAfter)}`);
  expect(saidOnPad, 'the flight menu says the craft goes back to the hangar').toMatch(/goes back to the hangar and the pad is released/);
  expect(shipsAfter.map((s) => s.vesselId), 'a craft that has not cleared its pad is not kept, flown or not').not.toContain(onPad);
  expect(padAfter?.state, 'its pad is free at once').toBe('free');
  await shoot(page, 'leave-rule-1-hub-after-the-leave-on-the-pad');

  // (a) A CRAFT THAT HAS CLEARED ITS PAD: full throttle and the first stage, flown until the pads store names it on no
  // pad any more (the clearance: some tens of seconds of the first stage), then Leave: kept, in My Ships, resumed.
  const flown = await launchFromHub(page);
  await page.keyboard.down('ShiftLeft');
  await page.waitForFunction(() => window.__app!.lever() > 0.99, undefined, { polling: 50, timeout: 15_000 });
  await page.keyboard.up('ShiftLeft');
  await page.keyboard.press('Space');
  await page
    .waitForFunction((id) => !(window.__test!.stores!()?.pads ?? []).some((p) => p.vesselId === id && p.state !== 'free'), flown, { polling: 250, timeout: 240_000 })
    .catch(async () => Promise.reject(new Error(`the craft did not clear its pad: ${JSON.stringify(await padOfCraft(page, flown))}, altitude ${await page.evaluate(() => window.__test!.state()!.readouts.altitudeAsl)} m`)));
  const cleared = await page.evaluate(() => ({ altitude: window.__test!.state()!.readouts.altitudeAsl, met: window.__test!.state()!.readouts.met }));
  console.log(`the leave rule: ${flown} cleared its pad at ${cleared.altitude.toFixed(0)} m, ${cleared.met.toFixed(1)} s after launch`);
  await shoot(page, 'leave-rule-2-cleared');
  const saidCleared = await leaveTheFlight(page);
  console.log(`the leave rule: the flight menu said of the cleared craft: "${saidCleared}"`);
  expect(saidCleared, 'a cleared craft is not sent back to the hangar').not.toMatch(/goes back to the hangar/);
  let h = await key(page, 'KeyE');
  h = await key(page, 'KeyE', 'hub/ships');
  for (let i = 0; i < 6 && h.focus !== `ship-${flown}`; i++) h = await key(page, 'ArrowDown');
  expect(h.focus, 'the ship that was flown is in the list').toBe(`ship-${flown}`);
  await heroSettled(page);
  await shoot(page, 'my-ships');
  // The shell offers a resume only while its lobby's link is 'online' (src/shell/shell.ts `linkUp`); the page's
  // lobby is the local universe, whose link is 'local' (request shell-menu-10).
  expect((await page.locator('[data-testid="ship-detail"]').textContent()) ?? '', 'My Ships offers the resume on the local universe (request shell-menu-10)').not.toMatch(/cannot be reached/i);
  await page.keyboard.press('Enter');
  await waitMain(page, 'flight', 120_000).catch(async () => Promise.reject(new Error(`the resume did not reach the flight: ${JSON.stringify(await hooks(page))}`)));
  expect((await state(page)).activeVesselId, 'the pilot sits in the resumed ship').toBe(flown);
  expect(await page.evaluate(() => window.__app!.hudVisible())).toBe(true);
  await settle(page, 240);
  await shoot(page, 'flight-resumed');
  await expectNoErrors(page, pageLog);
});

test("by mouse through Practice with every server but the page's own files refused: the title, the hub, the craft, the pad, the briefing, the launch, control on the pad", async ({ page, pageLog, request }) => {
  const { query, empty } = await menuQuery(request);
  // PRACTICE NEEDS NO SERVER: the page's universe is its own. Every request that is not for the page's own
  // origin, and the endpoint document itself (the one address a client would find a universe through), is
  // refused here and counted: the page must reach the pad without asking for any of them.
  const origin = new URL(appUrl('/')).origin;
  const refused: string[] = [];
  await page.route(
    (url) => url.origin !== origin || url.pathname === '/endpoints.json',
    (route) => {
      refused.push(route.request().url());
      return route.abort();
    },
  );
  await openPage(page, `/?${query}`, { timeoutMs: BOOT_MS });
  await assertDiscreteGpu(page);

  /** A real pointer click in the middle of the control the menu names (`data-focus`, or the title's plate), then the state it must lead to. */
  const click = async (selector: string, expectState?: string): Promise<void> => {
    const target = page.locator(`[data-shell] ${selector}`).first();
    await target.waitFor({ state: 'visible', timeout: 30_000 });
    const box = await target.boundingBox();
    if (!box) throw new Error(`the menu has no box for ${selector} at ${(await hooks(page)).state}`);
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2, { steps: 4 });
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    if (expectState) await waitState(page, expectState, 30_000).catch(async () => Promise.reject(new Error(`after the click on ${selector} the menu is at ${(await hooks(page)).state}, not at ${expectState}; the controls on the page: ${await page.evaluate(() => [...document.querySelectorAll<HTMLElement>('[data-shell] [data-focus]')].map((e) => e.dataset['focus']).join(', '))}`)));
    await settle(page, 6);
    const h = await hooks(page);
    console.log(`  click ${selector} -> ${h.state}, focus ${h.focus}, practice ${h.practice}, spawn ${h.spawn}`);
  };

  await click('[data-testid="begin"]', 'hub/play');
  await click('[data-focus="practice"]', 'deploy/vehicle');
  expect((await hooks(page)).practice, 'the deploy flow is Practice').toBe(true);
  await heroSettled(page);
  await click('[data-focus="vehicle-go"]', 'deploy/pad');
  await heroSettled(page);
  await click('[data-focus="to-briefing"]', 'deploy/briefing');
  await heroSettled(page);
  await shoot(page, 'practice-briefing');
  await click('[data-focus="launch-commit"]');
  await waitMain(page, 'transit', 30_000);
  await waitMain(page, 'flight', 180_000);
  const flight = await hooks(page);
  expect(flight.owns, 'the flight has the view').toBe(false);
  expect(flight.flown, 'the shell named the craft that is flown').not.toBeNull();
  expect((await state(page)).activeVesselId, 'the pilot sits in the craft the launch seated').toBe(flight.flown);
  if (empty) expect(flight.lastTransit?.pad, 'the launch went to the home pad').toBe(flight.homePad);
  await page.waitForFunction(() => !window.__app!.viewBlending(), undefined, { timeout: 20_000 });
  await settle(page, 90);
  expect(await page.evaluate(() => window.__app!.hudVisible()), 'the HUD comes with the flight').toBe(true);
  // Control on the pad: the throttle lever answers the pilot's own key.
  await page.keyboard.press('KeyZ');
  await page.waitForFunction(() => window.__app!.lever() === 1, undefined, { timeout: 10_000 });
  await page.keyboard.press('KeyX');
  await page.waitForFunction(() => window.__app!.lever() === 0, undefined, { timeout: 10_000 });
  await shoot(page, 'practice-flight');
  console.log(`requests refused (another origin, or the endpoint document): ${refused.length}${refused.length > 0 ? `: ${[...new Set(refused)].slice(0, 6).join(', ')}` : ''}`);
  expect(refused, 'Practice asked for nothing outside its own page').toEqual([]);
  await expectNoErrors(page, pageLog);
});

test('the menu path: the boot reports its steps, the title stands over the live planet, a key opens the hub, every tab has its screen', async ({ page, pageLog, request }) => {
  const { query } = await menuQuery(request);
  const t0 = Date.now();
  await openPage(page, `/?${query}`, { timeoutMs: BOOT_MS });
  const bootS = (Date.now() - t0) / 1000;
  await assertDiscreteGpu(page);
  expect(await page.evaluate(() => document.documentElement.dataset['path'])).toBe('menu');
  // No loading screen and no boot screen: the shell's title has the page.
  expect(await page.locator('#boot-splash').count()).toBe(0);
  expect(await page.locator('[data-app-loading]').count()).toBe(0);
  const boot = (await page.evaluate(() => window.__boot!())) as LoadingReport;
  console.log(`menu boot: ${bootS.toFixed(1)} s to ready; steps: ${boot.steps.map((s) => `${s.id} ${((s.startMs ?? 0) / 1000).toFixed(1)}->${((s.endMs ?? 0) / 1000).toFixed(1)} s${s.total !== null ? ` ${s.done}/${s.total}` : ''}`).join('; ')}`);
  expect(boot.active, 'the boot is over').toBe(false);
  for (const s of boot.steps) expect(s.state, `boot step ${s.id}`).toBe('done');
  // What still loads behind the title's key (the key is offered on the menu's data: request app-integration-26,
  // item 4), and what did when it was offered; the home bodies' heights wait for nobody.
  console.log(`behind the title: still arriving when Play was offered: ${boot.reveal?.busy.join(', ') || 'nothing'}; now: ${(await page.evaluate(() => window.__app!.arriving())).join(', ') || 'nothing'}`);
  let h = await hooks(page);
  expect(h.main).toBe('title');
  expect(h.opening, 'the opening move is over').toBe('done');
  expect(h.owns).toBe(true);
  expect(h.context).toBe('menu');
  await expect(page.locator('[data-testid="begin"]')).toBeVisible();
  expect(await page.evaluate(() => window.__test!.sessionKind!())).toBe('local');
  expect((await page.evaluate(() => window.__test!.stores!()))?.link.state).toBe('local');
  // The graphics profile of this adapter was started before the title and is the one the renderer has in force
  // (a clean profile: nothing stored, so the starting preset of the adapter's class, and a calibration is due).
  const g = await page.evaluate(() => window.__graphics!());
  console.log(`graphics at the title: ${JSON.stringify({ state: g.state, pixelCap: g.applied?.pixelCap, governor: g.governor })}`);
  expect(g.started, 'the page started a graphics profile').toBe(true);
  expect(g.applied, 'a profile is in force in the renderer').not.toBeNull();
  expect(g.state!.origin).toBe('seed');
  expect(g.state!.calibrationDue).toBe('firstRun');
  expect(g.state!.stale).toContain('notCalibrated');
  await heroSettled(page);
  await shoot(page, 'menu-title');

  // Any key: the hub, on Play.
  await page.keyboard.press('Enter');
  await waitMain(page, 'hub');
  await heroSettled(page);
  h = await hooks(page);
  console.log(`hub: state ${h.state}, focus ${h.focus}`);
  await shoot(page, 'menu-hub-play');

  // E steps through the tabs; each has its screen.
  const seen: string[] = [h.state];
  for (let i = 0; i < 8; i++) {
    await page.keyboard.press('KeyE');
    await settle(page, 10);
    await heroSettled(page);
    const s = (await hooks(page)).state;
    if (seen.includes(s)) break;
    seen.push(s);
    await shoot(page, `menu-${s.replace(/[^a-z0-9]+/gi, '-').toLowerCase()}`);
  }
  console.log(`tabs: ${seen.join(', ')}`);
  expect(seen.length, 'the hub has its six tabs').toBeGreaterThanOrEqual(6);
  await expectNoErrors(page, pageLog);
});

/**
 * Somebody who only looks, and is new here: NORA at a desk and WREN with a phone in the hands fly the camera about the pads, where the
 * picture goes where the hands say and never into the ground; NORA goes to see her ship in orbit, and is then back in it.
 *
 *   npm run e2e:multiplayer -- lookAround.spec     (pictures: out/screens/multiplayer)
 */
import { devices, type Page } from '@playwright/test';
import { v3, type Vec3 } from '../../../src/core/math/vec3';
import { key, settle, waitMain } from '../app/menuDriver';
import { Fingers } from '../fingers';
import { expect, saveScreenshot } from '../harness';
import { arrive, choosesCallsign, flight, fliesShip, leave, openShips, ops, press, SHOTS, test } from './players';

const SCREEN = { width: 390, height: 844 };
const PHONE = { userAgent: devices['iPhone 14 Pro'].userAgent, viewport: SCREEN, screen: SCREEN, deviceScaleFactor: 2, isMobile: true, hasTouch: true };

interface Eye {
  /** Where it is and where it looks, in the axes of the ground, m. */
  p: Vec3;
  ahead: Vec3;
  /** To the middle of the ship, m; Infinity: it is not in the picture. */
  toShip: number;
  /** What is flown; null: nothing, the camera is nobody's. */
  mine: string | null;
}
const eyeOf = (page: Page, ship = ''): Promise<Eye> =>
  page.evaluate((id) => {
    const [s, c] = [window.__test!.state()!, window.__test!.camera()!];
    const turned = ({ x, y, z, w }: { x: number; y: number; z: number; w: number }, v: Vec3): Vec3 => {
      const [a, b, d] = [2 * (y * v.z - z * v.y), 2 * (z * v.x - x * v.z), 2 * (x * v.y - y * v.x)];
      return { x: v.x + w * a + y * d - z * b, y: v.y + w * b + z * a - x * d, z: v.z + w * d + x * b - y * a };
    };
    const from = (o: Vec3): Vec3 => ({ x: c.positionRoot.x - o.x, y: c.positionRoot.y - o.y, z: c.positionRoot.z - o.z });
    const body = s.bodies.find((b) => b.id === s.frame.origin.bodyId)!;
    const q = body.qFixedToRoot;
    const onGround = (v: Vec3): Vec3 => turned({ x: -q.x, y: -q.y, z: -q.z, w: q.w }, v);
    const v = s.vessels.find((o) => o.id === id);
    const off = v && from(v.rRoot);
    return { p: onGround(from(body.rRoot)), ahead: onGround(turned(c.qViewToRoot, { x: 0, y: 0, z: -1 })), toShip: off ? Math.hypot(off.x, off.y, off.z) : Infinity, mine: s.activeVesselId };
  }, ship);

/** Once it stands still, over ground that is there. */
async function stands(page: Page): Promise<Eye> {
  let was = await eyeOf(page);
  await expect.poll(async () => {
    await settle(page, 15);
    const now = await eyeOf(page);
    const went = v3.dist(now.p, was.p);
    was = now;
    return went;
  }, { timeout: 60_000, message: 'the camera comes to rest' }).toBeLessThan(0.01);
  return was;
}
const turnOf = (a: Eye, b: Eye): { right: number; up: number } => {
  const up = v3.normalize(a.p);
  return { right: v3.dot(b.ahead, v3.normalize(v3.cross(a.ahead, up))), up: v3.dot(b.ahead, up) - v3.dot(a.ahead, up) };
};
/** Who the page is, as it keeps it: the list of pilots has only the others. */
const accountOf = (page: Page): Promise<string> =>
  page.evaluate(
    () =>
      new Promise<string>((done, no) => {
        const db = indexedDB.open('fto-identity');
        db.onerror = () => no(db.error);
        db.onsuccess = () => {
          const kept = db.result.transaction('identity').objectStore('identity').get('device');
          kept.onerror = () => no(kept.error);
          kept.onsuccess = () => {
            db.result.close();
            done((kept.result as { account: { accountId: string } }).account.accountId);
          };
        };
      }),
  );
/** What is read there of the height over the ground, m. */
const height = async (page: Page, reads: string): Promise<number> => {
  // (The word stands before the number, and on a phone under it.)
  const text = await page.getByTestId(reads).innerText();
  const [, n, unit] = /Height\s+([\d.,\s]*\d)\s*(k?m)\b/i.exec(text) ?? /([\d.,\s]*\d)\s*(k?m)\s+Height/i.exec(text) ?? [];
  return n === undefined ? NaN : Number(n.replace(/[\s,]/g, '')) * (unit === 'km' ? 1000 : 1);
};

/** Eyes over the pad: the hands send the camera ahead, turn it and bring it down. `hands`: by what. */
async function flies(page: Page, reads: string, hands: { ahead(ms: number): Promise<void>; look(right: number, down: number): Promise<void>; down(ms: number): Promise<void> }): Promise<void> {
  const began = await stands(page);
  expect(began.mine, 'nobody is anywhere for it').toBeNull();
  await hands.ahead(1500);
  const there = await stands(page);
  const way = v3.sub(there.p, began.p);
  expect(v3.len(way)).toBeGreaterThan(5);
  // (Down along the look the ground is in the way at some time: it goes on over it.)
  expect(v3.dot(v3.normalize(way), began.ahead)).toBeGreaterThan(0.7);

  await hands.look(1, 0);
  const aside = await stands(page);
  expect(turnOf(there, aside).right).toBeGreaterThan(0.1);
  await hands.look(0, -1);
  const raised = await stands(page);
  expect(Math.abs(turnOf(aside, raised).up)).toBeGreaterThan(0.05);

  let lowest = Infinity;
  const falls = hands.down(8000);
  for (let over = false; !over; ) {
    over = await Promise.race([falls.then(() => true), page.waitForTimeout(150).then(() => false)]);
    lowest = Math.min(lowest, await height(page, reads));
  }
  await stands(page);
  // At the height of eyes, and never nearer to the ground.
  expect(lowest).toBeGreaterThan(1);
  expect(await height(page, reads)).toBeLessThan(3);
}

test('NORA looks around by mouse and keys, sees her ship in orbit from beside it, and is back in it', async ({ browser }) => {
  if (!process.env['STACK_URL']) throw new Error('This needs the local stack: npm run e2e:multiplayer');
  const p = await arrive(browser, 'NORA', { viewport: { width: 1280, height: 720 } });
  const { page } = p;
  await press(page, 'look-around');
  await choosesCallsign(p);
  await waitMain(page, 'flight', 120_000);
  const held = async (code: string, ms: number): Promise<void> => {
    await page.keyboard.down(code);
    await page.waitForTimeout(ms);
    await page.keyboard.up(code);
  };
  await flies(page, 'place-reads', {
    ahead: (ms) => held('KeyW', ms),
    down: (ms) => held('KeyC', ms),
    look: async (right, down) => {
      await page.mouse.move(640, 360);
      await page.mouse.down();
      await page.mouse.move(640 + 200 * right, 360 + 150 * down, { steps: 12 });
      await page.mouse.up();
    },
  });
  await saveScreenshot(page, SHOTS, 'look-desk-ground');
  await key(page, 'Escape', 'flightMenu');
  await expect(page.locator('#ui-root')).toContainText('You are only looking on');
  await leave(p);

  const orbit = { bodyId: 'earth', periapsisAltitude: 400_000, apoapsisAltitude: 400_000, inclinationDeg: 28.5, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg: 40 };
  const { made } = await ops<{ made: { vesselId: string }[] }>('/ops/seed', { seeds: [{ form: 'vehicles', orbit, crafts: [{ vehicleId: 'solstice-kestrel', stagesAlreadyFired: 4, ownerId: await accountOf(page), name: 'Curlew' }] }] });
  const ship = made[0]!.vesselId;
  await openShips(p);
  const row = page.locator(`[data-focus="ship-${ship}"]`);
  await row.waitFor({ timeout: 60_000 });
  // (A click on the one that is chosen flies it.)
  if (!(await row.evaluate((e) => e.classList.contains('is-selected')))) await press(page, `ship-${ship}`);
  await press(page, 'ship-track');
  await waitMain(page, 'flight', 120_000);
  await expect.poll(async () => (await eyeOf(page, ship)).toShip, { timeout: 60_000, message: 'the camera is beside the ship' }).toBeLessThan(200);
  // It goes along with it, seven kilometres a second.
  await page.waitForTimeout(3000);
  const beside = await eyeOf(page, ship);
  expect(beside.toShip).toBeLessThan(200);
  expect(beside.mine).toBeNull();
  await saveScreenshot(page, SHOTS, 'look-desk-ship');

  await key(page, 'Escape', 'flightMenu');
  await leave(p);
  await openShips(p);
  await fliesShip(p, ship);
  expect((await flight(page)).mine).toBe(ship);
  expect(p.errors).toEqual([]);
});

test('WREN looks around by thumb on a phone held upright', async ({ browser }) => {
  if (!process.env['STACK_URL']) throw new Error('This needs the local stack: npm run e2e:multiplayer');
  const p = await arrive(browser, 'WREN', { device: PHONE });
  const { page } = p;
  const tap = (focus: string): Promise<void> => page.locator(`[data-focus="${focus}"]`).first().tap();
  await tap('look-around');
  await page.locator('[data-focus="callsign"]').fill(p.callsign);
  await expect(page.locator('[data-focus="callsign-confirm"]')).toHaveText(new RegExp(`Fly as ${p.callsign}`));
  await tap('callsign-confirm');
  await waitMain(page, 'flight', 120_000);
  const fingers = await Fingers.of(page);
  const held = async (slot: string, ms: number): Promise<void> => {
    await fingers.down(1, await fingers.at(slot));
    await page.waitForTimeout(ms);
    await fingers.up(1);
  };
  await flies(page, 'strip', {
    ahead: async (ms) => {
      const stick = await fingers.at('stick');
      await fingers.down(1, stick);
      await fingers.to(1, { x: stick.x, y: stick.y - 40 }, 5);
      await page.waitForTimeout(ms);
      await fingers.up(1);
    },
    down: (ms) => held('a', ms),
    look: async (right, down) => {
      const from = { x: 0.35 * SCREEN.width, y: 0.35 * SCREEN.height };
      await fingers.down(2, from);
      await fingers.to(2, { x: from.x + 120 * right, y: from.y + 120 * down }, 12);
      await fingers.up(2);
    },
  });
  await saveScreenshot(page, SHOTS, 'look-phone-ground');
  // Under More are the words for the camera, and nothing of a craft that nobody flies.
  const strip = (await page.getByTestId('strip').boundingBox())!;
  await fingers.tap(3, { x: strip.x + strip.width - 20, y: strip.y + strip.height / 2 });
  const sheet = page.locator('.hud:not(.hud-warm) .ph-sheet');
  await expect(sheet.locator('[data-act="view.target"]')).toBeVisible();
  await expect(sheet).not.toContainText(/stages/i, { useInnerText: true });
  expect(p.errors).toEqual([]);
});

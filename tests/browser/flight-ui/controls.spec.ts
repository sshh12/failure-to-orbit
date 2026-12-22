import type { Page } from '@playwright/test';
import { assertDiscreteGpu, expect, expectNoErrors, openPage, saveScreenshot, test } from '../harness';

/**
 * Real key presses and mouse input through the binding table, the flight controller and the HUD of the
 * flight-ui lab (FakeSim). Every loop is closed on state with waitForFunction; nothing sleeps.
 */

async function open(page: Page, query: string): Promise<void> {
  await openPage(page, `/labs/flight-ui/?${query}`);
  await assertDiscreteGpu(page);
  await page.evaluate(() => window.__test!.waitFrames(3));
}

const state = (page: Page) => page.evaluate(() => window.__test!.state()!);

test.describe('flight-ui controls', () => {
  test('W / S pitch with the documented signs (W = nose down = -1)', async ({ page, pageLog }) => {
    await open(page, 'scene=lowOrbit');
    await page.keyboard.down('KeyW');
    await page.waitForFunction(() => window.__test!.state()!.appliedControls.pitch === -1);
    await page.keyboard.up('KeyW');
    await page.waitForFunction(() => window.__test!.state()!.appliedControls.pitch === 0);
    await page.keyboard.down('KeyS');
    await page.waitForFunction(() => window.__test!.state()!.appliedControls.pitch === 1);
    await page.keyboard.up('KeyS');
    await page.keyboard.down('KeyD');
    await page.waitForFunction(() => window.__test!.state()!.appliedControls.yaw === 1);
    await page.keyboard.up('KeyD');
    await page.keyboard.down('KeyQ');
    await page.waitForFunction(() => window.__test!.state()!.appliedControls.roll === -1);
    await page.keyboard.up('KeyQ');
    await page.waitForFunction(() => {
      const c = window.__test!.state()!.appliedControls;
      return c.pitch === 0 && c.yaw === 0 && c.roll === 0;
    });
    await expectNoErrors(page, pageLog);
  });

  test('Left Shift ramps the throttle at 0.5 per second and F lowers it', async ({ page, pageLog }) => {
    await open(page, 'scene=lowOrbit');
    await page.keyboard.down('ShiftLeft');
    await page.waitForFunction(() => window.__test!.state()!.appliedControls.throttle >= 0.7, undefined, { timeout: 10_000 });
    await page.keyboard.up('ShiftLeft');
    const rise = await page.evaluate(() => window.__flightUi!.frames());
    await page.keyboard.down('KeyF');
    await page.waitForFunction(() => window.__test!.state()!.appliedControls.throttle <= 0.15, undefined, { timeout: 10_000 });
    await page.keyboard.up('KeyF');
    const fall = await page.evaluate(() => window.__flightUi!.frames());
    // Rate between two lever positions on the per-frame log (wall-clock timestamps of the frames).
    const rate = (log: { t: number; throttle: number }[], a: number, b: number): number => {
      const up = b > a;
      const i = log.findIndex((f) => (up ? f.throttle >= a : f.throttle <= a));
      const j = log.findIndex((f, k) => k > i && (up ? f.throttle >= b : f.throttle <= b));
      return (log[j]!.throttle - log[i]!.throttle) / ((log[j]!.t - log[i]!.t) / 1000);
    };
    const r1 = rate(rise, 0.1, 0.6);
    const r2 = rate(fall.slice(rise.length - 5), 0.6, 0.2);
    expect(r1).toBeGreaterThan(0.45);
    expect(r1).toBeLessThan(0.55);
    expect(r2).toBeLessThan(-0.45);
    expect(r2).toBeGreaterThan(-0.55);
    // Z = full, X = cut.
    await page.keyboard.press('KeyZ');
    await page.waitForFunction(() => window.__test!.state()!.appliedControls.throttle === 1);
    await page.keyboard.press('KeyX');
    await page.waitForFunction(() => window.__test!.state()!.appliedControls.throttle === 0);
    await expectNoErrors(page, pageLog);
  });

  test('holding F + W + T together leaves the page alive and responsive', async ({ page, pageLog }) => {
    await open(page, 'scene=lowOrbit');
    const before = await state(page);
    await page.keyboard.down('KeyF');
    await page.keyboard.down('KeyW');
    await page.keyboard.down('KeyT');
    await page.waitForFunction(() => window.__test!.state()!.appliedControls.pitch === -1);
    await page.evaluate(() => window.__test!.waitFrames(20));
    const during = await state(page);
    expect(during.readouts.sasEnabled).toBe(!before.readouts.sasEnabled);
    expect(during.appliedControls.throttle).toBe(0);
    expect(during.revision!).toBeGreaterThan(before.revision!);
    expect(await page.evaluate(() => window.__flightUi!.heldCodes().sort())).toEqual(['KeyF', 'KeyT', 'KeyW']);
    await page.keyboard.up('KeyT');
    await page.keyboard.up('KeyW');
    await page.keyboard.up('KeyF');
    await page.waitForFunction(() => window.__test!.state()!.appliedControls.pitch === 0);
    // Still the same page: T toggled exactly once.
    expect((await state(page)).readouts.sasEnabled).toBe(!before.readouts.sasEnabled);
    expect(await page.evaluate(() => window.__test!.page.name)).toBe('flight-ui');
    await expectNoErrors(page, pageLog);
  });

  test('Space fires stages; T, R, G toggle SAS, RCS and gear', async ({ page, pageLog }) => {
    await open(page, 'scene=pad');
    expect((await state(page)).staging.nextStage).toBe(0);
    await page.keyboard.press('Space');
    await page.waitForFunction(() => window.__test!.state()!.staging.nextStage === 1);
    await page.keyboard.press('Space');
    await page.waitForFunction(() => window.__test!.state()!.staging.nextStage === 2);
    const s0 = await state(page);
    await page.keyboard.press('KeyT');
    await page.keyboard.press('KeyR');
    await page.keyboard.press('KeyG');
    await page.waitForFunction(
      (prev) => {
        const r = window.__test!.state()!.readouts;
        return r.sasEnabled !== prev.sas && r.rcsEnabled !== prev.rcs && r.legsDeployed !== prev.legs;
      },
      { sas: s0.readouts.sasEnabled, rcs: s0.readouts.rcsEnabled, legs: s0.readouts.legsDeployed },
    );
    await expectNoErrors(page, pageLog);
  });

  test('Digit2 selects prograde and the reticle converges onto the prograde marker', async ({ page, pageLog }) => {
    await open(page, 'scene=lowOrbit');
    // Yaw away from prograde first.
    await page.keyboard.down('KeyD');
    await page.waitForFunction(() => {
      const m = window.__flightUi!.marker('prograde')!;
      return Math.abs(m.px - 256) > 70;
    });
    await page.keyboard.up('KeyD');
    await page.keyboard.press('Digit2');
    await page.waitForFunction(() => window.__test!.state()!.readouts.sasMode === 'prograde');
    await page.waitForFunction(
      () => {
        const m = window.__flightUi!.marker('prograde')!;
        return m.visible && Math.abs(m.px - 256) < 2 && Math.abs(m.py - 256) < 2;
      },
      undefined,
      { timeout: 20_000 },
    );
    await saveScreenshot(page, 'flight-ui', 'prograde-hold');
    await expectNoErrors(page, pageLog);
  });

  test('Digit9 / Digit0 / Minus emit mfdCycle:0..2 exactly once per press', async ({ page, pageLog }) => {
    await open(page, 'scene=lowOrbit');
    await page.keyboard.press('Digit9');
    await page.keyboard.press('Digit0');
    await page.keyboard.press('Minus');
    await page.waitForFunction(() => window.__flightUi!.actions().includes('mfdCycle:2'));
    const actions = await page.evaluate(() => window.__flightUi!.actions());
    expect(actions.filter((a) => a === 'mfdCycle:0')).toHaveLength(1);
    expect(actions.filter((a) => a === 'mfdCycle:1')).toHaveLength(1);
    expect(actions.filter((a) => a === 'mfdCycle:2')).toHaveLength(1);
    await expectNoErrors(page, pageLog);
  });

  test('period / comma change warp and a refusal shows a notification', async ({ page, pageLog }) => {
    await open(page, 'scene=lowOrbit');
    await page.keyboard.press('Period');
    await page.waitForFunction(() => window.__test!.state()!.warp.index === 1);
    await page.keyboard.press('Period');
    await page.waitForFunction(() => window.__test!.state()!.warp.index === 2);
    await page.keyboard.press('Comma');
    await page.waitForFunction(() => window.__test!.state()!.warp.index === 1);
    await page.keyboard.press('Slash');
    await page.waitForFunction(() => window.__test!.state()!.warp.index === 0);

    // Under acceleration only physics warp is allowed: the fourth step up is refused.
    await open(page, 'scene=ascent');
    // One press per frame at most is guaranteed (InputFrame.pressed is a set): wait for each step.
    for (let i = 1; i <= 3; i++) {
      await page.keyboard.press('Period');
      await page.waitForFunction((n) => window.__test!.state()!.warp.index === n, i);
    }
    await page.keyboard.press('Period');
    await page.waitForFunction(() => window.__flightUi!.notifications().includes('Cannot warp faster here'));
    const toast = page.locator('.hud .toast').filter({ hasText: 'Cannot warp faster here' });
    await expect(toast).toBeVisible();
    // One refused press is one notification, although the refusal arrives both as the command result and as
    // the sim's warpChanged event.
    await page.evaluate(() => window.__test!.waitFrames(5));
    await expect(toast.locator('.count')).toHaveText('');
    expect((await state(page)).warp.index).toBe(3);
    // The picture shows the toast at rest, not inside its fade-in.
    await toast.evaluate((e) => Promise.all(e.getAnimations().map((a) => a.finished)));
    await page.evaluate(() => window.__test!.waitFrames(2));
    await saveScreenshot(page, 'flight-ui', 'warp-refused');
    // A second refused press (a later frame) counts.
    await page.keyboard.press('Period');
    await expect(toast.locator('.count')).toHaveText('×2');
    await expectNoErrors(page, pageLog);
  });

  test('clicking SAS buttons, system toggles and the next stage tile works', async ({ page, pageLog }) => {
    await open(page, 'scene=pad');
    await page.locator('.hud .modes button[title^="Hold Retrograde"]').click();
    await page.waitForFunction(() => window.__test!.state()!.readouts.sasMode === 'retrograde');
    // Maneuver hold is disabled without a node.
    await expect(page.locator('.hud .modes button[title^="Hold Maneuver"]')).toHaveAttribute('aria-disabled', 'true');
    await page.locator('.hud .toggles button', { hasText: 'RCS' }).click();
    await page.waitForFunction(() => window.__test!.state()!.readouts.rcsEnabled);
    await page.locator('.hud .tile.next').click();
    await page.waitForFunction(() => window.__test!.state()!.staging.nextStage === 1);
    await page.locator('.hud .tile.next').click();
    await page.waitForFunction(() => window.__test!.state()!.staging.nextStage === 2);
    // Clicking the speed readout toggles the navball mode.
    const mode = (await state(page)).navball.mode;
    await page.locator('.hud .speed').click();
    await page.waitForFunction((m) => window.__test!.state()!.navball.mode !== m, mode);
    await expectNoErrors(page, pageLog);
  });

  test('blur releases every held key', async ({ page, pageLog }) => {
    await open(page, 'scene=lowOrbit');
    await page.keyboard.down('KeyW');
    await page.keyboard.down('ShiftLeft');
    await page.waitForFunction(() => window.__test!.state()!.appliedControls.pitch === -1);
    await page.evaluate(() => window.dispatchEvent(new Event('blur')));
    await page.waitForFunction(() => window.__test!.state()!.appliedControls.pitch === 0 && window.__flightUi!.heldCodes().length === 0);
    const t0 = (await state(page)).appliedControls.throttle;
    await page.evaluate(() => window.__test!.waitFrames(10));
    expect((await state(page)).appliedControls.throttle).toBe(t0);
    await page.keyboard.up('ShiftLeft');
    await page.keyboard.up('KeyW');
    await expectNoErrors(page, pageLog);
  });

  test('keyboard capture is opt-in: keys and clicks capture nothing, and every binding works uncaptured', async ({ page, pageLog }) => {
    await open(page, 'scene=lowOrbit');
    const sw = page.locator('.hud .kbcap');
    await expect(sw).toBeVisible();
    await expect(sw).toHaveAttribute('role', 'switch');
    await expect(sw).toHaveAttribute('aria-checked', 'false');
    await expect(sw.locator('.kbs')).toHaveText('OFF');
    await page.mouse.click(640, 300);
    await page.keyboard.down('KeyS');
    await page.waitForFunction(() => window.__test!.state()!.appliedControls.pitch === 1);
    await page.keyboard.up('KeyS');
    await page.keyboard.press('KeyT');
    await page.evaluate(() => window.__test!.waitFrames(10));
    expect(await page.evaluate(() => [document.fullscreenElement === null, window.__flightUi!.keyboardLocked()])).toEqual([true, false]);
    await expect(sw).toHaveAttribute('aria-checked', 'false');
    await expectNoErrors(page, pageLog);
  });

  test('the capture switch asks on a click and leaves on the second, whichever way the browser answers', async ({ page, pageLog }) => {
    // capture=1 (the app's opt-in) asks on the first real gesture: keyboardLocked stays a boolean, no error.
    await open(page, 'scene=lowOrbit&capture=1');
    expect(await page.evaluate(() => window.__flightUi!.keyboardLocked())).toBe(false);
    const sw = page.locator('.hud .kbcap');
    await sw.click();
    await page.evaluate(() => window.__test!.waitFrames(10));
    const locked = await page.evaluate(() => window.__flightUi!.keyboardLocked());
    expect(typeof locked).toBe('boolean');
    const fullscreen = await page.evaluate(() => document.fullscreenElement !== null);
    // The switch shows the state the browser granted; keys work either way.
    await expect(sw).toHaveAttribute('aria-checked', String(fullscreen));
    await expect(sw.locator('.kbs')).toHaveText(!fullscreen ? 'OFF' : locked ? 'ON' : 'NO LOCK');
    await page.keyboard.down('KeyS');
    await page.waitForFunction(() => window.__test!.state()!.appliedControls.pitch === 1);
    await page.keyboard.up('KeyS');
    if (fullscreen) {
      await sw.click();
      await page.waitForFunction(() => document.fullscreenElement === null);
      await expect(sw).toHaveAttribute('aria-checked', 'false');
      expect(await page.evaluate(() => window.__flightUi!.keyboardLocked())).toBe(false);
    }
    await expectNoErrors(page, pageLog);
    // Clean footage: the switch can be hidden.
    await open(page, 'scene=lowOrbit&capturepill=0');
    await expect(page.locator('.hud .kbcap')).toBeHidden();
    await expect(page.locator('.hud .helpbtn')).toBeVisible();
    await expectNoErrors(page, pageLog);
  });

  test('PointerState edges and doubleClick are produced exactly once', async ({ page, pageLog }) => {
    await open(page, 'scene=lowOrbit');
    const e0 = await page.evaluate(() => window.__flightUi!.pointerEdges());
    await page.mouse.click(700, 300);
    await page.evaluate(() => window.__test!.waitFrames(4));
    const e1 = await page.evaluate(() => window.__flightUi!.pointerEdges());
    expect(e1.pressed - e0.pressed).toBe(1);
    expect(e1.released - e0.released).toBe(1);
    expect(e1.doubleClick - e0.doubleClick).toBe(0);
    await page.mouse.dblclick(700, 300);
    await page.evaluate(() => window.__test!.waitFrames(4));
    const e2 = await page.evaluate(() => window.__flightUi!.pointerEdges());
    expect(e2.pressed - e1.pressed).toBe(2);
    expect(e2.released - e1.released).toBe(2);
    expect(e2.doubleClick - e1.doubleClick).toBe(1);
    // Clicks on the scene are scene presses (overUi false).
    expect(e2.uiPressed - e0.uiPressed).toBe(0);
    // A right-drag orbits the chase camera; the wheel zooms it.
    const cam0 = await page.evaluate(() => window.__test!.camera()!);
    await page.mouse.move(600, 300);
    await page.mouse.down({ button: 'right' });
    await page.mouse.move(760, 300, { steps: 8 });
    await page.mouse.up({ button: 'right' });
    await page.mouse.wheel(0, -300);
    await page.evaluate(() => window.__test!.waitFrames(20));
    const cam1 = await page.evaluate(() => window.__test!.camera()!);
    const q0 = cam0.qViewToRoot;
    const q1 = cam1.qViewToRoot;
    const dot = Math.abs(q0.x * q1.x + q0.y * q1.y + q0.z * q1.z + q0.w * q1.w);
    expect(dot).toBeLessThan(0.999);
    await expectNoErrors(page, pageLog);
  });

  test('a text field over the scene (the map node panel) keeps its keys, clicks and wheel away from the flight', async ({ page, pageLog }) => {
    // docs/requests/map-view-1.md: a DOM panel over the canvas with a numeric field and a button, like the map
    // view's maneuver-node panel (which carries no HUD attribute).
    await open(page, 'scene=lowOrbit');
    await page.evaluate(() => {
      const panel = document.createElement('div');
      panel.className = 'fto-map-panel';
      panel.style.cssText = 'position:fixed;left:45%;top:40%;padding:12px;background:#132030;z-index:10;display:flex;gap:8px';
      const field = document.createElement('input');
      field.type = 'number';
      field.id = 'lab-field';
      const btn = document.createElement('button');
      btn.id = 'lab-btn';
      btn.textContent = '+1 orbit';
      panel.append(field, btn);
      document.body.append(panel);
    });
    const s0 = await state(page);
    const a0 = (await page.evaluate(() => window.__flightUi!.actions())).length;
    const e0 = await page.evaluate(() => window.__flightUi!.pointerEdges());
    // A key held when the field takes focus is released.
    await page.keyboard.down('KeyW');
    await page.waitForFunction(() => window.__test!.state()!.appliedControls.pitch === -1);
    await page.locator('#lab-field').click();
    await page.waitForFunction(() => window.__test!.state()!.appliedControls.pitch === 0 && window.__flightUi!.heldCodes().length === 0);
    await page.keyboard.up('KeyW');
    // Digits, Backspace, Space and Enter edit the text and reach no binding (SAS modes, stage, abort).
    await page.keyboard.type('25');
    await page.keyboard.press('Backspace');
    await page.keyboard.press('Space');
    await page.keyboard.press('Enter');
    await expect(page.locator('#lab-field')).toHaveValue('2');
    // Clicks and wheel steps over the panel are reported with overUi set (the scene ignores them).
    await page.locator('#lab-btn').click();
    await page.mouse.wheel(0, -200);
    await page.waitForFunction((n) => window.__flightUi!.pointerEdges().uiWheelFrames > n, e0.uiWheelFrames);
    await page.evaluate(() => window.__test!.waitFrames(5));
    const e1 = await page.evaluate(() => window.__flightUi!.pointerEdges());
    expect(e1.pressed - e0.pressed).toBe(2);
    expect(e1.uiPressed - e0.uiPressed).toBe(2);
    expect(e1.wheelFrames - e0.wheelFrames).toBe(e1.uiWheelFrames - e0.uiWheelFrames);
    const s1 = await state(page);
    expect(await page.evaluate(() => window.__flightUi!.actions().length)).toBe(a0);
    expect(s1.readouts.sasEnabled).toBe(s0.readouts.sasEnabled);
    expect(s1.readouts.sasMode).toBe(s0.readouts.sasMode);
    expect(s1.staging.nextStage).toBe(s0.staging.nextStage);
    // Back on the scene: a click is a scene press again and the keys fly the vessel.
    await page.mouse.click(300, 600);
    await page.waitForFunction((n) => window.__flightUi!.pointerEdges().pressed > n, e1.pressed);
    expect((await page.evaluate(() => window.__flightUi!.pointerEdges())).uiPressed).toBe(e1.uiPressed);
    await page.keyboard.press('KeyT');
    await page.waitForFunction((on) => window.__test!.state()!.readouts.sasEnabled !== on, s0.readouts.sasEnabled);
    await expectNoErrors(page, pageLog);
  });

  test('M and C switch views with a blend; an unknown-mode external rig flows through to the HUD', async ({ page, pageLog }) => {
    await open(page, 'scene=lowOrbit&extraRig=1');
    await page.keyboard.press('KeyC');
    await page.waitForFunction(() => window.__test!.camera()!.kind === 'interior');
    await expect(page.locator('.hud')).toHaveAttribute('data-kind', 'interior');
    await page.keyboard.press('KeyC');
    await page.waitForFunction(() => window.__test!.camera()!.mode === 'lab-orbit-cam');
    expect((await page.evaluate(() => window.__test!.camera()!)).kind).toBe('external');
    await expect(page.locator('.hud')).toHaveAttribute('data-kind', 'external');
    await expect(page.locator('.hud .ball canvas.ballgl')).toBeVisible();
    await saveScreenshot(page, 'flight-ui', 'extra-rig');
    await page.keyboard.press('KeyM');
    await page.waitForFunction(() => window.__test!.camera()!.kind === 'map');
    await expect(page.locator('.hud')).toHaveAttribute('data-kind', 'map');
    await page.keyboard.press('KeyM');
    await page.waitForFunction(() => window.__test!.camera()!.mode === 'lab-orbit-cam');
    await page.keyboard.press('Backquote');
    await expect(page.locator('.hud .help')).toBeVisible();
    await page.keyboard.press('Backquote');
    await expect(page.locator('.hud .help')).toBeHidden();
    await page.keyboard.press('F2');
    await expect(page.locator('.hud')).toBeHidden();
    await page.keyboard.press('F2');
    await expect(page.locator('.hud')).toBeVisible();
    await expectNoErrors(page, pageLog);
  });

  test('the landing-target panel shows the lunar scenes numbers and matches the MFD landing page', async ({ page, pageLog }) => {
    // Expanded (every row) with a prediction; one line (name, distance, bearing) in orbit without one and landed.
    for (const [query, expanded] of [
      ['scene=lunarOrbit', false],
      ['scene=lunarSurface', false],
      ['scene=lunarOrbit&predicted=impact', true],
      ['scene=reentry&predicted=entry', true],
    ] as const) {
      await open(page, query);
      await page.evaluate(() => window.__test!.setPaused(true));
      // The text readouts refresh at 10 Hz: wait for a refresh of the paused snapshot.
      const n0 = await page.evaluate(() => window.__test!.waitFrames(1).then(() => window.__flightUi!.hudTiming().textUpdates));
      await page.waitForFunction((n) => window.__flightUi!.hudTiming().textUpdates > n, n0);
      const mfd = await page.evaluate(() => window.__flightUi!.mfdSection('landing')!);
      // The MFD adds the zone light as a row of its own (the HUD shows it as a light under its rows).
      const mfdRows = mfd.rows.filter((r) => r.label !== 'Zone').map((r) => [r.label, r.value]);
      const hud = (await page.evaluate(() => window.__flightUi!.hudLandingRows()))!;
      if (expanded) {
        await expect(page.locator('.hud .lt .rows')).toBeVisible();
        const dom = await page.locator('.hud .lt .rows .row').evaluateAll((rows) => rows.filter((r) => !(r as HTMLElement).hidden).map((r) => [r.querySelector('.lbl')!.textContent!, r.querySelector('.val')!.textContent!]));
        expect(dom).toEqual(mfdRows);
        expect(hud).toEqual(dom);
      } else {
        await expect(page.locator('.hud .lt .rows')).toBeHidden();
        expect(hud).toEqual(mfdRows.slice(0, 2));
        await expect(page.locator('.hud .lt .ltline')).toHaveText(`${hud[0]![1]} · ${hud[1]![1]}`);
      }
      const name = await page.locator('.hud .lt .pname').textContent();
      expect(mfd.heading).toContain(name!);
      const s = await state(page);
      const lt = s.readouts.landingTarget!;
      // The numbers are the readout's: distance in km to the shown precision (half its last digit), bearing to
      // the degree.
      const kmText = hud[0]![1]!.replace(/[ \s]/g, '').replace('km', '');
      const decimals = kmText.includes('.') ? kmText.split('.')[1]!.length : 0;
      if (hud[0]![1]!.endsWith('km')) expect(Math.abs(Number(kmText) * 1000 - lt.distance)).toBeLessThanOrEqual(500 * Math.pow(10, -decimals) + 1);
      // Sitting on the target (lunarSurface) the bearing reads "on target".
      expect(hud[1]![1]).toBe(lt.distance < 0.5 ? 'on target' : `${String(Math.round(((lt.bearingDeg % 360) + 360) % 360) % 360).padStart(3, '0')}°`);
      if (query.includes('impact')) expect(hud[4]![0]).toBe('Impact miss');
      if (query.includes('entry')) {
        // An entry-interface prediction alone says nothing about the splash point: no zone light.
        expect(hud[4]![0]).toBe('Entry point');
        await expect(page.locator('.hud .lt .zone')).toBeHidden();
      }
      if (query === 'scene=lunarOrbit') expect(await page.locator('.hud .lt .pname').textContent()).toBe('Tranquility Base');
      await expectNoErrors(page, pageLog);
    }
  });

  test('the unload guard asks before leaving a flight in progress', async ({ page, pageLog }) => {
    await open(page, 'scene=lowOrbit&guard=1');
    // Chrome only shows the dialog after a user interaction with the page.
    await page.mouse.click(640, 300);
    await expectNoErrors(page, pageLog);
    const dialog = new Promise<string>((resolve) => page.once('dialog', (d) => {
      resolve(d.type());
      void d.accept();
    }));
    await page.close({ runBeforeUnload: true });
    expect(await dialog).toBe('beforeunload');
  });

  test('a staging lockout disables the stage tile', async ({ page, pageLog }) => {
    await open(page, 'scene=pad&lockout=1');
    await expect(page.locator('.hud .tile.next.locked')).toBeVisible();
    await page.locator('.hud .tile.next').click();
    await page.evaluate(() => window.__test!.waitFrames(5));
    expect((await state(page)).staging.nextStage).toBe(0);
    await saveScreenshot(page, 'flight-ui', 'stage-lockout');
    await expectNoErrors(page, pageLog);
  });

  test('HUD layout: one tile per remaining stage, no empty launch panel, the terrain notice clear of the panels', async ({ page, pageLog }) => {
    // Pad: the 10-stage lab vehicle shows all 10 stages (the next one as a full tile, the later ones as one-line
    // rows of one list), the next stage at the bottom, and nothing overlaps the resources panel below the stack.
    await open(page, 'scene=pad');
    const s = await state(page);
    const tiles = page.locator('.hud .stages .tile');
    await expect(tiles).toHaveCount(s.staging.stages.filter((x) => !x.fired).length);
    expect(await tiles.count()).toBe(10);
    await expect(page.locator('.hud .stages .tile.compact')).toHaveCount(9);
    await expect(page.locator('.hud .stages .tile.active')).toHaveCount(0);
    const boxes = await tiles.evaluateAll((els) => els.map((e) => e.getBoundingClientRect().toJSON() as DOMRect));
    const res = (await page.locator('.hud .res').boundingBox())!;
    const next = (await page.locator('.hud .tile.next').boundingBox())!;
    for (const b of boxes) {
      expect(b.top).toBeGreaterThanOrEqual(0);
      expect(b.bottom).toBeLessThanOrEqual(res.y);
      expect(b.bottom).toBeLessThanOrEqual(next.y + next.height + 0.5);
    }
    // The stack's header strip: its title and the total delta-v.
    await expect(page.locator('.hud .stagewrap .more .tot')).toHaveText(/^Δv .* vac$/);
    // Without a target the launch panel says what its body buttons are for; the words stay inside the plate.
    await expect(page.locator('.hud .pad .padhint')).toBeVisible();
    const hintFits = await page.evaluate(() => {
      const hint = document.querySelector('.hud .pad .padhint')!;
      const range = document.createRange();
      range.selectNodeContents(hint);
      const t = range.getBoundingClientRect();
      const p = document.querySelector('.hud .pad')!.getBoundingClientRect();
      return t.left >= p.left && t.right <= p.right && t.bottom <= p.bottom;
    });
    expect(hintFits, 'launch-panel hint inside its plate').toBe(true);
    // Engine-less stages say nothing about engines: one-line rows, and the next stage's line names its actions.
    await expect(page.locator('.hud .stages')).not.toContainText('no engines');
    // Every stage name of the mission vehicle reads in full, and the number column and icon stay inside their tile.
    const names = await page.locator('.hud .stages .tile .name, .hud .stages .tile .meta').evaluateAll((els) => els.map((e) => ({ text: e.textContent, over: e.scrollWidth - e.clientWidth })));
    for (const n of names) expect(n.over, `stage text "${n.text}" is cut`).toBeLessThanOrEqual(0);
    const parts = await tiles.evaluateAll((els) =>
      els.map((t) => {
        const r = t.getBoundingClientRect();
        return [...t.querySelectorAll('.sn, .ico')].map((c) => {
          const b = c.getBoundingClientRect();
          return b.left >= r.left - 0.5 && b.right <= r.right + 0.5 && b.top >= r.top - 0.5 && b.bottom <= r.bottom + 0.5;
        });
      }),
    );
    for (const p of parts) expect(p.every(Boolean)).toBe(true);

    // Lunar surface: no target can be picked (Earth is the root, the Moon is underfoot) -> no launch panel; the
    // terrain-loading notice sits under the altimeter, clear of every panel.
    await open(page, 'scene=lunarSurface&terrainPending=1');
    await expect(page.locator('.hud .pad')).toBeHidden();
    const notice = page.locator('.hud .notice');
    await expect(notice).toBeVisible();
    const nb = (await notice.boundingBox())!;
    const panels = await page.locator('.hud .panel').evaluateAll((els) => els.filter((e) => e.getClientRects().length > 0).map((e) => ({ cls: e.className, r: e.getBoundingClientRect().toJSON() as DOMRect })));
    for (const p of panels) {
      const overlap = nb.x < p.r.right && nb.x + nb.width > p.r.left && nb.y < p.r.bottom && nb.y + nb.height > p.r.top;
      expect(overlap, `notice overlaps ${p.cls}`).toBe(false);
    }
    await expectNoErrors(page, pageLog);
  });

  test('the navball stays on the screen centre line with and without a maneuver node, in the flight and map views', async ({ page, pageLog }) => {
    for (const query of ['scene=lowOrbit', 'scene=lowOrbit&node=1', 'scene=lowOrbit&view=map&node=1', 'scene=lowOrbit&view=map', 'scene=pad']) {
      await open(page, query);
      await page.evaluate(() => window.__test!.waitFrames(5));
      const vw = page.viewportSize()!.width;
      const ball = (await page.locator('.hud .ball').boundingBox())!;
      expect(Math.abs(ball.x + ball.width / 2 - vw / 2), query).toBeLessThanOrEqual(1);
      await expectNoErrors(page, pageLog);
    }
  });

  test('pointer captured by the map: Shift drags never move the throttle', async ({ page, pageLog }) => {
    await open(page, 'scene=lowOrbit');
    await page.evaluate(() => window.__flightUi!.setPointerCaptured(true));
    await page.keyboard.down('ShiftLeft');
    await page.keyboard.down('KeyW');
    await page.waitForFunction(() => window.__test!.state()!.appliedControls.pitch === -1);
    await page.evaluate(() => window.__test!.waitFrames(30));
    expect((await state(page)).appliedControls.throttle).toBe(0);
    await page.keyboard.up('KeyW');
    await page.keyboard.up('ShiftLeft');
    await page.evaluate(() => window.__flightUi!.setPointerCaptured(false));
    await expectNoErrors(page, pageLog);
  });
});

test.describe('flight-ui navball rendering', () => {
  test('known attitudes render as expected on the GPU texture', async ({ page, pageLog }) => {
    await open(page, 'scene=lowOrbit');
    const centre = 256;
    const R = 0.93 * 256;
    // Heading 090, wings level: sky above, ground below, a horizontal horizon through the centre.
    const level = await page.evaluate(
      ([c, r]) => window.__flightUi!.navballProbe({ pitchDeg: 0, headingDeg: 90, rollDeg: 0 }, [[c + r * 0.17, c - r * 0.45], [c + r * 0.17, c + r * 0.45], [6, 6]], [c - r * 0.6, c + r * 0.6]),
      [centre, R] as [number, number],
    );
    const [sky, ground, outside] = level.pixels;
    expect(sky![2]!).toBeGreaterThan(sky![0]! + 40);
    expect(ground![0]!).toBeGreaterThan(ground![2]! + 40);
    expect(outside![3]).toBe(0);
    expect(Math.abs(level.horizonRows[0]! - level.horizonRows[1]!)).toBeLessThanOrEqual(1);
    expect(Math.abs(level.horizonRows[0]! - centre)).toBeLessThanOrEqual(2);
    // Roll right 30 deg: the right end of the horizon rises (smaller y), by tan(30) of the half-span.
    const rolled = await page.evaluate(([c, r]) => window.__flightUi!.navballProbe({ pitchDeg: 0, headingDeg: 90, rollDeg: 30 }, [], [c - r * 0.5, c + r * 0.5]), [centre, R] as [number, number]);
    const rise = rolled.horizonRows[0]! - rolled.horizonRows[1]!;
    expect(rise).toBeGreaterThan(R * Math.tan((30 * Math.PI) / 180) - 4);
    expect(rise).toBeLessThan(R * Math.tan((30 * Math.PI) / 180) + 4);
    // Nose at the zenith: sky all around the reticle (pitch 90 at its centre); samples between the meridians.
    const up = await page.evaluate(
      ([c, r]) => window.__flightUi!.navballProbe({ pitchDeg: 90, headingDeg: 0, rollDeg: 0 }, [0, 1, 2, 3].map((k) => [c + r * 0.3 * Math.cos(((15 + 90 * k) * Math.PI) / 180), c + r * 0.3 * Math.sin(((15 + 90 * k) * Math.PI) / 180)] as [number, number]), []),
      [centre, R] as [number, number],
    );
    for (const p of up.pixels) expect(p[2]!).toBeGreaterThan(p[0]! + 30);
    await expectNoErrors(page, pageLog);
  });
});

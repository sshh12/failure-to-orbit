/**
 * Goals as a player meets them, on the whole page without a browser: they say where to go, see how likely it is or why it cannot be, let
 * Auto fly it, take the ship and give it back, or are shown the way with their own keys.
 */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createGame } from '@/app/game';
import type { DefLibrary } from '@/core/contracts/defs';
import type { Plan } from '@/core/contracts/plan';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { plan } from '@/plan/plan';
import type { Planner } from '@/session/practiceGoal';
import { flatTerrain, loadLibrary } from '../session/fixtures';
import { gameDeps } from '../../support/headlessGame';
import type { Box } from '../../support/headlessPage';
import { KEYS, type Thumbs } from '../../support/headlessThumbs';
import { AUTO, find, fly, flyInHands, GUIDE, on, opens, orbit, page, row, sees, tap, tapsAgain, type Flight } from './goalPage';

/** A hill on the flat ground of a world. */
const hill = vi.hoisted((): { is: null | ((body: string, dir: Vec3) => number) } => ({ is: null }));
vi.mock('@/terrain', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  createTerrainProvider: async (d: DefLibrary) => {
    const flat = flatTerrain(d, { earth: 21.62, moon: -1900 });
    const stableHeightAt = (body: string, dir: Vec3): number => flat.stableHeightAt(body, dir, 0) + (hill.is?.(body, dir) ?? 0);
    return { ...flat, stableHeightAt, diagnostics: () => ({ intake: null }) };
  },
}));

const PAD = 'fleet-azimuth-pathfinder';
/** A ship that comes no farther than its own world. */
const FERRY = 'fleet-solstice-kestrel';
const LANDER = 'fleet-egret-lunar';
const PHONE = { width: 390, height: 844 };

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});
afterEach(() => {
  hill.is = null;
  page.close();
});

const panel = (): string => sees('.goal-panel');
const step = (): string => sees('.gstep');
/** Knows a way to everything, as likely as it is told: it only waits. */
const waysEverywhere = (p: number): Plan => (state, caps, world, goal, now) => {
  const answer = plan(state, caps, world, { kind: 'hold', seconds: 600 }, now);
  if (!answer.ok) return answer;
  return { ok: true, plan: { ...answer.plan, goal, odds: { p, flown: 0, succeeded: 0, weakest: null } } };
};

/** Works the way out in its own time: with `answer`, and not before. */
function slowPlanner(): { planner: Planner; asked(): number; answer(): Promise<void> } {
  let asked = 0;
  let open: (() => void)[] = [];
  return {
    planner: (...ask) => (asked++, new Promise((done) => open.push(() => done(plan(...ask))))),
    asked: () => asked,
    async answer() {
      for (const f of open.splice(0)) f();
      await page.frames(5);
    },
  };
}

describe('where to', () => {
  it('is three taps from a flight to Auto that lands there', async () => {
    const { errors } = await fly(defs, LANDER, { size: PHONE });
    expect(panel()).toBe('');
    await tap(AUTO);
    expect(panel()).toContain('Moon, below you');
    await tap(row('below reach'));
    expect(panel()).toMatch(/About \d+ in \d+.*Brake to land.*Set down.*Uses [\d,]+ m\/s of/);
    await tap(on('auto'));
    expect(panel()).toBe('');
    expect(step()).toMatch(/AUTO Coasting.*Then: +Brake out of orbit/);
    expect(sees(AUTO)).toContain('Take over');
    expect(errors).toEqual([]);
  });

  it('means ground a ship can stand on by the place below it, where that is the side of a mountain', async () => {
    const { game } = await fly(defs, LANDER);
    const s = game.snapshot();
    const ship = s.vessels.find((v) => v.id === s.activeVesselId)!;
    const world = s.bodies.find((b) => b.id === ship.bodyId)!;
    const top = v3.normalize(quat.rotateInv(world.qFixedToRoot, ship.r));
    const { radius } = defs.bodies[ship.bodyId]!;
    hill.is = (body, dir) => (body === ship.bodyId ? Math.max(0, 6000 - v3.angle(dir, top) * radius) * 0.5 : 0);
    await tap(AUTO);
    expect(sees('.goal-panel')).toMatch(/Moon, below you.* 0° steep/);
    await tap(row('below reach'));
    expect(panel()).toMatch(/About \d+ in \d+.*Set down/);
  });

  it('has the place the instruments are set to land at, by its name', async () => {
    await fly(defs, 'qa-lunar-orbit');
    const { name } = defs.scenarios['qa-lunar-orbit']!.suggestedLanding!;
    await tap(AUTO);
    expect(panel()).toContain(name);
    await tap(row('site reach'));
    expect(panel()).toMatch(new RegExp(`To ${name}.*Set down`));
  });

  it('says what is missing beside what cannot be done, and in the plan for what turns out not to be', async () => {
    await fly(defs, FERRY);
    await tap(AUTO);
    expect(sees('[data-row="body moon reach"]')).toContain('No landing legs.');
    expect(find('[data-row="body moon reach"] button')).toBeNull();
    await tap(orbit('moon'));
    await page.frames(5);
    expect(panel()).toMatch(/Not possible\. .*m\/s short/);
    expect(find(on('auto'))).toBeNull();
  });

  it('says that it is working the way out before it does', async () => {
    let made = 0;
    await fly(defs, PAD, { planner: (...ask) => (made++, plan(...ask)) });
    await tap(AUTO);
    find(orbit('earth'))!.click();
    expect(panel()).toContain('Working out the way');
    await page.frames(1);
    expect(made).toBe(0);
    await page.frames(5);
    expect(made).toBe(1);
    expect(panel()).toContain('Climb to orbit');
  });

  it('asks a second time for what will hardly go well', async () => {
    const { game } = await fly(defs, LANDER, { planner: waysEverywhere(0.02) });
    await tap(AUTO);
    await tap(row('below reach'));
    expect(panel()).toContain('Almost certain to fail');
    await tap(on('auto'));
    expect(step()).toBe('');
    expect(panel()).toContain('Press again if you mean it');
    await tap(on('auto'));
    expect(step()).toContain('AUTO');
    game.stop();
  });

  it('goes to the height that was set', async () => {
    await fly(defs, PAD);
    await tap(AUTO);
    const [lowest, highest] = page.uiRoot.querySelectorAll('[data-row="body earth orbit"] input');
    expect(lowest!.value).toBe(highest!.value);
    lowest!.value = '400';
    page.send(lowest!, 'change');
    await page.frames(2);
    expect(highest!.value).toBe('400');
    await tap(orbit('earth'));
    expect(panel()).toContain('Orbit Earth, 400 km');
  });

  it('goes to the height that was typed when the row is pressed next, and steps on from it', async () => {
    await fly(defs, PAD);
    await tap(AUTO);
    /** (A press takes no focus here, so the field never says that it changed.) */
    const type = (km: string): Box => {
      const highest = page.uiRoot.querySelectorAll('[data-row="body earth orbit"] input')[1]!;
      highest.focus();
      highest.value = km;
      return highest;
    };
    type('400');
    await tap(orbit('earth'));
    expect(panel()).toMatch(/Orbit Earth, .*400 km/);
    await tap(on('back'));
    const highest = type('800');
    page.uiRoot.querySelectorAll('[data-row="body earth orbit"] button').at(-1)!.click();
    (document.body as unknown as Box).focus();
    await page.frames(5);
    expect(Number(highest.value)).toBeGreaterThan(800);
  });

  it('is gone through with the keys alone, from the key that opens it to the plan and out again', async () => {
    const { game } = await fly(defs, PAD);
    const has = (): Box => document.activeElement as unknown as Box;
    await page.key('F4');
    expect(panel()).toContain('Where to?');
    expect(has().getAttribute('data-focus')).toMatch(/^goal-row /);
    for (let i = 0; i < 40 && has().getAttribute('data-focus') !== 'goal-row body earth orbit'; i++) await page.key('ArrowDown');
    expect(has().getAttribute('data-focus')).toBe('goal-row body earth orbit');
    // The ship is still flown with every other key.
    await page.key('ShiftLeft', 40);
    expect(game.snapshot().readouts.throttle).toBeGreaterThan(0);

    await page.key('Space');
    await page.frames(6);
    expect(panel()).toMatch(/Orbit Earth.*Climb to orbit/);
    expect(game.snapshot().staging.nextStage).toBe(0);
    expect(has().getAttribute('data-focus')).toBe('goal-auto');
    await page.key('Enter');
    await page.frames(5);
    expect(panel()).toBe('');
    expect(step()).toContain('AUTO');
    expect(has().closest('.goal-panel')).toBeNull();
    game.stop();
  });

  it('takes the number under the keys with Enter, and the row with the next', async () => {
    const { game } = await fly(defs, PAD);
    const has = (): Box => document.activeElement as unknown as Box;
    await page.key('F4');
    const [lowest] = page.uiRoot.querySelectorAll('[data-row="body earth orbit"] input');
    lowest!.focus();
    lowest!.value = '400';
    await page.key('Enter');
    expect(has().getAttribute('data-focus')).toBe('goal-row body earth orbit');
    await page.key('Enter');
    await page.frames(6);
    expect(panel()).toContain('Orbit Earth, 400 km');
    game.stop();
  });

  it('is scrolled by the wheel', async () => {
    const { game } = await fly(defs, PAD);
    await tap(AUTO);
    expect(page.send(find('.goal-body')!, 'wheel', { deltaY: 100 }).defaultPrevented).toBe(false);
    expect(page.send(page.canvas, 'wheel', { deltaY: 100 }).defaultPrevented).toBe(true);
    game.stop();
  });

  it('takes the place on the ground under a finger', async () => {
    const { t } = await flyInHands(defs, LANDER, PHONE);
    await t.tap('map');
    await page.frames(240);
    await t.tap({ x: 195, y: 340 });
    await page.frames(60);
    expect(panel()).toContain('Moon, where you pointed');
    expect(sees(row('spot reach'))).toContain('Land here');
    t.game.stop();
  });

  it('takes two quick taps for the way to a body, not for a place on its ground', async () => {
    const { t } = await flyInHands(defs, LANDER, PHONE);
    await t.tap('map');
    await page.frames(240);
    for (let i = 0; i < 2; i++) await t.tap({ x: 195, y: 340 });
    await page.frames(60);
    expect(panel()).toBe('');
    t.game.stop();
  });

  it('leaves a click on a line of the map to the map, and takes one on the ground beside it for a place', async () => {
    const { game } = await fly(defs, 'qa-lunar-orbit');
    await page.key('KeyM');
    await page.frames(240);
    const click = async (x: number, y: number): Promise<void> => {
      const at = { offsetX: x, offsetY: y, clientX: x, clientY: y, button: 0, buttons: 1, pointerId: 1, pointerType: 'mouse', movementX: 0, movementY: 0 };
      page.send(page.canvas, 'pointermove', { ...at, buttons: 0 });
      await page.frames(1);
      page.send(page.canvas, 'pointerdown', at);
      await page.frames(2);
      page.send(page.canvas, 'pointerup', { ...at, buttons: 0 });
      await page.frames(60);
    };
    const nodes = (): number => game.snapshot().nodes.length;
    // Up the picture over the disc, until the orbit is hit where it is drawn over the ground.
    const opened: boolean[] = [];
    for (let y = 390; y > 250 && nodes() === 0; y -= 6) {
      await click(580, y);
      opened.push(panel() !== '');
      if (opened.at(-1)) await tap(on('close'));
    }
    expect(nodes()).toBe(1);
    expect(opened.slice(0, -1)).toContain(true);
    expect(opened.at(-1)).toBe(false);
    game.stop();
  });

  it('is there in a practice flight from the menu, and Esc closes it before it opens the flight menu', async () => {
    opens('');
    const h = await gameDeps(page, defs, '');
    const [game] = await Promise.all([createGame(h.deps), page.frames(3)]);
    const screen = (): string => (h.menu!.shell.machine.state() as { main: string }).main;
    await page.until(() => !game.loading, 600);
    for (let i = 0; i < 8 && screen() !== 'transit'; i++) {
      await page.key('Enter');
      await page.frames(20);
    }
    expect(await page.until(() => screen() === 'flight', 2000)).toBe(true);
    expect(await page.until(() => sees(AUTO).startsWith('Auto ') && find('.goal-panel') !== null, 4000)).toBe(true);

    await tap(AUTO);
    await tap(orbit('earth'));
    for (const there of ['Where to?', '']) {
      await page.key('Escape');
      await page.frames(2);
      expect(panel()).toContain(there);
      expect(screen()).toBe('flight');
    }
    expect(panel()).toBe('');
    await page.key('Escape');
    await page.frames(2);
    expect(screen()).toBe('flightMenu');
    game.stop();
  });
});

describe('Auto', () => {
  /** Into the air, flown by Auto. */
  async function climbing(): Promise<Flight> {
    const flight = await fly(defs, PAD);
    await tap(AUTO);
    await tap(orbit('earth'));
    await tap(on('auto'));
    expect(await page.until(() => flight.game.snapshot().readouts.altitudeAsl > 250, 4000)).toBe(true);
    return flight;
  }

  it('climbs from the pad, and says what it does and what comes then', async () => {
    const { game, errors } = await climbing();
    expect(step()).toMatch(/AUTO .*Climbing to orbit.*Then/);
    expect(game.snapshot().readouts.throttle).toBeGreaterThan(0.5);
    expect(errors).toEqual([]);
  });

  it('gives the ship to a hand at the throttle, with the lever where it was, and takes it back', async () => {
    const { game } = await climbing();
    const before = game.snapshot().readouts.throttle;
    await page.key('KeyF', 2);
    await page.frames(3);
    expect(step()).toContain('You have the ship. Auto takes it back from here.');
    const { throttle } = game.snapshot().readouts;
    expect(throttle).toBeGreaterThan(before - 0.15);
    expect(throttle).toBeLessThan(before);
    await page.frames(30);
    expect(game.snapshot().readouts.throttle).toBeCloseTo(throttle, 2);
    await tap(AUTO);
    await page.frames(30);
    expect(step()).toContain('Climbing to orbit');
    expect(game.snapshot().readouts.throttle).toBeCloseTo(before, 1);
  });

  it('takes the ship back from the card also while the list of places is open', async () => {
    const { t } = await flyInHands(defs, LANDER, PHONE);
    await tap(AUTO);
    await tap(orbit('moon'));
    await tap(on('auto'));
    await tap(AUTO);
    expect(step()).toContain('Auto takes it back from here.');
    await t.tap('map');
    await page.frames(240);
    await t.tap({ x: 195, y: 340 });
    await page.frames(60);
    expect(panel()).toContain('Moon, where you pointed');
    await tap(on('step-auto'));
    expect(step()).toContain('AUTO');
    expect(panel()).toBe('');
    t.game.stop();
  });

  it('lets go when it is told to, and leaves the engines as they burn', async () => {
    const { game } = await climbing();
    const { throttle } = game.snapshot().readouts;
    await tap(AUTO);
    await page.frames(30);
    expect(step()).toContain('YOU');
    expect(sees(AUTO)).toContain('Auto');
    expect(game.snapshot().readouts.throttle).toBeCloseTo(throttle, 1);
  });
});

describe('Guide me', () => {
  const says = (): string => sees(`${GUIDE} .gtitle`);
  async function led(): Promise<Flight> {
    const flight = await fly(defs, PAD);
    await tap(AUTO);
    await tap(orbit('earth'));
    await tap(on('guide'));
    return flight;
  }

  it('shows the next key and where the lever belongs, and moves nothing itself', async () => {
    const { game } = await led();
    expect(says()).toBe('Open the throttle');
    expect(sees(`${GUIDE} .gkeys`)).toContain('Press');
    expect(find('[data-testid="guide-lever"]')!.hidden).toBe(false);
    await page.frames(120);
    expect(game.snapshot().readouts.throttle).toBe(0);
    expect(game.snapshot().readouts.thrust).toBe(0);

    await page.key('ShiftLeft', 130);
    await page.frames(10);
    expect(says()).toBe('Stage now');
    await page.key('Space');
    await page.frames(300);
    expect(game.snapshot().readouts.thrust).toBeGreaterThan(0);
    expect(says()).not.toBe('Stage now');
  });

  it('has Auto fly to the place that was chosen also when it knows no way there itself', async () => {
    let lost = false;
    await fly(defs, PAD, { planner: (...ask) => (lost && ask[3].kind === 'orbit' ? { ok: false, reason: 'It is 90 m/s short.', missing: [], instead: null } : plan(...ask)) });
    await tap(AUTO);
    await tap(orbit('earth'));
    lost = true;
    await tap(on('guide'));
    expect(await page.until(() => says() === 'The way is lost', 1200)).toBe(true);
    // Still no way: it says so.
    await tap(AUTO);
    expect(panel()).toMatch(/Orbit Earth.*It is 90 m\/s short/);
    await tap(on('close'));
    lost = false;
    await tap(AUTO);
    await page.frames(30);
    expect(step()).toMatch(/AUTO .*Climb/);
  });

  it('hands over to Auto at any step', async () => {
    const { game } = await led();
    await page.key('ShiftLeft', 90);
    await tap(AUTO);
    expect(step()).toContain('AUTO');
    expect(await page.until(() => game.snapshot().readouts.altitudeAsl > 250, 4000)).toBe(true);
  });

  it('is put away like any card', async () => {
    await led();
    await tap(`${GUIDE} .gclose`);
    expect(step()).toBe('');
    expect(find('[data-testid="guide-lever"]')!.hidden).toBe(true);
  });
});

describe('while the way is being worked out', () => {
  /** Auto was pressed for a landing, and has not yet found the way. */
  async function pressed(): Promise<ReturnType<typeof slowPlanner> & { flight: Flight }> {
    const slow = slowPlanner();
    const flight = await fly(defs, LANDER, { planner: slow.planner });
    await tap(AUTO);
    await tap(row('below reach'));
    await slow.answer();
    expect(panel()).toMatch(/About \d+ in \d+/);
    await tap(on('auto'));
    return { ...slow, flight };
  }

  it('says so, and another press of Auto neither begins again nor shuts it', async () => {
    const { asked, answer, flight } = await pressed();
    expect(panel()).toContain('Working out the way');
    const before = asked();
    find(on('auto'))!.click();
    find(AUTO)!.click();
    await page.frames(5);
    expect(asked()).toBe(before);
    expect(panel()).toContain('Working out the way');
    expect(step()).toBe('');
    await answer();
    expect(panel()).toBe('');
    expect(step()).toMatch(/AUTO Coasting/);
    // Taken and given back, it is the same.
    await tap(AUTO);
    await tap(AUTO);
    expect(step()).toMatch(/^YOU +Working out the way/);
    find(AUTO)!.click();
    await page.frames(5);
    expect(asked()).toBe(before + 1);
    await answer();
    expect(step()).toMatch(/AUTO Coasting/);
    flight.game.stop();
  });

  it('takes a second tap in a hurry for the first one, whatever has come under the finger', async () => {
    const { asked, answer, flight } = await pressed();
    await answer();
    await tap('[data-focus="goal-step-takeOver"]');
    const before = asked();
    // Auto, and "Never mind" where it was.
    await tapsAgain(find('[data-focus="goal-step-auto"]')!, 60);
    await tapsAgain(find('[data-focus="goal-step-never"]')!);
    await page.frames(5);
    expect(asked()).toBe(before + 1);
    expect(step()).toMatch(/^YOU +Working out the way/);
    expect(sees(AUTO)).toContain('Working out the way');
    // Beside it, or a moment later, it is meant.
    await tapsAgain(find('[data-focus="goal-step-never"]')!, 60);
    await tapsAgain(find('[data-focus="goal-step-other"]')!);
    await page.frames(5);
    expect(step()).toContain('You have the ship.');
    expect(panel()).toBe('');
    await tapsAgain(find('[data-focus="goal-step-other"]')!, 1, 90);
    await page.frames(5);
    expect(panel()).toContain('Where to?');
    // A thing on the list, and Auto of the plan that comes up for it.
    await tapsAgain(find(row('below reach'))!, 60);
    await page.frames(5);
    await answer();
    await tapsAgain(find(on('auto'))!);
    await page.frames(5);
    expect(panel()).toMatch(/About \d+ in \d+/);
    flight.game.stop();
  });

  it('takes the ship back for a press right after one that missed the button, and once for two on the round one', async () => {
    const { answer, flight } = await pressed();
    await answer();
    const card = find('.gstep-acts')!;
    await tapsAgain(card, 60);
    await tapsAgain(find('[data-focus="goal-step-takeOver"]')!, 10, 0, card);
    await page.frames(5);
    expect(step()).toContain('You have the ship.');
    await tap(AUTO);
    await answer();
    expect(step()).toMatch(/^AUTO/);
    await tap(AUTO);
    find(AUTO)!.click();
    await page.frames(5);
    await answer();
    expect(step()).toContain('You have the ship.');
    flight.game.stop();
  });

  it('looks once for a way on from where a goal has stopped, however often it is asked to', async () => {
    const slow = slowPlanner();
    let short = false;
    const planner: Planner = (...ask) => (short ? { ok: false, reason: 'It is 90 m/s short.', missing: [], instead: null } : slow.planner(...ask));
    const { game } = await fly(defs, LANDER, { planner });
    await tap(AUTO);
    await tap(row('below reach'));
    await slow.answer();
    await tap(on('auto'));
    await slow.answer();
    short = true;
    expect(await page.until(() => step().startsWith('STOPPED'), 9000)).toBe(true);
    short = false;
    const before = slow.asked();
    for (let i = 0; i < 4; i++) await tap('[data-focus="goal-step-auto"]');
    expect(panel()).toContain('Working out the way');
    await slow.answer();
    expect(panel()).toMatch(/About \d+ in \d+/);
    expect(slow.asked()).toBe(before + 1);
    game.stop();
  });

  it('leaves the ship to whoever shut the plan or changed their mind before it was found', async () => {
    const { answer, flight } = await pressed();
    await tap(on('close'));
    await answer();
    expect(step()).toBe('');
    // On the way to one place, with another one asked for: the ship is theirs, and stays so.
    await tap(AUTO);
    await tap(row('below reach'));
    await answer();
    await tap(on('auto'));
    await answer();
    expect(step()).toMatch(/AUTO Coasting/);
    await tap('[data-focus="goal-step-takeOver"]');
    await tap('[data-focus="goal-step-auto"]');
    await tap('[data-focus="goal-step-never"]');
    await answer();
    expect(step()).toContain('You have the ship.');
    flight.game.stop();
  });
});

describe('on a phone', () => {
  it('is three taps to Auto as well, one line while it flies, and the ship is back with one tap', async () => {
    const { t, errors } = await flyInHands(defs, LANDER, PHONE);
    await t.tap('auto');
    expect(panel()).toContain('Moon, below you');
    await tap(row('below reach'));
    await tap(on('auto'));
    expect(panel()).toBe('');
    expect(step()).toMatch(/AUTO Coasting/);
    expect(t.has('auto', 'on')).toBe(true);
    // (A tap right behind the one that gave it to Auto would still be that one's.)
    await page.frames(40);
    await t.tap('auto');
    expect(step()).toContain('You have the ship.');
    expect(t.has('auto', 'on')).toBe(false);
    expect(errors).toEqual([]);
    t.game.stop();
  });

  it.each([PHONE, { width: 852, height: 393 }])('leaves the controls to the thumbs while Auto still works out the way, and takes no tap for another one ($width x $height)', async (size) => {
    const slow = slowPlanner();
    const { t } = await flyInHands(defs, LANDER, size, true, slow.planner);
    await t.tap('auto');
    await tap(row('below reach'));
    await slow.answer();
    await tap(on('auto'));
    await slow.answer();
    await page.frames(60);
    await t.tap('auto');
    await page.frames(60);
    const before = slow.asked();
    for (let i = 0; i < 4; i++) {
      await t.tap('auto');
      await page.frames(60);
    }
    expect(slow.asked()).toBe(before + 1);
    expect(step()).toMatch(/^YOU +Working out the way/);
    expect(t.glass.querySelector('[data-slot="auto"]')!.written()).toBe('Wait');
    expect(t.control('stick')).not.toBeNull();
    await slow.answer();
    expect(step()).toMatch(/^AUTO/);
    // (An impatient tap beside its answer asked for Auto, too.)
    await t.tap('auto');
    await page.frames(30);
    expect(step()).toMatch(/^AUTO/);
    t.game.stop();
  });

  /** "Guide me" tapped where the button for the next stage lies under it. */
  async function guided(): Promise<{ t: Thumbs; at: { x: number; y: number } }> {
    const { t } = await flyInHands(defs, PAD, PHONE);
    await page.frames(60);
    await t.tap('auto');
    await tap(orbit('earth'));
    const at = t.control('main')!;
    const guide = find(on('guide'))!;
    page.send(guide, 'pointerdown', { clientX: at.x, clientY: at.y, pointerType: 'touch', pointerId: 5, timeStamp: page.now() });
    page.send(guide, 'click', { clientX: at.x, clientY: at.y, pointerId: 5, detail: 1 });
    await page.frames(6);
    return { t, at };
  }

  it('fires nothing that lies under a sheet which the first of two taps has shut', async () => {
    const { t, at } = await guided();
    // (Whatever the other thumb does meanwhile.)
    t.down(1, t.control('stick')!);
    await t.tap(at);
    t.up(1);
    await page.frames(40);
    expect(panel()).toBe('');
    expect(t.game.snapshot().staging.nextStage).toBe(0);
    // What is tapped there now is meant.
    await t.tap(at);
    expect(t.game.snapshot().staging.nextStage).toBe(1);
    t.game.stop();
  });

  it('hears whoever goes on tapping', async () => {
    const { t, at } = await guided();
    for (let i = 0; i < 5; i++) {
      await t.tap(at);
      await page.frames(18);
    }
    expect(t.game.snapshot().staging.nextStage).toBeGreaterThan(0);
    t.game.stop();
  });

  it('opens a choice in orbit, and leaves it open, for two taps at once', async () => {
    const { t } = await flyInHands(defs, 'qa-leo', PHONE);
    await page.frames(60);
    const choice = find('.ggoal')!;
    await tapsAgain(choice);
    await page.frames(5);
    const open = find('.ggoal[aria-expanded="true"]')!;
    expect(open).not.toBeNull();
    await tapsAgain(open, 5);
    await page.frames(5);
    expect(find('.ggoal[aria-expanded="true"]')).not.toBeNull();
    t.game.stop();
  });

  it('moves the lever for a thumb that goes to it straight from the sheet', async () => {
    const { t } = await flyInHands(defs, PAD, PHONE);
    await t.tap('auto');
    await tap(orbit('earth'));
    const at = { x: t.control('lever')!.x, y: t.control('lever')!.y + 60 };
    page.send(find(on('guide'))!, 'pointerdown', { clientX: at.x - 10, clientY: at.y, pointerType: 'touch', pointerId: 5, timeStamp: page.now() });
    find(on('guide'))!.click();
    await page.frames(10);
    t.down(1, at);
    for (let i = 0; i < 12; i++) {
      t.by(1, 0, -14);
      await page.frames(1);
    }
    t.up(1);
    await page.frames(3);
    expect(t.game.snapshot().appliedControls.throttle).toBeGreaterThan(0.4);
    t.game.stop();
  });

  it('asks for a second tap, not for a press, where it will hardly go well', async () => {
    const { t } = await flyInHands(defs, LANDER, PHONE, true, waysEverywhere(0.02));
    await t.tap('auto');
    await tap(row('below reach'));
    await tap(on('auto'));
    expect(panel()).toContain('Tap again if you mean it');
    expect(panel()).not.toMatch(KEYS);
    t.game.stop();
  });

  it('gives the ship to a thumb that pulls the lever down from full thrust', async () => {
    const { t } = await flyInHands(defs, PAD);
    await t.tap('auto');
    await tap(orbit('earth'));
    await tap(on('auto'));
    expect(await page.until(() => t.readouts.altitudeAsl > 250, 4000)).toBe(true);
    expect(t.readouts.throttle).toBe(1);
    t.down(1, 'lever');
    for (let i = 0; i < 8; i++) {
      t.by(1, 0, 8);
      await page.frames(1);
    }
    t.up(1);
    await page.frames(10);
    expect(step()).toContain('You have the ship.');
    expect(t.readouts.throttle).toBeLessThan(0.9);
    expect(t.readouts.throttle).toBeGreaterThan(0.3);
    t.game.stop();
  });

  it('shows on its own lever where the guide wants it, and speaks of nothing a phone does not have', async () => {
    const { t } = await flyInHands(defs, PAD);
    await t.tap('auto');
    await tap(orbit('earth'));
    await tap(on('guide'));
    expect(sees(`${GUIDE} .gtitle`)).toBe('Open the throttle');
    expect(sees(`${GUIDE} .gkeys`)).toBe('Pull Thr ↑');
    expect(t.has('lever', 'lead')).toBe(true);
    const mark = (): Box => t.glass.querySelector('[data-testid="glass-want"]')!;
    expect(mark().hidden).toBe(false);
    expect(mark().style['transform']).toBe('translateY(0.0%)');
    for (const part of ['.gtitle', '.gtext', '.gkeys']) expect(`${step()} ${sees(`${GUIDE} ${part}`)}`).not.toMatch(KEYS);
    await tap(`${GUIDE} .gclose`);
    expect(mark().hidden).toBe(true);
    t.game.stop();
  });
});

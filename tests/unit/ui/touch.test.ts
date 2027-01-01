/** The flight in the hands: where the controls of every seat lie on the screens people hold, and the game flown with two thumbs. */
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { createDockHands } from '@/app/dockHands';
import { createRollCoach } from '@/app/rollCoach';
import { calledIn, cardForThumbs, dockingForThumbs, forThumbs, rollFirst, useWord, thumbWords, type Called } from '@/app/thumbWords';
import type { DockingOptions } from '@/app/docking';
import type { DefLibrary } from '@/core/contracts/defs';
import { quat } from '@/core/math/quat';
import { numberedProfiles } from '@/core/defs/controls';
import type { ThumbScreen } from '@/core/defs/controlsSlots';
import { ACTIONS, HOLDS } from '@/input';
import { CONDITIONS } from '@/input/hands';
import { glassOf, joinScheme, type GlassControl } from '@/input/schemes';
import { NEXT_TIME } from '@/pilot/flightLoss';
import { LAUNCH_HINT } from '@/ui/model';
import { phoneBoxes } from '@/ui/hud/layouts/boxes';
import { meets, placeGlass, touchBox, type Box, type GlassItem, type PlacedItem } from '@/ui/touch/place';
import { flatTerrain, loadLibrary } from '../session/fixtures';
import type { HeadlessGame } from '../../support/headlessGame';
import type { HeadlessPage } from '../../support/headlessPage';
import { KEYS, openInHands, type Thumbs } from '../../support/headlessThumbs';

vi.mock('@/terrain', async (original) => ({
  ...(await original<Record<string, unknown>>()),
  createTerrainProvider: async (d: DefLibrary) => ({ ...flatTerrain(d, { earth: 21.62, moon: -1900 }), diagnostics: () => ({ intake: null }) }),
}));

/** The words the docking card of the last game speaks with. */
let dockingWords: DockingOptions['keys'] | null = null;
vi.mock('@/app/docking', async (original) => {
  const { createDocking } = await original<typeof import('@/app/docking')>();
  return { createDocking: (o: DockingOptions) => ((dockingWords = o.keys), createDocking(o)) };
});

const NO_EDGE = { left: 0, right: 0, top: 0, bottom: 0 };
const SCREENS: Record<string, ThumbScreen> = {
  'a small phone upright': { width: 320, height: 480, ...NO_EDGE },
  'a phone upright': { width: 393, height: 852, left: 0, right: 0, top: 59, bottom: 34 },
  'a phone across': { width: 852, height: 393, left: 59, right: 59, top: 0, bottom: 21 },
  'a phone across, in a browser with bars': { width: 734, height: 343, ...NO_EDGE },
  'a tablet': { width: 1180, height: 820, ...NO_EDGE },
};

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});

const inCircle = (p: PlacedItem, x: number, y: number): boolean => Math.hypot(x - p.x, y - p.y) <= p.w / 2;
/** Whether two controls take the same point of the glass. */
function clash(a: PlacedItem, b: PlacedItem): boolean {
  if (a.round && b.round) return Math.hypot(a.x - b.x, a.y - b.y) < (a.w + b.w) / 2 - 0.5;
  const [r, s] = a.round ? [a, b] : [b, a];
  if (!r.round) return meets(touchBox(a), touchBox(b));
  const box = touchBox(s);
  return inCircle(r, Math.max(box.x, Math.min(r.x, box.x + box.w)), Math.max(box.y, Math.min(r.y, box.y + box.h)));
}

describe.each(Object.entries(SCREENS))('the controls on %s', (_, screen) => {
  /** Every seat and one's own body in each mode, with everything a craft may have. */
  const seats = (): { name: string; placed: PlacedItem[] }[] =>
    numberedProfiles(defs).flatMap((p) => {
      const scheme = joinScheme(defs.schemes![p.scheme]!, defs.schemes!['common']!);
      // (Held upright, Abort stands at the head.)
      const at = (c: GlassControl): GlassItem => (c.act === 'abort' && screen.width < screen.height ? { ...c, at: 'head' } : c);
      return scheme.modes.map((mode) => ({ name: `${p.id}, ${mode.id}`, placed: placeGlass(glassOf(mode, new Set(CONDITIONS)).map(at), screen) }));
    });

  it('stand clear of each other, of the edges and of the notch, none smaller than a fingertip', () => {
    for (const { name, placed } of seats()) {
      for (const p of placed) {
        const drawn: Box = { x: p.x - p.drawn.w / 2, y: p.y - p.drawn.h / 2, w: p.drawn.w, h: p.drawn.h };
        expect(Math.min(p.w, p.h), `${name}: ${p.slot}`).toBeGreaterThanOrEqual(44);
        expect(drawn.x >= screen.left && drawn.y >= screen.top && drawn.x + drawn.w <= screen.width - screen.right && drawn.y + drawn.h <= screen.height - screen.bottom, `${name}: ${p.slot} is on the glass`).toBe(true);
      }
      placed.forEach((a, i) => placed.slice(i + 1).forEach((b) => expect(clash(a, b), `${name}: ${a.slot} and ${b.slot}`).toBe(false)));
    }
  });

  it('leave the card and the notes their places', () => {
    const { card, notes } = phoneBoxes(screen);
    expect(card.w).toBeGreaterThan(200);
    expect(card.h).toBeGreaterThan(70);
    for (const { name, placed } of seats())
      for (const p of placed) {
        const drawn: Box = { x: p.x - p.drawn.w / 2, y: p.y - p.drawn.h / 2, w: p.drawn.w, h: p.drawn.h };
        for (const [what, box] of [['card', card], ['notes', notes]] as const) expect(meets(drawn, box), `${name}: ${p.slot} over the ${what}`).toBe(false);
      }
  });
});

// ------------------------------------------------------------------------------------------------ the game, played with thumbs

let page: HeadlessPage | null = null;
afterEach(() => {
  page?.close();
  page = null;
});

/** The game on a phone held across, unless it is said otherwise. */
async function open(query: string, size?: { width: number; height: number }, fingers?: boolean): Promise<{ h: HeadlessGame; t: Thumbs }> {
  const opened = await openInHands(defs, query, size, fingers);
  page = opened.page;
  return opened;
}
const PAD = 'scenario=fleet-azimuth-pathfinder';

describe('a rocket in the hands', () => {
  it('is steered with one thumb while the other moves the lever, taps Stage and turns the ball', async () => {
    const { h, t } = await open(PAD);
    // Up the lever, a little beyond its end.
    t.down(1, 'lever');
    for (let i = 0; i < 14; i++) {
      t.by(1, 0, -14);
      await page!.frames(1);
    }
    t.up(1);
    await page!.frames(2);
    expect(t.game.snapshot().appliedControls.throttle).toBe(1);

    t.down(2, 'stick').by(2, 0, 40);
    // (Whoever has just sat down does not fire a stage: for a second it does nothing.)
    await page!.frames(60);
    await t.tap('main');
    expect(t.game.snapshot().staging.nextStage).toBe(1);
    t.down(3, 'dial').by(3, 0, 0);
    t.by(3, 40, -20).by(3, -20, 45);
    await page!.frames(3);
    const { pitch, roll, throttle } = t.game.snapshot().appliedControls;
    expect(pitch).toBeLessThan(0);
    expect(roll).not.toBe(0);
    expect(throttle).toBe(1);
    expect(t.has('stick', 'held')).toBe(true);
    await page!.frames(400);
    expect(t.readouts.altitudeAsl).toBeGreaterThan(30);

    // The browser takes both fingers away: the stick is let go, the engines go on.
    t.up(2, 'pointercancel').up(3, 'pointercancel');
    await page!.frames(3);
    expect(t.game.snapshot().appliedControls.throttle).toBe(1);
    expect(t.has('stick', 'held')).toBe(false);
    expect(h.errors).toEqual([]);
    t.game.stop();
  });

  it('is told what is left to do when the clamps hold: more throttle too, unless the lever is up by then', async () => {
    const { t } = await open(PAD);
    const said = (): string => page!.uiRoot.querySelector('.toasts')!.written();
    const held = (): boolean => /clamps held/.test(said());
    /** Fires the stage at half throttle; `upAfter`: the lever goes up so many frames later. */
    const fire = async (upAfter: number): Promise<number> => {
      t.game.setTestControls({ throttle: 0.5 });
      await page!.frames(70);
      await t.tap('main');
      let frames = 0;
      for (; frames < 600 && !held(); frames++) {
        if (frames === upAfter) t.game.setTestControls({ throttle: 1 });
        await page!.frames(1);
      }
      expect(held()).toBe(true);
      return frames;
    };
    const took = await fire(Infinity);
    expect(said()).toMatch(/Set full throttle and fire the stage again\./);
    expect(await page!.until(() => !held(), 3000)).toBe(true);
    await fire(took - 3);
    expect(said()).toMatch(/shut them down\. Fire the stage again\./);
    t.game.stop();
  });

  it('names what is on the glass where a desk names keys, and lights the control it speaks of', async () => {
    const { t } = await open(PAD);
    const guide = page!.uiRoot.querySelector('[data-testid="guide"]')!;
    expect(guide.querySelector('.gkeys')!.written()).toBe('Pull Thr ↑');
    expect(t.has('lever', 'lead')).toBe(true);
    t.down(1, 'lever');
    for (let i = 0; i < 14; i++) {
      t.by(1, 0, -14);
      await page!.frames(1);
    }
    t.up(1);
    await page!.frames(30);
    expect(guide.querySelector('.gkeys')!.written()).toBe('Tap Stage');
    expect(t.has('lever', 'lead')).toBe(false);
    expect(t.has('main', 'lead')).toBe(true);
    t.game.stop();
  });

  it('has everything else behind the strip, where the left thumb goes on flying', async () => {
    const { t } = await open(PAD);
    expect(t.readouts.rcsEnabled).toBe(false);
    const strip = page!.uiRoot.querySelector('.ph-strip')!;
    expect(strip.written()).toMatch(/Alt/);
    await t.tap('strip');
    expect(t.control('stick')).not.toBeNull();
    expect(t.control('lever')).toBeNull();
    await t.press(t.sheet('rcs'));
    expect(t.readouts.rcsEnabled).toBe(true);
    expect(t.sheet('rcs')!.classList.contains('on')).toBe(true);
    t.down(1, 'stick').by(1, 45, 0);
    await page!.frames(4);
    expect(t.game.snapshot().appliedControls.yaw).toBeGreaterThan(0);
    t.up(1);
    await t.tap('strip');
    expect(t.control('lever')).not.toBeNull();
    t.game.stop();
  });

  it('slides with the same thumbs, and lights the thrusters for it', async () => {
    const { t } = await open(PAD);
    await t.tap('b');
    expect(t.has('b', 'on')).toBe(true);
    expect(t.readouts.rcsEnabled).toBe(true);
    t.down(1, 'stick').by(1, 45, 0).down(2, 'lever').by(2, 0, -60);
    await page!.frames(4);
    const { translate, yaw, throttle } = t.game.snapshot().appliedControls;
    expect(translate.x).toBeGreaterThan(0);
    expect(translate.y).toBeGreaterThan(0);
    expect(yaw).toBe(0);
    expect(throttle).toBe(0);
    // A thumb that comes down on the word Back pushes back, and does not have to move for it.
    const { x, y } = t.control('lever')!;
    t.up(1).up(2).down(3, { x, y: y + 50 });
    await page!.frames(30);
    expect(t.game.snapshot().appliedControls.translate.y).toBeLessThan(-0.15);
    t.up(3);
    await page!.frames(30);
    expect(t.game.snapshot().appliedControls.translate.y).toBe(0);
    // One that had the throttle there pushes nothing when the lever turns into this one under it.
    await t.tap('b');
    await page!.frames(40);
    t.down(4, { x, y: y - 50 });
    await page!.frames(4);
    await t.tap('b');
    await page!.frames(30);
    expect(t.game.snapshot().appliedControls.translate.y).toBe(0);
    t.game.stop();
  });

  it('is told to leave Slide before anything that Slide has taken off the glass', async () => {
    const { t } = await open(PAD);
    const keys = page!.uiRoot.querySelector('[data-testid="guide"]')!.querySelector('.gkeys')!;
    await t.tap('b');
    expect(keys.written()).toBe('Tap Slide');
    expect(t.has('b', 'lead')).toBe(true);
    expect(t.has('lever', 'lead')).toBe(false);
    await t.tap('b');
    expect(keys.written()).toBe('Pull Thr ↑');
    expect(t.has('b', 'lead')).toBe(false);
    expect(t.has('lever', 'lead')).toBe(true);
    t.game.stop();
  });

  it('is led back from the map to a control that the map has taken off the glass', async () => {
    const { t } = await open(PAD);
    const guide = page!.uiRoot.querySelector('[data-testid="guide"]')!;
    t.down(1, 'lever');
    for (let i = 0; i < 14; i++) {
      t.by(1, 0, -14);
      await page!.frames(1);
    }
    t.up(1);
    await page!.frames(60);
    await t.tap('main');
    const steered = (): boolean => /Turn|Hold ›/.test(guide.querySelector('.gkeys')!.written());
    expect(await page!.until(steered, 3000), guide.written()).toBe(true);
    await t.tap('map');
    await page!.frames(60);
    expect(guide.querySelector('.gkeys')!.written()).toBe('Tap Map');
    expect(t.has('map', 'lead')).toBe(true);
    await t.tap('map');
    await page!.frames(60);
    expect(steered()).toBe(true);
    t.game.stop();
  });

  it('says how Abort is worked to whoever only taps it, however quick the tap', async () => {
    const { t } = await open(PAD);
    // (Whoever has just sat down has not meant it.)
    await page!.frames(75);
    t.down(1, 'd').up(1);
    await page!.frames(2);
    expect(page!.uiRoot.written()).toContain('Hold Abort down, or tap it twice.');
    t.game.stop();
  });

  it('says what a hold waits for that cannot be had now', async () => {
    const { t } = await open(PAD);
    const ring = defs.schemes!['rocket']!.acts.find((a) => a.act === 'ring:holdMode')!.ring!;
    const at = ring.findIndex(([, , label]) => label === 'Target');
    const a = t.control('a')!;
    await t.tap(a);
    await t.tap({ x: a.x + 80 * Math.sin((2 * Math.PI * at) / ring.length), y: a.y - 80 * Math.cos((2 * Math.PI * at) / ring.length) });
    expect(page!.uiRoot.written()).toContain('Hold › Target needs a ship as the target.');
    t.game.stop();
  });

  it('chooses a hold from the ring', async () => {
    const { t } = await open(PAD);
    const a = t.control('a')!;
    t.down(1, 'a');
    await page!.frames(2);
    t.by(1, 0, -80);
    await page!.frames(2);
    t.up(1);
    await page!.frames(3);
    expect(t.readouts.sasEnabled).toBe(true);
    expect(t.readouts.sasMode).toBe('stability');
    // A tap opens it to stay; the second choice is a little right of the first.
    await t.tap(a);
    await t.tap({ x: a.x + 80 * Math.sin((2 * Math.PI) / 11), y: a.y - 80 * Math.cos((2 * Math.PI) / 11) });
    expect(t.readouts.sasMode).toBe('prograde');
    t.game.stop();
  });

  it('gives the map the free finger and keeps the engines at hand', async () => {
    const { t } = await open(PAD);
    await t.tap('map');
    await page!.frames(60);
    expect(t.has('map', 'on')).toBe(true);
    expect(t.control('stick')).toBeNull();
    expect(t.control('lever')).not.toBeNull();
    await t.tap('map');
    await page!.frames(60);
    expect(t.control('stick')).not.toBeNull();
    t.game.stop();
  });

  it('turns the view with a free finger', async () => {
    const { t } = await open(PAD);
    const before = t.game.camera();
    t.down(1, { x: 400, y: 150 });
    for (let i = 0; i < 10; i++) {
      t.by(1, 12, 0);
      await page!.frames(1);
    }
    t.up(1);
    await page!.frames(20);
    expect(JSON.stringify(t.game.camera())).not.toBe(JSON.stringify(before));
    t.game.stop();
  });

  it('comes back when the instruments were put away', async () => {
    const { t } = await open(PAD);
    await t.tap('strip');
    await t.press(t.sheet('view.hud'));
    const hud = page!.uiRoot.querySelector('.hud')!;
    expect(hud.hidden).toBe(true);
    expect(t.control('stick')).not.toBeNull();
    await t.tap('strip');
    expect(hud.hidden).toBe(false);
    t.game.stop();
  });

  it('changes every word with the hand on a laptop that has a touch screen', async () => {
    const { t } = await open(PAD, { width: 1600, height: 900 }, false);
    expect(dockingWords!.slide).toBe('J L H N');
    page!.send(page!.canvas, 'pointerdown', { pointerType: 'touch', pointerId: 1, clientX: 5, clientY: 5, buttons: 1 });
    await page!.frames(5);
    expect(dockingWords).toMatchObject({ dock: 'Dock', sas: 'Steady', slide: 'Slide ← Slide → Slide ↑ Slide ↓', along: 'Push ↑ Push ↓', roll: 'Ball ← Ball →' });
    t.game.stop();
  });

  it('is not there on a desk', async () => {
    const { t } = await open(PAD, { width: 1600, height: 900 }, false);
    expect(t.glass.hidden).toBe(true);
    expect(page!.uiRoot.querySelector('.hud')!.hasAttribute('data-form')).toBe(false);
    expect(page!.uiRoot.written()).toContain('Keyboard capture');
    t.game.stop();
  });
});

describe('the words for thumbs', () => {
  let called: Called;
  beforeAll(() => {
    called = calledIn(joinScheme(defs.schemes!['rocket']!, defs.schemes!['common']!));
  });

  it('have a control on the glass, or a place behind the strip, for every press the texts of a rocket name', () => {
    const p = defs.controls!['rocket']!;
    const { names, placeOf } = thumbWords(p, joinScheme(defs.schemes![p.scheme]!, defs.schemes!['common']!))('turn');
    expect(names.key('stage')).toBe('Stage');
    expect(names.key('toggleSas')).toBe('Steady');
    expect(names.key('sas:prograde')).toBe('Hold › Pro');
    expect(names.key('toggleRcs')).toBe('More › RCS');
    expect(names.axis('pitch', 1)).toBe('Turn ↑');
    expect(names.axis('translateX', -1)).toBe('Slide ←');
    expect(placeOf('More › RCS')).toEqual({ slot: 'strip', act: 'rcs', first: null });
    expect(placeOf('Hold › Pro')).toEqual({ slot: 'a', act: null, first: null });
    for (const action of [...Object.values(ACTIONS), ...HOLDS.map((h) => `sas:${h}` as const)]) {
      const said = names.key(action);
      if (said !== null) expect(placeOf(said), said).not.toBeNull();
    }
  });

  it('of another mode lead to the control that changes the mode', () => {
    const p = defs.controls!['rocket']!;
    const words = thumbWords(p, joinScheme(defs.schemes![p.scheme]!, defs.schemes!['common']!));
    const change = { slot: 'b', act: null, first: 'Slide' };
    expect(words('slide').placeOf('Stage')).toEqual(change);
    expect(words('slide').placeOf('Steady')).toEqual({ slot: 'steady', act: null, first: null });
    // The legs have a button in one mode and a line of the sheet in the other.
    expect(words('slide').names.key('toggleLegs')).toBe('More › Legs');
    const advice = 'Close in with Push ↑ Push ↓: 0.1 to 0.3 m/s at the touch.';
    expect(words('turn').namedIn(advice)).toEqual(change);
    expect(words('slide').namedIn(advice)).toEqual({ slot: 'lever', act: null, first: null });
    expect(words('turn').namedIn('Hands off.')).toBeNull();
    const card = { title: '', text: advice, tone: 'do', scope: null, action: null } as const;
    const ahead = { way: 0, rolls: false, begun: false, held: false };
    expect(dockingForThumbs(card, called, 'Slide', ahead).text).toBe('Tap Slide first. Close in with Push ↑: 0.1 to 0.3 m/s at the touch.');
    expect(dockingForThumbs({ ...card, text: 'Too fast: slow down below 0.3 m/s with Push ↑ Push ↓.' }, called, null, ahead).text).toBe('Too fast: slow down below 0.3 m/s with Push ↓.');
    const roll = { ...card, text: 'Roll with Ball ← Ball → until the roll reads zero.' };
    const turn = { way: -1, rolls: true, begun: true, held: true };
    expect(dockingForThumbs(roll, called, 'Turn', turn).text).toBe('Tap Turn first. Drag the ball left along the arrow. Hold on until you read "Let go".');
    expect(dockingForThumbs(roll, called, null, { ...turn, way: 1 }).text).toBe('Drag the ball right along the arrow. Hold on until you read "Let go".');
    expect(dockingForThumbs(roll, called, 'Turn', { ...turn, way: 0 }).text).toBe('Let go now: the ship rolls on and stops by itself.');
    expect(dockingForThumbs(roll, called, null, { ...turn, way: 0, held: false }).text).toBe('The ship rolls on and stops by itself. Wait for it.');
    // A twist once begun is brought to its end, though the ship slides off meanwhile; but not when the ports are about to meet.
    const ball = 'Ball ← Ball →';
    expect(rollFirst('Slide toward the dot with Slide ←.', turn, ball)).toBe(roll.text);
    expect(rollFirst('Slide toward the dot with Slide ←.', { ...turn, begun: false }, ball)).toMatch(/^Slide/);
    const aside = 'Stop here and slide toward the dot with Slide ←.';
    const coach = createRollCoach();
    const twisted = { toGo: 20, within: false, rate: 3, push: 1, held: true, asked: false, soon: false };
    coach({ ...twisted, rate: 0, asked: true, at: 0 });
    expect(rollFirst(aside, coach({ ...twisted, at: 0.1 }), ball)).toBe(roll.text);
    expect(rollFirst(aside, coach({ ...twisted, soon: true, at: 0.2 }), ball)).toBe(aside);
    expect(rollFirst(advice, { ...turn, begun: false }, ball)).toBe(roll.text);
    expect(rollFirst(advice, ahead, ball)).toBe(advice);
    // The one button for it says which it is.
    expect(['Dock', 'Stop docking', 'Undock', 'Press again to undock'].map(useWord)).toEqual(['Dock', 'Cancel', 'Undock', 'Again']);
    // (With a port on the ship's side a twist of the ball turns the two apart, and Push takes her past it.)
    expect(dockingForThumbs(roll, called).text).not.toMatch(/Drag|left|right/);
    expect(dockingForThumbs(card, called).text).toContain('Push ↑ ↓');
    // Where a thumb asks for a speed, a control is held and the ship does the rest.
    const eased = (text: string, first: string | null = null): string => dockingForThumbs({ ...card, text }, called, first, ahead, true).text;
    for (const text of ['Slide toward the dot with Slide ← Slide → Slide ↑ Slide ↓.', 'Stop here and slide toward the dot with Slide ← Slide →.']) expect(eased(text)).toBe('Hold the stick toward the dot. Let go when it is in the ring: the ship stops.');
    expect(eased(advice, 'Slide')).toBe('Tap Slide first. Hold Push forward until the ships touch. The ship slows down by itself.');
    expect(eased('You are beside the port. Back off with Push ↑ Push ↓.')).toBe('You are beside the port. Hold Push back.');
  });

  it('bring a docking ship round in one twist, or two, however hard the thumb twists and however fast the ship answers', () => {
    const LATCHES = 5;
    for (const grip of [0.25, 1.5, 2.75, 5.4, 20])
      for (const hard of [0.3, 0.87, 1])
        for (const late of [0.2, 0.5])
          for (const from of [45, -30, 12, -6]) {
            const coach = createRollCoach();
            let [toGo, rate, at, thumb, turns] = [from, 0, 0, 0, 0];
            const told: { at: number; way: number }[] = [];
            let [settled, unsaid] = [0, false];
            for (; at < 90 && settled < 2; at += 1 / 60) {
              const push = thumb !== 0 ? thumb * hard : Math.max(-1, Math.min(1, -rate / (grip * 0.3)));
              const look = () => coach({ toGo, within: Math.abs(toGo) <= LATCHES, rate, push, held: thumb !== 0, asked: Math.abs(toGo) > LATCHES, soon: false, at })!;
              const now = look();
              told.push({ at, way: now.way });
              const heard = told.findLast((t) => t.at <= at - late)?.way ?? 0;
              if (heard !== 0 && heard !== thumb) turns++;
              if (thumb !== 0 && now.way === 0) unsaid ||= !now.rolls || !now.begun;
              thumb = heard;
              rate += push * grip / 60;
              toGo -= rate / 60;
              // (The card looks again within the frame, when the ship has moved.)
              look();
              settled = now.way === 0 && !now.rolls ? settled + 1 / 60 : 0;
            }
            const what = `${from} degrees at ${hard} of ${grip}, heard after ${late} s`;
            expect(Math.abs(toGo), what).toBeLessThanOrEqual(LATCHES);
            expect(turns, what).toBeLessThanOrEqual(2);
            expect(unsaid, `${what}: never told to let go`).toBe(false);
          }
    // A ship that only turns to face the other, and comes to roll by that, is not to be twisted.
    const coach = createRollCoach();
    const turning = { rate: 0, push: 0, held: false, asked: false, soon: false };
    coach({ ...turning, toGo: 44, within: false, at: 0 });
    expect(coach({ ...turning, toGo: 2, within: true, at: 0.1 })).toMatchObject({ way: 0, begun: false });
  });

  it('bring a ship to the other port by being held toward it, however weak her thrusters, and stop her when they let go', () => {
    const still = { x: 0, y: 0, z: 0 };
    const RING = 0.2;
    for (const grip of [0.003, 0.017, 0.04, 0.3])
      for (const late of [0.2, 0.7])
        for (const beside of [0, 35, -35]) {
          const what = `thrusters of ${grip}, ${late} s late, ${beside} degrees beside it`;
          const hands = createDockHands();
          // The ship: where the other port is, as she sees it, and how fast she goes.
          const off = { x: 1.2, y: 14, z: -0.7 };
          const speed = { x: 0.02, y: 0, z: 0.03 };
          let push = { x: 0, y: 0, z: 0 };
          const aside = (): number => Math.hypot(off.x, off.z);
          let at = 0;
          const fly = (s: number, ask: () => { x: number; y: number; z: number }, until = () => false): void => {
            const asked: { at: number; ask: typeof push }[] = [];
            for (const end = at + s; at < end && !until(); at += 1 / 30) {
              asked.push({ at, ask: ask() });
              const heard = asked.findLast((a) => a.at <= at - late)?.ask ?? { x: 0, y: 0, z: 0 };
              const given = { x: push.x * grip, y: push.y * grip, z: push.z * grip };
              push = hands({ off, speed, given, apart: { ...speed }, q: quat.identity(), touch: 0.2, inLine: aside() < RING, fits: aside() < RING, ask: heard, push, at })!;
              for (const i of ['x', 'y', 'z'] as const) {
                speed[i] += (push[i] * grip) / 30;
                off[i] -= speed[i] / 30;
              }
            }
          };
          const turn = (beside * Math.PI) / 180;
          const toward = () => {
            const [x, z] = [off.x / aside(), off.z / aside()];
            return { x: x * Math.cos(turn) - z * Math.sin(turn), y: 0, z: x * Math.sin(turn) + z * Math.cos(turn) };
          };
          fly(400, toward, () => aside() < RING);
          expect(at, what).toBeLessThan(8 / Math.sqrt(grip));
          // A thumb that does not let go there does not send her out on the other side.
          const held = toward();
          fly(30, () => held, () => aside() > RING);
          expect(aside(), what).toBeLessThan(RING);
          fly(60, () => ({ x: 0, y: 0, z: 0 }));
          expect(aside(), what).toBeLessThan(RING);
          expect(Math.hypot(speed.x, speed.y, speed.z), what).toBeLessThan(0.005);
          // Half way in the thumb lets go, and she stops short of the other ship.
          fly(1000, () => ({ x: 0, y: 1, z: 0 }), () => off.y < 9);
          expect(speed.y, what).toBeLessThan(1.1);
          fly(400, () => ({ x: 0, y: 0, z: 0 }));
          expect(off.y, what).toBeGreaterThan(1);
          expect(Math.abs(speed.y), what).toBeLessThan(0.005);
          // Held to the end she meets it as the latches want it.
          fly(3000, () => ({ x: 0, y: 1, z: 0 }), () => off.y <= 0);
          expect(off.y, what).toBeLessThanOrEqual(0);
          expect(speed.y, what).toBeGreaterThan(0.15);
          expect(speed.y, what).toBeLessThan(0.25);
          expect(aside(), what).toBeLessThan(RING);
        }
    // A ship whose own pilot brings her here is not pushed back, whenever it begins.
    for (const rests of [0, 3]) {
      const waits = createDockHands();
      const off = { x: 0.1, y: 9, z: 0 };
      const speed = { x: 0, y: 0, z: 0 };
      let push = still;
      for (let at = 0; at < 40; at += 1 / 30) {
        if (at > 20 && at < 20.04) expect(speed.y).toBeGreaterThan(0.15);
        const given = { x: push.x * 0.03, y: push.y * 0.03, z: push.z * 0.03 };
        const theirs = at > rests && at < 20 && speed.y < 0.2 ? 0.03 : 0;
        speed.y += (theirs + given.y) / 30;
        off.y -= speed.y / 30;
        push = waits({ off, speed, given, apart: { ...speed }, q: quat.identity(), touch: 0.2, inLine: true, fits: true, ask: { ...still, y: at > 21 && at < 22 ? 1 : 0 }, push, at })!;
      }
      // (Once the own thumb has asked, letting go stops her as ever.)
      expect(Math.abs(speed.y)).toBeLessThan(0.005);
    }
    // Two who both push and both let go stop each other, now or a second apart, and also when one page sleeps with the thumb down.
    for (const [later, sleeps] of [[0, 0], [1, 0], [0, 3]] as const) {
      const two = [createDockHands(), createDockHands()];
      const pushes = [still, still];
      const off = { x: 0, y: 15, z: 0 };
      const speed = { x: 0, y: 0, z: 0 };
      for (let at = 0; at < 40; at += 1 / 30) {
        const gave = pushes.map((p) => p.y * 0.07);
        speed.y += (gave[0]! + gave[1]!) / 30;
        off.y -= speed.y / 30;
        two.forEach((hands, i) => {
          if (i === 1 && at > 3 && at < 3 + sleeps) return;
          pushes[i] = hands({ off, speed, given: { x: 0, y: gave[i]!, z: 0 }, apart: { ...speed }, q: quat.identity(), touch: 0.2, inLine: true, fits: true, ask: { ...still, y: at < 3.5 + i * later ? 1 : 0 }, push: pushes[i]!, at })!;
        });
      }
      expect(off.y, `${later} ${sleeps}`).toBeGreaterThan(5);
      expect(Math.abs(speed.y), `${later} ${sleeps}`).toBeLessThan(0.02);
    }
    // A friend at keys who comes in as the latches take it is not held up by a phone that nobody touches, nor is one who leaves.
    for (const [fits, comes] of [[true, true], [false, true], [true, false]] as const) {
      const waits = createDockHands();
      const off = { x: 0, y: comes ? 12 : 6, z: 0 };
      const speed = { x: 0, y: 0, z: 0 };
      let push = still;
      let burnt = 0;
      for (let at = 0; at < 60 && off.y > 0.5; at += 1 / 30) {
        const given = { x: 0, y: push.y * 0.03, z: 0 };
        const theirs = at > 2 && Math.abs(speed.y) < 0.25 ? 0.02 : 0;
        speed.y += (given.y + (comes ? theirs : -theirs)) / 30;
        off.y -= speed.y / 30;
        burnt += Math.abs(push.y) / 30;
        push = waits({ off, speed, given, apart: { ...speed }, q: quat.identity(), touch: 0.17, inLine: true, fits, ask: still, push, at })!;
      }
      if (comes) expect(off.y, `fits ${fits}`).toBeLessThan(0.51);
      else expect(off.y).toBeGreaterThan(15);
      expect(burnt, `fits ${fits}, comes ${comes}`).toBeLessThan(5);
    }
    // Two phones that lie there keep the ships in line without pushing against each other for ever.
    {
      const two = [createDockHands(), createDockHands()];
      const pushes = [still, still];
      const seen: { x: number; v: number }[] = [];
      let [x, v, last] = [0.1, 0.01, 0];
      for (let at = 0; at < 90; at += 1 / 30) {
        v += ((pushes[0]!.x + pushes[1]!.x) * 0.035) / 30;
        x -= v / 30;
        seen.push({ x, v });
        const late = seen[Math.max(0, seen.length - 1 - 18)]!;
        two.forEach((hands, i) => (pushes[i] = hands({ off: { x: late.x, y: 9, z: 0 }, speed: { x: late.v, y: 0, z: 0 }, given: { x: pushes[i]!.x * 0.035, y: 0, z: 0 }, apart: { x: late.v, y: 0, z: 0 }, q: quat.identity(), touch: 0.17, inLine: true, fits: true, ask: still, push: pushes[i]!, at })!));
        if (at > 60) last = Math.max(last, Math.abs(pushes[0]!.x));
      }
      expect(last).toBeLessThan(0.1);
      expect(Math.abs(x)).toBeLessThan(0.1);
    }
    // Of a friend who pushes a little while she is let go, no more than that is kept.
    {
      const waits = createDockHands();
      const off = { x: 0, y: 14, z: 0 };
      const speed = { x: 0, y: 0, z: 0 };
      let push = still;
      for (let at = 0; at < 20; at += 1 / 30) {
        const given = { x: 0, y: push.y * 0.07, z: 0 };
        speed.y += (given.y + (at > 6 && at < 9 ? 0.04 : 0)) / 30;
        off.y -= speed.y / 30;
        push = waits({ off, speed, given, apart: { ...speed }, q: quat.identity(), touch: 0.2, inLine: true, fits: true, ask: { ...still, y: at < 7 ? 1 : 0 }, push, at })!;
      }
      expect(speed.y).toBeLessThan(0.1);
      expect(off.y).toBeGreaterThan(5);
    }
    // Whoever comes back to a page that slept sees the ship where the page left it, and a moment later where it is: no push of the other.
    {
      const wakes = createDockHands();
      const off = { x: 0, y: 14, z: 0 };
      const speed = { x: 0, y: 0.1, z: 0 };
      let push = still;
      for (let at = 0; at < 20; at += 1 / 30) {
        if (at > 2 && at < 5) continue;
        speed.y += (push.y * 0.07) / 30;
        if (Math.abs(at - 5.5) < 1 / 60) speed.y += 0.2;
        off.y -= speed.y / 30;
        push = wakes({ off, speed, given: { x: 0, y: push.y * 0.07, z: 0 }, apart: { ...speed }, q: quat.identity(), touch: 0.2, inLine: true, fits: true, ask: { ...still, y: at < 2 ? 1 : 0 }, push, at })!;
      }
      expect(Math.abs(speed.y)).toBeLessThan(0.01);
    }
    // Out of line she waits before the port, however long the thumb pushes.
    const hands = createDockHands();
    const before = { off: { x: 0.6, y: 3, z: 0 }, given: still, apart: { x: 0, y: 0.2, z: 0 }, q: quat.identity(), speed: { x: 0, y: 0.2, z: 0 }, touch: 0.2, inLine: false, ask: { x: 0, y: 1, z: 0 }, push: { x: 0, y: 0, z: 0 } };
    expect(hands({ ...before, fits: false, at: 0 })!.y).toBeLessThan(0);
    expect(hands({ ...before, fits: true, at: 0.1 })!.y).toBe(0);
  });

  it('never speak of a key', () => {
    expect(forThumbs('Leave the stage key alone: another press would drop it.', called)).toBe('Leave Stage alone: another tap would drop it.');
    expect(forThumbs('Switch the SAS on', called)).toBe('Switch Steady on');
    expect(forThumbs('The SAS is off', called)).toBe('Steady is off');
    expect(forThumbs('Set the SAS to prograde: the nose then stays in the airflow.', called)).toBe('Set Hold to prograde: the nose then stays in the airflow.');
    // Another craft's controls have names of their own.
    expect(forThumbs('Leave the stage key alone.', Object.assign((act: string) => (act === 'stage' ? 'Next' : null), { held: new Set<string>() }))).toBe('Leave Next alone.');
    expect(forThumbs('Slide toward the dot with Slide ← Slide → Slide ↑ Slide ↓.', called)).toBe('Slide toward the dot with Slide ← → ↑ ↓.');
    expect(forThumbs('Short taps until the pitch beside the navball reads 45°.', called)).toBe('Short pushes until the pitch reads 45°.');
    const card = cardForThumbs({ tone: 'do', heading: '', stages: [], stage: 0, title: 'Tip it over', text: 'Hold the key until this card changes.', key: { verb: 'Hold', caps: ['Turn ↓'] }, progress: null, goals: [] }, called);
    expect(card.text).not.toMatch(/key/);
    expect(card.key).toEqual({ verb: 'Push', caps: ['Turn ↓'] });
  });

  it('nor of a mouse', () => {
    expect(forThumbs(LAUNCH_HINT.map, called)).toBe('Only for a trip to another world: tap it in the map. For orbit, just fly.');
    expect(forThumbs(NEXT_TIME.spun, called)).toBe('It turned too fast. Steer in short pushes.');
    for (const said of [...Object.values(LAUNCH_HINT), ...Object.values(NEXT_TIME)]) expect(forThumbs(said, called)).not.toMatch(KEYS);
    // (Who is called so stays so.)
    expect(forThumbs('Click has joined your time.', called)).toBe('Click has joined your time.');
  });

  it('say how the thing that is meant is worked here', () => {
    const card = (text: string, cap: string): string => cardForThumbs({ tone: 'do', heading: '', stages: [], stage: 0, title: '', text, key: { verb: 'Press', caps: [cap] }, progress: null, goals: [] }, called).text;
    // The holds are one control, the button that keeps the ship steady another.
    expect(card('The SAS swings it off your way to orbit.', 'Hold › Steady')).toBe('Hold swings it off your way to orbit.');
    expect(card('The SAS has stopped the spin.', 'Steady')).toBe('Steady has stopped the spin.');
    // One tap on Abort does nothing.
    const leave = { tone: 'warn', heading: '', stages: [], stage: 0, title: 'Leave the rocket', text: '', key: { verb: 'Press', caps: ['Abort'] }, progress: null, goals: [] } as const;
    expect(cardForThumbs(leave, called).key).toEqual({ verb: 'Hold', caps: ['Abort'] });
    expect(forThumbs('Press Abort once more to do it anyway.', called)).toBe('Hold Abort down to do it anyway.');
    expect(forThumbs('Press Stage once more to do it anyway.', called)).toBe('Tap Stage once more to do it anyway.');
    // A pilot may have any name.
    expect(forThumbs("SAS-1's port is closed.", called)).toBe("SAS-1's port is closed.");
  });

  it('lead to a control that the steps of a goal name and the glass has not', () => {
    const goals = [{ id: 'g', title: 'Meet', steps: [{ text: 'Hold the key until the speed reads 5 m/s.', keys: ['Push ↑'] }, { text: 'Cut the engines.', keys: ['Thr ↓'] }] }];
    const { steps } = cardForThumbs({ tone: 'done', heading: '', stages: [], stage: 0, title: '', text: '', key: null, progress: null, goals }, called, (cap) => (cap.startsWith('Push') ? 'Slide' : null)).goals[0]!;
    expect(steps.map((x) => x.text)).toEqual(['Tap Slide first. Keep it pushed until the speed reads 5 m/s.', 'Cut the engines.']);
  });
});

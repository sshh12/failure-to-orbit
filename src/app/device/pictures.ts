/**
 * GOING FROM ONE RENDERER TO THE OTHER WHILE THE GAME GOES ON.
 *
 *   lite to full   behind the running game, on the same graphics device: the full renderer is made on a canvas under the one on
 *                  the screen, its features start one between two frames, and it draws unseen, few pixels and one frame in five,
 *                  until nothing in it is still arriving. It stands back while the menu holds its picture for a place the player has
 *                  chosen: that one is on the screen first. Then both draw for two frames and the upper canvas fades.
 *   full to lite   the same way back: the player's choice, or the full renderer asks too much of the card.
 *   card lost      another device, the lite renderer on it, and the game that went on meanwhile is seen again.
 *
 * The two meter a scene each in its own way, so the new one is held at the exposure of the old one until the fade is over and is
 * let go of slowly: the picture changes in what it shows, not in how bright it is.
 */
import type { LodObserver, CameraState } from '@/core/contracts/render';
import type { GpuHandle, GraphicsTier } from '@/core/gpu/device';
import { pageStorage } from '@/shell';
import type { GameCore, GameFrame, GameScene } from '../gamePart';
import type { PictureModule } from '../picture';
import { storeTier } from '../tier';
import type { PictureStage } from './stage';

export interface PicturesOptions {
  g: GameCore;
  first: PictureStage;
  make(module: PictureModule, gpu: GpuHandle, canvas: HTMLCanvasElement): Promise<PictureStage>;
}

export interface Pictures {
  /** The one the player sees. */
  readonly now: PictureStage;
  /** The page is without a graphics card, and gets another. */
  readonly blind: boolean;
  /** The best the player can have on this page, and why it is not what the device could draw. */
  readonly best: GraphicsTier;
  readonly gone: string | null;
  /** The features exist: from here on renderers may change. */
  begin(scene: GameScene): void;
  /** The player's choice. Resolves when it is on the screen. */
  use(tier: GraphicsTier): Promise<void>;
  /** The same for a while: nothing is kept of it, and a renderer that does not start is given up for this try alone. */
  trial(tier: GraphicsTier): Promise<void>;
  /** No renderer is on its way, and none is to come by itself. */
  readonly settled: boolean;
  /** Draw the frame with every renderer that has a part in it. */
  draw(f: GameFrame, camera: CameraState, observers: LodObserver[]): void;
  /** A frame threw: true when the card was lost under it and the picture comes back. */
  overcomes(): Promise<boolean>;
  stop(): void;
}

/** The full renderer is begun so long after the player has the controls, s. */
const AFTER_CONTROL_S = 2;
/** What a place still waits for keeps the full renderer back for so long at most, s. */
const PLACES_WAIT_S = 60;
/** Unseen frames: one in so many, and their pixels side by side against the canvas's. */
const HIDDEN_EVERY = 5;
/** The same when the player asked for the change and looks on: what arrives a little with every frame is there sooner. */
const HIDDEN_EVERY_ASKED = 2;
const HIDDEN_SHARE = 0.5;
/** Nothing is begun or drawn unseen for so long while the menu waits for what it is to show, s. */
const STANDS_BACK_S = 5;
/** What is still arriving is waited for so long at each of the two sizes, s. */
const ARRIVING_WAIT_S = 60;
/** And what the player may look at next so long, s. */
const PLACE_WAIT_S = 10;
/** The player who asked sees it after so long whatever is still missing, s. */
const ASKED_WAIT_S = 10;
/** A picture that changes in the wrong moment waits for a better one, s at most. */
const CALM_WAIT_S = 180;
const LOW_M = 100;
const NEAR_PORT_M = 200;
const FADE_MS = 600;
/** The new picture's own exposure is taken up over so long after the fade, s. */
const EXPOSURE_S = 3;
/** The full renderer at the least it can draw and still too slow for so long goes, s. */
const FLOOR_S = 20;
/** A card that is lost again within this time is not got over on this page, ms. */
const AGAIN_MS = 60_000;
/** How long another device is asked for, and how often, ms. */
const REGAIN_MS = 5000;
const REGAIN_EVERY_MS = 250;
/** The new picture is seen without the features that have not started after so long: they join it, ms. */
const REGAIN_PARTS_MS = 700;
/** A frame over a lost card may throw this long before the browser says so, ms. */
const LOSS_HEARD_MS = 300;
/** Frames between two looks at which craft the player flies. */
const READY_EVERY = 60;
/** A device that held its pace so long is of a class that suits it, s. */
const HELD_S = 180;

const after = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/** Leaves how long each step of a change took among the page's measures. */
function stepClock(of: string): (name: string) => void {
  let since = performance.now();
  return (name) => {
    const at = performance.now();
    performance.measure(`app.picture.${of}: ${name}`, { start: since, end: at });
    since = at;
  };
}

/** Thrown inside a change that another one, or a lost card, has taken the place of. */
class Overtaken extends Error {}

export function createPictures(o: PicturesOptions): Pictures {
  const { g } = o;
  const { deps } = g;
  const source = deps.picture;
  const viewport = deps.canvas;
  let now = o.first;
  let scene: GameScene | null = null;
  let best = source.best;
  let gone: string | null = source.heldBack ? 'Full graphics were too much for this graphics card on an earlier visit, so this page stays with lite ones. Choose them above to try them again.' : null;

  /** The renderer that is to come, or the one that goes while it fades. */
  let other: { stage: PictureStage; part: 'hidden' | 'beside' | 'goes' } | null = null;
  let turn = 0;
  /** What went wrong in an unseen frame of the renderer to come: its change ends with it. */
  let fault: { of: unknown } | null = null;
  let changing: Promise<void> | null = null;
  let goingTo: GraphicsTier | null = null;
  /** The player asked for it: no better moment is waited for. */
  let hurried = false;
  let fade: Animation | null = null;
  let easing: { ev: number; left: number } | null = null;
  let unseenFor = 0;
  /** So long the menu has held its picture, s. */
  let waitedFor = 0;
  /** The renderer to come has not drawn since it stood back: what it says of itself is of another view. */
  let missed = false;
  let stoodBack = false;

  let blind = false;
  let lostAt: number | null = null;
  let controlFor = 0;
  let floorFor = 0;
  /** The craft the lite renderer has been made ready for, by its parts. */
  let readyFor: string | null = null;
  let heldFor = 0;
  let goesOn = source.goesOn;
  let stopped = false;

  let waiters: { ready: () => boolean; until: number; resolve: () => void }[] = [];
  /** Resolves in the first frame `ready` holds in, or after `most` seconds. */
  const when = (ready: () => boolean, most = Infinity): Promise<void> => new Promise((resolve) => waiters.push({ ready, until: performance.now() + most * 1000, resolve }));
  const standsBack = (): boolean => !hurried && waitedFor > 0 && waitedFor < STANDS_BACK_S;
  const nextFrame = (): Promise<void> => {
    const at = g.frames;
    return when(() => g.frames > at);
  };
  const nextTurn = (): Promise<void> => {
    const at = g.frames;
    return when(() => g.frames > at && !standsBack());
  };

  /** The canvases with a renderer on them, one of a change that was broken off among them: it takes its canvas along when it goes. */
  const held = new Set<HTMLCanvasElement>([now.canvas]);
  const letGo = (canvas: HTMLCanvasElement): void => {
    held.delete(canvas);
    if (canvas !== viewport) canvas.remove();
  };
  /** The page's own canvas, which keeps the pointer and the keys whichever is seen, or a new one right under it. */
  const freeCanvas = (): HTMLCanvasElement => {
    let canvas = viewport;
    if (held.has(viewport)) {
      canvas = document.createElement('canvas');
      canvas.setAttribute('aria-hidden', 'true');
      Object.assign(canvas.style, { position: 'fixed', inset: '0', width: '100vw', height: '100vh', display: 'block', pointerEvents: 'none' });
      viewport.insertAdjacentElement('beforebegin', canvas);
    }
    held.add(canvas);
    return canvas;
  };
  const makeStage = async (module: PictureModule, gpu: GpuHandle): Promise<PictureStage> => {
    const canvas = freeCanvas();
    try {
      return await o.make(module, gpu, canvas);
    } catch (e) {
      letGo(canvas);
      throw e;
    }
  };
  /** Only the upper canvas, the page's own, is ever faded: what is under it shows through. */
  const show = async (stage: PictureStage, ms: number): Promise<void> => {
    const to = stage.canvas === viewport ? '1' : '0';
    const from = viewport.style.opacity || '1';
    fade?.cancel();
    fade = null;
    viewport.style.opacity = to;
    if (ms === 0 || from === to) return;
    fade = viewport.animate([{ opacity: from }, { opacity: to }], { duration: ms, easing: 'ease-in-out' });
    await fade.finished.catch(() => undefined);
  };

  const dropQuietly = (stage: PictureStage): void => {
    try {
      stage.drop();
    } catch (e) {
      // (What is left of a renderer whose card is gone may refuse to be put away: the browser takes it.)
      console.warn(`[app] a renderer was not put away: ${e instanceof Error ? e.message : String(e)}`);
    }
    letGo(stage.canvas);
  };

  const calm = (): boolean => {
    const { menu, view } = g;
    if (menu?.owns) return !menu.inTransit && !standsBack();
    if (!view || view.camera.kind === 'map') return false;
    const s = scene!.snapshot();
    const r = s.readouts;
    return s.activeVesselId === null || (r.altitudeRadar >= LOW_M && !(r.docking && Math.abs(r.docking.axial) < NEAR_PORT_M));
  };

  /** The cockpit's screens show the pages they showed. */
  const carry = (from: PictureStage, to: PictureStage): void => {
    const a = from.features.cockpitControls;
    const b = to.features.cockpitControls;
    for (let i = 0; i < Math.min(a.displayCount, b.displayCount); i++) b.setPage(i, a.page(i));
    const before = from.features.map;
    const map = to.features.map;
    map.setDebrisOrbits(before.debrisOrbits);
    if (before.selectedNodeId !== null) map.selectNode(before.selectedNodeId);
  };

  /** What is under way is not wanted any more: it stops at its next step. */
  const overtake = (): number => {
    turn++;
    fault = null;
    const waited = waiters;
    waiters = [];
    for (const w of waited) w.resolve();
    return turn;
  };

  const goesOnWith = (mine: number): void => {
    if (mine === turn && !stopped) return;
    throw fault ? fault.of : new Overtaken();
  };
  const change = async (to: GraphicsTier, mine: number): Promise<void> => {
    const still = async <T>(step: Promise<T>): Promise<T> => {
      const value = await step;
      goesOnWith(mine);
      return value;
    };
    let stage: PictureStage | null = null;
    const asked = performance.now();
    const step = stepClock(to);
    try {
      await still(Promise.resolve());
      const module = await still(source.load(to));
      const from = now;
      stage = await makeStage(module, from.gpu);
      goesOnWith(mine);
      step('made');
      const { shaders } = stage.picture.work;
      shaders.paceBy?.(nextTurn);
      stage.furnish(scene!);
      for (const f of stage.features.list) {
        await still(stage.add(f));
        await still(nextTurn());
      }
      step('its features started');
      await still(stage.startProfile(scene!));
      const { renderer } = stage.picture;
      await still(renderer.warm());
      step('its profile and its pipelines');
      other = { stage, part: 'hidden' };
      const there = (): boolean => (!missed && renderer.isIdle()) || (hurried && performance.now() - asked > ASKED_WAIT_S * 1000);
      if (to === 'full') {
        stage.share(HIDDEN_SHARE);
        await still(when(there, ARRIVING_WAIT_S));
        stage.share(1);
        step('unseen, with few pixels');
      }
      do {
        stoodBack = false;
        const drawn = g.frames + 2 * HIDDEN_EVERY;
        await still(when(() => g.frames >= drawn && there(), ARRIVING_WAIT_S));
        step('unseen, whole');
        // (Last, and only until it can be seen: its full maps may come long after.)
        deps.arrivals.nextPicture(stage.features);
        await still(when(() => hurried || deps.arrivals.nextPictureReady(), PLACE_WAIT_S));
        step('the place the player is at');
      } while (stoodBack);
      await still(when(() => hurried || calm(), CALM_WAIT_S));
      step('waited for a calm moment');
      carry(from, stage);
      other = { stage, part: 'beside' };
      await still(nextFrame());
      await still(nextFrame());
      now = stage;
      shaders.paceBy?.(null);
      deps.arrivals.nextPicture(stage.features, true);
      other = { stage: from, part: 'goes' };
      easing = { ev: from.picture.renderer.exposureInfo().ev100, left: EXPOSURE_S };
      floorFor = 0;
      shown();
      await show(stage, FADE_MS);
      if (other?.stage === from) other = null;
      dropQuietly(from);
    } catch (e) {
      if (stage && stage !== now) {
        if (other?.stage === stage) other = null;
        deps.arrivals.nextPicture(null);
        dropQuietly(stage);
      }
      if (!(e instanceof Overtaken)) throw e;
    }
  };
  const shown = (): void => {
    document.documentElement.dataset['graphics'] = now.kind;
    if (scene) scene.gpu = now.gpu;
    if (now.kind === 'lite') deps.picture.visits.note({ cls: deps.picture.device.cls, held: false });
  };

  /** The full renderer is not for this device, on this page at least. */
  const giveUpFull = (why: string): void => {
    goesOn = false;
    if (best === 'lite') return;
    best = 'lite';
    gone = why;
  };
  const begin = (to: GraphicsTier, hurry: boolean): Promise<void> => {
    hurried = hurry;
    if (changing && goingTo === to) return changing;
    const mine = overtake();
    const before = changing?.catch(() => undefined);
    goingTo = to;
    const run = (async () => {
      await before;
      await change(to, mine);
    })().finally(() => {
      if (changing === run) changing = goingTo = null;
    });
    changing = run;
    return run;
  };
  /** (Over a lost card anything may fail, before the browser says so: that is not the renderer's fault, and `lost` answers it.) */
  const isLost = (gpu: GpuHandle): Promise<boolean> => Promise.race([gpu.lost.then(() => true), after(LOSS_HEARD_MS).then(() => false)]);
  const failedToChange = (to: GraphicsTier, on = now.gpu) => async (e: unknown): Promise<void> => {
    if ((await isLost(on)) || stopped) return;
    const words = e instanceof Error ? e.message : String(e);
    if (to === 'full') giveUpFull('The full graphics did not start on this device. Lite graphics are used until the page is loaded again.');
    deps.reportError(`the ${to} renderer did not start: ${words}`);
  };
  const backToLite = (why: string): void => {
    giveUpFull(why);
    void begin('lite', true).catch(failedToChange('lite'));
  };

  const regain = async (): Promise<void> => {
    if (document.hidden) await new Promise<void>((seen) => document.addEventListener('visibilitychange', () => seen(), { once: true }));
    const until = performance.now() + REGAIN_MS;
    const step = stepClock('after a loss');
    let gpu: GpuHandle | null = null;
    while (!gpu) {
      try {
        gpu = await source.regain();
      } catch (e) {
        if (performance.now() > until) throw e;
        await after(REGAIN_EVERY_MS);
      }
    }
    const dead = now;
    step('another device');
    const module = await source.load('lite');
    step('the program of lite');
    const stage = await makeStage(module, gpu);
    step('made');
    stage.furnish(scene!);
    // (Nothing is drawn meanwhile: they start side by side.)
    const started = Promise.all(stage.features.list.map((f) => stage.add(f)));
    started.catch((e: unknown) => {
      if (now === stage && !blind) deps.reportError(`the lite renderer is not whole: ${e instanceof Error ? e.message : String(e)}`);
    });
    await Promise.race([started, after(REGAIN_PARTS_MS)]);
    step('its features started');
    await stage.picture.renderer.warm();
    step('its pipelines');
    if (stopped) {
      dropQuietly(stage);
      return;
    }
    carry(dead, stage);
    now = stage;
    blind = false;
    easing = null;
    shown();
    watch(gpu);
    void show(stage, 0);
    dropQuietly(dead);
  };

  const lost = (gpu: GpuHandle, words: string): void => {
    if (gpu !== now.gpu || stopped || !g.running) return;
    const t = performance.now();
    const again = lostAt !== null && t - lostAt < AGAIN_MS;
    lostAt = t;
    if (scene === null || !g.up || deps.loading.active || again) {
      // (Lost and lost again: the next page holds less.)
      if (again) deps.memory.alive.lower();
      g.fail(words);
      return;
    }
    console.warn(`[app] ${words}`);
    blind = true;
    other = null;
    deps.arrivals.nextPicture(null);
    overtake();
    fade?.cancel();
    giveUpFull('The browser lost the graphics card on this visit. Lite graphics are used until the page is loaded again.');
    regain().catch((e: unknown) => g.fail(`${words} No other was given: ${e instanceof Error ? e.message : String(e)}`));
  };
  const watch = (gpu: GpuHandle): void => {
    void gpu.lost.then((words) => lost(gpu, words));
    gpu.onOutOfMemory(() => {
      if (gpu !== now.gpu || blind) return;
      const why = 'The graphics card ran out of memory. Lite graphics are used until the page is loaded again.';
      if (now.kind === 'full') backToLite(why);
      else if (goingTo === 'full') {
        // (Both are held while the full one is made: that is when it is most likely, and what did not fit would be missing.)
        other = null;
        overtake();
        giveUpFull(why);
      }
    });
  };

  /** What this visit says of the device, and whether the full renderer is begun or given up. */
  const judge = (f: GameFrame): void => {
    if (g.performance?.running) return;
    if (now.kind === 'full' && !deps.loading.active && g.frames % READY_EVERY === 0) {
      // (Its program is here before the card can be lost, and the player's craft is built: that is no moment to wait for either.)
      const parts = [...new Set(f.shown.vessels.find((v) => v.id === f.shown.activeVesselId)?.parts.map((p) => p.def))].sort();
      if (readyFor !== parts.join()) {
        readyFor = parts.join();
        source
          .load('lite')
          .then((m) => m.ahead?.(deps.defs, parts, deps.reportError))
          .catch(() => undefined);
      }
    }
    const { pace } = now.picture;
    const slow = pace.atFloor() && now.graphics?.calibration.running() !== true;
    floorFor = slow ? floorFor + f.realDt : 0;
    if (floorFor > FLOOR_S && !changing) {
      floorFor = 0;
      if (now.kind === 'full' && source.device.cls === 'desk-full' && source.changes) {
        source.visits.note({ fell: 'desk-full' });
        backToLite('Full graphics were too much for this graphics card. Lite graphics are used until the page is loaded again.');
      } else if (now.kind === 'lite') source.visits.note(source.device.cls === 'P1' ? { held: false } : { fell: source.device.cls, held: false });
    }
    if (now.kind === 'lite' && !f.inMenu) {
      heldFor = pace.steady() ? heldFor + f.realDt : 0;
      if (heldFor > HELD_S) {
        heldFor = -Infinity;
        source.visits.note({ held: true });
      }
    }
    if (!goesOn || changing || deps.loading.active || (g.begin?.starting().length ?? 0) > 0) return;
    controlFor += f.realDt;
    const waiting = deps.arrivals.report().some((row) => (row.moment === 'clickable' || row.moment === 'controllable') && row.inAt === null);
    if (controlFor < AFTER_CONTROL_S || (waiting && controlFor < PLACES_WAIT_S)) return;
    goesOn = false;
    void begin('full', false).catch(failedToChange('full'));
  };

  return {
    get now() {
      return now;
    },
    get blind() {
      return blind;
    },
    get best() {
      return best;
    },
    get gone() {
      return gone;
    },
    begin(made) {
      scene = made;
      watch(now.gpu);
      if (now.kind === 'lite') source.visits.note({ cls: source.device.cls, held: false });
    },
    get settled() {
      return !goesOn && !changing && !blind;
    },
    async trial(tier) {
      goesOn = false;
      if (blind) return;
      if (tier !== now.kind) await begin(tier, true);
      else if (changing) {
        const coming = changing.catch(() => undefined);
        overtake();
        await coming;
      }
    },
    async use(tier) {
      goesOn = false;
      storeTier(tier, pageStorage());
      if (tier === 'full') {
        source.visits.note({ fell: null });
        if (best === 'full') gone = null;
      }
      if (blind || (tier === now.kind && !changing)) return;
      if (tier === now.kind) {
        // (The other one was on its way.)
        overtake();
        return;
      }
      const on = now.gpu;
      try {
        await begin(tier, true);
      } catch (e) {
        void failedToChange(tier, on)(e);
        throw e;
      }
    },
    draw(f, camera, observers) {
      const { renderer } = now.picture;
      if (easing) {
        const { targetEv100 } = renderer.exposureInfo();
        easing.left -= f.realDt;
        if (fade?.playState !== 'running') easing.ev += (targetEv100 - easing.ev) * (1 - Math.exp(-f.realDt * 2));
        renderer.setExposureOverride(easing.left > 0 ? easing.ev : null);
        if (easing.left <= 0) easing = null;
      }
      renderer.render(f.shown, camera, observers, f.realDt);
      unseenFor += f.realDt;
      waitedFor = g.menu?.stageHeld() ? waitedFor + f.realDt : 0;
      if (standsBack()) missed = stoodBack = true;
      if (other && (other.part !== 'hidden' || (!standsBack() && g.frames % (hurried ? HIDDEN_EVERY_ASKED : HIDDEN_EVERY) === 0))) {
        const beside = other.stage.picture.renderer;
        try {
          beside.setExposureOverride(renderer.exposureInfo().ev100);
          beside.render(f.shown, camera, observers, unseenFor);
          missed = false;
        } catch (e) {
          // (The one on the screen draws on. The one that is on its way out is only not seen fading.)
          const comes = other.part !== 'goes';
          other = null;
          if (comes) {
            overtake();
            fault = { of: e };
          }
        }
        unseenFor = 0;
      }
      const t = performance.now();
      const due = waiters.filter((w) => w.ready() || t > w.until);
      if (due.length > 0) {
        waiters = waiters.filter((w) => !due.includes(w));
        for (const w of due) w.resolve();
      }
      judge(f);
    },
    async overcomes() {
      await isLost(now.gpu);
      return blind && g.running;
    },
    stop() {
      stopped = true;
      fade?.cancel();
      overtake();
      other = null;
      dropQuietly(now);
    },
  };
}

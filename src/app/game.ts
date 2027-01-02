/**
 * The game: the parts (gamePart.ts) put together over the page's session, and the loop that hands every frame from one to
 * the next, as ARCHITECTURE draws it:
 *
 *   input -> the map and the controls -> the simulation -> the camera -> the HUD -> the sound -> the picture -> the shell
 *
 * Kept here: the input, what the link to the shared universe flies with, the ground, THE PAGE'S OWN SESSIONS (they are made in this file and
 * nowhere else), the sound, the order of a frame, and what happens when a frame can no longer be drawn.
 *
 * The parts are made in the order in which they need each other: the start puts the title on the page; the picture makes its
 * renderer beside the ground; the HUD is mounted before the features are made, for the map's panel lies over it; and the
 * first look is taken when everything stands. Two test facilities live in the loop and write no simulation state: picture
 * stops (watching.ts) and frame-exact capture (the render core draws exactly N of this file's frames and holds the last;
 * the loop skips its frame while the core holds).
 */
import type { ButtonAction } from '@/core/contracts/controls';
import type { ScenarioDef } from '@/core/contracts/defs';
import type { SimSnapshot } from '@/core/contracts/sim';
import { planBodiesOf, workerProvider } from '@/client/planning';
import { followedVesselOf } from '@/core/access/snapshotAccess';
import { startWorker } from '@/core/pageWorker';
import { createInputSystem, installUnloadGuard } from '@/input';
import { createPerformance } from '@/perf/game';
import { createSession, rehearse, type SessionOptions } from '@/session';
import { createRegionHeights } from '@/terrain/region';
import { shouldGuardUnload } from '@/shell';
import { afterJobs } from './afterJobs';
import { createEmbodiment } from './embodiment';
import { createEnding } from './ending';
import { createFlightSwitch } from './flightSwitch';
import { gameFace, type Game } from './gameFace';
import { MAX_FRAME_SECONDS, nothingYet, type GameCore, type GameDeps, type GameFrame, type GameScene, type GameSlots } from './gamePart';
import { createGoalDesk } from './goalDesk';
import { createHandPlaces } from './handPlace';
import { createHomeHeights, homeTerrainBodies } from './homeHeights';
import { createHudPart } from './hudPart';
import { createPicturePart } from './picture';
import { createBegin } from './start/begin';
import { createGameSound } from './start/gameSound';
import { createFirmGround } from './start/firmGround';
import { createGround } from './start/ground';
import { taskTurn } from './taskTurn';
import { createFrameTimings } from './timing';
import { createWatching } from './watching';

export type { Game } from './gameFace';
export type { GameDeps } from './gamePart';
export type { BootTimeline, LongInterval } from './start/bootLog';

/** Vertices of the collision surface under a pad that one frame prepares for a launch (about 3 ms of a desktop core): in one piece it holds the launch key's task for half a second. */
const LAUNCH_SLICE_VERTICES = 1024;

/** Every part of the game (gamePart.ts): one that is left out here is not there, and the others run. */
export const SLOTS: GameSlots = {
  begin: createBegin,
  picture: createPicturePart,
  embodiment: createEmbodiment,
  hud: createHudPart,
  goalDesk: createGoalDesk,
  watching: createWatching,
  performance: createPerformance,
};

/**
 * Make the game. WHERE A SESSION IS LET GO, IT IS DISPOSED: here when the game cannot be made after its session exists (the
 * renderer's creation fails, the start's ground is refused); when a frame throws; in `Game.stop()`, which the page calls
 * when it goes.
 */
export async function createGame(deps: GameDeps, slots: GameSlots = SLOTS): Promise<Game> {
  let session: { dispose(): void } | null = null;
  try {
    return await buildGame(deps, slots, (made) => (session = made));
  } catch (e) {
    (session as { dispose(): void } | null)?.dispose();
    throw e;
  }
}

async function buildGame(deps: GameDeps, slots: GameSlots, onSession: (session: { dispose(): void }) => void): Promise<Game> {
  const { canvas, defs, scenarioId, settings, reportError, loading } = deps;
  const places = createHandPlaces(defs);
  // Windowed and uncaptured unless asked for: every key works without the keyboard lock.
  const input = createInputSystem(canvas, { scheme: places.craft, captureKeyboard: settings.captureKeyboard });
  const from = performance.now();
  const link = deps.menu?.entry.link ?? null;
  if (link) onSession(link);

  let latest: SimSnapshot | null = null;
  const g: GameCore = {
    deps,
    input,
    places,
    timings: createFrameTimings(),
    link,
    homeBodies: deps.menu ? homeTerrainBodies(defs) : [],
    turn: taskTurn(),
    from,
    ...nothingYet(settings),
    notify: (message, tone) => g.hud?.hud.notify(message, tone),
    ...createEnding(deps, () => g, () => scene),
    bootStep: (name, since) => void performance.measure(`app.boot.${name}`, { start: since, end: performance.now() }),
  };

  g.begin = slots.begin?.(g) ?? null;
  const ground = createGround(g);
  if (deps.menu) {
    g.terrain = await ground;
    g.heights = createHomeHeights(g.terrain, g.homeBodies, reportError);
    // (The page's own sessions decide themselves where the ground is: they have the authority as it is.)
    const region = createRegionHeights(g.terrain, defs);
    g.footing = region.terrain;
    g.begin?.groundIn(g.terrain, g.heights, createFirmGround(defs, region));
    void link
      ?.flightReady({
        defs,
        terrain: g.footing,
        ground: { sets: g.homeBodies.map((id) => defs.bodies[id]!.terrain!.tileset), bakeOf: (set) => deps.delivery.bakeOf(set) },
        planner: () => workerProvider(startWorker((Worker) => new Worker(new URL('../client/planning/worker.ts', import.meta.url), { type: 'module' })), planBodiesOf(defs)),
      })
      .catch((e: unknown) => reportError(`universe: ${e instanceof Error ? e.message : String(e)}`));
    g.bootStep('the height authority (it reads nothing at its creation)', from);
  }
  const gpu = await deps.gpu;
  g.picture = (await slots.picture?.(g, gpu)) ?? null;
  g.begin?.rendererMade();

  // ------------------------------------------------------------------------------------------- the session
  const terrain = (g.terrain = await ground);
  if (!deps.menu) g.bootStep("the height authority (the launch systems' pyramids)", from);
  const sessionFrom = performance.now();
  // On the menu path a launch is answered in slices, one per `advance` (the loop advances the session from the title on), and
  // the craft's analysis is the menu's own where its cards have made it.
  const launches: Pick<SessionOptions, 'launchSliceVertices' | 'vehicleFacts'> = { launchSliceVertices: LAUNCH_SLICE_VERTICES, vehicleFacts: (vehicle) => g.menu?.vehicleFacts(vehicle) ?? null };
  // (The menu's scene stands at the shared universe's hour where the server has said it: the same sun as on the pads there.)
  const liveUt = link?.liveUt() ?? null;
  const scenario: ScenarioDef = liveUt !== null ? { ...defs.scenarios[scenarioId]!, startUt: liveUt } : defs.scenarios[scenarioId]!;
  const home = createSession({ ...defs, scenarios: { ...defs.scenarios, [scenarioId]: scenario } }, scenarioId, { terrain, ...(deps.menu ? launches : {}) });
  onSession({
    dispose() {
      link?.dispose();
      home.dispose();
    },
  });
  const sim = createFlightSwitch(home);
  loading.update('sim', { detail: 'ground under the vehicle for the physics' });
  const simReady = home.ready.then(() => {
    loading.finish('sim', { detail: 'ready' });
    g.bootStep('the session (made and ready)', sessionFrom);
    // A start that is not on a pad is headed by its craft, as the snapshot names it (`peek` drains no event).
    const craft = scenario.start.kind === 'pad' ? null : followedVesselOf(sim.peek());
    if (craft) loading.setHeading(scenario.name, craft.name);
  });

  // --------------------------------------------------------------------------------------------- the scene
  const sound = createGameSound(g);
  const { audio } = sound;
  const scene: GameScene = Object.assign(g, {
    terrain,
    footing: g.footing ?? terrain,
    gpu,
    home,
    sim,
    scenario,
    audio,
    snapshot(): SimSnapshot {
      if (!latest) throw new Error('the game has not taken its first look yet');
      return latest;
    },
    makeSession: (made: string | ScenarioDef) => (typeof made === 'string' ? createSession(defs, made, { terrain }) : createSession({ ...defs, scenarios: { ...defs.scenarios, [made.id]: made } }, made.id, { terrain })),
    rehearse: (launch: Parameters<GameScene['rehearse']>[0]) => rehearse(defs, scenarioId, { terrain, ...launches, launch, presses: 1 }),
  });
  g.begin?.sessionMade(scene);
  g.hud = slots.hud?.(scene) ?? null;
  g.embodiment = slots.embodiment?.(scene) ?? null;
  g.picture?.furnish(scene);
  g.watching = slots.watching?.(scene) ?? null;
  // (Without its start nothing is held for the picture: the features start one after the other and the scenario is flown.)
  const starts = g.begin ? g.begin.start() : Promise.resolve(g.picture?.startAll()).then(() => loading.abort());
  await Promise.all([starts, sound.start(), simReady]);
  await g.begin?.warm();
  g.goalDesk = slots.goalDesk?.(scene) ?? null;

  // --------------------------------------------------------------------------------------------- the frame
  latest = sim.snapshot();
  g.view = g.embodiment?.look() ?? null;
  if (deps.menu && slots.performance) {
    const test = (g.performance = slots.performance(scene));
    deps.menu.entry.settings.performance = { open: () => test.open(), unavailable: () => test.unavailable() };
  }
  if (g.deterministic) g.picture?.renderer.setDeterministic(true);
  let last = performance.now();
  const { timings } = g;
  const inFlight = (): boolean => !g.leaving && deps.menu?.entry.leaving !== true && shouldGuardUnload(scene.snapshot());
  const removeGuard = installUnloadGuard(inFlight);
  g.begin?.loopBegins();

  const frame = (now: number): void => {
    const displayMs = now - last;
    // (Not the frames the render core draws in one task for a frame-exact capture.)
    if (!g.picture?.renderer.holding) {
      timings.interval(displayMs);
      g.begin?.interval(now, displayMs);
    }
    last = now;
    const functionFrom = performance.now();
    // The whole frame function is the CPU line of the frame budget.
    const perf = g.picture?.renderer.context.perf;
    perf?.cpuBegin('frame');
    timings.begin();

    // Under the loading screen the keys do nothing: a Space pressed while waiting must not fire a stage.
    const held = loading.active && !g.menu;
    const seat = held ? { place: null, person: null } : (g.embodiment?.take(now) ?? places.at(scene.snapshot(), { lever: 0, planned: false, idle: true }));
    const sampled = input.sample(now / 1000, seat);
    const f: GameFrame = {
      now,
      realDt: g.deterministic ? 1 / 60 : Math.min(MAX_FRAME_SECONDS, Math.max(0, displayMs / 1000)),
      displayMs,
      held,
      inMenu: g.menu?.owns ?? false,
      input: held ? { ...sampled, pressed: new Set<ButtonAction>(), ui: new Set<never>() } : sampled,
      flightMenuPressed: false,
      advancing: false,
      shown: scene.snapshot(),
      menuCamera: null,
    };
    g.embodiment?.input(f);
    g.hud?.input(f);
    g.goalDesk?.input(f);
    // Esc: on the menu path the shell's flight menu, over the live flight (nothing pauses in a universe); on the direct
    // path the local pause, which holds this session's simulation.
    f.flightMenuPressed = f.input.pressed.has('flightMenu');
    if (f.flightMenuPressed && !g.menu) g.paused = !g.paused;
    timings.mark('input');

    if (g.watching?.shot(f)) {
      const functionMs = workDone(functionFrom);
      // (A shot of the calibration has the renderer pinned; the performance test wants the pace a player has.)
      if (g.performance?.scene()) g.picture?.drawn(f, functionMs);
      g.frames++;
      g.performance?.frame(f, functionMs);
      deps.onFrameDone();
      return;
    }
    g.picture?.steer(f);
    g.embodiment?.steer(f);
    timings.mark('controls');

    f.advancing = !g.paused && !held && (g.watching?.stoppedAt ?? null) === null;
    g.begin?.join(f);
    if (f.advancing) {
      sim.advance(f.realDt, g.goalDesk?.onControlTick ?? g.embodiment?.assist.onControlTick);
      // (The menu's scene keeps the live hour while the pilot is away.)
      if (sim.active !== home) home.advance(f.realDt);
    }
    f.shown = latest = sim.snapshot();
    g.watching?.frame(f);
    g.goalDesk?.frame(f);
    timings.mark('sim');
    // The scripted pilot's control ticks and its look after the frame ran inside that span: they are the test driver's.
    timings.shift('sim', 'pilot', g.goalDesk?.pilot.takeMs() ?? 0);

    g.begin?.present(f);
    g.embodiment?.view(f);
    g.goalDesk?.view();
    timings.mark('views');
    g.embodiment?.frame(f);
    g.hud?.frame(f);
    timings.mark('hud');
    if (g.view) audio.update({ snapshot: f.shown, listener: g.view.listener, realDt: f.realDt, warpFactor: latest.warp.factor, paused: g.paused || held });
    timings.mark('audio');
    g.picture?.frame(f);
    g.begin?.drawn();
    timings.mark('render');
    // The shell's own frame (its screens read the stores), inside the CPU line.
    g.begin?.shell(f);
    timings.mark('shell');
    const functionMs = workDone(functionFrom, f);
    g.picture?.drawn(f, functionMs);
    g.begin?.spare(functionMs);
    g.frames++;
    g.performance?.frame(f, functionMs);
    deps.onFrameDone();
  };

  /** The end of a frame's own work, ms of it. `f`: a frame of the game's own scene. */
  const workDone = (functionFrom: number, f?: GameFrame): number => {
    timings.end(g.frames, frameNote);
    g.picture?.renderer.context.perf.cpuEnd('frame');
    if (f) g.begin?.frame(f);
    const functionMs = performance.now() - functionFrom;
    g.begin?.ended(functionMs);
    return functionMs;
  };

  /** What the timings keep with a slow or traced frame. */
  const frameNote = (): string => {
    const s = scene.snapshot();
    const r = s.readouts;
    return `${g.view?.camera.kind ?? 'no view'} thr ${s.appliedControls.throttle.toFixed(2)} thrust ${(r.thrust / 1000).toFixed(0)} kN warp ${s.warp.factor} alt ${(r.altitudeAsl / 1000).toFixed(1)} km vessels ${s.vessels.length}`;
  };

  // (With a picture the loss of the card is its to get over: device/pictures.ts.)
  if (!g.picture) void gpu.lost.then((words) => g.fail(words));

  const loop = (now: number): void => {
    if (!g.running) return;
    if (g.picture?.renderer.holding) {
      // A frame-exact capture is being made or is on screen: nothing of the game moves; the display's frames still count.
      last = now;
      deps.onFrameDone();
      requestAnimationFrame(loop);
      return;
    }
    if (g.picture && !g.picture.due(now)) {
      requestAnimationFrame(loop);
      return;
    }
    try {
      frame(now);
      // What the frame left to run after it in this task: a launch that was seated inside `advance` is acted on there.
      const ended = performance.now();
      const number = g.frames - 1;
      afterJobs(() => timings.after(number, performance.now() - ended));
    } catch (e) {
      const words = `frame: ${e instanceof Error ? e.message : String(e)}`;
      void Promise.resolve(g.picture?.overcomes() ?? false).then((goesOn) => (goesOn ? requestAnimationFrame(loop) : g.fail(words)));
      return;
    }
    requestAnimationFrame(loop);
  };
  g.up = true;
  requestAnimationFrame(loop);

  return gameFace(scene, {
    frame: () => frame(performance.now()),
    inFlight,
    stop() {
      g.running = false;
      removeGuard();
      sound.unlisten();
      for (const part of [g.performance, g.begin, g.watching, g.goalDesk, g.embodiment]) part?.stop?.();
      g.heights?.release();
      input.dispose();
      g.hud?.stop?.();
      audio.dispose();
      g.picture?.stop?.();
      // The flight is let go: its terrain holds are given back, so that the next flight of this page's height authority is
      // refused nothing for them. Last: nothing above reads the session any more.
      link?.dispose();
      home.dispose();
    },
  });
}

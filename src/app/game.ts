/**
 * The game: every subsystem attached through its contract and driven by one frame loop, exactly as
 * ARCHITECTURE section 5 draws a frame:
 *
 *   input  = inputSystem.sample()
 *   map    = mapView.update(lastSnapshot, lastCamera, sim.commands, input.pointer, cssSize)   (map view only)
 *   ctl    = controller.update(input, lastSnapshot, sim.commands, realDt, { view, pointerCaptured: map.consumed })
 *   cockpit.cyclePage(i) for each 'mfdCycle:i'
 *   sim.setControls(ctl); sim.advance(realDt, onControlTick)          (the test pilot acts in the control ticks)
 *   snapshot = sim.snapshot()
 *   view   = viewManager.update(snapshot, cameraInput(input, map), realDt, input.pressed)   (camera, observers, listener)
 *   hud.update(snapshot, camera, realDt)                               (also renders the navball texture)
 *   audio.update({ snapshot, listener, realDt, warpFactor, paused })
 *   renderer.render(snapshot, camera, observers, realDt)
 *
 * The snapshot is the only thing that flows from the simulation to presentation; ControlInputs and
 * PlayerCommands are the only things that flow back. This file never reaches into a subsystem's internals.
 *
 * Loading (loading.ts shows it): the frame loop starts as soon as every subsystem exists and runs UNDER the
 * loading screen, with the simulation held at the scenario's first instant and the controls ignored, until
 * the view at the start position is final (`viewPending` below is empty): every render feature idle (every tile
 * the camera's selection wants resident, nothing fading, sky data and probe in place, tables built, textures
 * loaded), no shader module compiling, no terrain load of the simulation outstanding, the exposure at
 * its target (or no longer adapting quickly), for SETTLE_FRAMES consecutive frames. Then the screen fades and
 * the game begins. Before the first frame the loop waits for `renderer.warm()`: the pipelines the core and the
 * features started ahead exist by then (the loading screen counts them), so the first frames compile none.
 *
 * THE STARTS ARE STAGED ON THE MENU PATH (stagedStart.ts, startStages.ts; the cold start's T1): the features the
 * title's picture is drawn with - terrain, ocean, sky, atmosphere - start before the first frame, side by side,
 * and the first frame waits for the pipelines that picture draws with alone (the core's, the terrain's, the sky's,
 * the air's: `renderer.warm({ first })`; the ocean begins its near sea after its first frame); the craft, the
 * pads, the effects, the cabin and the map start behind it, one at a time with a frame between two, and the title's key waits for all of them. The
 * direct path starts every feature before its first frame, one after the other, as its pages were recorded.
 *
 * Two test facilities live in the loop and write no simulation state: picture stops (pictureStops.ts: the
 * simulation is held in the frame a named moment of the flight is reached, until the spec has its pictures)
 * and frame-exact capture (`renderExact`: the render core renders exactly N of this file's frames at the fixed
 * step and holds the last; the loop skips its frame while the core holds).
 */
import type { ButtonAction, ControlInputs } from '@/core/contracts/controls';
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import type { CameraState, ViewMode } from '@/core/contracts/render';
import type { LocalUniverse } from '@/core/contracts/session';
import type { SimSnapshot } from '@/core/contracts/sim';
import type { MapUpdateResult } from '@/core/contracts/ui';
import type { GpuHandle } from '@/core/gpu/device';
import { createAudioEngine, type GameAudioEngine } from '@/audio';
import { followedVesselOf } from '@/core/access/snapshotAccess';
import { padLocationOf } from '@/core/defs/sites';
import { latLonToDir } from '@/core/geo/cubeSphere';
import { VESSEL_DISC_RADIUS } from '@/sim/island/terrainPolicy';
import { buildAudioListener, buildLodObservers, createCameraInputMapper, createChaseRig, createCockpitRig, createMapRig, createPortRig, createViewManager, smoothBlend, vesselComRoot, type ChaseRig, type CockpitRig, type ViewFrame, type ViewManager } from '@/camera';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { Quat } from '@/core/math/quat';
import type { TileSource } from '@/core/contracts/terrain';
import { refusalWords } from '@/gate/refusal';
import { FlightLossWatch } from '@/pilot/flightLoss';
import { spanText } from '@/core/spans';
import { pageStorage, shouldGuardUnload, type BootProgress, type GraphicsHost, type SettingsHost } from '@/shell';
import type { CinemaOptions, CinemaState, ExactFrame } from '@/core/contracts/testApi';
import { createFlightController, createInputSystem, DEFAULT_BINDINGS, DEFERRED_ACTIONS, installUnloadGuard, keyHelpEntries, type FlightController, type InputSystem, type UiAction } from '@/input';
import { cockpitLayouts } from '@/render/cockpit/layout';
import type { TextureUploadFrame } from '@/render/core';
import { createMapView } from '@/map';
import { createSession, rehearse } from '@/session';
import { createTerrainProvider, type TerrainAuthority } from '@/terrain';
import type { IntakeStats } from '@/terrain/intake';
import { createDockingCard, createFriendsHud, createGuideCard, createHud, createMfdPainter, createNavballRenderer, HUD_OBSTACLE_SELECTOR, type HudImpl, type NavballRendererImpl } from '@/ui';
import { axisKeyOf, createFlightAssist, keyOf } from './assist';
import { runToRest } from './cameraRest';
import { createCinema } from './cinema';
import type { Delivery } from './delivery';
import { createDocking } from './docking';
import { rankedOrder, timedFeature } from './featureTiming';
import { createFriends, TIME_RULES } from './friends';
import type { GpuBallast } from './ballast';
import type { AppGraphics } from './graphics';
import type { FullPicture, PictureFeatures, PictureModule, PictureRenderer, PictureWork } from './picture';
import { createStageFade } from './stageFade';
import { handOverPresented } from './handOverView';
import { holdHomeHeights, homeTerrainBodies, type HomeHeights } from './homeHeights';
import { joinLink } from './joinLink';
import { createLaunchRehearsal, type LaunchRehearsalReport } from './launchRehearsal';
import type { LoadingReport, LoadingScreen, StepProgress } from './loading';
import { createFlightSwitch, type FlightSwitch } from './flightSwitch';
import { stoppedScreen, type ComeBack, type FlightBefore, type LastScreen } from './comeBack';
import { createFlightNotice, NO_LINK } from './linkNotice';
import { createMenuHost, type MenuHost } from './menu';
import { createUniverseLink, noUniverse, type UniverseLink, type UniversePlatform } from './universeLink';
import { ROLLED_BACK } from '@/client/net';
import { createNameplates } from './nameplates';
import { createPendingSession } from './pendingSession';
import { mixAbout } from './poseMath';
import { createPictureStops, type PictureStop, type PictureStopHit } from './pictureStops';
import { seatName } from './seat';
import { createPilotDriver, type PilotDriver } from './pilot';
import type { AppSettings } from './settings';
import type { SoundSettings } from './sound';
import { stageStarts, type StartStage } from './stagedStart';
import { keyPipeline, titlePicturePipeline } from './startStages';
import { createStatusLine } from './statusLine';
import { taskTurn } from './taskTurn';
import { storeTier, withoutTier } from './tier';
import { withTiers } from './tierSettings';
import { createFrameTimings, type FrameTimings } from './timing';

/** Longest frame step handed to the simulation and the presentation, s. */
export const MAX_FRAME_SECONDS = 0.1;
/** Vertices of the collision surface under a pad that one frame prepares for a launch (the session's own figure: about 3 ms of a desktop core). */
const LAUNCH_SLICE_VERTICES = 1024;
/**
 * Milliseconds a frame for writing textures that have arrived (the mesh store writes them in pieces of this
 * budget). WHERE FRAMES ARE WATCHED - the title, the hub and its screens, a turntable, a transit's camera
 * flight, a flight - the mesh store's own 2 ms; ONLY WHILE A TRANSIT HOLDS above its pad (the picture waits for
 * the craft anyway) more ("while a transit holds or a loading screen is
 * up"). Builder 3 had the larger budget for the whole menu: on the turntable the craft's full maps then went
 * in at 4 to 8.6 megapixels in single frames, 24 display intervals of 33 ms or more with frame functions of 10
 * to 43 ms (the legs of run l1, the dev server, 2560 x 1440).
 */
const WATCHED_TEXTURE_UPLOAD_MS = 2;
const HELD_TRANSIT_TEXTURE_UPLOAD_MS = 8;
/** Seconds the menu stage's cross-fade takes ("about a third of a second"). */
const STAGE_FADE_S = 0.33;
/** Microtask hops after a frame function before its task is taken for over: a chain of promise continuations that deep is measured whole. */
const AFTER_FRAME_HOPS = 24;
/** Frames between two hand-overs of the HUD's panel boxes to the map view (its labels keep clear of them). */
const OBSTACLE_INTERVAL = 10;

/** Consecutive frames with nothing pending before the loading screen fades (a stable picture, not one lucky frame). */
export const SETTLE_FRAMES = 12;
/**
 * A frozen start (`?deterministic=1&paused=1`): the rig steps of CAMERA_REST_STEP seconds the camera is given
 * within one frame to come to rest (4000 steps are 67 s of the rigs' time; the chase rig's approach and the
 * couch's sway need a few hundred), and the input it gets meanwhile.
 */
const CAMERA_REST_STEPS = 4000;
const CAMERA_REST_STEP = 1 / 60;
const NEUTRAL_CAMERA_INPUT = { yaw: 0, pitch: 0, zoom: 1 };
/** The exposure counts as settled within this many EV of the meter's target... */
const EXPOSURE_SETTLED_EV = 0.25;
/**
 * ...or, further off, once it no longer moves towards it faster than this, EV per second: the eye-like dark
 * adaptation of the renderer (a tenth of a stop per second below EV -3) is the camera's behaviour, not loading,
 * and an exposure that stands still (an override, a floor) must never hold the screen.
 */
const EXPOSURE_MOVING_EV_PER_S = 0.3;
/**
 * Tile uploads per frame while the loading screen is up (tiles, ms): nobody sees those frames, so the terrain's
 * own budget (8 tiles, 2 ms: it protects a frame of the flight) is lifted and put back at the reveal.
 */
const LOADING_UPLOAD_BUDGET = { tiles: 64, ms: 12 };
/** Words for the render packages on the loading screen. */
const PACKAGE_LABEL: Record<string, string> = { terrain: 'terrain', vehicle: 'vehicle and site', ocean: 'ocean', sky: 'sky', atmosphere: 'atmosphere and clouds', vfx: 'effects', cockpit: 'cockpit', map: 'map view' };

const NO_MAP: MapUpdateResult = { consumed: false };
const count = (n: number): string => Math.round(n).toLocaleString('en-US');

/**
 * The boot on the page's clock (ms since the navigation): the render core's making; each feature's start with
 * its stage - 'first': before the first frame (the menu path: the title's picture's features, side by side, so
 * their windows overlap; the direct path: every feature, one after the other), 'behind': behind the first frame,
 * one at a time - with the shader modules created in its window (side by side: by whoever) and how many were
 * still compiling when it was over; the boot pack (asked for, with the reader); the graphics profile (the table
 * and the canvas's settle begun at `from`, beside the starts; the canvas settled; the profile applied by `to`);
 * the wait for the pipelines made ahead of the first frame (`renderer.warm()` of what has started by then); the
 * first frame; the starts behind it from the first to the last; the moment the key is offered; the shader
 * modules created and compiling at each change (`[ms, created, compiling]`); and THE DISPLAY'S FRAME INTERVALS
 * from the first frame until FRAMES_AFTER_KEY_MS after the key is offered (`[the frame's time, its interval]`).
 */
export interface BootTimeline {
  core: { from: number; to: number; shaderModules: number };
  features: { id: string; package: string; stage: StartStage; from: number; to: number; shaderModules: number; compilingAtEnd: number }[];
  bootPack: { from: number; to: number } | null;
  graphics: { from: number; settledAt: number | null; to: number } | null;
  warm: { from: number; to: number } | null;
  firstFrame: number | null;
  behind: { from: number; to: number } | null;
  play: number | null;
  compilations: [number, number, number][];
  frames: [number, number][];
}
/** How long after the key is offered the boot's timeline keeps the display's frame intervals, ms (the home bodies' heights are asked for at the offer). */
const FRAMES_AFTER_KEY_MS = 6000;

/** A display interval counts as long from here, ms (two periods of a 60 Hz display: a frame the display showed twice). */
export const LONG_INTERVAL_MS = 33;
/** Long intervals kept (the latest). */
const LONG_INTERVALS = 512;

/**
 * A FRAME THAT CAME LATE, WITH WHAT THE PAGE KNOWS OF THE WAIT ("the page never stalls": no display interval of
 * 33 ms or more). Noted by the frame loop at the beginning of the
 * late frame, from counters it reads every frame: `...Before` is the value at the end of the frame before, the
 * other the value now, so their difference is what happened in the interval.
 */
export interface LongInterval {
  /** Frames presented before this one. */
  frame: number;
  /** The frame's time on the page's clock (the callback's time stamp), ms. */
  at: number;
  /** The display's interval that ended with this frame, ms. */
  ms: number;
  /** The menu's screen (the shell's state in its own words; null on the direct path) and the frames it has been on the page (1 = this is its first frame). */
  screen: string | null;
  framesOnScreen: number | null;
  /** What the height authority asked of its source and what the source has answered (reads and bytes). */
  heights: { asked: number; answeredBefore: number; answered: number; bytesBefore: number; bytes: number };
  /** The height authority's intake now (`terrain.diagnostics().intake`); null when the authority was given no turn. */
  intake: IntakeStats | null;
  /** Model textures: loads outstanding and loads begun so far. */
  textures: { pendingBefore: number; pending: number; totalBefore: number; total: number };
  /** Shader modules and pipelines created ahead: outstanding, and begun so far. */
  shaders: { pendingBefore: number; pending: number; totalBefore: number; total: number };
  /** Main-thread time of the frame function before this one, ms. */
  previousFrameMs: number;
  /** The slice of the launch's rehearsal taken after the frame before this one, if one was: its phase and its time, ms (launchRehearsal.ts). */
  rehearsal?: { phase: string; sliceMs: number };
  /**
   * What the mesh store handed to the GPU in the frames of the interval, by texture and by feature
   * (`MeshSystem.textureWrites`): each frame's bytes against its budget.
   */
  uploads: TextureUploadFrame[];
}

export interface GameDeps {
  canvas: HTMLCanvasElement;
  uiRoot: HTMLElement;
  gpu: GpuHandle;
  /** The renderer's chunk (picture.ts), asked for by the page's entry. */
  picture: Promise<PictureModule>;
  defs: DefLibrary;
  scenarioId: string;
  settings: AppSettings;
  /** The player's volume and mute (the Settings page writes them, the audio engine follows). */
  sound: SoundSettings;
  /**
   * Where the page reads its baked data from (delivery.ts: the packs of the endpoint document, or the plain
   * tile files of a page without one): the height authority's source, and the same description for the terrain
   * feature and its workers.
   */
  delivery: Delivery;
  /** The loading screen: createGame reports its steps to it and fades it when the view is final. */
  loading: LoadingScreen;
  /** Error sink (window.__test.errors and the console). */
  reportError: (message: string) => void;
  /** Called once per presented frame after the GPU work is submitted. */
  onFrameDone: () => void;
  /** What this tab was flying when its last page stopped, and what the next page is to take up. */
  comeBack: ComeBack;
  /** The loop has stopped for good: show the page's last screen; its button calls `leave`. */
  onFatal: (said: LastScreen, leave: () => void) => void;
  /**
   * THE MENU PATH: the shell over the live scene has the page from the title on, and a flight
   * begins where its transit hands over (menu.ts). The page's own universe is then its scene, and Practice.
   * Absent: THE DIRECT PATH, as before the menu existed (`?scenario=`, `&pilot=1`): the scenario is flown at once
   * behind the loading screen.
   */
  menu?: {
    /** The platform of the shared universe (universePlatform.ts), given how the page reloads itself; null: this page has no game server. */
    universe: ((reload: () => void) => UniversePlatform) | null;
    /** The boot's steps as the title's status line reports them (bootProgress.ts), and whether Play may open. */
    boot(): BootProgress;
    /** The settings the menu hosts beside its own (graphics.ts fills `graphics` when the model is built). */
    settings: SettingsHost;
    /** The cards' pictures, `id -> URL`. */
    cards: Readonly<Record<string, string>>;
    /** The shell is about to be put on the page: the page's first paint (the boot screen of index.html) goes. */
    mounting(): void;
    reducedMotion?: boolean;
    uiScale?: number;
  };
}

export interface Game {
  readonly defs: DefLibrary;
  readonly scenarioId: string;
  /** What flies now, whichever session it is. */
  readonly sim: FlightSwitch;
  /** The page's own universe: the menu's scene, Practice, the direct path's flight. */
  readonly home: LocalUniverse;
  /** The link to the shared universe; null on the direct path and on a page without a game server. */
  readonly link: UniverseLink | null;
  readonly terrain: TerrainAuthority;
  readonly renderer: PictureRenderer;
  readonly features: PictureFeatures;
  readonly work: PictureWork;
  /** The full renderer with what only a measurement of it reads; null on a page that draws with the lite one. */
  readonly full: FullPicture | null;
  readonly views: ViewManager;
  /** The chase rig (its framing: `offsets`, `autoAzimuth`, `roll`, `resetView()`). */
  readonly chase: ChaseRig;
  /** The cockpit rig (the seat the eye is in: `seatId`, `cycleSeat()`). */
  readonly cockpitRig: CockpitRig;
  readonly hud: HudImpl;
  readonly navball: NavballRendererImpl;
  readonly input: InputSystem;
  readonly controller: FlightController;
  readonly audio: GameAudioEngine;
  readonly pilot: PilotDriver;
  readonly timings: FrameTimings;
  /** The menu's host on the menu path (the shell, its camera, the transit); null on the direct path. */
  readonly menu: MenuHost | null;
  /** The graphics profile of this adapter and the Settings screen's model (menu path, graphics.ts); null on the direct path and on a page that pins the renderer. */
  readonly graphics: AppGraphics | null;
  /** The GPU ballast of a page that asked for one (`&ballast=`); null otherwise. */
  readonly ballast: GpuBallast | null;
  /** What still loads behind the picture now: the render features that have not started yet (`starting <id>`) or are not idle, by id, and the home bodies' heights still asked for. */
  arriving(): string[];
  /** Ids of the render features whose start is not over yet (the menu path starts some behind its first frame); empty from then on. */
  starting(): string[];
  /** Ids of the started render features that report work in progress (`isIdle()` false). */
  busyFeatures(): string[];
  /** The launch's rehearsal (menu path; launchRehearsal.ts): its state, its slices by phase and their time; null on the direct path. */
  rehearsal(): LaunchRehearsalReport | null;
  /** When (ms, the page's clock) and why what waits behind the turntable's craft was asked for (the home bodies' heights, the full maps); null before. */
  behindHero(): { at: number; why: string } | null;
  /** The frames that came late, the latest 512 (`LongInterval`). */
  longIntervals(): LongInterval[];
  /** Latest presented snapshot and camera. */
  snapshot(): SimSnapshot;
  camera(): CameraState;
  readonly paused: boolean;
  setPaused(paused: boolean): void;
  /** Fixed 1/60 s frame steps and the renderer's deterministic mode (frozen presentation noise). */
  setDeterministic(on: boolean): void;
  /** The test sink of `window.__test.setControls`: throttle moves the lever, the axes are held like keys. */
  setTestControls(partial: Partial<ControlInputs>): void;
  setView(mode: ViewMode): boolean;
  setCameraOrbit(yaw: number, pitch: number, distance: number): void;
  /** Footage only (cinema.ts): the chase and map views' lens, limits and exposure and the lens flare for a take; returns what is in force. Presentation only. */
  setCinema(options: CinemaOptions): CinemaState;
  /** Frames presented since the loop started (the frames under the loading screen included). */
  readonly frames: number;
  /** True until the loading screen has gone: the simulation is held and the controls are ignored. */
  readonly loading: boolean;
  /** Resolves when the view at the start position is final and the loading screen has faded. */
  readonly revealed: Promise<void>;
  loadingReport(): LoadingReport;
  /** Wall time of every render feature's start-up (`init`), ms, by feature id. */
  readonly featureInitMs: Readonly<Record<string, number>>;
  /** Wall time of `renderer.warm()` after the last feature's start-up, ms. */
  readonly warmMs: number;
  /** The page's own work before the first frame, by step and by feature (the cold start's record). */
  bootTimeline(): BootTimeline;
  /**
   * The camera at a frozen start (`?deterministic=1&paused=1`): whether the page is frozen
   * that way now, whether the camera stood still at the end of the last frame, and the rig steps the last frame
   * took to get it there (1 = it was at rest). Not frozen: always at rest (the camera follows the flight).
   */
  cameraRest(): { frozen: boolean; atRest: boolean; steps: number };
  /**
   * Frame-exact capture (TestApi.renderExact): the render core restarts its temporal
   * sequences, renders exactly `frames` of this game's frames at the fixed 1/60 s step and holds the last one.
   * Needs deterministic mode (`setDeterministic(true)`) and a paused simulation.
   */
  renderExact(frames: number): Promise<ExactFrame>;
  /** Picture stops (pictureStops.ts): the list, the stop the simulation is held at (null = running), resume. */
  setPictureStops(stops: readonly PictureStop[]): void;
  pictureStop(): PictureStopHit | null;
  resumeFromPictureStop(): void;
  pictureStopsFired(): PictureStopHit[];
  /** Fullscreen + keyboard lock on (needs a user gesture) / off: what a click on the HUD's capture switch does. */
  toggleKeyboardCapture(): void;
  /** True while the stage stack has been touched and the mission is neither failed nor over (beforeunload guard). */
  inFlight(): boolean;
  stop(): void;
}

/**
 * Make the game. WHERE A SESSION IS LET GO, IT IS DISPOSED (`FlightSession.dispose`):
 * here when the game cannot be made after its session exists (the renderer's creation fails, the start's
 * ground is refused); in the frame loop when a frame throws; in `Game.stop()`, which the page calls when it goes.
 */
export async function createGame(deps: GameDeps): Promise<Game> {
  let session: { dispose(): void } | null = null;
  try {
    return await buildGame(deps, (made) => (session = made));
  } catch (e) {
    (session as { dispose(): void } | null)?.dispose();
    throw e;
  }
}

async function buildGame(deps: GameDeps, onSession: (session: { dispose(): void }) => void): Promise<Game> {
  const { canvas, uiRoot, gpu, defs, scenarioId, settings, reportError, loading } = deps;

  // ---------------------------------------------------------------------------------------------- input
  // Windowed and uncaptured unless asked for (`?capture=1`): every binding works without the keyboard lock (they
  // avoid Ctrl / Alt / Meta); the HUD's capture switch turns fullscreen + lock on and off.
  // On the menu path the page opens a flight menu (Esc, P: the shell's), so the table's `flightMenu` keys are
  // served; created BEFORE the shell so that its key listener runs first (the Esc that closes the flight menu is
  // still the menu's when the shell sees it).
  const input = createInputSystem(canvas, { captureKeyboard: settings.captureKeyboard, served: { actions: DEFERRED_ACTIONS, ...(deps.menu ? { flightMenu: true } : {}) } });
  let rendererOrNull: PictureRenderer | null = null;
  /** The height authority, once its pinned pyramids are in (the shell is on the page before). */
  let terrainOrNull: TerrainAuthority | null = null;
  /**
   * What the shell holds as its session until the session exists (pendingSession.ts; menu path): the title stands
   * on the program, the definitions and the type alone, and everything below loads behind it with its progress
   * on the title's status line.
   */
  const pendingSession = deps.menu ? createPendingSession(defs) : null;
  /**
   * THE MENU STAGE'S CROSS-FADE (stageFade.ts; request app-integration-41, the lead's word: a change of hero is a
   * cross-fade of the stage, never a cut): the frame before a change, laid over the changed one and blended away.
   */
  const stageFade = deps.menu ? createStageFade(canvas, { seconds: STAGE_FADE_S }) : null;
  /**
   * The hand-over from the menu's camera to the flight's rigs: the pose the menu ended on, held about the craft
   * (ROOT moves with the body's spin, the craft with the body), blended into the rigs' camera in log distance.
   * `from`: the menu's camera, whose kind and exposure are presented into a cabin until the eye is at its seat.
   */
  let hand: { offset: Vec3; q: Quat; from: CameraState; t: number; seconds: number; arrived: () => void } | null = null;
  /**
   * The menu's host (menu path), made HERE, before the renderer: the shell's title stands with its wordmark and
   * its status line while the scene is built, and is ticked by a loop of its own (`shellTicking`) until the
   * frame loop exists (`makeMenu`, below the HUD: what its joins read of the game, the rigs, the HUD and the
   * pilot, is declared further down, and none of them is called before the title is up).
   */
  let menu = null as MenuHost | null;
  let shellTicking = false;
  /** Whether the HUD was shown when the flight menu opened over the flight (it is hidden under the menu and comes back as it was); null while no flight menu is open. */
  let hudUnderMenu: boolean | null = null;
  /** A step of the boot as a user-timing measure, `app.boot.<step>`, from `from` (the page's clock) to now: the cold-start spec reads them into its record. */
  const bootStep = (name: string, from: number): void => void performance.measure(`app.boot.${name}`, { start: from, end: performance.now() });
  const gameFrom = performance.now();
  /** The shared universe (menu path): asked for before the title is up, so that the hub states it. */
  const link =
    deps.menu?.universe
      ? createUniverseLink({
          defs,
          platform: deps.menu.universe(() => {
            leaving = true;
            location.reload();
          }),
          ground: { sets: homeTerrainBodies(defs).map((id) => defs.bodies[id]!.terrain!.tileset), source: deps.delivery.files },
          reportError,
          onFlightEnd: (end) => menu?.endFlight(end),
        })
      : null;
  if (link) onSession(link);
  const linkHidden = (): void => link?.setHidden(document.hidden);
  if (link) document.addEventListener('visibilitychange', linkHidden);
  /** The page reloads itself for a newer version: the browser's question before leaving is not asked. */
  let leaving = false;
  /** A craft of the shared universe the pilot has the seat of: its session is shown as soon as it holds the seat. */
  let seatOf: { vesselId: string; name: string } | null = null;
  makeMenu();
  if (deps.menu) bootStep('the shell (the title is on the page)', gameFrom);
  /** The graphics profile and the Settings screen's model (menu path; graphics.ts). */
  let graphics: AppGraphics | null = null;
  // THE BOOT PACK: asked for by the boot as soon as the page knows where its
  // data comes from (boot.ts: beside the definitions; `begin()` here is that same request), and with the page's
  // one reader BEFORE the terrain feature reads anything: the feature's start waits for it at its first step
  // (features.ts `readerReady`), and ONLY the terrain's - every other start runs beside the pack's download
  // (run c10: all nine waited 1.4 s for it). A pack that is not the stated one fails the boot there, with its word.
  const bootPackFrom = performance.now();
  const bootPackIn = deps.delivery.begin();
  bootPackIn.catch(() => undefined);
  /** A turn of the page's event loop (taskTurn.ts): for the height authority's intake, and between the beginnings of two starts. */
  const turn = taskTurn();

  // --------------------------------------------------------------------------------------- height authority
  // THE DIRECT PATH: started here and awaited below the renderer; its pinned pyramids (levels 0 to the resident
  // level of the launch system's bodies: the largest read of the boot) cross the network while the render core
  // is made. THE MENU PATH READS NOTHING AT THE AUTHORITY'S CREATION
  // (`preload: []`; those pyramids were 99.66 MB before the session and the features could be made): the session
  // and the features are made at once, and the home bodies are asked for beside the features' starts and held
  // for the page's life (homeHeights.ts). THE FIRST FRAME OF THE SCENE WAITS FOR NO HEIGHT: the terrain feature
  // draws a body the authority does not hold from its tiles (terrain-render's
  // 62082888: before it the page stopped in its first frame with the authority's own word, the cold-start
  // builder's run s1). The sites' body is waited for only by what stands on it at the natural height of the
  // ground (a turntable on a pad that states no elevation: menu.ts `displayCraft`), a launch (the session's own
  // request for the pad's disc, the transit's gate), the ground cover and the rocks about the camera. The
  // step counts the tiles and files the authority has asked of its source against those it has been answered.
  const homeBodies = deps.menu ? homeTerrainBodies(defs) : [];
  let homeHeights: HomeHeights | null = null;
  loading.begin('sim', { detail: 'height authority, vehicle, scenario' });
  loading.watch('sim', () => {
    const h = deps.delivery.heights;
    return { detail: `ground heights read (${(h.bytes / 1e6).toFixed(1)} MB)`, done: h.answered, total: h.asked };
  });
  // THE AUTHORITY IS GIVEN THE PAGE'S TURN (the cure of app-integration-33): what its source
  // answers is then taken up in slices of two height tiles with a turn of the event loop between two - a frame
  // that is due is drawn between them - instead of where each answer arrives (the home bodies' 1,530 tiles within
  // half a second of the key: nine consecutive frames of 33 to 117 ms, run m4). The same bits either way; a load
  // resolves that much later. On the direct path the bodies load behind the loading screen, where the turn costs
  // nothing that shows, and a flight's discs arrive between its frames.
  // Nobody flies before the ground his craft stands on is in: what the authority reads goes out first. (Not the other
  // home bodies': no flight at hand waits for them.)
  const { source } = deps.delivery;
  const later = new Set(homeBodies.slice(1).map((id) => defs.bodies[id]!.terrain!.tileset));
  const flownFrom: TileSource = { ...source, tile: (set, layer, key) => source.tile(set, layer, key, !later.has(set)) };
  const terrainMade = createTerrainProvider(defs, flownFrom, { ...(deps.menu ? { preload: [] } : {}), yieldTurn: turn }).catch((e: unknown) => {
    // A page that reads plain files because its endpoint document names no pack list says so in the same word.
    const why = deps.delivery.kind === 'fetch' && deps.delivery.endpoints ? ` (this page reads plain tile files: ${deps.delivery.reason})` : '';
    throw new Error(`${e instanceof Error ? e.message : String(e)}${why}`);
  });
  // (Awaited below; a failure of the renderer's creation before that must not leave this one unhandled.)
  terrainMade.catch(() => undefined);

  // --------------------------------------------------------------------------------------------- renderer
  loading.begin('pipelines', { detail: 'render core' });
  // THE BOOT'S TIMELINE (`Game.bootTimeline()`, `window.__app.bootTimeline()`): the page's own work before the
  // first frame, by step and by feature, on the page's clock (ms since the navigation). The cold-start spec
  // writes it into its record with what the device made in each window (tests/browser/app/coldstart.spec.ts).
  const bootTimeline: BootTimeline = { core: { from: performance.now(), to: 0, shaderModules: 0 }, features: [], bootPack: null, graphics: null, warm: null, firstFrame: null, behind: null, play: null, compilations: [], frames: [] };
  void bootPackIn.then(
    () => {
      // (A page that takes no pack has none in its timeline. The request began with the boot: its own time says when.)
      const taken = deps.delivery.report().bootPack;
      if (taken) bootTimeline.bootPack = { from: Math.min(bootPackFrom, performance.now() - taken.ms), to: performance.now() };
    },
    () => undefined,
  );
  const picture = await (await deps.picture).createPicture({ canvas, gpu, defs, settings, tileSource: deps.delivery.spec, readerReady: bootPackIn, reportError });
  const { renderer } = picture;
  rendererOrNull = renderer;
  const ctx = renderer.context;
  const core = picture.work;
  bootTimeline.core.to = performance.now();
  bootTimeline.core.shaderModules = core.shaders.compilations().total;
  bootStep('the render core', bootTimeline.core.from);
  // Texture uploads are written in pieces of a frame's budget (the vehicle package's maps arrive when a craft
  // or a pad is in the scene, or are asked for ahead): 2 ms a frame wherever frames are watched, more only while
  // a transit holds (the frame loop sets it: `textureBudgetHeld`).
  core.meshes.setTextureUploadBudget(WATCHED_TEXTURE_UPLOAD_MS);
  let textureBudgetHeld = false;
  // (The shader modules created and still compiling, at each change, until the key is offered.)
  const sampleCompilations = (): void => {
    const c = core.shaders.compilations();
    const last = bootTimeline.compilations[bootTimeline.compilations.length - 1];
    if (!last || last[1] !== c.total || last[2] !== c.pending) bootTimeline.compilations.push([Math.round(performance.now()), c.total, c.pending]);
  };
  sampleCompilations();
  const compilationsTimer = setInterval(sampleCompilations, 100);
  const fit = (): void => {
    const dpr = window.devicePixelRatio || 1;
    const max = gpu.device.limits.maxTextureDimension2D;
    renderer.resize(Math.max(1, Math.min(max, Math.round(canvas.clientWidth * dpr))), Math.max(1, Math.min(max, Math.round(canvas.clientHeight * dpr))));
  };
  fit();
  const resizeObserver = new ResizeObserver(fit);
  resizeObserver.observe(canvas);
  // THE GRAPHICS PROFILE'S OWN WAITS BEGIN HERE (menu path; graphics.ts `prepareAppGraphics`): the canvas has its
  // size, so the half second it must stand before a profile is solved for it runs beside the features' starts,
  // and the quality table is asked for with it. The profile itself is applied when the starts are over (below).
  // A page that pins the renderer for a measurement (`&governor=off`, `&scale=`) takes none.
  const graphicsPrepared = deps.menu && !settings.governorOff && settings.renderScale === null ? (picture.full?.prepareGraphics(canvas) ?? null) : null;

  // The navball texture: the HUD renders it every update; the cockpit's instrument shows the same texture.
  const navball = createNavballRenderer(gpu, picture.navball);
  ctx.resources.publish('ui.navball', navball.view);
  const mfdPainter = createMfdPainter();

  // --------------------------------------------------------------------------------------------- simulation
  const terrain = await terrainMade;
  terrainOrNull = terrain;
  bootStep(deps.menu ? 'the height authority (it reads nothing at its creation)' : 'the height authority (the launch systems\' pyramids)', gameFrom);
  const sessionFrom = performance.now();
  // On the menu path a launch is answered IN SLICES, one per `advance` (round 3):
  // in one piece it held the launch key's task for 527 ms. The frame loop advances
  // the session in every frame from the title on, so a pending launch is always carried forward.
  // The vehicle's analysis is the menu's own where its cards have made it (the session then makes none at the launch).
  // (The menu's scene stands at the shared universe's hour where the server has said it: the same sun as on the pads there.)
  const liveUt = link?.liveUt() ?? null;
  const scenario: ScenarioDef = liveUt !== null ? { ...defs.scenarios[scenarioId]!, startUt: liveUt } : defs.scenarios[scenarioId]!;
  const home = createSession({ ...defs, scenarios: { ...defs.scenarios, [scenarioId]: scenario } }, scenarioId, { terrain, ...(deps.menu ? { launchSliceVertices: LAUNCH_SLICE_VERTICES, vehicleFacts: (vehicle) => menu?.vehicleFacts(vehicle) ?? null } : {}) });
  onSession({
    dispose() {
      document.removeEventListener('visibilitychange', linkHidden);
      link?.dispose();
      home.dispose();
    },
  });
  // Practice's stores and commands are the session's from here.
  pendingSession?.follow(home);
  link?.terrainReady(terrain);
  const sim = createFlightSwitch(home);
  loading.update('sim', { detail: 'ground under the vehicle for the physics' });
  // (Menu path: asked for when the title's key is offered, not here: at the authority's creation they would cross the
  // link beside what the key waits for.)
  const startHomeHeights = (): void => {
    if (!deps.menu || homeHeights) return;
    const held = holdHomeHeights(terrain, homeBodies);
    homeHeights = held;
    // A refusal is said; that body is then loaded by the flight that first names it.
    void held.all.then(() => {
      const why = held.failed();
      if (why !== null) reportError(`terrain: ${why}`);
    });
  };
  const simReady = home.ready.then(() => {
    loading.finish('sim', { detail: 'ready' });
    bootStep('the session (made and ready)', sessionFrom);
    // A start that is not on a pad is headed by its craft, as the snapshot names it (`peek` drains no event).
    const craft = scenario.start.kind === 'pad' ? null : followedVesselOf(sim.peek());
    if (craft) loading.setHeading(scenario.name, craft.name);
  });

  // ------------------------------------------------------------------------------------- the menu's host
  function makeMenu(): void {
    if (!deps.menu || !pendingSession) return;
    deps.menu.mounting();
    menu = createMenuHost({
      canvas,
      uiRoot,
      defs,
      gpu,
      // (A page without a game server has no shared universe: the card says so and offers Practice.)
      lobby: link ?? noUniverse(),
      practice: pendingSession,
      identity: link?.identity ?? null,
      ...(link ? { friends: { join: settings.join, link: (name) => joinLink(location, name), copy: (text) => navigator.clipboard.writeText(text) } } : {}),
      takeBack: () => link?.takeBack(),
      comeBack: deps.comeBack,
      takeSeat(vesselId, name) {
        // (Every craft of the shared universe may come into view, those on the ground too: the home bodies' heights are due.)
        releaseBehindHero('a craft of the shared universe');
        seatOf = { vesselId, name };
        link?.fly(seatOf);
      },
      seated: (vesselId) => seatOf?.vesselId === vesselId && sim.active !== home,
      leaveSeat() {
        seatOf = null;
        link?.fly(null);
        sim.use(home);
        link?.shown(null);
      },
      terrain: () => terrainOrNull,
      renderer: () => rendererOrNull,
      input,
      boot: deps.menu.boot,
      settings: deps.menu.settings,
      cards: deps.menu.cards,
      reportError,
      ...(deps.menu.reducedMotion !== undefined ? { reducedMotion: deps.menu.reducedMotion } : {}),
      ...(deps.menu.uiScale !== undefined ? { uiScale: deps.menu.uiScale } : {}),
      // THE TRANSIT NEVER WAITS FOR THE NETWORK'S FULL MAPS, AND NEVER SHOWS LESS THAN WHAT IS THERE. Its hold is for
      // what would be MISSING at its arrival: the craft and its pad stand whole (every part's and every structure's
      // geometry in: never half a craft) and of every map of theirs at least the reduced copy is on screen (`unseen` 0).
      // Where the full maps are not in, the flight begins on the reduced copies and they refine in place.
      // (A frame-exact capture still waits for them: the features' `isIdle()`.)
      gates: () => ({
        // (What still flies elsewhere, a wreck on its way down, goes on asking for ground of its own.)
        ground: !sim.held,
        models: core.meshes.loads().unseen === 0 && features.vessels.stats.waiting === 0 && features.vessels.stats.building === 0 && features.site.stats.building === 0,
        sea: features.ocean.isIdle?.() !== false,
      }),
      // What the arrival will show is asked for when the camera sets off (it is in already on the home site, asked
      // behind the title's key; a launch to another site or of another craft finds it on its way).
      transitBegins(request, bodyId) {
        features.terrain.requestMaterials(bodyId).catch((e: unknown) => reportError(`terrain: the material set of ${bodyId}: ${e instanceof Error ? e.message : String(e)}`));
        features.site.askTextures(request.site, request.pad);
        features.vessels.askTextures(request.vehicleId);
        askPadGround(request.site, request.pad);
      },
      // What the stage's data has come to, after a frame (menu.ts `heroShown`): the
      // vessels not drawn yet and their parts on the way, the pads' structures being built, the height reads.
      stageArrival: () => ({ vesselsWaiting: features.vessels.stats.waiting, partsBuilding: features.vessels.stats.building, siteBuilding: features.site.stats.building, heightsAsked: deps.delivery.heights.asked, heightsAnswered: deps.delivery.heights.answered, mapsUnseen: core.meshes.loads().unseen, seaIn: features.ocean.isIdle?.() !== false }),
      // The ground of the camera's view, for the turntable's arrival under cover and a transit above its pad.
      viewGround(bodyId, at) {
        const debug = features.terrain.debug;
        const res = debug.residency(bodyId);
        const wanted = res ? res.wanted.reduce((a, n) => a + n, 0) : 0;
        const resident = res ? res.resident.reduce((a, n) => a + n, 0) : 0;
        const m = debug.materials()[bodyId];
        return { wanted, resident, settled: at.map((dir) => debug.settledAt(bodyId, dir)), scalesShown: m?.shown ?? 0, scalesNeeded: m?.needed ?? 0 };
      },
      fadeStats: () => stageFade?.stats() ?? null,
      // The craft and the pad the shell's screen is about, asked for when its focus is on them (menu.ts
      // `focusMoved`): a later launch of them finds their data on its way, whatever the shell offered first.
      focusMoved(vehicleId, siteId, padId) {
        if (vehicleId !== null) features.vessels.askTextures(vehicleId);
        if (siteId !== null && padId !== null) {
          features.site.askTextures(siteId, padId);
          askPadGround(siteId, padId);
        }
      },
      flightCamera: () => views.camera,
      handOver(from, seconds, arrived, missionId, startView) {
        // (Where the view goes is the vessel it follows: the seat's craft from the frame the seat is taken.)
        const v = followedVesselOf(snapshot);
        // The flight begins where the player chose to sit (B29, handOverView.ts): in the cabin when the craft has one
        // (the view manager refuses the switch for a craft without), else in the chase view from outside; the
        // transit ends on its pose. The lever is where the ship has it: closed on a pad, open in a climb taken up again.
        if (!(startView === 'cockpit' && views.setMode('cockpit', snapshot))) views.setMode('chase', snapshot);
        chase.resetView();
        controller.setThrottle(snapshot.appliedControls.throttle);
        hudUnderMenu = null;
        hud.setVisible(settings.hud);
        // The flight begins: a rehearsal that is not over is given up (this flight runs its code itself).
        rehearsal?.end();
        hand = v && seconds > 0 ? { offset: v3.sub(from.positionRoot, vesselComRoot(v)), q: from.qViewToRoot, from, t: 0, seconds, arrived } : null;
        if (!hand) arrived();
        // `&pilot=1` on the menu path: the scripted pilot flies the mission the launch carried from here (the
        // session's scenario is the universe's, which enters no craft and has no pilot's plan).
        const mission = missionId !== null ? defs.scenarios[missionId] : undefined;
        if (settings.pilot && mission) pilot.startOrReport(mission, refusePilot);
      },
      autopilotFromPad: () => assist.autopilotOnBoard(),
      leaveFlight() {
        hand = null;
        hudUnderMenu = null;
        pilot.stop();
        hud.setVisible(false);
      },
    });
    shellTicking = true;
    let lastTick = performance.now();
    const tick = (now: number): void => {
      if (!shellTicking || !menu) return;
      menu.update(Math.min(MAX_FRAME_SECONDS, Math.max(0, (now - lastTick) / 1000)), false);
      lastTick = now;
      requestAnimationFrame(tick);
    };
    requestAnimationFrame(tick);
  }

  // ------------------------------------------------------------------------------------------------- HUD
  const toggleKeyboardCapture = (): void => {
    if (input.fullscreen) input.releaseKeyboardCapture();
    else void input.requestKeyboardCapture();
  };
  const keyFor = (action: ButtonAction | UiAction): string | null => keyOf(DEFAULT_BINDINGS, action);
  const startKind = scenario.start.kind;
  const lossWatch = new FlightLossWatch();
  const friendsHud = createFriendsHud({
    keys: { list: keyFor('toggleRoster'), accept: keyFor('acceptPrompt') },
    timeRules: TIME_RULES,
    onList: (open) => friends.openList(open),
    onTarget: (id) => friends.aimAt(id),
    onMeet: (id) => friends.meet(id),
    onInviteLink: () => friends.copyLink(),
    onAnswer: (id, accept) => friends.answer(id, accept),
    onPhrase: (index) => friends.say(index),
    onPhraseTo: () => friends.sayTo(),
    onClearTarget: () => friends.clearTarget(),
    onPorts: () => friends.aimAtPort(),
  });
  const hud = createHud({
    defs,
    gpu,
    navball,
    friends: friendsHud,
    dispatch: (a) => input.trigger(a),
    requestKeyboardCapture: () => void input.requestKeyboardCapture(),
    releaseKeyboardCapture: () => input.releaseKeyboardCapture(),
    // Clean footage: `?capturepill=0`.
    showCaptureControl: settings.capturePill,
    keyHelp: keyHelpEntries(input.bindings, { actions: DEFERRED_ACTIONS, ...(deps.menu ? { flightMenu: true } : {}) }),
    keyFor,
    commands: () => sim.commands,
    // A lost ship. Direct path: the scenario from its beginning. Menu path: the same launch again, or the menu, which
    // says what happened.
    failureActions: deps.menu
      ? [{ label: 'Fly again', title: 'The same ship, on the next free pad', run: () => menu?.flyAgain() }, { label: 'Back to the menu', title: 'Leave this flight and go back to the menu', run: () => menu?.endFlight({ cause: 'destroyed', craftName: snapshot.vessels.find((v) => v.id === snapshot.activeVesselId)?.name ?? null, reason: lossWatch.loss?.cause ?? null }) }]
      : [{ label: startKind === 'pad' ? 'Revert to launch' : 'Restart scenario', title: 'Start this scenario again from its beginning', run: () => location.reload() }],
    loss: (s) => lossWatch.update(s, link !== null && sim.active !== home && link.stores.link.get().state !== 'online'),
    helpActions: [{ label: 'Launch guide', title: 'Show the launch guide', run: () => assist.toggleGuide(true) }],
  });
  hud.mount(uiRoot);
  // The menu has the page until a flight is handed over: the HUD comes with the flight.
  hud.setVisible(deps.menu ? false : settings.hud);
  hud.setKeyboardLocked(input.keyboardLocked, input.fullscreen);
  const unsubscribeLock = input.onKeyboardLockChange((locked, fullscreen) => hud.setKeyboardLocked(locked, fullscreen));
  const controller = createFlightController({ notify: (m) => hud.notify(m) });
  const assist = createFlightAssist({ defs, session: sim, bindings: input.bindings, storage: pageStorage(), notify: (m, tone) => hud.notify(m, tone), damage: () => lossWatch.damage, setThrottle: (v) => controller.setThrottle(v) });
  const guideCard = createGuideCard({ guideKey: keyFor('ui:guide'), autopilotKey: keyFor('ui:autopilot'), onDismiss: () => assist.toggleGuide(false), onAutopilot: () => assist.toggleAutopilot(), ...(deps.menu ? { onFlyAgain: () => menu?.flyAgain() } : {}) });
  hud.root.append(guideCard.root);
  const friends = createFriends({
    defs,
    net: link,
    shared: () => link !== null && sim.active !== home,
    me: () => link?.identity?.callsign() ?? null,
    commands: () => sim.commands,
    bindings: input.bindings,
    storage: pageStorage(),
    notify: (m, tone) => hud.notify(m, tone),
    inviteLink: (name) => joinLink(location, name),
    copy: (text) => navigator.clipboard.writeText(text),
  });
  const nameplates = createNameplates({ defs });
  const axisKeys = (...axes: [Parameters<typeof axisKeyOf>[1], 1 | -1][]): string => axes.map(([a, sign]) => axisKeyOf(input.bindings, a, sign) ?? '').join(' ');
  /** The view the player looked from before the docking port's. */
  let lookedFrom = settings.view;
  const docking = createDocking({
    defs,
    me: () => (sim.active !== home ? (link?.identity.callsign() ?? null) : null),
    commands: () => sim.commands,
    notify: (m, tone) => hud.notify(m, tone),
    look(alongPort) {
      if (alongPort && views.mode !== 'docking') lookedFrom = views.mode;
      if (alongPort || views.mode === 'docking') views.setMode(alongPort ? 'docking' : lookedFrom, snapshot);
    },
    keys: {
      dock: keyFor('ui:dock'),
      sas: keyFor('toggleSas'),
      slide: axisKeys(['translateX', -1], ['translateX', 1], ['translateZ', 1], ['translateZ', -1]),
      along: axisKeys(['translateY', 1], ['translateY', -1]),
      roll: axisKeys(['roll', -1], ['roll', 1]),
    },
  });
  const dockingCard = createDockingCard({ key: keyFor('ui:dock'), onAction: () => docking.press() });
  guideCard.root.prepend(dockingCard.root);
  hud.root.append(dockingCard.sight);
  const status = createStatusLine(uiRoot, { pilotLabel: settings.pilotLabel });

  // ------------------------------------------------------------------------------------ cameras and views
  // The chase rig's defaults frame the nearest body and follow the size of what is left of the vehicle;
  // `resetView()` returns to them after the player has turned the camera. It frames
  // its subject - under canopies the capsule and the canopies - in THE HUD'S FREE AREA, the rectangle its panels
  // leave clear (src/camera chaseSubject.ts `chaseFreeFrame`, src/ui `HudImpl.freeArea`:
  // null while the HUD is hidden, the whole picture then).
  const chase = createChaseRig({ defs, terrain, freeArea: () => hud.freeArea() });
  // The cockpit rig sits in the cockpit layout's default seat; the `ui:nextSeat` key steps through the couches.
  const cockpitRig = createCockpitRig({ defs });
  const mapRig = createMapRig({ defs });
  const views = createViewManager([chase, cockpitRig, createPortRig({ defs }), mapRig], { defs, terrain, initialMode: settings.view });
  const mapper = createCameraInputMapper();

  // ------------------------------------------------------------------------------------- render features
  const features = picture.features({ gpu, defs, terrain, navball, mfdPainter, uiRoot, tileSource: deps.delivery.spec, readerReady: bootPackIn, createMapView });
  // THE FEATURE OBJECTS FOR MEASUREMENTS: only with `coredebug=1` in the page's address,
  // as the core's own `__core`, the objects of `features.list` by id - the ones registered below, not their timing
  // wrappers - so that a measure can switch a feature's own parts (the sky's `parts`) between two captures. The game
  // never reads it; without the switch nothing is published or kept.
  if (new URLSearchParams(location.search).get('coredebug') === '1') window.__features = Object.freeze(Object.fromEntries(features.list.map((f) => [f.id, f])));
  // Footage flags (`&fov=`, `&chasemax=`, `&mapmax=`, `&mapflare=`; `window.__test.setCinema`): presentation only;
  // absent, nothing changes.
  const cinema = createCinema(settings, { chase, map: mapRig, sky: features.sky });
  // EVERY FEATURE'S QUALITY SETTINGS ARE DECLARED NOW, in the registration order, before any start: the graphics
  // profile is solved over all of them and applied before the first frame, when the features that start behind
  // it have not been added yet (`CoreQuality.params(id, decl)` registers a declaration the core has not seen;
  // `addFeature` then finds it declared). A late feature reads its level at its start, the profile's.
  for (const f of features.list) {
    const declared = f.quality?.settings[0];
    if (f.quality && declared) core.quality.params(declared.id, f.quality);
  }

  // ------------------------------------------------------------------------------------------------ audio
  const audio = createAudioEngine({ onError: reportError });
  deps.sound.attach(audio);
  // Every real gesture resumes the context (cheap while it runs; it is also when a lost device comes back).
  const resumeAudio = (): void => void audio.resume();
  window.addEventListener('keydown', resumeAudio, true);
  window.addEventListener('pointerdown', resumeAudio, true);

  // Features initialise (shader compiles, data loads) while the sound assets decode and the pad terrain loads.
  // Each one is registered behind a timer of its hooks (featureTiming.ts): the per-feature main-thread numbers.
  const timings = createFrameTimings();
  const steps = 1 + features.list.length;
  // The row counts shader modules (compiled / created so far: the core's own numbers); its words say which
  // feature is starting.
  let pipelinesPhase = 'render core · shader modules compiled';
  loading.watch('pipelines', () => {
    const c = core.shaders.compilations();
    return { detail: pipelinesPhase, done: c.total - c.pending, total: c.total };
  });
  /** How long each feature's start-up took, ms (the loading timeline of the hand-off). */
  const featureInitMs: Record<string, number> = {};
  const ballast = settings.ballast > 0 ? (picture.full?.createBallast(settings.ballast) ?? null) : null;
  // THE STAGED START (stagedStart.ts; the lead's decision on run c10). THE MENU PATH: the features the title's
  // picture is drawn with (features.ts `titlePicture`: terrain, ocean, sky, atmosphere) start before the first
  // frame, SIDE BY SIDE - none waits for another's start, and only the terrain's waits for the boot pack; every
  // other feature starts BEHIND the first frame, one at a time with a frame between two, so the first frame waits
  // for the pipelines of its own picture alone (`renderer.warm()` below waits for what has started by then). THE
  // DIRECT PATH starts every feature before its first frame, one after the other, as its pages were recorded.
  // THE HOOKS' ORDER IS THE LIST'S WHENEVER A START ENDS: the core numbers a feature when its start is over, so
  // the wrapper states the list's order in `order` itself (featureTiming.ts `rankedOrder`).
  const nameOf = (f: { id: string }): string => PACKAGE_LABEL[features.packageOf[f.id] ?? ''] ?? f.id;
  /** Resolved when the next frame has been drawn (the starts behind the first frame take one between two). */
  const frameWaiters: (() => void)[] = [];
  // THE CORE'S LIGHTING IS CREATED ONCE BECAUSE EVERY FIRST-STAGE FEATURE REGISTERS ITS CHUNKS IN THE SYNCHRONOUS
  // HEAD OF ITS START. The core warms its deferred lighting when the FIRST start ends, and its module includes
  // chunks that features replace (the land's and the regolith's BRDF: the terrain's; the water's: the
  // ocean's). Run c12 had it created twice, one behind the other - on the core's default land chunks when the
  // ocean's start ended (2.96 s), again when that stale creation had resolved (7.06 s), the terrain having
  // registered behind its first reads (4.04 s) - and the first frame waited for it until 10.11 s. Since
  // terrain-render's 076352b1 the terrain registers before its first await, and it
  // is begun first: when the first start is over, every chunk is there. (058c4edc held the first stage's starts
  // over together for that; it is taken out again with this commit: it would hold the lighting back to the
  // terrain's end.)
  // THE OCEAN'S NEAR SEA (the ocean's ce0be86e: its start no longer begins it, its
  // own task after its first frame does; `ocean.surface` takes the browser 5 to 8 s to create). THE DIRECT PATH
  // asks for it here, before the start: it is begun at the end of the ocean's `init` and its plain `renderer.warm()`
  // waits for it, as its pages were recorded when every start began its near sea. THE MENU PATH LEAVES IT TO THE
  // OCEAN (settings.ts `nearSea`, chosen by the cold start's record, runs c16 and c17): begun beside the core's
  // lighting it slowed the lighting the title's first frame waits for (3.06 to 3.18 s against 2.72 to 2.78 alone,
  // 'sites' form) and bought Play nothing (Play waits for the ground and the opening move, 22 s, the sea is in
  // by 11 to 13 s); `&nearsea=starts` is the paired arm.
  if (!deps.menu || settings.nearSea === 'starts') features.ocean.beginNearSea();
  const startsFrom = performance.now();
  const starts = stageStarts({
    features: features.list,
    isFirst: (f) => !deps.menu || features.titlePicture.has(f.id),
    sideBySide: !!deps.menu,
    turn,
    frame: () => new Promise<void>((resolve) => frameWaiters.push(resolve)),
    onBegin(f, stage, index, of) {
      // (Side by side every start of the stage is under way at once: the row names the stage, not one of them.)
      pipelinesPhase = deps.menu && stage === 'first' ? `starting the title's picture: ${features.list.filter((x) => features.titlePicture.has(x.id)).map(nameOf).join(', ')} · shader modules compiled` : `starting ${nameOf(f)} (${index + 1} of ${of}${stage === 'behind' ? ', behind the first frame' : ''}) · shader modules compiled`;
      loading.refresh();
    },
    async start(f, stage) {
      const t0 = performance.now();
      const modules0 = core.shaders.compilations().total;
      await renderer.addFeature(timedFeature(f, timings.hook, { order: rankedOrder(f.order, features.list.indexOf(f)) }));
      const now = performance.now();
      featureInitMs[f.id] = now - t0;
      const c = core.shaders.compilations();
      bootTimeline.features.push({ id: f.id, package: features.packageOf[f.id] ?? '', stage, from: t0, to: now, shaderModules: c.total - modules0, compilingAtEnd: c.pending });
    },
  });
  // The GPU ballast flag (`&ballast=`, ballast.ts): a pass of its own behind every feature of the game - added
  // when the last of them has started (on the menu path: behind the first frame).
  const startBallast = async (): Promise<void> => {
    if (ballast) await renderer.addFeature(ballast.feature);
    pipelinesPhase = 'shader modules compiled';
  };
  const featureInit = starts.first.then(() => {
    bootStep(deps.menu ? "the starts of the title's picture, side by side (terrain, ocean, sky, atmosphere)" : 'the starts of every feature, one after the other', startsFrom);
    return starts.complete ? startBallast() : undefined;
  });
  loading.watch('audio', () => {
    const p = audio.probe();
    return { detail: 'sound assets decoded', done: p.assetsLoaded, total: p.assetsTotal };
  });
  // The direct path asks for the sound at once and waits for it before its first frame (the reveal is the start
  // of a flight). On the menu path the title's picture needs none of it: it is asked for WHEN THE SCENE IS DRAWN
  // (below, where the shell leaves its boot state: its 11 MB do not cross the link beside what the first frame
  // waits for - run c9 had them there, asked for when the features had started), the first frames are drawn
  // while it arrives and decodes, and Play opens when it is in (`viewPending` names it until then).
  const startAudio = (): Promise<void> => {
    loading.begin('audio');
    return audio.init(defs, '/assets/audio').then(() => loading.finish('audio'));
  };
  const audioInit = deps.menu ? null : startAudio();
  const startMenuAudio = (): void => {
    startAudio().catch((e: unknown) => {
      // The game is silent then, and says so in the errors; the title does not wait for a sound that will not come.
      reportError(`audio: ${e instanceof Error ? e.message : String(e)}`);
      loading.finish('audio', { detail: 'no sound' });
    });
  };
  await Promise.all(audioInit ? [featureInit, audioInit, simReady] : [featureInit, simReady]);
  // Everything the core and the features of the first stage started ahead (`shaders.warm`: created on the
  // browser's worker threads, several at a time) exists before the first frame, which then compiles none of it:
  // the wait for the pipelines is here, counted on the loading screen's row, not in frames that stand still
  // (NOTICE-core-5). ON THE MENU PATH THAT IS THE TITLE'S PICTURE'S OWN - the
  // core's, the terrain's, the ocean's, the sky's, the air's - and not the craft's, the pads', the effects', the
  // cabin's and the map's, whose starts and pipelines come behind the first frame (run c10 waited 3.24 s here
  // with up to 47 modules compiling at once). A pipeline that fails to build rejects here and the boot fails.
  // The graphics profile of this adapter (graphics.ts; menu path only): applied when the first stage's starts are
  // over (a start reads its level and registers its rebuild in its own time: a profile set while one is under
  // way could fall between the two), before the pipelines are warmed and before the title, with every feature's
  // settings declared (above). Its own waits - the table, the canvas's settle - have run beside the starts.
  /** Settings > Graphics with the page's other renderer in it. */
  const tiered = (host: GraphicsHost): GraphicsHost =>
    withTiers(host, picture.kind, window.__ftoGate?.report.tier ?? 'full', (tier) => {
      storeTier(tier, pageStorage());
      deps.comeBack.remember(flightNow());
      leaving = true;
      location.replace(withoutTier(location.href));
    });
  if (deps.menu && picture.settings) deps.menu.settings.graphics = tiered(picture.settings);
  if (deps.menu && graphicsPrepared) {
    const applyFrom = performance.now();
    try {
      graphics = await picture.full!.startGraphics({
        gpu,
        canvas,
        prepared: graphicsPrepared,
        reportError,
        // The calibration's shots: a session of each shot's scenario on the page's own height authority, the
        // page's own tiles for its data.
        shots: { defs, terrain, makeSession: (id) => createSession(defs, id, { terrain }), tiles: deps.delivery.files, packs: deps.delivery.kind === 'pack', fetch: window.fetch.bind(window) },
        // A calibration flies its own short flights in place of the scene: not over a flight that is on.
        cannotCalibrate: () => (snapshot.activeVesselId !== null || menu?.owns === false ? 'A flight is on: leave it first, then run the calibration from the menu.' : null),
      });
      deps.menu.settings.graphics = tiered(graphics.host);
    } catch (e) {
      reportError(`graphics: the profile could not be started: ${e instanceof Error ? e.message : String(e)}`);
    }
    bootTimeline.graphics = { from: graphicsPrepared.from, settledAt: graphicsPrepared.settledAt, to: performance.now() };
    if (graphicsPrepared.settledAt !== null) performance.measure('app.boot.the graphics profile: the table, the canvas settled (beside the starts)', { start: graphicsPrepared.from, end: graphicsPrepared.settledAt });
    bootStep('the graphics profile: solved and applied (behind the starts)', applyFrom);
  }
  pipelinesPhase = 'pipelines created ahead of the first frame · shader modules compiled';
  loading.refresh();
  const warmStart = performance.now();
  // THE MENU PATH'S FIRST FRAME WAITS FOR ITS OWN PICTURE'S PIPELINES ALONE: the core's
  // and those of the packages the title draws with (startStages.ts `TITLE_PICTURE_PIPELINES`), by the labels of
  // their descriptors. The near sea's, the effects' and the cabin's go on behind it; `isIdle()` stays false while
  // anything is being created, so the title's key and every capture still wait for everything. The direct path
  // waits for every creation begun, as its pages were recorded.
  if (deps.menu) await renderer.warm({ first: titlePicturePipeline });
  else await renderer.warm();
  const warmMs = performance.now() - warmStart;
  bootTimeline.warm = { from: warmStart, to: warmStart + warmMs };
  bootStep(deps.menu ? "the pipelines of the title's picture (renderer.warm by name: the core's, terrain, sky, atmosphere)" : 'the pipelines made ahead of the first frame (renderer.warm of what has started)', warmStart);
  pipelinesPhase = 'first frames · shader modules compiled';

  // ------------------------------------------------------------------------------------------ frame state
  // `&pilotwarp=0` (footage, visual QA): the pilot flies its integrated phases at 1x.
  const pilot = createPilotDriver(defs, sim, scenario, settings.pilotWarp ? undefined : { physicsWarp: false });
  /**
   * `&pilot=1` for a mission the scripted pilot cannot fly (a scenario without a target body): never a throw inside
   * the frame loop (B28 of docs/qa/v2/trailer-platform-feedback.md). The refusal is an error of the page
   * (`__test.errors`) and a note on the HUD, once; the craft stays the player's.
   */
  const refusePilot = (message: string): void => {
    reportError(message);
    hud.notify('Test pilot cannot fly this mission');
  };
  let snapshot = sim.snapshot();
  let view: ViewFrame = views.update(snapshot, { yaw: 0, pitch: 0, zoom: 1 }, 0);
  // `?deterministic=1` / `?paused=1`: from the first frame (settings.ts). The simulation then never leaves the
  // scenario's first instant, and every frame, the ones under the loading screen too, is a fixed step.
  let paused = settings.paused;
  const flightNotice = createFlightNotice();
  let deterministic = settings.deterministic;
  if (deterministic) renderer.setDeterministic(true);
  /**
   * The frozen start for reference captures (both switches, and nobody has unfrozen the page since): the camera
   * is run to its rest within every frame (cameraRest.ts), so it stands in its final pose from the first frame
   * on. `cameraAtRest` is false when CAMERA_REST_STEPS did not get it there: the page is then busy.
   */
  const frozen = (): boolean => settings.deterministic && settings.paused && deterministic && paused;
  let cameraAtRest = true;
  let cameraRestSteps = 0;
  const cameraKey = (v: ViewFrame): string => {
    const c = v.camera;
    const p = c.positionRoot;
    const q = c.qViewToRoot;
    return [c.mode, c.kind, p.x, p.y, p.z, q.x, q.y, q.z, q.w, c.fovY, c.exposureCompensation, c.minEv100, c.fillLight, views.blending].join('|');
  };
  /** Picture stops: the list, and the stop the simulation is held at for the spec's pictures (null = running). */
  const pictureStops = createPictureStops();
  let pictureStop: PictureStopHit | null = null;
  let frames = 0;
  let running = true;
  let last = performance.now();
  /** Axes held through the test API (like held keys); undefined = the keyboard's value. */
  const testAxes: Partial<Pick<ControlInputs, 'pitch' | 'yaw' | 'roll' | 'translate'>> = {};

  // The shell's rule (src/shell/leaveOutcome.ts): no active vessel or a failed mission: no
  // guard; a stage fired: guard; otherwise only when the session's scenario starts somewhere other than a pad.
  const inFlight = (): boolean => !leaving && shouldGuardUnload(snapshot);
  const removeGuard = installUnloadGuard(inFlight);

  if (menu) {
    // The scene exists: the shell leaves its boot state for the title, whose status line reports the steps
    // that are left; the shell's frames are the loop's from here.
    shellTicking = false;
    menu.shell.booted();
    menu.shell.gatePassed();
    startMenuAudio();
  }

  // The status line shows PAUSED for as long as it lasts (a toast would fade while the game stays paused).
  const setPaused = (p: boolean): void => {
    paused = p;
  };

  // ------------------------------------------------------------------------------- loading: what is pending
  let settled = 0;
  let lastEv100 = Number.NaN;
  /**
   * Terrain numbers of the latest frame under the loading screen: what the camera's selection of the active
   * vessel's body wants and has (tiles, and the deepest level wanted / complete), the stream's counters, and
   * the deepest resident tile under the vehicle.
   */
  const ground = { wanted: 0, resident: 0, wantedLevel: 0, residentLevel: 0, queued: 0, baking: 0, uploading: 0, deepestLevel: 0, levelUnderVehicle: null as number | null };
  let pending: string[] = [];

  const readGround = (): void => {
    const debug = features.terrain.debug;
    const t = debug.stats();
    const st = t.stream;
    // (The body IN VIEW: that of the vessel the view follows, the seat's craft or what the session keeps in view.)
    const active = followedVesselOf(snapshot);
    // (The menu's universe has no craft before a launch: its view is of the sites' own body, from the menu's orbit.)
    const viewBody = active?.bodyId ?? (menu ? homeBodies[0] : undefined);
    const res = viewBody !== undefined ? debug.residency(viewBody) : null;
    ground.wanted = res ? res.wanted.reduce((a, n) => a + n, 0) : 0;
    ground.resident = res ? res.resident.reduce((a, n) => a + n, 0) : 0;
    ground.wantedLevel = res?.wantedLevel ?? 0;
    ground.residentLevel = Math.max(0, res?.residentLevel ?? 0);
    ground.queued = st.queued;
    ground.baking = st.loading;
    ground.uploading = st.uploading;
    ground.deepestLevel = (viewBody !== undefined ? t.bodies[viewBody]?.deepestLevel : undefined) ?? 0;
    const r = snapshot.readouts;
    ground.levelUnderVehicle = active ? (debug.readyTileAt(active.bodyId, (r.latitude * 180) / Math.PI, (r.longitude * 180) / Math.PI)?.level ?? null) : null;
  };

  const groundProgress = (): StepProgress => {
    const parts = [ground.queued > 0 ? `${count(ground.queued)} queued` : '', ground.baking > 0 ? `${count(ground.baking)} baking` : '', ground.uploading > 0 ? `${count(ground.uploading)} uploading` : ''].filter((x) => x !== '');
    return { detail: `level ${ground.residentLevel} of ${ground.wantedLevel} · ${parts.length > 0 ? parts.join(', ') : 'tiles of the view resident'}`, done: ground.resident, total: ground.wanted };
  };

  const skyProgress = (): StepProgress => {
    const st = features.sky.status();
    const probe = features.sky.probe().completed >= 1;
    const parts = [st.starsLoaded, st.milkyWayLoaded, probe];
    const words = ['star catalogue', st.milkyWayLoaded ? `Milky Way cube (${st.milkyWayFaceSize} px faces)` : 'Milky Way cube', 'light probe'];
    const next = parts.findIndex((x) => !x);
    return { detail: next < 0 ? words.join(', ') : words[next]!, done: parts.filter(Boolean).length, total: parts.length };
  };

  loading.watch('sky', skyProgress);
  // What the atmosphere feature exposes of its one-off work: the scattering
  // tables and the cloud noise as one flag each, the cloud coverage maps as loaded / total. It has no count
  // inside the tables or the noise, and the ocean (the row's other feature) exposes nothing: its only one-off
  // work is its pipelines, which the row above counts.
  loading.watch('atmosphere', () => {
    const a = features.atmosphere.status();
    const done = (a.tablesReady ? 1 : 0) + (a.noiseReady ? 1 : 0) + a.coverage.loaded;
    const detail = !a.tablesReady ? 'scattering tables' : !a.noiseReady ? 'cloud noise' : a.coverage.loaded < a.coverage.total ? 'cloud coverage maps' : 'scattering tables, cloud noise, coverage maps';
    return { detail, done, total: 2 + a.coverage.total };
  });
  loading.watch('terrain', groundProgress);
  loading.watch('models', () => {
    const l = core.meshes.loads();
    return { detail: 'textures loaded', done: l.total - l.pending, total: l.total };
  });
  features.terrain.debug.setUploadBudget(LOADING_UPLOAD_BUDGET.tiles, LOADING_UPLOAD_BUDGET.ms);

  /**
   * One frame under the loading screen (after it was rendered): update the steps from the subsystems and
   * return the names of what is still pending for the view to be final.
   */
  const viewPending = (realDt: number): string[] => {
    readGround();
    // (A feature that has not started yet is not idle, and is not asked.)
    const idle = (f: { id: string; isIdle?(): boolean }): boolean => starts.started(f.id) && (f.isIdle === undefined || f.isIdle());
    const out: string[] = [];
    // THE MENU PATH OFFERS ITS KEY WHEN THE MENU'S DATA IS IN, not when every
    // feature is idle: the title's picture and the hub need the shaders, the star catalogue and the light probe,
    // the air, the clouds and the sea, the tiles the view from the menu's orbit wants and the sound. NOT the
    // home bodies' heights (what stands on a body waits for them itself), NOT the Milky Way's faces (134.5 MB; nothing of them shows on the sunlit planet), not the
    // craft's, the pads' and the cockpit's textures (the turntable and the transit have their own gates), not the
    // level the terrain loads ahead of the view, not the other home bodies. What is still arriving then is in
    // the reveal's record (`busy`) and in `window.__app.arriving()`.
    const menuPath = menu !== null;
    const compiling = menuPath ? core.shaders.compilingOnly(keyPipeline) : core.shaders.pendingCompilations() > 0;

    // THE KEY WAITS FOR EVERY START (menu path): the hub's first choice is the craft on its pad, and a flight needs
    // the effects, the cabin and the map - what starts behind the first frame is in before anything is offered.
    const notStarted = starts.starting();
    if (notStarted.length > 0) out.push(`the start of ${notStarted.map((id) => nameOf({ id })).filter((name, i, all) => all.indexOf(name) === i).join(', ')}`);
    else if (!compiling) loading.finish('pipelines', { detail: `render core and ${steps - 1} features · shader modules compiled` });
    else out.push('shaders');

    loading.begin('sky');
    if (idle(features.sky)) loading.finish('sky');
    else if (!menuPath) out.push('sky');
    else {
      const st = features.sky.status();
      if (st.starsLoaded && features.sky.probe().completed >= 1) loading.finish('sky', { detail: 'star catalogue, light probe; the Milky Way is still arriving' });
      else out.push('sky');
    }

    loading.begin('atmosphere');
    // (Menu path: the cloud layer draws from a map's reduced cover while the full map is on its way - `coverage.
    // refining`, and `isIdle()` false meanwhile; the key waits for the tables, the noise and a map to draw from.)
    const air = features.atmosphere.status();
    const airForTheKey = menuPath && air.tablesReady && air.noiseReady && air.coverage.loaded >= air.coverage.total;
    if ((idle(features.atmosphere) || airForTheKey) && (menuPath || idle(features.ocean))) loading.finish('atmosphere', airForTheKey && air.coverage.refining > 0 ? { detail: 'scattering tables, cloud noise, the cloud cover; the full cloud map is still arriving' } : undefined);
    else out.push('atmosphere');

    loading.begin('models');
    if (core.meshes.isIdle() && idle(features.vessels) && idle(features.site) && idle(features.cockpit)) loading.finish('models');
    else if (!menuPath) out.push('models');

    loading.begin('terrain');
    // (The menu's view: every tile it wants is resident; `isIdle` also waits for the level loaded ahead.)
    if (idle(features.terrain) || (menuPath && ground.wanted > 0 && ground.residentLevel >= ground.wantedLevel && ground.resident >= ground.wanted)) loading.finish('terrain');
    else out.push('terrain');
    if (sim.terrainPending() !== null) out.push('simulation terrain');
    if (!cameraAtRest) out.push('camera');
    if (loading.state('audio') !== 'done') out.push('sound');

    // Anything a step above does not name (effects, map) and anything that became busy again after its step.
    for (const f of features.list) {
      // (A feature that has not started is named above, with the starts.)
      if (!starts.started(f.id) || idle(f)) continue;
      // (Menu path: those named above are judged there by what the menu needs of them.)
      if (menuPath && (f === features.sky || f === features.atmosphere || f === features.ocean || f === features.terrain || f === features.vessels || f === features.site || f === features.cockpit)) continue;
      const name = PACKAGE_LABEL[features.packageOf[f.id] ?? ''] ?? f.id;
      if (!out.some((x) => name.startsWith(x) || (x === 'models' && (name === 'vehicle and site' || name === 'cockpit')))) out.push(name);
    }
    const e = renderer.exposureInfo();
    const evRate = realDt > 0 && !Number.isNaN(lastEv100) ? Math.abs(e.ev100 - lastEv100) / realDt : Number.POSITIVE_INFINITY;
    lastEv100 = e.ev100;
    if (e.override === null && Math.abs(e.ev100 - e.targetEv100) > EXPOSURE_SETTLED_EV && evRate > EXPOSURE_MOVING_EV_PER_S) out.push('exposure');
    return out;
  };

  const whileLoading = (realDt: number): void => {
    pending = viewPending(realDt);
    settled = pending.length === 0 ? settled + 1 : 0;
    if (pending.length === 0 || loading.state('view') !== 'waiting') {
      loading.begin('view');
      loading.update('view', { detail: pending.length === 0 ? 'consecutive frames with nothing pending' : `waiting for ${pending.join(', ')}`, done: Math.min(settled, SETTLE_FRAMES), total: SETTLE_FRAMES });
    }
    loading.refresh();
    if (settled < SETTLE_FRAMES) return;
    if (menu && !menu.opened) {
      // The menu's opening move: the view at the home pad's bearing is final, so it comes round to the menu's
      // framing; the title's view is final when the scene has settled there as well.
      menu.viewSettled();
      settled = 0;
      return;
    }
    const e = renderer.exposureInfo();
    features.terrain.debug.setUploadBudget(picture.uploadBudget.tiles, picture.uploadBudget.ms);
    // (Menu path: the key is offered on the menu's data. A step whose rest arrives behind it is over as a step of
    // the boot; what it still loads is `arriving()`.)
    if (menu) loading.finish('models', { detail: core.meshes.isIdle() ? 'textures loaded' : 'the craft and the pads are still arriving' });
    loading.finish('view', { detail: 'the view is final' });
    loading.reveal({
      frame: frames,
      busy: busyFeatures(),
      terrain: { ...ground },
      ev100: e.ev100,
      targetEv100: e.targetEv100,
      settledFrames: settled,
    });
    // THE KEY IS OFFERED: what waited behind it has the link now, in the order a player needs it - the craft's, the
    // pad's and the cabin's data (their models and the reduced copies of their maps first) and the heights of the
    // sites' body, without which no flight is joined; the full maps (`releaseBehindHero`); the rest (`releaseRest`).
    bootTimeline.play = performance.now();
    sampleCompilations();
    clearInterval(compilationsTimer);
    if (menu) {
      // THE CRAFT'S, THE PAD'S AND THE CABIN'S DATA ARE ASKED FOR NOW, AT THE KEY (the lead's word on the legs of
      // run l1): the turntable's craft and its pad are the hub's first picture below the planet, and a flight
      // shows the cabin. A part's and a structure's geometry is generated in a worker and its maps arrive reduced
      // copies first (`askTextures` asks for both); a cabin's geometry is built in a worker when a cabin of its
      // layout is first in the scene or asked for (not before the title's first
      // frame, where the worker would take a core from the terrain's tiles). Asked for only when the sites'
      // body's heights were in, as before, they arrived 5.8 s INTO a quick player's transit on a 50 Mbit/s link:
      // one step of the cabin's upload and a 2048-square map held three frames there, 33, 183 and 317 ms. A cabin
      // that cannot be built is reported by the feature itself, once.
      // AIMED AT WHAT THE MENU WILL OPEN ON (menu.ts `openingChoice`, by the shell's own `offeredVehicles` and
      // `recommendedPad`; the lead's word of 2026-12-08): since the whole fleet is offered the list opens on the
      // beginner's craft and recommends its pad, not the home pad lc-1 and every craft. What the player moves to
      // afterwards is asked for when the shell's focus is on it (`focusMoved`).
      const opening = menu.openingChoice();
      if (opening) {
        features.site.askTextures(opening.site, opening.pad);
        features.vessels.askTextures(opening.vehicleId);
      }
      for (const id of Object.keys(cockpitLayouts(defs))) void features.cockpit.askCabin(id).catch(() => undefined);
      startHomeHeights();
      if (opening) askPadGround(opening.site, opening.pad);
    }
    // (A page with no craft to stand on the turntable has no hero to wait for.)
    if (!menu || menu.openingChoice() === null) releaseBehindHero(menu ? 'no craft for the turntable' : 'the direct path');
  };

  /** Why and when what waits behind the hero was asked for (null before; `window.__app.behindHero()`). */
  let behindHero: { at: number; why: string } | null = null;
  let mapsAsked = false;
  /** The pad whose ground was asked for last, and when that is answered. */
  let padAsked = '';
  let padGround: Promise<unknown> = Promise.resolve();
  /** The full maps and the sites' body's material set: behind the turntable's craft, and behind the ground a craft is joined on. */
  const releaseBehindHero = (why: string): void => {
    if (behindHero) return;
    behindHero = { at: performance.now(), why };
    startHomeHeights();
    const held = homeHeights as HomeHeights | null;
    void (held ? held.first.then(() => padGround) : Promise.resolve()).then(() => {
      mapsAsked = true;
      // (The terrain feature loads a set's layers when the camera comes within their range: asked for only then, a
      // transit's dive to another pad finds the terrain busy for the whole set.)
      const sitesBody = homeBodies[0];
      if (menu && sitesBody !== undefined) features.terrain.requestMaterials(sitesBody).catch((e: unknown) => reportError(`terrain: the material set of ${sitesBody}: ${e instanceof Error ? e.message : String(e)}`));
    });
  };
  let restReleased = false;
  /**
   * What nobody waits for, some 170 MB: the other home bodies' heights and what the page held back (the Milky Way).
   * They take the link when the maps are in and no flight is being joined: in front of a pad's own ground they were
   * seconds of a player's launch.
   */
  const releaseRest = (): void => {
    if (restReleased || !mapsAsked || menu?.inTransit || sim.held || !core.meshes.isIdle()) return;
    restReleased = true;
    (homeHeights as HomeHeights | null)?.rest();
    deps.delivery.release();
  };

  /** The ground a craft on this pad stands on, asked for as soon as the pad is known: the seat's session finds it in. */
  const askPadGround = (siteId: string, padId: string): void => {
    const site = defs.sites[siteId];
    if (!site || !homeHeights || padAsked === `${siteId}/${padId}`) return;
    padAsked = `${siteId}/${padId}`;
    const at = padLocationOf(site, padId);
    padGround = terrain.loadDisc(site.bodyId, latLonToDir((at.latDeg * Math.PI) / 180, (at.lonDeg * Math.PI) / 180), VESSEL_DISC_RADIUS, 'app.pad').catch((e: unknown) => reportError(`terrain: the ground of ${siteId}/${padId}: ${e instanceof Error ? e.message : String(e)}`));
  };

  /** What the nameplates keep clear of (read a few times a second: it is a layout). */
  let platesClearOf: ReturnType<typeof hudObstacles> = [];
  const hudObstacles = (): { x: number; y: number; width: number; height: number }[] => {
    const out: { x: number; y: number; width: number; height: number }[] = [];
    const origin = canvas.getBoundingClientRect();
    for (const e of hud.root.querySelectorAll(HUD_OBSTACLE_SELECTOR)) {
      if (e.getClientRects().length === 0 || getComputedStyle(e).visibility === 'hidden') continue;
      const r = e.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) out.push({ x: r.left - origin.left, y: r.top - origin.top, width: r.width, height: r.height });
    }
    return out;
  };

  const frame = (now: number): void => {
    const realDt = deterministic ? 1 / 60 : Math.min(MAX_FRAME_SECONDS, Math.max(0, (now - last) / 1000));
    // The display's frame interval, for the frame-interval line; not the frames the render
    // core draws in one task for a frame-exact capture.
    const frameMs = now - last;
    if (!renderer.holding) {
      timings.interval(frameMs);
      noteInterval(now, frameMs);
    }
    last = now;
    const functionFrom = performance.now();
    // The whole frame function is the CPU line of ARCHITECTURE 17 (window.__perf.cpu).
    ctx.perf.cpuBegin('frame');
    timings.begin();

    // Input, then the map view sees the pointer against the frame that is on screen.
    // Under the loading screen the keys do nothing (a Space pressed while waiting must not fire a stage).
    const held = loading.active;
    const sampled = input.sample();
    const awake = held ? { ...sampled, pressed: new Set<ButtonAction>(), ui: new Set<never>() } : sampled;
    const f = !menu || !menu.owns ? friends.input(awake, snapshot, now / 1000) : awake;
    if (f.ui.has('ui:keyHelp')) hud.toggleKeyHelp();
    // Home: the chase view back to its default framing.
    if (f.ui.has('ui:resetCamera') && views.mode === 'chase') chase.resetView();
    // V: the next couch of the cabin, in the cockpit view; the HUD names the seat.
    if (f.ui.has('ui:nextSeat') && views.mode === 'cockpit') {
      const seat = cockpitRig.cycleSeat();
      const vessel = snapshot.vessels.find((v) => v.id === snapshot.activeVesselId);
      if (seat !== null && vessel) hud.notify(`Seat: ${seatName(defs, vessel, seat)}`, 'info');
    }
    if (f.ui.has('ui:dock') && !(menu?.owns ?? false)) docking.press();
    if (f.pressed.has('toggleHud')) hud.setVisible(!hud.visible);
    // Esc / P: the flight menu. On the menu path it is the shell's, over the live flight (nothing pauses in a
    // universe); on the direct path the key is answered with the local pause, which holds this session's simulation.
    const flightMenuPressed = f.pressed.has('flightMenu');
    if (flightMenuPressed && !menu) setPaused(!paused);
    timings.mark('input');
    // A CALIBRATION'S SHOT (calibration.ts): the frame is drawn from the shot's own session and camera. The
    // universe's session is not advanced meanwhile (nobody is seated: a page in flight refuses the run), the
    // menu's camera rests, the sound is held; the shell's plate is ticked as in every frame.
    const shot = graphics?.calibration.runner.scene() ?? null;
    if (shot) {
      for (const stage of ['map', 'controls'] as const) timings.mark(stage);
      shot.session.advance(realDt);
      const flown = shot.session.snapshot();
      timings.mark('sim');
      view = shot.view(flown, realDt);
      timings.mark('views');
      timings.mark('hud');
      audio.update({ snapshot: flown, listener: view.listener, realDt, warpFactor: flown.warp.factor, paused: true });
      timings.mark('audio');
      renderer.render(flown, view.camera, view.observers, realDt);
      timings.mark('render');
      if (menu) menu.update(realDt, false);
      timings.mark('shell');
      timings.end(frames, frameNote);
      ctx.perf.cpuEnd('frame');
      noteFrameEnd(performance.now() - functionFrom);
      frames++;
      deps.onFrameDone();
      return;
    }
    // The menu or the transit has the view: no flight control reaches the session, and the flight's rigs rest.
    const inMenu = menu !== null && menu.owns;
    // A transit that holds writes the textures that arrive faster (the picture waits for the craft anyway).
    const budgetHeld = menu !== null && menu.holding;
    if (budgetHeld !== textureBudgetHeld) {
      textureBudgetHeld = budgetHeld;
      core.meshes.setTextureUploadBudget(budgetHeld ? HELD_TRANSIT_TEXTURE_UPLOAD_MS : WATCHED_TEXTURE_UPLOAD_MS);
    }
    const mapActive = !inMenu && view.camera.kind === 'map';
    features.map.setActive(mapActive);
    const map = mapActive ? features.map.update(snapshot, view.camera, sim.commands, f.pointer, [canvas.clientWidth, canvas.clientHeight]) : NO_MAP;
    if (mapActive && frames % OBSTACLE_INTERVAL === 0) features.map.setObstacles(hudObstacles());
    timings.mark('map');

    // Controls: the keyboard (and the test API's held axes) unless the test pilot flies; nothing while paused.
    if (!paused && !held && !pilot.engaged && !inMenu) {
      const ctl = controller.update(assist.input(f, snapshot), snapshot, sim.commands, realDt, { view: view.camera.kind, pointerCaptured: map.consumed });
      const controls = {
        ...ctl,
        pitch: testAxes.pitch ?? ctl.pitch,
        yaw: testAxes.yaw ?? ctl.yaw,
        roll: testAxes.roll ?? ctl.roll,
        translate: testAxes.translate ?? ctl.translate,
      };
      if (!assist.takes(controls)) sim.setControls(controls);
    }
    for (const a of f.pressed) if (a.startsWith('mfdCycle:')) features.cockpitControls.cyclePage(Number(a.slice('mfdCycle:'.length)));
    timings.mark('controls');

    const advancing = !paused && !held && pictureStop === null;
    // The craft of the shared universe has arrived with its pilot in the seat: that session flies from this frame on.
    const heights = homeHeights as HomeHeights | null;
    const joining = seatOf !== null && heights !== null && (heights.ready() || heights.failed() !== null);
    if (joining && advancing) link?.advance(realDt);
    const seated = joining ? (link?.seatedIn(seatOf!.vesselId) ?? null) : null;
    if (seated !== null && seated !== sim.active) {
      sim.use(seated);
      link?.shown(seated);
    }
    if (advancing) {
      sim.advance(realDt, pilot.onControlTick ?? assist.onControlTick);
      // (The menu's scene keeps the live hour while the pilot is away.)
      if (sim.active !== home) home.advance(realDt);
    }
    snapshot = sim.snapshot();
    // A craft that went back to the hangar leaves nothing to look at: the menu says why.
    if (menu && seatOf !== null && !inMenu && snapshot.mission.failureReason === ROLLED_BACK) menu.endFlight({ cause: 'rolledBack', craftName: seatOf.name, reason: ROLLED_BACK });
    // A picture stop that is due in this frame holds the simulation from the next one on.
    if (advancing) pictureStop = pictureStops.check(snapshot);
    if (pilot.afterFrame().finished) {
      // Back to the keyboard: the lever starts where the pilot left the throttle.
      controller.setThrottle(snapshot.appliedControls.throttle);
      const p = pilot.pilot;
      hud.notify(p?.failure ? `Test pilot gave up: ${p.failure}` : 'Test pilot finished');
    }
    timings.mark('sim');
    // The scripted pilot's control ticks and its look after the frame ran inside that span: they are the test
    // driver's, not the simulation's (timing.ts `pilot`; a player's frame has none).
    timings.shift('sim', 'pilot', pilot.takeMs());

    // What the frame is drawn from: the session's snapshot, with the turntable's display craft while the menu
    // shows one (menu.ts `present`: a presentation vessel, which the universe does not hold and `snapshot` never lists).
    const shown = menu ? menu.present(snapshot, realDt) : snapshot;
    const menuCamera = menu ? menu.frame(shown, realDt, frameMs) : null;
    if (menuCamera) {
      // The menu's camera (the planet from its orbit, a turntable, a site, a pad, the transit): the same outputs the view manager builds.
      const awaited = menu!.awaitedAt;
      const observers = buildLodObservers(defs, shown, menuCamera, terrain);
      // (Right after the camera: the terrain takes the first few, and other craft may stand around.)
      if (awaited) observers.splice(1, 0, { positionRoot: awaited, radiusBias: 0 });
      view = { camera: menuCamera, target: menuCamera, observers, listener: buildAudioListener(defs, shown, menuCamera) };
    } else {
      view = views.update(snapshot, mapper.map(f, realDt, { pointerConsumed: map.consumed, ...(map.focus ? { focus: map.focus } : {}) }), realDt, f.pressed);
      if (hand) view = handedOver(view, realDt);
    }
    if (frozen()) {
      // The simulation stands; what still moves the camera is the rigs' own motion. It is run to its end here.
      const rest = runToRest(view, () => views.update(snapshot, NEUTRAL_CAMERA_INPUT, CAMERA_REST_STEP), cameraKey, CAMERA_REST_STEPS);
      view = rest.value;
      cameraAtRest = rest.atRest;
      cameraRestSteps = rest.steps;
    } else {
      cameraAtRest = true;
      cameraRestSteps = 0;
    }
    timings.mark('views');
    // The HUD belongs to the flight: while the menu has the view it is hidden and not updated, and while the
    // flight menu stands over the flight its panels make room (the flight itself stays in view and runs on).
    if (menu && !menuCamera) {
      if (menu.flightMenuOpen && hudUnderMenu === null) {
        hudUnderMenu = hud.visible;
        hud.setVisible(false);
      } else if (!menu.flightMenuOpen && hudUnderMenu !== null) {
        hud.setVisible(hudUnderMenu);
        hudUnderMenu = null;
      }
    }
    assist.update(snapshot, realDt, !inMenu && !pilot.engaged);
    friends.update(snapshot, now / 1000, !inMenu);
    if (!menuCamera) {
      friendsHud.show(friends.view);
      if (hud.visible && frames % OBSTACLE_INTERVAL === 0) platesClearOf = snapshot.vessels.length > 1 ? hudObstacles() : [];
      friendsHud.showPlates(hud.visible ? nameplates.place({ snapshot, camera: view.camera, width: canvas.clientWidth, height: canvas.clientHeight, obstacles: platesClearOf, free: hud.freeArea(), now: now / 1000 }) : null);
      docking.update(snapshot, now / 1000);
      dockingCard.show(docking.card);
      dockingCard.showSight(view.camera.mode === 'docking');
      guideCard.show(assist.card);
      guideCard.autopilot(assist.autopilot);
      hud.update(snapshot, view.camera, realDt);
      const notice = link !== null && sim.active !== home ? flightNotice(sim, link.stores.link.get(), snapshot.time, realDt) : flightNotice(sim, NO_LINK, null, realDt);
      status.update({ paused, pilotPhase: pilot.engaged ? (pilot.pilot?.phase ?? null) : null, hudVisible: hud.visible, link: notice });
    }
    timings.mark('hud');
    audio.update({ snapshot: shown, listener: view.listener, realDt, warpFactor: snapshot.warp.factor, paused: paused || held });
    timings.mark('audio');
    cinema.beforeRender(view.camera);
    features.terrain.setArriving(menu?.inTransit ?? false);
    renderer.render(shown, view.camera, view.observers, realDt);
    // THE STAGE'S CROSS-FADE (stageFade.ts): when this frame changed what the menu's stage draws (known once it is
    // drawn), the frame kept from the last one is laid over it and blended away; while a change is pending, this
    // frame is kept - copied now, while it is the canvas's current picture (a copy taken before the next frame is
    // drawn reads an empty canvas: the short flight of heroArrival.perf.spec.ts read a mean luma of 0).
    // (The turntable's arrival under cover, menu.ts `cover`: the frame kept before the camera went is held over it.)
    if (stageFade && menu) {
      if (menu.afterRender()) stageFade.begin();
      else if (menu.stageHeld()) stageFade.hold();
      else if (menu.stageMayChange()) stageFade.keep();
      else stageFade.idle();
    }
    // THE HERO FIRST ON THE LINE: what waits behind the turntable's craft goes once it is drawn on its ground, or once
    // a flight has the view. Not on the way to a pad: the ground there needs the link, and the reduced maps are drawn.
    deps.delivery.fullMaps(mapsAsked && !menu?.inTransit);
    releaseRest();
    if (menu && !held && behindHero === null && ((menu.heroArrived && !menu.inTransit) || !menu.owns)) releaseBehindHero(menu.owns ? 'the turntable\'s craft drawn on its ground' : 'a flight');
    timings.mark('render');
    // The shell's own frame (its screens read the stores), inside the CPU line.
    if (menu) menu.update(realDt, flightMenuPressed && !held);
    graphics?.frame(realDt);
    timings.mark('shell');
    timings.end(frames, frameNote);
    ctx.perf.cpuEnd('frame');
    if (held) {
      if (loading.fading) loading.frame(now);
      else whileLoading(realDt);
      // The game begins with the first frame after the screen has gone (on the menu path: the title; the
      // scripted pilot then takes the craft where the transit hands it over).
      if (!loading.active && settings.pilot && !menu) pilot.startOrReport(undefined, refusePilot);
    }
    if (frames === 0) {
      bootTimeline.firstFrame = performance.now();
      // THE FIRST FRAME IS DRAWN: the features that are not in its picture start now, behind it (menu path).
      startBehindFirstFrame();
    }
    const functionMs = performance.now() - functionFrom;
    noteFrameEnd(functionMs);
    // The launch's rehearsal takes a slice in a frame that has the room for one (launchRehearsal.ts): behind the
    // title's key, with the menu's view at rest or - its light phase - in a transit; never in a flight.
    rehearsal?.frame(!menu || held || !menu.owns ? 'elsewhere' : menu.inTransit ? 'transit' : 'menu', functionMs);
    frames++;
    // (A start behind the first frame waits for a frame between itself and the one before it.)
    if (frameWaiters.length > 0) for (const drawn of frameWaiters.splice(0)) drawn();
    deps.onFrameDone();
  };

  // ------------------------------------------------------------------------------- the frames that came late
  /** The counters as they stood at the end of the frame before: what a late frame's `...Before` is. */
  const seen = { answered: 0, bytes: 0, texturesPending: 0, texturesTotal: 0, shadersPending: 0, shadersTotal: 0, functionMs: 0 };
  /** The menu's screen as the shell's machine states it, and the frame it was first seen in. */
  const screen = { main: '', tab: '', step: '', overlay: null as string | null, lock: null as string | null, since: 0 };
  const lateFrames: LongInterval[] = [];
  /** Frame intervals the boot's timeline keeps at most (a page that never offers its key keeps no more). */
  const BOOT_FRAMES_MAX = 20_000;
  const noteFrameEnd = (functionMs: number): void => {
    const h = deps.delivery.heights;
    const t = core.meshes.loads();
    const c = core.shaders.compilations();
    seen.answered = h.answered;
    seen.bytes = h.bytes;
    seen.texturesPending = t.pending;
    seen.texturesTotal = t.total;
    seen.shadersPending = c.pending;
    seen.shadersTotal = c.total;
    seen.functionMs = functionMs;
    if (menu) {
      const s = menu.shell.machine.state();
      if (s.main !== screen.main || s.tab !== screen.tab || s.step !== screen.step || s.overlay !== screen.overlay || s.lock !== screen.lock) {
        screen.main = s.main;
        screen.tab = s.tab;
        screen.step = s.step;
        screen.overlay = s.overlay;
        screen.lock = s.lock;
        // (Seen at the end of frame `frames`: the screen's first frame on the display is the next one.)
        screen.since = frames + 1;
      }
    }
  };
  /** At the beginning of a frame: its interval goes into the boot's timeline, and a late one is noted with what the page knows of the wait. */
  const noteInterval = (now: number, ms: number): void => {
    // (The slice of the rehearsal taken behind the frame before, if one was: taken from the driver every frame.)
    const slice = rehearsal?.takeLast() ?? null;
    // (The first frame's "interval" began when the loop was made: it is no display interval.)
    if (frames === 0) return;
    if (bootTimeline.frames.length < BOOT_FRAMES_MAX && (bootTimeline.play === null || now - bootTimeline.play <= FRAMES_AFTER_KEY_MS)) bootTimeline.frames.push([now, ms]);
    if (ms < LONG_INTERVAL_MS) return;
    const h = deps.delivery.heights;
    const t = core.meshes.loads();
    const c = core.shaders.compilations();
    lateFrames.push({
      frame: frames,
      at: now,
      ms,
      screen: menu ? ((menu.shell.hooks() as { state?: string }).state ?? null) : null,
      framesOnScreen: menu ? frames - screen.since + 1 : null,
      heights: { asked: h.asked, answeredBefore: seen.answered, answered: h.answered, bytesBefore: seen.bytes, bytes: h.bytes },
      intake: terrain.diagnostics().intake,
      textures: { pendingBefore: seen.texturesPending, pending: t.pending, totalBefore: seen.texturesTotal, total: t.total },
      shaders: { pendingBefore: seen.shadersPending, pending: c.pending, totalBefore: seen.shadersTotal, total: c.total },
      previousFrameMs: seen.functionMs,
      ...(slice ? { rehearsal: slice } : {}),
      // (The frame before the interval began at `now - ms`; its writes are stamped inside it.)
      uploads: core.meshes.textureWrites(now - ms),
    });
    if (lateFrames.length > LONG_INTERVALS) lateFrames.shift();
  };

  /** The render features that are started and report work in progress, by id. */
  const busyFeatures = (): string[] => features.list.filter((f) => starts.started(f.id) && f.isIdle !== undefined && !f.isIdle()).map((f) => f.id);

  const flightNow = (): FlightBefore => {
    if (seatOf === null) return deps.menu && shouldGuardUnload(snapshot) ? 'practice' : null;
    if (sim.active === home) return seatOf;
    // (The ship may have become another vessel since: a stage that fell away, a dock.)
    return snapshot.activeVesselId !== null ? { vesselId: snapshot.activeVesselId, name: seatOf.name } : null;
  };
  /**
   * The game draws no more: the loop stops. A fault of a frame is said on the page's last screen, and the session is
   * let go. A graphics card that was lost is got over by a new page, as soon as somebody looks at this one (the seat is
   * held until then); lost again soon after, it is said too. `starting`: a start behind the first frame failed, which a
   * limit of the server may be the reason for.
   */
  const fail = (message: string, starting = false): void => {
    if (!running) return;
    running = false;
    reportError(message);
    const flight = flightNow();
    const allowed = deps.comeBack.allowed;
    const leave = (into: FlightBefore): boolean => {
      if (!deps.comeBack.remember(into)) return false;
      leaving = true;
      location.reload();
      return true;
    };
    const say = (why: 'graphics' | 'fault', limit: string | null = null): void => {
      deps.onFatal(stoppedScreen(why, flight, allowed, spanText(link?.stores.rules.get().disconnect.reconnectGrace ?? 0), limit), () => {
        // (This screen has said what becomes of a practice flight: the next page only takes up a ship.)
        if (!leave(allowed && flight !== 'practice' ? flight : null)) location.reload();
      });
      // (Neither the engines' noise nor the flight's keys go on under it.)
      audio.dispose();
      input.dispose();
      menu?.dispose();
      menu = null;
      link?.dispose();
      home.dispose();
    };
    const comeBackAlone = (): void => {
      if (!leave(flight)) say('graphics');
    };
    // (A frame over a card that is gone may throw before the browser says so.)
    void Promise.race([gpu.device.lost.then(() => true), new Promise<false>((no) => setTimeout(no, 300, false))]).then(async (lost) => {
      if (!lost) say('fault', starting ? await refusalWords() : null);
      else if (!allowed) say('graphics');
      else if (document.hidden) document.addEventListener('visibilitychange', comeBackAlone, { once: true });
      else comeBackAlone();
    });
  };

  /**
   * BEHIND THE FIRST FRAME (menu path; stagedStart.ts): the features the title's picture does not show - the
   * craft, the pads, the effects, the cabin, the map - start one at a time, a frame drawn between two, then the
   * ballast of a page that asked for one. The title's key waits for all of them (`viewPending`). A start that
   * fails stops the game with its word, as a start before the first frame fails the boot.
   */
  /**
   * THE HERO'S DATA ASKED BEHIND THE TITLE'S FIRST FRAME (builder 7, the lead's item 1 (b): "what could be asked behind
   * the title's first frame"): once the starts behind it are over, the turntable's first stage is asked for - the
   * craft "Choose a craft" opens on (its models and the reduced copies of its maps: the full ones wait in the bridge
   * for the hero, delivery.ts `HELD_FOR_HERO`), the turntable's pad and the pad the list recommends (their
   * structures' reduced maps), and the home body's material set (12.1 MB: the detail of the ground at the turntable).
   * Measured with them in run q1 of builder 7 (pages of 12b20a83, asked at the key and by the camera): 3.9 MB of
   * reduced maps and the 12.1 MB of the set crossed the line from "Choose a craft" on, and the reduced maps were on
   * screen 4.7 s after it. The title's key waits for none of them (`viewPending`); what they cost the key is the
   * cold start's number (coldstart.spec.ts).
   */
  let heroAskedAhead = false;
  const askHeroAhead = (): void => {
    if (!menu || heroAskedAhead) return;
    heroAskedAhead = true;
    const opening = menu.openingChoice();
    if (opening) {
      features.vessels.askTextures(opening.vehicleId);
      features.site.askTextures(opening.site, opening.pad);
    }
    // (The pads the turntable stands the offered crafts on: one of each class, request app-integration-42.)
    for (const t of menu.turntablePads()) features.site.askTextures(t.site, t.pad);
    // Then every other craft the list offers, the player's next move on "Choose a craft" (run q2 of builder 7, pages
    // of 1577f12d: the lunar stack's reduced maps, 4.41 MB asked when the focus came to it, were on screen 2.8 to 2.9 s
    // after "Choose a craft", and its arrival 2.95 to 3.13 s). Their full maps wait for the hero as the others'.
    features.vessels.askTextures();
    const sitesBody = homeBodies[0];
    if (sitesBody !== undefined) features.terrain.requestMaterials(sitesBody).catch((e: unknown) => reportError(`terrain: the material set of ${sitesBody}: ${e instanceof Error ? e.message : String(e)}`));
  };
  const startBehindFirstFrame = (): void => {
    if (starts.complete) return;
    const from = performance.now();
    starts
      .behind()
      .then(startBallast)
      .then(
        () => {
          bootTimeline.behind = { from, to: performance.now() };
          askHeroAhead();
        },
        (e: unknown) => fail(`start: ${e instanceof Error ? e.message : String(e)}`, true),
      );
  };

  // ------------------------------------------------------------------------------- the launch's rehearsal
  /**
   * THE LAUNCH'S REHEARSAL (menu path; launchRehearsal.ts): a scratch session launches
   * the craft of the definitions' first mission from its pad on the page's own height authority, fires its first
   * stage and flies it past the clamps' release, a slice a frame in frames that have the room - so that the
   * player's own launch and ignition are not the first run of their code. It begins behind the title's key when
   * the sites' body's heights are in (the scratch launch reads the pad's ground from the page's authority, as
   * the flight's will), is given the same slices and the same analysis of the craft as the flight's launch, and
   * is given up when a flight begins first.
   */
  let nothingToRehearse = false;
  const rehearsal = deps.menu
    ? createLaunchRehearsal({
        begin() {
          const heights = homeHeights as HomeHeights | null;
          if (nothingToRehearse || !menu || loading.active || !heights || !heights.ready()) return null;
          const launch = menu.rehearsalLaunch();
          if (!launch) {
            nothingToRehearse = true;
            return null;
          }
          return rehearse(defs, scenarioId, { terrain, launchSliceVertices: LAUNCH_SLICE_VERTICES, vehicleFacts: (vehicle) => menu?.vehicleFacts(vehicle) ?? null, launch, presses: 1 });
        },
        now: () => performance.now(),
        // (Where a slice's work has ended: a launch's slice runs when its caller's turn ends, in promise jobs - the chain the loop measures a frame's own with.)
        afterJobs(then) {
          let hops = AFTER_FRAME_HOPS;
          const hop = (): void => {
            if (--hops > 0) queueMicrotask(hop);
            else then();
          };
          queueMicrotask(hop);
        },
        onError: reportError,
      })
    : null;

  /** One frame of the hand-over: the menu's last pose, held about the craft, blended into the flight rigs' camera. */
  const handedOver = (v: ViewFrame, realDt: number): ViewFrame => {
    const h = hand!;
    const vessel = followedVesselOf(snapshot);
    h.t = Math.min(1, h.t + Math.max(0, realDt) / h.seconds);
    if (!vessel || h.t >= 1) {
      hand = null;
      h.arrived();
      return v;
    }
    const pivot = vesselComRoot(vessel);
    const k = smoothBlend(h.t);
    const pose = mixAbout(pivot, { positionRoot: v3.add(pivot, h.offset), qViewToRoot: h.q }, v.camera, k);
    // (Into the chase view this is `v.camera` itself; into a cabin the outside's kind until the eye is at its seat.)
    // The lens shift is blended with the pose: the chase rig puts its view axis at the HUD's free area's centre (the
    // flight's law, src/camera chaseSubject.ts), the transit's at the menu's.
    const a = h.from.lensShift ?? [0, 0];
    const b = v.camera.lensShift ?? [0, 0];
    const shift: [number, number] = [a[0] + (b[0] - a[0]) * k, a[1] + (b[1] - a[1]) * k];
    const { lensShift: _rigShift, ...presented } = handOverPresented(h.from, v.camera, k);
    const camera: CameraState = { ...presented, positionRoot: pose.positionRoot, qViewToRoot: pose.qViewToRoot, ...(shift[0] !== 0 || shift[1] !== 0 ? { lensShift: shift } : {}) };
    return { camera, target: v.target, observers: buildLodObservers(defs, snapshot, camera, terrain), listener: buildAudioListener(defs, snapshot, camera) };
  };

  /** What the timings keep with a slow or traced frame. */
  const frameNote = (): string => {
    const r = snapshot.readouts;
    return `${view.camera.kind} thr ${snapshot.appliedControls.throttle.toFixed(2)} thrust ${(r.thrust / 1000).toFixed(0)} kN warp ${snapshot.warp.factor} alt ${(r.altitudeAsl / 1000).toFixed(1)} km vessels ${snapshot.vessels.length}`;
  };

  void gpu.device.lost.then((info) => fail(`the graphics device was lost: ${info.message}`));

  const loop = (now: number): void => {
    if (!running) return;
    if (renderer.holding) {
      // A frame-exact capture is being made or is on screen: nothing of the game moves (the core calls `frame`
      // itself for the frames of the capture); the display's frames still count for `waitFrames`.
      last = now;
      deps.onFrameDone();
      requestAnimationFrame(loop);
      return;
    }
    try {
      frame(now);
      // What the frame left to run after it in this task (promise continuations: a launch that was seated inside
      // `advance` is acted on there by the session and by the shell): the time to the end of a chain of
      // microtasks, each hop letting one generation of continuations run before it (timing.ts `after`).
      const ended = performance.now();
      const frameNumber = frames - 1;
      let hops = AFTER_FRAME_HOPS;
      const hop = (): void => {
        if (--hops > 0) queueMicrotask(hop);
        else timings.after(frameNumber, performance.now() - ended);
      };
      queueMicrotask(hop);
    } catch (e) {
      fail(`frame: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);

  return {
    defs,
    scenarioId,
    sim,
    home,
    link,
    terrain,
    renderer,
    features,
    work: core,
    full: picture.full,
    views,
    chase,
    cockpitRig,
    hud,
    navball,
    input,
    controller,
    audio,
    pilot,
    timings,
    get menu() {
      return menu;
    },
    get graphics() {
      return graphics;
    },
    ballast,
    arriving() {
      const h = homeHeights?.progress();
      return [...starts.starting().map((id) => `starting ${id}`), ...busyFeatures(), ...(core.meshes.isIdle() ? [] : ['models']), ...(h && h.done < h.total ? [`ground heights ${h.done} of ${h.total}`] : [])];
    },
    starting: () => starts.starting(),
    rehearsal: () => rehearsal?.report() ?? null,
    behindHero: () => (behindHero ? { ...behindHero } : null),
    busyFeatures,
    longIntervals: () => lateFrames.map((l) => structuredClone(l)),
    snapshot: () => snapshot,
    camera: () => view.camera,
    get paused() {
      return paused;
    },
    setPaused,
    setDeterministic(on) {
      deterministic = on;
      renderer.setDeterministic(on);
    },
    setTestControls(partial) {
      if (partial.throttle !== undefined) controller.setThrottle(Math.min(1, Math.max(0, partial.throttle)));
      if (partial.pitch !== undefined) testAxes.pitch = partial.pitch;
      if (partial.yaw !== undefined) testAxes.yaw = partial.yaw;
      if (partial.roll !== undefined) testAxes.roll = partial.roll;
      if (partial.translate !== undefined) testAxes.translate = { ...partial.translate };
    },
    setView: (mode) => views.setMode(mode, snapshot),
    setCameraOrbit(yaw, pitch, distance) {
      const rig = views.rig(views.mode) as { setOrbit?: (az: number, el: number, d: number) => void } | undefined;
      rig?.setOrbit?.(yaw, pitch, distance);
    },
    setCinema: (options) => cinema.set(options),
    get frames() {
      return frames;
    },
    get loading() {
      return loading.active;
    },
    revealed: loading.revealed,
    loadingReport: () => loading.report(),
    featureInitMs,
    warmMs,
    bootTimeline: () => structuredClone(bootTimeline),
    cameraRest: () => ({ frozen: frozen(), atRest: cameraAtRest, steps: cameraRestSteps }),
    renderExact(frames) {
      if (loading.active) return Promise.reject(new Error('renderExact: the loading screen is still up (wait for window.__test.ready)'));
      return renderer.renderExact(frames, () => frame(performance.now()));
    },
    setPictureStops: (stops) => pictureStops.set(stops),
    pictureStop: () => (pictureStop ? { ...pictureStop } : null),
    resumeFromPictureStop() {
      pictureStop = null;
    },
    pictureStopsFired: () => pictureStops.fired(),
    toggleKeyboardCapture,
    inFlight,
    stop() {
      running = false;
      removeGuard();
      unsubscribeLock();
      resizeObserver.disconnect();
      window.removeEventListener('keydown', resumeAudio, true);
      window.removeEventListener('pointerdown', resumeAudio, true);
      menu?.dispose();
      stageFade?.dispose();
      rehearsal?.end();
      // (A shot that was in flight when the page went: its session is let go with the rest.)
      graphics?.calibration.runner.end();
      graphics?.dispose();
      homeHeights?.release();
      terrain.release('app.pad');
      input.dispose();
      hud.dispose();
      audio.dispose();
      renderer.dispose();
      // The flight is let go (`FlightSession.dispose`): its terrain holds are given back, so that the next flight of
      // this page's terrain authority is refused nothing for them. Last: nothing above reads the session any more.
      link?.dispose();
      home.dispose();
    },
  };
}

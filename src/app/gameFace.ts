/**
 * The game as the page, its test hooks and the specs hold it: one object over the parts (gamePart.ts). A part that was left
 * out is missing, and whoever asks for something of it is told so.
 */
import type { ControlInputs } from '@/core/contracts/controls';
import type { DefLibrary } from '@/core/contracts/defs';
import type { CameraState, ViewMode } from '@/core/contracts/render';
import type { LocalUniverse } from '@/core/contracts/session';
import type { SimSnapshot } from '@/core/contracts/sim';
import type { CinemaOptions, CinemaState, ExactFrame } from '@/core/contracts/testApi';
import type { GameAudioEngine } from '@/audio';
import type { ChaseRig, CockpitRig, ViewManager } from '@/camera';
import type { FlightController, InputSystem } from '@/input';
import type { TerrainAuthority } from '@/terrain';
import type { HudImpl, NavballRendererImpl } from '@/ui';
import type { ArrivalReport } from './arrivals';
import type { GpuBallast } from './ballast';
import type { FlightSwitch } from './flightSwitch';
import type { GameScene } from './gamePart';
import type { AppGraphics } from './graphics';
import type { LaunchRehearsalReport } from './launchRehearsal';
import type { LoadingReport } from './loading';
import type { MenuHost } from './menuScene';
import type { FullPicture, PictureFeatures, PictureRenderer, PictureWork } from './picture';
import type { PictureStop, PictureStopHit } from './pictureStops';
import type { PilotDriver } from './pilot';
import type { BootTimeline, LongInterval } from './start/bootLog';
import type { FrameTimings } from './timing';
import type { UniverseLink } from './universeLink';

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
  /** The page's table as it stands: what was asked for, when, and when it was in. */
  arrivals(): ArrivalReport[];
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
  /** True until the picture at the start is final. Under the loading screen (the direct path) the simulation is held and the controls are ignored; a menu is used meanwhile. */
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

export interface GameLoop {
  /** One frame of the game, now: the render core asks for those of a frame-exact capture. */
  frame(): void;
  inFlight(): boolean;
  stop(): void;
}

function there<T>(part: T | null, what: string): T {
  if (part === null) throw new Error(`this game was made without its ${what}`);
  return part;
}

export function gameFace(g: GameScene, loop: GameLoop): Game {
  const { deps } = g;
  const { loading } = deps;
  const picture = (): NonNullable<GameScene['picture']> => there(g.picture, 'picture');
  const seat = (): NonNullable<GameScene['embodiment']> => there(g.embodiment, 'pilot\'s seat');
  const hud = (): NonNullable<GameScene['hud']> => there(g.hud, 'HUD');
  const watching = (): NonNullable<GameScene['watching']> => there(g.watching, 'ways of looking on');
  return {
    defs: deps.defs,
    scenarioId: deps.scenarioId,
    sim: g.sim,
    home: g.home,
    link: g.link,
    terrain: g.terrain,
    input: g.input,
    audio: g.audio,
    timings: g.timings,
    get renderer() {
      return picture().renderer;
    },
    get features() {
      return picture().features;
    },
    get work() {
      return picture().work;
    },
    get full() {
      return picture().full;
    },
    get navball() {
      return picture().navball;
    },
    get graphics() {
      return g.picture?.graphics ?? null;
    },
    get ballast() {
      return g.picture?.ballast ?? null;
    },
    get featureInitMs() {
      return g.picture?.featureInitMs ?? {};
    },
    get views() {
      return seat().views;
    },
    get chase() {
      return seat().chase;
    },
    get cockpitRig() {
      return seat().cockpit;
    },
    get controller() {
      return seat().controller;
    },
    get hud() {
      return hud().hud;
    },
    get pilot() {
      return there(g.goalDesk, 'scripted pilot').pilot;
    },
    get menu() {
      return g.menu;
    },
    arriving: () => g.begin?.arriving() ?? [],
    starting: () => g.begin?.starting() ?? [],
    busyFeatures: () => g.begin?.busy() ?? [],
    rehearsal: () => g.begin?.rehearsal() ?? null,
    longIntervals: () => g.begin?.longIntervals() ?? [],
    bootTimeline: () => there(g.begin, 'start').timeline(),
    get warmMs() {
      return g.begin?.warmMs ?? 0;
    },
    arrivals: () => deps.arrivals.report(),
    snapshot: () => g.snapshot(),
    camera() {
      const { camera } = there(g.view, 'camera');
      return camera;
    },
    get paused() {
      return g.paused;
    },
    setPaused: (paused) => void (g.paused = paused),
    setDeterministic(on) {
      g.deterministic = on;
      picture().renderer.setDeterministic(on);
    },
    setTestControls: (partial) => seat().setTestControls(partial),
    setView: (mode) => seat().views.setMode(mode, g.snapshot()),
    setCameraOrbit(yaw, pitch, distance) {
      const { views } = seat();
      const rig = views.rig(views.mode) as { setOrbit?: (az: number, el: number, d: number) => void } | undefined;
      rig?.setOrbit?.(yaw, pitch, distance);
    },
    setCinema: (options) => there(watching().cinema, 'footage lens').set(options),
    get frames() {
      return g.frames;
    },
    get loading() {
      return loading.active;
    },
    revealed: loading.revealed,
    loadingReport: () => loading.report(),
    cameraRest: () => g.embodiment?.rest() ?? { frozen: false, atRest: true, steps: 0 },
    renderExact(frames) {
      if (loading.active) return Promise.reject(new Error('renderExact: the loading screen is still up (wait for window.__test.ready)'));
      return picture().renderer.renderExact(frames, loop.frame);
    },
    setPictureStops: (stops) => watching().setPictureStops(stops),
    pictureStop() {
      const at = g.watching?.stoppedAt ?? null;
      return at ? { ...at } : null;
    },
    resumeFromPictureStop: () => watching().resume(),
    pictureStopsFired: () => g.watching?.fired() ?? [],
    toggleKeyboardCapture: () => hud().toggleKeyboardCapture(),
    inFlight: loop.inFlight,
    stop: loop.stop,
  };
}

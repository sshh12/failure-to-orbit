/**
 * THE PARTS OF THE GAME, and what they share. game.ts makes the session, the ground and the loop; everything else a frame
 * does is a part's: the page's start, the picture, the pilot's seat and eyes, the HUD, the scripted pilot, the ways of
 * looking on. A part is made by one function of its file that is given the game as it stands and gives back the running part.
 *
 * ANY PART MAY BE LEFT OUT: it is null then, and whoever asks something of it says what holds without it. A part never
 * reaches into another's file: it asks the part itself, through the game.
 *
 * The snapshot is the only thing that flows from the simulation to presentation; ControlInputs and PlayerCommands are the
 * only things that flow back.
 */
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import type { CameraState } from '@/core/contracts/render';
import type { LocalSession, LocalUniverse, SpawnRequest } from '@/core/contracts/session';
import type { SimSnapshot } from '@/core/contracts/sim';
import type { GameAudioEngine } from '@/audio';
import type { ViewFrame } from '@/camera';
import type { GpuHandle } from '@/core/gpu/device';
import type { FlightInputFrame, InputSystem } from '@/input';
import type { Rehearsal } from '@/session';
import type { TerrainAuthority } from '@/terrain';
import type { Arrivals } from './arrivals';
import type { ComeBack, FlightBefore, LastScreen } from './comeBack';
import type { Delivery } from './delivery';
import type { Embodiment } from './embodiment';
import type { FlightSwitch } from './flightSwitch';
import type { GoalDesk } from './goalDesk';
import type { HandPlaces } from './handPlace';
import type { HomeHeights } from './homeHeights';
import type { HudPart } from './hudPart';
import type { LoadingScreen } from './loading';
import type { PageMemory } from './load';
import type { MenuHost } from './menuScene';
import type { PerformancePart } from '@/perf/game';
import type { PicturePart, PictureSource } from './picture';
import type { AppSettings } from './settings';
import type { SoundSettings } from './sound';
import type { Begin } from './start/begin';
import type { MenuEntry } from './start/menuEntry';
import type { TaskTurn } from './taskTurn';
import type { FrameTimings } from './timing';
import type { InUniverse, UniverseLink } from './universeLink';
import type { Watching } from './watching';

export interface GameDeps {
  canvas: HTMLCanvasElement;
  uiRoot: HTMLElement;
  /** The graphics device, on its way: the page's link and its title do not wait for it. */
  gpu: Promise<GpuHandle>;
  /** What this page asks for and when (arrivals.ts); the game adds the rows of the menu path. */
  arrivals: Arrivals;
  /** What the page may hold, and the line it loads over (load/pageMemory.ts). */
  memory: PageMemory;
  /** What the page draws with (picture.ts). */
  picture: PictureSource;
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
  /** The loading screen: the game reports its steps to it and fades it when the view is final. */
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
   * begins where its transit hands over (menuScene.ts). The page's own universe is then its scene, and Practice.
   * Absent: THE DIRECT PATH (`?scenario=`, `&pilot=1`): the scenario is flown at once behind the loading screen.
   */
  menu?: {
    /** The menu, on the page since before this program was here. */
    entry: MenuEntry;
    /** The menu's scene can be asked what it shows (the test hooks). */
    made(menu: MenuHost): void;
  };
}

/** Longest frame step handed to the simulation and the presentation, s. */
export const MAX_FRAME_SECONDS = 0.1;

/** The game from the page's first moment on: what is there before the scene. */
export interface GameCore {
  readonly deps: GameDeps;
  readonly input: InputSystem;
  /** Where the player's hands are, out of a snapshot. */
  readonly places: HandPlaces;
  readonly timings: FrameTimings;
  /** The link to the shared universe; null on the direct path and on a page without a game server. */
  readonly link: UniverseLink | null;
  /** The bodies the menu's scene holds the heights of, the launch sites' own first; none on the direct path. */
  readonly homeBodies: readonly string[];
  /** A turn of the page's event loop (taskTurn.ts). */
  readonly turn: TaskTurn;
  /** When the game began to be made, on the page's clock. */
  readonly from: number;
  /** The height authority and the home bodies' holds, once they exist. */
  terrain: TerrainAuthority | null;
  /** What the shared universe is flown, walked and looked at over: the same, with the ground of single places laid over it until the tiles are here. */
  footing: TerrainAuthority | null;
  heights: HomeHeights | null;
  /** The menu's host on the menu path (the shell, its camera, the transit); null on the direct path. */
  menu: MenuHost | null;
  /** The player is in the shared universe: in the seat of this craft, or wherever their person is (`vesselId` null). Its session is shown as soon as they are there. */
  seat: InUniverse | null;
  /** The page leaves by its own doing: the browser's question before leaving is not asked. */
  leaving: boolean;
  /** Nothing flies: the direct path's flight menu, `?paused=1`. */
  paused: boolean;
  /** Fixed 1/60 s frame steps and the renderer's deterministic mode. */
  deterministic: boolean;
  /** Frames presented since the loop started. */
  frames: number;
  /** The scene is there and frames are drawn. */
  up: boolean;
  /** False when the loop has stopped for good. */
  running: boolean;
  /** What was drawn last; null before the first look, and as long as nothing has a camera. */
  view: ViewFrame | null;

  begin: Begin | null;
  picture: PicturePart | null;
  embodiment: Embodiment | null;
  hud: HudPart | null;
  goalDesk: GoalDesk | null;
  watching: Watching | null;
  /** The performance test; null on the direct path. */
  performance: PerformancePart | null;

  /** A line for the player, where a HUD is there to say it. */
  notify(message: string, tone?: 'caution' | 'info'): void;
  /** What the page is flying, for the page that comes after it. */
  flightNow(): FlightBefore;
  /** The game draws no more. `starting`: a start behind the first frame failed. */
  fail(message: string, starting?: boolean): void;
  /** A step of the boot as a user-timing measure, `app.boot.<step>`, from `from` (the page's clock) to now. */
  bootStep(name: string, from: number): void;
}

/** A game of which nothing is made yet. */
export const nothingYet = (settings: AppSettings): Omit<GameCore, 'deps' | 'input' | 'places' | 'timings' | 'link' | 'homeBodies' | 'turn' | 'from' | 'notify' | 'flightNow' | 'fail' | 'bootStep'> => ({
  terrain: null,
  footing: null,
  heights: null,
  menu: null,
  seat: null,
  leaving: false,
  paused: settings.paused,
  deterministic: settings.deterministic,
  frames: 0,
  up: false,
  running: true,
  view: null,
  begin: null,
  picture: null,
  embodiment: null,
  hud: null,
  goalDesk: null,
  watching: null,
  performance: null,
});

/** The game with its scene: the universe of this page, the sound, and what flies. */
export interface GameScene extends GameCore {
  readonly terrain: TerrainAuthority;
  readonly footing: TerrainAuthority;
  /** The device the picture is drawn on: another one after a loss. */
  gpu: GpuHandle;
  /** The page's own universe: the menu's scene, Practice, the direct path's flight. */
  readonly home: LocalUniverse;
  /** What flies now, whichever session it is. */
  readonly sim: FlightSwitch;
  readonly scenario: ScenarioDef;
  readonly audio: GameAudioEngine;
  /** The last frame's snapshot. The first is taken when every part stands, right before the loop. */
  snapshot(): SimSnapshot;
  /** A session of its own of another scenario, of the library or made from one of its, on this page's height authority. */
  makeSession(scenario: string | ScenarioDef): LocalSession;
  /** A scratch session that flies a launch ahead of the player's, with the same slices and the same analysis of the craft. */
  rehearse(launch: SpawnRequest): Rehearsal;
}

/** One frame, as it goes from part to part. */
export interface GameFrame {
  /** The page's clock, ms. */
  readonly now: number;
  /** The step of this frame, s, and the display's interval it stands for, ms. */
  readonly realDt: number;
  readonly displayMs: number;
  /** The loading screen is up: the simulation is held at its first instant and the keys do nothing. */
  readonly held: boolean;
  /** The menu or the transit has the view: no flight control reaches the session, and the flight's rigs rest. */
  readonly inMenu: boolean;
  /** The player's keys and pointer. A part that takes a key for itself hands on the rest. */
  input: FlightInputFrame;
  /** The flight menu's key was pressed in it. */
  flightMenuPressed: boolean;
  /** The simulation moves in this frame. */
  advancing: boolean;
  /** What is drawn: the session's snapshot, with the menu's display craft while it shows one. */
  shown: SimSnapshot;
  /** The menu's camera while it has the view. */
  menuCamera: CameraState | null;
}

/** What every part does. Each part's own interface names the further points of a frame at which it is asked. */
export interface GamePart {
  frame(f: GameFrame): void;
  /** The page goes: what the part holds is let go. */
  stop?(): void;
}

/** The parts of a game. A page makes them all; one that is left out is not there, and the others run. */
export interface GameSlots {
  begin?: (g: GameCore) => Begin;
  picture?: (g: GameCore, gpu: GpuHandle) => Promise<PicturePart>;
  embodiment?: (g: GameScene) => Embodiment;
  hud?: (g: GameScene) => HudPart;
  goalDesk?: (g: GameScene) => GoalDesk;
  watching?: (g: GameScene) => Watching;
  performance?: (g: GameScene) => PerformancePart;
}

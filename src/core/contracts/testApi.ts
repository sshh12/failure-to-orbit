/**
 * window.__test: the automation surface exposed by the app (and, in reduced form, by every lab page).
 *
 * Rules:
 *  - Read-only with respect to physics. There are NO setters for vehicle state, propellant or time.
 *    `controls` and `commands` are the same objects the keyboard layer drives.
 *  - Anything that would void a mission proof goes through Sim.debug and increments cheatCounter,
 *    which mission tests assert to be zero.
 *  - Camera/view helpers and deterministic-render helpers are allowed: they do not touch the sim.
 */
import type { AudioProbe } from './audio';
import type { ControlInputs, PlayerCommands } from './controls';
import type { AssemblyView, CensusEntry, FeedEvent, LinkState, PadState, Prompt, RosterEntry, ShipRecord, TimeView, UniverseRules } from './net';
import type { CameraState, PerfSnapshot, ViewMode } from './render';
import type { MilestoneRecord, SimSnapshot } from './sim';
import type { StandRequest } from './session';
import type { MapElementInfo } from './ui';

/** What a test may read of a network session (v2). Counters are since the session started. */
export interface NetProbe {
  link: LinkState;
  time: TimeView | null;
  /** Re-timings of a predicted state or command: allowed, counted. */
  corrections: number;
  /** Commands that were shown and then did not happen: must stay 0. */
  reversals: number;
  /** Largest position correction applied to the pilot's own vessel, m. */
  maxCorrection: number;
  bytesIn: number;
  bytesOut: number;
}

/** What `TestApi.renderExact` reports about the frame it holds. */
export interface ExactFrame {
  /** Frames rendered since the restart: equals the `frames` asked for. */
  frames: number;
  /** False when streaming or compilation work arrived while the frames were rendered: the frame is not the reference frame, and the caller waits for idle and asks again. */
  idle: boolean;
  /** Internal resolution scale the frames were rendered at (the governor is held at this value for the capture). */
  renderScale: number;
}

/** A serialisable copy of the client stores (v2), for assertions in browser tests. */
export interface StoresDump {
  census: CensusEntry[];
  pads: PadState[];
  ships: ShipRecord[];
  assembly: AssemblyView | null;
  roster: RosterEntry[];
  rules: UniverseRules;
  feed: FeedEvent[];
  prompts: Prompt[];
  link: LinkState;
}

export interface AdapterReport {
  vendor: string;
  architecture: string;
  device: string;
  description: string;
  isFallbackAdapter: boolean;
  features: string[];
  limits: Record<string, number>;
}

export interface TestApi {
  /** Resolves true when the app is fully initialised (device, assets, first frame presented). */
  ready: Promise<boolean>;
  /** Window errors, unhandled rejections, GPU uncaptured errors, shader compile errors, device loss. */
  errors: string[];
  adapter: AdapterReport | null;
  /** Latest simulation snapshot (deep-frozen copy safe to serialise). Null on pages without a sim. */
  state(): SimSnapshot | null;
  milestones(): MilestoneRecord[];
  /** True when no tile fetch/upload, shader compile or asset decode is pending. */
  isIdle(): boolean;
  /** Resolves after `n` frames have been presented. */
  waitFrames(n: number): Promise<void>;
  perf(): PerfSnapshot | null;
  resetPerf(): void;
  /** Same sink the keyboard layer writes; values persist until changed (like held keys). */
  setControls(inputs: Partial<ControlInputs>): void;
  commands: PlayerCommands | null;
  /** Scripted pilot control (the same pilot used headless; only available when a sim is running). */
  pilot: { start(): void; stop(): void; phase(): string | null; done(): boolean; failure(): string | null } | null;
  /** View helpers (do not affect physics). */
  setView(mode: ViewMode): void;
  camera(): CameraState | null;
  /** Orbit the chase/map camera: yaw/pitch in radians, distance in metres (clamped by the rig). */
  setCameraOrbit(yaw: number, pitch: number, distance: number): void;
  /** Freeze presentation-only animation (noise, TAA jitter sequence restart) for golden screenshots. */
  setDeterministic(on: boolean): void;
  /**
   * Frame-exact capture for the reference images. Precondition: the page
   * is in deterministic mode with presentation time frozen (`setDeterministic(true)`, `setPaused(true)`, or
   * the labs' `deterministic=1&paused=1`) and `isIdle()` is true. The page then, in this order:
   *  1. RESTARTS every temporal sequence at its origin: the TAA jitter index and the blue-noise frame index at
   *     0; every temporal history dropped (TAA / TAAU, cloud and volumetric reprojection, any feature's own
   *     accumulation); the auto-exposure at its start value for the scene, not at where the previous frames
   *     left it; the governor off, with the render scale held at its start value;
   *  2. renders EXACTLY `frames` frames with the fixed deterministic time step, the first being frame 0 of the
   *     restarted sequences, admitting no streaming, upload or compilation work between them (work that
   *     arrives is left queued and reported as `idle: false`);
   *  3. HOLDS: presents the last of those frames and renders nothing more, so a screenshot taken at any later
   *     moment shows that frame. The promise resolves once the held frame is on screen (after the frame
   *     following its submission has been composited).
   * The hold ends when `renderExact` is called again, when `setDeterministic(false)` is called, or with the
   * page. The same page state and the same `frames` give the same picture on every load, to the bit where
   * the GPU is deterministic. Optional until the render core implements it; a page without it cannot be a
   * source of reference images (`captureDeterministic` of tests/browser/harness.ts refuses).
   */
  renderExact?(frames: number): Promise<ExactFrame>;
  /**
   * Pause/resume the main loop without changing sim time semantics (the session simply does not advance).
   * v2: LOCAL ONLY. Nothing pauses in a shared universe: on a network session this stops presentation only,
   * and a test that needs a quiet moment holds the clock instead.
   */
  setPaused(paused: boolean): void;
  hdrStats(): Promise<{ maxLuminance: number; meanLuminance: number; nanPixels: number }>;
  audio(): AudioProbe | null;
  map(): MapElementInfo[];
  /** Scenario/lab identification so tests can assert they are looking at the right page. */
  page: { kind: 'app' | 'lab'; name: string; scenarioId: string | null };
  /**
   * v2, optional until the app integrations fill them (wave 4.5 and 5.3): which session the page runs
   * ('local' = an in-process universe, 'net' = the network replica; null = no session), the network probe
   * (null on a local session) and a copy of the client stores (null without stores).
   */
  sessionKind?(): 'local' | 'net' | null;
  net?(): NetProbe | null;
  stores?(): StoresDump | null;
  /** Comes into the shared universe at a place or a station: what a player asks for, and the server decides. */
  enter?(request: StandRequest): Promise<unknown>;
  /**
   * Footage only (the app page; tools/footage): the lens and the camera limits of a cinematic take, changed
   * during it (a dolly zoom, a telephoto, a pull-back to the planets). Each field: a value sets it, null returns
   * it to the game's own, absent leaves it. Returns what is in force now. The URL flags `&fov=`, `&chasemax=`,
   * `&mapmax=`, `&mapflare=` set the same at the start (src/app/settings.ts). Presentation only.
   */
  setCinema?(options: CinemaOptions): CinemaState;
}

export interface CinemaOptions {
  /** Vertical field of view of the chase and map views, degrees (the cockpit's is its own). */
  fov?: number | null;
  /** The chase camera's farthest distance, m (the game's: the craft's `cameras.chase.maxDistance`). */
  chaseMax?: number | null;
  /** The map view's farthest distance from its focus surface, m (the game's: 2e9). */
  mapMax?: number | null;
  /** The lens flare in the outside views (the game's: true). */
  flare?: boolean | null;
  /** The lens flare in the map view (the game's: true, except while a map reach of the footage's own is set). */
  mapFlare?: boolean | null;
  /** Exposure floor, EV100, of the chase and map views (an operator's iris; the game's: none / the map's own). */
  minEv?: number | null;
  /** Exposure compensation, EV, of the chase and map views (the game's: 0). */
  ev?: number | null;
  /** Scale of the whole lens flare (the game's: 1; 0 = none, 0.15 = a soft glint). */
  flareGain?: number | null;
  /**
   * The chase view as a camera standing on the ground (a tripod at a press site, a tracking mount): its eye at a
   * place fixed to a body, aimed at the followed vessel, at a place fixed to the body, or between the two
   * (the game's: null, the orbit about the vessel). Presentation only, as the rest.
   */
  anchor?: CinemaAnchor | null;
}

/** A ground camera of the chase view (CinemaOptions.anchor). Places turn with their body. */
export interface CinemaAnchor {
  bodyId: string;
  /** The eye: latitude and longitude, degrees. */
  latDeg: number;
  lonDeg: number;
  /** Height of the eye above the ground (or the sea) under it, m; with `asl`, above the body's datum radius. */
  height: number;
  asl?: boolean;
  /** A place to aim at: latitude, longitude (deg) and height above the datum radius (m). Absent: the vessel. */
  aim?: { latDeg: number; lonDeg: number; alt: number } | null;
  /** Share of the vessel's centre of mass in the aim, 0..1 (0: the place `aim`; default 0 with `aim`, else 1). */
  vesselShare?: number;
  /** The view turned up from the aim, degrees (positive: the aim lies below the centre of the frame). */
  tiltDeg?: number;
  /** The view turned right from the aim, degrees. */
  panDeg?: number;
}

export interface CinemaState {
  /** Overrides in force (null: the game's own value). */
  fov: number | null;
  chaseMax: number | null;
  mapMax: number | null;
  /** What is drawn: the flare in the outside views, and in the map view. */
  flare: boolean;
  mapFlare: boolean;
  minEv: number | null;
  ev: number | null;
  flareGain: number;
  /** The ground camera in force (null: none). */
  anchor?: CinemaAnchor | null;
}

declare global {
  interface Window {
    __test?: TestApi;
    __perf?: PerfSnapshot;
  }
}

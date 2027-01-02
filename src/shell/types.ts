/**
 * What the shell receives from its host (the app, a lab, a test) and what it asks of it. src/shell imports only
 * src/core, so everything else arrives here: the session's stores and commands, the key tables of the input
 * contexts and their labels, the number rule, the boot progress, the live snapshot, the vehicle analysis, the
 * settings model, and a sink for the scrim rectangles. What the shell needs done outside the DOM (the camera's
 * framing and flights, the input context, the keyboard capture) it asks for as an intent.
 */
import type { RemovedShip, UniverseRules } from '@/core/contracts/net';
import type { ClientStores, SpawnRequest, Store, UniverseCommands } from '@/core/contracts/session';
import type { SimSnapshot } from '@/core/contracts/sim';
import type { VehicleCapabilities } from '@/core/contracts/vehicle';
import type { ScrimRect } from './dom/kit';
import type { NumberFormat } from './format';
import type { MenuLibrary, MenuVehicle } from './library';

/** One key of a context table (src/input/contexts.ts, structurally). */
export interface ShellKey {
  code: string;
  action: string;
}

export interface ShellKeys {
  menu: readonly ShellKey[];
  transit: readonly ShellKey[];
  /** The keys of the flight table's `flightMenu` action (the flight menu's prompt names them). */
  flightMenu: readonly string[];
  /** The key of the pilot list in flight. */
  pilotList: string | null;
  /** The label of a key code, as the HUD's key help shows it (`keyLabel`). */
  label(code: string): string;
  /** The flight table's reference card, grouped, its keys already labelled (`keyHelpEntries` of src/input): the controls reference renders it. */
  flightHelp: readonly { group: string; keys: readonly string[]; text: string }[];
}

/** The session the menu acts on: its stores and its universe commands (a NetSession's, a LocalSession's, a fixture's). */
export interface ShellSession {
  /**
   * `stores.removedShips` (the lead's `ClientStores` member, 2026-12-02) is what the
   * universe removed of the account's craft while it had no session: My Ships states it, newest first, with
   * when and why. Absent = the session states none (Practice never does).
   */
  stores: ClientStores;
  universe: UniverseCommands;
}

/** One step of the cold start as the title's status line reports it (real progress). */
export interface BootStep {
  label: string;
  done: number;
  total: number;
  finished: boolean;
}

export interface BootProgress {
  steps: readonly BootStep[];
  /** True when the title's key may be used: what it leads to is on the page, or says what it still waits for. */
  mayClick: boolean;
  /** True when nothing of the title's picture is still arriving: the progress goes. */
  pictureFinal: boolean;
  /** Why this device is shown no picture, for as long as it has none; null: it is, or will be. */
  trouble: string | null;
}

/** The account service's answer for a callsign: free, taken (with free ones like it), or not a callsign (the service's words why). */
export type CallsignCheck = { status: 'available' } | { status: 'taken'; suggestions: string[] } | { status: 'invalid'; reason: string };

/**
 * Who the player is in the shared universe: the account's callsign (null until the first Play creates the account),
 * the check of a callsign, a suggestion, the rule in words, and the account's creation.
 */
export interface IdentityHost {
  callsign(): string | null;
  check(name: string): Promise<CallsignCheck>;
  generate(): string;
  rule(): string;
  create(name: string): Promise<unknown>;
  /**
   * Bind this browser to the account a recovery code belongs to (Settings > Callsign). The answer carries
   * the account's new code, which ends the typed one and which the menu shows until the player confirms it is saved
   * (null: the account is theirs and the new code did not arrive; the typed one may have ended all the same). Absent = the page cannot take a code.
   */
  recover?(code: string): Promise<{ ok: true; callsign: string; recoveryCode: string | null } | { ok: false; reason: string }>;
  /** A recovery code for this account; one made before stops working. Absent = the page offers none. */
  renewRecoveryCode?(): Promise<{ ok: true; recoveryCode: string } | { ok: false; reason: string }>;
}

/**
 * The graphics settings as the settings screen shows them: capability-settings' model (`GraphicsModel` of
 * src/bench/settings.ts, structurally; src/shell imports only src/core). The names of the levels and presets, the
 * resolutions a display can choose between and every predicted time are that model's.
 */
export interface GraphicsView {
  /** The preset the profile is, or 'custom'. */
  preset: string;
  resolution: {
    pixelCap: number;
    /** The cap is the display's own pixels. */
    native: boolean;
    internalPx: readonly [number, number];
    /** The lowest the dynamic resolution goes, and whether there is any range between it and the cap. */
    floorPx: readonly [number, number];
    dynamic: boolean;
    displayPx: readonly [number, number];
    /** What a change of the resolution may ask for on this display, ascending; the last is the display's own pixels. */
    caps: readonly number[];
  };
  rows: readonly {
    settingId: string;
    label: string;
    level: string;
    /** The levels the setting offers, lowest first. */
    levels: readonly string[];
    /** 'live' = in force at the next frame; 'rebuild' = the renderer restarts the view under its one-second fade. */
    apply: 'live' | 'rebuild';
    /** Predicted GPU time of this setting in the heaviest shot, ms; null before a calibration. */
    predictedMs: number | null;
  }[];
  /** The predicted frame against the governor's budget, ms. */
  estimate: { gpuMs: number | null; budgetMs: number };
  /** Wall time of the measurement the predictions come from; null = none. */
  calibratedWallMs: number | null;
}

/** One change of the graphics settings. */
export type GraphicsChange = { preset: string } | { settingId: string; level: string } | { pixelCap: number };

/** The calibration's progress (capability-settings' `CalibrationProgress`, structurally). */
export interface CalibrationProgressView {
  phase: string;
  index: number;
  of: number;
  label: string;
  elapsedS: number;
}

/**
 * The graphics part of Settings, hosted by the page (the app's `startGraphics` / `storeManual` /
 * `Renderer.setQuality` wiring of docs/handoff/capability-settings.md section 10; the shell lab's
 * labs/shell/settingsHost.ts). The shell shows what it states and asks for changes; it decides none of it.
 */
export interface GraphicsHost {
  /** The model as it stands. After `apply` or `reset` was CALLED it has the new values at once; the picture follows. */
  view(): GraphicsView;
  /** The model as it WOULD stand after `change` (nothing is applied or stored): the time a level buys. */
  preview(change: GraphicsChange): GraphicsView;
  /** The presets, lowest first. */
  presets: readonly string[];
  /**
   * Apply a change to the renderer and store it as the player's own choice. Resolves when it is in force: at the
   * next frame, or after the one-second fade of a setting that restarts the view.
   */
  apply(change: GraphicsChange): Promise<void>;
  /** Drop the player's own choices: back to what the calibration (or the starting preset) gave. */
  reset(): Promise<void>;
  /** The graphics adapter the profile is for, in the capability gate's words. */
  adapter: string;
  /** Where the profile's base came from: a calibration, its one-second look alone, a calibration that failed, or the starting preset of the adapter's class. */
  origin(): 'calibration' | 'probe' | 'failed' | 'seed';
  /**
   * Why the calibration should be run again (capability-settings' `staleNow`: the record against the browser and
   * the display, and since its review 2 against the canvas it is applied to and the adapter); empty when it is current.
   */
  stale(): readonly ('notCalibrated' | 'benchVersion' | 'browser' | 'display' | 'canvas' | 'adapter')[];
  /** What the player set by hand, by setting id ('pixelCap' = the resolution): it overrides the calibration. */
  overrides(): readonly string[];
  calibration: {
    /** What a run flies, in order, in the table's words. */
    shots: readonly string[];
    /** About how long a run takes, s; null when the page does not know. */
    seconds: number | null;
    /** Run it; null when this page cannot (`unavailable` then says why, in the player's words). */
    run: ((onProgress: (p: CalibrationProgressView) => void) => Promise<{ outcome: 'calibrated' | 'belowMinimum' | 'failed' | 'interrupted'; preset: string; notes: readonly string[] }>) | null;
    unavailable: string | null;
  };
}

/** The settings the menu hosts beside its own (capability-settings owns what the graphics settings are; the shell renders and edits them). */
export interface SettingsHost {
  graphics: GraphicsHost | null;
  sound: SoundHost;
  /** The performance test; absent until there is a picture to test. */
  performance?: {
    open(): void;
    /** Why it cannot run now; null: it can. */
    unavailable(): string | null;
  };
}

/** The sound's volume (0..1, as the slider shows it) and mute; the host keeps them. */
export interface SoundHost {
  volume(): number;
  setVolume(volume: number): void;
  muted(): boolean;
  setMuted(muted: boolean): void;
}

/** The hero of a screen: what the camera shows in the free area. */
export type HeroSubject =
  /** The planet from the menu's orbit (title, Play, the reading screens). */
  | 'earth'
  /** The chosen craft, whole, on the turntable (Hangar, choose a craft); `exploded` = its stages drawn apart. */
  | 'turntable'
  /** A launch site from above with its pads in view (choose a pad): `siteId`. */
  | 'site'
  /** One pad from a few kilometres (the briefing): `siteId`, `padId`. */
  | 'pad'
  /** The flight's own view (the flight menu, the transit). */
  | 'flight';

/** How far what the host fetches for a hero has come: `done` of `total` bytes or pieces; `total` null = the host knows only that it is on its way. */
export interface HeroArrival {
  unit: 'bytes' | 'pieces';
  done: number;
  total: number | null;
}

/**
 * WHAT THE STAGE SHOWS NOW, AS THE HOST DRAWS IT (menu-round, the lead's finding of 2026-12-08: on a cold page the
 * turntable's craft, its pad and the ground under it arrive seconds after "Choose a craft", and the screen offered
 * TAKE APART, TURN, ZOOM and the stages' card for a craft that was not drawn). The shell offers the keys and cards
 * of a hero only while the hero it asked for (the last 'frame' intent) is what is drawn, and while it is not, the
 * stage says what is arriving and how far.
 */
export interface HeroShown {
  /** The subject drawn now: the one asked once it is drawn (for 'turntable', the craft `vehicleId` stands on its pad), else what is drawn instead. */
  subject: HeroSubject;
  /** 'turntable': the craft drawn on it (null: none, the pad stands empty while the craft arrives). Null for every other subject. */
  vehicleId: string | null;
  /** 'site' and 'pad': the site drawn. */
  siteId: string | null;
  /** 'pad': the pad drawn. */
  padId: string | null;
  /** What is on its way for the hero asked while it is not drawn, and how far as the host knows it; null when nothing is, or when the host cannot say. */
  arriving: HeroArrival | null;
}

/** Why the host ended a flight the player did not leave (lead decision 7 of the fix round). */
export interface FlightEnd {
  /**
   * 'rolledBack' the craft stayed on its pad past the longest stay (or past the disconnect grace) and went back to
   * the hangar; 'takenOver' the account attached from another tab or device; 'destroyed' the vessel is gone;
   * 'sessionLost' the session was lost past the reconnect grace while flying; 'resumeRefused' a resume was refused;
   * 'notLetIn' the player could not come in at a place; 'practiceLost' the page had to be loaded anew under a practice flight.
   */
  cause: 'rolledBack' | 'takenOver' | 'destroyed' | 'sessionLost' | 'resumeRefused' | 'notLetIn' | 'practiceLost';
  /** The craft's name as the snapshot had it (a player's string); of somebody who was let in at a place and could not be again, that place. Null: they sat in no craft. */
  craftName: string | null;
  /** The server's own words, when it gave any. */
  reason: string | null;
}

/** Where somebody comes into the world; `place` null: where they were. `name` is what players read. */
export interface ComesIn {
  place: string | null;
  name: string;
}

/** What somebody who only looks on sees first. */
export type WatchedFrom = { craft: string } | { site: string; pad: string };

/** What the shell asks of its host. */
export type ShellIntent =
  /** The input context to switch to (InputSystem.setContext). */
  | { kind: 'context'; context: 'menu' | 'transit' | 'flight' }
  /**
   * The screen's hero and the area that is truly FREE for it, CSS px of the viewport: nothing of the menu covers
   * it (the rail, the bars, the strips and the panels of the screen are outside). The host frames the subject
   * whole inside it. For 'turntable' `vehicleId` is the craft to show: always a PRESENTABLE vehicle. `quiet` = a
   * reading panel stands over the free area (the rules, the credits, the controls): the planet is framed lower
   * behind it (src/camera `menuFraming`).
   */
  | { kind: 'frame'; screen: string; subject: HeroSubject; vehicleId: string | null; siteId: string | null; padId: string | null; exploded: boolean; quiet: boolean; free: { x0: number; y0: number; x1: number; y1: number } }
  /** Begin the transit to a pad for this request (the spawn is in flight; `practice` = a LocalSession's). */
  /**
   * The launch's transit; `startView` the view its flight begins in: the briefing's OUTSIDE
   * ('chase') or CABIN ('cockpit'), always 'chase' for a craft without a cabin (`VehicleDef.cockpit` null). `again`:
   * from a lost flight, which goes straight to the pad instead of down from orbit.
   */
  | { kind: 'transit'; request: SpawnRequest; practice: boolean; startView: 'chase' | 'cockpit'; again?: boolean }
  /** The autopilot is to fly from the pad, asked for on the way to it; a second time: it is not. */
  | { kind: 'autopilot' }
  /** The spawn was acknowledged (gate G1 of the transit). */
  | { kind: 'spawnAcknowledged'; vesselId: string }
  /** The transit is called off (refused, queued, or back while a gate held): the camera rises back to the menu. */
  | { kind: 'riseBack'; reason: string | null }
  | { kind: 'resume'; vesselId: string }
  /** Into the world on foot: at a place, or (null) where the player's person is. */
  | ({ kind: 'comeIn' } & ComesIn)
  /** Leave the flight: the reverse transit; the host calls `Shell.left()` when the camera is back at the menu. */
  | { kind: 'leave' }
  /** The player's explicit choice on the capture control (fullscreen and keyboard lock are opt-in). */
  | { kind: 'capture'; on: boolean }
  /** "Less motion" as it stands (the player's stored choice, else the system's preference), said once at the start and at every change: the host stops the camera's drift. */
  | { kind: 'motion'; reduced: boolean }
  /** The turntable (Hangar, choose a craft): turn the display vessel by `turn` steps (+ = to the right) and zoom by `zoom` steps (+ = closer). */
  | { kind: 'turntable'; turn: number; zoom: number }
  /** Only look on, and be nobody there: from a craft, or a pad. */
  | { kind: 'watch'; from: WatchedFrom; name: string };

export interface ShellDeps {
  /** Where the shell's DOM goes: over the canvas. */
  root: HTMLElement;
  /** The canvas the scrim rectangles are measured against. */
  canvas: HTMLElement;
  defs: MenuLibrary;
  format: NumberFormat;
  keys: ShellKeys;
  /** The lobby session (the menu fixture until netcode-client; then the NetSession). */
  lobby: ShellSession;
  /** Practice (offline): a LocalSession on the local rules; null when the page offers none. */
  practice: ShellSession | null;
  publishScrim(rects: readonly ScrimRect[]): void;
  boot(): BootProgress;
  /** The live snapshot (site solar views, the flight menu); null before the first frame. */
  snapshot(): SimSnapshot | null;
  /**
   * The screens the title's key leads to (hub/play, deploy/vehicle) rastered once by Chrome, unseen, as soon as the
   * title stands - before the scene's first frame where the shell ticks during the boot
   * (menu-round item 7: Chrome's raster pipelines for their kinds of paint then exist before the key, and their
   * compiles fall on the still title). Absent or true: yes; false: no (an A/B, the lab's `&warm=0`).
   */
  warmAhead?: boolean;
  /**
   * What a vehicle can do under the rules in force (from the host: of the menu's file until the program is here,
   * then the simulation's own analysis): the read-outs, the reach ladder and the PAD CLASS, which is derived
   * there from the class limits of the rules and the vehicle's lift-off mass and diameter (or its pad interface).
   */
  capabilities(vehicle: Pick<MenuVehicle, 'id'>, rules: UniverseRules): VehicleCapabilities;
  /**
   * The tolerances a pad's limits are compared with (fleet-data's `LIMIT_TOLERANCE`, a share of the mass, and
   * `DIAMETER_TOLERANCE`, m, of src/sim/vessel/validate.ts): the pad screen offers exactly the pads the spawn's
   * validation accepts.
   */
  padLimitTolerance: { massShare: number; diameter: number };
  settings: SettingsHost | null;
  identity: IdentityHost | null;
  /** Friends by link: whose link the page was opened with (their callsign), the player's own link, and the clipboard. */
  friends?: { join: string | null; link(callsign: string): string; copy(text: string): Promise<void> };
  /** The place the page was opened for: the player's first press leads there. */
  opensAt?: ComesIn;
  /** The player's crews: the page's own panel, over the menu. Absent: there are none here. */
  crews?: { open(): void };
  /** Take the account back from the tab or device that flies it (the link says 'takenOver'). Absent: the page cannot. */
  takeBack?(): void;
  /** The capacity report of the lobby, when one is published (the Universe screen's slot); null otherwise. */
  capacityReport(): string | null;
  /** Wall clock, ms since the Unix epoch (My Ships' "last flown" and "kept for"). */
  wallNow(): number;
  /**
   * Where a pad is on the screen now, CSS px of the viewport, or null when it is not in view (behind the globe,
   * off the frame): the pad screen marks the pads of the site on the live globe with it. Absent = no markers.
   */
  project?(siteId: string, padId: string): { x: number; y: number } | null;
  /**
   * Where a point of a site's body (latitude and longitude, deg, at the site's own height) is on the screen now,
   * CSS px of the viewport, or null when it is not in view: the wall map of a site (its coast, drawn while its
   * sun is down) lies on the live globe through it. Absent = no map is drawn.
   */
  projectGeo?(siteId: string, latDeg: number, lonDeg: number): { x: number; y: number } | null;
  /**
   * Where the menu keeps what it remembers between visits (prefs.ts): the page's `localStorage` when absent, a
   * store of the host's, or null for none.
   */
  storage?: Pick<Storage, 'getItem' | 'setItem'> | null;
  /**
   * The pictures the cards carry: renders of the game itself (public/assets/ui/cards, with their provenance),
   * as `id -> URL`. A card whose picture is not in the map shows none (never an empty box).
   */
  cards?: Readonly<Record<string, string>>;
  /** The host answers the 'watch' intent. Absent: the menu offers nothing to look at. */
  spectate?: boolean;
  /**
   * What the stage shows now (`HeroShown`), read by the shell at its text clock (10 Hz) and whenever it builds a screen. Absent: the host draws every hero the
   * moment it is asked, and the shell offers its keys at once (what every host did until menu-round).
   */
  heroShown?(): HeroShown;
  /** The fullscreen and keyboard capture state the input system reports. */
  captured(): boolean;
  intent(i: ShellIntent): void;
  /** Report an error (window.__test.errors). */
  reportError(message: string): void;
  reducedMotion?: boolean;
  uiScale?: number;
}

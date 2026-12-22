/**
 * What the page was asked for: the scenario, the scripted test pilot, the first view and a few presentation
 * switches for measurements. Everything here is presentation or test plumbing; nothing reaches physics except
 * the choice of scenario, which the simulation records in `SimSnapshot.scenario` (only a pad start with no
 * stage fired and `cheatCounter` 0 counts as a mission proof).
 *
 * TWO PATHS. Without `?scenario=` the page is THE GAME: the gate, the title, the menu over the live scene, and a
 * flight where the transit hands it over (the menu path; menu.ts). With `?scenario=<id>`, or with `&pilot=1`
 * alone, it is THE DIRECT PATH the tests, the reference images and the browser mission fly: that scenario at
 * once, behind the loading screen (`isDirectPath`).
 *
 *   ?scenario=<id>        fly this scenario at once (the direct path)
 *   &pilot=1              start the scripted test pilot (src/pilot) as soon as the page is ready (ARCHITECTURE 18.2):
 *                         on the direct path at the reveal (the default mission scenario when none is named); with
 *                         `&menu=1` on the menu path, where the transit hands the launched craft over
 *   &menu=1               the menu path even with `&pilot=1` (the browser mission through the menu)
 *   &menuscenario=<id>    the scenario the menu's universe is made from (default: the definitions' scenario whose
 *                         start enters no craft, see menuScenario)
 *   &reduced=1            less motion in the menu (default: the player's stored choice, else the system's)
 *   &uiscale=<n>          the menu's size (default: the player's stored choice)
 *   &view=chase|cockpit|map   first view (default chase)
 *   &capture=1            ask for fullscreen + keyboard lock on the first key press or click (default: the game
 *                         starts windowed and uncaptured, every binding works, and the player captures the keyboard
 *                         with the HUD's capture control when wanted)
 *   &pilotlabel=0         do not show the "TEST PILOT" status line while the scripted pilot flies (clean footage)
 *   &capturepill=0        do not show the HUD's keyboard-capture control (clean footage)
 *   &perf=features        render-core attribution mode (exact per-feature GPU times, a little slower)
 *   &scale=<0.5..1>       pin the internal render scale (budgets are stated at 1)
 *   &governor=off         pin the quality governor at 1
 *   &hud=0                start with the HUD hidden (F2 shows it)
 *   &mute=1               master volume 0
 *   &deterministic=1      fixed 1/60 s frame steps and the renderer's deterministic mode from the first frame
 *   &endpoints=1|0        ask (or do not ask) for the endpoint document (delivery.ts; default: a built page asks,
 *                         the dev server's page does not and reads its plain tile files)
 *   &bootpack=0           a page that reads packs (delivery.ts) takes no boot pack (a measurement of what it saves)
 *   &packcache=1          a page that reads packs keeps their bytes in the origin-private file system (default: it
 *                         does not; see `packCache` below for the measurement)
 *   &nearsea=starts       the menu path begins the ocean's near sea with the starts, beside the lighting (default:
 *                         the ocean begins it after its first frame; the paired arm of request app-integration-38)
 *   &ballast=<iterations> the GPU ballast flag: a slower graphics card, simulated (ballast.ts)
 *   &paused=1             the simulation paused from the first frame, as the pause key does: it stays at the
 *                         scenario's first instant
 *                         Both together are the FROZEN START for reference captures, as the lab pages have it
 *                         (request lead-6): the camera also stands in its final pose from the first frame
 *                         (no opening swing, no blend, the head's sway settled), so that
 *                         `window.__test.renderExact` gives the same picture on every load.
 *
 * FOOTAGE FLAGS (test/footage only; tools/footage). Absent, the game is exactly as without them:
 *   &pilotwarp=0          the scripted pilot flies with no physics warp (MissionPilotOptions.physicsWarp false):
 *                         ascent, braking, entry and chutes at 1x; rails warp on coasts is unchanged
 *   &mapmax=<m>           the map view's farthest distance from its focus surface (default MAP_MAX_DISTANCE,
 *                         2e9 m; e.g. 1e13 for the whole solar system). With it the map view draws no lens
 *                         flare (the star's glare washes out a zoomed-out map; docs/requests/home-by-role-4.md)
 *   &mapflare=0|1         no lens flare in the map view / the flare there as the game draws it (default: 1,
 *                         0 when `&mapmax=` is given)
 *   &chasemax=<m>         the chase camera's farthest distance (default: the craft's cameras.chase.maxDistance)
 *   &fov=<deg>            the vertical field of view of the chase and map views (default 55 and 50 deg); the
 *                         cockpit's is unchanged
 * `window.__test.setCinema({ fov, chaseMax, mapMax, flare, mapFlare })` changes the lens, the limits and the flare
 * during a take (src/app/cinema.ts).
 */
import { isPresentableVehicle } from '@/core/access/presentable';
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import { joinOf } from './joinLink';

export interface AppSettings {
  scenarioId: string | null;
  /** The menu path was asked for by name (`&menu=1`). */
  menu: boolean;
  /** The scenario the menu's universe is made from, when the page names one. */
  menuScenarioId: string | null;
  /** Less motion in the menu, when the page states it (null: the menu's stored choice or the system's). */
  reducedMotion: boolean | null;
  /** The menu's size, when the page states it. */
  uiScale: number | null;
  pilot: boolean;
  view: string;
  /** Request fullscreen + keyboard lock on the first gesture (opt-in; default false). */
  captureKeyboard: boolean;
  /** Show "TEST PILOT · <phase>" while the scripted pilot flies (default true). */
  pilotLabel: boolean;
  /** Show the HUD's keyboard-capture control (default true). */
  capturePill: boolean;
  perfFeatures: boolean;
  renderScale: number | null;
  governorOff: boolean;
  hud: boolean;
  mute: boolean;
  /** Fixed frame steps and the renderer's deterministic mode from the first frame (default false). */
  deterministic: boolean;
  /** The simulation paused from the first frame (default false). */
  paused: boolean;
  /** Ask for the endpoint document, when the page states it (`&endpoints=1|0`; null: a built page asks, the dev server's does not). */
  endpoints: boolean | null;
  /** Take the boot pack of the endpoint document (default true; `&bootpack=0`: a measurement without it). */
  bootPack: boolean;
  /**
   * Keep pack bytes in the origin-private file system (`&packcache=1`). DEFAULT FALSE, BY MEASUREMENT: on a first
   * visit the cache as it stands costs more than the whole download (the cold start on the stack's production
   * page at 50 Mbit/s, runs c6 and c7 of 2026-12-03: Play at 378.9 s with it, 95.1 s without; the terrain
   * feature's first view 278 s against 22 s). It comes back as the default when its owner has cured it (the
   * builder of the loaders; docs/handoff/app-integration-1.md section 5a.1).
   */
  packCache: boolean;
  /**
   * When the ocean's near sea is begun on the menu path (request app-integration-38): 'first' (DEFAULT) by the
   * ocean itself in a task after its first frame, so that the lighting the title's first frame waits for compiles
   * alone; 'starts' (`&nearsea=starts`) with the first stage's starts, beside the lighting. CHOSEN BY THE RECORD
   * (the cold start in gpu-quiet, three of each arm alternating): the first frame 0.2 to 0.4 s earlier with
   * 'first' in both lighting forms (run c16, 'sites': 5.73 to 5.85 s against 6.05 to 6.27; run c17, 'loop':
   * 5.63 to 5.88 against 5.95 to 6.01), and Play not later on the 'loop' form (22.10 to 22.39 s against 22.40 to
   * 22.68): Play is held by the ground and the opening move, never by the sea.
   */
  nearSea: 'starts' | 'first';
  /** The friend whose link opened the page (`?join=`), a callsign; null without one. */
  join: string | null;
  /**
   * THE GPU BALLAST FLAG (`&ballast=<iterations>`): a slower graphics card, simulated - a march of that many
   * steps over every internal pixel in a pass of its own (ballast.ts). With it the calibration must choose a
   * lower profile that still holds the frame rate (the brief's acceptance). 0: none, and the pass is not made.
   */
  ballast: number;
  /** Footage: the scripted pilot may use physics warp (default true; `&pilotwarp=0`: it flies at 1x). */
  pilotWarp: boolean;
  /** Footage: the map view's farthest distance from its focus surface, m (`&mapmax=`; null: MAP_MAX_DISTANCE). */
  mapMax: number | null;
  /** Footage: lens flare in the map view (`&mapflare=0|1`; null: the default, off when `mapMax` is given). */
  mapFlare: boolean | null;
  /** Footage: the chase camera's farthest distance, m (`&chasemax=`; null: the craft's own). */
  chaseMax: number | null;
  /** Footage: vertical field of view of the chase and map views, degrees (`&fov=`; null: the rigs' own). */
  fovDeg: number | null;
}

/** A positive finite number from the query, else null (absent, empty, not a number, out of range). */
function positiveParam(query: URLSearchParams, key: string, max = Infinity): number | null {
  const raw = query.get(key);
  if (raw === null || raw.trim() === '') return null;
  const x = Number(raw);
  return Number.isFinite(x) && x > 0 && x <= max ? x : null;
}

export function readSettings(query: URLSearchParams): AppSettings {
  const scale = Number(query.get('scale') ?? '');
  const uiScale = Number(query.get('uiscale') ?? '');
  const ballast = Number(query.get('ballast') ?? '');
  return {
    pilotWarp: query.get('pilotwarp') !== '0',
    mapMax: positiveParam(query, 'mapmax'),
    mapFlare: query.has('mapflare') ? query.get('mapflare') !== '0' : null,
    chaseMax: positiveParam(query, 'chasemax'),
    fovDeg: positiveParam(query, 'fov', 170),
    ballast: Number.isFinite(ballast) && ballast > 0 ? Math.round(ballast) : 0,
    scenarioId: query.get('scenario'),
    menu: query.get('menu') === '1',
    menuScenarioId: query.get('menuscenario'),
    reducedMotion: query.has('reduced') ? query.get('reduced') === '1' : null,
    uiScale: query.has('uiscale') && Number.isFinite(uiScale) && uiScale > 0 ? uiScale : null,
    pilot: query.get('pilot') === '1',
    view: query.get('view') ?? 'chase',
    captureKeyboard: query.get('capture') === '1',
    pilotLabel: query.get('pilotlabel') !== '0',
    capturePill: query.get('capturepill') !== '0',
    perfFeatures: query.get('perf') === 'features',
    renderScale: Number.isFinite(scale) && scale >= 0.25 && scale <= 1 ? scale : null,
    governorOff: query.get('governor') === 'off',
    hud: query.get('hud') !== '0',
    mute: query.get('mute') === '1',
    deterministic: query.get('deterministic') === '1',
    paused: query.get('paused') === '1',
    endpoints: query.has('endpoints') ? query.get('endpoints') === '1' : null,
    bootPack: query.get('bootpack') !== '0',
    packCache: query.get('packcache') === '1',
    join: joinOf(query),
    nearSea: query.get('nearsea') === 'starts' ? 'starts' : 'first',
  };
}

/** True when the page flies a scenario at once (the direct path); false: the menu has the page from the title on. */
export function isDirectPath(settings: Pick<AppSettings, 'scenarioId' | 'pilot' | 'menu'>): boolean {
  return settings.scenarioId !== null || (settings.pilot && !settings.menu);
}

/**
 * The scenario the menu's universe is made from: the one the page names (`&menuscenario=`), else the first
 * scenario of the definitions in id order whose start ENTERS NO CRAFT (a start of kind 'none': a universe with
 * nobody in it, every pad free, the clock running from the scenario's instant). The data decides; no scenario id
 * is named in code. There is no other default: a library without such a scenario cannot open the menu, and the
 * error says so.
 */
export function menuScenario(defs: DefLibrary, requested: string | null): string {
  if (requested !== null) return resolveScenario(defs, requested);
  const pick = Object.keys(defs.scenarios)
    .sort()
    .find((id) => defs.scenarios[id]!.start.kind === 'none');
  if (pick === undefined) throw new Error("The menu needs a scenario whose start enters no craft (start.kind 'none') under data/defs/scenarios: none is defined. Name one with &menuscenario=<id>, or fly one with ?scenario=<id>.");
  return pick;
}

/** A scenario that can be flown as a mission proof: a pad start, nothing fired, milestone rules to judge it by. */
export function isMissionScenario(s: ScenarioDef): boolean {
  return s.start.kind === 'pad' && s.stagesAlreadyFired === 0 && s.milestones.length > 0;
}

/**
 * The scenario the game opens when none is asked for: the first mission scenario of the definitions in id
 * order whose vehicle can be shown (the data decides; no scenario id is named in code). The library holds
 * vehicles whose models are not authored yet (src/core/access/presentable.ts): a scenario that flies one is
 * opened when it is asked for by name, not by default. Falls back to the first mission scenario, then to the
 * first scenario of any kind.
 */
export function defaultScenario(defs: DefLibrary): string {
  const ids = Object.keys(defs.scenarios).sort();
  const missions = ids.filter((id) => isMissionScenario(defs.scenarios[id]!));
  const pick = missions.find((id) => isPresentableVehicle(defs, defs.scenarios[id]!.vehicle)) ?? missions[0] ?? ids[0];
  if (pick === undefined) throw new Error('No scenario is defined under data/defs/scenarios.');
  return pick;
}

export function resolveScenario(defs: DefLibrary, requested: string | null): string {
  if (requested === null) return defaultScenario(defs);
  if (!defs.scenarios[requested]) {
    const known = Object.keys(defs.scenarios).sort().join(', ');
    throw new Error(`Unknown scenario "${requested}". Defined scenarios: ${known}.`);
  }
  return requested;
}

/**
 * The browser mission: the real app in real Chrome on the discrete GPU, the scripted
 * test pilot inside the page (`/?scenario=lunar-direct&pilot=1`), flying lunar-direct from the pad to splashdown
 * in real time through `Sim.advance(realDt, onControlTick)`: the same controls a player uses (`sim.setControls`,
 * `sim.commands`), no state write, no debug call, no teleport. About 45 minutes.
 *
 *   node tools/dev/heavy.mjs --class=gpu -- npx playwright test --project=mission
 *
 * Judged on:
 *  - the milestone gates of the headless mission (tests/mission/full-mission.test.ts), read from
 *    window.__test.milestones() and window.__test.state(): every gate that is a fact of a milestone record or of the
 *    final snapshot (the headless harness's own observers - Kepler revolution, clearance, step cost, determinism,
 *    residency on every tick of the final descent - have no browser counterpart and stay with the headless suite);
 *  - cheatCounter 0, pad start, crew alive, no incomplete terrain query, window.__test.errors empty for the whole
 *    flight, no console error;
 *  - frame time per pilot phase against ARCHITECTURE 17 / 29 (GPU p99 <= 11 ms at 1440p internal, main-thread
 *    frame p99 <= 6 ms, and the frame-interval line), measured under the GPU lock at 2560 x 1440, render scale 1,
 *    governor off. GPU and main thread: each phase's number is the median over its windows (up to 240 frames
 *    each, reset at every phase change and around every screenshot) of the window's percentile, as in
 *    tests/browser/app/app.perf.spec.ts. Asserted softly so the flight goes on: a miss is a finding, never a
 *    loosened line;
 *    The frame-interval line (ARCHITECTURE 29 as restated on 2026-11-12; v1 17 / 18.2), on all the display's
 *    frame intervals of a phase (the requestAnimationFrame time stamps the app records, src/app/frameIntervals.ts):
 *    the median within 1 % of the nominal period, dropped frames (an interval over 1.5 periods) at most 0.5 % of
 *    the phase's frames, no frame of 33 ms or more. The nominal period is that of the harness clock, measured
 *    before and after the flight (tests/browser/harness.ts), and the line is judged only when that clock is the
 *    nominal 60 Hz: with the monitor asleep Chrome paces frames at 57.5 Hz and the line cannot be judged;
 * the spec then fails saying so;
 *  - a screenshot at every milestone in the chase view (and the cockpit at the parking orbit and on the lunar
 *    surface, ARCHITECTURE 17.1 / 18.3), each with an image-statistics assertion and the HDR target free of NaN.
 *    A picture in a view just switched to waits for the exposure to reach its target (read
 *    from the exposure, not a time); a chase picture is taken in the
 *    rig's default framing (nobody turns the camera in this spec), which keeps the Earth or the Moon in the
 *    frame: both are asserted.
 *    Every picture is taken at a PICTURE STOP (src/app/pictureStops.ts): the spec hands the game the moments it
 *    wants (each milestone, and the ones a critic needs to judge the effects: the stages just apart, the last
 *    30 m of the lunar descent and the contact, the entry just past its peak heating from outside and from the
 *    couch, the chutes open, the splash at +0.2 / 1 / 3 / 10 s); in the frame such a moment is reached the game
 *    holds the simulation, as its pause key does, the spec takes the pictures and lets it run on. Nothing is
 *    written to the simulation: the pilot acts in the simulation's control ticks, which stand still with it.
 *
 * Output: out/screens/mission/*.png, out/mission/browser-mission.json (gates, windows, per-phase table, phase log).
 *
 * A PART OF THE FLIGHT: MISSION_UNTIL=<milestone id> ends the run when that milestone is recorded and its
 * pictures are taken (MISSION_UNTIL=MAX_Q: the pad, the lift-off and the first minute and a half of the ascent,
 * about three minutes with the load). Everything is the same machinery: the same page, pilot, picture stops,
 * windows and rules. Judged are the milestones up to that one in order, the rules (cheatCounter, pad start,
 * crew, terrain queries, errors), the gates of lift-off and max-q and the frame time of the phases flown; the
 * gates of the later milestones need the whole flight and are not judged. Output of a part:
 * out/mission/browser-mission-until-<milestone>.json and the pictures out/screens/mission/until-<milestone>-*.png
 * (the whole flight's files are left as they are).
 */
import fs from 'node:fs';
import path from 'node:path';
import type { Page } from '@playwright/test';
import { judgeIntervals, type IntervalVerdict } from '../../../src/app/frameIntervals';
import { focusCraft, gpuMadeSince, heroSettled, hooks, key, longFrameLine, mainThreadSince, recordGpuMade, slowFrameLine, waitMain, watchMainThread, type LongFrame } from '../app/menuDriver';
import type { PictureStop, PictureStopHit } from '../../../src/app/pictureStops';
import type { AppBrief } from '../../../src/app/testHooks';
import type { FrameBreakdown } from '../../../src/app/timing';
import type { MilestoneRecord } from '../../../src/core/contracts/sim';
import { assertDiscreteGpu, assertRealImage, expect, expectNoErrors, expectNominalClock, measureHarnessClock, openPage, saveScreenshot, test, withGpuLock, type FrameClockStats } from '../harness';

const repoRoot = process.cwd();
const SCENARIO = 'lunar-direct';
/** The craft the menu path chooses by name on "Choose a craft": the scenario's own vehicle (data/defs/scenarios/lunar-direct.json). */
const MISSION_CRAFT = 'meridian-lunar';
/**
 * HOW THE FLIGHT IS STARTED. `url` (the default): the direct path, `/?scenario=lunar-direct&pilot=1`. `menu`
 * (MISSION_VIA=menu): THROUGH THE MENU BY KEYBOARD on the page's local universe - the title, the hub, "Choose a
 * craft", "Choose a pad", the briefing, the launch key, the transit, the hand-over on the home pad - where the
 * scripted pilot takes the craft the launch seated and flies the mission the launch carried (`/?menu=1&pilot=1`;
 * src/app/menu.ts `missionOf`). The universe's scenario is then the one that enters no craft, and the flight is
 * judged by its milestones and its rules, not by the scenario's instant (the craft lifts off at the pilot's
 * launch time, which is the same plane crossing while the launch is less than ten minutes late).
 * The pictures and the record of the menu's flight are kept apart from the URL's (out/screens/mission-menu,
 * out/mission/browser-mission-menu.json).
 */
const VIA: 'url' | 'menu' = process.env.MISSION_VIA === 'menu' ? 'menu' : 'url';
const UNIVERSE = 'local-universe';
const SHOTS = VIA === 'menu' ? 'mission-menu' : 'mission';
/** The milestone a part of the flight ends at (see the header), or null for the whole flight. */
const UNTIL = process.env.MISSION_UNTIL || null;
const PART = UNTIL ? `until-${UNTIL.toLowerCase().replace(/_/g, '-')}` : null;
/** The views a milestone's pictures are taken in (the chase view first: the flight is watched in it; the cockpit last: its frame-time window follows it). */
const MILESTONE_VIEWS: ('chase' | 'cockpit' | 'map')[] = ['chase', 'map', 'cockpit'];
const WINDOW_FRAMES = 240;
const MIN_WINDOW_FRAMES = 60;
const FLIGHT_LIMIT_MS = 120 * 60_000;
const STALL_MS = 60_000;
const SURFACE_STAY_SECONDS = 600;
/** Milestones with a cockpit picture besides the chase one (17.1 "LEO cockpit", 18.3 "lunar surface from the cockpit"). */
const COCKPIT_AT = new Set(['EARTH_ORBIT', 'LUNAR_TOUCHDOWN']);
/** Milestones whose chase picture is mostly black space around the vehicle (relaxed image statistics). */
const SPACE = new Set(['EARTH_ORBIT', 'TLI_COMPLETE', 'MOON_SOI_ENTER', 'LUNAR_ORBIT', 'LUNAR_LIFTOFF', 'MOON_SOI_EXIT', 'EARTH_PERIGEE_TARGETED', 'ENTRY_INTERFACE']);
/**
 * `MISSION_TRACE_PHASES=<phase>,<phase>`: every time one of these pilot phases begins, a Chrome trace of the processes'
 * own events is recorded until it ends (at most TRACE_CAP_MS a phase; out/scratch/app-integration-1/traces/
 * mission-<phase>-<n>.json, its beginning marked `legs:begin:1`). FOR NAMING AN INTERVAL, NOT FOR A NUMBER (a traced
 * phase's frame lines are not the line's). With MISSION_UNTIL the flight is cut where the last of them is behind.
 */
const TRACE_PHASES = new Set((process.env.MISSION_TRACE_PHASES ?? '').split(',').map((s) => s.trim()).filter(Boolean));
const TRACE_CAP_MS = 30_000;
const TRACE_CATEGORIES = ['toplevel', 'gpu', 'gpu.dawn', 'disabled-by-default-gpu.dawn', 'gpu.service', 'viz', 'devtools.timeline', 'blink.user_timing', 'v8.gc'];

/** A moment of the flight the game holds at for pictures. */
interface StopSpec {
  stop: PictureStop;
  /** The milestone the pictures belong to: their file names begin with its number and name. */
  milestone: string;
  /** What follows the milestone in the file name ('' = the milestone's own picture). */
  suffix: string;
  views: ('chase' | 'cockpit' | 'map')[];
}

/**
 * The moments besides the milestones themselves. Triggers are the simulation's own events and read-outs
 * (pictureStops.ts); `after` keeps a trigger from an earlier part of the flight (the ascent pulls 3 g as well).
 * Heat flux in W/m^2: the entry peaks at about 3.2 MW/m^2.
 */
const EXTRA_STOPS: StopSpec[] = [
  // Staging: the stages half a second and two seconds apart.
  ...['STAGE_SEP_1', 'FAIRING_JETTISON', 'STAGE_SEP_2'].flatMap((m) =>
    [0.5, 2].map((t): StopSpec => ({ milestone: m, suffix: `plus-${t}s`, views: ['chase'], stop: { id: `${m}+${t}s`, trigger: { milestone: m }, seconds: t } })),
  ),
  // Lunar descent: the dust of the last 30 m, the contact and a second after it.
  ...[30, 10, 3].map((h): StopSpec => ({ milestone: 'LUNAR_TOUCHDOWN', suffix: `descent-${h}m`, views: ['chase'], stop: { id: `descent-${h}m`, trigger: { radarBelow: h, bodyId: 'moon' }, after: 'LUNAR_ORBIT' } })),
  { milestone: 'LUNAR_TOUCHDOWN', suffix: 'contact', views: ['chase'], stop: { id: 'contact', trigger: { event: 'touchdown', active: true, match: { surface: 'land' } }, after: 'LUNAR_ORBIT' } },
  { milestone: 'LUNAR_TOUCHDOWN', suffix: 'contact-plus-1s', views: ['chase'], stop: { id: 'contact+1s', trigger: { event: 'touchdown', active: true, match: { surface: 'land' } }, seconds: 1, after: 'LUNAR_ORBIT' } },
  // Reentry: just past the peak of the heating, from outside and from the couch; just past the peak of the load.
  { milestone: 'ENTRY_INTERFACE', suffix: 'peak-heating', views: ['chase', 'cockpit'], stop: { id: 'peak-heating', trigger: { peak: 'heatFlux', floor: 1e6, drop: 0.03 }, after: 'ENTRY_INTERFACE' } },
  { milestone: 'ENTRY_INTERFACE', suffix: 'peak-g', views: ['chase'], stop: { id: 'peak-g', trigger: { peak: 'gLoad', floor: 3, drop: 0.05 }, after: 'ENTRY_INTERFACE' } },
  // Chutes: the drogues and the mains open.
  { milestone: 'DROGUE_DEPLOY', suffix: 'plus-3s', views: ['chase'], stop: { id: 'DROGUE_DEPLOY+3s', trigger: { milestone: 'DROGUE_DEPLOY' }, seconds: 3 } },
  { milestone: 'MAIN_DEPLOY', suffix: 'plus-8s', views: ['chase'], stop: { id: 'MAIN_DEPLOY+8s', trigger: { milestone: 'MAIN_DEPLOY' }, seconds: 8 } },
  // The splash of the capsule itself (spent stages have splashes of their own).
  ...[0.2, 1, 3, 10].map((t): StopSpec => ({ milestone: 'SPLASHDOWN', suffix: `splash-plus-${t}s`, views: ['chase'], stop: { id: `splash+${t}s`, trigger: { event: 'splash', active: true }, seconds: t, after: 'MAIN_DEPLOY' } })),
];

test.use({ viewport: { width: 2560, height: 1440 }, deviceScaleFactor: 1 });

interface Poll {
  b: AppBrief;
  phase: string | null;
  done: boolean;
  failure: string | null;
  errors: string[];
  inFlight: boolean;
  frames: number;
}

interface PerfWindow {
  phase: string;
  view: string;
  warp: number;
  frames: number;
  /** The render core's statistics of its frame-to-frame times (taken where the frame is drawn). */
  raf: { p50: number; p95: number; p99: number; max: number; over33ms: number };
  /** The display's frame intervals of the window: requestAnimationFrame time stamps, ms, to a tenth. */
  intervals: number[];
  gpu: { p50: number; p95: number; p99: number };
  appCpu: { p50: number; p99: number; max: number };
  coreCpuP99: number;
  stages: Record<string, number>;
  features: Record<string, number>;
  /**
   * Main-thread time of each feature's hooks, p99 over the window, from the app's per-frame hook timers
   * (`core` = the render stage minus the hooks); added after the first full run.
   */
  featuresCpu: Record<string, number>;
  /** The two slowest frames of the window with their breakdown (stages, features, hooks, the app's note). */
  slowest: FrameBreakdown[];
  qualityScale: number;
  renderScale: number;
}

interface PhaseRow {
  phase: string;
  realMinutes: number;
  frames: number;
  windows: number;
  warp: string;
  /** The frame-interval line on all intervals of the phase's windows (src/app/frameIntervals.ts). */
  interval: IntervalVerdict;
  /** The render core's frame-to-frame statistics, for comparison with earlier records: medians over the windows. */
  rafP50: number;
  rafP95: number;
  rafP99: number;
  rafWorstP99: number;
  over33ms: number;
  gpuP50: number;
  gpuP99: number;
  gpuWorstP99: number;
  cpuP50: number;
  cpuP99: number;
  topStages: string;
  topFeatures: string;
  topFeaturesCpu: string;
}

interface Shot {
  milestone: string;
  /** The picture stop the frame was held at (null for the picture on the pad before the flight), with its times. */
  stop: PictureStopHit | null;
  view: string;
  file: string;
  phase: string | null;
  altitudeAsl: number;
  stats: { meanLuma: number; stdLuma: number; fractionNonBlack: number; distinctColorBuckets: number };
  hdr: { maxLuminance: number; meanLuminance: number; nanPixels: number };
  audio: Record<string, number> | null;
  /** EV100 and the meter's target when the picture was taken. */
  exposure: { ev100: number; targetEv100: number };
  /** The chase rig's framing and the bodies in the frame (chase pictures). */
  framing: { auto: boolean; pitch: number; zoom: number; roll: number; distance: number };
  bodies: { id: string; star: boolean; x: number | null; y: number | null; heightShare: number }[];
}

const median = (xs: number[]): number => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length === 0 ? NaN : s[Math.floor(s.length / 2)]!;
};
const km = (m: number): string => `${(m / 1000).toFixed(1)} km`;
const f2 = (x: number): string => (Number.isFinite(x) ? x.toFixed(2) : '-');

function deepestDataLevel(tileset: string): number {
  const manifest = JSON.parse(fs.readFileSync(path.join(repoRoot, 'data', 'tiles', tileset, 'manifest.json'), 'utf8')) as { layers: { height: { globalMaxLevel: number; coverage?: Record<string, unknown[]> } } };
  let deepest = manifest.layers.height.globalMaxLevel;
  for (const [level, rects] of Object.entries(manifest.layers.height.coverage ?? {})) if (rects.length > 0) deepest = Math.max(deepest, Number(level));
  return deepest;
}

/** Wait about 30 frames (at most 3 s, so a stopped loop cannot hang the spec), then read the cheap numbers. */
const poll = (page: Page): Promise<Poll> =>
  page.evaluate(async () => {
    await Promise.race([window.__test!.waitFrames(30), new Promise((r) => setTimeout(r, 3000))]);
    const t = window.__test!;
    const a = window.__app!;
    return { b: a.brief(), phase: t.pilot!.phase(), done: t.pilot!.done(), failure: t.pilot!.failure(), errors: t.errors.slice(), inFlight: a.inFlight(), frames: a.frames() };
  });

/** Read the perf window since the last reset and start a new one. */
const closeWindow = (page: Page, phase: string): Promise<PerfWindow> =>
  page.evaluate((ph) => {
    const p = window.__test!.perf()!;
    const c = window.__app!.cpu();
    const b = window.__app!.brief();
    // Before the reset: it clears the list (in the flight of 2026-11-12 the list was read after it and was empty
    // in every window, so the one frame of 452 ms in `moonArrival` has no breakdown).
    const slowest = window.__app!.cpuSlowest().slice(0, 2);
    // The frame intervals too are those since the last reset: read after it the list was empty in every window
    // and the frame-interval line failed with "no frame interval was measured" (found on 2026-11-17).
    const intervals = window.__app!.rafIntervals().map((x) => Math.round(x * 10) / 10);
    window.__test!.resetPerf();
    return {
      phase: ph,
      view: b.viewMode,
      warp: b.warpFactor,
      frames: p.raf.count,
      raf: { p50: p.raf.p50, p95: p.raf.p95, p99: p.raf.p99, max: p.raf.max, over33ms: p.raf.over33ms },
      intervals,
      gpu: { p50: p.gpu.p50, p95: p.gpu.p95, p99: p.gpu.p99 },
      appCpu: { p50: c.frame.p50, p99: c.frame.p99, max: c.frame.max },
      coreCpuP99: p.cpu.p99,
      stages: Object.fromEntries(Object.entries(c.stages).map(([k, v]) => [k, v.p99])),
      features: Object.fromEntries(Object.entries(p.features).map(([k, v]) => [k, v.gpuMs])),
      featuresCpu: Object.fromEntries(Object.entries(c.features).map(([k, v]) => [k, v.p99])),
      slowest,
      qualityScale: p.qualityScale,
      renderScale: p.renderScale,
    };
  }, phase);

/**
 * Start a new perf window; returns the frame counter at its start. `settleFrames`: frames to let pass first.
 * After the spec's own pictures (AFTER_PICTURES) the page's first frame comes late, by the screenshot: in the
 * flight of 2026-11-17 the first window after the pad's picture began with an interval of 166.7 ms and the pad
 * failed the frame-interval line on it, with a slowest frame of 6 ms. Two frames later the stall is behind.
 * A window that follows another without pictures in between is not started here (closeWindow has started it):
 * a late frame on the boundary of two windows stays in the record.
 */
const resetPerf = (page: Page, settleFrames = 0): Promise<number> =>
  page.evaluate(async (n) => {
    if (n > 0) await window.__test!.waitFrames(n);
    window.__test!.resetPerf();
    return window.__app!.frames();
  }, settleFrames);
const AFTER_PICTURES = 2;
const frameCount = (page: Page): Promise<number> => page.evaluate(() => window.__app!.frames());

/** Small projection of the presented snapshot (state() copies everything: only at milestones and at the end). */
const stateFacts = (page: Page) =>
  page.evaluate(() => {
    const s = window.__test!.state()!;
    return {
      scenario: s.scenario,
      cheatCounter: s.cheatCounter,
      mission: s.mission,
      terrain: s.terrain,
      vessels: s.vessels.map((v) => ({ name: v.name, bodyId: v.bodyId, situation: v.situation, controllable: v.controllable, parts: v.parts.map((p) => p.def) })),
      surfaceTargets: s.surfaceTargets.map((t) => ({ kind: t.kind, name: t.name, radius: t.radius })),
    };
  });

async function setViewAndWait(page: Page, mode: string): Promise<void> {
  await page.evaluate((m) => window.__test!.setView(m), mode);
  // The view mode, not the camera kind: the cockpit rig's camera is of kind 'interior'.
  await page.waitForFunction((k) => !window.__app!.viewBlending() && window.__app!.viewMode() === k, mode, { polling: 100, timeout: 15_000 });
  // The map is its own scene of orbits and marks (its picture is judged as drawn, not by the scene's meter): it
  // is given the frames its labels and its trajectory need; the other views wait for the exposure.
  if (mode === 'map') await page.evaluate(() => window.__test!.waitFrames(45));
  else await exposureSettled(page, `the switch to the ${mode} view`);
}

/**
 * Wait until the exposure has reached the meter's target: a picture taken while it still
 * adapts from the previous view's value shows a black cabin or a burnt-out sky. A change of camera kind is a cut
 * for the core, so this returns within a few frames; it reads the exposure, it does not wait for a time.
 */
async function exposureSettled(page: Page, what: string): Promise<void> {
  try {
    await page.waitForFunction(
      () => {
        const e = window.__app!.exposure();
        return Math.abs(e.ev100 - e.targetEv100) < 0.1;
      },
      undefined,
      { polling: 100, timeout: 30_000 },
    );
  } catch {
    // The flight goes on: the picture is taken as it is and the miss is reported.
    const e = await page.evaluate(() => window.__app!.exposure());
    expect.soft(`EV100 ${e.ev100.toFixed(2)}, target ${e.targetEv100.toFixed(2)}`, `the exposure did not reach its target within 30 s after ${what}`).toBe('on target');
  }
  await page.evaluate(() => window.__test!.waitFrames(4));
}

function aggregate(windows: PerfWindow[], phaseLog: { phase: string; wallMs: number }[], endMs: number, period: number): PhaseRow[] {
  const order: string[] = [];
  for (const w of windows) if (!order.includes(w.phase)) order.push(w.phase);
  const realMs = new Map<string, number>();
  for (let i = 0; i < phaseLog.length; i++) {
    const e = phaseLog[i]!;
    const next = phaseLog[i + 1]?.wallMs ?? endMs;
    realMs.set(e.phase, (realMs.get(e.phase) ?? 0) + next - e.wallMs);
  }
  return order.map((phase) => {
    const ws = windows.filter((w) => w.phase === phase);
    const warps = [...new Set(ws.map((w) => w.warp))].sort((a, b) => a - b);
    const stageIds = Object.keys(ws[0]!.stages);
    const featureIds = [...new Set(ws.flatMap((w) => Object.keys(w.features)))];
    const top = (ids: string[], pick: (w: PerfWindow, id: string) => number): string =>
      ids
        .map((id) => [id, median(ws.map((w) => pick(w, id)))] as const)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([id, v]) => `${id} ${v.toFixed(1)}`)
        .join(', ');
    return {
      phase,
      realMinutes: phase.endsWith('(cockpit)') ? 0 : (realMs.get(phase) ?? 0) / 60_000,
      frames: ws.reduce((n, w) => n + w.frames, 0),
      windows: ws.length,
      warp: warps.length > 2 ? `${warps[0]}-${warps[warps.length - 1]}` : warps.join(', '),
      interval: judgeIntervals(ws.flatMap((w) => w.intervals), period),
      rafP50: median(ws.map((w) => w.raf.p50)),
      rafP95: median(ws.map((w) => w.raf.p95)),
      rafP99: median(ws.map((w) => w.raf.p99)),
      rafWorstP99: Math.max(...ws.map((w) => w.raf.p99)),
      over33ms: ws.reduce((n, w) => n + w.raf.over33ms, 0),
      gpuP50: median(ws.map((w) => w.gpu.p50)),
      gpuP99: median(ws.map((w) => w.gpu.p99)),
      gpuWorstP99: Math.max(...ws.map((w) => w.gpu.p99)),
      cpuP50: median(ws.map((w) => w.appCpu.p50)),
      cpuP99: median(ws.map((w) => w.appCpu.p99)),
      topStages: top(stageIds, (w, id) => w.stages[id] ?? 0),
      topFeatures: top(featureIds, (w, id) => w.features[id] ?? 0),
      topFeaturesCpu: top(featureIds, (w, id) => w.featuresCpu?.[id] ?? 0),
    };
  });
}

test(`lunar-direct flown by the test pilot in the page, pad to ${UNTIL ?? 'splashdown'}, in real time`, async ({ page, pageLog }) => {
  const allMilestones = (JSON.parse(fs.readFileSync(path.join(repoRoot, 'data', 'defs', 'scenarios', `${SCENARIO}.json`), 'utf8')) as { milestones: { id: string }[] }).milestones.map((m) => m.id);
  expect(allMilestones).toHaveLength(17);
  if (UNTIL) expect(allMilestones, `MISSION_UNTIL=${UNTIL} is a milestone of ${SCENARIO}`).toContain(UNTIL);
  /** The milestones of the flight that is flown: all of them, or those up to MISSION_UNTIL. */
  const scenarioMilestones = UNTIL ? allMilestones.slice(0, allMilestones.indexOf(UNTIL) + 1) : allMilestones;

  const windows: PerfWindow[] = [];
  const shots: Shot[] = [];
  const phaseLog: { phase: string; wallMs: number; met: number; ut: number; warp: number; altitudeAsl: number }[] = [];
  const atMilestone: Record<string, { wallMs: number; phase: string | null; cheatCounter: number; failed: boolean }> = {};
  const errorsSeen = new Set<string>();
  let flightEndMs = 0;
  let t0 = 0;
  /** What the snapshot says of the session's scenario: the mission's own on the direct path; through the menu, the universe's, which enters no craft. */
  const startScenario = VIA === 'menu' ? { id: UNIVERSE, startKind: 'none', stagesAlreadyFired: 0 } : { id: SCENARIO, startKind: 'pad', stagesAlreadyFired: 0 };
  /** Through the menu: the main thread from the title's key to control on the pad, leg by leg (each ends before its picture). */
  let menuLegs: { leg: string; frames: number; median: number; dropped: number; longFrames: number; max: number; long: { i: number; ms: number }[]; tasks: { at: number; ms: number }[]; named: LongFrame[]; slowest: unknown[] }[] = [];
  /**
   * THE FLIGHT'S LONG FRAMES, NAMED (menuDriver.ts `watchMainThread`): every frame of 50 ms or more from the pad
   * to the end with the scripts that ran in it, the wall time the watch began, and the spans of wall time the
   * spec itself held the page (a picture stop's screenshots stall the page's frames: those are the harness's).
   */
  let flightLongFrames: LongFrame[] = [];
  /** What the renderer made after the pad's pictures (shader modules, pipelines), by the phase it was made in (menuDriver.ts `recordGpuMade`). */
  const madeInFlight: { phase: string; wallMs: number; lines: string[] }[] = [];
  let madeAt = Number.POSITIVE_INFINITY;
  let flightWatchWall = 0;
  const heldSpans: { from: number; to: number }[] = [];
  const readLongFrames = async (): Promise<void> => {
    if (flightWatchWall > 0) flightLongFrames = (await mainThreadSince(page)).longFrames;
  };
  /** The long frames outside the spec's own holds, each with the phase it fell in. */
  const namedLongFrames = (): { phase: string; wallMs: number; frame: LongFrame }[] =>
    flightLongFrames
      .map((frame) => ({ frame, wallMs: flightWatchWall + frame.at }))
      .filter((f) => !heldSpans.some((s) => f.wallMs + f.frame.ms >= s.from - 250 && f.wallMs <= s.to + 1500))
      .map((f) => ({ phase: [...phaseLog].reverse().find((p) => p.wallMs <= f.wallMs)?.phase ?? '?', ...f }));
  /** The harness clock before and after the flight (the page's own frame clock without the game's load). */
  const clock: { start: FrameClockStats | null; end: FrameClockStats | null } = { start: null, end: null };
  const dump = (record: Record<string, unknown>): string => {
    const dir = path.join(repoRoot, 'out', 'mission');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `browser-mission${VIA === 'menu' ? '-menu' : ''}${PART ? `-${PART}` : ''}.json`);
    const rows = windows.length > 0 ? aggregate(windows, phaseLog, flightEndMs || Date.now(), period()) : [];
    fs.writeFileSync(file, JSON.stringify({ when: new Date().toISOString(), via: VIA, menuLegs, longFrames: namedLongFrames(), madeInFlight, realMinutes: ((flightEndMs || Date.now()) - t0) / 60_000, heldAtPictureStopsMinutes: heldMs / 60_000, clock, ...record, phases: rows, atMilestone, shots, errors: [...errorsSeen], console: pageLog.messages.slice(0, 50), phaseLog, windows }, null, 2));
    return file;
  };

  /** The nominal period the frame intervals are judged against: the measured harness clock's (60 Hz until it is measured). */
  const period = (): number => clock.end?.mean ?? clock.start?.mean ?? 1000 / 60;

  /** Every stop of the flight by its id: one per milestone, and the extra ones. */
  const stops = new Map<string, StopSpec>();
  // Every milestone in all three views (the acceptance of app-integration-1): chase, map, cockpit.
  for (const id of scenarioMilestones) stops.set(id, { milestone: id, suffix: '', views: MILESTONE_VIEWS, stop: { id, trigger: { milestone: id } } });
  for (const st of EXTRA_STOPS) {
    expect(allMilestones, `stop ${st.stop.id} belongs to a milestone of the scenario`).toContain(st.milestone);
    // A part of the flight has the stops of the milestones it flies to.
    if (scenarioMilestones.includes(st.milestone)) stops.set(st.stop.id, st);
  }
  /** Seconds of real time the simulation stood at picture stops. */
  let heldMs = 0;

  /**
   * The pictures of one moment: `views` in turn (the chase view is the one the flight is watched in; the cockpit
   * is switched to and, unless `stay`, back). With `cockpitWindow` the cabin's frame-time window of ARCHITECTURE
   * 17.1 follows the cockpit picture with the flight running again (`resume` is called before it).
   */
  const shoot = async (milestone: string, suffix: string, views: readonly string[], phase: string | null, stop: PictureStopHit | null, resume: () => Promise<void>): Promise<void> => {
    const index = milestone === 'PAD' ? 0 : scenarioMilestones.indexOf(milestone) + 1;
    for (const view of views) {
      if (view !== 'chase') await setViewAndWait(page, view);
      const name = `${PART ? `${PART}-` : ''}${String(index).padStart(2, '0')}-${milestone.toLowerCase().replace(/_/g, '-')}${suffix ? `-${suffix}` : ''}-${view}`;
      const shot = await saveScreenshot(page, SHOTS, name);
      const info = await page.evaluate(async () => ({
        hdr: await window.__test!.hdrStats(),
        audio: window.__test!.audio(),
        b: window.__app!.brief(),
        exposure: window.__app!.exposure(),
        framing: window.__app!.chaseFraming(),
        bodies: window.__app!.bodiesInFrame(),
      }));
      if (view === 'chase') {
        // The default framing (nothing in this spec turns the camera), and with it a body in the picture.
        expect.soft(info.framing.auto && Math.abs(info.framing.pitch) < 1e-9 && Math.abs(info.framing.zoom - 1) < 1e-9, `${name}: the chase rig's default framing (${JSON.stringify(info.framing)})`).toBe(true);
        expect.soft(info.bodies.filter((x) => !x.star).map((x) => x.id), `${name}: the Earth or the Moon in the frame`).not.toEqual([]);
      }
      // (The map is lines and marks on black wherever the flight is: the statistics of a picture of space.)
      const space = view === 'map' || (view === 'chase' && SPACE.has(milestone));
      try {
        assertRealImage(shot.stats, name, space ? { minNonBlack: 0.02, minStd: 4, minBuckets: 20 } : { minNonBlack: 0.3, minStd: 8, minBuckets: 40 });
      } catch (e) {
        expect.soft(String(e), `image statistics of ${name}`).toBe('a real image');
      }
      expect.soft(info.hdr.nanPixels, `${name}: NaN pixels in the HDR target`).toBe(0);
      const s = shot.stats;
      shots.push({
        milestone,
        stop,
        view,
        file: path.relative(repoRoot, shot.file).replace(/\\/g, '/'),
        phase,
        altitudeAsl: info.b.altitudeAsl,
        stats: { meanLuma: s.meanLuma, stdLuma: s.stdLuma, fractionNonBlack: s.fractionNonBlack, distinctColorBuckets: s.distinctColorBuckets },
        hdr: info.hdr,
        audio: info.audio ? Object.fromEntries(Object.entries(info.audio.buses).map(([k, v]) => [k, v.rms])) : null,
        exposure: { ev100: info.exposure.ev100, targetEv100: info.exposure.targetEv100 },
        framing: info.framing,
        bodies: info.bodies.map((x) => ({ id: x.id, star: x.star, x: x.x, y: x.y, heightShare: x.heightShare })),
      });
      console.log(
        `[${((Date.now() - t0) / 60_000).toFixed(1)} min] shot ${name}: alt ${km(info.b.altitudeAsl)}, luma ${s.meanLuma.toFixed(1)} +/- ${s.stdLuma.toFixed(1)}, non-black ${(s.fractionNonBlack * 100).toFixed(0)} %, EV100 ${info.exposure.ev100.toFixed(2)} (target ${info.exposure.targetEv100.toFixed(2)}), in frame: ${info.bodies.map((x) => `${x.id}${x.x !== null && x.y !== null ? ` at ${x.x.toFixed(2)},${x.y.toFixed(2)}` : ' (limb)'}`).join(', ') || 'no body'}`,
      );
      if (view === 'cockpit') {
        if (suffix === '' && COCKPIT_AT.has(milestone)) {
          // The cockpit column of ARCHITECTURE 17.1: one window in the cabin with the flight running again.
          await resume();
          await resetPerf(page, AFTER_PICTURES);
          await page.evaluate((n) => window.__test!.waitFrames(n), WINDOW_FRAMES);
          windows.push(await closeWindow(page, `${phase ?? '?'} (cockpit)`));
        }
      }
      // Back to the view the flight is watched in.
      if (view !== 'chase') await setViewAndWait(page, 'chase');
    }
    await resume();
  };

  /** The stop the game holds at now (null = the flight is running). */
  const heldStop = (): Promise<PictureStopHit | null> => page.evaluate(() => window.__app!.pictureStop());
  /** Take the pictures of the stop the game holds at and let the flight run on. */
  const shootStop = async (hit: PictureStopHit, phase: string | null): Promise<void> => {
    const spec = stops.get(hit.id);
    if (!spec) throw new Error(`the game holds at a stop this spec did not set: ${hit.id}`);
    const t = Date.now();
    let resumed = false;
    const resume = async (): Promise<void> => {
      if (resumed) return;
      resumed = true;
      heldMs += Date.now() - t;
      await page.evaluate(() => window.__app!.resumeFromPictureStop());
    };
    console.log(`[${((Date.now() - t0) / 60_000).toFixed(1)} min] stop ${hit.id} at UT ${hit.ut.toFixed(2)} (${(hit.ut - hit.triggerUt).toFixed(2)} s after its trigger)`);
    await shoot(spec.milestone, spec.suffix, spec.views, phase, hit, resume);
    heldSpans.push({ from: t, to: Date.now() });
    await readLongFrames();
  };

  await recordGpuMade(page);
  await withGpuLock(async () => {
    if (VIA === 'menu') {
      // `ready` resolves when the title offers its key (the view from the menu orbit final). The renderer is
      // pinned as on the URL's page (scale 1, the governor off), so that the per-phase lines are of the same picture.
      await openPage(page, '/?menu=1&pilot=1&scale=1&governor=off', { timeoutMs: 300_000 });
      await assertDiscreteGpu(page);
      expect((await stateFacts(page)).vessels, 'the universe of the menu is empty: no craft before the launch').toEqual([]);
      await saveScreenshot(page, SHOTS, 'menu-0-title');
      // From the title's key to control on the pad: the display's frame intervals and every long task are kept
      // ("the page never stalls": no frame of 33 ms or more from the title to control enabled on the pad).
      // What the renderer has compiled and loaded, before and after each leg: a stall of the display with no
      // script in it is the browser's own work, and these counts say what was asked of it then (shader modules
      // compiled at their first use, model textures loaded when a craft first stands in the scene).
      const loads = async (): Promise<string> => {
        const l = await page.evaluate(() => window.__app!.renderLoads());
        return `shader modules ${l.shaders.total} (${l.shaders.pending} compiling), model textures ${l.textures.total} (${l.textures.pending} loading)`;
      };
      console.log(`menu: at the title: ${await loads()}`);
      await watchMainThread(page);
      await key(page, 'Enter', 'hub/play');
      console.log(`menu: at the hub: ${await loads()}`);
      await key(page, 'Enter', 'deploy/vehicle');
      await heroSettled(page);
      const toHangar = await mainThreadSince(page);
      console.log(`menu: at "Choose a craft", the camera arrived: ${await loads()}`);
      await saveScreenshot(page, SHOTS, 'menu-1-craft');
      // THE SPEC NAMES ITS CRAFT: the list opens on the beginner's craft (easiest first; every vehicle is offered
      // since 864e750b), and this flight is the lunar stack's - "the original flight still works" (the lead's word
      // of 2026-12-08: a spec that took the first craft flew the Pathfinder to lc-4). The mission's own vehicle.
      await focusCraft(page, MISSION_CRAFT);
      await watchMainThread(page);
      await key(page, 'Enter', 'deploy/pad');
      await heroSettled(page);
      const toPad = await mainThreadSince(page);
      await saveScreenshot(page, SHOTS, 'menu-2-pad');
      await watchMainThread(page);
      await key(page, 'Enter', 'deploy/briefing');
      await heroSettled(page);
      const toBriefing = await mainThreadSince(page);
      await saveScreenshot(page, SHOTS, 'menu-3-briefing');
      await watchMainThread(page);
      await page.keyboard.press('Enter');
      await waitMain(page, 'transit', 30_000);
      await waitMain(page, 'flight', 180_000);
      await page.waitForFunction(() => !window.__app!.viewBlending(), undefined, { timeout: 20_000 });
      const toFlight = await mainThreadSince(page);
      const h = await hooks(page);
      expect(h.flown, 'the shell named the craft that is flown').not.toBeNull();
      expect(h.lastTransit?.site, 'the launch went to the home site').toBe(h.homeSite);
      expect(h.lastTransit?.pad, 'the launch went to the pad the shell recommends for the lunar stack (lc-1, the home pad)').toBe(h.homePad);
      // (A screenshot stops the page's frames for its own time: each segment above ends before its picture.)
      // THE LEGS ARE JUDGED ONLY ON THE PRODUCTION BUILD (the lead's decision of 2026-12-07): the dev server's page
      // is unbundled modules with the heights fetched on the main thread, which no player gets - the product's line
      // for these legs is tests/browser/app/legs.perf.spec.ts on the stack's built page.
      const productionPage = await page.evaluate(() => [...document.querySelectorAll('script[type="module"][src]')].every((s) => !(s.getAttribute('src') ?? '').startsWith('/src/')));
      if (!productionPage) console.log("menu: the legs are not judged on this page (the dev server's unbundled modules: no line of the product)");
      if (productionPage) menuLegs = [
        { leg: 'title to "Choose a craft" (the turntable)', ...toHangar },
        { leg: '"Choose a craft" to "Choose a pad"', ...toPad },
        { leg: '"Choose a pad" to the briefing', ...toBriefing },
        { leg: 'the launch key, the transit, the hand-over (control on the pad)', ...toFlight },
      ].map((l) => {
        const v = judgeIntervals(l.intervals, 1000 / 60);
        const long = l.intervals.map((ms, i) => ({ i, ms })).filter((f) => f.ms >= 33);
        const line = `${l.leg}: ${v.frames} frames, median ${v.median.toFixed(2)} ms, ${v.dropped} dropped (${(v.droppedShare * 100).toFixed(2)} %), ${v.longFrames} of 33 ms or more (the longest ${v.max.toFixed(1)} ms${long.length > 0 ? `: ${long.map((f) => `frame ${f.i} ${f.ms.toFixed(1)} ms`).join(', ')}` : ''}); tasks of 50 ms or more: ${l.tasks.map((x) => `${x.ms.toFixed(0)} ms at ${(x.at / 1000).toFixed(2)} s`).join(', ') || 'none'}`;
        console.log(`menu: ${line}`);
        for (const f of l.longFrames) console.log(`menu:   long frame of ${longFrameLine(f)}`);
        if (l.afterFrame.length > 0) console.log(`menu:   after a frame function, in its own task (promise continuations): ${l.afterFrame.map((a) => `frame ${a.frame} ${a.ms.toFixed(1)} ms`).join(', ')}${l.spawnAnswerMs !== null ? `; of the launch's answer, the shell's continuation: ${l.spawnAnswerMs.toFixed(1)} ms` : ''}`);
        for (const f of l.slowest.slice(0, 2)) console.log(`menu:   ${slowFrameLine(f)}`);
        return { leg: l.leg, frames: v.frames, median: v.median, dropped: v.dropped, longFrames: v.longFrames, max: v.max, long, tasks: l.tasks, named: l.longFrames, slowest: l.slowest.slice(0, 3) };
      });
      for (const l of menuLegs) expect.soft(l.longFrames, `no frame of 33 ms or more: ${l.leg} (the longest ${l.max.toFixed(1)} ms)`).toBe(0);
    } else {
      // `ready` resolves when the loading screen has gone (the view at the pad final); the pilot starts with it.
      await openPage(page, `/?scenario=${SCENARIO}&pilot=1&view=chase&scale=1&governor=off`, { timeoutMs: 240_000 });
      await assertDiscreteGpu(page);
    }
    t0 = Date.now();
    const pageInfo = await page.evaluate(() => window.__test!.page);
    expect(pageInfo).toEqual({ kind: 'app', name: 'main', scenarioId: VIA === 'menu' ? UNIVERSE : SCENARIO });
    const start = await stateFacts(page);
    expect(start.scenario).toEqual(startScenario);
    expect(start.cheatCounter).toBe(0);
    if (VIA === 'menu') {
      // The mission rides on the launch: the craft that was seated has the scenario's target and no milestone yet.
      expect(await page.evaluate(() => window.__test!.milestones().length), 'no milestone before the lift-off').toBe(0);
      expect(await page.evaluate(() => window.__test!.pilot?.phase() ?? null), 'the scripted pilot has the craft from the hand-over').not.toBeNull();
    }
    // The page's frame clock before the flight's first window (the game's loop stands still while the probe page
    // is in front: the pilot is waiting on the pad).
    clock.start = await measureHarnessClock(page);
    console.log(`harness clock before the flight: p50 ${clock.start.p50.toFixed(2)} ms, ${clock.start.hz.toFixed(2)} Hz`);
    // A key the game does not bind: the first gesture resumes the AudioContext (the engines are heard), nothing else.
    await page.keyboard.press('F9');

    await page.evaluate((list) => window.__app!.setPictureStops(list), [...stops.values()].map((s) => s.stop));
    let p = await poll(page);
    const padFrom = Date.now();
    await shoot('PAD', '', MILESTONE_VIEWS, p.phase, null, async () => undefined);
    // From here every frame of 50 ms or more is kept with what ran in it (the pad's own pictures are behind).
    madeAt = (await gpuMadeSince(page, Number.POSITIVE_INFINITY)).now;
    await watchMainThread(page);
    flightWatchWall = Date.now();
    heldSpans.push({ from: padFrom, to: flightWatchWall });
    let phase = p.phase ?? 'prelaunch';
    phaseLog.push({ phase, wallMs: Date.now(), met: p.b.met, ut: p.b.ut, warp: p.b.warpFactor, altitudeAsl: p.b.altitudeAsl });
    const handled = new Set<string>();
    let lastFrames = p.frames;
    let lastFramesAt = Date.now();
    let windowFrames0 = await resetPerf(page, AFTER_PICTURES);
    // THE PHASE'S INTERVALS OF 33 ms OR MORE AS THE PAGE NOTED THEM (game.ts `longIntervals`: the frame function
    // before, the heights, the model textures, the shader work, what the store wrote), printed when the phase ends;
    // and the phases named by MISSION_TRACE_PHASES traced.
    let phaseFromPage = await page.evaluate(() => performance.now());
    const traceCount = new Map<string, number>();
    // (Held in an object: the closures below set it, which a narrowed `let` would hide from the loop.)
    const trace: { on: { phase: string; wall: number } | null } = { on: null };
    const notePhase = async (ended: string): Promise<void> => {
      const to = await page.evaluate(() => performance.now());
      const long = await page.evaluate(([a, b]) => window.__app!.longIntervals().filter((l) => l.at > a && l.at <= b), [phaseFromPage, to] as const);
      for (const l of long) {
        const uploads = (l.uploads ?? []).filter((f) => f.bytes > 0).map((f) => `the store wrote ${(f.bytes / 1048576).toFixed(2)} MiB (budget ${(f.budget / 1048576).toFixed(2)}): ${[...f.textures.map((t) => `${t.label} ${t.bands} bands`), ...f.features.map((x) => `${x.label} ${(x.bytes / 1048576).toFixed(2)} MiB`)].join('; ')}`);
        console.log(`  interval in ${ended}: ${l.ms.toFixed(1)} ms at ${((l.at - phaseFromPage) / 1000).toFixed(2)} s into the phase: the frame function before it ${l.previousFrameMs.toFixed(1)} ms; heights ${l.heights.answered - l.heights.answeredBefore} answers; model textures ${l.textures.pendingBefore - l.textures.pending} ended, ${l.textures.total - l.textures.totalBefore} asked; shader work ${l.shaders.total - l.shaders.totalBefore} begun${uploads.length > 0 ? `; ${uploads.join(' | ')}` : ''}`);
      }
      phaseFromPage = to;
    };
    const traceStop = async (): Promise<void> => {
      const on = trace.on;
      if (!on) return;
      await page.context().browser()!.stopTracing();
      console.log(`  traced ${on.phase} for ${((Date.now() - on.wall) / 1000).toFixed(1)} s`);
      trace.on = null;
    };
    const traceStart = async (phaseName: string): Promise<void> => {
      if (!TRACE_PHASES.has(phaseName) || trace.on) return;
      const n = (traceCount.get(phaseName) ?? 0) + 1;
      traceCount.set(phaseName, n);
      const dir = path.resolve('out', 'scratch', 'app-integration-1', 'traces');
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `mission-${phaseName.replace(/[^A-Za-z0-9]+/g, '-')}-${n}.json`);
      await page.context().browser()!.startTracing(page, { path: file, categories: TRACE_CATEGORIES });
      await page.evaluate(() => performance.mark('legs:begin:1'));
      trace.on = { phase: phaseName, wall: Date.now() };
      console.log(`  tracing ${phaseName} (${file}; the mark legs:begin:1 at the phase's beginning)`);
    };

    for (;;) {
      p = await poll(page);
      const now = Date.now();
      if (trace.on && now - trace.on.wall > TRACE_CAP_MS) await traceStop();
      // What the renderer made since the last poll, with the phase it was made in: a shader module or a
      // synchronous pipeline made in flight is a compile at a first use (a frame with no script in it).
      const made = await gpuMadeSince(page, madeAt);
      madeAt = made.now;
      if (made.lines.length > 0) {
        madeInFlight.push({ phase: p.phase ?? phase, wallMs: now, lines: made.lines });
        console.log(`[${((now - t0) / 60_000).toFixed(1)} min] made by the renderer in ${p.phase ?? phase}: ${made.lines.join('; ')}`);
      }
      for (const e of p.errors)
        if (!errorsSeen.has(e)) {
          errorsSeen.add(e);
          console.log(`window.__test.errors: ${e}`);
        }
      if (p.frames !== lastFrames) {
        lastFrames = p.frames;
        lastFramesAt = now;
      } else if (now - lastFramesAt > STALL_MS) throw new Error(`the frame loop stopped in phase ${p.phase} (errors ${JSON.stringify([...errorsSeen])}; ${JSON.stringify(p.b)})`);
      if (p.failure !== null) throw new Error(`the pilot gave up in phase ${p.phase}: ${p.failure} (${JSON.stringify(p.b)}; report ${JSON.stringify(await page.evaluate(() => window.__app!.pilotReport()))})`);
      if (!p.done && !p.inFlight && p.b.milestones.includes('LIFTOFF')) {
        const s = await stateFacts(page);
        if (s.mission.failed) throw new Error(`mission failed in phase ${p.phase}: ${s.mission.failureReason} (${JSON.stringify(p.b)})`);
      }
      if (now - t0 > FLIGHT_LIMIT_MS) throw new Error(`no splashdown after ${FLIGHT_LIMIT_MS / 60_000} minutes (phase ${p.phase}, ${JSON.stringify(p.b)})`);

      const fresh = p.b.milestones.filter((id) => !handled.has(id));
      const phaseNow = p.phase ?? phase;
      const phaseChanged = phaseNow !== phase;
      const full = p.frames - windowFrames0 >= WINDOW_FRAMES;
      const held = await heldStop();
      if (fresh.length > 0 || phaseChanged || full || held) {
        // A window of MIN_WINDOW_FRAMES or more is read and the next one starts in the same step; a shorter one
        // is thrown away below.
        const closed = p.frames - windowFrames0 >= MIN_WINDOW_FRAMES;
        if (closed) windows.push(await closeWindow(page, phase));
        if (phaseChanged) {
          await notePhase(phase);
          await traceStop();
          console.log(`[${((now - t0) / 60_000).toFixed(1)} min] phase ${phase} -> ${phaseNow} (MET ${(p.b.met / 3600).toFixed(2)} h, ${km(p.b.altitudeAsl)}, warp ${p.b.warpFactor}x)`);
          await traceStart(phaseNow);
          phase = phaseNow;
          phaseLog.push({ phase, wallMs: now, met: p.b.met, ut: p.b.ut, warp: p.b.warpFactor, altitudeAsl: p.b.altitudeAsl });
        }
        for (const id of fresh) {
          handled.add(id);
          const facts = await stateFacts(page);
          atMilestone[id] = { wallMs: now - t0, phase: p.phase, cheatCounter: facts.cheatCounter, failed: facts.mission.failed };
          console.log(`[${((now - t0) / 60_000).toFixed(1)} min] milestone ${id} in phase ${p.phase} (MET ${(p.b.met / 3600).toFixed(2)} h)`);
        }
        // The pictures: the game holds at one stop at a time (a milestone's own stop is due in the frame the
        // milestone is recorded, so it is the one held when the milestone is first seen here).
        if (held) {
          await shootStop(held, p.phase);
          windowFrames0 = await resetPerf(page, AFTER_PICTURES);
        } else windowFrames0 = closed ? await frameCount(page) : await resetPerf(page);
      }
      if (p.done && scenarioMilestones.every((id) => handled.has(id))) break;
      // A part of the flight ends with its last milestone (its pictures were taken above, at its own stop) - and not
      // inside a phase that is being traced (MISSION_TRACE_PHASES: the traced phase is flown to its end).
      if (UNTIL && handled.has(UNTIL) && !trace.on) break;
      // Done but a milestone never came: two minutes of grace, then the gates say which one is missing.
      if (p.done && now - phaseLog[phaseLog.length - 1]!.wallMs > 120_000) break;
    }
    await notePhase(phase);
    await traceStop();
    // A stop that became due in the last frames (the last milestone's own): its pictures, then the end.
    for (let held = await heldStop(); held; held = await heldStop()) {
      await shootStop(held, p.phase);
      await page.evaluate(() => window.__test!.waitFrames(4));
    }
    flightEndMs = Date.now();
    await readLongFrames();
    clock.end = await measureHarnessClock(page);
    console.log(`harness clock after the flight: p50 ${clock.end.p50.toFixed(2)} ms, ${clock.end.hz.toFixed(2)} Hz`);
    // WHICH TASK, WHOSE: every frame of 50 ms or more of the flight outside the spec's own holds, with what ran in it.
    const named = namedLongFrames();
    console.log(`frames of 50 ms or more in the flight, outside the picture stops: ${named.length}`);
    for (const f of named) console.log(`  [${((f.wallMs - t0) / 60_000).toFixed(1)} min] ${f.phase}: ${longFrameLine(f.frame)}`);
  }, 60 * 60_000).catch(async (e: unknown) => {
    // Keep what was measured and seen for the diagnosis, then fail.
    flightEndMs = Date.now();
    const brief = await page.evaluate(() => ({ b: window.__app?.brief(), report: window.__app?.pilotReport(), milestones: window.__test?.milestones(), errors: window.__test?.errors })).catch(() => null);
    dump({ failure: String(e), brief });
    throw e;
  });

  // ------------------------------------------------------------------------------------- the record
  // Every moment the spec asked for was reached and has its pictures.
  const reached = new Set((await page.evaluate(() => window.__app!.pictureStopsFired())).map((x) => x.id));
  expect.soft([...stops.keys()].filter((id) => !reached.has(id)), 'picture stops that were never reached').toEqual([]);
  console.log(`picture stops: ${reached.size} of ${stops.size} reached; the simulation was held for ${(heldMs / 1000).toFixed(0)} s of real time in all`);
  const milestones: MilestoneRecord[] = await page.evaluate(() => window.__test!.milestones());
  const last = await stateFacts(page);
  const rows = aggregate(windows, phaseLog, flightEndMs, period());
  const realMinutes = (flightEndMs - t0) / 60_000;
  const gates: { milestone: string; measured: string; gate: string }[] = [];
  const note = (id: string, measured: string, gate: string): void => {
    gates.push({ milestone: id, measured, gate });
  };
  const m = (id: string): MilestoneRecord => {
    const r = milestones.find((x) => x.id === id);
    if (!r) throw new Error(`milestone ${id} missing (have ${milestones.map((x) => x.id).join(' ')})`);
    return r;
  };
  const deepest = deepestDataLevel('moon');

  const writeRecord = (): string => dump({ gates, milestones, last });
  writeRecord();

  // ------------------------------------------------------------------------------------- the gates
  // Run to the end under the rules.
  expect.soft(last.scenario).toEqual(startScenario);
  expect.soft(last.cheatCounter, 'cheatCounter').toBe(0);
  for (const [id, a] of Object.entries(atMilestone)) expect.soft(a.cheatCounter, `cheatCounter at ${id}`).toBe(0);
  expect.soft(last.mission.failed, `mission failed: ${last.mission.failureReason}`).toBe(false);
  expect.soft(last.mission.crewAlive).toBe(true);
  expect.soft(last.terrain.incompleteQueries, 'terrain.incompleteQueries').toBe(0);
  expect.soft([...errorsSeen], 'window.__test.errors during the flight').toEqual([]);

  // ------------------------------------------------------------------------- the audio buses react
  // The level of each bus at the pictures (the engine's probe, RMS; the context runs since the spec's first key):
  // the engines are heard at the lift-off and not on the pad, the air at max Q, the plasma at the entry's peak
  // heating, the cabin only from inside, an event at the splash, and nothing in a coast in vacuum. The floors are
  // a fifth of what the URL flight of 2026-12-03 recorded (0.0487, 0.0169, 0.0107, 0.0031, 0.0348).
  const bus = (milestone: string, suffix: string, view: string, name: string): number | null => {
    const s = shots.find((x) => x.milestone === milestone && x.view === view && x.file.endsWith(`${milestone.toLowerCase().replace(/_/g, '-')}${suffix ? `-${suffix}` : ''}-${view}.png`));
    return s?.audio ? (s.audio[name] ?? null) : null;
  };
  const heard: [string, number | null, 'above' | 'below', number][] = [
    ['engines on the pad before ignition', bus('PAD', '', 'chase', 'engines'), 'below', 1e-4],
    ['engines at the lift-off', bus('LIFTOFF', '', 'chase', 'engines'), 'above', 0.01],
    ['aero at max Q', bus('MAX_Q', '', 'chase', 'aero'), 'above', 0.003],
    ['cabin from outside at the lift-off', bus('LIFTOFF', '', 'chase', 'cabin'), 'below', 1e-4],
    ['cabin from inside in Earth orbit', bus('EARTH_ORBIT', '', 'cockpit', 'cabin'), 'above', 0.0006],
    ["master in the coast at the Moon's sphere of influence", bus('MOON_SOI_ENTER', '', 'chase', 'master'), 'below', 1e-3],
    ["reentry at the entry's peak heating", bus('ENTRY_INTERFACE', 'peak-heating', 'chase', 'reentry'), 'above', 0.002],
    ['events at the splash', bus('SPLASHDOWN', 'splash-plus-0.2s', 'chase', 'events'), 'above', 0.007],
  ];
  for (const [what, level, side, limit] of heard) {
    // (A part of the flight has the pictures of the milestones it flies to: a bus whose moment was not flown is not judged.)
    if (level === null) continue;
    console.log(`audio: ${what}: RMS ${level.toFixed(4)} (${side} ${limit})`);
    if (side === 'above') expect.soft(level, `audio bus: ${what}`).toBeGreaterThan(limit);
    else expect.soft(level, `audio bus: ${what}`).toBeLessThan(limit);
  }
  expect.soft(milestones.map((x) => x.id).slice(0, scenarioMilestones.length), `the ${scenarioMilestones.length} milestones in order`).toEqual(scenarioMilestones);
  for (let i = 1; i < milestones.length; i++) expect.soft(milestones[i]!.ut).toBeGreaterThanOrEqual(milestones[i - 1]!.ut);
  for (const r of milestones) for (const [k, v] of Object.entries(r.data)) expect.soft(Number.isFinite(v), `${r.id}.${k} finite`).toBe(true);

  // 1-2.
  const lift = m('LIFTOFF').data;
  expect.soft(lift['speedSurface']!).toBeLessThan(0.1);
  expect.soft(Math.abs(lift['speedOrbital']! - 439)).toBeLessThan(2);
  note('LIFTOFF', `surface speed ${lift['speedSurface']!.toFixed(3)} m/s, inertial ${lift['speedOrbital']!.toFixed(1)} m/s`, '< 0.1 m/s; 439 +/- 2 m/s');
  const q = m('MAX_Q').data;
  expect.soft(q['peakDynamicPressure']!).toBeGreaterThan(20000);
  expect.soft(q['peakDynamicPressure']!).toBeLessThan(40000);
  note('MAX_Q', `${(q['peakDynamicPressure']! / 1000).toFixed(2)} kPa at ${km(q['peakDynamicPressureAltitude']!)}`, '20-40 kPa');
  // The gates from here to the splashdown are the whole flight's.
  if (!UNTIL) {
    // 3.
    const s1 = m('STAGE_SEP_1').data;
    const fj = m('FAIRING_JETTISON').data;
    const s2 = m('STAGE_SEP_2').data;
    expect.soft(s1['vesselsSeparated']!).toBeGreaterThanOrEqual(1);
    expect.soft(fj['vesselsSeparated']!).toBeGreaterThanOrEqual(1);
    expect.soft(s2['vesselsSeparated']!).toBeGreaterThanOrEqual(1);
    expect.soft(fj['altitude']!).toBeGreaterThan(80000);
    note('STAGE_SEP_1', `${km(s1['altitude']!)}, ${s1['speedSurface']!.toFixed(0)} m/s, ${s1['vesselsSeparated']} debris vessel(s)`, 'leaves debris');
    note('FAIRING_JETTISON', `${km(fj['altitude']!)}, ${fj['vesselsSeparated']} debris vessels`, 'above 80 km, leaves debris');
    note('STAGE_SEP_2', `${km(s2['altitude']!)}, ${s2['speedOrbital']!.toFixed(0)} m/s, ${s2['vesselsSeparated']} debris vessel(s)`, 'leaves debris');
    // 4.
    const eo = m('EARTH_ORBIT').data;
    expect.soft(eo['periapsisAltitude']!).toBeGreaterThanOrEqual(160000);
    expect.soft(eo['apoapsisAltitude']!).toBeLessThanOrEqual(400000);
    note('EARTH_ORBIT', `${km(eo['periapsisAltitude']!)} x ${km(eo['apoapsisAltitude']!)}, incl. ${eo['inclinationDeg']!.toFixed(2)} deg`, 'Pe >= 160 km, Ap <= 400 km');
    // 5-7.
    const tli = m('TLI_COMPLETE');
    expect.soft(tli.data['predictedSoiUt']!).toBeGreaterThan(tli.ut);
    note('TLI_COMPLETE', `Moon encounter predicted ${((tli.data['predictedSoiUt']! - tli.ut) / 3600).toFixed(1)} h ahead`, 'patches contain a Moon encounter');
    const soi = m('MOON_SOI_ENTER').data;
    expect.soft(soi['soiTimeError']!).toBeLessThanOrEqual(2);
    note('MOON_SOI_ENTER', `${soi['soiTimeError']!.toFixed(3)} s from the predicted time`, '+/- 2 s');
    const lo = m('LUNAR_ORBIT').data;
    expect.soft(lo['eccentricity']!).toBeLessThan(0.05);
    expect.soft(lo['periapsisAltitude']!).toBeGreaterThan(60000);
    note('LUNAR_ORBIT', `${km(lo['periapsisAltitude']!)} x ${km(lo['apoapsisAltitude']!)}, e ${lo['eccentricity']!.toFixed(4)}`, 'e < 0.05, Pe > 60 km');
    // 8.
    const td = m('LUNAR_TOUCHDOWN').data;
    expect.soft(td['distanceToLandingTarget']!).toBeGreaterThanOrEqual(0);
    expect.soft(td['distanceToLandingTarget']!).toBeLessThanOrEqual(1500);
    expect.soft(td['availableLevel'], 'available data level at touchdown').toBe(deepest);
    expect.soft(td['residentLevel'], 'resident data level at touchdown').toBe(deepest);
    expect.soft(td['terrainComplete']).toBe(1);
    expect.soft(td['touchdownVerticalSpeed']!).toBeLessThan(2.5);
    expect.soft(td['touchdownHorizontalSpeed']!).toBeLessThan(1.0);
    expect.soft(td['touchdownTiltDeg']!).toBeLessThan(12);
    expect.soft(td['tiltDeg']!).toBeLessThan(12);
    expect.soft(td['legs']).toBe(4);
    expect.soft(td['legsBroken']).toBe(0);
    expect.soft(td['legsIntact']).toBe(1);
    const ll = m('LUNAR_LIFTOFF');
    expect.soft(ll.ut - m('LUNAR_TOUCHDOWN').ut, 'time on the surface').toBeGreaterThan(SURFACE_STAY_SECONDS);
    note(
      'LUNAR_TOUCHDOWN',
      `${td['distanceToLandingTarget']!.toFixed(2)} m from the target; data level ${td['residentLevel']} resident of ${td['availableLevel']} available (deepest ${deepest}); ${td['touchdownVerticalSpeed']!.toFixed(2)} m/s down, ${td['touchdownHorizontalSpeed']!.toFixed(3)} m/s across, tilt ${td['touchdownTiltDeg']!.toFixed(2)} deg (${td['tiltDeg']!.toFixed(2)} at the record), ${td['legs']! - td['legsBroken']!} of ${td['legs']} legs intact; ${(ll.ut - m('LUNAR_TOUCHDOWN').ut).toFixed(0)} s on the surface`,
      '<= 1,500 m; deepest level; < 2.5 m/s; < 1.0 m/s; < 12 deg; legs intact; > 600 s landed',
    );
    // 9-10.
    expect.soft(ll.data['vesselsLeftOnSurface']!).toBeGreaterThanOrEqual(1);
    const left = last.vessels.filter((v) => v.bodyId === 'moon' && v.situation === 'landed' && !v.controllable);
    expect.soft(left, 'the descent stage landed on the Moon at the end').toHaveLength(1);
    expect.soft(left[0]?.parts.includes('heron-descent-stage')).toBe(true);
    note('LUNAR_LIFTOFF', `after ${ll.data['surfaceStay']!.toFixed(0)} s on the surface; "${left[0]?.name ?? '?'}" still landed at the end`, 'descent stage stays behind as landed debris');
    const exit = m('MOON_SOI_EXIT').data;
    expect.soft(exit['soiTimeError']!).toBeLessThanOrEqual(2);
    note('MOON_SOI_EXIT', `${exit['soiTimeError']!.toFixed(3)} s from the predicted time`, 'reached, +/- 2 s');
    const pe = m('EARTH_PERIGEE_TARGETED').data;
    expect.soft(pe['predictedPeriapsisAltitude']!).toBeGreaterThanOrEqual(30000);
    expect.soft(pe['predictedPeriapsisAltitude']!).toBeLessThanOrEqual(60000);
    note('EARTH_PERIGEE_TARGETED', `vacuum perigee ${km(pe['predictedPeriapsisAltitude']!)}`, '30-60 km');
    // 11-12.
    const ei = m('ENTRY_INTERFACE').data;
    expect.soft(Math.abs(ei['altitude']! - 122000)).toBeLessThan(50);
    expect.soft(ei['speedOrbital']!).toBeGreaterThan(10900);
    expect.soft(ei['speedOrbital']!).toBeLessThan(11100);
    const sp = m('SPLASHDOWN').data;
    const drogue = m('DROGUE_DEPLOY').data;
    const main = m('MAIN_DEPLOY').data;
    expect.soft(sp['peakG']!).toBeLessThan(10);
    expect.soft(sp['peakGDose']!).toBeLessThan(5);
    expect.soft(sp['ablatorFraction']!).toBeGreaterThan(0.25);
    expect.soft(drogue['rcsFraction']!).toBeGreaterThan(0.2);
    note('ENTRY_INTERFACE', `${km(ei['altitude']!)}, ${(ei['speedOrbital']! / 1000).toFixed(3)} km/s; peak ${sp['peakG']!.toFixed(2)} g, g-dose ${sp['peakGDose']!.toFixed(2)}, ablator left ${(sp['ablatorFraction']! * 100).toFixed(1)} %, capsule RCS left at drogues ${(drogue['rcsFraction']! * 100).toFixed(1)} %`, '122 km, 10.9-11.1 km/s; < 10 g; dose < 5; ablator > 25 %; RCS > 20 %');
    expect.soft(drogue['chuteEnvelope']).toBe(0);
    expect.soft(main['chuteEnvelope']).toBe(0);
    note('DROGUE_DEPLOY', `${drogue['deployAltitude']!.toFixed(0)} m, Mach ${drogue['deployMach']!.toFixed(2)}, ${(drogue['deployDynamicPressure']! / 1000).toFixed(2)} kPa`, 'inside the envelope');
    note('MAIN_DEPLOY', `${main['deployAltitude']!.toFixed(0)} m, ${main['deploySpeed']!.toFixed(1)} m/s, ${(main['deployDynamicPressure']! / 1000).toFixed(2)} kPa`, 'inside the envelope');
    // 13.
    expect.soft(sp['surfaceWater']).toBe(1);
    expect.soft(sp['insideRecoveryZone']).toBe(1);
    expect.soft(sp['recoveryZoneDistance']!).toBeGreaterThanOrEqual(0);
    expect.soft(sp['recoveryZoneDistance']!).toBeLessThan(sp['recoveryZoneRadius']!);
    expect.soft(sp['touchdownVerticalSpeed']!).toBeLessThanOrEqual(9.5);
    expect.soft(sp['crewAlive']).toBe(1);
    expect.soft(sp['settledFor']!).toBeGreaterThanOrEqual(30);
    expect.soft(sp['tiltDeg']!).toBeLessThan(25);
    const zone = last.surfaceTargets.filter((t) => t.kind === 'recovery').find((t) => Math.abs(t.radius - sp['recoveryZoneRadius']!) < 1);
    note(
      'SPLASHDOWN',
      `${sp['latitudeDeg']!.toFixed(2)} deg, ${sp['longitudeDeg']!.toFixed(2)} deg on water, ${km(sp['recoveryZoneDistance']!)} from the centre of "${zone?.name ?? '?'}" (radius ${km(sp['recoveryZoneRadius']!)}); ${sp['touchdownVerticalSpeed']!.toFixed(2)} m/s; upright at ${sp['tiltDeg']!.toFixed(1)} deg after ${sp['settledFor']!.toFixed(0)} s`,
      'water, inside a recovery zone; <= 9.5 m/s; crew alive; upright after 30 s',
    );
    // 14 (the part a milestone record holds).
    const days = (m('SPLASHDOWN').ut - milestones[0]!.ut) / 86400;
    expect.soft(days).toBeLessThan(14);
    note('budgets', `${days.toFixed(2)} days from lift-off to splashdown; ${realMinutes.toFixed(1)} minutes of real time from ready to splashdown`, '< 14 days');
  } else note('part', `flown to ${UNTIL} in ${realMinutes.toFixed(1)} minutes of real time; cheatCounter ${last.cheatCounter}`, 'the milestones up to it in order, under the rules');

  const file = writeRecord();
  console.log(`\nBrowser mission (${file}), ${realMinutes.toFixed(1)} min:`);
  for (const g of gates) console.log(`  ${g.milestone.padEnd(22)} ${g.measured}   [gate: ${g.gate}]`);
  console.log(`\n  frame intervals judged against a period of ${period().toFixed(3)} ms (the harness clock)`);
  console.log('  phase                          min  frames  warp      interval median (off %)  dropped (%)  >=33  longest   GPU p50/p99 (worst)   CPU p50/p99   stages p99 | GPU features p99 | CPU features p99');
  for (const r of rows)
    console.log(
      `  ${r.phase.padEnd(30)} ${r.realMinutes.toFixed(1).padStart(4)} ${String(r.frames).padStart(7)}  ${r.warp.padEnd(9)} ${r.interval.median.toFixed(3)} (${(r.interval.medianDeviation * 100).toFixed(2)})  ${String(r.interval.dropped).padStart(4)} (${(r.interval.droppedShare * 100).toFixed(2)})  ${String(r.interval.longFrames).padStart(4)}  ${r.interval.max.toFixed(1).padStart(6)}   ${f2(r.gpuP50)}/${f2(r.gpuP99)} (${f2(r.gpuWorstP99)})  ${f2(r.cpuP50)}/${f2(r.cpuP99)}  ${r.topStages} | ${r.topFeatures} | ${r.topFeaturesCpu}`,
    );

  // ------------------------------------------------------------------------------------- frame time (17, 18.2)
  for (const r of rows) {
    expect.soft(r.gpuP99, `${r.phase}: GPU p99 (17: <= 11 ms)`).toBeLessThanOrEqual(11);
    expect.soft(r.cpuP99, `${r.phase}: main-thread frame p99 (17: <= 6 ms)`).toBeLessThanOrEqual(6);
  }
  // The frame-interval line (29, restated 2026-11-12): on the nominal 60 Hz clock, or not at all (and then the spec says why).
  let nominal = true;
  try {
    if (!clock.start || !clock.end) throw new Error('the harness clock was not measured');
    expectNominalClock(clock.start, 'harness clock before the flight');
    expectNominalClock(clock.end, 'harness clock after the flight');
  } catch (e) {
    nominal = false;
    expect.soft(e instanceof Error ? e.message : String(e), 'the frame-interval line was not judged').toBe('a nominal 60 Hz harness clock');
  }
  if (nominal) {
    for (const r of rows) {
      expect.soft(r.interval.failures, `${r.phase}: the frame-interval line (median within 1 % of the period, dropped frames at most 0.5 % of the phase's ${r.interval.frames}, no frame of 33 ms or more)`).toEqual([]);
    }
  }
  await expectNoErrors(page, pageLog);
});

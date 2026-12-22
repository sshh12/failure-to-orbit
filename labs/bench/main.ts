/**
 * Bench lab (capability-settings): the calibration of ARCHITECTURE 24 on the real renderer with every render
 * package, the real session (createSession of src/session) and the scenarios of the quality table's shots,
 * as the app will run it. It is the `CalibrationHost` of src/bench for the acceptance specs
 * (tests/browser/bench) and the measurements of the hand-off.
 *
 *   ?shot=<id>              the shot the page opens on (default: the table's first)
 *   &ballast=<iterations>   a slower GPU (slowGpu.ts): a march over every internal pixel, counted as fixed cost
 *   &safe=1                 the seed is the safe preset (as the gate's ?safe=1)
 *   &timestamps=0           measure as a device without timestamp queries does (queue completion latency per frame)
 *   &class=<discrete|unknown|integrated>   the adapter class the seed is taken for (default: the adapter's own)
 * The page's library holds the presentable vehicles (src/core/access/presentable.ts)
 * and their scenarios; the shots fly meridian-lunar.
 * plus the camera / renderer parameters of createLabApp.
 *
 * On load the renderer runs on the SEED preset of the adapter class hint (nothing has been measured: the
 * state the title is in). `window.__bench`:
 *   warmUp()      prefetch the shots' needs of src/bench/needs.json (what the app streams behind the title);
 *                 `resident()` is false before
 *   visitShots()  open every shot in turn until the renderer is idle there (the spec records each shot's requests)
 *   probe()       the one-second probe alone (what a player who skips the calibration is left on)
 *   calibrate()   runCalibration over this page (refuses while not resident); the result is applied and STORED
 *                 as the app will store it (storeCalibration into localStorage under the adapter's key);
 *                 an aborted calibration stores nothing. stored() reads the record back
 *   idleLog       what was not idle, and when, while a shot waited for its scene (the probe's cold seconds)
 *   showShot(id, profile?)  place a shot for a picture or a measurement
 *   showScene(scene)        place any scenario with a chase or a cockpit camera (the measurements' scenes)
 *   cpuProbe()    the CPU score's simulation workload, ms
 *   cpuScore()    the CPU score alone (measureCpu: the frame second at the fixed profile and the probes)
 */
import type { LocalSession } from '@/core/contracts/session';
import type { SimSnapshot } from '@/core/contracts/sim';
import { NEUTRAL_CONTROLS } from '@/core/contracts/controls';
import { presentableLibrary } from '@/core/access/presentable';
import { fetchDefSource } from '@/core/defs/fetchSource';
import { loadDefs } from '@/core/defs/loader';
import { DEG, quat, v3, type Vec3 } from '@/core/math';
import { findCockpitSeat } from '@/camera';
import type { ResolutionProfile } from '@/render/core';
import { createLabApp, lookRotation } from '@/render/core/lab';
import { createFetchTileSource, createTerrainProvider } from '@/terrain';
import { createMfdPainter, createNavballRenderer } from '@/ui';
import {
  announceDrawing,
  CalibrationNotReady,
  fitToCanvas,
  GRAPHICS_STORE_KEY,
  loadNeeds,
  measureCpu,
  parseQualityTable,
  presetOf,
  presetProfile,
  progressLine,
  prefetchNeeds,
  readGraphics,
  residentFor,
  runCalibration,
  runProbe,
  seedPreset,
  storeCalibration,
  whenCanvasSettled,
  type AdapterClass,
  type BenchNeeds,
  type CalibrationHost,
  type CalibrationOptions,
  type CalibrationProgress,
  type CalibrationResult,
  type FrameSample,
  type ProbeResult,
  type ShotDef,
  type ShotRun,
  type StoredGraphics,
} from '@/bench';
import { adapterKeyOf } from '@/gate/report';
import { buildFeatures, FEATURE_PACKAGES, importPackages, importRealSession } from '../integration/features';
import { createSlowGpu } from './slowGpu';

/** A scene of the measurements: a scenario, its camera, whether the pilot ignites. */
export interface BenchScene {
  scenario: string;
  camera: 'chase' | 'cockpit';
  chaseDistanceM: number;
  yawDeg: number;
  pitchDeg: number;
  ignite: boolean;
}

export interface BenchLab {
  seed: string;
  needs: BenchNeeds;
  showScene(scene: BenchScene): Promise<void>;
  /** Settle a shot at a profile (the current one when absent), for a picture. */
  showShot(shotId: string, profile?: ResolutionProfile): Promise<void>;
  /** Open every shot in turn until the renderer is idle there (the spec records the requests of each: `onShot` names the shot that starts). */
  visitShots(onShot?: (shotId: string) => void): Promise<void>;
  /** Prefetch the shots' needs (what the app streams behind the title): the files in, and those that failed. */
  warmUp(): Promise<{ files: number; failed: string[] }>;
  resident(): boolean;
  probe(): Promise<ProbeResult>;
  calibrate(): Promise<CalibrationResult>;
  progress: CalibrationProgress[];
  /** The record the last finished calibration stored for this adapter (null: nothing is stored). */
  stored(): StoredGraphics | null;
  /** The stored record fitted to the canvas as it is now (fitToCanvas: solved again from its shots when the canvas grew) and applied; null: nothing is stored. */
  fit(): Promise<StoredGraphics | null>;
  /** Forget the stored record (a test starts from a machine that was never calibrated). */
  forget(): void;
  /** While a shot waited for its scene: at each change, the seconds since the wait began and who was not idle. */
  idleLog: { shot: string; s: number; busy: string[] }[];
  setBallast(iterations: number): void;
  cpuProbe(): Promise<number>;
  /** The CPU score as a calibration ends with it: one second of the lift-off at the fixed profile, then the simulation probes. */
  cpuScore(): Promise<{ score: number | null; cpu: CalibrationResult['cpu'] }>;
  settingIds(): string[];
  problems: string[];
}

declare global {
  interface Window {
    __bench?: BenchLab;
  }
}

const query = new URLSearchParams(location.search);
const info = document.getElementById('info')!;
/** Set once the lab app exists: a failure after that resolves the page's ready as failed. */
let failed: ((message: string) => void) | null = null;

async function main(): Promise<void> {
  const canvas = document.getElementById('viewport') as HTMLCanvasElement;
  const library = await loadDefs(fetchDefSource());
  const defs = presentableLibrary(library);
  const table = parseQualityTable(await (await fetch('/defs/render/quality.json', { cache: 'no-store' })).json());
  const needs = await loadNeeds();
  const terrain = await createTerrainProvider(defs, createFetchTileSource('/tiles'));
  const createSession = await importRealSession();
  if (!createSession) throw new Error('bench lab: src/session does not export createSession');
  const problems: string[] = [];

  // One page, several scenarios: the lab app drives this session, whose inner session each shot replaces.
  const firstShot = table.shots.find((s) => s.id === query.get('shot')) ?? table.shots[0]!;
  let current: LocalSession = createSession(defs, firstShot.scenario, { terrain });
  const session = new Proxy({} as LocalSession, {
    get(_t, key) {
      const v = Reflect.get(current as object, key, current) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(current) : v;
    },
  });

  const app = await createLabApp({ canvas, name: 'bench', defs, sim: session, features: [], autoReady: false, camera: { type: 'orbit', target: { vesselId: 'active' }, yaw: 0, pitch: 0.15, distance: 300 } });
  failed = () => app.testApi.markReady(false);
  const ctx = app.renderer.context;
  // The calibration's needs list brings every full map of the craft and the launch complex before a shot is
  // drawn: this page asks its mesh store for the full maps ALONE. Shown from their reduced copies first, as a
  // game page shows them, the shots draw 8 MB of copies more than the list holds - 156.1 MB where the line for
  // what a player downloads before the pre-flight check is 150.
  app.renderer.core.meshes.setCoarseFirst(false);
  const navball = createNavballRenderer(app.gpu);
  ctx.resources.publish('ui.navball', navball.view);
  const imported = await importPackages(FEATURE_PACKAGES);
  problems.push(...imported.problems);
  const built = buildFeatures(imported.modules, { defs, sim: session, ctx, gpu: app.gpu, terrain, navball, mfdPainter: createMfdPainter(), query });
  problems.push(...built.problems);
  for (const f of built.features) await app.renderer.addFeature(f);
  const slow = createSlowGpu();
  await app.renderer.addFeature(slow.feature);
  if (query.has('ballast')) slow.setIterations(Number(query.get('ballast')));
  await app.renderer.warm();

  const settingIds = (): string[] => app.renderer.core.quality.settings().map((s) => s.setting.id);
  // Before anything is measured the page runs on the seed preset of the adapter class hint (the title's state).
  const asked = query.get('class');
  const adapterClass: AdapterClass = asked === 'discrete' || asked === 'unknown' || asked === 'integrated' ? asked : app.gpu.adapterClass;
  const seed = seedPreset(table, adapterClass, query.get('safe') === '1');
  await app.renderer.setQuality!(presetProfile(table, seed, settingIds()));

  // -------------------------------------------------------------------------------------------- shots
  const seatCamera = (snapshot: SimSnapshot): { positionRoot: Vec3; qViewToRoot: ReturnType<typeof lookRotation> } | null => {
    const v = snapshot.vessels.find((x) => x.id === snapshot.activeVesselId);
    const found = v ? findCockpitSeat(defs, v) : null;
    if (!v || !found) return null;
    const { part, seat } = found;
    const L = v3.normalize(v3.fromTuple(seat.lookDir));
    const U = v3.normalize(v3.reject(v3.fromTuple(seat.upDir), L));
    // The commander's seat, turned towards the side window (&seatyaw / &seatpitch, degrees, turn it elsewhere: the legibility pictures look at the panel).
    const qLook = quat.mul(quat.fromAxisAngle(v3.unitY(), Number(query.get('seatyaw') ?? -70) * DEG), quat.fromAxisAngle(v3.unitX(), Number(query.get('seatpitch') ?? -5) * DEG));
    return {
      positionRoot: v3.add(v.rRoot, quat.rotate(v.q, v3.add(part.localPos, quat.rotate(part.localRot, v3.fromTuple(seat.pos))))),
      qViewToRoot: quat.normalize(quat.mul(quat.mul(v.q, part.localRot), quat.mul(lookRotation(L, U), qLook))),
    };
  };
  let follow: ((s: SimSnapshot) => void) | null = null;
  app.onFrame((s) => follow?.(s));
  let shotNow: string | null = null;
  const sceneOf = (shot: ShotDef): BenchScene => ({ ...shot, yawDeg: 250, pitchDeg: 8 });
  /** Start a scene's scenario and place its camera; the pilot does not ignite yet (`ignite`). */
  const placeScene = async (shot: BenchScene): Promise<void> => {
    // A session takes its place once it is ready: the page's frame loop draws from
    // `current` at every frame and never awaits, and a session answers no snapshot before its `ready`.
    const next = createSession(defs, shot.scenario, { terrain });
    // (A session whose start was refused is ended too: it keeps what its start asked of the terrain authority otherwise.)
    await next.ready.catch((e: unknown) => {
      next.dispose();
      throw e;
    });
    // (The session that is replaced is ended, `FlightSession.dispose`, once the loop draws from the next one: a
    // disposed session answers no snapshot. The shots are about the home bodies: the two never compete for terrain.)
    const replaced = current;
    current = next;
    replaced.dispose();
    follow = null;
    if (shot.camera === 'cockpit') {
      app.camera.settings.kind = 'interior';
      follow = (s) => {
        const at = seatCamera(s);
        if (at) app.camera.spec = { type: 'free', ...at };
      };
      follow(current.snapshot());
    } else {
      app.camera.settings.kind = 'external';
      app.camera.spec = { type: 'orbit', target: { vesselId: 'active' }, yaw: shot.yawDeg * DEG, pitch: shot.pitchDeg * DEG, distance: shot.chaseDistanceM };
    }
  };
  const ignite = (): void => {
    current.setControls({ ...NEUTRAL_CONTROLS, translate: v3.zero(), throttle: 1 });
    const res = current.commands.stage();
    if (!res.ok) throw new Error(`bench lab: ignition refused (${res.reason ?? ''})`);
  };
  const seconds = (s: number): Promise<void> => new Promise((r) => setTimeout(r, 1000 * s));
  /** The next frame, or 100 ms where no frame comes (a hidden tab draws none). */
  const nextFrame = (): Promise<void> =>
    new Promise((r) => {
      const t = setTimeout(r, 100);
      requestAnimationFrame(() => {
        clearTimeout(t);
        r();
      });
    });
  /**
   * The exposure has settled: the meter's exposure is within a tenth of a stop of its target (it stops down at
   * 0.5 EV a second at most: a scene that has just been placed is still adapting for a while). A shot waits
   * for this as it waits for idle, before it settles and measures or is captured (the lead, 2026-12-01).
   */
  const EXPOSURE_SETTLED_EV = 0.1;
  const exposureSettled = (): boolean => {
    const e = app.renderer.exposureInfo();
    return Math.abs(e.ev100 - e.targetEv100) <= EXPOSURE_SETTLED_EV;
  };
  const settled = (): boolean => app.renderer.isIdle() && exposureSettled();
  /** Who is not idle now: the features by id, 'core' when the renderer is busy with none of them (pipelines, meshes, a quality change), and 'exposure' while it adapts. */
  const busyNow = (): string[] => {
    const f = built.features.filter((x) => x.isIdle !== undefined && !x.isIdle()).map((x) => x.id);
    const busy = f.length > 0 || app.renderer.isIdle() ? f : ['core'];
    return exposureSettled() ? busy : [...busy, 'exposure'];
  };
  const idleLog: BenchLab['idleLog'] = [];
  /** Until the renderer is idle (its tiles, models and maps in) and the exposure has settled, at most `maxS`. `logAs` records who was busy, at each change. */
  const idle = async (maxS: number, stop: () => boolean = () => false, logAs?: string): Promise<boolean> => {
    const t0 = performance.now();
    const until = t0 + 1000 * maxS;
    let last = '';
    const log = (): void => {
      if (!logAs) return;
      const busy = busyNow();
      if (busy.join() === last) return;
      last = busy.join();
      idleLog.push({ shot: logAs, s: Math.round(performance.now() - t0) / 1000, busy });
    };
    await nextFrame();
    log();
    while (!settled()) {
      if (performance.now() >= until || stop()) return false;
      await nextFrame();
      log();
    }
    log();
    return true;
  };
  /**
   * A shot placed as the calibration flies it: the scene, the wait for idle and for the exposure, then the
   * ignition. (What the ignition does to the exposure is the lift-off itself: its first seconds are the shot.)
   */
  const placeShot = async (shot: ShotDef, idleWaitS: number, stop?: () => boolean): Promise<boolean> => {
    await placeScene(sceneOf(shot));
    const reached = await idle(idleWaitS, stop, shot.id);
    if (shot.ignite) ignite();
    shotNow = shot.id;
    return reached;
  };

  // Per-pass GPU timings when the device has timestamp queries; else the coarser path of runShot.
  const timestamps = app.gpu.hasFeature('timestamp-query') && query.get('timestamps') !== '0';
  // The shots' needs that this page has prefetched (the app streams them behind the title the same way).
  const resident = new Set<string>();
  let prefetchFailed: string[] = [];
  const visible = (): boolean => document.visibilityState === 'visible';
  // This page draws the game while it is visible: it says so to the other pages of the origin (a run in another
  // tab is refused while this one draws, and this one's while another does).
  let stopDrawing: (() => void) | null = null;
  const announce = (): void => {
    if (visible() && !stopDrawing) stopDrawing = announceDrawing(navigator.locks ?? null);
    else if (!visible() && stopDrawing) {
      stopDrawing();
      stopDrawing = null;
    }
  };
  document.addEventListener('visibilitychange', announce);
  announce();

  const host: CalibrationHost = {
    settings: () => app.renderer.core.quality.settings(),
    displayPx: () => [canvas.width, canvas.height],
    // The canvas at its final size: unchanged for the table's settle time (a page that has just loaded, a window being dragged).
    canvasSettled: () => whenCanvasSettled(() => [canvas.width, canvas.height], table.canvas, { now: () => performance.now(), wait: (ms) => new Promise((r) => setTimeout(r, ms)) }),
    appliedProfile: () => app.renderer.core.quality.profile(),
    resident: () => residentFor(needs.shots, (p) => resident.has(p)),
    visible,
    whenVisible: () =>
      new Promise<void>((resolve) => {
        if (visible()) return resolve();
        const on = (): void => {
          if (!visible()) return;
          document.removeEventListener('visibilitychange', on);
          resolve();
        };
        document.addEventListener('visibilitychange', on);
      }),
    async runShot(shot, profile, o): Promise<ShotRun> {
      let lost = false;
      void app.gpu.device.lost.then(() => (lost = true));
      // Hidden at any moment from here on: the frames of this shot are not a measurement.
      let hidden = !visible();
      const watch = (): void => void (hidden ||= !visible());
      document.addEventListener('visibilitychange', watch);
      // The canvas at any other size at any frame from here on: the frames of this shot are not one canvas's.
      const size: [number, number] = [canvas.width, canvas.height];
      let resized = false;
      let watching = true;
      const watchSize = (): void => {
        if (!watching) return;
        resized ||= canvas.width !== size[0] || canvas.height !== size[1];
        requestAnimationFrame(watchSize);
      };
      requestAnimationFrame(watchSize);
      let sceneIdle = true;
      const frames: FrameSample[] = [];
      try {
        await app.renderer.setQuality!(profile);
        app.renderer.setGovernor(o.governor);
        app.renderer.setPerfAttribution(o.attribution);
        o.onStage?.('loading');
        sceneIdle = await placeShot(shot, o.idleWaitS, () => hidden);
        o.onStage?.('settling');
        await seconds(o.settleS);
        o.onStage?.('measuring');
        // One statistic for the main thread on both paths: the 'frame' zone's p95 over exactly the measured frames.
        app.renderer.resetPerf();
        // The CPU score's shot: the same zone's p95 in each of `cpuWindows` equal parts of the measure time.
        const windows: number[] = [];
        const sampler = (async (): Promise<void> => {
          const n = o.cpuWindows ?? 0;
          for (let i = 0; i < n; i++) {
            if (i > 0) app.renderer.resetPerf();
            await seconds(o.measureS / n);
            windows.push(app.renderer.perfSnapshot().cpu.p95);
          }
        })();
        if (timestamps) {
          app.renderer.onGpuFrame((f) => frames.push({ total: f.total, passes: o.attribution ? f.passes : {} }));
          await seconds(o.measureS);
          app.renderer.onGpuFrame(null);
        } else {
          // No timestamp queries (frontend-ux 9.3): the frame's GPU time is the latency from the end of its
          // encoding to the queue's completion, one sample per displayed frame; no per-pass split.
          const end = performance.now() + 1000 * o.measureS;
          while (performance.now() < end && !hidden) {
            const drawn = await new Promise<boolean>((r) => {
              const t = setTimeout(() => r(false), 250);
              requestAnimationFrame(() => {
                clearTimeout(t);
                r(true);
              });
            });
            if (!drawn) continue;
            const t0 = performance.now();
            await app.gpu.device.queue.onSubmittedWorkDone();
            frames.push({ total: performance.now() - t0, passes: {} });
          }
        }
        await sampler;
        // (With windows the whole time's p95 is not kept apart: the largest window's stands for it.)
        const cpuP95Ms = windows.length > 0 ? Math.max(...windows) : app.renderer.perfSnapshot().cpu.p95;
        const [w, h] = app.renderer.frameContext?.renderSize ?? [canvas.width, canvas.height];
        resized ||= canvas.width !== size[0] || canvas.height !== size[1];
        return { frames, cpuP95Ms, pixels: w * h, lost, hidden, resized, idle: sceneIdle, ...(windows.length > 0 ? { cpuWindowsP95Ms: windows } : {}) };
      } finally {
        watching = false;
        document.removeEventListener('visibilitychange', watch);
        app.renderer.onGpuFrame(null);
        app.renderer.setPerfAttribution(false);
        app.renderer.setGovernor(true);
      }
    },
    async cpuProbe(): Promise<number> {
      const s = createSession(defs, table.shots.find((x) => x.ignite)?.scenario ?? table.shots[0]!.scenario, { terrain });
      // (Ended whatever happens: a `ready` that rejects and a step that throws leave no session behind.)
      try {
        await s.ready;
        s.setControls({ ...NEUTRAL_CONTROLS, translate: v3.zero(), throttle: 1 });
        s.commands.stage();
        const t0 = performance.now();
        for (let i = 0; i < table.cpuReference.simSteps; i++) s.step();
        return performance.now() - t0;
      } finally {
        s.dispose();
      }
    },
  };

  const progress: CalibrationProgress[] = [];
  const options = (): CalibrationOptions => ({
    now: () => performance.now(),
    cpuReference: table.cpuReference,
    seed,
    // One calibration at a time among the pages of the origin (the Web Locks API; a lease in localStorage without it).
    exclusive: { locks: navigator.locks ?? null, storage: localStorage },
    onProgress: (p) => {
      progress.push(p);
      info.textContent = `CALIBRATING GRAPHICS FOR YOUR GPU\n${progressLine(p)}`;
    },
  });
  // The store, as the app will use it (hand-off, "what app-integration-1 must do"): keyed on the adapter alone.
  const adapterInfo = app.gpu.adapter.info;
  const storeInput = (): Parameters<typeof storeCalibration>[0] => ({
    table,
    adapterKey: `bench-lab:${adapterKeyOf({ vendor: adapterInfo.vendor, architecture: adapterInfo.architecture, device: adapterInfo.device, description: adapterInfo.description })}`,
    adapterTraits: null,
    adapterClass,
    context: null,
    safe: query.get('safe') === '1',
    storage: localStorage,
    settingIds: settingIds(),
    presetOf: (p) => presetOf({ table, settings: host.settings(), displayPx: host.displayPx() }, p),
    // The canvas the stored profile is applied to: a record solved for a smaller one is solved again for this one.
    canvas: { settings: host.settings(), displayPx: host.displayPx() },
  });
  const bench: BenchLab = {
    seed,
    needs,
    problems,
    progress,
    idleLog,
    stored: () => readGraphics(localStorage, storeInput().adapterKey),
    async fit() {
      const rec = fitToCanvas(storeInput());
      if (rec) await app.renderer.setQuality!(rec.profile);
      return rec;
    },
    forget: () => localStorage.removeItem(GRAPHICS_STORE_KEY),
    settingIds,
    resident: () => host.resident(),
    setBallast: (n) => slow.setIterations(n),
    cpuProbe: () => host.cpuProbe(),
    async cpuScore() {
      const applied = app.renderer.core.quality.profile() ?? presetProfile(table, seed, settingIds());
      const r = await measureCpu(host, table, options(), applied);
      await app.renderer.setQuality!(applied);
      return r;
    },
    async showScene(scene) {
      await placeScene(scene);
      if (scene.ignite) ignite();
    },
    async showShot(id, profile) {
      const shot = table.shots.find((s) => s.id === id);
      if (!shot) throw new Error(`bench lab: no shot "${id}"`);
      if (profile) await app.renderer.setQuality!(profile);
      await placeShot(shot, table.calibration.idleWaitS);
    },
    async visitShots(onShot) {
      for (const shot of table.shots) {
        onShot?.(shot.id);
        // Until the renderer is idle at the shot (everything it draws is in), then over its settle and measure time.
        await placeShot(shot, 120);
        await seconds(shot.settleS + shot.measureS);
        await idle(60);
      }
    },
    async warmUp() {
      const r = await prefetchNeeds(needs.shots, async (p) => (await fetch(p)).ok, resident);
      prefetchFailed = r.failed;
      return { files: resident.size, failed: prefetchFailed };
    },
    async probe() {
      progress.length = 0;
      const p = await runProbe(host, table, options());
      await app.renderer.setQuality!(p.profile);
      info.textContent = `first look: ${p.preset.toUpperCase()} (${p.measurement.gpuP95.toFixed(2)} ms at ${p.seed}); the shots would fly at ${p.start}`;
      return p;
    },
    async calibrate() {
      progress.length = 0;
      if (!host.resident()) throw new CalibrationNotReady();
      // An aborted calibration throws here: nothing is stored and nothing is applied.
      const result = await runCalibration(host, table, options());
      const rec = storeCalibration(storeInput(), result, Date.now());
      await app.renderer.setQuality!(rec.profile);
      info.textContent = `${result.outcome} · ${result.preset.toUpperCase()} · ${result.predictedWorstMs.toFixed(2)} ms predicted · confirm p95 ${result.confirm.measuredP95.toFixed(2)} ms`;
      return result;
    },
  };
  window.__bench = bench;
  info.textContent = `seed preset ${seed} (${adapterClass}) · shot ${shotNow ?? table.shots[0]!.id}`;
  app.testApi.markReady(app.testApi.api.errors.length === 0);
}

main().catch((e: unknown) => {
  const message = e instanceof Error ? e.message : String(e);
  info.textContent = `bench lab failed: ${message}`;
  window.__test?.errors.push(message);
  failed?.(message);
});

/**
 * THE CALIBRATION'S HOST OVER THE GAME
 * (labs/bench/main.ts is the reference host): the four scripted shots of the quality table flown through
 * the game's own renderer with every feature, a `LocalSession` of each shot's scenario on the page's own height
 * authority, and the game's own chase and cockpit rigs.
 *
 * WHAT THE GAME DOES FOR A SHOT (game.ts reads `scene()` once a frame): while a scene is set, the frame is drawn
 * from THAT session and THAT camera; the universe's session is not advanced (a calibration is flown from the menu:
 * nobody is seated; a page in flight refuses the run), the menu's camera rests, the sound is held. When the run is
 * over the scene is null again and the menu has the picture as it left it.
 *
 * RESIDENCY (`resident()`; ARCHITECTURE 23: "only when its data is resident"): the shots' recorded needs
 * (src/bench/needs.json: the launch site's tiles at the shots' cameras, the vehicle's and the cockpit's textures)
 * are streamed by `warm()` - which the game calls when Play is offered and a first run is due, never before the
 * title - through the page's own delivery: a tile from the pack reader (or the plain tile tree), an asset by its
 * address. A path the page does not have at all (a list recorded before a re-bake names a tile that is gone) is
 * settled as absent and named (`needs().absent`): nothing would ever arrive for it. A path that failed for any
 * other reason is asked for again by the next `warm()`.
 *
 * WHO OWNS THE RENDERER: while a run is in flight only the run calls `setQuality` (the Settings screen is under
 * the shell's plate; graphics.ts refuses a change meanwhile).
 */
import { createChaseRig, createCockpitRig, createViewManager, type ViewFrame } from '@/camera';
import { NEUTRAL_CONTROLS } from '@/core/contracts/controls';
import type { DefLibrary } from '@/core/contracts/defs';
import type { LocalSession } from '@/core/contracts/session';
import type { SimSnapshot } from '@/core/contracts/sim';
import type { TileSource } from '@/core/contracts/terrain';
import type { FaceId } from '@/core/geo/cubeSphere';
import type { GpuHandle } from '@/core/gpu/device';
import { DEG } from '@/core/math';
import { v3 } from '@/core/math/vec3';
import { loadNeeds, prefetchNeeds, residentFor, whenCanvasSettled, type BenchNeeds, type CalibrationHost, type FrameSample, type QualityTable, type ShotDef, type ShotRun } from '@/bench';
import { coreOf, type CoreRenderer } from '@/render/core';
import type { TerrainAuthority } from '@/terrain';

/** The chase camera of a shot about its craft: the bearing and the elevation of the bench's pictures, the distance the shot states. */
export const SHOT_CHASE = { azimuth: 250 * DEG, elevation: 8 * DEG };
/** The exposure counts as settled within a tenth of a stop of the meter's target (the lead, 2026-12-01: a shot waits for it as for idle). */
const EXPOSURE_SETTLED_EV = 0.1;
const NO_CAMERA_INPUT = { yaw: 0, pitch: 0, zoom: 1 };

/** What the game draws while a shot is flown. */
export interface ShotScene {
  readonly shotId: string;
  readonly session: LocalSession;
  /** The shot's camera for this frame's snapshot. */
  view(snapshot: SimSnapshot, realDt: number): ViewFrame;
}

export interface CalibrationRunnerDeps {
  defs: DefLibrary;
  table: QualityTable;
  canvas: HTMLCanvasElement;
  gpu: GpuHandle;
  renderer: CoreRenderer;
  terrain: TerrainAuthority;
  /** A session of a scenario on the page's own height authority (`createSession(defs, id, { terrain })`). */
  makeSession(scenarioId: string): LocalSession;
  /** The page's tiles, uncounted (delivery.ts `files`), and whether they come from packs. */
  tiles: TileSource;
  packs: boolean;
  /** The platform's `fetch` for an asset's address. */
  fetch: typeof fetch;
}

export interface CalibrationRunner {
  readonly host: CalibrationHost;
  /** The shot the game draws now; null while none is flown. */
  scene(): ShotScene | null;
  /** Stream the shots' needs (once at a time; a second call while one runs returns the same promise). */
  warm(): Promise<void>;
  resident(): boolean;
  needs(): { total: number; have: number; absent: string[]; failed: string[]; warming: boolean };
  /** The run is over (or was given up): the last shot's session is let go and the menu has the picture again. */
  end(): void;
  /** While a shot waited for its scene: at each change, the seconds since the wait began and who was not idle. */
  readonly idleLog: { shot: string; s: number; busy: string[] }[];
}

/** `/tiles/<set>/<layer>/<face>/<level>/<x>/<y>.<ext>` as the source's own arguments; null for any other address. */
export function tileOfPath(path: string): { tileset: string; layer: string; key: { face: FaceId; level: number; x: number; y: number } } | null {
  const m = /^\/tiles\/([^/]+)\/([^/]+)\/(\d+)\/(\d+)\/(\d+)\/(\d+)\.[a-z0-9]+$/i.exec(path);
  if (!m) return null;
  const face = Number(m[3]);
  if (face < 0 || face > 5) return null;
  return { tileset: m[1]!, layer: m[2]!, key: { face: face as FaceId, level: Number(m[4]), x: Number(m[5]), y: Number(m[6]) } };
}

export function createCalibrationRunner(deps: CalibrationRunnerDeps): CalibrationRunner {
  const { defs, table, canvas, renderer, terrain } = deps;
  const quality = coreOf(renderer.context).quality;
  let scene: ShotScene | null = null;
  const idleLog: CalibrationRunner['idleLog'] = [];

  // ------------------------------------------------------------------------------------------- residency
  const have = new Set<string>();
  const absent = new Set<string>();
  let needs: BenchNeeds | null = null;
  let failed: string[] = [];
  let warming: Promise<void> | null = null;
  const fetcher = async (path: string): Promise<boolean> => {
    const tile = tileOfPath(path);
    if (tile) {
      // (A tile the set does not hold answers null: the page has nothing to wait for there.)
      const bytes = await deps.tiles.tile(tile.tileset, tile.layer, tile.key);
      if (bytes === null) absent.add(path);
      return true;
    }
    const res = await deps.fetch(path);
    if (res.status === 404) {
      absent.add(path);
      return true;
    }
    if (!res.ok) return false;
    await res.arrayBuffer();
    return true;
  };
  const warm = (): Promise<void> =>
    (warming ??= (async () => {
      try {
        needs ??= await loadNeeds();
        failed = (await prefetchNeeds(needs.shots, fetcher, have)).failed;
      } finally {
        warming = null;
      }
    })());
  const resident = (): boolean => needs !== null && residentFor(needs.shots, (p) => have.has(p));

  // ----------------------------------------------------------------------------------------------- shots
  const visible = (): boolean => document.visibilityState === 'visible';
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
  const exposureSettled = (): boolean => {
    const e = renderer.exposureInfo();
    return Math.abs(e.ev100 - e.targetEv100) <= EXPOSURE_SETTLED_EV;
  };
  const busyNow = (): string[] => [...(renderer.isIdle() ? [] : ['scene']), ...(exposureSettled() ? [] : ['exposure'])];
  /** Until the renderer is idle and the exposure has settled, at most `maxS`. */
  const idle = async (maxS: number, stop: () => boolean, logAs: string): Promise<boolean> => {
    const t0 = performance.now();
    let last = '?';
    const log = (): void => {
      const busy = busyNow().join();
      if (busy === last) return;
      last = busy;
      idleLog.push({ shot: logAs, s: Math.round(performance.now() - t0) / 1000, busy: busy === '' ? [] : busy.split(',') });
    };
    await nextFrame();
    log();
    while (!(renderer.isIdle() && exposureSettled())) {
      if (performance.now() - t0 >= 1000 * maxS || stop()) return false;
      await nextFrame();
      log();
    }
    log();
    return true;
  };

  /** Start a shot's scenario and hand its scene to the game; the session it replaces is let go once the game draws from the next. */
  const place = async (shot: ShotDef): Promise<void> => {
    const next = deps.makeSession(shot.scenario);
    await next.ready.catch((e: unknown) => {
      next.dispose();
      throw e;
    });
    // The game's own rigs, fresh for the shot (no blend from the shot before): the chase view about the craft at
    // the shot's distance, or the seat of the cockpit layout.
    const chase = createChaseRig({ defs, terrain });
    const views = createViewManager([chase, createCockpitRig({ defs })], { defs, terrain, initialMode: shot.camera === 'cockpit' ? 'cockpit' : 'chase' });
    if (shot.camera !== 'cockpit') chase.setOrbit(SHOT_CHASE.azimuth, SHOT_CHASE.elevation, shot.chaseDistanceM);
    const replaced = scene;
    scene = { shotId: shot.id, session: next, view: (snapshot, realDt) => views.update(snapshot, NO_CAMERA_INPUT, realDt) };
    replaced?.session.dispose();
  };
  const ignite = (): void => {
    const s = scene!.session;
    s.setControls({ ...NEUTRAL_CONTROLS, translate: v3.zero(), throttle: 1 });
    const res = s.commands.stage();
    if (!res.ok) throw new Error(`calibration: ignition refused (${res.reason ?? ''})`);
  };

  const timestamps = deps.gpu.hasFeature('timestamp-query');
  const host: CalibrationHost = {
    settings: () => quality.settings(),
    displayPx: () => [canvas.width, canvas.height],
    canvasSettled: () => whenCanvasSettled(() => [canvas.width, canvas.height], table.canvas, { now: () => performance.now(), wait: (ms) => new Promise((r) => setTimeout(r, ms)) }),
    appliedProfile: () => quality.profile(),
    resident,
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
      void deps.gpu.device.lost.then(() => (lost = true));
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
      const frames: FrameSample[] = [];
      try {
        if (!renderer.setQuality) throw new Error('calibration: this renderer takes no quality profile');
        await renderer.setQuality(profile);
        renderer.setGovernor(o.governor);
        renderer.setPerfAttribution(o.attribution);
        o.onStage?.('loading');
        await place(shot);
        const sceneIdle = await idle(o.idleWaitS, () => hidden, shot.id);
        if (shot.ignite) ignite();
        o.onStage?.('settling');
        await seconds(o.settleS);
        o.onStage?.('measuring');
        // One statistic for the main thread on both paths: the 'frame' zone's p95 over exactly the measured frames.
        renderer.resetPerf();
        // The CPU score's shot: the same zone's p95 in each of `cpuWindows` equal parts of the measure time.
        const windows: number[] = [];
        const sampler = (async (): Promise<void> => {
          const n = o.cpuWindows ?? 0;
          for (let i = 0; i < n; i++) {
            if (i > 0) renderer.resetPerf();
            await seconds(o.measureS / n);
            windows.push(renderer.perfSnapshot().cpu.p95);
          }
        })();
        if (timestamps) {
          renderer.onGpuFrame((f) => frames.push({ total: f.total, passes: o.attribution ? f.passes : {} }));
          await seconds(o.measureS);
          renderer.onGpuFrame(null);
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
            await deps.gpu.device.queue.onSubmittedWorkDone();
            frames.push({ total: performance.now() - t0, passes: {} });
          }
        }
        await sampler;
        // (With windows the whole time's p95 is not kept apart: the largest window's stands for it.)
        const cpuP95Ms = windows.length > 0 ? Math.max(...windows) : renderer.perfSnapshot().cpu.p95;
        const [w, h] = renderer.frameContext?.renderSize ?? [canvas.width, canvas.height];
        resized ||= canvas.width !== size[0] || canvas.height !== size[1];
        return { frames, cpuP95Ms, pixels: w * h, lost, hidden, resized, idle: sceneIdle, ...(windows.length > 0 ? { cpuWindowsP95Ms: windows } : {}) };
      } finally {
        watching = false;
        document.removeEventListener('visibilitychange', watch);
        renderer.onGpuFrame(null);
        renderer.setPerfAttribution(false);
        renderer.setGovernor(true);
      }
    },
    async cpuProbe(): Promise<number> {
      const s = deps.makeSession(table.shots.find((x) => x.ignite)?.scenario ?? table.shots[0]!.scenario);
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

  return {
    host,
    scene: () => scene,
    warm,
    resident,
    needs: () => ({ total: needs ? new Set(needs.shots.flatMap((n) => n.paths)).size : 0, have: have.size, absent: [...absent], failed: [...failed], warming: warming !== null }),
    end() {
      const last = scene;
      scene = null;
      last?.session.dispose();
    },
    idleLog,
  };
}

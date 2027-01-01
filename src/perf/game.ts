/**
 * THE PERFORMANCE TEST OVER THE GAME: the part of it that the game knows (`PerformancePart`) - a scene to draw in place of its own,
 * and every frame's times - and the host of the run (run.ts) over the game's renderer, sessions and cameras.
 *
 * NOTHING OF IT IS KEPT: no setting is stored, no ship of the player's moves, and the universe's session stands while another scene
 * is drawn, as it does for the calibration. So a page that is closed in the middle has nothing to put back.
 */
import type { PresetName } from '@/bench';
import { createChaseRig, createCockpitRig, createViewManager, type ViewFrame } from '@/camera';
import { NEUTRAL_CONTROLS } from '@/core/contracts/controls';
import type { LocalSession } from '@/core/contracts/session';
import type { SimSnapshot } from '@/core/contracts/sim';
import type { GraphicsTier } from '@/core/gpu/device';
import { DEG } from '@/core/math/scalar';
import { v3 } from '@/core/math/vec3';
import { atShare, hundredth, plainName, say, spread, stepsOf, tenth, type PerfReport } from '@/core/perf/report';
import type { GameFrame, GamePart, GameScene } from '@/app/gamePart';
import type { DrawnScene } from '@/app/watching';
import { newReport } from './begin';
import { deviceOf } from './device';
import { countDraws, watchPipelines } from './draws';
import { finish } from './finish';
import { linkedTest, sendsUnasked } from './link';
import { runPerformance, type Measured, type PerfHost, type Setting } from './run';
import { readScenes, scenarioOf, withCopies, type SceneRow, type SceneTable } from './scenes';
import { createPerfScreen, mark } from './screen';
import { shelf } from './send';

export interface PerformancePart extends GamePart {
  /** What is drawn in place of the game's own scene; null: the game's own. */
  scene(): DrawnScene | null;
  /** Frames are being measured: nothing else changes what is drawn, or learns from it. */
  readonly running: boolean;
  /** A frame was drawn; the page's script in it, ms. */
  frame(f: GameFrame, scriptMs?: number): void;
  /** Why no test can be run now, in the player's words; null: it can. */
  unavailable(): string | null;
  open(): void;
}

const SCENES_URL = '/defs/perf/scenes.json';
const SCENES_WAIT_MS = 30_000;
/** The light counts as settled within a tenth of a stop. */
const SETTLED_EV = 0.1;
const NO_CAMERA_INPUT = { yaw: 0, pitch: 0, zoom: 1 };
/** Where no frame comes, a moment passes all the same, ms. */
const NO_FRAME_MS = 250;
/** Frames whose draws are counted once a scene was measured. */
const COUNTED_FRAMES = 6;
/** Passes of a frame that are told, the dearest first. */
const PASSES = 24;
const MB = 1048576;
const LITE = 'automatic';
/** The full renderer's, the cheapest first. */
const PRESETS: readonly PresetName[] = ['low', 'medium', 'high', 'ultra'];

export function createPerformance(g: GameScene): PerformancePart {
  const { deps } = g;
  const { defs } = deps;
  const picture = (): NonNullable<GameScene['picture']> => {
    if (!g.picture) throw new Error('this page draws no picture');
    return g.picture;
  };
  const kept = shelf(() => window.localStorage);
  const screen = linkedTest()?.screen ?? createPerfScreen(() => deps.uiRoot);
  const api = (): string | null => {
    const first = deps.delivery.endpoints?.api[0];
    return first === undefined ? null : new URL(first, location.href).href;
  };

  /** From the press to the report; `measuring`: the game's own scene and settings are the test's. */
  let running = false;
  let measuring = false;
  let drawn: DrawnScene | null = null;
  let session: LocalSession | null = null;
  /** The next scene's, whose start still loads. */
  let making: LocalSession | null = null;
  let waiting: (() => void)[] = [];
  let sample: ((f: GameFrame, scriptMs: number) => void) | null = null;
  let stop: AbortController | null = null;
  let wasLost = false;

  const unavailable = (): string | null => {
    if (!g.picture) return 'This device draws no picture to test.';
    if (running) return 'A test is running.';
    if (g.picture.graphics?.calibration.running()) return 'The calibration is running.';
    if (g.sim.active !== g.home || g.snapshot().activeVesselId !== null || g.menu?.owns === false || g.seat !== null) return 'Leave your flight first: the test draws its own.';
    return null;
  };

  /** What stands on the screen while the next scene is made: the last picture of this one. */
  const freeze = (): void => {
    if (!drawn || !session) return;
    const still = drawn.session.snapshot();
    drawn = { ...drawn, session: { advance: () => undefined, snapshot: () => still } };
    session.dispose();
    session = null;
  };

  const giveUpMaking = (): void => {
    const made = making;
    making = null;
    made?.dispose();
  };

  const nextFrame = (): Promise<void> =>
    new Promise((resolve) => {
      const t = setTimeout(resolve, NO_FRAME_MS);
      waiting.push(() => {
        clearTimeout(t);
        resolve();
      });
    });

  const host = (table: SceneTable, aside: () => number): PerfHost & { end(): void } => {
    const tierNow = (): GraphicsTier => (picture().full ? 'full' : 'lite');
    let ownTier: GraphicsTier | null = null;
    let asked = 0;
    let changed = false;
    let flying = false;
    let lit = false;
    let putBack: (() => void) | null = null;
    let programs = watchPipelines(picture().gpu.device);
    let on = picture().gpu;
    void on.lost.then(() => running && (wasLost = true));
    /** How often the screen asks for a picture, whatever the game's own pace is. */
    const beats: number[] = [];
    let beat = 0;
    let beatAt = 0;
    const beating = (t: number): void => {
      if (beatAt > 0 && beats.length < 2000) beats.push(t - beatAt);
      beatAt = t;
      beat = requestAnimationFrame(beating);
    };
    beat = requestAnimationFrame(beating);

    const place = async (row: SceneRow | null): Promise<void> => {
      measuring = true;
      ownTier ??= tierNow();
      flying = false;
      // (What a change of the graphics has built counts with the scene that comes after it.)
      if (row === null || !changed) programs.reset();
      if (row) changed = false;
      putBack?.();
      putBack = null;
      freeze();
      giveUpMaking();
      // (Each scene begins with what this device is given at first, so that one that was too much is not measured in the next.)
      if (row) putBack = picture().pace.apart();
      if (row?.scenario !== undefined) {
        const made = (making = g.makeSession(scenarioOf(defs, row)));
        try {
          await made.ready;
        } catch (e) {
          if (making === made) giveUpMaking();
          throw e;
        }
        // (Another scene was asked for meanwhile, and has put this one away.)
        if (making !== made) return;
        making = null;
        const chase = createChaseRig({ defs, terrain: g.terrain });
        const inside = row.camera !== undefined && 'cockpit' in row.camera;
        const views = createViewManager([chase, createCockpitRig({ defs })], { defs, terrain: g.terrain, initialMode: inside ? 'cockpit' : 'chase' });
        if (row.camera && !('cockpit' in row.camera)) chase.setOrbit(row.camera.azimuthDeg * DEG, row.camera.elevationDeg * DEG, row.camera.distanceM);
        session = made;
        drawn = {
          session: { advance: (dt) => void (flying && made.advance(dt)), snapshot: (): SimSnapshot => withCopies(made.snapshot(), row) },
          view: (snapshot, dt): ViewFrame => views.update(snapshot, NO_CAMERA_INPUT, dt),
        };
      } else drawn = null;
      lit = row?.ignite === true;
    };

    const current = (): Setting => {
      const { full, graphics } = picture();
      return full ? { renderer: 'full', setting: graphics?.state().preset ?? 'custom' } : { renderer: 'lite', setting: LITE };
    };

    return {
      now: () => performance.now(),
      away: aside,
      frame: nextFrame,
      settled: () => !deps.loading.active && (g.begin?.starting().length ?? 0) === 0 && picture().settled,
      device: () => {
        const p10 = atShare([...beats].sort((a, b) => a - b), 0.1);
        return deviceOf(picture().gpu, { cls: deps.picture.device.cls, software: window.__ftoGate?.report.lacks.includes('software') ?? false, hz: beats.length > 30 && p10 > 0 ? Math.round(1000 / p10) : null });
      },
      load: () => {
        const t = g.begin?.timeline();
        const marks: Record<string, number | null | undefined> = { renderer: t?.core.to, graphics: t?.graphics?.to, 'first frame': t?.firstFrame, play: t?.play, picture: t?.picture };
        // (Most programs are built ahead, at the page's start: how many, and how long any of them was on its way.)
        const built = t?.compilations ?? [];
        // (The full renderer takes over from the one the page began with and builds its own.)
        marks['pipelines in use'] = picture().work.shaders.compilations().total;
        if (built.length > 0) {
          marks['pipelines'] = built[built.length - 1]![1];
          marks['pipelines ms'] = built.reduce((sum, [at, , pending], i) => sum + (pending > 0 && built[i + 1] ? built[i + 1]![0] - at : 0), 0);
        }
        return Object.fromEntries(Object.entries(marks).flatMap(([name, ms]) => (typeof ms === 'number' && ms >= 0 ? [[name, Math.round(ms)]] : [])));
      },
      line: () => {
        const { rate } = deps.memory.queue.line;
        return rate === null ? null : tenth(rate / 1e6);
      },
      current,
      others: () => {
        const p = picture();
        if (!p.mayChange) return [];
        const now = current();
        const presets = PRESETS.map((setting) => ({ renderer: 'full', setting }));
        return [...presets, { renderer: 'lite', setting: LITE }].filter((s) => s.renderer !== now.renderer || s.setting !== now.setting);
      },
      async use(setting) {
        const mine = ++asked;
        changed = true;
        const tier = setting ? (setting.renderer === 'full' ? 'full' : 'lite') : (ownTier ?? tierNow());
        await picture().trial(tier);
        if (mine !== asked) return;
        if (tierNow() !== tier) throw new Error('it did not start');
        await picture().graphics?.trial(setting?.renderer === 'full' ? setting.setting : null);
        if (picture().gpu !== on) {
          programs.stop();
          on = picture().gpu;
          programs = watchPipelines(on.device);
        }
      },
      place,
      missing: () => {
        const { renderer, work } = picture();
        const e = renderer.exposureInfo();
        const busy = renderer.isIdle() ? [] : (g.begin?.busy() ?? []);
        return [...(renderer.isIdle() || busy.length > 0 ? busy : ['the renderer']), ...(work.meshes.isIdle() ? [] : ['models']), ...(Math.abs(e.ev100 - (e.override ?? e.hint?.targetEv100 ?? e.targetEv100)) <= SETTLED_EV ? [] : ['light'])];
      },
      go() {
        flying = true;
        if (!lit || !session) return;
        session.setControls({ ...NEUTRAL_CONTROLS, translate: v3.zero(), throttle: 1 });
        session.commands.stage();
      },
      pipelines: () => programs.read(),
      measure: () => measure(),
      // (A page that can draw no more says so itself: here it is the end of the test.)
      lost: () => wasLost || !g.running,
      blind: () => picture().blind,
      keep: (r) => kept.keep(r),
      tell: ({ done, of, text }) => screen.say(`${Math.min(done + 1, of)} of ${of}: ${text}`),
      end() {
        cancelAnimationFrame(beat);
        programs.stop();
      },
    };
  };

  const measure = (): { stop(): Promise<Measured> } => {
    const { renderer, gpu, pace } = picture();
    const frames: number[] = [];
    const script: number[] = [];
    const queue: number[] = [];
    const clocked = gpu.hasFeature('timestamp-query');
    let asking = false;
    let changes = 0;
    let before = JSON.stringify(pace.now());
    g.timings.reset();
    renderer.resetPerf();
    let first = true;
    sample = (f, scriptMs) => {
      // (The first interval began before the clock did, and one that waited for its page to come back says nothing of the device.)
      if (first || document.hidden) {
        first = document.hidden;
        return;
      }
      frames.push(f.displayMs);
      script.push(scriptMs);
      const now = JSON.stringify(pace.now());
      if (now !== before) changes++;
      before = now;
      if (clocked || asking) return;
      asking = true;
      const t = performance.now();
      gpu.device.queue.onSubmittedWorkDone().then(
        () => {
          asking = false;
          queue.push(performance.now() - t);
        },
        () => undefined,
      );
    };
    return {
      async stop() {
        sample = null;
        const perf = renderer.perfSnapshot();
        const { stages } = g.timings.stats();
        const passes = Object.entries(renderer.passStats())
          .map(([name, s]) => [plainName(name), hundredth(s.mean)] as const)
          .filter(([, ms]) => ms > 0)
          .sort((a, b) => b[1] - a[1])
          .slice(0, PASSES);
        const counted = (name: string): number | null => (typeof perf.counters[name] === 'number' ? Math.round(perf.counters[name]) : null);
        let draws = counted('draws');
        let triangles = counted('triangles');
        if (draws === null && !wasLost) {
          const end = countDraws();
          const from = g.frames;
          for (let i = 0; i < 4 * COUNTED_FRAMES && g.frames < from + COUNTED_FRAMES; i++) await nextFrame();
          const sum = end?.();
          const n = g.frames - from;
          if (sum && n > 0) [draws, triangles] = [Math.round(sum.draws / n), Math.round(sum.triangles / n)];
        }
        const sorted = [...script].sort((a, b) => a - b);
        const waits = [...queue].sort((a, b) => a - b);
        const { used } = deps.memory.owner;
        const heap = (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize;
        const held: [string, number][] = [['page', used.page], ['gpu', used.gpu], ['script', heap ?? 0], ...Object.entries(used.pools).map(([name, p]): [string, number] => [`pool ${name}`, p.bytes])];
        const size = renderer.frameContext?.renderSize ?? [renderer.canvas.width, renderer.canvas.height];
        return {
          frames: frames.length,
          frame: spread(frames),
          steps: stepsOf(frames),
          stalls: [50, 100, 250].map((ms) => frames.filter((t) => t >= ms).length) as [number, number, number],
          cpu: { all: [hundredth(atShare(sorted, 0.5)), hundredth(atShare(sorted, 0.95))], ...Object.fromEntries(Object.entries(stages).flatMap(([name, s]) => (s.p95 > 0 ? [[name, [hundredth(s.p50), hundredth(s.p95)]]] : []))) },
          gpu: clocked && perf.gpu.p50 > 0 ? { by: 'timestamps', all: [hundredth(perf.gpu.p50), hundredth(perf.gpu.p95)], passes: Object.fromEntries(passes) } : waits.length > 0 ? { by: 'queue', all: [hundredth(atShare(waits, 0.5)), hundredth(atShare(waits, 0.95))], passes: {} } : { by: 'none', all: null, passes: {} },
          memory: Object.fromEntries(held.filter(([, bytes]) => bytes > 0).map(([name, bytes]) => [name, tenth(bytes / MB)])),
          draws,
          triangles,
          canvas: [renderer.canvas.width, renderer.canvas.height],
          drawn: [Math.round(size[0]!), Math.round(size[1]!)],
          quality: Object.fromEntries(Object.entries(pace.now()).map(([name, x]) => [name, hundredth(x)])),
          qualityChanges: changes,
        };
      },
    };
  };
  const run = async (report: PerfReport, o: { others: boolean; server: string | null; linked: boolean }): Promise<void> => {
    running = true;
    wasLost = false;
    stop = new AbortController();
    mark('running', report.id);
    let hiddenFor = 0;
    let hiddenSince: number | null = document.hidden ? performance.now() : null;
    const seen = (): void => {
      if (document.hidden) hiddenSince ??= performance.now();
      else if (hiddenSince !== null) {
        hiddenFor += performance.now() - hiddenSince;
        hiddenSince = null;
        awake();
      }
    };
    // (Asks the player nothing. A screen that goes dark in the middle would end the frames.)
    const locks: WakeLockSentinel[] = [];
    const awake = (): void =>
      void navigator.wakeLock
        ?.request('screen')
        .then((l) => void locks.push(l))
        .catch(() => undefined);
    awake();
    document.addEventListener('visibilitychange', seen);
    screen.show({ title: 'Performance test', words: ['Waiting for the game to finish loading'], quiet: ['Leave this page open and in front.'], buttons: [{ text: 'Cancel', plain: true, press: () => stop?.abort() }], running: true, leave: () => stop?.abort() });
    let names = new Map<string, string>();
    let over: PerfHost & { end(): void } | null = null;
    const stopped = stop.signal;
    try {
      const res = await fetch(SCENES_URL, { signal: AbortSignal.any([stopped, AbortSignal.timeout(SCENES_WAIT_MS)]) });
      if (!res.ok) throw new Error(`the scenes of the test did not arrive (${res.status})`);
      const table = readScenes(await res.json(), defs);
      names = new Map(table.scenes.map((s) => [s.id, s.name]));
      over = host(table, () => hiddenFor + (hiddenSince === null ? 0 : performance.now() - hiddenSince));
      await runPerformance(over, table, report, { others: o.others, stop: stopped });
    } catch (e) {
      report.ended = stopped.aborted ? 'cancelled' : 'broken';
      report.at = null;
      if (!stopped.aborted) say(report, e instanceof Error ? e.message : 'the test did not start');
    } finally {
      over?.end();
      drawn = null;
      giveUpMaking();
      session?.dispose();
      session = null;
      running = measuring = false;
      stop = null;
      sample = null;
      document.removeEventListener('visibilitychange', seen);
      for (const l of locks) void l.release().catch(() => undefined);
    }
    let unasked = false;
    if (o.linked) {
      const test = linkedTest();
      // (The page's last screen has sent it already.)
      if (!test) return;
      unasked = await sendsUnasked(test);
      if (test.over) return;
      test.over = true;
    }
    await finish({ screen, shelf: kept, report, api: o.server, name: (id) => names.get(id) ?? id, unasked, close: o.linked ? null : { text: 'Close', plain: true, press: close } });
  };
  const close = (): void => {
    screen.close();
    mark(null);
  };

  const build = (): string | null => deps.delivery.endpoints?.build ?? null;
  const weak = (): boolean => deps.picture.device.cls === 'P1';
  const ask = (): void => {
    let others = false;
    const last = kept.last();
    const more = g.picture?.mayChange === true;
    screen.show({
      title: 'Performance test',
      words: ['Shows a few scenes of the game for two or three minutes and measures how this device draws them. Afterwards you read what it found, and you can send it to us: that helps most from a slow device.'],
      quiet: ['Nothing of your game changes, and nothing is sent by itself. Close other programs, and leave the page in front.'],
      ...(more ? { choice: { text: 'Try the other graphics settings too (takes some minutes longer)', on: false, change: (on: boolean) => (others = on) } } : {}),
      buttons: [
        { text: 'Run performance test', press: () => void run(newReport('game', { build: build(), at: 'starting', short: weak() }), { others, server: api(), linked: false }) },
        ...(last ? [{ text: 'See the last report', plain: true, press: () => void finish({ screen, shelf: kept, report: last, api: api(), name: (id) => id, unasked: false, close: { text: 'Close', plain: true, press: close } }) }] : []),
        { text: 'Close', plain: true, press: close },
      ],
      leave: close,
    });
  };

  const linked = linkedTest();
  if (linked) {
    linked.report.short = weak();
    void run(linked.report, { others: linked.link.others, server: linked.api ?? api(), linked: true });
  }

  return {
    scene: () => drawn,
    get running() {
      return measuring;
    },
    frame(f, scriptMs = 0) {
      if (!running) return;
      sample?.(f, scriptMs);
      const told = waiting;
      waiting = [];
      for (const go of told) go();
    },
    unavailable,
    open() {
      if (!screen.open && unavailable() === null) ask();
    },
    stop() {
      stop?.abort();
      giveUpMaking();
      session?.dispose();
      session = null;
      drawn = null;
    },
  };
}

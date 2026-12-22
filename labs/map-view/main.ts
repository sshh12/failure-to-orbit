/**
 * Map view lab: runs src/map alone against the FakeSim (scenes lowOrbit, translunar, lunarOrbit, ...) or
 * the synthetic multi-patch snapshot (?scene=synthetic, &perf=1 for the 8-patch load case), over a
 * lab-only backdrop of shaded spheres, with a simple orbit camera (exponential zoom) and its own
 * PointerState from DOM events. Frame order follows ARCHITECTURE section 5: map.update with the snapshot
 * and camera on screen, then camera and sim, then prepare + drawOverlay for the new frame.
 *
 * Query: ?scene=<FakeScene|synthetic> &paused=1 &intercept=1 &perf=1 &yaw=&pitch=&dist= (radians, metres)
 *        &quiet=1 (no lab text) &spin=<rad per frame> (camera orbits continuously: full rebuild every frame)
 *        &debris=1 (draw every debris orbit; perf=1 implies it)
 * The lab's text boxes are passed to the map as obstacles (MapViewApi.setObstacles), as the HUD panels would be.
 * window.__mapLab: stats(), perf(), resetPerf(), setIntercept(on), setFocus(f), step(dt), results(), view.
 */
import { activeVesselOf } from '@/core/access/snapshotAccess';
import type { PlayerCommands } from '@/core/contracts/controls';
import type { DefLibrary } from '@/core/contracts/defs';
import type { FrameContext, RenderContext } from '@/core/contracts/render';
import type { LocalSession } from '@/core/contracts/session';
import type { SimSnapshot } from '@/core/contracts/sim';
import type { MapUpdateResult } from '@/core/contracts/ui';
import { fetchDefSource } from '@/core/defs/fetchSource';
import { homeBodyId, homeMoonId } from '@/core/defs/home';
import { loadDefs } from '@/core/defs/loader';
import { createFakeSim, type FakeScene } from '@/core/fakes/fakeSim';
import { acquireGpu } from '@/core/gpu/device';
import { v3, type Vec3 } from '@/core/math/vec3';
import { installTestApi } from '@/core/testing/testApi';
import { createMapView } from '@/map';
import { orbitCamera } from '@/map/testing/camera';
import { createSyntheticFixture } from '@/map/testing/syntheticSnapshots';
// (The lab runs the map without a renderer, so it makes the render core's shader library itself: the module's
// own path until the core's index exports the function - asked of the lead.)
import { createShaderLibrary } from '@/render/core/shaders/library';
import { Backdrop } from './backdrop';
import { PassTimer } from './gpuTimer';
import { LabPointer } from './pointerInput';

const params = new URLSearchParams(location.search);
const sceneName = params.get('scene') ?? 'lowOrbit';
/** Name the lab shows for the FakeSim's active vessel (the synthetic scene's mission name). */
const LAB_VESSEL_NAME = 'Kestrel';
const testApi = installTestApi({ kind: 'lab', name: 'map-view', scenarioId: sceneName === 'synthetic' ? 'synthetic' : `fake-${sceneName}` });

interface LabSim {
  snapshot(): SimSnapshot;
  advance(dt: number): void;
  commands: PlayerCommands;
}

/** The synthetic snapshot is static (there is no predictor behind it): node edits are refused, targeting works. */
function staticSim(defs: DefLibrary, snapshot: SimSnapshot): LabSim {
  const refuse = { ok: false, reason: 'The synthetic scene is static (no trajectory predictor)' };
  let snap = snapshot;
  const commands: PlayerCommands = {
    stage: () => refuse,
    abort: () => refuse,
    setSasEnabled: () => refuse,
    setSasMode: () => refuse,
    setRcsEnabled: () => refuse,
    toggleLegs: () => refuse,
    toggleLights: () => refuse,
    setFineControl: () => refuse,
    setNavballMode: () => refuse,
    setWarpLevel: () => refuse,
    addNode: () => '',
    setNode: () => refuse,
    removeNode: () => refuse,
    setTarget: (ref) => {
      // The synthetic snapshots have body targets only, stated as their fixture states the Moon: the body's name,
      // the range and its rate to the body's centre, the relative inclination the fixture has, no approach.
      if (ref !== null && ref.kind !== 'body') return { ok: false, reason: 'The map lab has body targets only' };
      let target: SimSnapshot['readouts']['target'] = null;
      if (ref !== null) {
        const body = snap.bodies.find((b) => b.id === ref.id);
        const vessel = activeVesselOf(snap);
        const d = body && vessel ? v3.sub(body.rRoot, vessel.rRoot) : v3.zero();
        const dv = body && vessel ? v3.sub(body.vRoot, vessel.vRoot) : v3.zero();
        const range = v3.len(d);
        target = {
          ref,
          name: defs.bodies[ref.id]?.name ?? ref.id,
          presence: 'solid',
          timeOffset: 0,
          range,
          rangeRate: range > 0 ? v3.dot(d, dv) / range : 0,
          relVelocity: null,
          relSpeed: null,
          relativeInclination: snap.readouts.targetRelativeInclination,
          closestApproaches: [],
          lvlh: null,
          offer: null,
        };
      }
      snap = { ...snap, readouts: { ...snap.readouts, target } };
      return { ok: true };
    },
    cycleActiveVessel: () => refuse,
  };
  return { snapshot: () => snap, advance: () => undefined, commands };
}

const percentiles = (xs: number[]): { p50: number; p95: number; p99: number; max: number; count: number } => {
  const s = [...xs].sort((a, b) => a - b);
  const at = (q: number): number => (s.length ? s[Math.min(s.length - 1, Math.floor(q * s.length))]! : NaN);
  return { p50: at(0.5), p95: at(0.95), p99: at(0.99), max: s.length ? s[s.length - 1]! : NaN, count: s.length };
};

async function boot(): Promise<void> {
  const canvas = document.getElementById('viewport') as HTMLCanvasElement;
  const info = document.getElementById('info') as HTMLDivElement;
  const interceptBox = document.getElementById('intercept') as HTMLInputElement;
  const gpu = await acquireGpu({ onError: testApi.reportError });
  testApi.setAdapter(gpu.report);
  const context = canvas.getContext('webgpu')!;
  context.configure({ device: gpu.device, format: gpu.canvasFormat, alphaMode: 'opaque' });
  const resize = (): void => {
    const w = Math.max(1, Math.round(canvas.clientWidth * devicePixelRatio));
    const h = Math.max(1, Math.round(canvas.clientHeight * devicePixelRatio));
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
  };
  resize();

  const defs = await loadDefs(fetchDefSource());
  const perfScene = params.get('perf') === '1';
  let sim: LabSim;
  if (sceneName === 'synthetic') {
    sim = staticSim(defs, createSyntheticFixture(defs, { correctionNodes: perfScene ? 3 : 0 }).snapshot);
  } else {
    // The craft carries the mission name of the synthetic scene (the FakeSim's default "Fake vessel" read as
    // placeholder text next to a finished interface; FakeSimOptions.vesselName).
    const fake: LocalSession = createFakeSim(defs, { scene: sceneName as FakeScene, vesselName: LAB_VESSEL_NAME });
    sim = { snapshot: () => fake.snapshot(), advance: (dt) => fake.advance(dt), commands: fake.commands };
  }

  // The render core's shader library for the feature's pipelines (created ahead and asynchronously, as in the
  // game): compile errors and a build that fails go to window.__test.errors.
  const shaders = createShaderLibrary(gpu.device, testApi.reportError);
  const { view, feature } = createMapView(gpu, defs, { pipelineHost: { shaders, reportError: testApi.reportError } });
  // The part of RenderContext the map feature reads.
  const renderContext: Pick<RenderContext, 'device' | 'canvasFormat' | 'defs' | 'shaders'> = { device: gpu.device, canvasFormat: gpu.canvasFormat, defs, shaders };
  // The feature's start in the page's performance timeline, as the lab kit notes every feature's
  // (tests/browser/cold-start/featureStarts.perf.spec.ts lays the main thread's tasks over it).
  const startFrom = performance.now();
  await feature.init(renderContext as RenderContext);
  performance.measure(`lab.start:${feature.id}`, { start: startFrom, end: performance.now() });
  // The overlay's pipelines exist before the lab's first frame, as every lab's do (the lab kit awaits the
  // renderer's `warm()`); with ?ahead=frames the frames run beside their creation, as the game's do, and the
  // start log below shows what those frames draw.
  if (params.get('ahead') !== 'frames') await shaders.warmed();
  view.setActive(true);
  if (params.get('intercept') === '1') view.setDrawAtIntercept(true);
  // The load case of the perf spec draws every debris orbit (normally only the hovered one is drawn).
  if (params.get('debris') === '1' || perfScene) view.setDebrisOrbits(true);
  interceptBox.checked = view.drawAtIntercept;
  interceptBox.addEventListener('change', () => view.setDrawAtIntercept(interceptBox.checked));

  const backdrop = new Backdrop(gpu.device, gpu.canvasFormat, defs);
  const timer = gpu.hasFeature('timestamp-query') ? new PassTimer(gpu.device) : null;
  const pointer = new LabPointer(canvas);

  // ---- orbit camera
  let snapshot = sim.snapshot();
  const active0 = snapshot.vessels.find((v) => v.id === snapshot.activeVesselId)!;
  // BY ROLE: the map opens on the home body (the body of the launch sites) and leans toward the plane of its moon;
  // not on the root of the body tree and not on "the first body that has an orbit" (the two were the Earth and the
  // Moon only while the library had three bodies).
  const homeId = homeBodyId(defs);
  const moonId = homeMoonId(defs);
  const focusBody0 = sceneName === 'lunarOrbit' || sceneName === 'lunarSurface' ? active0.bodyId : homeId;
  // Default view: above the orbit plane, leaning toward the vessel (or toward the Moon's orbit plane).
  const moon = snapshot.bodies.find((b) => b.id === moonId && b.orbit !== null);
  const orbitW = snapshot.patches.current[0]?.conic.W;
  const viewDir: Vec3 =
    (sceneName === 'lowOrbit' || sceneName === 'lunarOrbit') && orbitW
      ? v3.normalize(v3.add(v3.scale(orbitW, 0.8), v3.scale(v3.normalize(active0.r), 0.6)))
      : v3.normalize(v3.add(moon?.orbit?.W ?? { x: 0, y: 0, z: 1 }, v3.scale(v3.normalize(active0.rRoot), -0.35)));
  // The synthetic overview frames the Moon's orbit to the height of the view (the mission fills the frame).
  const defaults: Record<string, number> = { lowOrbit: 2.4e7, translunar: 1.25e9, lunarOrbit: 7e6, synthetic: 8.2e8 };
  const cam = {
    focus: { bodyId: focusBody0 as string | undefined, vesselId: undefined as string | undefined },
    yaw: Number(params.get('yaw') ?? Math.atan2(viewDir.y, viewDir.x)),
    pitch: Number(params.get('pitch') ?? Math.asin(Math.max(-1, Math.min(1, viewDir.z)))),
    dist: Number(params.get('dist') ?? defaults[sceneName] ?? 3e7),
  };
  const focusPos = (s: SimSnapshot): { pos: Vec3; minDist: number } => {
    if (cam.focus.vesselId) {
      const v = s.vessels.find((x) => x.id === cam.focus.vesselId);
      if (v) return { pos: v.rRoot, minDist: 1e5 };
    }
    // "<body>@intercept" (or "<body>@intercept#2", ...): a ghost of an encounter body drawn at its intercept.
    const ghost = cam.focus.bodyId?.includes('@intercept') ? view.controller.currentScene?.ghostAnchors.get(cam.focus.bodyId) : undefined;
    if (ghost) return { pos: ghost, minDist: 1e5 };
    const b = s.bodies.find((x) => x.id === cam.focus.bodyId) ?? s.bodies.find((x) => x.id === homeId)!;
    return { pos: b.rRoot, minDist: Math.max(1e5, (defs.bodies[b.id]?.radius ?? 0) * 1.02 + 1e5) };
  };
  const cameraFor = (s: SimSnapshot) => {
    const f = focusPos(s);
    cam.dist = Math.min(2e9, Math.max(f.minDist, cam.dist));
    return orbitCamera(f.pos, cam.yaw, cam.pitch, cam.dist);
  };
  let camera = cameraFor(snapshot);

  const phases = { update: [] as number[], prepare: [] as number[], draw: [] as number[], scene: [] as number[], upload: [] as number[] };
  let paused = params.get('paused') === '1';
  // quiet=1 hides the lab's own text (it changes every frame); spin=<rad/frame> orbits the camera continuously.
  if (params.get('quiet') === '1') {
    info.style.display = 'none';
    (document.getElementById('toggles') as HTMLDivElement).style.display = 'none';
  }
  const spin = Number(params.get('spin') ?? 0);
  // The lab's own text boxes stand in for the HUD panels: map labels, the node panel and tooltips avoid them.
  const toggles = document.getElementById('toggles') as HTMLDivElement;
  const obstacles = (): void => {
    const rects = [info, toggles]
      .filter((e) => e.style.display !== 'none')
      .map((e) => e.getBoundingClientRect())
      .filter((r) => r.width > 0 && r.height > 0)
      .map((r) => ({ x: r.left, y: r.top, width: r.width, height: r.height }));
    view.setObstacles(rects);
  };
  const cpu: number[] = [];
  const results: MapUpdateResult[] = [];
  testApi.extend({
    state: () => structuredClone(snapshot),
    commands: sim.commands,
    map: () => view.describe(),
    camera: () => camera,
    setPaused: (p) => {
      paused = p;
    },
    setCameraOrbit: (yaw, pitch, distance) => {
      cam.yaw = yaw;
      cam.pitch = Math.max(-1.5703, Math.min(1.5703, pitch));
      cam.dist = distance;
    },
    isIdle: () => feature.isIdle?.() ?? true,
  });
  /** The lab's first frames: whether the overlay was drawn and whether the feature was idle (the start's spec). */
  const startLog: { frame: number; drawn: boolean; idle: boolean }[] = [];
  const lab = {
    view,
    startLog: () => startLog.slice(),
    /** The home body and its moon BY ROLE (src/core/defs/home.ts), for the specs: never "the first body that has an orbit". */
    home: { bodyId: homeId, moonId },
    stats: () => view.stats(),
    perf: () => ({
      cpu: percentiles(cpu),
      gpu: timer ? percentiles(timer.samples) : null,
      phases: Object.fromEntries(Object.entries(phases).map(([k, v]) => [k, percentiles(v)])),
    }),
    resetPerf: () => {
      cpu.length = 0;
      for (const a of Object.values(phases)) a.length = 0;
      if (timer) timer.samples.length = 0;
    },
    setIntercept: (on: boolean) => {
      view.setDrawAtIntercept(on);
      interceptBox.checked = on;
    },
    setFocus: (f: { bodyId?: string; vesselId?: string }) => {
      cam.focus = { bodyId: f.bodyId, vesselId: f.vesselId };
    },
    /** Advance the sim by `dt` seconds (with ?paused=1: one deterministic step; the next frame shows it). */
    step: (dt: number) => sim.advance(dt),
    results: () => results.slice(-200),
    camState: () => ({ ...cam }),
  };
  (window as unknown as { __mapLab: typeof lab }).__mapLab = lab;

  let last = performance.now();
  let frameIndex = 0;
  const frame = (now: number): void => {
    const realDt = Math.min(0.1, Math.max(0, (now - last) / 1000));
    last = now;
    resize();
    const p = pointer.sample();
    const css: [number, number] = [canvas.clientWidth, canvas.clientHeight];
    // 1. the map sees the pointer first, against the frame on screen
    const t0 = performance.now();
    const res = view.update(snapshot, camera, sim.commands, p, css);
    const tUpdate = performance.now() - t0;
    results.push(res);
    if (results.length > 400) results.splice(0, results.length - 400);
    // 2. camera input unless the map owns the pointer
    if (!res.consumed && !p.overUi) {
      if (p.buttons & 1 && (p.dx !== 0 || p.dy !== 0)) {
        cam.yaw -= p.dx * 0.005;
        cam.pitch = Math.max(-1.5703, Math.min(1.5703, cam.pitch + p.dy * 0.005));
      }
      if (p.wheel !== 0) cam.dist *= Math.pow(1.18, -p.wheel);
    }
    if (res.focus) {
      cam.focus = { bodyId: res.focus.bodyId, vesselId: res.focus.vesselId };
      if (res.focus.bodyId) cam.dist = Math.max(4 * (defs.bodies[res.focus.bodyId]?.radius ?? 1e6), 1e6);
    }
    cam.yaw += spin;
    // 3. sim and the new frame
    if (!paused) sim.advance(realDt);
    snapshot = sim.snapshot();
    camera = cameraFor(snapshot);
    const frameCtx: Pick<FrameContext, 'frameIndex' | 'snapshot' | 'camera' | 'displaySize' | 'realDt'> = {
      frameIndex: frameIndex++,
      snapshot,
      camera,
      displaySize: [canvas.width, canvas.height],
      realDt,
    };
    const t1 = performance.now();
    feature.prepare!(frameCtx as FrameContext);
    const tPrepare = performance.now() - t1;
    const encoder = gpu.device.createCommandEncoder({ label: 'mapLab.frame' });
    const target = context.getCurrentTexture().createView();
    backdrop.draw(encoder, target, snapshot, camera, canvas.width, canvas.height);
    const ts = timer?.begin();
    const pass = encoder.beginRenderPass({
      label: 'map.overlay',
      colorAttachments: [{ view: target, loadOp: 'load', storeOp: 'store' }],
      ...(ts ? { timestampWrites: ts } : {}),
    });
    const t2 = performance.now();
    feature.drawOverlay!(frameCtx as FrameContext, pass);
    const tDraw = performance.now() - t2;
    pass.end();
    timer?.end(encoder);
    gpu.device.queue.submit([encoder.finish()]);
    timer?.collect();
    cpu.push(tUpdate + tPrepare + tDraw);
    phases.update.push(tUpdate);
    phases.prepare.push(tPrepare);
    phases.draw.push(tDraw);
    const split = view.cpuTimes();
    phases.scene.push(split.sceneMs);
    phases.upload.push(split.uploadMs);
    for (const a of [cpu, ...Object.values(phases)]) if (a.length > 2000) a.splice(0, a.length - 2000);

    const st = view.stats();
    if (startLog.length < 1200) startLog.push({ frame: frameCtx.frameIndex, drawn: st.drawn, idle: feature.isIdle?.() ?? true });
    const d = v3.dist(camera.positionRoot, focusPos(snapshot).pos);
    info.textContent =
      `map-view lab  scene ${sceneName}${paused ? ' (paused)' : ''}   camera ${(d / 1e3).toFixed(0)} km from ${cam.focus.vesselId ?? cam.focus.bodyId}\n` +
      `lines ${st.lines.length}  markers ${st.markers}  nodes ${st.nodes}  map cpu ${(tUpdate + tPrepare + tDraw).toFixed(2)} ms   ` +
      `drag empty space: rotate   wheel: zoom   click orbit: add node   double-click: focus`;
    // The info box has its size once its text is set: hand it to the map (again every half second).
    if (frameIndex <= 2 || frameIndex % 30 === 0) obstacles();
    testApi.frameDone();
    requestAnimationFrame(frame);
  };
  requestAnimationFrame(frame);
  await testApi.api.waitFrames(3);
}

boot().then(
  () => testApi.markReady(true),
  (err: unknown) => {
    testApi.reportError(err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err));
    testApi.markReady(false);
  },
);

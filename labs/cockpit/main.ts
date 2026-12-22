/**
 * Cockpit lab: the Kestrel interior in the one scene against the FakeSim, with the real vehicle's part
 * snapshots (src/sim/vessel/public.ts), the shared navball renderer and MFD painter (src/ui), a lab-only
 * sky and probe (sky.ts) and a lab-only exterior stand-in (hull.ts).
 *
 * Query parameters:
 *   scene=pad|leo|night|reentry|moon     lab scene (default leo); each fixes the FakeSim scene, the stages
 *                                        already fired, attitude, sun and cabin lights
 *   view=cockpit|chase                   initial camera (default cockpit); chase: window=<id>, distance=<m>,
 *                                        target=<point>: looking in along the line from that cabin point out
 *                                        through the window (the sun's way in, reversed)
 *   look=<yawDeg>,<pitchDeg>             seat look direction (yaw right, pitch up), fov=<deg>
 *   seat=cdr|plt|ms                      the seat the eye is at (default: the cockpit layout's camera.defaultSeat,
 *                                        else the craft's own camera seat)
 *   eye=<right>,<headUp>,<forward>       eye offset from that seat's eye point in its axes, m (a crew member
 *                                        leaning over or lifting the head off the head rest); at=<x>,<y>,<z>
 *                                        places the eye anywhere in the cabin (part frame, m), seat axes kept
 *   aim=mfd0|mfd1|mfd2|fdai|switches|annunciator|hatch|hatchDoor|windowL|sideL|sideR|couches   look at a cockpit point
 *   nadir=<window id>                    attitude override: the vessel turned so the body's centre lies along
 *                                        that window's outward axis (an orbital view down through it)
 *   g=<gLoad>, throttle=<0..1>, lights=0|1   lab decorations: g-load shown to the cabin, throttle, lights
 *   ballast=<n>                          GPU ballast iterations (the perf spec keeps the GPU busy, ballast.ts)
 *   ablate=<mask>, without=<family,..>   cost attribution: terms and draws switched off (ABLATE in feature.ts),
 *                                        assembly families left out (console, skin, couch, ...)
 * Plus every createLabApp parameter (perf=features, scale=, governor=off, deterministic=1, ...).
 *
 * Keys 9 / 0 / minus cycle the pages of the three displays through a minimal mapping (the app shell does the
 * same through the input layer's 'mfdCycle:i' actions).
 */
import { presentableVehicles } from '@/core/access/presentable';
import type { CapsuleMouldLineDef, DefLibrary } from '@/core/contracts/defs';
import type { LocalSession } from '@/core/contracts/session';
import type { SimSnapshot } from '@/core/contracts/sim';
import type { MfdPage, MfdPainter } from '@/core/contracts/ui';
import { homeBodyId } from '@/core/defs/home';
import { getSection } from '@/core/defs/loader';
import { activeVesselOf, cabinOf, type CabinRef } from '@/core/access/snapshotAccess';
import { createFakeSim, type FakeScene } from '@/core/fakes/fakeSim';
import { DEG, quat, v3, type Quat, type Vec3 } from '@/core/math';
import { createLabApp, createLabPlanetFeature, enuAt, lookRotation } from '@/render/core/lab';
import { bakeVertex, cockpitDefaultSeat, createCockpitFeature, loadCockpitLayout, occlusionAt, occlusionSources, paintLabelAtlas, unpackOcclusion, type CockpitFeature } from '@/render/cockpit';
import { seatFrames } from '@/render/cockpit/cabin/context';
import { assembleVessel, vesselPartSnapshots } from '@/sim/vessel/public';
import { createMfdPainter, createNavballRenderer, describeFlight, formatMet } from '@/ui';
import { createBallastFeature } from './ballast';
import { buildLabHull, createLabHullFeature } from './hull';
import { createLabSkyFeature } from './sky';

const params = new URLSearchParams(location.search);

type SunSpec = { site: [number, number] } | { window: string; target: string } | 'eclipse' | 'sim';
interface LabScene {
  fake: FakeScene;
  fired: number;
  attitude?: { roll?: number; pitch?: number; yaw?: number };
  sun: SunSpec;
  lights: boolean;
  look: [number, number];
  /** Attitude override: this window's outward axis turned this far (deg) from the nadir toward the flight direction. */
  nadir?: { window: string; offNadirDeg: number };
  /** Named cockpit point to aim at instead of the look angles, and the field of view. */
  aim?: string;
  fov?: number;
}
const SCENES: Record<string, LabScene> = {
  // On the pad and during entry the crew have the cabin lights on.
  // (Looks are from the cockpit's default seat, the pilot's centre couch (the layout's camera.defaultSeat):
  // [0, 20] is the game's rest view, the camera rig's rest pitch.)
  pad: { fake: 'pad', fired: 0, sun: { site: [205, 64] }, lights: true, look: [-14, 44] },
  leo: { fake: 'lowOrbit', fired: 4, attitude: { roll: -90 }, sun: { window: 'side-right', target: 'mfd0' }, lights: false, look: [0, 20] },
  // Earth through the left side window, its axis turned toward the horizon ahead (the limb in view), the sun
  // high over the vessel shining in through the right side window.
  'leo-earth': { fake: 'lowOrbit', fired: 4, nadir: { window: 'side-left', offNadirDeg: 88 }, sun: { window: 'side-right', target: 'mfd0' }, lights: false, look: [-70, 8], aim: 'sideL', fov: 50 },
  night: { fake: 'lowOrbit', fired: 4, attitude: { roll: -90 }, sun: 'eclipse', lights: true, look: [0, 20] },
  reentry: { fake: 'reentry', fired: 8, sun: 'eclipse', lights: true, look: [0, 32] },
  moon: { fake: 'lunarSurface', fired: 6, sun: { site: [255, 16] }, lights: false, look: [-88, -6] },
};
const sceneName = params.get('scene') ?? 'leo';
const scene = SCENES[sceneName] ?? SCENES.leo!;

/** What the cockpit's own MFDs painted (the lab wraps the shared painter): text per display and the HUD's. */
interface PaintRecord {
  page: MfdPage;
  /** Revision of the snapshot the display was painted from. */
  revision: number;
  texts: string[];
  hud: { altitude: string; verticalSpeed: string; pitch: string; heading: string; roll: string; throttle: string; gLoad: string; met: string };
}

interface CockpitLabApi {
  scene: string;
  /**
   * The cabin's way onto the screen, a sample a displayed frame from the feature's start until the lab was
   * ready: what the feature said of the cabin and of its pipelines, whether a cabin was drawn, whether the
   * feature was idle (tests/browser/cold-start/cockpitStart.spec.ts: nothing of a cabin before all of it).
   */
  startLog(): { cabin: string; pipelines: boolean; active: boolean; idle: boolean }[];
  look(yawDeg: number, pitchDeg: number, fovDeg?: number): void;
  aim(target: string, fovDeg?: number): [number, number];
  chase(windowId: string, distance: number, offsetDeg?: number, target?: string): void;
  cockpit(): void;
  stats(): ReturnType<CockpitFeature['stats']> & { displays: { paints: number; cpuMs: number; frames: number; perDisplay: number[] }; painted: { page: MfdPage | null; revision: number; at: number }[] };
  resetDisplayStats(): void;
  page(i: number): MfdPage;
  setPage(i: number, p: MfdPage): void;
  cyclePage(i: number): void;
  mfdPixels(layer: number, x: number, y: number, w: number, h: number): Promise<number[]>;
  geometry(): { triangles: Record<string, number>; controls: number; labels: number; windows: number; floods: number };
  set(opts: { g?: number; throttle?: number; lights?: boolean }): void;
  keysSeen(): string[];
  /** The last page each display's canvas painted, the strings it drew, and the HUD's strings for the same snapshot. */
  paintedText(): (PaintRecord | null)[];
  /**
   * The GPU occlusion bake against the CPU reference (occlusionAt) at `count` full-detail vertices spread
   * over the mesh: per channel (ao, all floods, each window, each display, each flood) the mean and largest absolute difference.
   */
  occlusionCheck(count: number): Promise<{ vertices: number; values: number; mean: number; p995: number; max: number; flips: number; meanAo: number }>;
  /**
   * The label atlas the feature holds (painted in the cabin's worker, copied in bands of rows)
   * against the atlas made as the feature made it before: painted on this page's main thread and
   * copied whole. Texels of the first level that differ (0 = the same atlas), the largest difference, the first
   * texel that differs, the texels with ink, and how long the main thread's painting took here.
   */
  /** The baked occlusion stream whole: its length, an FNV-1a digest of its bytes and the bytes that are not zero. */
  occlusionDigest(): Promise<{ bytes: number; fnv: string; nonzero: number }>;
  atlasCheck(): Promise<{ width: number; height: number; texels: number; inked: number; differing: number; maxDiff: number; firstAt: [number, number] | null; mainThreadPaintMs: number }>;
  /** Cost attribution: CockpitFeature.setAblation (terms and draws switched off, assembly families left out). */
  setAblation(mask: number, families?: string[]): void;
  /** GPU ballast iterations per pixel (0 = off). */
  setBallast(iterations: number): void;
  debug(): { navballDefault: boolean; mfdDefault: boolean; exposure: ReturnType<typeof window.__lab extends undefined ? never : NonNullable<typeof window.__lab>['renderer']['exposureInfo']> };
}
declare global {
  interface Window {
    __cockpit?: CockpitLabApi;
  }
}

/** Wraps the FakeSim: tags the vessel with the real vehicle (its id and its name), pins the sun, applies lab decorations. */
function labSim(inner: LocalSession, defs: DefLibrary, vehicle: { id: string; name: string }, sun: () => SunSpec, deco: { g: number | null }, partSun: (s: SimSnapshot, spec: { window: string; target: string }) => Vec3 | null, attitude: (s: SimSnapshot) => Quat | null): LocalSession {
  const homeId = homeBodyId(defs);
  const fix = (raw: SimSnapshot): SimSnapshot => {
    let s: SimSnapshot = { ...raw, vessels: raw.vessels.map((v) => (v.id === raw.activeVesselId ? { ...v, vehicleId: vehicle.id, name: vehicle.name } : v)) };
    if (deco.g !== null) s = { ...s, readouts: { ...s.readouts, gLoad: deco.g }, vessels: s.vessels.map((v) => (v.id === s.activeVesselId ? { ...v, gLoad: deco.g! } : v)) };
    const q = attitude(s);
    if (q) s = { ...s, vessels: s.vessels.map((v) => (v.id === s.activeVesselId ? { ...v, q } : v)) };
    const spec = sun();
    if (spec === 'sim') return s;
    const vessel = s.vessels.find((v) => v.id === s.activeVesselId)!;
    const body = s.bodies.find((b) => b.id === vessel.bodyId)!;
    let dir: Vec3 | null = null;
    if (spec === 'eclipse') dir = v3.normalize(v3.sub(body.rRoot, vessel.rRoot));
    else if ('site' in spec) {
      const up = v3.normalize(v3.sub(vessel.rRoot, body.rRoot));
      const fixedDir = quat.rotateInv(body.qFixedToRoot, up);
      const { east, north, up: u } = enuAt(body.qFixedToRoot, fixedDir);
      const az = spec.site[0] * DEG;
      const el = spec.site[1] * DEG;
      dir = v3.normalize(v3.add(v3.scale(v3.add(v3.scale(north, Math.cos(az)), v3.scale(east, Math.sin(az))), Math.cos(el)), v3.scale(u, Math.sin(el))));
    } else dir = partSun(s, spec);
    if (!dir) return s;
    const star = s.bodies.find((b) => b.id === s.starId)!;
    // (BY ROLE: the star keeps its distance from the HOME body; the root of the body tree may be the star itself.)
    const home = s.bodies.find((b) => b.id === homeId)!;
    const dist = v3.dist(star.rRoot, home.rRoot);
    // The star is placed so that it is seen along `dir` from the vessel.
    const starPos = v3.addScaled(vessel.rRoot, dir, dist);
    return { ...s, bodies: s.bodies.map((b) => (b.id === s.starId ? { ...b, rRoot: starPos } : { ...b, sunDir: v3.normalize(v3.sub(starPos, b.rRoot)), sunDistance: v3.dist(starPos, b.rRoot) })) };
  };
  return {
    defs: inner.defs,
    scenario: inner.scenario,
    ready: inner.ready,
    terrainPending: () => inner.terrainPending(),
    get held() {
      return inner.held;
    },
    terrainRefusal: () => inner.terrainRefusal(),
    advance: (dt, cb) => inner.advance(dt, cb),
    step: () => inner.step(),
    advanceRails: (t) => inner.advanceRails(t),
    get needsIntegration() {
      return inner.needsIntegration;
    },
    get nextEventUt() {
      return inner.nextEventUt;
    },
    setControls: (c) => inner.setControls(c),
    commands: inner.commands,
    snapshot: () => fix(inner.snapshot()),
    peek: () => fix(inner.peek()),
    get cheatCounter() {
      return inner.cheatCounter;
    },
    stateHash: () => inner.stateHash(),
    dispose: () => inner.dispose(),
    debug: inner.debug,
  };
}

/**
 * The cabin of the lab's vessel as its craft states it (`cabinOf`: the command part in the part list, the
 * layout id, the craft's own camera seat). The lab's vessel always has one: it is built of a vehicle with a
 * cabin, and the fake is published as that vehicle.
 */
function labCabin(s: SimSnapshot): CabinRef {
  const vessel = activeVesselOf(s);
  const cabin = vessel ? cabinOf(vessel) : null;
  if (!cabin) throw new Error('cockpit lab: the craft of the lab vessel states no cabin');
  return cabin;
}

/** Fly the FakeSim to an attitude (body-frame roll, then pitch, then yaw, degrees) with its own rate controls. */
function flyAttitude(sim: LocalSession, att: LabScene['attitude']): void {
  if (!att) return;
  const rate = 20;
  const neutral = { pitch: 0, yaw: 0, roll: 0, throttle: 0, translate: { x: 0, y: 0, z: 0 } };
  for (const [axis, deg] of [['roll', att.roll ?? 0], ['pitch', att.pitch ?? 0], ['yaw', att.yaw ?? 0]] as const) {
    let left = Math.abs(deg);
    const dt = 1 / 60;
    while (left > 1e-9) {
      const stepDeg = Math.min(left, rate * dt);
      sim.setControls({ ...neutral, [axis]: (Math.sign(deg) * stepDeg) / (rate * dt) });
      sim.advance(dt);
      left -= stepDeg;
    }
  }
  sim.setControls(neutral);
}

async function boot(): Promise<void> {
  const deco: { g: number | null } = { g: params.has('g') ? Number(params.get('g')) : null };
  let feature: CockpitFeature | null = null;
  const sunSpec: SunSpec = scene.sun;
  const app = await createLabApp({
    canvas: document.getElementById('viewport') as HTMLCanvasElement,
    name: 'cockpit',
    autoReady: false,
    sim: (defs) => {
      // The lab's vehicle: the first of the definitions that has a cabin.
      const vehicle = presentableVehicles(defs).find((v) => v.cockpit)!;
      const parts = vesselPartSnapshots(assembleVessel(defs, vehicle.id, { stagesAlreadyFired: scene.fired }));
      // The fake is told its vehicle: the craft block then states the cabin of the command part, as a session
      // does, and everything below reads the cabin from that block (`cabinOf`): its command part, its layout id
      // and the craft's camera seat.
      const fake = createFakeSim(defs, { scene: scene.fake, parts, vehicleId: vehicle.id });
      flyAttitude(fake, scene.attitude);
      if (scene.lights || params.get('lights') === '1') fake.commands.toggleLights();
      const partSun = (s: SimSnapshot, spec: { window: string; target: string }): Vec3 | null => {
        const vessel = s.vessels.find((v) => v.id === s.activeVesselId)!;
        const cabin = cabinOf(vessel);
        const model = cabin ? feature?.model(cabin.cockpitId) : undefined;
        if (!cabin || !model) return null;
        const w = model.windows.find((x) => x.id === spec.window);
        const target = targetPoint(model, spec.target);
        if (!w || !target) return null;
        const dPart = v3.normalize(v3.sub(w.centre, target));
        return quat.rotate(quat.mul(vessel.q, cabin.part.localRot), dPart);
      };
      // nadir=<window>: the vessel turned so that the body's centre lies along the window's outward axis,
      // the nose kept as close to the direction of flight as that allows.
      const np = params.get('nadir')?.split(',');
      const nadir = np ? { window: np[0]!, offNadirDeg: Number(np[1] ?? 0) } : scene.nadir;
      const attitude = (s: SimSnapshot): Quat | null => {
        const vessel = s.vessels.find((v) => v.id === s.activeVesselId)!;
        const cabin = cabinOf(vessel);
        const model = cabin ? feature?.model(cabin.cockpitId) : undefined;
        const w = nadir ? model?.windows.find((x) => x.id === nadir.window) : undefined;
        if (!cabin || !w || !nadir) return null;
        const body = s.bodies.find((b) => b.id === vessel.bodyId)!;
        const part = cabin.part;
        const out = quat.rotate(part.localRot, v3.neg(w.inward));
        const nose = v3.normalize(v3.reject(quat.rotate(part.localRot, v3.unitY()), out));
        const down = v3.normalize(v3.sub(body.rRoot, vessel.rRoot));
        const ahead0 = v3.normalize(v3.reject(vessel.vRoot, down));
        const a = nadir.offNadirDeg * DEG;
        const axis = v3.add(v3.scale(down, Math.cos(a)), v3.scale(ahead0, Math.sin(a)));
        const ahead = v3.normalize(v3.reject(v3.sub(ahead0, down), axis));
        return quat.normalize(quat.mul(lookRotation(axis, ahead), quat.conj(lookRotation(out, nose))));
      };
      return labSim(fake, defs, vehicle, () => sunSpec, deco, partSun, attitude);
    },
    features: (defs, sim) => {
      const { layout, mould } = loadCockpitLayout(defs, labCabin(sim.peek()).cockpitId);
      // (&hull=0: without the exterior stand-in, for diagnostics: what the cabin alone shows.)
      const hull = params.get('hull') === '0' ? [] : [createLabHullFeature(() => buildLabHull(layout, mould))];
      return [createLabPlanetFeature(), createLabSkyFeature(defs), ...hull];
    },
  });
  const defs = app.defs;
  // The cabin of the lab's vessel as its craft states it: the layout id and the craft's own camera seat.
  const { cockpitId, cameraSeat } = labCabin(app.sim.peek());
  const mould = getSection<CapsuleMouldLineDef>(defs, loadCockpitLayout(defs, cockpitId).layout.mouldLine);
  const navball = createNavballRenderer(app.gpu);
  // The shared painter, wrapped to record what each display's canvas drew (and the HUD's strings for the
  // same snapshot), so a test can compare the cockpit's own painting path with the HUD.
  const painter = createMfdPainter();
  const canvases: OffscreenCanvasRenderingContext2D[] = [];
  const painted: (PaintRecord | null)[] = [];
  const mfdPainter: MfdPainter = {
    pages: painter.pages,
    paint(c2d, w, h, page, snap, d) {
      let k = canvases.indexOf(c2d);
      if (k < 0) k = canvases.push(c2d) - 1;
      const texts: string[] = [];
      const fillText = c2d.fillText.bind(c2d);
      c2d.fillText = (t: string, x: number, y: number, maxWidth?: number): void => {
        texts.push(t);
        if (maxWidth === undefined) fillText(t, x, y);
        else fillText(t, x, y, maxWidth);
      };
      try {
        painter.paint(c2d, w, h, page, snap, d);
      } finally {
        delete (c2d as { fillText?: unknown }).fillText;
      }
      const f = describeFlight(snap);
      painted[k] = { page, revision: snap.revision, texts, hud: { altitude: f.altitude, verticalSpeed: f.verticalSpeed, pitch: f.pitch, heading: f.heading, roll: f.roll, throttle: f.throttle, gLoad: f.gLoad, met: formatMet(snap.readouts.met) } };
    },
  };
  const created = createCockpitFeature(app.renderer.context, { navball, mfdPainter });
  feature = created.feature;
  const controls = created.controls;
  const startFrom = performance.now();
  await app.renderer.addFeature(feature);
  // (The cockpit's start in the page's performance timeline, as the lab kit notes the starts of its own list.)
  performance.measure(`lab.start:${feature.id}`, { start: startFrom, end: performance.now() });
  // From here until the lab is ready: what the feature says of its cabin, once a displayed frame.
  const startLog: ReturnType<CockpitLabApi['startLog']> = [];
  let starting = true;
  const noteStart = (): void => {
    if (!starting) return;
    const s = created.feature.stats();
    startLog.push({ cabin: s.cabin, pipelines: s.pipelines, active: s.active, idle: created.feature.isIdle?.() ?? true });
    requestAnimationFrame(noteStart);
  };
  requestAnimationFrame(noteStart);
  if (params.has('dbg')) feature.setDebugView(Number(params.get('dbg')));
  if (params.has('ablate')) feature.setAblation(Number(params.get('ablate')), params.get('without')?.split(',') ?? []);
  const ballast = createBallastFeature(Number(params.get('ballast') ?? 0));
  if (params.has('ballast')) await app.renderer.addFeature(ballast);
  // The cabin's geometry is built off the main thread, asked for by the first frame with the capsule in the
  // scene; the lab asks at once and places its camera from the interior when it is in.
  const model = await feature.askCabin(cockpitId);

  // ---- seat camera
  // (The eye's seat: &seat=, else the layout's default seat, else the craft's own camera seat.)
  const seat = seatFrames(mould).find((s) => s.id === (params.get('seat') ?? cockpitDefaultSeat(defs, cockpitId, cameraSeat)))!;
  const qSeat = lookRotation(seat.L, seat.U);
  const eo = params.get('eye')?.split(',').map(Number) ?? [0, 0, 0];
  const at = params.get('at')?.split(',').map(Number);
  const eye = at && at.length === 3 ? { x: at[0]!, y: at[1]!, z: at[2]! } : v3.add(seat.eye, v3.add(v3.add(v3.scale(seat.R, eo[0] ?? 0), v3.scale(seat.U, eo[1] ?? 0)), v3.scale(seat.L, eo[2] ?? 0)));
  const look = { yaw: 0, pitch: 0, fov: Number(params.get('fov') ?? scene.fov ?? 70) };
  const lp = params.get('look')?.split(',').map(Number);
  [look.yaw, look.pitch] = lp && lp.length === 2 ? (lp as [number, number]) : scene.look;
  let mode: 'cockpit' | 'chase' = params.get('view') === 'chase' ? 'chase' : 'cockpit';
  let chaseSpec: { offset: Vec3; lookAt: Vec3 } | null = null;
  const aimAt = (p: Vec3): [number, number] => {
    const d = v3.normalize(v3.sub(p, eye));
    return [Math.atan2(v3.dot(d, seat.R), v3.dot(d, seat.L)) / DEG, Math.asin(v3.dot(d, seat.U)) / DEG];
  };
  const aim = params.get('aim') ?? (params.has('look') ? null : (scene.aim ?? null));
  if (aim) {
    const t = targetPoint(model, aim);
    if (t) [look.yaw, look.pitch] = aimAt(t);
  }
  const placeCamera = (s: SimSnapshot): void => {
    const vessel = s.vessels.find((v) => v.id === s.activeVesselId)!;
    const part = cabinOf(vessel)!.part;
    const qPart: Quat = quat.mul(vessel.q, part.localRot);
    if (mode === 'cockpit') {
      const qLook = quat.mul(quat.fromAxisAngle(v3.unitY(), -look.yaw * DEG), quat.fromAxisAngle(v3.unitX(), look.pitch * DEG));
      app.camera.settings.kind = 'interior';
      app.camera.settings.fovY = look.fov * DEG;
      app.camera.spec = {
        type: 'free',
        positionRoot: v3.add(vessel.rRoot, quat.rotate(vessel.q, v3.add(part.localPos, quat.rotate(part.localRot, eye)))),
        qViewToRoot: quat.normalize(quat.mul(qPart, quat.mul(qSeat, qLook))),
      };
    } else if (chaseSpec) {
      app.camera.settings.kind = 'external';
      app.camera.settings.fovY = look.fov * DEG;
      const toVes = (p: Vec3): [number, number, number] => {
        const q = v3.add(part.localPos, quat.rotate(part.localRot, p));
        return [q.x, q.y, q.z];
      };
      app.camera.spec = { type: 'vessel', vesselId: 'active', offset: toVes(chaseSpec.offset), lookAt: toVes(chaseSpec.lookAt) };
    }
  };
  const chase = (windowId: string, distance: number, offsetDeg = 0, target?: string): void => {
    const w = model.windows.find((x) => x.id === windowId) ?? model.windows[0]!;
    const t = target ? targetPoint(model, target) : null;
    if (t) {
      // Looking in along the line from a cabin point out through the window (the sun's way in, reversed).
      const dir = v3.normalize(v3.sub(w.centre, t));
      chaseSpec = { offset: v3.addScaled(w.centre, dir, distance), lookAt: t };
      mode = 'chase';
      return;
    }
    const out = v3.neg(w.inward);
    const side = v3.normalize(v3.cross(out, { x: 0, y: 1, z: 0 }));
    const dir = v3.normalize(v3.add(v3.scale(out, Math.cos(offsetDeg * DEG)), v3.scale(side, Math.sin(offsetDeg * DEG))));
    chaseSpec = { offset: v3.addScaled(w.centre, dir, distance), lookAt: v3.addScaled(w.centre, w.inward, 0.6) };
    mode = 'chase';
  };
  if (mode === 'chase') chase(params.get('window') ?? 'fwd-left', Number(params.get('distance') ?? 2.5), 0, params.get('target') ?? undefined);
  if (params.has('throttle')) app.testApi.api.setControls({ throttle: Number(params.get('throttle')) });

  // ---- navball into 'ui.navball' every frame (the HUD does this in the app)
  app.onFrame((s) => {
    placeCamera(s);
    const enc = app.gpu.device.createCommandEncoder({ label: 'lab.navball' });
    navball.render(enc, s);
    app.gpu.device.queue.submit([enc.finish()]);
  });

  // ---- 9 / 0 / minus -> cyclePage(0 / 1 / 2)
  const keys: string[] = [];
  const KEYMAP: Record<string, number> = { Digit9: 0, Digit0: 1, Minus: 2 };
  window.addEventListener('keydown', (e) => {
    const i = KEYMAP[e.code];
    if (i === undefined || e.repeat) return;
    e.preventDefault();
    keys.push(e.code);
    controls.cyclePage(i);
  });

  window.__cockpit = {
    scene: sceneName,
    startLog: () => startLog.slice(),
    look(yaw, pitch, fov) {
      look.yaw = yaw;
      look.pitch = pitch;
      if (fov) look.fov = fov;
      mode = 'cockpit';
    },
    aim(target, fov) {
      const t = targetPoint(model, target);
      if (!t) throw new Error(`no cockpit target "${target}"`);
      [look.yaw, look.pitch] = aimAt(t);
      if (fov) look.fov = fov;
      mode = 'cockpit';
      return [look.yaw, look.pitch];
    },
    chase,
    cockpit() {
      mode = 'cockpit';
    },
    stats: () => ({ ...feature!.stats(), displays: { ...feature!.displays!.stats, perDisplay: feature!.displays!.stats.perDisplay.slice() }, painted: feature!.displays!.painted.map((p) => ({ ...p })) }),
    resetDisplayStats: () => feature!.displays!.resetStats(),
    page: (i) => controls.page(i),
    setPage: (i, p) => controls.setPage(i, p),
    cyclePage: (i) => controls.cyclePage(i),
    async mfdPixels(layer, x, y, w, h) {
      const device = app.gpu.device;
      const tex = feature!.displays!.texture;
      const bpr = Math.ceil((w * 4) / 256) * 256;
      const buf = device.createBuffer({ size: bpr * h, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      const enc = device.createCommandEncoder();
      enc.copyTextureToBuffer({ texture: tex, origin: [x, y, layer] }, { buffer: buf, bytesPerRow: bpr }, [w, h, 1]);
      device.queue.submit([enc.finish()]);
      await buf.mapAsync(GPUMapMode.READ);
      const src = new Uint8Array(buf.getMappedRange());
      const out: number[] = [];
      for (let j = 0; j < h; j++) for (let i = 0; i < w * 4; i++) out.push(src[j * bpr + i]!);
      buf.unmap();
      buf.destroy();
      return out;
    },
    geometry: () => ({ triangles: { ...model.triangles }, controls: model.controls.length, labels: model.labels.length, windows: model.windows.length, floods: model.floods.length }),
    set(o) {
      if (o.g !== undefined) deco.g = o.g;
      if (o.throttle !== undefined) app.testApi.api.setControls({ throttle: o.throttle });
      if (o.lights !== undefined && o.lights !== app.snapshot().readouts.lightsOn) app.sim.commands.toggleLights();
    },
    keysSeen: () => keys.slice(),
    paintedText: () => painted.map((p) => (p ? { ...p, texts: p.texts.slice() } : null)),
    async occlusionCheck(count) {
      const device = app.gpu.device;
      const src = feature!.occlusion(cockpitId)!;
      const buf = device.createBuffer({ size: src.size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      const enc = device.createCommandEncoder();
      enc.copyBufferToBuffer(src, 0, buf, 0, src.size);
      device.queue.submit([enc.finish()]);
      await buf.mapAsync(GPUMapMode.READ);
      const words = new Uint32Array(buf.getMappedRange().slice(0));
      buf.unmap();
      buf.destroy();
      const sources = occlusionSources(model);
      const lod0 = model.mesh.vertexRanges.lod0!;
      let sum = 0;
      let max = 0;
      let n = 0;
      let aoSum = 0;
      const diffs: number[] = [];
      for (let k = 0; k < count; k++) {
        const i = lod0.start + Math.floor(((k + 0.5) / count) * lod0.count);
        const { p, n: nrm } = bakeVertex(model, i);
        const cpu = occlusionAt(model, model.bvh, sources, p, nrm, i);
        const gpu = unpackOcclusion(words, i, model.windows.length, model.displays.length, model.floods.length);
        const pairs: [number, number][] = [
          [cpu.ao, gpu.ao],
          [cpu.flood, gpu.flood],
          ...cpu.windows.map((x, j): [number, number] => [x, gpu.windows[j]!]),
          ...cpu.displays.map((x, j): [number, number] => [x, gpu.displays[j]!]),
          ...cpu.floods.map((x, j): [number, number] => [x, gpu.floods[j]!]),
        ];
        for (const [a, b] of pairs) {
          const d = Math.abs(a - b);
          diffs.push(d);
          sum += d;
          max = Math.max(max, d);
          n++;
        }
        aoSum += gpu.ao;
      }
      diffs.sort((x, y) => x - y);
      return { vertices: count, values: n, mean: sum / n, p995: diffs[Math.min(diffs.length - 1, Math.floor(diffs.length * 0.995))] ?? 0, max, flips: diffs.filter((d) => d > 0.5).length, meanAo: aoSum / count };
    },
    async occlusionDigest() {
      const device = app.gpu.device;
      const src = feature!.occlusion(cockpitId)!;
      const buf = device.createBuffer({ size: src.size, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
      const enc = device.createCommandEncoder();
      enc.copyBufferToBuffer(src, 0, buf, 0, src.size);
      device.queue.submit([enc.finish()]);
      await buf.mapAsync(GPUMapMode.READ);
      const bytes = new Uint8Array(buf.getMappedRange().slice(0));
      buf.unmap();
      buf.destroy();
      // FNV-1a over every byte of the stream.
      let h = 0x811c9dc5;
      let nonzero = 0;
      for (let i = 0; i < bytes.length; i++) {
        h = Math.imul(h ^ bytes[i]!, 0x01000193) >>> 0;
        if (bytes[i] !== 0) nonzero++;
      }
      return { bytes: bytes.length, fnv: h.toString(16).padStart(8, '0'), nonzero };
    },
    async atlasCheck() {
      const device = app.gpu.device;
      const held = feature!.labelAtlas(cockpitId);
      if (!held) throw new Error(`the cabin "${cockpitId}" has no label atlas yet`);
      const W = held.width;
      const H = held.height;
      // The atlas as the feature made it until cockpit-24: painted here, on the page's main thread, and copied whole.
      const t0 = performance.now();
      const canvas = paintLabelAtlas(model.labels);
      const paintMs = performance.now() - t0;
      const ref = device.createTexture({ label: 'lab.atlasCheck', format: held.format, size: [W, H], usage: GPUTextureUsage.COPY_DST | GPUTextureUsage.COPY_SRC | GPUTextureUsage.RENDER_ATTACHMENT });
      device.queue.copyExternalImageToTexture({ source: canvas }, { texture: ref }, [W, H]);
      const level0 = async (tex: GPUTexture): Promise<Uint8Array> => {
        const bpr = Math.ceil(W / 256) * 256;
        const buf = device.createBuffer({ size: bpr * H, usage: GPUBufferUsage.COPY_DST | GPUBufferUsage.MAP_READ });
        const enc = device.createCommandEncoder();
        enc.copyTextureToBuffer({ texture: tex, mipLevel: 0 }, { buffer: buf, bytesPerRow: bpr }, [W, H, 1]);
        device.queue.submit([enc.finish()]);
        await buf.mapAsync(GPUMapMode.READ);
        const rows = new Uint8Array(buf.getMappedRange());
        const out = new Uint8Array(W * H);
        for (let y = 0; y < H; y++) out.set(rows.subarray(y * bpr, y * bpr + W), y * W);
        buf.unmap();
        buf.destroy();
        return out;
      };
      const a = await level0(held);
      const b = await level0(ref);
      ref.destroy();
      let differing = 0;
      let maxDiff = 0;
      let firstAt: [number, number] | null = null;
      let inked = 0;
      for (let i = 0; i < a.length; i++) {
        if (a[i]! > 0) inked++;
        const d = Math.abs(a[i]! - b[i]!);
        if (d === 0) continue;
        differing++;
        maxDiff = Math.max(maxDiff, d);
        firstAt ??= [i % W, Math.floor(i / W)];
      }
      return { width: W, height: H, texels: a.length, inked, differing, maxDiff, firstAt, mainThreadPaintMs: paintMs };
    },
    setAblation(mask, families) {
      feature!.setAblation(mask, families ?? []);
    },
    setBallast(n) {
      ballast.iterations = n;
    },
    debug: () => ({ navballDefault: app.renderer.resources.isDefault('ui.navball'), mfdDefault: app.renderer.resources.isDefault('ui.mfd'), exposure: app.renderer.exposureInfo() }),
  };
  // The lab is ready when its cabin can be drawn (its buffers written and its occlusion baked, a step a frame),
  // or when that has failed, which the error list then says.
  while (feature.occlusion(cockpitId) === undefined && app.testApi.api.errors.length === 0) await app.testApi.api.waitFrames(1);
  await app.testApi.api.waitFrames(3);
  starting = false;
  app.testApi.markReady(app.testApi.api.errors.length === 0);
}

/** Named points of the cabin (part frame) for camera aiming and sun placement. */
function targetPoint(model: NonNullable<ReturnType<CockpitFeature['model']>>, name: string): Vec3 | null {
  if (name.startsWith('mfd')) return model.displays[Number(name.slice(3))]?.frame.o ?? null;
  if (name === 'fdai') return model.navball.frame.o;
  const ctl = (kind: string): Vec3 | null => model.controls.find((c) => c.kind === kind)?.pivot ?? null;
  if (name === 'switches') return ctl('toggle');
  if (name === 'annunciator') return model.controls.find((c) => c.kind === 'lamp' && c.key.startsWith('ann:'))?.pivot ?? null;
  if (name === 'hatch') return model.windows.find((w) => w.id === 'hatch-window')?.centre ?? null;
  if (name === 'windowL') return model.windows.find((w) => w.id === 'fwd-left')?.centre ?? null;
  if (name === 'sideL') return model.windows.find((w) => w.id === 'side-left')?.centre ?? null;
  if (name === 'sideR') return model.windows.find((w) => w.id === 'side-right')?.centre ?? null;
  if (name === 'horizonL' || name === 'horizonFL') {
    // Ten metres out through the left side (forward) window, level with it: the horizon when the vessel stands upright.
    const w = model.windows.find((x) => x.id === (name === 'horizonL' ? 'side-left' : 'fwd-left'));
    return w ? v3.addScaled(w.centre, v3.normalize({ x: -w.inward.x, y: 0, z: -w.inward.z }), 10) : null;
  }
  if (name === 'hatchDoor') {
    const w = model.windows.find((x) => x.id === 'hatch-window');
    return w ? v3.addScaled(w.centre, w.inward, 0.2) : null;
  }
  if (name === 'couches') return model.couches.find((c) => c.seat === 'plt')?.backCentre ?? null;
  return null;
}

boot().catch((err: unknown) => {
  window.__test?.errors.push(err instanceof Error ? err.message : String(err));
  window.__lab?.testApi.markReady(false);
  console.error(err);
});

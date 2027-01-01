/**
 * What a frame of the lite renderer knows before anything is drawn: where things stand, which body's air the eye is in, how much
 * light falls on what the camera looks at, and the exposure that follows. Nothing is measured from the picture: a phone's
 * graphics processor is not asked to read back, so the light is worked out here from the same definitions the sky is made of.
 */
import type { BodyDef, DefLibrary } from '@/core/contracts/defs';
import type { BodyPose, CameraState, FrameContext, LocalLight, LodObserver, VesselPose } from '@/core/contracts/render';
import type { SimSnapshot } from '@/core/contracts/sim';
import { mat3, mat4, v3, type Mat4, type Vec3 } from '@/core/math';
import { frameBodyIds } from '../core/frame/bodies';
import { RestTracker } from '../core/frame/rest';
import { buildBodyPoses, buildProjection, buildStandingPoses, buildVesselPoses, cameraBasis, lensShiftOf, nearestBody, planetshineAt, sunAt, sunVisibilityAt } from '../core/frame/math';
import { ADAPT_ROOM, evFor, exposureFromEv100, Eye, luxOn, shownAt, type EmitterHint } from '../shared/exposure';
import type { Outdoors } from '../shared/lamps';
import { Air } from './air';
import type { LiteView } from './meshes';
import { FRAME_FIELDS, LITE_LIGHTS } from './shaders';

type Field = (typeof FRAME_FIELDS)[number][0];
const OFFSET = {} as Record<Field, number>;
let floats = 0;
for (const [name, rows] of FRAME_FIELDS) {
  OFFSET[name] = floats;
  floats += rows * 4;
}
export const FRAME_FLOATS = floats;

/** Side of the shadow map where nothing else is asked for, texels. */
export const SHADOW_SIZE = 1024;
/** Bodies whose air and ground are considered in a frame. */
const FRAME_BODIES = 8;
/** Metres round an eye in a cabin that are the cabin. */
const CABIN_REACH = 3.5;
/** An eye that is somewhere else than it was by more than this has not walked there, m. */
const A_STEP = 2;
/** The shadow map of an eye in a room: so far before it and so wide that the walls between it and the Sun are in it, m. */
const ROOM_AHEAD = 6;
const ROOM_SHADOW = 20;
/**
 * That of somebody on their feet: their eyes are so high over what they stand on, wherever that is over the datum, and it reaches
 * no further over the ground before them, m, for in a wider one nobody has a shadow (people.ts). It begins behind their feet.
 */
const EYES_UP = 1.7;
const AFOOT_REACH = 85;
const BEFORE_FEET = 0.85;
/** The eye over somebody's shoulder is no further from theirs, m. */
const SHOULDER = 10;
/** Radius of a star's disc, px. */
export const STAR_PIXELS = 1.35;

const smooth = (a: number, b: number, x: number): number => {
  const t = Math.min(1, Math.max(0, (x - a) / (b - a)));
  return t * t * (3 - 2 * t);
};
const peak = (c: readonly number[]): number => Math.max(c[0]!, c[1]!, c[2]!);

export interface FrameLight {
  /** What the open is shown at. */
  exposure: number;
  ev100: number;
  /** Illuminance of the Sun before anything is in its way, lux. */
  sunLux: number;
  /** Body whose air the frame shows, its air, and the eye's height over it. */
  air: { def: BodyDef; pose: BodyPose; air: Air; height: number } | null;
  near: { def: BodyDef; pose: BodyPose; altitude: number } | null;
  /** What comes to a doorway or a window from outside. */
  out: Outdoors;
}

export class LiteFrames {
  readonly data = new Float32Array(FRAME_FLOATS);
  readonly light: FrameLight = { exposure: 0, ev100: 0, sunLux: 0, air: null, near: null, out: { around: [0, 0, 0], sun: [0, 0, 0], sunDir: { x: 0, y: 0, z: 1 } } };
  readonly view: LiteView = { forward: { x: 1, y: 0, z: 0 }, cone: 1, scale: 1000, shadow: null };
  readonly hints: EmitterHint[] = [];
  readonly eye = new Eye();
  /** The canvas's pixels to one of the display's: the panels' places are said in the display's. */
  canvasScale = 1;
  /** The lamps that light the scene at once, of the most there is room for. */
  lamps = LITE_LIGHTS;
  /** EV100 at which the room the eye is in shows as day, as the frame before has found it; null: it is in none. */
  room: number | null = null;
  /** The eye has come out of a room and is not used to the open yet. */
  private leaving = false;
  /** The last frame began another shot: what it found of the room the eye is in is for this one. */
  private fresh = false;
  private lampLux = 0;
  private previous: { snapshot: SimSnapshot; camera: CameraState; viewProj: Mat4; key: string; altitude: number } | null = null;
  private readonly airs = new Map<string, Air>();
  private ambient = { at: -Infinity, key: '', height: 0, mu: 0, up: [0, 0, 0] as readonly number[], horizon: [0, 0, 0] as readonly number[] };
  private readonly rest = new RestTracker();
  private index = 0;
  private time = 0;

  constructor(
    private readonly defs: DefLibrary,
    private readonly frameGroup: GPUBindGroup | null,
    private readonly shadowSize = SHADOW_SIZE,
  ) {}

  airOf(def: BodyDef): Air | null {
    if (!def.render.atmosphere) return null;
    let air = this.airs.get(def.id);
    if (!air) this.airs.set(def.id, (air = new Air(def.render.atmosphere, def.radius)));
    return air;
  }

  begin(snapshot: SimSnapshot, camera: CameraState, observers: LodObserver[], realDt: number, renderSize: [number, number], displaySize: [number, number], animate: boolean, override: number | null = null): FrameContext {
    const before = this.previous ?? { snapshot, camera };
    this.index++;
    if (animate) this.time += realDt;
    const projection = buildProjection(camera.fovY, renderSize[0], renderSize[1], [0, 0], lensShiftOf(camera));
    const view = mat4.viewRotation(camera.qViewToRoot);
    const viewProj = mat4.mul(projection.proj, view);
    const all = buildBodyPoses(snapshot, before.snapshot, camera, before.camera, this.defs);
    const byId = new Map(all.map((b) => [b.id, b]));
    const ids = frameBodyIds(snapshot, this.defs, camera.positionRoot, FRAME_BODIES);
    const vessels = buildVesselPoses(snapshot, before.snapshot, camera, before.camera);
    const resting = this.rest.update(snapshot);
    for (const v of vessels) v.atRest = resting.has(v.id);
    const standing = buildStandingPoses(snapshot, before.snapshot, camera, before.camera, this.rest, resting);
    const vesselById = new Map<string, VesselPose>([...vessels, ...standing].map((v) => [v.id, v]));
    const sun = sunAt(camera.positionRoot, snapshot, this.defs);
    const near = nearestBody(camera.positionRoot, snapshot, this.defs);
    const key = `${camera.mode}|${camera.focusBodyId}|${near?.def.id}`;
    const altitude = Math.max(near?.altitude ?? 1e9, 1);
    // (Who walks through a door is inside from one frame to the next, and their eye takes its time.)
    const other = camera.kind !== before.camera.kind || camera.insideVesselId !== before.camera.insideVesselId;
    const shot = !this.previous || this.previous.key !== key || Math.abs(Math.log(altitude / this.previous.altitude)) > 1.5 || (other && v3.dist(camera.positionRoot, before.camera.positionRoot) > A_STEP);
    const cut = shot || this.fresh;
    this.fresh = shot;
    this.meter(snapshot, camera, sun, byId, near, vesselById.get(camera.insideVesselId ?? camera.focusVesselId ?? ''), realDt, cut, override);
    const frame: FrameContext = {
      frameIndex: this.index,
      realTime: this.time,
      realDt,
      snapshot,
      prevSnapshot: before.snapshot,
      camera,
      prevCamera: before.camera,
      renderSize,
      displaySize,
      view,
      proj: projection.proj,
      projUnjittered: projection.projUnjittered,
      prevViewProj: this.previous?.viewProj ?? viewProj,
      prevEyeOffset: v3.sub(before.camera.positionRoot, camera.positionRoot),
      jitterPx: [0, 0],
      bodies: ids.map((id) => byId.get(id)!).filter((b) => b !== undefined),
      vessels,
      bodyPose: (id) => {
        const p = byId.get(id);
        if (!p) throw new Error(`lite renderer: the snapshot has no body "${id}"`);
        return p;
      },
      vesselPose: (id) => vesselById.get(id),
      sun,
      sunShare: snapshot.starId ? sunVisibilityAt(camera.positionRoot, snapshot, this.defs, sun) : 1,
      exposure: this.light.exposure,
      ev100: this.light.ev100,
      cabinExposure: this.light.exposure,
      cabinEv100: this.light.ev100,
      qualityScale: 1,
      observers,
      lights: [],
      frameBindGroup: this.frameGroup!,
      animate,
    };
    this.previous = { snapshot, camera, viewProj, key, altitude };
    this.hints.length = 0;
    this.write(frame, viewProj);
    return frame;
  }

  /** The light on what the camera looks at, the exposure for it, and the frame's constants that hang on them. */
  private meter(snapshot: SimSnapshot, camera: CameraState, sun: ReturnType<typeof sunAt>, poses: ReadonlyMap<string, BodyPose>, near: ReturnType<typeof nearestBody>, subject: VesselPose | undefined, dt: number, cut: boolean, override: number | null): void {
    const F = this.data;
    const L = this.light;
    const eye = camera.positionRoot;
    const at = subject ? v3.add(eye, subject.originRelCam) : eye;
    L.near = near ? { def: near.def, pose: poses.get(near.body.id)!, altitude: near.altitude } : null;
    // The air of a frame is that of the body that fills most of the sky: from the Moon the Earth's rim still glows.
    L.air = null;
    let widest = 0;
    for (const b of snapshot.bodies) {
      const def = this.defs.bodies[b.id];
      if (!def?.render.atmosphere) continue;
      const pose = poses.get(b.id)!;
      const wide = def.radius / Math.max(v3.len(pose.centerRelCam), def.radius);
      if (wide <= widest || wide < 2e-4) continue;
      widest = wide;
      L.air = { def, pose, air: this.airOf(def)!, height: Math.max(v3.len(pose.centerRelCam) - def.radius, 1) };
    }
    const vertical = near ? v3.normalize(v3.sub(at, near.body.rRoot)) : { x: 0, y: 0, z: 1 };
    const height = near ? Math.max(v3.dist(at, near.body.rRoot) - near.def.radius, 1) : 1e9;
    const mu = v3.dot(vertical, sun.dirRoot);
    const inAir = near !== null && L.air?.def === near.def ? L.air.air : null;
    const seen = snapshot.starId ? sunVisibilityAt(at, snapshot, this.defs, sun) : 1;
    const through = inAir ? inAir.sunlight(height, mu) : ([1, 1, 1] as const);
    const lit = [0, 1, 2].map((i) => through[i]! * seen * sun.color[i]!);
    if (inAir) {
      const a = this.ambient;
      // (Twenty milliseconds of a phone's page for a whole new sky: only when the light has changed.)
      if (a.key !== near!.def.id || Math.abs(a.mu - mu) > 0.004 || Math.abs(Math.log(height / a.height)) > 0.08) this.ambient = { at: this.time, key: near!.def.id, height, mu, ...inAir.ambient(height, mu) };
    } else this.ambient = { at: -Infinity, key: '', height: 1, mu: 0, up: [0, 0, 0], horizon: [0, 0, 0] };
    const { up, horizon } = this.ambient;
    const E = (L.sunLux = sun.illuminance);
    // What the ground under it throws back, less the farther it is.
    const tone = near?.def.render.meanColor ?? [0.2, 0.2, 0.2];
    const share = near ? (near.def.radius / (near.def.radius + height)) ** 2 : 0;
    const ground = [0, 1, 2].map((i) => (tone[i]! * (up[i]! * Math.PI + lit[i]! * Math.max(mu, 0)) * share) / Math.PI);
    const shine = planetshineAt(at, near && height < near.def.radius * 0.2 ? near.def.id : null, snapshot, this.defs).reduce((sum, s) => sum + peak(s.illuminance), 0);
    const fill = shine / (4 * Math.PI) + (camera.fillLight * E) / Math.PI;

    const lux = luxOn({ sun: { lux: E, share: lit, height: mu }, altitude: height, sky: up, ground, fill, lamps: this.lampLux, inView: this.sunlitInView(camera, sun, poses, E) });
    const open = evFor(lux, this.hints);
    const indoors = this.room !== null;
    this.leaving = indoors || (this.leaving && shownAt(this.eye.ev, this.eye.target) !== this.eye.ev);
    this.eye.see(this.room ?? open, camera, dt, cut, override, this.leaving ? ADAPT_ROOM : null);
    L.ev100 = this.leaving && override === null ? shownAt(this.eye.ev, indoors ? open : this.eye.target) : this.eye.ev;
    const e = (L.exposure = exposureFromEv100(L.ev100));
    const around = [0, 1, 2].map((i) => ((horizon[i]! + ground[i]!) / 2) * E + fill) as [number, number, number];
    L.out = { around, sun: [lit[0]! * E, lit[1]! * E, lit[2]! * E], sunDir: sun.dirRoot };

    const put = (name: Field, x: number, y: number, z: number, w: number): void => void F.set([x, y, z, w], OFFSET[name]);
    const colour = (name: Field, c: readonly number[], k: number, w: number): void => put(name, c[0]! * k, c[1]! * k, c[2]! * k, w);
    const shown = L.air ?? (L.near ? { def: L.near.def, pose: L.near.pose, height: Math.max(L.near.altitude, 1), air: null } : null);
    const zen = shown ? v3.normalize(v3.scale(shown.pose.centerRelCam, -1)) : { x: 0, y: 0, z: 1 };
    put('zen', zen.x, zen.y, zen.z, L.air ? 1 : 0);
    put('vert', vertical.x, vertical.y, vertical.z, smooth(1.5e4, 5e4, L.near?.altitude ?? 1e9));
    put('sun', sun.dirRoot.x, sun.dirRoot.y, sun.dirRoot.z, E * e);
    colour('sunLit', lit, (E * e) / Math.PI, (E * e) / Math.PI);
    colour('ambUp', up, E * e, fill * e);
    colour('ambHor', horizon, E * e, sun.angularRadius);
    colour('ambDown', ground, E * e, 0);
    const a = L.air?.def.render.atmosphere;
    if (a) {
      colour('rayleigh', a.rayleighScattering, 1, a.rayleighScaleHeight);
      put('mie', a.mieScattering, a.mieScattering + a.mieAbsorption, a.mieScaleHeight, a.miePhaseG);
      colour('ozone', a.absorberAbsorption, 1, a.topAltitude);
    }
    const clouds = L.air?.def.render.clouds;
    put('layer', a?.absorberCenterAltitude ?? 0, a?.absorberHalfWidth ?? 1, clouds ? 0.5 * (clouds.bottomAltitude + clouds.topAltitude) : 0, this.time * 2e-5);
    if (shown) {
      const m = mat3.fromQuat(shown.pose.qFixedToRoot);
      const p = shown.pose.cameraFixed;
      put('body0', m[0]!, m[3]!, m[6]!, p.x);
      put('body1', m[1]!, m[4]!, m[7]!, p.y);
      put('body2', m[2]!, m[5]!, m[8]!, p.z);
    }
    F[OFFSET.upv + 3] = shown?.height ?? 1;
    F[OFFSET.fwd + 3] = shown?.def.radius ?? 1;
  }

  /** The light on the part of the bodies that is in the picture, lux: nine looks into it. */
  private sunlitInView(camera: CameraState, sun: ReturnType<typeof sunAt>, poses: ReadonlyMap<string, BodyPose>, E: number): number {
    const { right, up, forward } = cameraBasis(camera);
    const tan = Math.tan(camera.fovY / 2) * 0.7;
    let sum = 0;
    for (let i = -1; i <= 1; i++) {
      for (let j = -1; j <= 1; j++) {
        const dir = v3.normalize(v3.addScaled(v3.addScaled(forward, right, i * tan), up, j * tan));
        let best = Infinity;
        let light = 0;
        for (const p of poses.values()) {
          const def = this.defs.bodies[p.id];
          if (!def || p.id === sun.bodyId || p.cameraAltitude < 2e4) continue;
          const b = v3.dot(p.centerRelCam, dir);
          const c = v3.lenSq(p.centerRelCam) - def.radius * def.radius;
          const disc = b * b - c;
          if (b <= 0 || disc <= 0) continue;
          const t = b - Math.sqrt(disc);
          if (t >= best) continue;
          best = t;
          light = Math.max(0, v3.dot(v3.sub(v3.scale(dir, t), p.centerRelCam), sun.dirRoot) / def.radius) * E * Math.min(1, peak(def.render.meanColor) * 3);
        }
        sum += light;
      }
    }
    return sum / 5;
  }

  private write(frame: FrameContext, viewProj: Mat4): void {
    const F = this.data;
    const { camera } = frame;
    const { right, up, forward } = cameraBasis(camera);
    const [w, h] = frame.renderSize;
    const tan = Math.tan(camera.fovY / 2);
    const [sx, sy] = lensShiftOf(camera);
    const r = v3.scale(right, (tan * w) / h);
    const u = v3.scale(up, tan);
    const f = v3.addScaled(v3.addScaled(forward, r, -sx), u, -sy);
    F.set(viewProj, OFFSET.viewProj);
    F.set([r.x, r.y, r.z, this.time % 1000], OFFSET.right);
    F.set([u.x, u.y, u.z], OFFSET.upv);
    F.set([f.x, f.y, f.z], OFFSET.fwd);
    F.set([w, h, 1 / w, 1 / h], OFFSET.px);
    F.set([this.canvasScale, frame.camera.kind === 'interior' && this.room === null ? CABIN_REACH : 0, frame.sunShare], OFFSET.page);
    const pixel = (2 * tan) / h;
    F.set([frame.exposure, frame.exposure / (pixel * pixel * 0.9 * STAR_PIXELS * STAR_PIXELS), 0, 0.055], OFFSET.misc);
    this.view.forward = forward;
    this.view.cone = Math.hypot((tan * w) / h, tan) * 1.05 + Math.hypot(sx, sy) * tan;
    this.view.scale = h / (2 * tan);
    this.shadow(frame);
  }

  /** The one shadow map: round the craft or the ground the camera looks at, its texels at rest in the world. */
  private shadow(frame: FrameContext): void {
    const { camera } = frame;
    const near = this.light.near;
    const forward = this.view.forward;
    let centre = v3.scale(forward, 60);
    let radius = 60;
    const id = camera.insideVesselId ?? camera.focusVesselId;
    const vessel = id ? frame.snapshot.vessels.find((v) => v.id === id) : undefined;
    const pose = id ? frame.vesselPose(id) : undefined;
    if (this.room !== null) {
      centre = v3.scale(forward, ROOM_AHEAD);
      radius = ROOM_SHADOW;
    } else if (camera.kind === 'interior') {
      centre = v3.scale(forward, 2);
      radius = 8;
    } else if (vessel && pose) {
      centre = pose.originRelCam;
      radius = Math.min(Math.max(vessel.boundingRadius * 1.15, 6), 400);
      // On a pad what stands round the craft and the ground its shadow falls on are in the picture as well.
      if (near && near.altitude < 5000) radius = Math.max(radius * 1.6, Math.min(v3.len(centre) * 0.9, 220));
    } else if (near) {
      const below = v3.normalize(near.pose.centerRelCam);
      const down = v3.dot(forward, below);
      const { viewer } = frame.snapshot;
      const afoot = viewer !== undefined && viewer.person !== null && viewer.person.mode !== 'float' && v3.dist(viewer.eyeRoot.p, camera.positionRoot) < SHOULDER;
      const [height, far] = afoot ? [EYES_UP, AFOOT_REACH] : [Math.max(near.altitude, 2), 1500];
      const reach = Math.min(down > 0.02 ? height / down : far, far);
      radius = Math.min(Math.max(reach * 0.7, 20), 500);
      centre = afoot ? v3.scale(v3.reject(forward, below), Math.min(reach, radius * BEFORE_FEET)) : v3.scale(forward, reach);
    }
    const S = frame.sun.dirRoot;
    const X = v3.normalize(v3.cross(S, Math.abs(S.z) > 0.9 ? { x: 1, y: 0, z: 0 } : { x: 0, y: 0, z: 1 }));
    const Y = v3.cross(S, X);
    const step = (2 * radius) / this.shadowSize;
    // The map moves by whole texels against the body the eye is at: neither the eye nor the body's own way makes it swim.
    const fixed = near ? v3.scale(near.pose.centerRelCam, -1) : { x: 0, y: 0, z: 0 };
    const snap = (axis: Vec3): number => {
      const e = v3.dot(fixed, axis);
      return Math.round((v3.dot(centre, axis) + e) / step) * step - e;
    };
    const cx = snap(X);
    const cy = snap(Y);
    const cz = v3.dot(centre, S);
    const D = radius * 4;
    this.data.set(
      [X.x / radius, Y.x / radius, -S.x / D, 0, X.y / radius, Y.y / radius, -S.y / D, 0, X.z / radius, Y.z / radius, -S.z / D, 0, -cx / radius, -cy / radius, 0.5 + cz / D, 1],
      OFFSET.shadowVP,
    );
    this.view.shadow = { centre, radius: radius * 1.42 };
  }

  /** The lights the craft and the sites switched on, the strongest at the eye first. */
  lights(frame: FrameContext): void {
    const F = this.data;
    const e = frame.exposure;
    const bright = (l: LocalLight): number => peak(l.intensity) / (v3.lenSq(l.posRelCam) + l.range * l.range * 0.02 + 1);
    const chosen = [...frame.lights].filter((l) => v3.len(l.posRelCam) - l.range < 6000).sort((a, b) => bright(b) - bright(a)).slice(0, this.lamps);
    chosen.forEach((l, i) => {
      const o = OFFSET.lights + i * 12;
      const p = l.posRelCam;
      F.set([p.x, p.y, p.z, Math.max(l.range, 0.1)], o);
      F.set([l.intensity[0] * e, l.intensity[1] * e, l.intensity[2] * e, Math.max((l.radius ?? 0) ** 2, 1e-3)], o + 4);
      const d = l.kind === 'capsule' ? (l.endRelCam ?? p) : (l.dirRelCam ?? { x: 0, y: 0, z: 1 });
      F.set([d.x, d.y, d.z, l.kind === 'capsule' ? 2 : l.kind === 'spot' ? Math.cos((l.cone ?? [0, Math.PI / 4])[1]) : -2], o + 8);
    });
    F[OFFSET.misc + 2] = chosen.length;
    // What they throw on the subject counts for the next frame's exposure.
    const id = frame.camera.insideVesselId ?? frame.camera.focusVesselId;
    const subject = id ? frame.vesselPose(id)?.originRelCam : undefined;
    const at = subject ?? v3.scale(this.view.forward, 30);
    // (From afar a lit craft is a small part of a dark picture: the eye opens for the rest.)
    const size = frame.snapshot.vessels.find((v) => v.id === id)?.boundingRadius ?? 1;
    const share = subject ? Math.min(1, (3 * size) / (Math.max(v3.len(subject), 1) * Math.tan(frame.camera.fovY / 2))) ** 2 : 1;
    this.lampLux = frame.camera.kind === 'interior' ? 0 : share * chosen.reduce((sum, l) => sum + peak(l.intensity) / Math.max(v3.dist(l.posRelCam, at) ** 2, 100), 0);
  }
}

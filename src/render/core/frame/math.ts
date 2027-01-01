/**
 * Float64 frame mathematics of the render core: TAA jitter, camera-relative poses, the star as seen from
 * the camera, eclipse geometry and planetshine. Pure functions (no GPU, no DOM): unit-tested in vitest.
 */
import type { PlanShine } from '../shadows/cascadeMath';
import type { AtmosphereRenderDef, BodyDef, DefLibrary } from '@/core/contracts/defs';
import type { BodyPose, CameraState, VesselPose } from '@/core/contracts/render';
import { NEAR_PLANE } from '@/core/contracts/render';
import type { BodySnapshot, SimSnapshot } from '@/core/contracts/sim';
import { clamp, mat4, quat, smoothstep, v3, type Mat4, type Vec3, type Vec3Tuple } from '@/core/math';
import { MAX_BODIES, SHINE_RECEIVERS } from './limits';
import { focusSystem } from './bodies';
import type { RestTracker } from './rest';

/** Radical inverse of `index` (1-based) in `base`. */
export function halton(index: number, base: number): number {
  let f = 1;
  let r = 0;
  let i = index;
  while (i > 0) {
    f /= base;
    r += f * (i % base);
    i = Math.floor(i / base);
  }
  return r;
}

/** Halton(2, 3) sub-pixel jitter in [-0.5, 0.5) render pixels (x right, y down) for a sequence of `length` samples. */
export function taaJitter(frameIndex: number, length = 8): [number, number] {
  const i = (((frameIndex % length) + length) % length) + 1;
  return [halton(i, 2) - 0.5, halton(i, 3) - 0.5];
}

/** Sequence length for a given internal resolution scale: 8 at native, more when upscaling (8 / scale^2, capped). */
export function jitterSequenceLength(renderScale: number): number {
  return Math.min(32, Math.max(8, Math.round(8 / (renderScale * renderScale))));
}

export interface Projection {
  proj: Mat4;
  projUnjittered: Mat4;
  /** Jitter in NDC units as contained in `proj`. */
  jitterNdc: [number, number];
  /** The lens shift in NDC units as contained in `proj` and `projUnjittered` (lensShiftOf). */
  lensShift: [number, number];
  tanHalfFovX: number;
  tanHalfFovY: number;
}

/**
 * The lens shift of a camera (CameraState.lensShift) in NDC units: the point of the frame
 * the view axis passes through, as a fraction of the half viewport from the centre (x right, y up). [0, 0]
 * when the camera states none or a component that is not a finite number; each component is held within
 * -1..1 (the view axis stays inside the frame).
 */
export function lensShiftOf(camera: { lensShift?: readonly [number, number] }): [number, number] {
  const s = camera.lensShift;
  if (!s || !Number.isFinite(s[0]) || !Number.isFinite(s[1])) return [0, 0];
  return [Math.min(1, Math.max(-1, s[0])), Math.min(1, Math.max(-1, s[1]))];
}

/**
 * The four side planes of the view frustum as tangents about the view axis: a point at view-space (x, y) and
 * distance `depth` along the axis is inside when -left * depth <= x <= right * depth and -bottom * depth <= y
 * <= top * depth. Without a lens shift the frustum is symmetric (left = right = tanX, bottom = top = tanY);
 * a shift moves the axis off the centre of the frame, so the sides differ. Every culling test against the
 * camera's frustum uses these.
 */
export function frustumTangents(tanX: number, tanY: number, lensShift: readonly [number, number]): { left: number; right: number; bottom: number; top: number } {
  return { left: tanX * (1 + lensShift[0]), right: tanX * (1 - lensShift[0]), bottom: tanY * (1 + lensShift[1]), top: tanY * (1 - lensShift[1]) };
}

/**
 * THE projection (reversed-Z, infinite far, near = NEAR_PLANE) and its jittered copy. The jitter is added to
 * clip xy (clip.xy += jitterNdc * clip.w), so the depth mapping is untouched. A lens shift (lensShiftOf) is
 * added the same way, to both matrices: the whole picture moves by that fraction of the half viewport, the
 * view axis, the field of view and the depth mapping stay as they are (a shift lens, not a turned camera).
 */
export function buildProjection(fovY: number, width: number, height: number, jitterPx: readonly [number, number], lensShift: readonly [number, number] = [0, 0]): Projection {
  const aspect = width / height;
  const projUnjittered = mat4.perspectiveReversedZInfinite(fovY, aspect, NEAR_PLANE);
  const [sx, sy] = lensShift;
  // clip.w = -z_view, so adding s * w means subtracting s from the z column. Without a shift the matrix is
  // left as it was built, to the bit.
  if (sx !== 0) projUnjittered[8] = -sx;
  if (sy !== 0) projUnjittered[9] = -sy;
  const proj = new Float64Array(projUnjittered);
  const jx = (2 * jitterPx[0]) / width;
  const jy = (-2 * jitterPx[1]) / height;
  proj[8] = -jx - sx;
  proj[9] = -jy - sy;
  const tanY = Math.tan(fovY / 2);
  return { proj, projUnjittered, jitterNdc: [jx, jy], lensShift: [sx, sy], tanHalfFovX: tanY * aspect, tanHalfFovY: tanY };
}

export function cameraBasis(camera: CameraState): { right: Vec3; up: Vec3; forward: Vec3 } {
  return {
    right: quat.rotate(camera.qViewToRoot, { x: 1, y: 0, z: 0 }),
    up: quat.rotate(camera.qViewToRoot, { x: 0, y: 1, z: 0 }),
    forward: quat.rotate(camera.qViewToRoot, { x: 0, y: 0, z: -1 }),
  };
}

/**
 * Camera-relative body poses in float64, one for EVERY body of the snapshot in the snapshot's order (what
 * `FrameContext.bodyPose` serves; the frame's own bodies are the ones `frameBodyIds` of frame/bodies.ts
 * names). `prev*` values are relative to the PREVIOUS camera eye, so motion vectors are exact under body
 * rotation and orbital motion.
 */
export function buildBodyPoses(snapshot: SimSnapshot, prevSnapshot: SimSnapshot, camera: CameraState, prevCamera: CameraState, defs: DefLibrary): BodyPose[] {
  const prevById = new Map(prevSnapshot.bodies.map((b) => [b.id, b]));
  return snapshot.bodies.map((b) => {
    const p = prevById.get(b.id) ?? b;
    const rel = v3.sub(camera.positionRoot, b.rRoot);
    const cameraFixed = quat.rotateInv(b.qFixedToRoot, rel);
    const radius = defs.bodies[b.id]?.radius ?? 0;
    return {
      id: b.id,
      centerRelCam: v3.sub(b.rRoot, camera.positionRoot),
      qFixedToRoot: b.qFixedToRoot,
      prevCenterRelCam: v3.sub(p.rRoot, prevCamera.positionRoot),
      prevQFixedToRoot: p.qFixedToRoot,
      cameraFixed,
      cameraAltitude: v3.len(cameraFixed) - radius,
      sunDir: b.sunDir,
    };
  });
}

export function buildVesselPoses(snapshot: SimSnapshot, prevSnapshot: SimSnapshot, camera: CameraState, prevCamera: CameraState): VesselPose[] {
  const prevById = new Map(prevSnapshot.vessels.map((v) => [v.id, v]));
  return snapshot.vessels.map((v) => {
    const p = prevById.get(v.id);
    const originRelCam = v3.sub(v.rRoot, camera.positionRoot);
    return {
      id: v.id,
      originRelCam,
      q: v.q,
      // A vessel that did not exist last frame (staging) is treated as static relative to the camera.
      prevOriginRelCam: p ? v3.sub(p.rRoot, prevCamera.positionRoot) : originRelCam,
      prevQ: p ? p.q : v.q,
    };
  });
}

/**
 * Where the things that stand about are. In the picture before, each was where it was on its body, and the body where it was then:
 * so what stands on the ground moves with the ground to the last bit. `rest` has seen the snapshot.
 */
export function buildStandingPoses(snapshot: SimSnapshot, prevSnapshot: SimSnapshot, camera: CameraState, prevCamera: CameraState, rest: RestTracker, resting: ReadonlySet<string>): VesselPose[] {
  return (snapshot.standing ?? []).map(({ craft, body, poseRoot }) => {
    const originRelCam = v3.sub(poseRoot.p, camera.positionRoot);
    const was = rest.before(craft);
    const then = prevSnapshot.bodies.find((b) => b.id === body);
    const now = snapshot.bodies.find((b) => b.id === body);
    const pose: VesselPose = { id: craft, originRelCam, q: poseRoot.q, prevOriginRelCam: originRelCam, prevQ: poseRoot.q, atRest: resting.has(craft), moved: rest.moved(craft) };
    if (!then || !now) return pose;
    // (One that was not there stood where it stands.)
    const r = was?.bodyId === body ? was!.r : quat.rotateInv(now.qFixedToRoot, v3.sub(poseRoot.p, now.rRoot));
    const q = was?.bodyId === body ? was!.q : quat.mul(quat.conj(now.qFixedToRoot), poseRoot.q);
    pose.prevOriginRelCam = v3.sub(v3.add(then.rRoot, quat.rotate(then.qFixedToRoot, r)), prevCamera.positionRoot);
    pose.prevQ = quat.mul(then.qFixedToRoot, q);
    return pose;
  });
}

export interface SunInfo {
  dirRoot: Vec3;
  illuminance: number;
  color: Vec3Tuple;
  angularRadius: number;
  bodyId: string;
  distance: number;
}

/** The star as seen from a point (ROOT frame): direction, unoccluded illuminance from BodyDef.emission, angular radius. */
export function sunAt(point: Vec3, snapshot: SimSnapshot, defs: DefLibrary): SunInfo {
  const star = snapshot.bodies.find((b) => b.id === snapshot.starId);
  const def = star ? defs.bodies[star.id] : undefined;
  if (!star || !def?.emission) {
    return { dirRoot: { x: 1, y: 0, z: 0 }, illuminance: 0, color: [1, 1, 1], angularRadius: 0.00465, bodyId: snapshot.starId, distance: 1.496e11 };
  }
  const to = v3.sub(star.rRoot, point);
  const d = v3.len(to);
  const e = def.emission;
  return {
    dirRoot: v3.scale(to, 1 / d),
    illuminance: e.illuminance * (e.refDistance / d) ** 2,
    color: e.color,
    angularRadius: Math.asin(Math.min(1, e.radius / d)),
    bodyId: star.id,
    distance: d,
  };
}

/**
 * Visible fraction of a disc of angular radius `rs` whose centre is `d` radians from the centre of an
 * occluding disc of angular radius `ro` (exact lens area; total, annular and penumbral cases). Mirrors the
 * WGSL `discVisibleFraction` of the eclipse chunk.
 */
export function discVisibleFraction(rs: number, ro: number, d: number): number {
  if (d >= rs + ro) return 1;
  if (d <= ro - rs) return 0;
  if (d <= rs - ro) return 1 - (ro * ro) / (rs * rs);
  if (ro > 40 * rs) {
    const x = Math.max(-1, Math.min(1, (d - ro) / rs));
    return 1 - (Math.acos(x) - x * Math.sqrt(Math.max(0, 1 - x * x))) / Math.PI;
  }
  const a1 = Math.acos(Math.max(-1, Math.min(1, (d * d + rs * rs - ro * ro) / (2 * d * rs))));
  const a2 = Math.acos(Math.max(-1, Math.min(1, (d * d + ro * ro - rs * rs) / (2 * d * ro))));
  const k = Math.max(0, (-d + rs + ro) * (d + rs - ro) * (d - rs + ro) * (d + rs + ro));
  const lens = rs * rs * a1 + ro * ro * a2 - 0.5 * Math.sqrt(k);
  return Math.max(0, Math.min(1, 1 - lens / (Math.PI * rs * rs)));
}

/**
 * Fraction of the solar disc visible from a ROOT-frame point against every non-star body of the focus system
 * (frame/bodies.ts: the bodies a frame can hold, as the WGSL `sunVisibility` walks the frame's bodies; a
 * planet of another system crossing the star's direction is no eclipse here).
 */
export function sunVisibilityAt(point: Vec3, snapshot: SimSnapshot, defs: DefLibrary, sun: SunInfo = sunAt(point, snapshot, defs)): number {
  const system = focusSystem(snapshot, defs);
  let vis = 1;
  for (const b of snapshot.bodies) {
    if (b.id === snapshot.starId || !system.has(b.id)) continue;
    const def = defs.bodies[b.id];
    if (!def) continue;
    if (def.shape) {
      vis *= shapedOccluderVisible(def, b, point, sun.dirRoot, sun.angularRadius);
      continue;
    }
    const to = v3.sub(b.rRoot, point);
    const dist = v3.len(to);
    const ro = Math.asin(Math.min(1, def.radius / Math.max(dist, 1e-3)));
    const sep = v3.angle(to, sun.dirRoot);
    vis *= discVisibleFraction(sun.angularRadius, ro, sep);
  }
  // The rings of the focus system's bodies; nothing is multiplied where no body has them.
  for (const b of snapshot.bodies) {
    if (!system.has(b.id)) continue;
    const def = defs.bodies[b.id];
    if (def?.rings?.length && def.render.rings) vis *= ringTransmittanceOf(def, b, point, sun.dirRoot);
  }
  return vis;
}

/**
 * Share of the sunlight that one body's rings pass to a ROOT-frame point (the WGSL twin is
 * `ringSunTransmittance` of the deferred lighting): the sun ray from the point crosses the ring plane (the body's
 * equatorial plane) once at most; there the normal optical depth of `RingRenderDef.opticalDepth` (linear between its
 * entries, no penumbra) gives exp(-tau x scale / |cos|), cos the sun's elevation over the plane.
 */
export function ringTransmittanceOf(def: BodyDef, body: BodySnapshot, point: Vec3, sunDir: Vec3): number {
  const ring = def.rings?.[0];
  const table = def.render.rings?.opticalDepth;
  if (!ring || !table) return 1;
  const n = quat.rotate(body.qFixedToRoot, { x: 0, y: 0, z: 1 });
  const s = v3.dot(sunDir, n);
  if (Math.abs(s) < 1e-4) return 1;
  const toPlane = v3.dot(v3.sub(body.rRoot, point), n) / s;
  if (toPlane <= 0) return 1;
  const r = v3.len(v3.sub(v3.addScaled(point, sunDir, toPlane), body.rRoot));
  const x = ((r - ring.innerRadius) / (ring.outerRadius - ring.innerRadius)) * table.length - 0.5;
  if (x < -0.5 || x > table.length - 0.5) return 1;
  const i = Math.max(0, Math.min(table.length - 2, Math.floor(x)));
  const f = Math.max(0, Math.min(1, x - i));
  const tau = table[i]! * (1 - f) + table[i + 1]! * f;
  return Math.exp((-tau * ring.opticalDepthScale) / Math.abs(s));
}

/**
 * A ROOT-axes vector into the SPHERE SPACE of a body with a shape (the WGSL twin is
 * `bodyToSphere` of the frame chunk): scaled by R / a across the spin axis and by R / c along it, so that the
 * ellipsoid of `BodyDef.shape` is the sphere of `BodyDef.radius`. The vector itself for a body without a shape.
 */
export function bodyToSphere(def: BodyDef, body: Pick<BodySnapshot, 'qFixedToRoot'>, v: Vec3): Vec3 {
  const s = def.shape;
  if (!s) return v;
  const z = quat.rotate(body.qFixedToRoot, { x: 0, y: 0, z: 1 });
  const along = v3.dot(v, z);
  return v3.add(v3.scale(v3.sub(v, v3.scale(z, along)), def.radius / s.equatorialRadius), v3.scale(z, (along * def.radius) / s.polarRadius));
}

/** Visible fraction of a source disc (radius rs, unit direction l) behind a body with a shape: the lens-area test in its sphere space. */
function shapedOccluderVisible(def: BodyDef, body: BodySnapshot, point: Vec3, l: Vec3, rs: number): number {
  const to = bodyToSphere(def, body, v3.sub(body.rRoot, point));
  const dist = v3.len(to);
  const ro = Math.asin(Math.min(1, def.radius / Math.max(dist, 1e-3)));
  return discVisibleFraction(rs, ro, v3.angle(to, bodyToSphere(def, body, l)));
}

/**
 * Transmittance per channel (linear sRGB) of the atmospheres of the snapshot's bodies along the ray from a
 * ROOT-frame point in the unit direction `dir` to infinity (the sun seen through the
 * limb's air): Rayleigh, Mie (scattering + absorption) and the ozone tent of each body's
 * `render.atmosphere`, integrated numerically through its shell with samples crowded towards the ray's closest
 * approach (where a grazing ray meets the dense air). A ray that meets a body's reference sphere gives 0.
 * The GPU's transmittance tables hold the same model; this is the CPU twin for the camera's own position.
 */
export function atmosphereTransmittanceAlong(point: Vec3, dir: Vec3, snapshot: SimSnapshot, defs: DefLibrary): [number, number, number] {
  const tau: [number, number, number] = [0, 0, 0];
  for (const b of snapshot.bodies) {
    const def = defs.bodies[b.id];
    const atm = def?.render.atmosphere;
    if (!def || !atm) continue;
    const R = def.radius;
    const top = R + atm.topAltitude;
    // A body with a shape in its sphere space: the ray's point and direction scaled, its length
    // parameter t still metres of the real ray (aa = |direction|^2 there; exactly 1 for a sphere).
    const o = def.shape ? bodyToSphere(def, b, v3.sub(point, b.rRoot)) : v3.sub(point, b.rRoot);
    const dv = def.shape ? bodyToSphere(def, b, dir) : dir;
    const aa = def.shape ? v3.dot(dv, dv) : 1;
    const bb = v3.dot(o, dv);
    const oo = v3.dot(o, o);
    // The solid body in the way: no light.
    const dg = bb * bb - aa * (oo - R * R);
    if (dg > 0 && (-bb - Math.sqrt(dg)) / aa > 0) return [0, 0, 0];
    const disc = bb * bb - aa * (oo - top * top);
    if (disc <= 0) continue;
    const t1 = (-bb + Math.sqrt(disc)) / aa;
    if (t1 <= 0) continue;
    const t0 = Math.max(0, (-bb - Math.sqrt(disc)) / aa);
    const tm = Math.min(Math.max(-bb / aa, t0), t1);
    const sample = (t: number, dt: number): void => {
      const p = v3.addScaled(o, dv, t);
      const h = v3.len(p) - R;
      const dR = Math.exp(-h / atm.rayleighScaleHeight) * dt;
      const dM = Math.exp(-h / atm.mieScaleHeight) * (atm.mieScattering + atm.mieAbsorption) * dt;
      const dO = Math.max(0, 1 - Math.abs(h - atm.absorberCenterAltitude) / atm.absorberHalfWidth) * dt;
      for (let c = 0; c < 3; c++) tau[c]! += atm.rayleighScattering[c]! * dR + dM + atm.absorberAbsorption[c]! * dO;
    };
    // Two segments from the closest approach outwards, t = tm +- L u^2 (dt = 2 L u du): dense near tm.
    const N = 128;
    for (const [L, sgn] of [[tm - t0, -1], [t1 - tm, 1]] as const) {
      if (L <= 0) continue;
      for (let i = 0; i < N; i++) {
        const u = (i + 0.5) / N;
        sample(tm + sgn * L * u * u, (2 * L * u) / N);
      }
    }
  }
  return [Math.exp(-tau[0]), Math.exp(-tau[1]), Math.exp(-tau[2])];
}

/** Phase function of a Lambert sphere, 1 at full phase (alpha = 0), 0 at new (alpha = pi). */
export const lambertSpherePhase = (alpha: number): number => (Math.sin(alpha) + (Math.PI - alpha) * Math.cos(alpha)) / Math.PI;

export interface ShineLight {
  bodyId: string;
  /** Unit direction from the receiver to the shining body (ROOT axes). */
  dir: Vec3;
  /** Illuminance at the receiver, lux, linear sRGB. */
  illuminance: Vec3Tuple;
  /**
   * Angular radius of the shining body's disc seen from the point the light was evaluated at (rad): the
   * source size of the occlusion test. Absent = a point source.
   */
  angularRadius?: number;
}

const luma = (c: Readonly<Vec3Tuple>): number => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];

/**
 * Fraction of the disc of body `shiningId` that every OTHER non-star body of the focus system (frame/bodies.ts)
 * leaves visible from a ROOT-frame point: the overlap of discs used by
 * `sunVisibilityAt`, with the shining body's own angular radius as the source. 0 when the Moon is behind the
 * Earth seen from low orbit, 0.5 when the limb halves it. The WGSL twin is `shineVisibility()` of the eclipse
 * chunk, which walks the frame's bodies.
 */
export function shineVisibleFraction(point: Vec3, shiningId: string, snapshot: SimSnapshot, defs: DefLibrary): number {
  return shineVisibleAmong(focusSystem(snapshot, defs), point, shiningId, snapshot, defs);
}

function shineVisibleAmong(system: ReadonlySet<string>, point: Vec3, shiningId: string, snapshot: SimSnapshot, defs: DefLibrary): number {
  const shining = snapshot.bodies.find((b) => b.id === shiningId);
  const sdef = defs.bodies[shiningId];
  if (!shining || !sdef) return 1;
  const toS = v3.sub(shining.rRoot, point);
  const ds = Math.max(v3.len(toS), 1e-3);
  return discVisibleBeside(system, point, shiningId, v3.scale(toS, 1 / ds), Math.asin(Math.min(1, sdef.radius / ds)), snapshot, defs);
}

/** The same of a disc that stands in the unit direction `dir` with the angular radius `rs`. */
function discVisibleBeside(system: ReadonlySet<string>, point: Vec3, shiningId: string, dir: Vec3, rs: number, snapshot: SimSnapshot, defs: DefLibrary): number {
  let vis = 1;
  for (const b of snapshot.bodies) {
    if (b.id === snapshot.starId || b.id === shiningId || !system.has(b.id)) continue;
    const def = defs.bodies[b.id];
    if (!def) continue;
    if (def.shape) {
      vis *= shapedOccluderVisible(def, b, point, dir, rs);
      if (vis === 0) return 0;
      continue;
    }
    const to = v3.sub(b.rRoot, point);
    const dist = v3.len(to);
    const ro = Math.asin(Math.min(1, def.radius / Math.max(dist, 1e-3)));
    vis *= discVisibleFraction(rs, ro, v3.angle(to, dir));
    if (vis === 0) return 0;
  }
  return vis;
}

/**
 * Planetshine at a ROOT-frame point: every non-star body of the focus system (frame/bodies.ts: the viewer's
 * body, its ancestors and its moons; a planet of another system is a point of light in the sky, not a light)
 * other than `excludeBodyId` lights the receiver
 * with E = E_sun(at the body) x geometricAlbedo x (R / d)^2 x Phi(phase), coloured by its mean visible
 * colour. The far-field formula fades out between 2 R and 4 R from the centre (closer than that the
 * environment probe carries the light). Strongest first, at most `max` entries.
 *
 * The lights carry no occlusion: the renderer evaluates them once per receiver body (at its centre) and the
 * deferred pass tests every shaded point with `shineVisibility()`. A caller that lights one point itself
 * passes that point as `visibleFrom`: each light is then multiplied by `shineVisibleFraction(visibleFrom)`
 * (the body the point stands on, `excludeBodyId` included, hides what is below its horizon), before the
 * strongest are chosen.
 */
export function planetshineAt(point: Vec3, excludeBodyId: string | null, snapshot: SimSnapshot, defs: DefLibrary, max = 2, visibleFrom?: Vec3): ShineLight[] {
  const out: (ShineLight & { e: number })[] = [];
  const star = snapshot.bodies.find((b) => b.id === snapshot.starId);
  const emission = star ? defs.bodies[star.id]?.emission : null;
  if (!star || !emission) return [];
  const system = focusSystem(snapshot, defs);
  for (const b of snapshot.bodies) {
    if (b.id === snapshot.starId || b.id === excludeBodyId || !system.has(b.id)) continue;
    const def: BodyDef | undefined = defs.bodies[b.id];
    if (!def || def.render.geometricAlbedo <= 0) continue;
    const to = v3.sub(b.rRoot, point);
    const d = v3.len(to);
    const x = (d / def.radius - 2) / 2;
    const fade = x <= 0 ? 0 : x >= 1 ? 1 : x * x * (3 - 2 * x);
    if (fade === 0) continue;
    const eSun = emission.illuminance * (emission.refDistance / b.sunDistance) ** 2;
    const alpha = v3.angle(b.sunDir, v3.neg(to));
    const visible = visibleFrom ? shineVisibleAmong(system, visibleFrom, b.id, snapshot, defs) : 1;
    if (visible <= 0) continue;
    const e = eSun * def.render.geometricAlbedo * (def.radius / d) ** 2 * lambertSpherePhase(alpha) * fade * visible;
    const mc = def.render.meanColor;
    const l = Math.max(luma(mc), 1e-6);
    out.push({ bodyId: b.id, dir: v3.scale(to, 1 / d), illuminance: [(e * mc[0]) / l, (e * mc[1]) / l, (e * mc[2]) / l], angularRadius: Math.asin(Math.min(1, def.radius / d)), e });
  }
  out.sort((a, b) => b.e - a.e);
  return out.slice(0, max).map(({ bodyId, dir, illuminance, angularRadius }) => ({ bodyId, dir, illuminance, angularRadius }));
}

/** A light this much weaker than the star's shows nowhere under a sky the star is up in. */
const LOST_BY_DAY = 1e-5;

/**
 * Whether the star is up over all the ground and all the air of a body that can be seen from a point: as far round it as a line of
 * sight goes that touches the ground and leaves the air behind it.
 */
function dayAllRound(b: BodySnapshot, { radius, render }: BodyDef, from: Vec3, star: BodyDef): boolean {
  const air = render.atmosphere;
  if (!air) return false;
  const up = v3.sub(from, b.rRoot);
  const reach = Math.acos(Math.min(1, radius / v3.len(up))) + Math.acos(radius / (radius + air.topAltitude));
  return v3.angle(up, b.sunDir) + reach + Math.asin(Math.min(1, star.radius / b.sunDistance)) < Math.PI / 2;
}

/**
 * The planetshine of a frame, per receiver (FrameUniformExtras.shine): one list for each frame body in the
 * frame's order (`frameIds`, frame/bodies.ts), evaluated at the body's centre with the body itself excluded
 * (none for the star, and none for a body by whose day it is lost: the shaders ask nothing then), lists of none up to
 * SHINE_RECEIVERS - 1, and last the list for free space at the
 * camera (the nearest body excluded while the camera is lower than half its radius above it).
 */
export function frameShine(frameIds: readonly string[], snapshot: SimSnapshot, defs: DefLibrary, cameraRoot: Vec3): ShineLight[][] {
  const shine: ShineLight[][] = [];
  const star = defs.bodies[snapshot.starId];
  for (const id of frameIds.slice(0, MAX_BODIES)) {
    const b = snapshot.bodies.find((x) => x.id === id);
    const lights = !b || id === snapshot.starId ? [] : planetshineAt(b.rRoot, id, snapshot, defs);
    const day = lights.length > 0 && star?.emission && dayAllRound(b!, defs.bodies[id]!, cameraRoot, star) ? star.emission.illuminance * (star.emission.refDistance / b!.sunDistance) ** 2 : 0;
    shine.push(lights.filter((l) => luma(l.illuminance) > LOST_BY_DAY * day));
  }
  while (shine.length < SHINE_RECEIVERS - 1) shine.push([]);
  const near = nearestBody(cameraRoot, snapshot, defs);
  // Free space at the camera: every body that is far enough for the far-field formula (others fade out).
  shine.push(planetshineAt(cameraRoot, near && near.altitude < 0.5 * near.def.radius ? near.body.id : null, snapshot, defs));
  return shine;
}

/**
 * The lights of `frameShine` that the shading gives to what is near the camera, each with the part of its disc the other
 * bodies leave there (by the light's one direction for the whole receiver, as `shineVisibility()` has it), the strongest
 * first: what the shadow maps can be given to by night (shadows/cascadeMath.ts). A map is drawn along one direction, to the
 * middle of what is up of the disc: along that to the middle of a disc half set the ground would shade every wall, and every
 * craft in orbit, that the rest still shines on.
 */
export function shineAtCamera(shine: readonly ShineLight[][], frameIds: readonly string[], snapshot: SimSnapshot, defs: DefLibrary, cameraRoot: Vec3): PlanShine[] {
  const near = nearestBody(cameraRoot, snapshot, defs);
  const receiver = near && near.altitude < 0.5 * near.def.radius ? frameIds.indexOf(near.body.id) : -1;
  const system = focusSystem(snapshot, defs);
  const up = near ? v3.sub(cameraRoot, near.body.rRoot) : v3.zero();
  const upS = near ? bodyToSphere(near.def, near.body, up) : up;
  const ground = near ? v3.addScaled(near.body.rRoot, up, near.def.radius / Math.max(v3.len(upS), 1)) : cameraRoot;
  // Up for the ground, while its walls can be told from the camera; from higher up for the camera, which looks under the horizon.
  const low = near ? 1 - smoothstep(2000, 10000, near.altitude) : 0;
  const dip = near ? Math.acos(Math.min(1, near.def.radius / Math.max(v3.len(upS), 1))) : 0;
  return (shine[receiver < 0 ? SHINE_RECEIVERS - 1 : receiver] ?? [])
    .map((l) => {
      const angularRadius = l.angularRadius ?? 0;
      const visible = discVisibleBeside(system, cameraRoot, l.bodyId, l.dir, angularRadius, snapshot, defs);
      const illuminance = luma(l.illuminance) * visible;
      if (!near || near.body.id === l.bodyId || visible <= 0) return { body: frameIds.indexOf(l.bodyId), dirRoot: l.dir, angularRadius, illuminance, visible, below: visible };
      const elevation = Math.PI / 2 - v3.angle(upS, bodyToSphere(near.def, near.body, l.dir));
      const set = (e: number): number => 0.5 * clamp(angularRadius - e, 0, 2 * angularRadius);
      const lift = low * set(elevation) + (1 - low) * set(elevation + dip);
      const raised = v3.normalize(v3.addScaled(up, l.dir, -v3.dot(up, l.dir)));
      const dirRoot = lift > 0 ? v3.addScaled(v3.scale(l.dir, Math.cos(lift)), raised, Math.sin(lift)) : l.dir;
      const below = visible + low * (discVisibleBeside(system, ground, l.bodyId, l.dir, angularRadius, snapshot, defs) - visible);
      return { body: frameIds.indexOf(l.bodyId), dirRoot, angularRadius, illuminance, visible, below };
    })
    .filter((l) => l.body >= 0)
    .sort((a, b) => b.illuminance - a.illuminance);
}

/** Sine of the height over which a light comes in on the air of a place, half of it before it rises: twilight and the thick of the air. */
const LIGHT_COMES_IN = 0.2;

/**
 * What shines on the air of a frame by night: lux, square to their beams, of the bodies that do as they arrive at the camera, and the
 * share, 0..1, of the frame that is air they light: all of it with the whole air above the camera, and with less the ground under it
 * where they are up. Null: nothing does, or the nearest body has no air. `shine`: `frameShine` of the frame.
 */
export function shineOnAir(shine: readonly ShineLight[][], frameIds: readonly string[], snapshot: SimSnapshot, defs: DefLibrary, camera: CameraState, aspect: number): { illuminance: number; share: number } | null {
  const near = nearestBody(camera.positionRoot, snapshot, defs);
  const air = near?.def.render.atmosphere;
  if (!near || !air) return null;
  const above = airAbove(air, near.altitude);
  const system = focusSystem(snapshot, defs);
  let [illuminance, lit] = [0, 0];
  for (const l of shine[frameIds.indexOf(near.body.id)] ?? []) {
    const visible = discVisibleBeside(system, camera.positionRoot, l.bodyId, l.dir, l.angularRadius ?? 0, snapshot, defs);
    const lux = visible > 0 ? visible * luma(l.illuminance) * luma(atmosphereTransmittanceAlong(camera.positionRoot, l.dir, snapshot, defs)) : 0;
    if (lux <= 0) continue;
    illuminance += lux;
    lit += lux * Math.max(above, litShareOfFrame(camera, aspect, v3.sub(near.body.rRoot, camera.positionRoot), near.def.radius, l.dir));
  }
  return illuminance > 0 ? { illuminance, share: lit / illuminance } : null;
}

/** The share of a body's air, by what it scatters, that is still above so many metres. */
function airAbove({ rayleighScattering, rayleighScaleHeight, mieScattering, mieScaleHeight }: AtmosphereRenderDef, altitude: number): number {
  const gas = luma(rayleighScattering) * rayleighScaleHeight;
  const haze = mieScattering * mieScaleHeight;
  const h = Math.max(0, altitude);
  return gas + haze > 0 ? (gas * Math.exp(-h / rayleighScaleHeight) + haze * Math.exp(-h / mieScaleHeight)) / (gas + haze) : 0;
}

/**
 * The share, 0..1, of a camera's frame that is the side of a ball (its middle relative to the camera) lit from `dir`, without a step as
 * it comes in at the frame's edge or over the terminator.
 */
export function litShareOfFrame(camera: CameraState, aspect: number, centre: Vec3, radius: number, dir: Vec3): number {
  const d = v3.len(centre);
  const basis = cameraBasis(camera);
  const tanY = Math.tan(camera.fovY / 2);
  const edge = Math.asin(Math.min(1, radius / d));
  const N = 8;
  let share = 0;
  for (let i = 0; i < N; i++) {
    for (let j = 0; j < N; j++) {
      const ray = v3.normalize(v3.addScaled(v3.addScaled(basis.forward, basis.right, ((2 * i + 1) / N - 1) * tanY * aspect), basis.up, ((2 * j + 1) / N - 1) * tanY));
      const covers = clamp(0.5 + (edge - v3.angle(ray, centre)) / (camera.fovY / N), 0, 1);
      if (covers <= 0) continue;
      // Where the ray meets the ball, or passes it nearest.
      const along = v3.dot(ray, centre);
      const at = v3.sub(v3.scale(ray, along - Math.sqrt(Math.max(0, along * along - d * d + radius * radius))), centre);
      share += covers * clamp(0.5 + v3.dot(v3.normalize(at), dir) / LIGHT_COMES_IN, 0, 1);
    }
  }
  return share / (N * N);
}

/** Body of the snapshot whose surface is nearest to a ROOT-frame point (stars excluded). */
export function nearestBody(point: Vec3, snapshot: SimSnapshot, defs: DefLibrary): { body: BodySnapshot; def: BodyDef; altitude: number } | null {
  let best: { body: BodySnapshot; def: BodyDef; altitude: number } | null = null;
  for (const b of snapshot.bodies) {
    if (b.id === snapshot.starId) continue;
    const def = defs.bodies[b.id];
    if (!def) continue;
    // (A body with a shape: the altitude over its ellipsoid, taken in its sphere space as the shaders take it.)
    const altitude = def.shape ? v3.len(bodyToSphere(def, b, v3.sub(point, b.rRoot))) - def.radius : v3.dist(point, b.rRoot) - def.radius;
    if (!best || altitude < best.altitude) best = { body: b, def, altitude };
  }
  return best;
}

/** proj * view for a rotation-only view. */
export const viewProjOf = (proj: Mat4, view: Mat4): Mat4 => mat4.mul(proj, view);

/**
 * Vessel interaction, from the snapshot only: damping of the FFT chop around floating or entering vessels
 * (so the drawn waterline follows the physics swell), splash ripples from 'splash' / water 'touchdown'
 * events, the vessel-centred wake / foam accumulation texture, and the 'ocean.wetness' slots for hull shading.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import { OCEAN_WETNESS_BYTES, OCEAN_WETNESS_SLOTS, type FrameContext, type RenderContext } from '@/core/contracts/render';
import type { VesselSnapshot } from '@/core/contracts/sim';
import { oceanSwellHeight } from '@/core/geo/oceanSwell';
import { quat, TWO_PI, v3, type Vec3 } from '@/core/math';
import type { Tracked } from '@/render/core';
import type { OceanTunables } from './params';
import type { OceanPipelines } from './pipelines';
import { chartCoords, chartDir, type ChartReference, type OceanChart } from './nearField';
import { MAX_RIPPLES, MAX_VESSELS } from './shaders/waves';
import type { OceanRippleSource, OceanVesselZone } from './uniforms';

export const WAKE_SIZE = 256;
/** A hull moving this fast over the water (m/s) churns the whole ring of foam at its waterline. */
export const WAKE_FULL_SPEED = 2;

/**
 * Foam a hull adds to the ring at its waterline in one frame (0..1): in proportion to how much of it is wet, to the
 * simulation time that has passed, and to the square of its speed THROUGH the water (over the sea, and against
 * the water's own rise and fall), full from WAKE_FULL_SPEED. A hull that floats at rest churns nothing: with the
 * time alone (before 2026-11-16) a capsule lying in the water fed its ring every frame, the ring stood at full
 * foam within two seconds and spread into a white patch metres wide that never left, four times as fast under the
 * pilot's physics warp. Nothing for a time step of zero or a speed that is not a number.
 */
export function wakeChurn(waterSubmersion: number, dt: number, speed: number): number {
  if (!(dt > 0) || !(speed > 0) || !(waterSubmersion > 0)) return 0;
  const moving = Math.min(1, speed / WAKE_FULL_SPEED);
  return Math.min(1, waterSubmersion * 2) * Math.min(1, dt * 0.6) * moving * moving;
}

/**
 * The radius of the hull that meets the water (m): of the sphere about the vessel's origin that holds the envelopes
 * of its parts (`PartDef.bounds`: a cylinder about the part's y axis, placed by the part's pose), which is how the
 * simulation derives `VesselSnapshot.boundingRadius` (src/sim/vessel/structure.ts). Never more than the snapshot's
 * radius, and that radius itself for a vessel without parts or with a part the library does not know. Why not the
 * snapshot's alone: a session may state a stand-in there (the FakeSim of the labs: 55 m for every vessel), and
 * every length of the water's answer to a hull is a multiple of this one: a capsule of 2 m then stood in a calm
 * pond 165 m wide, its mirror image was sought in a column 68 m across, and its impact threw a ring of that size.
 */
export function hullRadius(v: VesselSnapshot, parts: DefLibrary['parts']): number {
  const stated = Math.max(v.boundingRadius, 0.5);
  if (v.parts.length === 0) return stated;
  let radius = 0;
  for (const p of v.parts) {
    const def = parts[p.def];
    if (!def) return stated;
    const b = def.bounds;
    const centre = v3.add(p.localPos, quat.rotate(p.localRot, { x: 0, y: (b.yMin + b.yMax) / 2, z: 0 }));
    radius = Math.max(radius, v3.len(centre) + Math.hypot(b.radius, (b.yMax - b.yMin) / 2));
  }
  return Math.max(Math.min(stated, radius), 0.5);
}

/**
 * The radius of the hull AT THE WATERLINE (m): how far its parts reach sideways from the vertical through the vessel's
 * origin, `upRoot` the local vertical (ROOT axes) - for each part's envelope (a cylinder about its y axis) the
 * horizontal distance of its centre, its radius and its half-length times how far its axis lies over. Never more than
 * `hullRadius` (the sphere), never under 0.5 m. What scales an impact (round terrain-sea 5): the sphere about the
 * origin of an upright capsule of 2 m radius and 3.3 m height is 3.8 m when its origin is at its base, and an impact
 * scaled by it threw its foam and its rebound nearly twice as far as the hull that met the water.
 */
export function waterlineRadius(v: VesselSnapshot, parts: DefLibrary['parts'], upRoot: Vec3): number {
  const sphere = hullRadius(v, parts);
  if (v.parts.length === 0) return sphere;
  let radius = 0;
  for (const p of v.parts) {
    const def = parts[p.def];
    if (!def) return sphere;
    const b = def.bounds;
    const centre = quat.rotate(v.q, v3.add(p.localPos, quat.rotate(p.localRot, { x: 0, y: (b.yMin + b.yMax) / 2, z: 0 })));
    const axis = quat.rotate(v.q, quat.rotate(p.localRot, { x: 0, y: 1, z: 0 }));
    const ch = v3.sub(centre, v3.scale(upRoot, v3.dot(centre, upRoot)));
    const av = v3.dot(axis, upRoot);
    const ah = Math.sqrt(Math.max(0, 1 - av * av));
    radius = Math.max(radius, v3.len(ch) + b.radius + ((b.yMax - b.yMin) / 2) * ah);
  }
  return Math.max(Math.min(sphere, radius), 0.5);
}

/** Water surface height above the reference radius exactly as the physics evaluates it (sim/world environment). */
export function physicsWaterHeight(t: OceanTunables, seaLevel: number, dirFixed: Vec3, ut: number): number {
  return seaLevel + oceanSwellHeight(t.swell, t.gravity, t.seaRadius, dirFixed, ut);
}

interface Ripple {
  /** Planet-fixed chart coordinates of the splash, m. */
  x: number;
  y: number;
  ut0: number;
  /** The vessel that entered the water (an event is taken once per vessel and time). */
  vesselId: string;
  amplitude: number;
  /** The entry speed the event reported (m/s): for the debug state. */
  speed: number;
}

/** An impact the water still answers (OceanDebug.state): its age (s), the hull radius it is scaled by (m), its strength (0..1), the entry speed (m/s). */
export interface OceanImpactInfo {
  vesselId: string;
  ageS: number;
  hullRadius: number;
  strength: number;
  speed: number;
}

interface WetState {
  maxLevel: number;
  lastSplashUt: number;
}

export interface VesselFrame {
  zones: OceanVesselZone[];
  ripples: OceanRippleSource[];
  wake: { x: number; y: number; extent: number; valid: boolean };
  /** Wake sources this frame, in wake texture coordinates (texels): ring around a hull, or a splash disc. */
  wakeSources: { cx: number; cy: number; radius: number; ring: number; amount: number }[];
  /** Integer texel shift of the wake texture since the previous frame. */
  wakeShift: [number, number];
}

const WAKE_WGSL = /* wgsl */ `
struct WakeParams {
  shift: vec4i,           // xy = texel shift since the previous frame, z = source count
  decay: vec4f,           // x = per-frame decay, y = diffusion
  sources: array<vec4f, 16>,   // xy = centre (texels), z = radius (texels), w = amount; ring flag in the next array
  rings: array<vec4f, 16>,     // x = ring width (texels, 0 = filled disc)
}
@group(0) @binding(0) var<uniform> wp: WakeParams;
@group(0) @binding(1) var wakePrev: texture_2d<f32>;
@group(0) @binding(2) var wakeOut: texture_storage_2d<rgba16float, write>;
const WAKE_TAPS = array<vec2i, 5>(vec2i(0, 0), vec2i(1, 0), vec2i(-1, 0), vec2i(0, 1), vec2i(0, -1));
@compute @workgroup_size(8, 8, 1)
fn wake(@builtin(global_invocation_id) id: vec3u) {
  let size = vec2i(textureDimensions(wakeOut));
  let p = vec2i(id.xy);
  if (p.x >= size.x || p.y >= size.y) { return; }
  let q = p + wp.shift.xy;
  var v = 0.0;
  var nsum = 0.0;
  for (var k = 0; k < 5; k++) {
    let r = q + WAKE_TAPS[k];
    if (r.x >= 0 && r.y >= 0 && r.x < size.x && r.y < size.y) {
      let w = select(wp.decay.y, 1.0 - 4.0 * wp.decay.y, k == 0);
      v += textureLoad(wakePrev, r, 0).r * w;
      nsum += w;
    }
  }
  v = select(0.0, v / max(nsum, 1e-6), nsum > 0.0) * wp.decay.x;
  for (var i = 0; i < wp.shift.z; i++) {
    let s = wp.sources[i];
    let d = distance(vec2f(p) + 0.5, s.xy);
    let width = wp.rings[i].x;
    var m = 0.0;
    if (width > 0.0) { m = exp(-sq((d - s.z) / width)); } else { m = 1.0 - smoothstep(s.z * 0.6, s.z, d); }
    v = v + (1.0 - v) * saturate(m * s.w);
  }
  textureStore(wakeOut, p, vec4f(saturate(v), 0.0, 0.0, 1.0));
}
fn sq(x: f32) -> f32 { return x * x; }
`;

export class OceanVessels {
  private ripples: Ripple[] = [];
  private wet = new Map<string, WetState>();
  /** Where each vessel at the water was a frame ago (body-fixed position, height above the water, time): its speed through the water. */
  private moved = new Map<string, { pos: Vec3; height: number; ut: number }>();
  private wakeOrigin: [number, number] | null = null;
  private readonly wakeTex: [GPUTexture, GPUTexture];
  readonly wakeViews: [GPUTextureView, GPUTextureView];
  wakeCurrent = 0;
  private readonly wakePipe: Tracked<GPUComputePipeline>;
  private readonly wakeGroups: [GPUBindGroup, GPUBindGroup];
  private readonly wakeParams: GPUBuffer;
  private readonly wakeData = new ArrayBuffer(32 + 16 * 16 * 2);
  readonly wetness: GPUBuffer;
  private readonly wetData = new ArrayBuffer(OCEAN_WETNESS_BYTES);
  /** Slots filled in 'ocean.wetness' by the latest update. */
  wetSlots = 0;

  constructor(
    private readonly ctx: RenderContext,
    pipes: OceanPipelines,
  ) {
    const device = ctx.device;
    const mk = (k: number): GPUTexture =>
      device.createTexture({ label: `ocean.wake${k}`, format: 'rgba16float', size: [WAKE_SIZE, WAKE_SIZE], usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.STORAGE_BINDING });
    this.wakeTex = [mk(0), mk(1)];
    this.wakeViews = [this.wakeTex[0].createView(), this.wakeTex[1].createView()];
    this.wakeParams = device.createBuffer({ label: 'ocean.wakeParams', size: this.wakeData.byteLength, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    const C = GPUShaderStage.COMPUTE;
    const layout = device.createBindGroupLayout({
      label: 'ocean.wake',
      entries: [
        { binding: 0, visibility: C, buffer: { type: 'uniform' } },
        { binding: 1, visibility: C, texture: { sampleType: 'unfilterable-float' } },
        { binding: 2, visibility: C, storageTexture: { access: 'write-only', format: 'rgba16float' } },
      ],
    });
    this.wakePipe = pipes.add((module) =>
      device.createComputePipeline({
        label: 'ocean.wake',
        layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
        compute: { module: module('ocean.wake', WAKE_WGSL), entryPoint: 'wake' },
      }),
    );
    const group = (k: 0 | 1): GPUBindGroup =>
      device.createBindGroup({
        label: `ocean.wake${k}`,
        layout,
        entries: [
          { binding: 0, resource: { buffer: this.wakeParams } },
          { binding: 1, resource: this.wakeViews[1 - k]! },
          { binding: 2, resource: this.wakeViews[k] },
        ],
      });
    this.wakeGroups = [group(0), group(1)];
    this.wetness = device.createBuffer({ label: 'ocean.wetness', size: OCEAN_WETNESS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(this.wetness, 0, this.wetData);
  }

  /** Vessels whose hull is in or close to the water of this body, active vessel first. */
  private atWater(frame: FrameContext, t: OceanTunables, seaLevel: number, bodyId: string): { v: VesselSnapshot; hull: number; waterline: number; dirFixed: Vec3; posFixed: Vec3; height: number; water: number }[] {
    const body = frame.snapshot.bodies.find((b) => b.id === bodyId);
    if (!body) return [];
    const out: { v: VesselSnapshot; hull: number; waterline: number; dirFixed: Vec3; posFixed: Vec3; height: number; water: number }[] = [];
    for (const v of frame.snapshot.vessels) {
      if (v.bodyId !== bodyId) continue;
      const posFixed = quat.rotateInv(body.qFixedToRoot, v.r);
      const r = v3.len(posFixed);
      const dirFixed = v3.scale(posFixed, 1 / r);
      const water = physicsWaterHeight(t, seaLevel, dirFixed, frame.snapshot.ut);
      const height = r - t.radius - water;
      const hull = hullRadius(v, this.ctx.defs.parts);
      const reach = hull * t.vesselDampingHullRadii;
      if (height > reach && v.contact.waterSubmersion <= 0 && v.situation !== 'splashed') continue;
      out.push({ v, hull, waterline: waterlineRadius(v, this.ctx.defs.parts, v3.normalize(v3.sub(v.rRoot, body.rRoot))), dirFixed, posFixed, height, water });
    }
    // (First the vessel the view follows, `followedVesselId`: the craft the viewer sits in, or the one it watches.)
    out.sort((a, b) => (a.v.id === frame.snapshot.followedVesselId ? -1 : b.v.id === frame.snapshot.followedVesselId ? 1 : a.height - b.height));
    return out;
  }

  /**
   * Per-frame CPU work. `chart` / `ref` describe the near field (null when it is inactive: wetness is still
   * published for vessels at the water, which the mesh system applies at any distance).
   */
  update(frame: FrameContext, t: OceanTunables, seaLevel: number, bodyId: string, chart: OceanChart | null, ref: ChartReference | null): VesselFrame {
    const s = frame.snapshot;
    const dt = Math.max(0, s.ut - frame.prevSnapshot.ut);
    const list = this.atWater(frame, t, seaLevel, bodyId);
    const bodyPose = frame.bodyPose(bodyId);

    // Splash ripples, planet-fixed, from this snapshot's events.
    if (chart) {
      for (const e of s.events) {
        const isWater = e.type === 'splash' || (e.type === 'touchdown' && e.surface === 'water');
        if (!isWater) continue;
        const v = s.vessels.find((x) => x.id === e.vesselId);
        if (!v || v.bodyId !== bodyId) continue;
        const rel = v3.sub(v.rRoot, s.bodies.find((b) => b.id === bodyId)!.rRoot);
        const xy = chartCoords(chart, v3.normalize(quat.rotateInv(bodyPose.qFixedToRoot, rel)));
        if (!xy) continue;
        const speed = e.speed;
        // What the shaders need of an impact, in one number: the hull's radius at the waterline R0 to the centimetre
        // (round terrain-sea 5; was the sphere about the vessel's origin), and above it (in the third and fourth decimal)
        // the strength of the impact, entry speed / 6 m/s up to 1.
        const hull = hullRadius(v, this.ctx.defs.parts);
        const r0 = Math.round(waterlineRadius(v, this.ctx.defs.parts, v3.normalize(rel)) * 100) / 100;
        // (An impact the shaders cannot draw is none: a number that is not finite here would be in every pixel's sum.)
        if (!Number.isFinite(r0) || !Number.isFinite(speed) || !Number.isFinite(e.ut) || !Number.isFinite(xy.x) || !Number.isFinite(xy.y)) continue;
        // Once: a snapshot that is drawn for several frames (time standing still) brings its events every frame.
        if (!this.ripples.some((r) => r.ut0 === e.ut && r.vesselId === e.vesselId)) {
          this.ripples.push({ x: xy.x, y: xy.y, ut0: e.ut, vesselId: e.vesselId, amplitude: r0 + 0.0099 * Math.min(1, Math.max(0, speed / 6)), speed });
        }
        const w = this.wet.get(v.id) ?? { maxLevel: -Infinity, lastSplashUt: e.ut };
        w.lastSplashUt = e.ut;
        w.maxLevel = Math.max(w.maxLevel, hull);
        this.wet.set(v.id, w);
      }
    }
    this.ripples = this.ripples.filter((r) => s.ut - r.ut0 < Math.max(t.rippleLifetime, t.splashFoamTime) && s.ut >= r.ut0).slice(-MAX_RIPPLES);

    // Wetness slots (camera-relative, ROOT axes).
    const wf = new Float32Array(this.wetData);
    const wu = new Uint32Array(this.wetData);
    wf.fill(0);
    let slots = 0;
    for (const w of list) {
      if (slots >= OCEAN_WETNESS_SLOTS) break;
      const v = w.v;
      const up = w.dirFixed;
      const surfFixed = v3.scale(up, t.radius + w.water);
      // Swell normal by central differences of the physics height (1 m baseline) along local east / north.
      let east = v3.cross({ x: 0, y: 0, z: 1 }, up);
      if (v3.lenSq(east) < 1e-12) east = { x: 1, y: 0, z: 0 };
      east = v3.normalize(east);
      const north = v3.cross(up, east);
      const hAt = (de: number, dn: number): number => physicsWaterHeight(t, seaLevel, v3.normalize(v3.add(up, v3.add(v3.scale(east, de / t.seaRadius), v3.scale(north, dn / t.seaRadius)))), s.ut);
      const gx = (hAt(1, 0) - hAt(-1, 0)) / 2;
      const gy = (hAt(0, 1) - hAt(0, -1)) / 2;
      const nFixed = v3.normalize(v3.sub(up, v3.add(v3.scale(east, gx), v3.scale(north, gy))));
      const pose = frame.vesselPose(v.id);
      if (!pose) continue;
      // Water level relative to the vessel origin along the local vertical (negative: origin above the water).
      const level = -w.height;
      const st = this.wet.get(v.id) ?? { maxLevel: -Infinity, lastSplashUt: Number.NaN };
      const chop = 0.05;
      st.maxLevel = Math.max(Number.isFinite(st.maxLevel) ? st.maxLevel - t.wetLineDryingRate * dt : -Infinity, level + chop);
      this.wet.set(v.id, st);
      const plane = v3.add(pose.originRelCam, quat.rotate(bodyPose.qFixedToRoot, v3.sub(surfFixed, w.posFixed)));
      const nRoot = quat.rotate(bodyPose.qFixedToRoot, nFixed);
      const o = 4 + slots * 12;
      wf.set([plane.x, plane.y, plane.z, v.boundingRadius + 2], o);
      wf.set([nRoot.x, nRoot.y, nRoot.z, Math.max(0, st.maxLevel - level)], o + 4);
      wf.set([v.contact.waterSubmersion, Number.isFinite(st.lastSplashUt) ? s.ut - st.lastSplashUt : -1, chop, t.wetLineDryingRate], o + 8);
      slots++;
    }
    wu[0] = slots;
    this.wetSlots = slots;
    for (const id of [...this.wet.keys()]) if (!s.vessels.some((v) => v.id === id)) this.wet.delete(id);
    for (const id of [...this.moved.keys()]) if (!s.vessels.some((v) => v.id === id)) this.moved.delete(id);
    this.ctx.device.queue.writeBuffer(this.wetness, 0, this.wetData);

    const zones: OceanVesselZone[] = [];
    const ripples: OceanRippleSource[] = [];
    const out: VesselFrame = { zones, ripples, wake: { x: 0, y: 0, extent: t.wakeExtent, valid: false }, wakeSources: [], wakeShift: [0, 0] };
    if (!chart || !ref) {
      this.wakeOrigin = null;
      return out;
    }
    for (const w of list.slice(0, MAX_VESSELS)) {
      const xy = chartCoords(chart, w.dirFixed);
      if (!xy) continue;
      const hull = w.hull;
      const reach = hull * t.vesselDampingHullRadii;
      // Fully damped at the water, fading out as an entering vessel is still higher than its damping reach.
      const strength = 1 - smooth(hull, reach, w.height);
      // The whole zone of `reach` is damped (the waterline follows the swell there); the chop returns over two more hull radii.
      zones.push({ x: xy.x - ref.x, y: xy.y - ref.y, hullRadius: reach, dampRadius: reach + 2 * hull, strength, wobble: 0.05, boundingRadius: hull, height: w.height });
    }
    for (const r of this.ripples) ripples.push({ x: r.x - ref.x, y: r.y - ref.y, age: s.ut - r.ut0, amplitude: r.amplitude });

    // Wake texture centred on the first vessel at the water that the chart holds (snapped to whole texels,
    // planet-fixed). A vessel at the water beyond the chart's hemisphere - a craft on the first site's pad while the
    // camera is at the second, on the other side of the planet - has no place on it (its missing
    // coordinates threw here, every frame, and a page that switches a throwing feature off kept the near field it
    // had last published: the terrain left out its sea sheet and the dry seabed stood where the water was).
    let lead: (typeof list)[number] | undefined;
    let leadXy: { x: number; y: number } | null = null;
    for (const w of list) {
      leadXy = chartCoords(chart, w.dirFixed);
      if (leadXy) {
        lead = w;
        break;
      }
    }
    if (lead && leadXy) {
      const xy = leadXy;
      const texel = t.wakeExtent / WAKE_SIZE;
      const ox = Math.round(xy.x / texel);
      const oy = Math.round(xy.y / texel);
      if (this.wakeOrigin) out.wakeShift = [ox - this.wakeOrigin[0], oy - this.wakeOrigin[1]];
      else out.wakeShift = [WAKE_SIZE * 4, 0];
      this.wakeOrigin = [ox, oy];
      out.wake = { x: ox * texel - ref.x, y: oy * texel - ref.y, extent: t.wakeExtent, valid: true };
      const centre = (x: number, y: number): [number, number] => [(x - ox * texel) / texel + WAKE_SIZE / 2, (y - oy * texel) / texel + WAKE_SIZE / 2];
      for (const w of list) {
        if (out.wakeSources.length >= 15) break;
        const p = chartCoords(chart, w.dirFixed);
        if (!p) continue;
        const [cx, cy] = centre(p.x, p.y);
        // (At the hull's WATERLINE, round terrain-sea 5: at the sphere about the origin, 3.79 m for a capsule of 2.2 m, the
        // ring the plunging capsule churned lay 1.7 waterline radii out - the white blobs with hard edges in front of the
        // splash's ring at +0.8 / +1 s, job b5-d5.)
        const hull = w.waterline / texel;
        // A floating hull churns a ring of foam at its waterline in proportion to how much of it is wet.
        // Its speed through the water since the frame before: over the sea, and against the water's rise and fall.
        const was = this.moved.get(w.v.id);
        let speed = 0;
        if (was && s.ut > was.ut) {
          const d = v3.sub(w.posFixed, was.pos);
          const vertical = v3.dot(d, w.dirFixed);
          speed = Math.hypot(Math.sqrt(Math.max(0, v3.lenSq(d) - vertical * vertical)), w.height - was.height) / (s.ut - was.ut);
        }
        this.moved.set(w.v.id, { pos: w.posFixed, height: w.height, ut: s.ut });
        const churn = wakeChurn(w.v.contact.waterSubmersion, dt, speed);
        if (churn > 0) out.wakeSources.push({ cx, cy, radius: hull * 1.02, ring: Math.max(1, hull * 0.12), amount: churn });
      }
      for (const e of s.events) {
        if (!(e.type === 'splash' || (e.type === 'touchdown' && e.surface === 'water'))) continue;
        const v = s.vessels.find((x) => x.id === e.vesselId);
        if (!v || out.wakeSources.length >= 16) continue;
        const p = chartCoords(chart, v3.normalize(quat.rotateInv(bodyPose.qFixedToRoot, v3.sub(v.rRoot, s.bodies.find((b) => b.id === bodyId)!.rRoot))));
        if (!p) continue;
        const [cx, cy] = centre(p.x, p.y);
        out.wakeSources.push({ cx, cy, radius: (hullRadius(v, this.ctx.defs.parts) * 2.2) / texel, ring: 0, amount: t.wakeFoamPerSplash });
      }
    } else {
      this.wakeOrigin = null;
    }
    return out;
  }

  /** The impacts the water still answers at `ut` (the debug state). */
  impacts(ut: number): OceanImpactInfo[] {
    return this.ripples.map((r) => {
      const c = r.amplitude * 100;
      const r0 = Math.floor(c + 0.004);
      return { vesselId: r.vesselId, ageS: ut - r.ut0, hullRadius: r0 / 100, strength: Math.min(1, Math.max(0, (c - r0) / 0.99)), speed: r.speed };
    });
  }

  /**
   * Drop what was gathered over the frames before (RenderFeature.resetTemporal): the impacts seen so far (those of
   * the snapshot in force are read again with the next frame), the wet lines the hulls have reached (the next frame
   * starts them at the water's level now) and the wake's foam (the next update starts an empty texture).
   */
  resetTemporal(): void {
    this.ripples = [];
    this.wet.clear();
    this.moved.clear();
    this.wakeOrigin = null;
  }

  /** No ocean body near the camera: no wet slots. */
  clearWetness(): void {
    if (this.wetSlots === 0) return;
    new Uint32Array(this.wetData).fill(0);
    this.wetSlots = 0;
    this.ctx.device.queue.writeBuffer(this.wetness, 0, this.wetData);
  }

  /** Advance the wake texture (only while the near field is active and a vessel is at the water). */
  updateWake(encoder: GPUCommandEncoder, vf: VesselFrame, dt: number, timestamp: GPUComputePassTimestampWrites | undefined): void {
    if (!vf.wake.valid) return;
    const i = new Int32Array(this.wakeData, 0, 4);
    const f = new Float32Array(this.wakeData);
    i[0] = vf.wakeShift[0];
    i[1] = vf.wakeShift[1];
    i[2] = vf.wakeSources.length;
    i[3] = 0;
    // Wake foam lives longer than whitecaps: e-folding time about 25 s, slow spreading.
    f[4] = Math.exp(-dt / 25);
    f[5] = Math.min(0.2, dt * 0.6);
    f[6] = 0;
    f[7] = 0;
    vf.wakeSources.forEach((s, k) => {
      f.set([s.cx, s.cy, s.radius, s.amount], 8 + k * 4);
      f.set([s.ring, 0, 0, 0], 8 + 64 + k * 4);
    });
    this.ctx.device.queue.writeBuffer(this.wakeParams, 0, this.wakeData);
    const k = (1 - this.wakeCurrent) as 0 | 1;
    const pass = encoder.beginComputePass({ label: 'ocean.wake', timestampWrites: timestamp });
    pass.setPipeline(this.wakePipe.get());
    pass.setBindGroup(0, this.wakeGroups[k]);
    pass.dispatchWorkgroups(WAKE_SIZE / 8, WAKE_SIZE / 8);
    pass.end();
    this.wakeCurrent = k;
  }

  /** Ripple dispersion constants for the shaders. */
  static rippleConstants(t: OceanTunables): { k: number; lifetime: number; groupSpeed: number; omega: number } {
    const k = TWO_PI / t.rippleWavelength;
    const omega = Math.sqrt(t.gravity * k);
    return { k, lifetime: t.rippleLifetime, groupSpeed: (0.5 * omega) / k, omega };
  }

  /** Body-fixed direction of chart coordinates (for tests and tools). */
  static dirOf(chart: OceanChart, x: number, y: number): Vec3 {
    return chartDir(chart, x, y);
  }

  dispose(): void {
    for (const t of this.wakeTex) t.destroy();
    this.wakeParams.destroy();
    this.wetness.destroy();
  }
}

function smooth(e0: number, e1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

/**
 * createVfxFeature: the RenderFeature that draws every visual effect from the snapshot.
 *
 * Hooks: prepare (gather effects from module states, aero state and events; register lights; upload),
 * compute (light probes, smoke advection, particle simulation), drawShadow / drawGBuffer (parachute
 * canopies), preTransparent (half-resolution volumes), drawTransparent (composite, foam, lines, particles).
 */
import type { FrameContext, LocalLight, RenderContext, RenderFeature } from '@/core/contracts/render';
import type { VesselSnapshot } from '@/core/contracts/sim';
import { isPresentableVessel } from '@/core/access/presentable';
import { followedVesselOf } from '@/core/access/snapshotAccess';
import { quat, v3, type Vec3, type Vec3Tuple } from '@/core/math';
import { atmosphereTransmittanceAlong, coreOf, sunThroughAir } from '@/render/core';
import { StableLightChoice } from './lightChoice';
import { VFX_QUALITY } from './quality';
import { ChuteSystem } from './chutes';
import { appliesForce, drawnPlumeClusters, ShutdownClock, statesWouldDraw } from './actuation';
import type { PlumeCluster } from './clusters';
import { G, PROBE_FOCUS, PROBE_PAD, VfxCommon } from './common';
import { loadVfxData, type VfxData } from './data';
import { EffectDirector } from './director';
import { applyRebase, EffectDomain, type DomainFrame } from './domain';
import { DustSheetRenderer } from './dust';
import { FireballRenderer } from './fireball';
import { ParticleSystem } from './particles';
import { PlasmaRenderer } from './plasma';
import { plumeLightIntensity } from './plumeModel';
import { PlumeRenderer, type PlacedCluster, type PlumeSlice } from './plumes';
import { SceneClock } from './scene';
import { SmokeSystem } from './smoke';
import { FoamRenderer } from './splash';
import { SPRAY_VIEWS, type SprayView } from './sprayLight';
import { stabilityShaderBits, stabilitySwitchesOf, type StabilitySwitch } from './stability';
import { TrailSystem } from './trail';
import { aheadOfEye, cylinderRegion, VFX_CABIN_REACH, VolumePass, type EmitterHint, type VolumeItem } from './volumes';

export const VFX_FEATURE_ID = 'vfx';

export interface VfxOptions {
  /** Feature id (default 'vfx') and order within each hook (default 0). */
  id?: string;
  order?: number;
  /**
   * Compile every shader without the core's applyAtmosphere (the call is replaced by the identity). Only for
   * the test that proves the default atmosphere inputs leave the output bit-identical.
   */
  debugSkipAtmosphere?: boolean;
  /** m above the body's reference radius, by a unit direction in the axes of the turning body; null = not known now. */
  groundHeight?: (bodyId: string, dir: Vec3) => number | null;
}

export interface VfxClusterInfo {
  key: string;
  kind: 'engine' | 'rcs';
  lookId: string;
  vesselId: string;
  thrust: number;
  length: number;
  radius: number;
  mergeDistance: number;
  nozzles: { exitRadius: number; eta: number; theta: number; lExp: number; mixSlope: number; mixDev: number; shockSpacing: number; cellAmp: number; throttle: number }[];
}

/** Introspection for labs and tests (not used by the app). */
export interface VfxDebug {
  /** Plume clusters drawn in the last frame, in instance order. */
  clusters(): VfxClusterInfo[];
  /** Lights this feature registered in the last frame. */
  lights(): LocalLight[];
  /** The keys of the lights the choice holds (lightChoice.ts), in the order they were taken. */
  lightKeys(): string[];
  /**
   * The choice of the frame's lights with its memory (on, the game) or as it was before round picture-stability 3
   * (off: the strongest by power afresh every frame), from the next frame on: the measure's A/B of B11 at night.
   */
  setLightMemory(on: boolean): void;
  /**
   * The depth-aware filter over the half-resolution volume image before its composite (on, the game) or the image as
   * the volumes and the smoke march left it (off), from the next frame on: the A/B of B11 at night (round
   * picture-stability 4, item 5).
   */
  setVolumeDenoise(on: boolean): void;
  /** The measure's switches of B11 this page was opened with (stability.ts: `vfxoff=` with `coredebug=1`); none in the game. */
  stabilitySwitches(): string[];
  /**
   * The spray's measuring view from the next frame on (sprayLight.ts): 'none' the picture; 'whiteCard'
   * the lit white reference (a white Lambertian card square to the sun in this light), 'radiance' the crown's own
   * radiance (its opacity divided out), 'coverage' its coverage, 'ratio' the two in one frame (red the crown's
   * luminance over the card's, green its coverage, blue SPRAY_RATIO_MARK) - each opaque wherever the crown's sheet or
   * mist covers the pixel by more than 0.02, without the aerial perspective; the spray's particles are not drawn in them.
   */
  setSprayView(view: SprayView): void;
  /** Density slice of a drawn cluster (see PlumeRenderer.slice). */
  plumeSlice(instance: number, nozzle: number, x0: number, x1: number, rMax: number, width?: number, height?: number): Promise<PlumeSlice>;
  /** The whole particle pool (PARTICLE_FLOATS floats per particle). */
  readParticles(): Promise<Float32Array>;
  /** Counters of the last frame. */
  stats(): Record<string, number>;
  /** Kind of the effect domain ('surface' | 'space'), null before the first frame. */
  domainKind(): string | null;
  /**
   * The velocity at which the effect domain's origin passed the eye in the last frame, m/s (ROOT axes): what
   * every particle's streak is drawn from. Null before the first frame and in the frame a domain starts. For tests.
   */
  domainVelocity(): Vec3 | null;
  /**
   * Make every pipeline of the feature again, as a start does, with the page's frames running beside it: the
   * shared chunk is registered again (with `append` added to its text), the frames from the next on draw
   * nothing of the effects and the feature is busy until the pipelines exist again. For the start's spec; a
   * line that does not compile ends in the page's error list.
   */
  restartPipelines(append?: string): void;
}

export interface VfxFeature extends RenderFeature {
  readonly debug: VfxDebug;
}

interface LightCandidate {
  light: LocalLight;
  power: number;
  /** Names the light from frame to frame (lightChoice.ts: the choice of the frame's lights has a memory). */
  key: string;
}

const lum = (c: Vec3Tuple): number => 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
/** Luminance of a sunlit grey surface, cd/m^2: what a daylight exposure is set for. */
const DAYLIGHT_WHITE = 12000;
/** The same for a frame the sun does not reach: the camera opens up until what the flame lights is seen, and the flame clips by many stops. */
const NIGHT_WHITE = 1500;
/** Illuminance of the sun (lux) from which the daylight cap applies in full, and below which the night cap does. */
const DAYLIGHT_LUX = 20000;
const NIGHT_LUX = 200;
/** Half-size of the glare of a small emitter in a dark frame, as a share of the frame's height. */
const GLARE_FRAME_SHARE = 0.08;
/** Length of the light of a thruster's puff, exit radii. */
const THRUSTER_LIGHT_RE = 40;
/** The plume light starts this many exit radii downstream of the nozzles. */
const LIGHT_START_RE = 9;
/**
 * Lines of light along the luminous length of a plume: [share of the intensity, end of the line as a fraction
 * of the length]. Every line is a tube as wide as the flame there (LocalLight.radius): the hull just above
 * the nozzles takes the illuminance of the flame's surface, a smooth warm gradient, not the burnt-out spot of
 * a point a metre away, and the walls that face away from the axis still see the part of the flame beside
 * them (the rim of the aft end in a night launch, all the way up).
 */
const LIGHT_SEGMENTS: [number, number][] = [
  [0.025, 0.1],
  [0.275, 0.4],
  [0.7, 1],
];
/** The flame the ground cuts off: share of its light that still shines (spread flame, lit cloud), height of that light as a fraction of the cut-off length, and its largest height (m). */
const GROUND_LIGHT_SHARE = 0.6;
const GROUND_LIGHT_HEIGHT = 0.3;
const GROUND_LIGHT_MAX_HEIGHT = 30;
/**
 * That light shines from this many points on a ring about the foot, at a radius of this share of their
 * height: the spread flame and the cloud it lights stand around the jet, not on its axis. From the axis no
 * light would reach the hull walls above the engines (they face away from it), and the vehicle would stand
 * as a black silhouette in its own launch at night.
 */
const GROUND_LIGHT_POINTS = 3;
const GROUND_LIGHT_RING = 1;

/**
 * The vessel the effects are computed around (the effect domain rides with it, the focus probe stands on
 * it): the vessel the view follows (`followedVesselId`: the craft the viewer flies, or the one it watches);
 * without one (a spectator) the vessel the camera follows, else the vessel nearest to the camera. Null in a
 * world without vessels.
 */
function focusVesselOf(frame: FrameContext): VesselSnapshot | null {
  const snap = frame.snapshot;
  const inView = followedVesselOf(snap);
  if (inView) return inView;
  const followed = frame.camera.focusVesselId;
  let nearest: VesselSnapshot | null = null;
  let nearestDistance = Infinity;
  for (const v of snap.vessels) {
    if (v.id === followed) return v;
    const d = v3.dist(v.rRoot, frame.camera.positionRoot);
    if (d < nearestDistance) {
      nearestDistance = d;
      nearest = v;
    }
  }
  return nearest;
}

/**
 * The vfx feature. `ctx` is optional: the feature receives its RenderContext in `init` (pass
 * `renderer.context` or nothing).
 */
export function createVfxFeature(_ctx?: RenderContext | null, options: VfxOptions = {}): VfxFeature {
  let ctx: RenderContext;
  let data: VfxData;
  let common: VfxCommon;
  let plumes: PlumeRenderer;
  let volumes: VolumePass;
  let particles: ParticleSystem;
  let director: EffectDirector;
  let smoke: SmokeSystem;
  let trails: TrailSystem;
  let plasma: PlasmaRenderer;
  let fireballs: FireballRenderer;
  let dust: DustSheetRenderer;
  let chutes: ChuteSystem;
  let foam: FoamRenderer;
  const domain = new EffectDomain();

  /**
   * This frame draws the effects: every pipeline of the feature exists, built from the chunks as they are now,
   * and the noise is in (common.ts `drawable`, asked once in `prepare`). A frame that comes before that - the
   * pipelines are created ahead and asynchronously from the end of `init` on, and again when a chunk they
   * include is replaced - draws, lights and computes NOTHING of the effects, and the feature is busy
   * (`isIdle()` false) until they are there: no frame-exact capture is taken on half-made effects.
   */
  let drawable = false;
  /**
   * The scene the effects belong to (scene.ts): a frame whose snapshot does not continue the last frame's - its
   * clock stepped back or went on by more than the longest life anything of the effects has, or its scenario is
   * another - is another scene's, and what the old one emitted is gone (`dropScene`).
   */
  let scene: SceneClock;
  /** Air at the domain's origin as the last frame with a focus vessel measured it: held while there is none. */
  let air = { density: 0, scaleHeight: 7000 };
  let effectTime = 0;
  /** Frames in which simulated time advanced (schedules staggered work independently of the frame index). */
  let stepCount = 0;
  let noiseTime = 0;
  let lastFrame: FrameContext | null = null;
  let lastRenderSize = '';
  let placed: PlacedCluster[] = [];
  let myLights: LocalLight[] = [];
  /** The frame's lights from the effects, chosen with a memory (round picture-stability 3, B11 at night). */
  const lightChoice = new StableLightChoice();
  /** The universe's seconds since each engine in view was cut (actuation.ts). */
  const shutdowns = new ShutdownClock();
  /** The measure's switch (VfxDebug.setLightMemory): off = the choice as it was before round 3. */
  let lightMemory = true;
  /** The spray's measuring view (VfxDebug.setSprayView; 'none' = the picture). */
  let sprayView: SprayView = 'none';
  /** The measure's switches of B11 (stability.ts), from the page's address on a page with the measurement handle; none in the game. */
  const off: ReadonlySet<StabilitySwitch> = stabilitySwitchesOf(globalThis.location?.search ?? '');
  /** The clock of the pad cloud's noise (the effect clock; standing still under the switch 'boil'). */
  let smokeNoiseTime = 0;
  let dom: DomainFrame | null = null;
  /** Velocity of the effect domain's origin relative to the eye, ROOT axes, m per simulated second (null: not yet measured in this domain). */
  let domainVelocity: Vec3 | null = null;
  const stats: Record<string, number> = {};

  /** Illuminance of the star at the camera (lux): what bodies, far ground and the air on the way leave of it, as the exposure takes it. */
  const sunAtCamera = (frame: FrameContext): number => {
    const air = atmosphereTransmittanceAlong(frame.camera.positionRoot, frame.sun.dirRoot, frame.snapshot, ctx.defs);
    return sunThroughAir(frame.sun.illuminance, 0.2126 * air[0] + 0.7152 * air[1] + 0.0722 * air[2], false) * frame.sunShare;
  };

  /**
   * How much of daylight there is at the camera, 0 (night) .. 1 (the sun lights the scene), and the largest
   * luminance the meter is told about for a flame: with the sun down a few stops under a sunlit surface (the
   * camera opens up for what the flame lights and the flame itself clips by many stops, as in every night
   * launch photograph), towards day a sunlit grey surface. By day itself nothing is reported at all: the sun
   * sets the exposure, and an emitter that enters the frame must not move it - but for an emitter that asks to
   * be told by day (EmitterHint.daylight: the entry's sheath, which can fill the frame and is then the scene).
   */
  const daylight = (frame: FrameContext): number => {
    const lux = Math.max(sunAtCamera(frame), 1e-3);
    const t = Math.max(0, Math.min(1, Math.log(lux / NIGHT_LUX) / Math.log(DAYLIGHT_LUX / NIGHT_LUX)));
    return t * t * (3 - 2 * t);
  };
  const flameCap = (day: number): number => NIGHT_WHITE * (DAYLIGHT_WHITE / NIGHT_WHITE) ** day;

  /**
   * Tell the exposure meter about an emitter (it meters lit geometry; what a volume emits is not for it to
   * expose for, but a frame that holds nothing else must not be exposed as if it were dark). Coverage = the
   * ellipse's solid angle over the frame's.
   */
  const emissiveHint = (frame: FrameContext, h: EmitterHint): void => {
    const d = v3.len(h.rel);
    if (!(h.luminance > 0) || d < 1e-3) return;
    const vw = frame.view;
    const vx = vw[0]! * h.rel.x + vw[4]! * h.rel.y + vw[8]! * h.rel.z;
    const vy = vw[1]! * h.rel.x + vw[5]! * h.rel.y + vw[9]! * h.rel.z;
    const vz = vw[2]! * h.rel.x + vw[6]! * h.rel.y + vw[10]! * h.rel.z;
    const m = frame.projUnjittered;
    const size = Math.max(h.a, h.b) / d;
    // In the frame (clip x and y with the z column: the lens shift of the projection, zero without one).
    if (vz >= 0 || Math.abs((m[0]! * vx + m[8]! * vz) / -vz) > 1 + m[0]! * size || Math.abs((m[5]! * vy + m[9]! * vz) / -vz) > 1 + m[5]! * size) return;
    // As the image shows it: a streak thinner than a pixel is drawn a pixel wide and that much dimmer, and
    // the glare of a small bright thing spreads over a few pixels around it; nothing is wider than the frame.
    const px = (2 * d) / (m[5]! * frame.renderSize[1]);
    // A flame is meant to clip: the meter is asked to hold it three stops over its white, not under it.
    const day = daylight(frame);
    if (day >= 1 && !h.daylight) return;
    let luminance = Math.min(h.luminance / 2 ** (h.clipStops ?? 3), h.cap ?? flameCap(day));
    if (h.a < 0.5 * px) luminance *= h.a / (0.5 * px);
    if (h.b < 0.5 * px) luminance *= h.b / (0.5 * px);
    const reach = d * Math.hypot(1 / m[0]!, 1 / m[5]!);
    // In a dark frame a small bright emitter is seen as its glare, which is far larger than the emitter (a
    // thruster flash, a distant flame): it counts with at least that much of the frame.
    const glare = (GLARE_FRAME_SHARE * 2 * d) / m[5]!;
    const a = Math.min(Math.max(h.a, 2 * px, glare), reach);
    const b = Math.min(Math.max(h.b, 2 * px, glare), reach);
    const frameSolidAngle = 4 / (m[0]! * m[5]!);
    const coverage = Math.min(1, (Math.PI * a * b) / (d * d) / frameSolidAngle) * (h.daylight ? 1 : 1 - day);
    if (coverage > 0 && luminance > 0) coreOf(ctx).addEmissiveHint(luminance, coverage, false, h.region, h.lights === true);
  };

  /**
   * The bright part of a plume cluster as an exposure hint. It LIGHTS THE SCENE (the meter's rule 11 -
   * by night a flame that lights what stands about it may clip by two stops) and TELLS ITS REGION: the flame's box as
   * the frame shows it (volumes.ts cylinderRegion of the hint's cylinder), as the entry's sheath tells its own. (The
   * steam's hint tells none: the meter measures the drawing in the region of the largest told hint that has one, and
   * the steam's drawing is not the emitter's - vfx-17's own words.)
   */
  const plumeHint = (frame: FrameContext, pc: PlacedCluster): EmitterHint | null => {
    const c = pc.cluster;
    const shape = c.nozzles[0]?.shape;
    if (!shape) return null;
    let throttle = 0;
    let reMax = 0;
    for (const nz of c.nozzles) {
      throttle += nz.throttle / c.nozzles.length;
      reMax = Math.max(reMax, nz.exitRadius);
    }
    if (throttle <= 0) return null;
    const whole = Math.min(c.length, 2 * shape.coreLength);
    const radius = Math.min(c.radius, Math.max(2 * reMax, 0.12 * whole));
    // (Of a flame the eye stands beside, the part in front of the eye: that fills the frame, and its middle is what counts.)
    const seen = aheadOfEye(pc.originRelCam, pc.axisX, whole, frame.view);
    if (!seen) return null;
    const length = seen.to - seen.from;
    const root = v3.addScaled(pc.originRelCam, pc.axisX, seen.from);
    const rel = v3.addScaled(root, pc.axisX, 0.5 * length);
    const along = v3.dot(pc.axisX, v3.normalize(rel));
    // What the meter is to hold: the flame of an engine as it is (dim where the gas is thin); the bright root of a thruster's puff.
    const luminance = 0.35 * throttle * c.look.core.luminance * (c.kind === 'rcs' ? 1 : 1 + (c.look.core.vacuumGain - 1) * shape.vacuum);
    // A flame is held three stops over the meter's white, and never reported brighter than the cap of the
    // hour (flameCap).
    const region = cylinderRegion(root, pc.axisX, pc.axisY, pc.axisZ, length, radius, frame.view, frame.projUnjittered);
    return { rel, a: 0.5 * length * Math.sqrt(Math.max(0, 1 - along * along)) + radius, b: radius, luminance, clipStops: 3, lights: true, ...(region ? { region } : {}) };
  };

  const placeCluster = (frame: FrameContext, cluster: PlumeCluster): PlacedCluster | null => {
    const pose = frame.vesselPose(cluster.vesselId);
    if (!pose) return null;
    const axisX = v3.normalize(quat.rotate(pose.q, cluster.axisVes));
    let ref = quat.rotate(pose.q, v3.unitZ());
    if (Math.abs(v3.dot(ref, axisX)) > 0.95) ref = quat.rotate(pose.q, v3.unitX());
    const axisY = v3.normalize(v3.reject(ref, axisX));
    const axisZ = v3.cross(axisX, axisY);
    const toFrame = (v: Vec3): Vec3 => ({ x: v3.dot(v, axisX), y: v3.dot(v, axisY), z: v3.dot(v, axisZ) });
    return {
      cluster,
      originRelCam: v3.add(pose.originRelCam, quat.rotate(pose.q, cluster.centreVes)),
      axisX,
      axisY,
      axisZ,
      nozzlePos: cluster.nozzles.map((n) => toFrame(quat.rotate(pose.q, v3.sub(n.posVes, cluster.centreVes)))),
      nozzleDir: cluster.nozzles.map((n) => toFrame(quat.rotate(pose.q, n.dirVes))),
      probe: PROBE_FOCUS,
    };
  };

  /**
   * The light of the plumes. A flame is a line of light tens of metres long, not a point at the nozzles: its
   * intensity (proportional to thrust) is spread along the luminous length of the jet, little of it near the
   * nozzles (the gas there is dim and a point light close to the bells would burn them out), most of it in
   * the body of the flame. Where the jet meets the ground the line ends above it and what the ground cuts
   * off shines from the flame that spreads over the surface and the cloud it lights: points on a ring above
   * the foot.
   * `ground(pc)` = distance along the jet axis to the ground (Infinity: none), `up` = local vertical (ROOT axes).
   */
  const plumeLights = (candidates: LightCandidate[], ground: (pc: PlacedCluster) => number, up: Vec3 | null): void => {
    const L = data.lights;
    for (const pc of placed) {
      const c = pc.cluster;
      const shape = c.merged?.shape ?? c.nozzles[0]!.shape;
      // What a plume lights its surroundings with is what it emits itself: with air about, the flame that
      // burns with it; in vacuum only the share the look keeps (a lander's jet is all but invisible on the
      // Moon, and its legs must not shine like neon tubes in a light that nothing is seen to give off).
      const air = Math.min(1, 3 * shape.oxygen);
      const total = plumeLightIntensity(c.look, c.thrust * (c.look.light.vacuum + (1 - c.look.light.vacuum) * air));
      const power = lum(total);
      if (power < L.minIntensity) continue;
      let reMax = 0;
      for (const nz of c.nozzles) reMax = Math.max(reMax, nz.exitRadius);
      // Luminous length: the flame where there is air to burn with, the glowing particulates of a solid motor,
      // else the short bright core at the exit.
      const flame = shape.oxygen > 0.01 && c.look.afterburn.luminance > c.look.core.luminance * 0.2 ? 0.85 * shape.afterLength * Math.min(1, 3 * shape.oxygen) : 0;
      const glow = c.look.smoke.glow > 0 ? 1.2 * c.look.smoke.glowLengthRe * reMax : 0;
      // (A thruster's light is its whole puff, a metre of glowing gas, not the nozzle: a point of light a few
      // centimetres from the hull would be one burnt-out spot on it and darkness around.)
      const length = Math.max(flame, glow, 2 * c.look.core.vacuumCoreRe * reMax, 4 * reMax, c.kind === 'rcs' ? THRUSTER_LIGHT_RE * reMax : 0);
      const start = Math.min(c.kind === 'rcs' ? length : LIGHT_START_RE * reMax, 0.25 * length);
      const tg = ground(pc);
      const end = Math.min(start + length, tg - Math.max(1, reMax));
      const cut = Math.min(1, Math.max(0, (start + length - end) / length));
      const range = (p: number): number => Math.min(L.maxRange, Math.sqrt(p / L.rangeIlluminance));
      const scaled = (k: number): Vec3Tuple => [total[0] * k, total[1] * k, total[2] * k];
      // Radius of the flame along the line: the cluster of nozzles plus a couple of exit radii at its start,
      // widening with the flame (a tenth of the distance down it), never wider than the plume's bound.
      let spread = 0;
      for (const p of pc.nozzlePos) spread = Math.max(spread, Math.hypot(p.y, p.z));
      // (A thruster's puff is a cone a third as wide as it is long: its light lights the hull round the port with a gradient.)
      const flameRadius = (x: number): number => (c.kind === 'rcs' ? 0.35 * length : Math.min(Math.max(c.radius, 2 * reMax), spread + 2 * reMax + 0.1 * Math.max(x, 0)));
      if (end > start + 0.5) {
        const span = end - start;
        let from = 0;
        for (let i = 0; i < LIGHT_SEGMENTS.length; i++) {
          const [share, to] = LIGHT_SEGMENTS[i]!;
          const k = share * (1 - cut);
          // (A cluster too weak to be worth several lights keeps one line with all of its intensity.)
          if (power < 50 * L.minIntensity) {
            candidates.push({ key: `${c.key}/line`, power: power * (1 - cut), light: { kind: 'capsule', posRelCam: v3.addScaled(pc.originRelCam, pc.axisX, start), endRelCam: v3.addScaled(pc.originRelCam, pc.axisX, end), intensity: scaled(1 - cut), range: range(power), radius: flameRadius(start + 0.3 * span) } });
            break;
          }
          candidates.push({
            key: `${c.key}/line${i}`,
            power: power * k,
            light: { kind: 'capsule', posRelCam: v3.addScaled(pc.originRelCam, pc.axisX, start + from * span), endRelCam: v3.addScaled(pc.originRelCam, pc.axisX, start + to * span), intensity: scaled(k), range: range(power), radius: flameRadius(start + from * span) },
          });
          from = to;
        }
      }
      if (cut > 0.01 && up && Number.isFinite(tg)) {
        const foot = v3.addScaled(pc.originRelCam, pc.axisX, tg);
        const height = Math.min(GROUND_LIGHT_MAX_HEIGHT, Math.max(3 * reMax, GROUND_LIGHT_HEIGHT * cut * length));
        const k = (cut * GROUND_LIGHT_SHARE) / GROUND_LIGHT_POINTS;
        // The ring: horizontal, wider than the cluster of nozzles, its first point on the side of the cluster's own Y axis.
        const ring = Math.max(GROUND_LIGHT_RING * height, spread + 4 * reMax);
        let e1 = v3.reject(pc.axisY, up);
        if (v3.len(e1) < 0.1) e1 = v3.reject(pc.axisZ, up);
        e1 = v3.normalize(e1);
        const e2 = v3.cross(up, e1);
        const centre = v3.addScaled(foot, up, height);
        for (let i = 0; i < GROUND_LIGHT_POINTS; i++) {
          const a = (2 * Math.PI * i) / GROUND_LIGHT_POINTS;
          const at = v3.addScaled(v3.addScaled(centre, e1, ring * Math.cos(a)), e2, ring * Math.sin(a));
          // (Each point is the flame spread over the ground and the cloud it lights: as wide as it is high.)
          candidates.push({ key: `${c.key}/ground${i}`, power: power * k, light: { kind: 'point', posRelCam: at, intensity: scaled(k), range: range(power), radius: 0.8 * height } });
        }
      }
    }
  };

  /** What lives in the effect domain is dropped: the domain starts again (`reset`), has been lost, or the scene is another. */
  const dropDomainThings = (): void => {
    particles.clear();
    director.reset();
    fireballs.clear();
    chutes.clear();
    foam.clear();
    domainVelocity = null;
  };

  /** Another scene: everything the scene before emitted is gone. */
  const dropScene = (): void => {
    domain.clear();
    lightChoice.clear();
    shutdowns.clear();
    dom = null;
    dropDomainThings();
    dust.clear();
    smoke.reset();
    trails.clear();
    air = { density: 0, scaleHeight: 7000 };
  };

  const feature: VfxFeature = {
    id: options.id ?? VFX_FEATURE_ID,
    order: options.order ?? 0,
    // Its setting 'effects' (quality.ts).
    quality: VFX_QUALITY,

    init(c) {
      ctx = c;
      data = loadVfxData(c.defs);
      common = new VfxCommon(c, { skipAtmosphere: options.debugSkipAtmosphere === true });
      plumes = new PlumeRenderer(c, common);
      volumes = new VolumePass(c, common);
      volumes.denoised = !off.has('denoise');
      particles = new ParticleSystem(c, common, data.particles.pool, data.particles.maxSpawnPerFrame);
      director = new EffectDirector(c.defs, data);
      smoke = new SmokeSystem(c, common, data);
      trails = new TrailSystem(c, common, data);
      plasma = new PlasmaRenderer(c, common, data);
      fireballs = new FireballRenderer(c, common, data);
      dust = new DustSheetRenderer(c, common, data);
      chutes = new ChuteSystem(c, common, data, options.groundHeight);
      foam = new FoamRenderer(c, common, data);
      // The longest life anything of the effects has, in seconds of the scene's clock: the pad's cloud lingers
      // longest, then the trails (the particles, fireballs and foam live seconds).
      scene = new SceneClock(Math.max(data.padSmoke.linger, data.trail.smokeLifetime, data.trail.contrailLifetime));
      // Every pipeline the constructors above added is created from here on, off the main thread and beside
      // the rest of the boot (not awaited); the noise volumes are generated when they exist.
      common.start();
    },

    prepare(frame) {
      lastFrame = frame;
      drawable = common.drawable();
      stats.drawable = drawable ? 1 : 0;
      const snap = frame.snapshot;
      // The scene: a snapshot that does not continue the last frame's is another scene's, and nothing of the
      // old one is carried into it (asked in every frame, drawable or not: the record follows the page).
      const newScene = scene.changed({ ut: snap.ut, scenario: snap.scenario?.id ?? null });
      if (newScene) dropScene();
      stats.sceneChanges = (stats.sceneChanges ?? 0) + (newScene ? 1 : 0);
      if (!drawable) {
        placed = [];
        myLights = [];
        return;
      }
      /**
       * Simulated time between the two snapshots: the camera and the bodies moved for this long (time warp
       * included). The first frame of another scene has no time behind it (its previous snapshot is the old
       * scene's).
       */
      const frameDt = newScene ? 0 : Math.max(0, snap.ut - frame.prevSnapshot.ut);
      const simDt = Math.min(0.1, frameDt);
      effectTime += simDt;
      if (frame.animate && !off.has('boil')) noiseTime += simDt;
      if (!off.has('boil')) smokeNoiseTime = effectTime;
      const candidates: LightCandidate[] = [];

      // ---- plume clusters of every vessel with something burning - A PLUME IS DRAWN ONLY WHILE THE SIMULATION APPLIES
      // ITS FORCE (actuation.ts): nothing of a vessel on rails, whatever its module states read; a
      // residual flame aged by the universe's seconds since the cut. Everything else of an engine (its light, the
      // meter's hint, the trail it feeds, the pad's cloud, the dust it raises) follows these clusters.
      placed = [];
      shutdowns.begin(snap.ut);
      let held = 0;
      for (const vessel of snap.vessels) {
        // (A vessel that is not presentable is not drawn by the vessel feature, src/core/access/presentable.ts: nothing of it is drawn here either.)
        if (!isPresentableVessel(ctx.defs, vessel)) continue;
        shutdowns.observe(vessel);
        if (!appliesForce(vessel) && statesWouldDraw(vessel, data.rcs.minLevel)) held++;
        for (const cluster of drawnPlumeClusters(ctx.defs, data, vessel, frame.exposure, shutdowns)) {
          const pc = placeCluster(frame, cluster);
          if (pc) placed.push(pc);
        }
      }
      shutdowns.end();
      stats.railsHeld = held;
      plumes.update(placed, noiseTime, frame);
      common.setProbe(PROBE_PAD, smoke.update(frame, placed, effectTime, simDt, smokeNoiseTime));
      plasma.update(frame, effectTime, noiseTime);
      // (The sheath's lights in the plasma's own order: two a body, the front and the wake.)
      plasma.lights.forEach((l, i) => candidates.push({ ...l, key: `plasma${i}` }));
      for (const pc of placed) {
        const h = plumeHint(frame, pc);
        if (h) emissiveHint(frame, h);
      }
      for (const h of plasma.hints) emissiveHint(frame, h);
      if (smoke.hint) emissiveHint(frame, smoke.hint);

      // ---- effect domain, director, particles
      const g = common.globals;
      const focus = focusVesselOf(frame);
      const renderSize = frame.renderSize.join('x');
      const depthUsable = frame.frameIndex > 0 && renderSize === lastRenderSize;
      lastRenderSize = renderSize;
      // The domain rides with the focus vessel. WITHOUT ONE (a spectator, the craft is gone, the menu's universe)
      // IT STAYS WHERE IT IS and everything in it goes on ageing by the scene's clock: the whole update below runs
      // either way. (It ran only with a focus vessel: a frame without one prepared nothing, and the particle pass
      // emitted the last frame's births again - a cloud that stood frozen for as long as nobody was seated.)
      const hadDomain = domain.current !== null;
      dom = focus ? domain.update(ctx.defs, snap, focus, simDt) : domain.coast(ctx.defs, snap, simDt);
      if (dom) {
        if (dom.reset) dropDomainThings();
        else if (dom.rebase) {
          const rb = dom.rebase;
          director.rebase((p) => applyRebase(rb, p, v3.zero()).p);
          fireballs.rebase(rb);
          chutes.rebase(rb);
          foam.rebase(rb);
        }
        const d = dom;
        const bodyDef = ctx.defs.bodies[d.state.bodyId]!;
        const surface = d.state.kind === 'surface';
        // Air at the origin from the air at the focus vessel (isothermal layer between the two); without a focus
        // vessel the air of the last frame that had one (the origin has not moved since).
        let density = 0;
        let scaleHeight = 7000;
        if (focus) {
          if (surface && bodyDef.atmosphere && focus.aero.airDensity > 0) {
            scaleHeight = (bodyDef.atmosphere.gasConstant * Math.max(focus.aero.temperature, 50)) / Math.max(d.gravity, 0.1);
            const hv = v3.len(focus.r) - bodyDef.radius;
            density = focus.aero.airDensity * Math.exp(Math.min(20, Math.max(-20, (hv - d.altitude) / scaleHeight)));
          }
          air = { density, scaleHeight };
        } else if (surface) {
          density = air.density;
          scaleHeight = air.scaleHeight;
        }
        // The level of 'effects' thins the particles on top of the governor's scale (quality.ts); at Ultra the frame itself.
        const fx = coreOf(ctx).quality.params('effects', VFX_QUALITY)['particles']!;
        const emitFrame = fx === 1 ? frame : { ...frame, qualityScale: frame.qualityScale * fx };
        const out = director.update(emitFrame, d, placed, effectTime, simDt, density / 1.2);
        dust.update(frame, d, out.dustSheets, noiseTime);
        for (const e of out.emitters) particles.emit(e);
        for (const f of out.fireballs) fireballs.spawn(f, effectTime, d.up, Math.min(1, density / 1.2));
        for (const sp of out.splashes) foam.spawn(sp, effectTime);
        foam.update(frame, d, effectTime);
        const floorLevel = out.water !== null || out.ground !== null ? Math.max(out.water ?? -1e30, out.ground ?? -1e30) : null;
        for (const e of chutes.update(frame, d, effectTime, floorLevel)) particles.emit(e);
        for (const e of fireballs.update(emitFrame, d, effectTime, simDt, density, floorLevel)) particles.emit(e);
        particles.prepare(frame, effectTime, d.rebase, depthUsable);

        const originRel = v3.sub(d.originRoot, frame.camera.positionRoot);
        const ax = quat.rotate(d.q, v3.unitX());
        const ay = quat.rotate(d.q, v3.unitY());
        const az = quat.rotate(d.q, v3.unitZ());
        g.set([originRel.x, originRel.y, originRel.z, density], G.domOrigin);
        g.set([ax.x, ax.y, ax.z, d.gravity], G.domX);
        g.set([ay.x, ay.y, ay.z, scaleHeight], G.domY);
        g.set([az.x, az.y, az.z, surface ? 1 : 0], G.domZ);
        g.set([d.up.x, d.up.y, d.up.z, out.ground ?? -1e30], G.domUp);
        let prevOrigin: Vec3;
        let pq = d.q;
        if (surface) {
          const pose = frame.bodyPose(d.state.bodyId);
          prevOrigin = v3.add(pose.prevCenterRelCam, quat.rotate(pose.prevQFixedToRoot, d.state.origin));
          pq = pose.prevQFixedToRoot;
        } else {
          prevOrigin = v3.sub(v3.addScaled(d.originRoot, d.velocityRoot, -frameDt), frame.prevCamera.positionRoot);
        }
        const px = quat.rotate(pq, v3.unitX());
        const py = quat.rotate(pq, v3.unitY());
        const pz = quat.rotate(pq, v3.unitZ());
        g.set([prevOrigin.x, prevOrigin.y, prevOrigin.z, out.water ?? -1e30], G.domPrevOrigin);
        // How fast the domain passes the eye (the streak of a particle is its path relative to the camera during
        // the shutter): from where the origin was one frame ago, over the SIMULATED time between the two frames.
        // While the clock stands still the last value holds; before the first step, a camera that travels with
        // the focus vessel is assumed.
        if (d.reset || d.rebase) domainVelocity = null;
        if (frameDt > 1e-6 && frame.frameIndex > 0) domainVelocity = v3.scale(v3.sub(originRel, prevOrigin), 1 / frameDt);
        else if (!domainVelocity) domainVelocity = focus ? v3.sub(d.velocityRoot, focus.vRoot) : v3.zero();
        g.set([domainVelocity.x, domainVelocity.y, domainVelocity.z, 0], G.domVel);
        g.set([px.x, px.y, px.z, 0], G.domPrevX);
        g.set([py.x, py.y, py.z, 0], G.domPrevY);
        g.set([pz.x, pz.y, pz.z, 0], G.domPrevZ);
        const sunDom = quat.rotateInv(d.q, frame.sun.dirRoot);
        g.set([sunDom.x, sunDom.y, sunDom.z, 0], G.sunDom);
        g.set([0, 0, 0, 0], G.windDom);

        // Flashes (pyrotechnics, explosions) as point lights.
        for (const f of director.flashes) {
          const k = Math.exp(-(effectTime - f.start) / f.time);
          const intensity: Vec3Tuple = [f.color[0] * f.intensity * k, f.color[1] * f.intensity * k, f.color[2] * f.intensity * k];
          candidates.push({ key: `flash@${f.start}`, power: lum(intensity), light: { kind: 'point', posRelCam: v3.add(originRel, quat.rotate(d.q, f.pos)), intensity, range: f.range } });
        }
        fireballs.lights.forEach((l, i) => candidates.push({ ...l, key: `fireball${i}` }));
        for (const h of fireballs.hints) emissiveHint(frame, h);
        stats.ground = out.ground ?? NaN;
        const level = out.ground;
        plumeLights(
          candidates,
          (pc) => {
            if (level === null) return Infinity;
            const height = v3.dot(d.up, quat.rotateInv(d.q, v3.sub(pc.originRelCam, originRel))) - level;
            const down = -v3.dot(d.up, quat.rotateInv(d.q, pc.axisX));
            return down > 0.05 && height > -50 ? Math.max(height, 0) / down : Infinity;
          },
          quat.rotate(d.q, d.up),
        );
      } else {
        // No domain: there has been no vessel yet, or the domain's body has left the snapshot - what lived in it is gone.
        if (hadDomain) dropDomainThings();
        dust.clear();
        plumeLights(candidates, () => Infinity, null);
      }
      // Trails last: they also take what the burning fragments of this frame leave behind.
      trails.update(frame, placed, effectTime, dom ? fireballs.trails : []);
      for (const h of trails.hints) emissiveHint(frame, h);

      // ---- lights: at most the effects' own number, chosen with a memory (lightChoice.ts: by their contribution to the picture, a newcomer
      // displaces a held light only by LIGHT_HYSTERESIS, a light that leaves fades), handed over strongest first.
      myLights = [];
      const places = data.lights.maxLights;
      const eligible = candidates.filter((c) => c.power >= data.lights.minIntensity);
      const chosen = lightMemory ? lightChoice.choose(eligible, places, simDt) : [...eligible].sort((a, b) => b.power - a.power).slice(0, places);
      // (The measure's switch 'lights', stability.ts: chosen as ever, handed to the frame none.)
      if (!off.has('lights')) {
        for (const c of chosen) {
          frame.lights.push(c.light);
          myLights.push(c.light);
        }
      }

      // ---- globals
      g[G.time] = effectTime;
      g[G.time + 1] = simDt;
      g[G.time + 2] = noiseTime;
      // The march scale of every volume: the governor's quality scale times the level of 'effects' (quality.ts).
      g[G.time + 3] = frame.qualityScale * coreOf(ctx).quality.params('effects', VFX_QUALITY)['march']!;
      const [hw, hh] = volumes.size;
      g[G.half] = hw;
      g[G.half + 1] = hh;
      g[G.half + 2] = 1 / hw;
      g[G.half + 3] = 1 / hh;
      if (simDt > 0) stepCount = (stepCount + 1) % 4096;
      g[G.misc] = stepCount;
      g[G.misc + 1] = depthUsable ? 1 : 0;
      // (The eye in a cabin: no volume on the cabin's own surfaces; volumes.ts VFX_CABIN_REACH, round picture-stability 4.)
      g[G.misc + 2] = frame.camera.kind === 'interior' ? VFX_CABIN_REACH : 0;
      g[G.misc + 3] = stabilityShaderBits(off);
      // The spray's measuring view (0 = the picture) and its drops' asymmetry (sprayLight.ts).
      g[G.spray] = SPRAY_VIEWS[sprayView];
      g[G.spray + 1] = data.splash.crown.sprayAsymmetry;
      const focusPose = focus ? frame.vesselPose(focus.id) : undefined;
      common.setProbe(PROBE_FOCUS, focusPose ? focusPose.originRelCam : v3.zero());
      common.upload();

      stats.plumeInstances = plumes.instanceCount;
      stats.lights = myLights.length;
      stats.particles = particles.alive;
      stats.spawned = particles.spawnedTotal;
      stats.smoke = smoke.active() ? 1 : 0;
      stats.trailSegments = trails.segments;
      stats.plasma = plasma.count;
      stats.fireballs = fireballs.count;
      stats.dustSheets = dust.count;
      stats.canopies = chutes.canopyCount;
      stats.foam = foam.count;
      stats.crowns = foam.crownCount;
      stats.smokeSource = smoke.sourceRate;
      stats.smokeBox = smoke.active() ? smoke.boxShare : 0;
      ctx.perf.counter('vfx.plumes', plumes.instanceCount);
      ctx.perf.counter('vfx.particles', particles.alive);
    },

    compute(frame, encoder) {
      if (!drawable) return;
      common.runProbes(frame, encoder);
      smoke.compute(frame, encoder);
      particles.compute(frame, encoder);
    },

    drawShadow(_frame, pass, cascade) {
      if (drawable) chutes.drawShadow(pass, cascade);
    },

    drawGBuffer(_frame, pass) {
      if (drawable) chutes.drawGBuffer(pass);
    },

    preTransparent(frame, encoder) {
      if (!drawable) return;
      const items: VolumeItem[] = [];
      for (let i = 0; i < plumes.instanceCount; i++) {
        const index = i;
        items.push({ distance: plumes.distance(i), draw: (pass) => plumes.draw(pass, index) });
      }
      items.push(...trails.items(), ...plasma.items(), ...fireballs.items(), ...dust.items(), ...foam.items());
      volumes.run(frame, encoder, items, smoke);
      stats.volumes = volumes.drawn;
    },

    drawTransparent(_frame, pass) {
      if (!drawable) return;
      smoke.drawGroundShadow(pass);
      volumes.draw(pass);
      foam.draw(pass);
      chutes.drawLines(pass);
      particles.draw(pass, volumes.image);
      if (volumes.hasImage || particles.alive > 0 || foam.count > 0 || chutes.canopyCount > 0) volumes.drawCeiling(pass);
    },

    // Busy until every pipeline exists and the noise is in (or a build has failed and been reported): the
    // harness waits for idle before a frame-exact capture, the app before it reveals a view.
    isIdle: () => common.settled(),

    dispose() {
      plumes.dispose();
      volumes.dispose();
      particles.dispose();
      smoke.dispose();
      trails.dispose();
      plasma.dispose();
      fireballs.dispose();
      dust.dispose();
      chutes.dispose();
      foam.dispose();
      common.dispose();
    },

    debug: {
      clusters: () =>
        placed.slice(0, plumes.instanceCount).map((pc) => ({
          key: pc.cluster.key,
          kind: pc.cluster.kind,
          lookId: pc.cluster.lookId,
          vesselId: pc.cluster.vesselId,
          thrust: pc.cluster.thrust,
          length: pc.cluster.length,
          radius: pc.cluster.radius,
          mergeDistance: pc.cluster.mergeDistance,
          nozzles: pc.cluster.nozzles.map((n) => ({
            exitRadius: n.exitRadius,
            eta: n.shape.eta,
            theta: n.shape.theta,
            lExp: n.shape.lExp,
            mixSlope: n.shape.mixSlope,
            mixDev: n.shape.mixDev,
            shockSpacing: n.shape.shockSpacing,
            cellAmp: n.shape.cellAmp,
            throttle: n.throttle,
          })),
        })),
      lights: () => myLights.map((l) => ({ ...l })),
      lightKeys: () => lightChoice.keys(),
      setLightMemory: (on) => {
        lightMemory = on;
        lightChoice.clear();
      },
      setVolumeDenoise: (on) => {
        volumes.denoised = on;
      },
      stabilitySwitches: () => [...off],
      setSprayView: (view) => {
        if (!(view in SPRAY_VIEWS)) throw new Error(`vfx: no spray view "${view}" (${Object.keys(SPRAY_VIEWS).join(', ')})`);
        sprayView = view;
      },
      plumeSlice: (instance, nozzle, x0, x1, rMax, width, height) => {
        if (!lastFrame) throw new Error('vfx: nothing has been rendered yet');
        return plumes.slice(lastFrame.frameBindGroup, instance, nozzle, x0, x1, rMax, width, height);
      },
      readParticles: () => particles.read(),
      stats: () => ({ ...stats }),
      domainKind: () => dom?.state.kind ?? null,
      domainVelocity: () => (domainVelocity ? { ...domainVelocity } : null),
      restartPipelines: (append = '') => common.reregister(append),
    },
  };
  return feature;
}

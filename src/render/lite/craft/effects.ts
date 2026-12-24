/**
 * What burns, smokes and glows in the lite renderer: flames of engines and thrusters from the same looks and actuation as the
 * full effects (render/vfx), smoke and dust as a few hundred puffs that stay where they were made on the turning body, the sheath
 * of an entry, explosions, the parachutes, and the lamps along runways. Each is one row of a pipeline; none has a pass of its own.
 */
import { isPresentableVessel } from '@/core/access/presentable';
import type { FrameContext, RenderContext, RenderFeature } from '@/core/contracts/render';
import type { SimEvent, SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { quat, v3, type Vec3, type Vec3Tuple } from '@/core/math';
import { drawnPlumeClusters, ShutdownClock } from '../../vfx/actuation';
import type { PlumeCluster } from '../../vfx/clusters';
import { loadVfxData, type VfxData } from '../../vfx/data';
import { plasmaColor, plasmaLuminance, reentryProxy } from '../../vfx/plasmaModel';
import { plumeLightIntensity } from '../../vfx/plumeModel';
import type { LiteRenderer } from '../renderer';
import { Canopies } from './canopies';
import { LiteLamps } from './lamps';

const MAX_PUFFS = 420;
/** A flame's pre-exposed light is held under this: past it a pixel is white whatever comes. */
const BRIGHTEST = 14;
const SHEATH_BRIGHTEST = 5;
/** Seconds between two puffs of one source. */
const PUFF_EVERY = 0.06;
/** A craft is followed by smoke while the air carries it, Pa. */
const TRAIL_PRESSURE = 9000;

interface Puff {
  bodyId: string;
  /** Body-fixed place and way. */
  at: Vec3;
  way: Vec3;
  born: number;
  life: number;
  size: number;
  grow: number;
  alpha: number;
  seed: number;
  colour: Vec3Tuple;
  /** Luminance of the fire in it when it is born, and how fast that goes, 1/s. */
  heat: number;
  cooling: number;
}

export interface EffectsOptions {
  /** Height of the ground over the datum in a body-fixed direction; null where it is not known. */
  groundHeight(bodyId: string, dir: Vec3): number | null;
}

export interface LiteEffectsFeature extends RenderFeature {
  readonly stats: { flames: number; puffs: number; canopies: number; lamps: number };
}

export function createLiteEffectsFeature(renderer: LiteRenderer, options: EffectsOptions): LiteEffectsFeature {
  let data: VfxData;
  let ctx: RenderContext;
  let canopies: Canopies;
  let lamps: LiteLamps;
  const clock = new ShutdownClock();
  const stats = { flames: 0, puffs: 0, canopies: 0, lamps: 0 };
  let puffs: Puff[] = [];
  let ut = NaN;
  let events: readonly SimEvent[] | null = null;
  /** Seconds each source still waits for its next puff. */
  const wait = new Map<string, number>();
  let dice = 1;
  /** Even numbers in 0..1 that repeat from start to start: a picture taken twice is the same picture. */
  const random = (): number => {
    dice = (dice * 16807) % 2147483647;
    return dice / 2147483647;
  };

  const puff = (p: Puff): void => {
    if (puffs.length >= MAX_PUFFS) puffs.shift();
    puffs.push(p);
  };

  /** How many puffs a source makes in this step. */
  const due = (key: string, dt: number): number => {
    let left = (wait.get(key) ?? 0) - dt;
    let n = 0;
    while (left <= 0 && n < 3) {
      left += PUFF_EVERY;
      n++;
    }
    wait.set(key, Math.max(left, 0));
    return n;
  };

  const flames = (frame: FrameContext, clusters: readonly PlumeCluster[], origin: Vec3, q: { x: number; y: number; z: number; w: number }): void => {
    const e = frame.exposure;
    for (const c of clusters) {
      const { look } = c;
      let light = 0;
      let at: Vec3 = origin;
      for (const n of c.nozzles) {
        const drive = Math.max(n.throttle, n.residual * 0.35);
        if (drive <= 0.002) continue;
        const { shape } = n;
        const pos = v3.add(origin, quat.rotate(q, n.posVes));
        const dir = quat.rotate(q, n.dirVes);
        const thin = 1 - shape.vacuum * (1 - look.core.vacuumGain);
        const length = Math.min(Math.max(Math.min(shape.visibleLength, n.front), n.exitRadius * 2), 700);
        const level = (l: number): number => Math.min(l * e * drive, BRIGHTEST);
        const core = level(look.core.luminance * thin * (1 + n.flash));
        const burn = level(look.afterburn.luminance * shape.oxygen + look.shear.luminance * shape.oxygen * 0.5 + look.smoke.glow);
        const tint = look.smoke.glow > look.afterburn.luminance ? look.smoke.glowColor : look.afterburn.color;
        renderer.effects.plume([
          pos.x, pos.y, pos.z, n.exitRadius,
          dir.x * length, dir.y * length, dir.z * length, shape.cellAmp * look.diamonds.gain,
          look.core.color[0] * core, look.core.color[1] * core, look.core.color[2] * core, Math.max(shape.coreLength, n.exitRadius),
          tint[0] * burn, tint[1] * burn, tint[2] * burn, Math.max(shape.afterLength, n.exitRadius),
          Math.max(shape.lExp, 1e-3), shape.tanTheta, shape.mixSlope, Math.max(shape.shockSpacing, n.exitRadius * 0.5),
        ]);
        stats.flames++;
        light += n.thrust * drive * (look.light.vacuum + (1 - look.light.vacuum) * shape.oxygen);
        at = v3.addScaled(pos, dir, n.exitRadius * 3);
      }
      if (light <= 0) continue;
      const intensity = plumeLightIntensity(look, light);
      const most = Math.max(...intensity);
      if (most < data.lights.minIntensity) continue;
      frame.lights.push({ kind: 'point', posRelCam: at, intensity, range: Math.min(Math.sqrt(most / data.lights.rangeIlluminance), data.lights.maxRange), radius: Math.max(c.radius * 0.5, 0.5) });
      const width = c.nozzles[0]!.exitRadius * 2 * Math.sqrt(c.nozzles.length);
      const distance = Math.max(v3.len(at), width);
      const covered = (width * Math.min(c.length, 20 * width)) / (distance * 2 * Math.tan(frame.camera.fovY / 2)) ** 2;
      renderer.core.addEmissiveHint(look.core.luminance * 0.12, Math.min(covered, 0.3));
    }
  };

  /** Smoke a flame throws up from the ground under it, or leaves in the air behind it. */
  const smoke = (frame: FrameContext, vessel: VesselSnapshot, clusters: readonly PlumeCluster[], dt: number): void => {
    const pose = frame.bodies.find((b) => b.id === vessel.bodyId);
    const def = ctx.defs.bodies[vessel.bodyId];
    if (!pose || !def) return;
    const place = frame.vesselPose(vessel.id)!;
    const toFixed = (rel: Vec3): Vec3 => v3.add(pose.cameraFixed, quat.rotateInv(pose.qFixedToRoot, rel));
    const turn = (d: Vec3): Vec3 => quat.rotateInv(pose.qFixedToRoot, d);
    for (const c of clusters) {
      if (c.kind !== 'engine' || c.thrust < 500) continue;
      const exit = toFixed(v3.add(place.originRelCam, quat.rotate(place.q, c.centreVes)));
      const axis = turn(quat.rotate(place.q, c.axisVes));
      const up = v3.normalize(exit);
      const width = c.nozzles[0]!.exitRadius * Math.sqrt(c.nozzles.length);
      const down = -v3.dot(axis, up);
      const ground = options.groundHeight(vessel.bodyId, up);
      const surface = ground === null ? null : def.radius + (def.ocean ? Math.max(ground, def.ocean.seaLevel) : ground);
      const height = surface === null ? Infinity : v3.len(exit) - surface;
      const reach = Math.min(width * 60, 400);
      const dusty = def.atmosphere ? c.look.ground.smoke : c.look.ground.dust;
      if (surface !== null && height < reach && down > 0.3 && dusty > 0) {
        const strength = dusty * (1 - Math.max(height, 0) / reach) * Math.min(1, c.thrust / 2e6 + 0.35);
        const foot = v3.scale(v3.normalize(v3.addScaled(exit, axis, Math.max(height, 0) / down)), surface);
        for (let i = due(`${c.key}|ground`, dt); i > 0; i--) {
          const a = random() * 2 * Math.PI;
          const e1 = v3.normalize(v3.cross(up, Math.abs(up.z) > 0.9 ? { x: 1, y: 0, z: 0 } : { x: 0, y: 0, z: 1 }));
          const e2 = v3.cross(up, e1);
          const out = v3.add(v3.scale(e1, Math.cos(a)), v3.scale(e2, Math.sin(a)));
          const size = width * (2.5 + 2 * random());
          const speed = (def.atmosphere ? 18 : 60) * (0.5 + random()) * Math.sqrt(width);
          const tone: Vec3Tuple = def.atmosphere ? [0.82, 0.81, 0.79] : [def.render.meanColor[0] * 1.6, def.render.meanColor[1] * 1.6, def.render.meanColor[2] * 1.6];
          puff({
            bodyId: vessel.bodyId,
            at: v3.addScaled(v3.addScaled(foot, out, width * 2), up, size * 0.5),
            way: v3.addScaled(v3.scale(out, speed), up, def.atmosphere ? 2 + 4 * random() : speed * 0.12),
            born: ut,
            life: def.atmosphere ? 7 + 8 * random() : 1.6,
            size,
            grow: size * (def.atmosphere ? 0.5 : 1.2),
            alpha: Math.min(0.75, strength),
            seed: random() * 10,
            colour: tone,
            heat: def.atmosphere ? c.look.afterburn.luminance * 0.004 * strength : 0,
            cooling: 3,
          });
        }
      } else if (c.ambientPressure > TRAIL_PRESSURE && c.look.trail.smoke > 0.05) {
        for (let i = due(`${c.key}|trail`, dt); i > 0; i--) {
          const back = random() * PUFF_EVERY * v3.len(vessel.aero.airVelocity);
          const size = width * 2.2;
          puff({
            bodyId: vessel.bodyId,
            at: v3.addScaled(v3.addScaled(exit, axis, Math.min(c.length, width * 40)), axis, back),
            way: v3.scale(axis, 6),
            born: ut,
            life: 9 + 5 * random(),
            size,
            grow: width * 1.6,
            alpha: 0.4 * c.look.trail.smoke,
            seed: random() * 10,
            colour: data.trail.smokeAlbedo,
            heat: c.look.smoke.glow * 0.004,
            cooling: 4,
          });
        }
      }
    }
  };

  const sheath = (frame: FrameContext, vessel: VesselSnapshot): void => {
    const { plasmaIntensity: k, heatFlux, airVelocity } = vessel.aero;
    const speed = v3.len(airVelocity);
    if (k < data.reentry.minIntensity || speed < 500) return;
    const pose = frame.vesselPose(vessel.id)!;
    const wind = v3.scale(airVelocity, -1 / speed);
    const proxy = reentryProxy(ctx.defs, vessel, quat.rotateInv(pose.q, wind));
    const colour = plasmaColor(data.reentry, speed);
    const luminance = plasmaLuminance(data.reentry, heatFlux, k);
    // (No brighter than leaves its colour and the shape of what is in it.)
    const level = Math.min(luminance * frame.exposure, SHEATH_BRIGHTEST);
    const centre = v3.add(pose.originRelCam, quat.rotate(pose.q, proxy.centreVes));
    const R = proxy.radius;
    const flicker = 0.9 + 0.1 * Math.sin(frame.realTime * 31) * Math.sin(frame.realTime * 17.3);
    // The layer before the blunt face, then the gas that streams past and closes behind.
    const front = v3.addScaled(centre, wind, -0.25 * R);
    renderer.effects.sprite([front.x, front.y, front.z, R * 2.1, ...colour, level * 0.9 * flicker, 2, 0, 0, 0]);
    const start = v3.addScaled(centre, wind, -0.12 * R);
    const length = R * (5 + 16 * k);
    renderer.effects.plume([
      start.x, start.y, start.z, R * 1.04,
      wind.x * length, wind.y * length, wind.z * length, 0,
      colour[0] * level * 0.5, colour[1] * level * 0.5, colour[2] * level * 0.5, length * 0.28,
      colour[0] * level * 0.5 * flicker, colour[1] * level * 0.35 * flicker, colour[2] * level * 0.3 * flicker, length * 0.8,
      R, 0.1, 0.05, R * 100,
    ]);
    const light = luminance * R * R * 1.2;
    frame.lights.push({ kind: 'point', posRelCam: v3.addScaled(centre, wind, -1.3 * R), intensity: [colour[0] * light, colour[1] * light, colour[2] * light], range: R * 30, radius: R });
    renderer.core.addEmissiveHint(luminance * 0.4, Math.min(0.3, ((3 * R) / Math.max(v3.len(centre), R) / (2 * Math.tan(frame.camera.fovY / 2))) ** 2));
  };

  /** Fire and smoke of what blew up, spray of what fell into the sea. */
  const happened = (frame: FrameContext, snapshot: SimSnapshot): void => {
    if (snapshot.events === events) return;
    events = snapshot.events;
    for (const ev of snapshot.events) {
      const vessel = snapshot.vessels.find((v) => v.id === ev.vesselId);
      const body = frame.bodies.find((b) => b.id === (vessel?.bodyId ?? snapshot.frame.origin.bodyId));
      if (!body) continue;
      const eye = frame.camera.positionRoot;
      const fixed = (root: Vec3): Vec3 => v3.add(body.cameraFixed, quat.rotateInv(body.qFixedToRoot, v3.sub(root, eye)));
      const inAir = (vessel?.aero.pressure ?? 0) > 10;
      if (ev.type === 'explosion' || (ev.type === 'partDestroyed' && vessel)) {
        const E = data.explosion;
        const energy = ev.type === 'explosion' ? ev.energy : E.partBurst.energy;
        const at = fixed(ev.type === 'explosion' ? ev.posRoot : v3.add(vessel!.rRoot, quat.rotate(vessel!.q, ev.posVes)));
        const radius = Math.min(E.maxRadius, Math.max(E.minRadius, E.radiusPerCbrtJoule * Math.cbrt(energy)));
        for (let i = 0; i < (ev.type === 'explosion' ? 16 : 5); i++) {
          const way = v3.normalize({ x: random() - 0.5, y: random() - 0.5, z: random() - 0.5 });
          const life = inAir ? 4 + 6 * random() : 0.8 + random();
          puff({ bodyId: body.id, at: v3.addScaled(at, way, radius * 0.3 * random()), way: v3.scale(way, radius * (0.3 + random())), born: ut, life, size: radius * (0.4 + 0.4 * random()), grow: radius * (inAir ? 0.35 : 1.5), alpha: 0.85, seed: random() * 10, colour: E.smokeAlbedo, heat: E.luminance, cooling: 2.5 });
        }
        frame.lights.push({ kind: 'point', posRelCam: v3.sub(ev.type === 'explosion' ? ev.posRoot : vessel!.rRoot, eye), intensity: E.color.map((c) => c * E.flashEfficacy * energy) as Vec3Tuple, range: 4000 });
      } else if ((ev.type === 'splash' || (ev.type === 'touchdown' && ev.surface === 'water')) && vessel && ev.speed > 1.5) {
        const at = fixed(vessel.rRoot);
        const up = v3.normalize(at);
        const size = Math.min(vessel.boundingRadius, 8);
        for (let i = 0; i < 18; i++) {
          const side = v3.normalize(v3.reject({ x: random() - 0.5, y: random() - 0.5, z: random() - 0.5 }, up));
          puff({ bodyId: body.id, at: v3.addScaled(at, side, size * 0.6), way: v3.addScaled(v3.scale(side, ev.speed * 0.5), up, ev.speed * (0.4 + 0.6 * random())), born: ut, life: 1.2 + random(), size: size * 0.35, grow: size * 0.5, alpha: 0.6, seed: random() * 10, colour: [0.9, 0.92, 0.95], heat: 0, cooling: 1 });
        }
      }
    }
  };

  const drawPuffs = (frame: FrameContext): void => {
    puffs = puffs.filter((p) => ut - p.born < p.life);
    const rows: { far: number; row: number[] }[] = [];
    for (const p of puffs) {
      const pose = frame.bodies.find((b) => b.id === p.bodyId);
      if (!pose) continue;
      const age = ut - p.born;
      // The air stops what it carries: the way goes to an end in about a second and a half.
      const air = (ctx.defs.bodies[p.bodyId]?.atmosphere ?? null) !== null;
      const s = air ? 1.4 * (1 - Math.exp(-age / 1.4)) : age;
      const up = v3.normalize(p.at);
      const at = v3.addScaled(v3.addScaled(p.at, p.way, s), up, air ? age * 1.2 : 0);
      const rel = quat.rotate(pose.qFixedToRoot, v3.sub(at, pose.cameraFixed));
      const t = age / p.life;
      const size = p.size + p.grow * Math.sqrt(age * p.life) * 0.8;
      const far = v3.len(rel);
      // A puff the eye is inside of would be a sheet over the whole picture.
      const near = Math.min(1, Math.max(0, (far - size * 0.3) / size));
      const alpha = p.alpha * Math.min(1, age * 6) * (1 - t) ** 1.2 * near;
      if (alpha < 0.004) continue;
      const heat = Math.min(p.heat * Math.exp(-age * p.cooling) * frame.exposure, BRIGHTEST);
      rows.push({ far, row: [rel.x, rel.y, rel.z, size, p.colour[0], p.colour[1], p.colour[2], alpha, 1, p.seed * 2 + age * 0.05, p.seed, heat] });
    }
    rows.sort((a, b) => b.far - a.far);
    for (const r of rows) renderer.effects.sprite(r.row);
    stats.puffs = rows.length;
  };

  return {
    id: 'effects',
    order: 20,
    stats,
    init(c) {
      ctx = c;
      data = loadVfxData(c.defs);
      canopies = new Canopies(renderer.meshes, c.defs, data);
      lamps = new LiteLamps(c.defs, options.groundHeight);
    },
    prepare(frame) {
      const { snapshot } = frame;
      const dt = snapshot.ut - ut;
      ut = snapshot.ut;
      // Time that ran backwards or leapt (another flight, a warp) leaves no smoke behind it.
      if (!(dt >= 0 && dt < 3)) {
        puffs = [];
        wait.clear();
      }
      const step = dt >= 0 && dt < 3 ? dt : 0;
      stats.flames = 0;
      clock.begin(snapshot.ut);
      happened(frame, snapshot);
      for (const vessel of snapshot.vessels) {
        const pose = frame.vesselPose(vessel.id);
        if (!pose || v3.len(pose.originRelCam) > 4e5 || !isPresentableVessel(ctx.defs, vessel)) continue;
        clock.observe(vessel);
        const clusters = drawnPlumeClusters(ctx.defs, data, vessel, frame.exposure, clock);
        if (frame.camera.insideVesselId !== vessel.id) sheath(frame, vessel);
        if (clusters.length === 0) continue;
        flames(frame, clusters, pose.originRelCam, pose.q);
        if (step > 0) smoke(frame, vessel, clusters, step);
      }
      clock.end();
      // (Before the puffs: smoke hides the lamps behind it.)
      stats.lamps = lamps.draw(frame, renderer.effects.sprite);
      drawPuffs(frame);
      canopies.update(frame, snapshot);
      stats.canopies = canopies.count;
    },
    drawShadow: (_frame, pass) => canopies.drawShadow(pass),
    drawGBuffer: (_frame, pass) => canopies.drawGBuffer(pass),
  };
}

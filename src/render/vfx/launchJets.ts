/**
 * WHAT BURNS OVER WHICH GROUND: from the engines of a frame to the jets that drive the launch cloud (billows.ts). A craft over
 * the flat of a pad blows into what that pad's definition says is there (its mount, its trench, its water), as far as its jet
 * meets it; round about a pad a jet blows on open ground. The cloud has one place, which stays with the turning body: the pad
 * or the first foot of a jet, until its gas is gone, or until something burns nearer to the eye and nothing here: then the gas
 * makes way first.
 */
import type { BodyDef, DefLibrary } from '@/core/contracts/defs';
import type { FrameContext } from '@/core/contracts/render';
import { padLocationOf, padsOf } from '@/core/defs/sites';
import { latLonToDir } from '@/core/geo/cubeSphere';
import { DEG, quat, v3, type Vec3, type Vec3Tuple } from '@/core/math';
import { jetReach, type CloudAir, type CloudJet, type CloudMount } from './billows';
import type { VfxData } from './data';
import type { PlacedCluster } from './plumes';
import { windAloft, windOf } from './wind';

/** Jets this far from the cloud's place are part of it, m. */
const TOGETHER = 1500;
/** Ground known about a pad, m from its middle: level with its flat, as far as what is told here goes. */
const ABOUT = 1200;
/** Another place is taken for the cloud only if it is nearer to the eye by this: from half-way it would go to and fro. */
const NEARER = 0.9;
/** Thinner air than this moves no gas that could be seen, kg/m^3. */
const NO_AIR = 1e-3;
/** One who comes to a craft that climbs from a pad: how long ago it may have left (s; about as long as a first stage burns), and how long it stood in its fire before. */
const LONG_AGO = 150;
const HELD = 3;
/** How far beside its pad one may seem to have left it, over its height by now. */
const ASTRAY = 0.1;
/** Longer than this between two pictures the page slept, s: what happened meanwhile is told anew, as to one who has just come. (After less the cloud takes the gap in one stride.) */
const SLEPT = 10;
/** A craft that has not burned for so long begins anew when it burns again, s. */
const OUT = 2;
/** So far above its mount a craft has left it, m; so little of its past is not worth telling, s. */
const OFF = 2;
const BRIEF = 0.2;

/** A place on the ground of a body: its direction and distance from the middle, in the axes of the turning body. */
interface Place {
  bodyId: string;
  dir: Vec3;
  radius: number;
}
interface Pad extends Place {
  /** Height of the mount and radius of the flat ground, m. */
  height: number;
  flat: number;
  /** In the axes of the pad. */
  mount: CloudMount;
}
/** The same place in a frame: ROOT axes, relative to the camera. */
export interface PlaceFrame {
  origin: Vec3;
  east: Vec3;
  north: Vec3;
  up: Vec3;
}

/** The light of the brightest flame, a line in the frame of the place, cd. */
export interface FlameLine {
  a: Vec3;
  b: Vec3;
  intensity: Vec3Tuple;
}

export interface Launch {
  frame: PlaceFrame;
  jets: CloudJet[];
  air: CloudAir;
  flame: FlameLine | null;
  /** Middle of what burns, on the ground. */
  foot: Vec3 | null;
  /** The place is another one than in the frame before. */
  moved: boolean;
  /** Another place wants the cloud: it goes there as soon as no gas is left here. */
  yields: boolean;
  /** The cloud is to begin anew with what burnt here before: how long ago the first was lit, and the jets at a time from then to now. */
  since: { seconds: number; jetsAt: (t: number) => CloudJet[] } | null;
}

/** What is known of a craft as long as it burns, wherever that is. */
interface Known {
  /** Where its engines are and how fast they go, in the axes of the turning body (null: it has been seen once), m, m/s. */
  at: Vec3;
  v: Vec3 | null;
  /** Seconds since it began to blow on this ground, and so has the pad's water run (null: it does not, or nobody saw it begin). */
  lit: number | null;
  /** The cloud has its gas. */
  told: boolean;
  seen: number;
}

/** One craft's engines together, ROOT axes. */
interface Burning {
  id: string;
  bodyId: string;
  known: Known;
  at: Vec3;
  axis: Vec3;
  thrust: number;
  flow: number;
  /** The same, weighted by how much smoke the propellant leaves. */
  sooty: number;
  radius: number;
  density: number;
  pressure: number;
}

/** A craft over a pad or open ground. */
interface Over {
  burning: Burning;
  place: Place;
  frame: PlaceFrame;
  /** Null: open ground. */
  pad: Pad | null;
  /** Where its jet meets the ground, ROOT axes, the way down there, and how high it is above its mount, m. */
  hit: Vec3;
  height: number;
  rise: number;
  /** It reaches the ground now; and how long ago it left it, s, if it climbs away. */
  blows: boolean;
  ago: number;
}

export class LaunchJets {
  private readonly pads: Pad[];
  private place: Place | null = null;
  private readonly known = new Map<string, Known>();
  private time = 0;
  /** The air of the place. */
  private air = { density: 0, pressure: 0 };

  constructor(private readonly defs: DefLibrary, private readonly data: VfxData) {
    const S = data.padSmoke;
    this.pads = Object.values(defs.sites).flatMap((site) =>
      padsOf(site).flatMap((pad): Pad[] => {
        const at = padLocationOf(site, pad.id);
        if (typeof at.padElevation !== 'number') return [];
        const s = pad.structures.find((q) => S.trenchModels.includes(q.model));
        const num = (k: string): number => Number(s?.params?.[k] ?? 0);
        const heading = (s?.headingDeg ?? 0) * DEG;
        const trench = num('halfWidth') > 0 && num('halfLength') > 0;
        // (Where the definition tells of no trench, the mount is taken to be as wide as it is high.)
        const mount: CloudMount = {
          x: s?.offsetEnu[0] ?? 0, z: s?.offsetEnu[1] ?? 0, dir: [Math.sin(heading), Math.cos(heading)], trench,
          reach: trench ? num('halfLength') : pad.mountHeight / 2, halfWidth: trench ? num('halfWidth') : pad.mountHeight / 2,
        };
        return [{ bodyId: site.bodyId, dir: latLonToDir(at.latDeg * DEG, at.lonDeg * DEG), radius: defs.bodies[site.bodyId]!.radius + at.padElevation, height: pad.mountHeight, flat: pad.flatRadius, mount }];
      }),
    );
  }

  clear(): void {
    this.place = null;
    this.known.clear();
  }

  /** `dt`: seconds since the frame before; `gas`: whether any of the cloud is left. */
  update(frame: FrameContext, clusters: readonly PlacedCluster[], dt: number, gas: boolean): Launch | null {
    this.time += dt;
    if (this.place && !hasBody(frame, this.place.bodyId)) this.clear();
    if (dt > SLEPT) this.forget();
    const over = this.burning(frame, clusters, dt).flatMap((b) => this.over(frame, b, dt) ?? []);
    for (const [id, k] of this.known) if (this.time - k.seen > OUT) this.known.delete(id);
    let at = this.place && this.frameOf(frame, this.place);
    const here = (): Over[] => over.filter((s) => s.place.bodyId === this.place!.bodyId && v3.dist(s.frame.origin, at!.origin) < TOGETHER);
    let near = at ? here() : [];
    let moved = false;
    let yields = false;
    if (near.length === 0) {
      const far = (s: { origin: Vec3 }): number => v3.len(s.origin);
      const next = over.sort((p, q) => far(p.frame) - far(q.frame))[0];
      if (next && (!at || !gas)) {
        this.place = next.place;
        this.air = groundAir(this.defs.bodies[next.place.bodyId]!);
        this.forget();
        at = next.frame;
        near = here();
        moved = true;
      } else if (!gas) this.place = null;
      else yields = next !== undefined && far(next.frame) < NEARER * far(at!);
    }
    if (!this.place || !at) return null;
    const body = this.defs.bodies[this.place.bodyId]!;
    const o = at;
    const toPlace = (rel: Vec3): Vec3 => inFrame(o, v3.sub(rel, o.origin));
    const wind = inFrame(o, quat.rotate(frame.bodyPose(body.id).qFixedToRoot, windAloft(windOf(body), this.place.dir)));
    const jets: CloudJet[] = [];
    const before: { seconds: number; jetAt: (t: number) => CloudJet }[] = [];
    let foot = v3.zero();
    let weight = 0;
    let densest = 0;
    const D = this.data.padSmoke;
    for (const s of near) {
      const b = s.burning;
      const k = b.known;
      const hit = toPlace(s.hit);
      // (The axes of two places so near each other are the same.)
      const under = s.pad && toPlace(v3.add(s.frame.origin, v3.add(v3.scale(s.frame.east, s.pad.mount.x), v3.scale(s.frame.north, s.pad.mount.z))));
      const mount = under && { ...s.pad!.mount, x: under.x, z: under.z };
      const stood = s.pad?.height ?? 0;
      const jet = (climb: number, lit: number, { x, z }: Vec3): CloudJet => ({
        key: b.id, x, z, height: stood + climb, climb: mount ? Math.max(0, climb) : 0, radius: b.radius, thrust: b.thrust, speed: b.thrust / b.flow,
        soot: b.sooty * D.smoke.yield,
        steam: !mount ? 0 : b.sooty * D.steam.yield * Math.min(1, lit / D.deluge.ramp) * (lit < D.deluge.duration ? 1 : Math.exp((D.deluge.duration - lit) / 2)),
        mount,
      });
      if (!k.told) {
        // How long ago one left that is found in the air shows in its next frame.
        if (s.rise > OFF && !k.v) continue;
        k.told = true;
        k.lit ??= s.ago < Infinity ? s.ago + HELD : 0;
        const seconds = Math.min(k.lit, LONG_AGO + HELD);
        const flight = Math.min(s.ago, seconds);
        const jetAt = (t: number): CloudJet => {
          const part = Math.max(0, 1 + t / flight);
          return s.ago < Infinity && under ? jet(s.rise * part ** 2, seconds + t, v3.lerp(under, hit, part ** 3)) : jet(s.height - stood, seconds + t, hit);
        };
        // (Only of what burns now: the gas of engines that were cut before anybody looked is not there.)
        if (seconds > BRIEF && (!gas || dt > SLEPT)) before.push({ seconds, jetAt });
      }
      if (!s.blows) continue;
      jets.push(jet(s.height - stood, k.lit ?? 0, hit));
      foot = v3.addScaled(foot, { x: hit.x, y: 0, z: hit.z }, b.flow);
      weight += b.flow;
      // (Of several the lowest is in the air of the ground.)
      if (b.density > densest) { densest = b.density; this.air = { density: b.density, pressure: b.pressure }; }
    }
    return {
      frame: at, jets, moved, yields,
      since: before.length > 0 ? { seconds: Math.max(...before.map((q) => q.seconds)), jetsAt: (t) => before.filter((q) => t > -q.seconds).map((q) => q.jetAt(t)) } : null,
      air: { ...this.air, gravity: body.mu / this.place.radius ** 2, wind: [wind.x, wind.z] },
      flame: this.flame(clusters, toPlace), foot: weight > 0 ? v3.scale(foot, 1 / weight) : null,
    };
  }

  /** The cloud there is has the gas of none of them. */
  private forget(): void {
    for (const k of this.known.values()) k.told = false;
  }

  private burning(frame: FrameContext, clusters: readonly PlacedCluster[], dt: number): Burning[] {
    const by = new Map<string, PlacedCluster[]>();
    for (const pc of clusters) {
      const c = pc.cluster;
      if (c.kind !== 'engine' || !(c.look.ground.smoke > 0) || !(c.massFlow > 0) || !(c.thrust > 0)) continue;
      const list = by.get(c.vesselId);
      if (list) list.push(pc);
      else by.set(c.vesselId, [pc]);
    }
    const out: Burning[] = [];
    for (const [id, list] of by) {
      const vessel = frame.snapshot.vessels.find((v) => v.id === id);
      if (!vessel || !hasBody(frame, vessel.bodyId) || !this.defs.bodies[vessel.bodyId]!.atmosphere) continue;
      let thrust = 0, flow = 0, sooty = 0;
      let at = v3.zero();
      let axis = v3.zero();
      for (const pc of list) {
        const c = pc.cluster;
        thrust += c.thrust;
        flow += c.massFlow;
        sooty += c.massFlow * c.look.ground.smoke;
        at = v3.addScaled(at, pc.originRelCam, c.thrust);
        axis = v3.addScaled(axis, pc.axisX, c.thrust);
      }
      at = v3.scale(at, 1 / thrust);
      // How wide the jets stand together: the middle square of each one's own width and its way from the middle.
      let wide = 0;
      for (const pc of list) {
        const own = pc.cluster.merged?.exitRadius ?? Math.max(...pc.cluster.nozzles.map((n) => n.exitRadius));
        wide += (pc.cluster.thrust / thrust) * (own * own + v3.lenSq(v3.sub(pc.originRelCam, at)));
      }
      const pose = frame.bodyPose(vessel.bodyId);
      const now = quat.rotateInv(pose.qFixedToRoot, v3.sub(at, pose.centerRelCam));
      let known = this.known.get(id);
      if (!known) this.known.set(id, (known = { at: now, v: null, lit: null, told: false, seen: 0 }));
      else if (dt > 0) {
        // (Asleep nobody saw it gather speed: it is as much faster now than in the mean as it was slower then.)
        const mean = v3.scale(v3.sub(now, known.at), 1 / dt);
        known.v = dt > SLEPT && known.v ? v3.addScaled(v3.scale(mean, 2), known.v, -1) : mean;
      }
      known.at = now;
      known.seen = this.time;
      out.push({ id, bodyId: vessel.bodyId, known, at, axis: v3.normalize(axis), thrust, flow, sooty, radius: Math.sqrt(wide), density: vessel.aero.airDensity, pressure: vessel.aero.pressure });
    }
    return out;
  }

  /** The ground a craft's jet meets, or has left: that of the nearest pad, or the open ground about it. */
  private over(frame: FrameContext, b: Burning, dt: number): Over | null {
    const { centerRelCam, qFixedToRoot } = frame.bodyPose(b.bodyId);
    const k = b.known;
    const axis = quat.rotateInv(qFixedToRoot, b.axis);
    const reach = b.density > NO_AIR ? jetReach(b.thrust, b.density) : 0;
    let best: Omit<Over, 'burning' | 'frame' | 'hit'> & { foot: Vec3 } | null = null;
    let least = Infinity;
    for (const pad of this.pads) {
      if (pad.bodyId !== b.bodyId) continue;
      const up = v3.dot(k.at, pad.dir) - pad.radius;
      if (up <= 0) continue;
      const down = -v3.dot(axis, pad.dir);
      const height = up / Math.max(down, 0.3);
      const middle = v3.scale(pad.dir, pad.radius);
      const foot = v3.addScaled(k.at, axis, height);
      const beside = v3.dist(foot, middle);
      const blows = down > 0.3 && height < reach && beside < ABOUT;
      // One that has climbed away is of interest only where the cloud has not got its gas. From rest it climbs as the square of the
      // time; and as it leans over more and more, it gets away to the side as the cube: its pad lies a third of the time back.
      const rise = up - pad.height;
      const climbs = k.v ? v3.dot(k.v, pad.dir) : 0;
      const ago = climbs > 1 && rise > OFF ? (2 * rise) / climbs : Infinity;
      const back = v3.sub(ago < Infinity ? v3.addScaled(k.at, k.v!, -ago / 3) : k.at, middle);
      const off = v3.len(v3.reject(back, pad.dir));
      const left = !k.told && rise > OFF && (k.v ? ago < LONG_AGO && off < pad.flat + ASTRAY * up : off < pad.flat);
      const far = left ? off : beside;
      if (!(blows || left) || far >= least) continue;
      least = far;
      best = left || beside < pad.flat
        ? { place: pad, pad, foot: beside < pad.flat ? foot : middle, height, rise, blows, ago: left ? ago : Infinity }
        : { place: { bodyId: pad.bodyId, dir: v3.normalize(foot), radius: v3.len(foot) }, pad: null, foot, height, rise: 0, blows, ago: Infinity };
    }
    if (!best) k.lit = null;
    else if (k.lit !== null) k.lit += dt;
    else if (best.blows && k.v && best.ago === Infinity) k.lit = 0;
    return best && { ...best, burning: b, frame: this.frameOf(frame, best.place), hit: v3.add(centerRelCam, quat.rotate(qFixedToRoot, best.foot)) };
  }

  private frameOf(frame: FrameContext, p: Place): PlaceFrame {
    const pose = frame.bodyPose(p.bodyId);
    const e = v3.cross(v3.unitZ(), p.dir);
    const east = v3.lenSq(e) < 1e-12 ? v3.unitY() : v3.normalize(e);
    const turn = (v: Vec3): Vec3 => quat.rotate(pose.qFixedToRoot, v);
    return { origin: v3.add(pose.centerRelCam, turn(v3.scale(p.dir, p.radius))), east: turn(east), north: turn(v3.cross(p.dir, east)), up: turn(p.dir) };
  }

  /** The flame that lights this place the most. */
  private flame(clusters: readonly PlacedCluster[], toPlace: (rel: Vec3) => Vec3): FlameLine | null {
    let best: FlameLine | null = null;
    let most = 0;
    for (const pc of clusters) {
      const c = pc.cluster;
      const li = c.look.light;
      const power = li.efficacy * c.thrust;
      const far = v3.len(toPlace(pc.originRelCam));
      const here = power / (TOGETHER ** 2 / 100 + far ** 2);
      if (c.kind !== 'engine' || !(here > most) || far > 20 * TOGETHER) continue;
      most = here;
      let core = c.merged?.shape.coreLength ?? 0;
      let exit = 0;
      for (const n of c.nozzles) { core = Math.max(core, n.shape.coreLength); exit = Math.max(exit, n.exitRadius); }
      const a = toPlace(v3.addScaled(pc.originRelCam, pc.axisX, exit));
      let b = toPlace(v3.addScaled(pc.originRelCam, pc.axisX, exit + 1.2 * core));
      // (It ends on the ground.)
      if (b.y < 0 && a.y > 0) b = v3.addScaled(a, v3.sub(b, a), a.y / (a.y - b.y));
      best = { a, b, intensity: [li.color[0] * power, li.color[1] * power, li.color[2] * power] };
    }
    return best;
  }
}

/** East, up and north of a vector of ROOT axes. */
export function inFrame(f: PlaceFrame, d: Vec3): Vec3 {
  return { x: v3.dot(d, f.east), y: v3.dot(d, f.up), z: v3.dot(d, f.north) };
}

const hasBody = (frame: FrameContext, id: string): boolean => frame.snapshot.bodies.some((b) => b.id === id);

/** The air over the ground of a body by its definition, for one who comes when what burnt there is high above it. */
function groundAir({ atmosphere: a }: BodyDef): { density: number; pressure: number } {
  if (!a) return { density: 0, pressure: 0 };
  if (a.model === 'ussa76') return { density: 1.225, pressure: 101325 };
  const foot = a.table?.[0];
  return { density: foot?.rho ?? a.rho0 ?? 0, pressure: foot?.p ?? a.p0 ?? 0 };
}

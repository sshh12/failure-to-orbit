/**
 * Vessel interaction, from the snapshot only: what each craft in the water does to it (its white water, its wake and its
 * waves: wakeMap.ts), the quiet water at the waterline of one that is no hull, the box its shadow and its image are sought in,
 * splash ripples from 'splash' / water 'touchdown' events, and the 'ocean.wetness' slots for hull shading.
 *
 * A ship that is no vessel but one of the world's own things (`SimSnapshot.standing`) is in the water like any other. Nobody
 * says how fast such a thing goes: two pictures of it do.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { HullModuleDef } from '@/core/contracts/machines';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import { OCEAN_WETNESS_BYTES, OCEAN_WETNESS_SLOTS, type FrameContext, type RenderContext } from '@/core/contracts/render';
import type { BodySnapshot, PartSnapshot, SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import type { StandingSnapshot } from '@/core/contracts/viewer';
import { oceanSwellHeight } from '@/core/geo/oceanSwell';
import { quat, TWO_PI, v3, type Quat, type Vec3 } from '@/core/math';
import { outlineOf, Ribs, roundOutline, Track, TRACK_POINTS, UNDER_WAY, wakeRibs, type HullOutline, type HullPose } from '../shared/wake';
import type { OceanTunables } from './params';
import type { OceanPipelines } from './pipelines';
import { chartCoords, chartDir, type ChartReference, type OceanChart } from './nearField';
import { MAX_RIPPLES, MAX_VESSELS } from './shaders/waves';
import type { OceanRippleSource, OceanVesselZone } from './uniforms';
import { NO_WAKES, WAKE_STACKS, WAKE_TEXELS, WakeMap, wakeStack, type WakeWindows } from './wakeMap';

/** A craft this many of its own radii over the water is near enough to be mirrored in it and to be wetted by it. */
const NEAR_RADII = 3;
/** So many wakes are painted, those that show most; one that did stays before another until that shows so much more. */
const MAX_WAKES = 4;
const STAYS = 1.3;
/** The speed of a thing of the world is taken over this time at least, s; a ship that would be faster than this, m/s, has been put elsewhere. */
const PACE_OVER = 0.25;
const NO_SHIP = 100;
/** Canopies are still coming down so long after they were let go or their craft has touched down, s. */
const CANOPIES_FALL = 15;

/** What a craft is made of and how it is turned (ROOT). */
type Hulled = Pick<VesselSnapshot, 'boundingRadius' | 'q'> & { parts: readonly PartSnapshot[] };

/** A craft as the sea takes it: a vessel, or a ship of the world's own. */
interface Craft extends Hulled {
  /** By which its pose is known to the frame; of a ship of the world, by which she stays known when somebody takes her. */
  id: string;
  craft?: string;
  /** Its time, s: the world's own things go by the world's clock, also while the pilot's runs ahead, faster or not at all. */
  ut: number;
  /** From the middle of the body, m, and its velocity over the body and the rate of its turn against it, m/s and rad/s: all in the body's axes. */
  pos: Vec3;
  velocity: Vec3;
  spin: Vec3;
  /** False until two pictures of a thing of the world have said how it moves. */
  known: boolean;
  submersion: number;
  splashed: boolean;
  grounded: boolean;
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
export function hullRadius(v: Hulled, parts: DefLibrary['parts']): number {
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
export function waterlineRadius(v: Hulled, parts: DefLibrary['parts'], upRoot: Vec3): number {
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

/** The part of a craft that is a ship's hull, with its figures; null for a craft that is no ship. */
function hullOf(v: Pick<Hulled, 'parts'>, parts: DefLibrary['parts']): { part: PartSnapshot; module: HullModuleDef } | null {
  for (const part of v.parts) {
    const module = parts[part.def]?.modules.find((m): m is HullModuleDef => m.type === 'hull');
    if (module) return { part, module };
  }
  return null;
}

/**
 * How far a craft reaches along `axis` (unit, ROOT) both ways from its origin, m: the envelopes of its parts as they are turned
 * (a form's box, or the cylinder of a part without one).
 */
function reachOf(v: Hulled, parts: DefLibrary['parts'], axis: Vec3): [number, number] {
  const a = quat.rotateInv(v.q, axis);
  let from = Infinity;
  let to = -Infinity;
  for (const p of v.parts) {
    const def = parts[p.def];
    if (!def) continue;
    const d = quat.rotateInv(p.localRot, a);
    const box = def.form?.envelope;
    const { radius, yMin, yMax } = def.bounds;
    const middle = v3.dot(p.localPos, a) + (box ? ((box.min[0] + box.max[0]) * d.x + (box.min[1] + box.max[1]) * d.y + (box.min[2] + box.max[2]) * d.z) / 2 : ((yMin + yMax) / 2) * d.y);
    const half = box
      ? ((box.max[0] - box.min[0]) * Math.abs(d.x) + (box.max[1] - box.min[1]) * Math.abs(d.y) + (box.max[2] - box.min[2]) * Math.abs(d.z)) / 2
      : radius * Math.sqrt(Math.max(0, 1 - d.y * d.y)) + ((yMax - yMin) / 2) * Math.abs(d.y);
    from = Math.min(from, middle - half);
    to = Math.max(to, middle + half);
  }
  return to > from ? [from, to] : [-v.boundingRadius, v.boundingRadius];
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
  /** The map of wakes this frame. */
  wakes: WakeWindows;
  /** Something is in the air here that may throw its shadow on the sea far from every craft in it. */
  aloft: boolean;
}

/** A craft in or low over the water, as the water sees it. */
interface CraftAtWater {
  v: Craft;
  /** By which its track is known: of a ship, whoever sails her. */
  key: string;
  /** Radius of the sphere about its origin, and of what meets the water. */
  hull: number;
  waterline: number;
  dirFixed: Vec3;
  /** Its origin, its lowest and its highest point over the water, and the water over the reference radius. */
  height: number;
  low: number;
  top: number;
  water: number;
  /** Its ship's hull; the outline of that at the water, or of the round hole any other craft lies in; whether it lies in the water. */
  ship: boolean;
  outline: HullOutline;
  /** Of a ship: a point of the still sea's line on her side, from her origin, and the way up her side (ROOT). */
  side: { at: Vec3; up: Vec3 } | null;
  afloat: boolean;
  pose: HullPose;
}

export class OceanVessels {
  private ripples: Ripple[] = [];
  private wet = new Map<string, WetState>();
  /** What each craft has left in the water. Kept while the near sea is not drawn, and begun from how a ship moves when it is first met. */
  private tracks = new Map<string, Track>();
  /** The world's ships as they were seen last, by craft: where in the body's axes, and what of their way that said. */
  private seen = new Map<string, { ut: number; pos: Vec3; q: Quat; velocity: Vec3; spin: Vec3; known: boolean }>();
  /** Those whose wakes showed most in the last picture. */
  private leading: string[] = [];
  /** Outlines of the hulls of the library, by part. */
  private outlines = new Map<string, HullOutline | null>();
  private aloft = false;
  /** When canopies near the eye were last seen to carry a craft, s. */
  private canopies = -Infinity;
  /** The world's own clock as the ships of the world were drawn by it last, s; whether the pilot is on another. */
  private world = 0;
  private apart = false;
  private readonly ribs = new Ribs();
  readonly wakeMap: WakeMap;
  readonly wetness: GPUBuffer;
  private readonly wetData = new ArrayBuffer(OCEAN_WETNESS_BYTES);
  /** Slots filled in 'ocean.wetness' by the latest update. */
  wetSlots = 0;

  constructor(
    private readonly ctx: RenderContext,
    pipes: OceanPipelines,
  ) {
    const device = ctx.device;
    this.wakeMap = new WakeMap(ctx, pipes);
    this.wetness = device.createBuffer({ label: 'ocean.wetness', size: OCEAN_WETNESS_BYTES, usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(this.wetness, 0, this.wetData);
  }

  /** What is about on this body that the sea may have to do with: the vessels, and the ships of the world. */
  private crafts(s: SimSnapshot, body: BodySnapshot): Craft[] {
    const fixed = (a: Vec3): Vec3 => quat.rotateInv(body.qFixedToRoot, a);
    const out: Craft[] = s.vessels.flatMap((v) =>
      v.bodyId !== body.id
        ? []
        : {
            id: v.id,
            ut: s.ut,
            parts: v.parts,
            q: v.q,
            boundingRadius: v.boundingRadius,
            pos: fixed(v.r),
            velocity: fixed(v3.sub(v.v, v3.cross(body.spinRoot, v.r))),
            spin: fixed(v3.sub(quat.rotate(v.q, v.w), body.spinRoot)),
            known: true,
            submersion: v.contact.waterSubmersion,
            splashed: v.situation === 'splashed',
            grounded: v.contact.anyContact || v.situation === 'landed',
          },
    );
    const { parts } = this.ctx.defs;
    const { apart } = this;
    this.readWorld(s);
    // (From one clock to the other the ships go on without a leap, the time does not: how they move is not to be told from it.)
    if (apart !== this.apart) for (const [id, was] of this.seen) this.seen.set(id, { ...was, ut: Infinity });
    const ut = this.world;
    for (const thing of s.standing ?? []) {
      // (What is no ship stands on the ground or on a deck, out of the sea's reach.)
      if (thing.body !== body.id || !hullOf(thing, parts)) continue;
      out.push({ id: thing.craft, craft: thing.craft, ut, parts: thing.parts, q: thing.poseRoot.q, boundingRadius: thing.radius, submersion: 0, splashed: false, grounded: false, ...this.pace(thing, body, ut) });
    }
    for (const id of this.seen.keys()) if (!s.standing?.some((t) => t.craft === id)) this.seen.delete(id);
    return out;
  }

  /**
   * The time the things of the world are shown at, s: the pilot's, but the world's own for a pilot on a clock of their own; and
   * while a page that has lost its line knows no clock they stand still (client/net/standing.ts).
   */
  private readWorld({ ut, time: { clockId, clockKind, offset, liveTick } }: SimSnapshot): void {
    if (clockId === null && this.apart) return;
    this.apart = clockKind !== 'live' && offset !== 0;
    this.world = this.apart ? liveTick / TICKS_PER_SECOND : ut;
  }

  /** Where a thing of the world is in the body's axes, and how it moves there, from where it was. */
  private pace(thing: StandingSnapshot, body: BodySnapshot, ut: number): Pick<Craft, 'pos' | 'velocity' | 'spin' | 'known'> {
    const pos = quat.rotateInv(body.qFixedToRoot, v3.sub(thing.poseRoot.p, body.rRoot));
    const q = quat.mul(quat.conj(body.qFixedToRoot), thing.poseRoot.q);
    let was = this.seen.get(thing.craft);
    if (was && v3.dist(pos, was.pos) > NO_SHIP * (was.ut === Infinity ? 1 : Math.abs(ut - was.ut)) + 1) was = undefined;
    if (!was) this.seen.set(thing.craft, (was = { ut, pos, q, velocity: v3.zero(), spin: v3.zero(), known: false }));
    // (The clock was set back a little and she is where she was: she goes on as she did.)
    else if (ut < was.ut) this.seen.set(thing.craft, (was = { ...was, ut, pos, q }));
    else if (ut - was.ut >= PACE_OVER || (!was.known && ut > was.ut)) {
      const per = 1 / (ut - was.ut);
      const turn = quat.mul(q, quat.conj(was.q));
      const next = { ut, pos, q, velocity: v3.scale(v3.sub(pos, was.pos), per), spin: v3.scale({ x: turn.x, y: turn.y, z: turn.z }, 2 * per * Math.sign(turn.w || 1)), known: true };
      this.seen.set(thing.craft, next);
      was = next;
    }
    return { pos, velocity: was.velocity, spin: was.spin, known: was.known };
  }

  /** The craft whose hull is in or close to the water of this body: the one the view follows first, then the nearest. */
  private atWater(frame: FrameContext, t: OceanTunables, seaLevel: number, bodyId: string): CraftAtWater[] {
    this.aloft = false;
    const now = frame.snapshot.ut;
    if (this.canopies > now) this.canopies = -Infinity;
    const body = frame.snapshot.bodies.find((b) => b.id === bodyId);
    if (!body) return [];
    const { parts } = this.ctx.defs;
    const eye = frame.bodyPose(bodyId).cameraFixed;
    const out: CraftAtWater[] = [];
    for (const v of this.crafts(frame.snapshot, body)) {
      const r = v3.len(v.pos);
      const dirFixed = v3.scale(v.pos, 1 / r);
      const water = physicsWaterHeight(t, seaLevel, dirFixed, now);
      const height = r - t.radius - water;
      const hull = hullRadius(v, parts);
      if (v.submersion <= 0 && !v.grounded && v3.dist(v.pos, eye) < t.fadeEnd && v.parts.some((p) => p.modules.some((m) => m.type === 'parachute' && m.inflation > 0))) this.canopies = now;
      if (height > hull * NEAR_RADII && v.submersion <= 0 && !v.splashed) {
        if (!v.grounded && v3.dist(v.pos, eye) < t.fadeEnd) this.aloft = true;
        continue;
      }
      const waterline = waterlineRadius(v, parts, quat.rotate(body.qFixedToRoot, dirFixed));
      out.push({ v, hull, waterline, dirFixed, height, water, ...this.lies(v, body, t, seaLevel, dirFixed, height, waterline, now) });
    }
    if (now - this.canopies < CANOPIES_FALL) this.aloft = true;
    // (The craft the viewer sits in, or the one it watches: `followedVesselId`.)
    const first = (w: CraftAtWater): number => (w.v.id === frame.snapshot.followedVesselId ? 0 : v3.dist(w.v.pos, eye));
    return out.sort((a, b) => first(a) - first(b));
  }

  /**
   * How a craft lies in the water and moves through it. A ship is in it while its keel is under water, anything else while it is
   * wet, and neither once the sea has closed over it.
   */
  private lies(v: Craft, body: BodySnapshot, t: OceanTunables, seaLevel: number, dir: Vec3, height: number, waterline: number, ut: number): Pick<CraftAtWater, 'key' | 'low' | 'top' | 'ship' | 'outline' | 'side' | 'afloat' | 'pose'> {
    const hull = hullOf(v, this.ctx.defs.parts);
    const own = hull && this.outlineOfPart(hull.part.def, hull.module);
    const fixed = (a: Vec3): Vec3 => quat.rotateInv(body.qFixedToRoot, a);
    const along = (a: Vec3): Vec3 => v3.reject(a, dir);
    const velocity = along(v.velocity);
    const speed = v3.len(velocity);
    const rise = v3.dot(v.velocity, dir) - (physicsWaterHeight(t, seaLevel, dir, ut + 0.5) - physicsWaterHeight(t, seaLevel, dir, ut - 0.5));
    const turning = v3.dot(v.spin, dir);
    let at = v.pos;
    let afloat = v.submersion > 0 || v.splashed;
    // What is round points the way it drifts.
    let ahead = speed > UNDER_WAY ? velocity : along(Math.abs(dir.z) < 0.9 ? { x: 0, y: 0, z: 1 } : { x: 1, y: 0, z: 0 });
    if (hull && own) {
      const place = fixed(quat.rotate(v.q, hull.part.localPos));
      at = v3.add(v.pos, place);
      afloat = height + v3.dot(place, dir) < own.draught;
      ahead = along(fixed(quat.rotate(v.q, quat.rotate(hull.part.localRot, { x: 0, y: 1, z: 0 }))));
    }
    // (Up and down the upright sides of a ship the water slides; anything else pushes it aside.)
    const through = own ? speed : Math.hypot(speed, rise);
    const [low, high] = reachOf(v, this.ctx.defs.parts, quat.rotate(body.qFixedToRoot, dir));
    return {
      key: v.craft ?? (hull && own ? hull.part.craftId : v.id),
      low: height + low,
      top: height + high,
      ship: own !== null,
      outline: own ?? roundOutline(waterline, waterline),
      side: hull && own ? { at: quat.rotate(v.q, hull.part.localPos), up: quat.rotate(v.q, quat.rotate(hull.part.localRot, { x: 0, y: 0, z: 1 })) } : null,
      afloat: afloat && height + high > 0 && Number.isFinite(through + turning),
      pose: { at: v3.scale(v3.normalize(at), t.seaRadius), up: dir, ahead: v3.normalize(ahead), velocity, turning: own ? turning : 0, through, ut: v.ut },
    };
  }

  private outlineOfPart(id: string, module: HullModuleDef): HullOutline | null {
    let o = this.outlines.get(id);
    if (o === undefined) {
      const solids = (this.ctx.defs.parts[id]?.form?.solids ?? []).flatMap((s) => (s.kind === 'hull' && !s.on && !s.when ? [s] : []));
      o = outlineOf(solids, 0, module.waterline.draught);
      this.outlines.set(id, o);
    }
    return o;
  }

  /** Every craft's track goes on, or fades where the craft is out of the water. */
  private follow(list: readonly CraftAtWater[], s: SimSnapshot): void {
    const afloat = new Set<string>();
    for (const w of list) {
      if (!w.afloat || !w.v.known) continue;
      afloat.add(w.key);
      let track = this.tracks.get(w.key);
      if (!track) this.tracks.set(w.key, (track = new Track(w.outline, w.ship)));
      track.outline = w.outline;
      track.move(w.pose);
    }
    const there = new Map<string, number>((s.standing ?? []).map((t) => [t.craft, this.world]));
    for (const v of s.vessels) for (const id of [v.id, ...v.parts.map((p) => p.craftId)]) there.set(id, s.ut);
    for (const [key, track] of this.tracks) {
      const ut = there.get(key);
      if (ut === undefined) this.tracks.delete(key);
      else if (!afloat.has(key)) track.lift(ut);
    }
  }

  /**
   * The wakes that show: of the craft the view follows, then of those that fill most of the view from `eye` (body-fixed); and the
   * windows they are painted in, about the place of them all and those of the first two hulls that are next to the eye.
   */
  private wakes(frame: FrameContext, t: OceanTunables, eye: Vec3, chart: OceanChart, ref: ChartReference, texels: number, arms: boolean): WakeWindows {
    const { ribs } = this;
    ribs.clear();
    const { followedVesselId, vessels } = frame.snapshot;
    const own = vessels.find((v) => v.id === followedVesselId);
    const shown: { track: Track; next: Vec3; away: number; id: string; size: number }[] = [];
    for (const [id, track] of this.tracks) {
      const hull = track.ways[0]?.points[0];
      if (!hull) continue;
      const along = v3.sub(hull.lead, hull.at);
      const next = v3.addScaled(hull.at, along, Math.min(1, Math.max(0, v3.dot(v3.sub(eye, hull.at), along) / v3.lenSq(along))));
      const away = Math.max(v3.dist(eye, next), 1);
      const rank = this.leading.indexOf(id);
      // (Beyond the near sea nothing of it would show, however far back its track reaches.)
      if (away < t.fadeEnd + track.spacing * TRACK_POINTS) shown.push({ track, next, away, id, size: own && (id === own.id || own.parts.some((p) => p.craftId === id)) ? Infinity : (v3.len(along) / away) * STAYS ** (this.leading.length - (rank < 0 ? this.leading.length : rank)) });
    }
    shown.sort((a, b) => b.size - a.size);
    const on = (p: Vec3): { x: number; y: number } | null => {
      const xy = chartCoords(chart, p);
      return xy && { x: xy.x - ref.x, y: xy.y - ref.y };
    };
    // (Of a pixel in the middle of the picture, rad.)
    const pixel = 2 / (frame.projUnjittered[5]! * frame.displaySize[1]);
    const painted: typeof shown = [];
    for (const w of shown) {
      const before = ribs.count;
      wakeRibs(ribs, w.track, on, t.gravity, arms);
      if (ribs.count > before) painted.push(w);
      if (painted.length === MAX_WAKES) break;
    }
    this.leading = painted.map((w) => w.id);
    const stacks: WakeWindows['stacks'] = [];
    for (const { next, away } of painted.length > 0 ? [nextTo(eye, painted.map((w) => w.track)), ...painted] : []) {
      const middle = stacks.length < WAKE_STACKS.length && chartCoords(chart, next);
      if (!middle) break;
      // (A hull in the middle of the first stack needs none of its own.)
      if (stacks[0] && Math.hypot(middle.x - ref.x - stacks[0].x, middle.y - ref.y - stacks[0].y) < (texels / 8) * stacks[0].texel) continue;
      stacks.push(wakeStack(middle.x, middle.y, away * pixel, texels, WAKE_STACKS[stacks.length]!, ref));
    }
    return stacks.length > 0 ? { size: texels, arms, stacks } : NO_WAKES;
  }

  /**
   * Per-frame CPU work. `chart` / `ref` describe the near field (null when it is inactive: wetness is still
   * published for vessels at the water, which the mesh system applies at any distance, and every craft's track goes on).
   * `texels`: along a side of a window of the wakes' map; `arms`: with the waves ships make.
   */
  update(frame: FrameContext, t: OceanTunables, seaLevel: number, bodyId: string, chart: OceanChart | null, ref: ChartReference | null, texels = WAKE_TEXELS, arms = true): VesselFrame {
    const s = frame.snapshot;
    const dt = Math.max(0, s.ut - frame.prevSnapshot.ut);
    const list = this.atWater(frame, t, seaLevel, bodyId);
    this.follow(list, s);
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
    // (So high the swell stands over the still sea at its crests, m: twice its root mean square.)
    const reach = Math.sqrt(2 * t.swell.reduce((sum, c) => sum + c.amplitude ** 2, 0));
    for (const w of list) {
      if (slots >= OCEAN_WETNESS_SLOTS) break;
      const v = w.v;
      const pose = frame.vesselPose(v.id);
      if (!pose) continue;
      const o = 4 + slots * 12;
      if (w.side) {
        // The seas run along a ship's side, longer than one of them: she is wet as high as they reach, by her own upright.
        const at = v3.add(pose.originRelCam, w.side.at);
        wf.set([at.x, at.y, at.z, v.boundingRadius + 2, w.side.up.x, w.side.up.y, w.side.up.z, reach, v.submersion, -1, reach, 0], o);
        slots++;
        continue;
      }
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
      // Water level relative to the vessel origin along the local vertical (negative: origin above the water).
      const level = -w.height;
      const st = this.wet.get(v.id) ?? { maxLevel: -Infinity, lastSplashUt: Number.NaN };
      const chop = 0.05;
      st.maxLevel = Math.max(Number.isFinite(st.maxLevel) ? st.maxLevel - t.wetLineDryingRate * dt : -Infinity, level + chop);
      this.wet.set(v.id, st);
      const plane = v3.add(pose.originRelCam, quat.rotate(bodyPose.qFixedToRoot, v3.sub(surfFixed, w.v.pos)));
      const nRoot = quat.rotate(bodyPose.qFixedToRoot, nFixed);
      wf.set([plane.x, plane.y, plane.z, v.boundingRadius + 2], o);
      wf.set([nRoot.x, nRoot.y, nRoot.z, Math.max(0, st.maxLevel - level)], o + 4);
      wf.set([v.submersion, Number.isFinite(st.lastSplashUt) ? s.ut - st.lastSplashUt : -1, chop, t.wetLineDryingRate], o + 8);
      slots++;
    }
    wu[0] = slots;
    this.wetSlots = slots;
    for (const id of [...this.wet.keys()]) if (!s.vessels.some((v) => v.id === id) && !this.seen.has(id)) this.wet.delete(id);
    this.ctx.device.queue.writeBuffer(this.wetness, 0, this.wetData);

    const zones: OceanVesselZone[] = [];
    const ripples: OceanRippleSource[] = [];
    if (!chart || !ref) {
      this.wakeMap.update(this.ribs, NO_WAKES);
      return { zones, ripples, wakes: NO_WAKES, aloft: this.aloft };
    }
    const standing = (w: CraftAtWater): boolean => !w.afloat && w.v.grounded;
    const away = (w: CraftAtWater): number => v3.dist(w.v.pos, bodyPose.cameraFixed);
    const near = list.filter((w) => !standing(w) && away(w) < t.fadeEnd).sort((a, b) => away(a) - away(b));
    for (const w of near.slice(0, MAX_VESSELS)) {
      const zone = this.zoneOf(w, seaLevel, chart, ref, bodyPose.qFixedToRoot);
      if (zone) zones.push(zone);
    }
    // What stands on a deck is a part of that ship's box, and nothing of its own to the water; nor is what stands ashore.
    for (const w of list) {
      const p = standing(w) && chartCoords(chart, w.dirFixed);
      if (!p) continue;
      for (const z of zones) {
        const [bx, by] = z.bow;
        const length = Math.hypot(bx, by);
        const x = p.x - ref.x - z.x;
        const y = p.y - ref.y - z.y;
        if (Math.abs(x * bx + y * by) <= length * length && Math.abs(x * by - y * bx) <= length * z.halfBreadth) z.top = Math.max(z.top, w.top + w.water - seaLevel);
      }
    }
    for (const r of this.ripples) ripples.push({ x: r.x - ref.x, y: r.y - ref.y, age: s.ut - r.ut0, amplitude: r.amplitude });
    const wakes = this.wakes(frame, t, bodyPose.cameraFixed, chart, ref, texels, arms);
    this.wakeMap.update(this.ribs, wakes);
    return { zones, ripples, wakes, aloft: this.aloft };
  }

  /** The box of a craft over the water, and the quiet water about one that is no ship. */
  private zoneOf(w: CraftAtWater, seaLevel: number, chart: OceanChart, ref: ChartReference, qFixedToRoot: Quat): OceanVesselZone | null {
    // It is so quiet as the craft is near the surface, from above or from below.
    const strength = 1 - smooth(0, w.waterline, Math.max(w.low, -w.top));
    if (w.top <= 0 && strength === 0) return null;
    const up = quat.rotate(qFixedToRoot, w.pose.up);
    // A ship lies along its keel; anything else along its own axis, or across that where it stands upright.
    const level = (a: Vec3): Vec3 => v3.reject(quat.rotate(w.v.q, a), up);
    let ahead = w.ship ? quat.rotate(qFixedToRoot, w.pose.ahead) : level({ x: 0, y: 1, z: 0 });
    if (v3.len(ahead) < 0.5) ahead = level({ x: 1, y: 0, z: 0 });
    ahead = v3.normalize(ahead);
    const side = v3.cross(ahead, up);
    const [aft, fore] = reachOf(w.v, this.ctx.defs.parts, ahead);
    const [port, starboard] = reachOf(w.v, this.ctx.defs.parts, side);
    const at = (a: number, b: number): { x: number; y: number } | null => {
      const p = chartCoords(chart, v3.add(w.v.pos, quat.rotateInv(qFixedToRoot, v3.add(v3.scale(ahead, a), v3.scale(side, b)))));
      return p && { x: p.x - ref.x, y: p.y - ref.y };
    };
    const middle = at((aft + fore) / 2, (port + starboard) / 2);
    const bow = at(fore, (port + starboard) / 2);
    if (!middle || !bow) return null;
    return {
      x: middle.x,
      y: middle.y,
      bow: [bow.x - middle.x, bow.y - middle.y],
      halfBreadth: (starboard - port) / 2,
      top: Math.max(w.top + w.water - seaLevel, 0.1),
      // The drawn chop would lift the waterline of a small craft up and down it: the water is quiet as far as that line needs.
      quiet: w.ship ? 0 : w.waterline,
      strength,
    };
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
   * starts them at the water's level now) and the tracks of the ships (the next frame takes them from how each moves). How a
   * ship of the world moves is kept: where time stands still nothing would say it again.
   */
  resetTemporal(): void {
    this.ripples = [];
    this.wet.clear();
    this.tracks.clear();
    this.leading = [];
  }

  /** No ocean body near the camera: no wet slots. */
  clearWetness(): void {
    if (this.wetSlots === 0) return;
    new Uint32Array(this.wetData).fill(0);
    this.wetSlots = 0;
    this.ctx.device.queue.writeBuffer(this.wetness, 0, this.wetData);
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
    this.wakeMap.dispose();
    this.wetness.destroy();
  }
}

/**
 * The place of these hulls and of the water behind them that is next to the eye, and how far away that is, m. Between places as
 * near as each other it lies half way, so that it runs from one to the other and does not leap.
 */
function nextTo(eye: Vec3, tracks: readonly Track[]): { next: Vec3; away: number } {
  let sum = v3.zero();
  let all = 0;
  let away = Infinity;
  const count = (p: Vec3): void => {
    const d = Math.max(v3.dist(p, eye), 1);
    const w = d ** -16;
    sum = v3.addScaled(sum, p, w);
    all += w;
    away = Math.min(away, d);
  };
  for (const { ways, spacing } of tracks) {
    const hull = ways[0]!.points[0]!;
    const steps = Math.ceil(v3.dist(hull.lead, hull.at) / spacing);
    for (let i = 1; i <= steps; i++) count(v3.lerp(hull.at, hull.lead, i / steps));
    for (const way of ways) for (const p of way.points) count(p.at);
  }
  return { next: v3.scale(sum, 1 / all), away };
}

function smooth(e0: number, e1: number, x: number): number {
  const t = Math.min(1, Math.max(0, (x - e0) / (e1 - e0)));
  return t * t * (3 - 2 * t);
}

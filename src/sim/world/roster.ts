/**
 * WHERE THE WORLD'S OWN THINGS ARE WHILE NOBODY USES THEM: ships on their routes, vehicles on their stands and at their places. A
 * function of the data, the ground and the tick, the same on the server and on every page: a thing at home costs nobody a row, a clock
 * or a message. It becomes a vessel where this says it is, and goes home to where this says.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { DriveDef } from '@/core/contracts/form';
import type { FrameRef, Motion, Pose } from '@/core/contracts/frames';
import type { PlaceDef, RosterEntry, RosterSlot } from '@/core/contracts/things';
import { standOf, thingsOf } from '@/core/defs/world';
import { overPlane, tangentFrame } from '@/core/geo/tangentPlane';
import { DEG } from '@/core/math/scalar';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { dirFromLatLon } from '../frames/bodyFrames';
import { assembleVessel } from '../vessel/public';
import { layRoute, sailing, sailingAt, type Sailing } from './route';

/** What the data does not say. */
export interface Surroundings {
  /** What has become of a place of an entry; null = nothing yet. */
  slot(entry: string, k: number): Readonly<RosterSlot> | null;
  /** The surface that feet and wheels meet, m over the body's reference radius; null = its ground is not loaded here. Never a coarser one: what it answers is kept. */
  ground(body: string, dir: Vec3): number | null;
  /** Where a settlement stands, radians; null = there is none, or it is in orbit. */
  settlement(id: string): { body: string; lat: number; lon: number; heading: number } | null;
}

/** A thing at home. In the frame of what carries it, so that whoever rides with it notices nothing when the carrier becomes a vessel. Not to be written into. */
export interface Home extends Motion {
  frame: FrameRef;
}

/** A spot of a place: a point of the floor, ground or water there, and three unit axes, in the frame. */
export interface Spot {
  frame: FrameRef;
  p: Vec3;
  right: Vec3;
  ahead: Vec3;
  up: Vec3;
}

/** Why there is no spot now: what carries it is lost, or in orbit; or the ground under it is not loaded here. */
export type NoSpot = { away: true } | { unloaded: { body: string; dir: Vec3 } };

export interface AtHome {
  entry: string;
  k: number;
  craft: string;
  /** In the axes that turn with the body. */
  at: Motion;
  /** From the point asked about to the nearest it can reach, m; 0 = the point is within its outline. */
  distance: number;
}

/** How a kind of vehicle stands: what is asked of its parts once. */
interface Build {
  root: string;
  /** Pose of every part in the axes of the root, which are the craft's. */
  parts: ReadonlyMap<string, Pose>;
  /** Rockets and landers stand on their tail: +y is up. Everything else, a module or a hut too, stands on its floor: +z is up. */
  onTail: boolean;
  /** Its origin lies on still water. */
  afloat: boolean;
  /** Of its origin over what it stands on, and the rectangle its wheels or feet stand in: right and ahead of its origin, m. */
  height: number;
  feet: { left: number; right: number; back: number; front: number };
  /** All of it is within this of its origin, m. */
  reach: number;
}

/** Wheels closer together than this say nothing about the slope under them, m. */
const NARROW = 0.3;
const STILL: Vec3 = { x: 0, y: 0, z: 0 };

export const craftIdOf = (entry: string, n: number): string => `${entry}#${n}`;

/** A motion in a part of a thing whose own motion is known, as seen by who knows it. */
export function carried(carrier: Motion, part: Pose, m: Motion): Motion {
  const r = v3.add(part.p, quat.rotate(part.q, m.p));
  const own = quat.mul(part.q, m.q);
  const v = v3.add(v3.cross(carrier.w, r), quat.rotate(part.q, m.v));
  return {
    p: v3.add(carrier.p, quat.rotate(carrier.q, r)),
    q: quat.mul(carrier.q, own),
    v: v3.add(carrier.v, quat.rotate(carrier.q, v)),
    w: v3.add(quat.rotateInv(own, carrier.w), m.w),
  };
}

export class WorldRoster {
  readonly entries: readonly RosterEntry[];
  /** A map, because names of craft come in messages: a plain object answers to `constructor` too. */
  private readonly byId: ReadonlyMap<string, RosterEntry>;
  private readonly builds = new Map<string, Build>();
  private readonly sailings = new Map<string, Sailing>();
  /** What stands still: found once. */
  private readonly fixed = new Map<string, Home>();

  constructor(
    private readonly defs: DefLibrary,
    private readonly around: Surroundings,
  ) {
    this.entries = Object.values(defs.world?.roster ?? {});
    this.byId = new Map(this.entries.map((e) => [e.id, e]));
  }

  slot(entry: string, k: number): Readonly<RosterSlot> {
    return this.around.slot(entry, k) ?? { entry, k, n: k, state: 'home', sinceUpMs: 0 };
  }

  /** The entry and the place a craft belongs to, whether it is at home or out; null = it is none of the world's. */
  find(craft: string): Readonly<RosterSlot> | null {
    const entry = this.byId.get(craft.split('#', 1)[0]!);
    if (!entry) return null;
    const count = thingsOf(entry);
    for (let k = 0; k < count; k++) {
      const slot = this.slot(entry.id, k);
      // The whole name is compared: "#01" is nobody.
      if (slot.state !== 'away' && craftIdOf(entry.id, slot.n) === craft) return slot;
    }
    return null;
  }

  /** Where the home of thing `k` of an entry is at a tick, or a quarter of one, whether it is there or not. Null: what would carry it is lost, or the ground there is not loaded. */
  homePose(entry: string, k: number, tick: number): Home | null {
    const e = this.entry(entry);
    if ('route' in e.home) return { frame: { kind: 'body', body: this.sailing(e).route.body }, ...sailingAt(this.sailing(e), tick) };
    if ('at' in e.home) {
      const home = this.atPlace(e, this.place(e.home.at), k);
      return 'p' in home ? home : null;
    }
    const craft = this.standing(e.home.on);
    return craft === null ? null : this.onStand(e, e.home.on, craft, e.home.spots[k]!);
  }

  /** Ground that has to be loaded before anybody can say where the home of thing `k` of an entry is, its own or what carries it. Null: none. */
  groundDue(entry: string, k: number): { body: string; dir: Vec3 } | null {
    const { home } = this.entry(entry);
    if ('route' in home) return null;
    if ('on' in home) return this.slot(home.on, 0).state === 'home' ? this.groundDue(home.on, 0) : null;
    const at = this.atPlace(this.entry(entry), this.place(home.at), k);
    return 'unloaded' in at ? at.unloaded : null;
  }

  /** The same in the axes that turn with the body, while everything it stands on is at home too. */
  homeInBody(entry: string, k: number, tick: number): (Motion & { body: string }) | null {
    const home = this.homePose(entry, k, tick);
    return home && this.inBody(home, tick);
  }

  /** A motion in a body's frame or in that of a part of a thing at home, in the axes that turn with the body. Null: the thing is not at home. */
  inBody(m: Motion & { frame: FrameRef }, tick: number): (Motion & { body: string }) | null {
    const { frame } = m;
    if (frame.kind === 'body') return { body: frame.body, p: m.p, q: m.q, v: m.v, w: m.w };
    if (frame.kind !== 'part' || frame.joint !== undefined) return null;
    const slot = this.find(frame.craft);
    if (!slot || slot.state !== 'home') return null;
    const part = this.build(this.entry(slot.entry).vehicle).parts.get(frame.part);
    const carrier = this.homeInBody(slot.entry, slot.k, tick);
    return part && carrier ? { body: carrier.body, ...carried(carrier, part, m) } : null;
  }

  /** What is at home on a body within `reach` of a point, in the axes that turn with the body; the nearest first. */
  near(body: string, p: Vec3, reach: number, tick: number): AtHome[] {
    const found: AtHome[] = [];
    for (const e of this.entries) {
      const count = thingsOf(e);
      for (let k = 0; k < count; k++) {
        const slot = this.slot(e.id, k);
        if (slot.state !== 'home') continue;
        const at = this.homeInBody(e.id, k, tick);
        if (!at || at.body !== body) continue;
        const distance = Math.max(0, v3.dist(at.p, p) - this.build(e.vehicle).reach);
        if (distance <= reach) found.push({ entry: e.id, k, craft: craftIdOf(e.id, slot.n), at, distance });
      }
    }
    return found.sort((a, b) => a.distance - b.distance);
  }

  /** Spot `i` of a place, or why there is none now. */
  spot(place: PlaceDef, i: number): Spot | NoSpot {
    const { frame, spots } = place;
    const [x, y, z] = spots.origin;
    const facing = place.headingDeg * DEG;
    const along = i * spots.spacing;
    if ('roster' in frame) {
      const craft = this.standing(frame.roster);
      if (craft === null) return { away: true };
      const { root, onTail } = this.build(this.entry(frame.roster).vehicle);
      const up = onTail ? v3.unitY() : v3.unitZ();
      const north = onTail ? { x: 0, y: 0, z: -1 } : v3.unitY();
      const { right, ahead } = turned(v3.unitX(), north, facing);
      return { frame: { kind: 'part', craft, part: root }, p: v3.addScaled({ x, y, z }, right, along), right, ahead, up };
    }
    const site = 'settlement' in frame ? this.around.settlement(frame.settlement) : { body: frame.body, lat: frame.lat * DEG, lon: frame.lon * DEG, heading: facing };
    if (!site) return { away: true };
    const plane = tangentFrame(dirFromLatLon(site.lat, site.lon));
    const axes = turned(plane.east, plane.north, site.heading);
    // In the axes of a settlement the row turns with the heading of the place; those of a point of the ground are its heading.
    const { right: rx, ahead: ry } = turned({ x: 1, y: 0, z: 0 }, { x: 0, y: 1, z: 0 }, 'settlement' in frame ? facing : 0);
    const { radius } = this.defs.bodies[site.body]!;
    const up = overPlane({ origin: plane.origin, east: axes.right, north: axes.ahead }, radius, x + rx.x * along, y + rx.y * along);
    const height = this.surface(site.body, up);
    if (height === null) return { unloaded: { body: site.body, dir: up } };
    const ahead = v3.normalize(v3.reject(v3.addScaled(v3.scale(axes.right, ry.x), axes.ahead, ry.y), up));
    return { frame: { kind: 'body', body: site.body }, p: v3.scale(up, radius + height + z), right: v3.cross(ahead, up), ahead, up };
  }

  /** Ground, or the still sea over it, m over the reference radius. */
  private surface(body: string, dir: Vec3): number | null {
    const ground = this.around.ground(body, dir);
    const sea = this.defs.bodies[body]!.ocean?.seaLevel;
    return ground === null || sea === undefined ? ground : Math.max(ground, sea);
  }

  private entry(id: string): RosterEntry {
    const e = this.byId.get(id);
    if (!e) throw new Error(`no roster has an entry "${id}"`);
    return e;
  }

  private place(id: string): PlaceDef {
    return this.defs.world!.places[id]!;
  }

  /** The craft that is the one thing of an entry, at home or out; null = lost. */
  private standing(entry: string): string | null {
    const slot = this.slot(entry, 0);
    return slot.state === 'away' ? null : craftIdOf(entry, slot.n);
  }

  private sailing(e: RosterEntry): Sailing {
    let s = this.sailings.get(e.id);
    if (!s) {
      const home = e.home as Extract<RosterEntry['home'], { route: string }>;
      const def = this.defs.world!.routes[home.route]!;
      const body = this.defs.bodies[def.body]!;
      s = sailing(layRoute(def, body.radius + (body.ocean?.seaLevel ?? 0)), home.speed, home.phase);
      this.sailings.set(e.id, s);
    }
    return s;
  }

  private onStand(e: RosterEntry, carrier: string, craft: string, spot: string): Home {
    const { part, stand } = standOf(this.defs.vehicles[this.entry(carrier).vehicle]!, this.defs.parts, spot)!;
    const key = `${e.id}/${spot}/${craft}`;
    const known = this.fixed.get(key);
    if (known) return known;
    const own = this.build(this.entry(carrier).vehicle);
    const upright = quat.rotateInv(own.parts.get(part)!.q, own.onTail ? v3.unitY() : v3.unitZ());
    const axis = stand.axis!;
    const end = v3.fromTuple(axis[axis.length - 1]!);
    const up = outOf(stand, upright);
    const ahead = v3.normalize(v3.reject(v3.sub(end, v3.fromTuple(axis[axis.length - 2]!)), up));
    const { onTail, height } = this.build(e.vehicle);
    const home: Home = { frame: { kind: 'part', craft, part }, p: v3.addScaled(end, up, height), q: attitude(ahead, up, onTail), v: STILL, w: STILL };
    this.fixed.set(key, home);
    return home;
  }

  private atPlace(e: RosterEntry, place: PlaceDef, k: number): Home | NoSpot {
    const { onTail, afloat, height, feet } = this.build(e.vehicle);
    const site = 'settlement' in place.frame ? this.around.settlement(place.frame.settlement) : null;
    const key = `${e.id}/${k}/${'roster' in place.frame ? this.standing(place.frame.roster) : site ? `${site.lat}/${site.lon}/${site.heading}` : ''}`;
    const known = this.fixed.get(key);
    if (known) return known;
    const spot = this.spot(place, k);
    if (!('p' in spot)) return spot;
    let { p, up, ahead } = spot;
    if (spot.frame.kind === 'body' && !afloat) {
      // It stands on the four corners of its wheels, as it will when it is driven off.
      const { body } = spot.frame;
      const corners = [[feet.left, feet.back], [feet.right, feet.back], [feet.left, feet.front], [feet.right, feet.front]].map(([x, y]) => v3.normalize(v3.addScaled(v3.addScaled(p, spot.right, x!), spot.ahead, y!)));
      const under: number[] = [];
      for (const dir of corners) {
        const height = this.surface(body, dir);
        if (height === null) return { unloaded: { body, dir } };
        under.push(height);
      }
      const [lb, rb, lf, rf] = under as [number, number, number, number];
      const wide = feet.right - feet.left;
      const long = feet.front - feet.back;
      const toRight = wide > NARROW && !onTail ? (rb + rf - lb - lf) / (2 * wide) : 0;
      const toFront = long > NARROW && !onTail ? (lf + rf - lb - rb) / (2 * long) : 0;
      const middle = (lb + rb + lf + rf) / 4 - (toRight * (feet.left + feet.right) + toFront * (feet.back + feet.front)) / 2;
      const radius = this.defs.bodies[body]!.radius;
      p = v3.scale(up, radius + middle + place.spots.origin[2]);
      up = v3.normalize(v3.addScaled(v3.addScaled(spot.up, spot.right, -toRight), spot.ahead, -toFront));
      ahead = v3.normalize(v3.addScaled(spot.ahead, spot.up, toFront));
    }
    const home: Home = { frame: spot.frame, p: v3.addScaled(p, up, height), q: attitude(ahead, up, onTail), v: STILL, w: STILL };
    this.fixed.set(key, home);
    return home;
  }

  private build(vehicle: string): Build {
    let b = this.builds.get(vehicle);
    if (!b) this.builds.set(vehicle, (b = buildOf(this.defs, vehicle)));
    return b;
  }
}

/** Two level axes after a turn to the right by `angle`. */
function turned(right: Vec3, ahead: Vec3, angle: number): { right: Vec3; ahead: Vec3 } {
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  return { right: v3.addScaled(v3.scale(right, c), ahead, -s), ahead: v3.addScaled(v3.scale(ahead, c), right, s) };
}

/** Of a thing that looks along `ahead`: on its wheels +y is ahead; on its tail its belly, -z, is, as on a pad. */
function attitude(ahead: Vec3, up: Vec3, onTail: boolean): Quat {
  const right = v3.cross(ahead, up);
  return onTail ? quat.fromBasis(right, up, v3.neg(ahead)) : quat.fromBasis(right, ahead, up);
}

/** Out of the floor of a stand: the side of its outline that is up on what carries it. */
function outOf(stand: DriveDef, up: Vec3): Vec3 {
  const o = stand.outline.map(v3.fromTuple);
  let n = v3.zero();
  for (let i = 1; i + 1 < o.length; i++) n = v3.add(n, v3.cross(v3.sub(o[i]!, o[0]!), v3.sub(o[i + 1]!, o[0]!)));
  n = v3.normalize(n);
  return v3.dot(n, up) < 0 ? v3.neg(n) : n;
}

function buildOf(defs: DefLibrary, vehicle: string): Build {
  const { kind } = defs.vehicles[vehicle]!;
  const vessel = assembleVessel(defs, vehicle);
  const onTail = kind === 'launcher' || kind === 'spacecraft';
  /** Right, ahead, up of a point of a part. */
  const seen = (part: Pose, p: Vec3): Vec3 => {
    const q = v3.add(part.p, quat.rotate(part.q, p));
    return onTail ? { x: q.x, y: -q.z, z: q.y } : q;
  };
  const wheels: Vec3[] = [];
  const points: Vec3[] = [];
  const corners: Vec3[] = [];
  const parts = new Map<string, Pose>();
  for (const { instanceId, def, pos, rot } of vessel.parts) {
    const pose = { p: pos, q: rot };
    parts.set(instanceId, pose);
    for (const m of def.modules) {
      if (m.type !== 'wheels') continue;
      const tyre = defs.sections[`tyres/${m.tyre}`] as { radius: number; stiffness: number } | undefined;
      if (!tyre) throw new Error(`parts/${def.id}: no tyre "${m.tyre}"`);
      for (const w of m.wheels) {
        // Its weight is on the struts and through them on the tyres.
        const travel = def.form?.rest[`${w.id}.travel`] ?? 0;
        const hub = seen(pose, v3.addScaled(v3.fromTuple(w.at), v3.fromTuple(w.up), travel));
        wheels.push({ ...hub, z: hub.z - tyre.radius + ((w.preload ?? 0) + w.spring * travel) / tyre.stiffness });
      }
    }
    for (const c of [...(def.contactPoints ?? []), ...(def.form?.contactPoints ?? [])]) {
      const at = seen(pose, v3.fromTuple(c.pos));
      points.push({ ...at, z: at.z - c.radius });
    }
    const { radius: r, yMin, yMax } = def.bounds;
    const box = def.form?.envelope ?? { min: [-r, yMin, -r], max: [r, yMax, r] };
    for (let i = 0; i < 8; i++) corners.push(seen(pose, { x: box[i & 1 ? 'max' : 'min'][0]!, y: box[i & 2 ? 'max' : 'min'][1]!, z: box[i & 4 ? 'max' : 'min'][2]! }));
  }
  const stands = wheels.length > 0 ? wheels : points.length > 0 ? points : corners;
  const low = Math.min(...stands.map((p) => p.z));
  // Feet that are higher than the lowest by more than a hand do not stand.
  const feet = stands.filter((p) => p.z < low + 0.1);
  const afloat = kind === 'sea';
  return {
    root: vessel.parts.find((p) => p.parent < 0)!.instanceId,
    parts,
    onTail,
    afloat,
    height: afloat ? 0 : -low,
    feet: { left: Math.min(...feet.map((p) => p.x)), right: Math.max(...feet.map((p) => p.x)), back: Math.min(...feet.map((p) => p.y)), front: Math.max(...feet.map((p) => p.y)) },
    reach: Math.max(...corners.map((p) => v3.len(p))),
  };
}

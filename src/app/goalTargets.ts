/**
 * WHAT ONE CAN POINT AT: the things of a flight a goal can be about, nearest to the player's mind first, and the words for a goal. It reads
 * the snapshot, the bodies' definitions and the ground; what can be done with each is the planner's to say.
 */
import { craftOf, isShip, partKeyOf, targetVesselOf } from '@/core/access/snapshotAccess';
import type { BodyDef, DefLibrary } from '@/core/contracts/defs';
import type { DockingPortModuleDef, DockingPortState } from '@/core/contracts/modules';
import type { Goal, PlaceRef } from '@/core/contracts/plan';
import type { CameraState } from '@/core/contracts/render';
import type { BodySnapshot, SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import { dirToLatLon } from '@/core/geo/cubeSphere';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { Projector } from '@/map/projection';
import { hasGround } from '@/plan/body';
import type { Target } from '@/plan/offers';
import { metres } from '@/plan/say';
import { dirFromLatLon, latLonAlt } from '@/sim/frames/bodyFrames';
import type { TerrainAuthority } from '@/terrain';
import { formatDistance, formatLatLon, formatSpeed } from '@/ui';

export interface Pointed {
  id: string;
  title: string;
  detail: string;
  target: Target;
}

/** A place on the ground. */
export interface Spot {
  body: string;
  lat: number;
  lon: number;
}

/** Ships that nobody pointed at: so many, and no farther than this, m. */
const SHIPS = 2;
const NEAR = 3e6;
/** m to each side over which the lie of the ground is felt. */
const FEET = 20;
const ON_GROUND: ReadonlySet<string> = new Set(['prelaunch', 'landed', 'splashed']);
const IN_SPACE: ReadonlySet<string> = new Set(['orbiting', 'suborbital', 'escaping']);

/** Ground that any ship with legs can stand on: rad, and m of bumps. The place below a ship is looked for in rings round it, m, and kept until the ship is this far from it, rad. */
const LEVEL = 4 * DEG;
const SMOOTH = 0.25;
const RINGS = [500, 1e3, 2e3, 4e3, 8e3, 16e3, 32e3] as const;
const WAYS = 8;
const PASSED = 3 * DEG;

const NO_GROUND = { height: null, slope: null, water: false } as const;

/**
 * How a place lies, as far as its ground is here: the ground that is drawn and driven on. (The stable surface knows a whole body, but only
 * roughly: it lies hundreds of metres beside the truth on a coast or in hills.)
 */
export function groundAt(terrain: TerrainAuthority, body: BodyDef, { lat, lon }: Spot): { height: number | null; slope: number | null; water: boolean } {
  if (!hasGround(body) || !terrain.bodyLoaded(body.id, dirFromLatLon(lat, lon))) return NO_GROUND;
  const at = (a: number, b: number): number => terrain.heightAt(body.id, dirFromLatLon(a, b), 0);
  const height = at(lat, lon);
  if (body.ocean !== null && height <= body.ocean.seaLevel) return { height: body.ocean.seaLevel, slope: 0, water: true };
  const step = FEET / body.radius;
  const aside = step / Math.max(0.01, Math.cos(lat));
  return { height, slope: Math.atan(Math.hypot(at(lat + step, lon) - at(lat - step, lon), at(lat, lon + aside) - at(lat, lon - aside)) / (2 * FEET)), water: false };
}

/**
 * A place near the point under the ship where it could stand: whoever says "down here" means no crater's wall. `last`: the one of the last
 * look, which stays while the ship is about there. Null: it flies over no ground.
 */
export function placeBelow(s: SimSnapshot, defs: DefLibrary, terrain: TerrainAuthority, last: Spot | null): Spot | null {
  const me = s.vessels.find((v) => v.id === s.activeVesselId);
  const body = me && defs.bodies[me.bodyId];
  const b = me && s.bodies.find((x) => x.id === me.bodyId);
  if (!me || !body || !b || !IN_SPACE.has(me.situation) || !hasGround(body)) return null;
  const at = under(b, me.r, body.radius);
  const dir = dirFromLatLon(at.lat, at.lon);
  if (last?.body === body.id && v3.angle(dirFromLatLon(last.lat, last.lon), dir) < PASSED) return last;
  if (!terrain.bodyLoaded(body.id)) return at;
  const heightAt = (d: Vec3): number => terrain.stableHeightAt(body.id, d, 0);
  const suits = (d: Vec3): boolean => {
    const h = heightAt(d);
    if (body.ocean !== null && h <= body.ocean.seaLevel) return false;
    const [n, e] = acrossOf(d);
    const [up, down, right, left] = [[n, 1], [n, -1], [e, 1], [e, -1]].map(([way, k]) => heightAt(aside(d, way as Vec3, ((k as number) * FEET) / body.radius))) as [number, number, number, number];
    return Math.hypot(up - down, right - left) < 2 * FEET * Math.tan(LEVEL) && Math.max(Math.abs((up + down) / 2 - h), Math.abs((right + left) / 2 - h)) < SMOOTH;
  };
  if (suits(dir)) return at;
  const [north, east] = acrossOf(dir);
  for (const ring of RINGS)
    for (let i = 0; i < WAYS; i++) {
      const angle = (2 * Math.PI * i) / WAYS;
      const d = aside(dir, v3.addScaled(v3.scale(north, Math.cos(angle)), east, Math.sin(angle)), ring / body.radius);
      if (suits(d)) return { body: body.id, ...dirToLatLon(d) };
    }
  return at;
}

/** Two ways along the ground that stand square to each other; at a pole there is no north, and any will do. */
function acrossOf(up: Vec3): [Vec3, Vec3] {
  const a = v3.normalize(v3.reject(Math.abs(up.z) > 0.9999 ? v3.unitX() : v3.unitZ(), up));
  return [a, v3.cross(a, up)];
}
const aside = (up: Vec3, way: Vec3, angle: number): Vec3 => v3.normalize(v3.addScaled(v3.scale(up, Math.cos(angle)), way, Math.sin(angle)));

/** How a look goes on towards the ground: by so much of its height over it, and by no less than so much of its way, and m. */
const NEARER = 0.7;
const ONWARD = 0.002;
const LEAST = 0.05;

/** How high what one sees of a world is, m: its ground or the sea on it. Where no ground is here yet, its round shape stands for it. */
const seenAt = (terrain: TerrainAuthority, body: BodyDef, dir: Vec3): number => (terrain.bodyLoaded(body.id, dir) ? Math.max(body.ocean?.seaLevel ?? -Infinity, terrain.heightAt(body.id, dir, 0)) : 0);

/** How far along a look the ground of a body is, m, both given in the body's own axes; null: it meets none. */
function groundAhead(terrain: TerrainAuthority, body: BodyDef, from: Vec3, look: Vec3): number | null {
  const over = (t: number): number => {
    const at = v3.addScaled(from, look, t);
    return v3.len(at) - body.radius - seenAt(terrain, body, v3.normalize(at));
  };
  const highest = body.radius + Math.max(0, body.ocean?.seaLevel ?? 0, terrain.elevationRange(body.id).max);
  const middle = -v3.dot(from, look);
  const inside = highest ** 2 - (v3.dot(from, from) - middle ** 2);
  if (inside < 0) return null;
  const [start, end] = [Math.max(0, middle - Math.sqrt(inside)), middle + Math.sqrt(inside)];
  for (let t = start, before = start; t < end; ) {
    const height = over(t);
    if (height <= 0) {
      while (t - before > LEAST / 10) {
        const half = (before + t) / 2;
        if (over(half) > 0) before = half;
        else t = half;
      }
      return t;
    }
    before = t;
    t += Math.max(NEARER * height, ONWARD * (t - start), LEAST);
  }
  return null;
}

/** The place of a body's ground under a point of the picture, CSS px; null: nothing with ground is there. */
export function spotUnder(s: SimSnapshot, defs: DefLibrary, terrain: TerrainAuthority, camera: CameraState, x: number, y: number, width: number, height: number): Spot | null {
  const focal = height / 2 / Math.tan(camera.fovY / 2);
  const [shiftX, shiftY] = camera.lensShift ?? [0, 0];
  const ray = v3.normalize(quat.rotate(camera.qViewToRoot, { x: (x - (width / 2) * (1 + shiftX)) / focal, y: ((height / 2) * (1 - shiftY) - y) / focal, z: -1 }));
  let [nearest, spot]: [number, Spot | null] = [Infinity, null];
  for (const b of s.bodies) {
    const def = defs.bodies[b.id];
    if (!def) continue;
    const from = v3.sub(camera.positionRoot, b.rRoot);
    const ground = hasGround(def);
    const away = ground ? groundAhead(terrain, def, quat.rotateInv(b.qFixedToRoot, from), quat.rotateInv(b.qFixedToRoot, ray)) : ballAhead(def.radius, from, ray);
    if (away === null || away >= nearest) continue;
    nearest = away;
    spot = ground ? under(b, v3.addScaled(from, ray, away), def.radius) : null;
  }
  return spot;
}

/** How far along a look a ball is whose middle is the origin, m; null: it is not ahead. */
function ballAhead(radius: number, from: Vec3, look: Vec3): number | null {
  const along = -v3.dot(from, look);
  const inside = radius ** 2 - (v3.dot(from, from) - along ** 2);
  const away = along - Math.sqrt(Math.max(0, inside));
  return inside < 0 || away <= 0 ? null : away;
}

/** Where a place is on the picture, CSS px; null: not in sight. */
export function onPicture(s: SimSnapshot, defs: DefLibrary, terrain: TerrainAuthority, camera: CameraState, spot: Spot, width: number, height: number): { x: number; y: number } | null {
  const b = s.bodies.find((x) => x.id === spot.body);
  const def = defs.bodies[spot.body];
  if (!b || !def) return null;
  const dir = dirFromLatLon(spot.lat, spot.lon);
  const up = quat.rotate(b.qFixedToRoot, dir);
  const at = v3.add(b.rRoot, v3.scale(up, def.radius + seenAt(terrain, def, dir)));
  // (Over the edge of its world it is behind it: each is below what is level for the other. A hillside may well be higher than the eye.)
  const away = v3.sub(camera.positionRoot, at);
  if (v3.dot(away, up) <= 0 && v3.dot(away, v3.sub(camera.positionRoot, b.rRoot)) >= 0) return null;
  const view = new Projector(camera, { width, height, pxScale: 1 });
  const { x, y, front } = view.projectRoot(at);
  return front && view.onScreen(x, y) ? { x, y } : null;
}

/** The place below a point, given from the middle of the body. */
function under(b: BodySnapshot, from: Vec3, radius: number): Spot {
  const { latitude, longitude } = latLonAlt(quat.rotateInv(b.qFixedToRoot, from), radius);
  return { body: b.id, lat: latitude, lon: longitude };
}

function craftTarget(v: VesselSnapshot, defs: DefLibrary, only: string | null, craftId = v.helm.craftId): Target {
  const ports = v.parts.flatMap((part) => {
    const state = part.modules.find((m): m is DockingPortState => m.type === 'dockingPort');
    const def = defs.parts[part.def]?.modules.find((m): m is DockingPortModuleDef => m.type === 'dockingPort');
    if (!state || !def || (only !== null && partKeyOf(v, part) !== only)) return [];
    return [{ key: { craft: part.craftId, part: part.instanceId }, cls: def.portType, free: !part.shielded && (state.state === 'ready' || state.state === 'disabled') }];
  });
  const moving = ON_GROUND.has(v.situation) ? 'landed' : IN_SPACE.has(v.situation) ? 'orbit' : 'air';
  return { kind: 'craft', craft: craftId, body: v.bodyId, ports, strips: [], moving };
}

/** Everything that is offered in this moment, best first. `spot`: a place the player has put their finger on; `below`: `placeBelow`. */
export function pointedAt(s: SimSnapshot, defs: DefLibrary, terrain: TerrainAuthority, spot: Spot | null, below: Spot | null): Pointed[] {
  const me = s.vessels.find((v) => v.id === s.activeVesselId);
  const here = me && defs.bodies[me.bodyId];
  if (!me || !here) return [];
  const out: Pointed[] = [];
  const add = (p: Pointed): void => void (out.some((x) => x.id === p.id) || out.push(p));

  const place = (id: string, title: string, at: Spot): void => {
    const body = defs.bodies[at.body]!;
    const { height, slope, water } = groundAt(terrain, body, at);
    const lies = water ? 'water' : slope === null ? null : `${Math.round((slope * 180) / Math.PI)}° steep, height ${metres(height!)}`;
    add({ id, title, detail: [formatLatLon(at.lat, at.lon), lies].filter((x) => x !== null).join(', '), target: { kind: 'point', ...at, water, slope } });
  };
  const ship = (v: VesselSnapshot, port: string | null = null): void => {
    const rel = v3.sub(v.vRoot, me.vRoot);
    add({ id: `craft ${v.id}`, title: v.name, detail: `${formatDistance(v3.dist(v.rRoot, me.rRoot))}, ${formatSpeed(v3.len(rel))}`, target: craftTarget(v, defs, port) });
  };
  const body = (id: string): void => {
    const def = defs.bodies[id];
    const at = s.bodies.find((b) => b.id === id);
    if (def && at && id !== s.starId) add({ id: `body ${id}`, title: def.name, detail: id === me.bodyId ? 'You are here' : formatDistance(v3.dist(at.rRoot, me.rRoot)), target: { kind: 'body', body: id } });
  };

  if (spot) place('spot', `${defs.bodies[spot.body]!.name}, where you pointed`, spot);
  const { target, landingTarget } = s.readouts;
  // (The place the instruments are set to. A zone to come home to is one only from space.)
  const site = s.surfaceTargets.find((x) => x.id === landingTarget?.targetId);
  const flies = IN_SPACE.has(me.situation);
  const toSite = (): void => void (site && place('site', site.name, { body: site.bodyId, lat: site.latitude, lon: site.longitude }));
  if (flies && site?.kind === 'landing' && site.bodyId === me.bodyId) toSite();
  if (target?.ref.kind === 'body') body(target.ref.id);
  const targeted = s.vessels.find((v) => v.id === targetVesselOf(s.readouts));
  if (targeted && targeted.id !== me.id) ship(targeted, target?.ref.kind === 'port' ? target.ref.portId : null);
  // (What is docked to it is part of the same vessel, and a thing to leave.)
  const own = craftOf(me, me.helm.craftId);
  for (const other of me.crafts) if (other.id !== own?.id && other.commandPart !== null) add({ id: `craft ${other.id}`, title: other.name, detail: 'docked', target: craftTarget(me, defs, null, other.id) });
  const away = (v: VesselSnapshot): number => v3.dist(v.rRoot, me.rRoot);
  for (const v of s.vessels.filter((x) => x.id !== me.id && x.bodyId === me.bodyId && isShip(x) && away(x) < NEAR).sort((a, b) => away(a) - away(b)).slice(0, SHIPS)) ship(v);
  if (below !== null) place('below', `${here.name}, below you`, below);
  body(me.bodyId);
  for (const b of Object.values(defs.bodies)) if (b.parent === me.bodyId) body(b.id);
  if (here.parent !== null) body(here.parent);
  if (site?.kind === 'landing' || (flies && site?.kind === 'recovery')) toSite();
  add({ id: `craft ${me.id}`, title: me.name, detail: 'your ship', target: craftTarget(me, defs, null) });
  return out;
}

/** A goal as one says it: the head of its plan. */
export function goalText(goal: Goal, s: SimSnapshot, defs: DefLibrary): string {
  const world = (id: string): string => defs.bodies[id]?.name ?? id;
  const craft = (ref: unknown): string => {
    const v = typeof ref === 'string' ? s.vessels.find((x) => x.crafts.some((c) => c.id === ref)) : undefined;
    return v ? (v.crafts.find((c) => c.id === ref)?.name ?? v.name) : 'the other ship';
  };
  const place = (at: PlaceRef): string => (at.kind === 'point' ? (s.surfaceTargets.find((x) => x.bodyId === at.body && x.latitude === at.lat && x.longitude === at.lon)?.name ?? `${world(at.body)}, ${formatLatLon(at.lat, at.lon)}`) : at.kind === 'craft' ? craft(at.craft) : at.kind === 'port' ? craft(at.key.craft) : 'the place you chose');
  switch (goal.kind) {
    case 'orbit':
      return `Orbit ${world(goal.body)}, ${goal.pe === goal.ap ? metres(goal.pe) : `${metres(goal.pe)} x ${metres(goal.ap)}`}`;
    case 'reach':
      return `${goal.arrive === 'hold' ? 'Circle over' : goal.arrive === 'pass' ? 'Pass' : 'To'} ${place(goal.at)}`;
    case 'meet':
      return `Stay beside ${craft(goal.with)}`;
    case 'dock':
      return `Dock with ${place(goal.with)}`;
    case 'undock':
      return 'Undock';
    case 'load':
      return `Take up ${craft(goal.craft)}`;
    case 'place':
      return 'Put the load in its place';
    case 'pump':
      return 'Pump fuel over';
    case 'hold':
      return 'Stay here';
    case 'home':
      return "Back to everybody's time";
    case 'dispose':
      return 'Out of the way for good';
  }
}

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
import { quat } from '@/core/math/quat';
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

const NO_GROUND = { height: null, slope: null, water: false } as const;

/** How a place lies, as far as its ground is here. */
export function groundAt(terrain: TerrainAuthority, body: BodyDef, { lat, lon }: Spot): { height: number | null; slope: number | null; water: boolean } {
  if (!hasGround(body) || !terrain.bodyLoaded(body.id)) return NO_GROUND;
  const at = (a: number, b: number): number => terrain.stableHeightAt(body.id, dirFromLatLon(a, b), 0);
  const height = at(lat, lon);
  if (body.ocean !== null && height <= body.ocean.seaLevel) return { height: body.ocean.seaLevel, slope: 0, water: true };
  const step = FEET / body.radius;
  const aside = step / Math.max(0.01, Math.cos(lat));
  return { height, slope: Math.atan(Math.hypot(at(lat + step, lon) - at(lat - step, lon), at(lat, lon + aside) - at(lat, lon - aside)) / (2 * FEET)), water: false };
}

/** The place of a body's ground under a point of the picture, CSS px; null: nothing with ground is there. */
export function spotUnder(s: SimSnapshot, defs: DefLibrary, camera: CameraState, x: number, y: number, width: number, height: number): Spot | null {
  const focal = height / 2 / Math.tan(camera.fovY / 2);
  const [shiftX, shiftY] = camera.lensShift ?? [0, 0];
  const ray = v3.normalize(quat.rotate(camera.qViewToRoot, { x: (x - (width / 2) * (1 + shiftX)) / focal, y: ((height / 2) * (1 - shiftY) - y) / focal, z: -1 }));
  let [nearest, spot]: [number, Spot | null] = [Infinity, null];
  for (const b of s.bodies) {
    const def = defs.bodies[b.id];
    if (!def) continue;
    const to = v3.sub(b.rRoot, camera.positionRoot);
    const along = v3.dot(to, ray);
    const inside = def.radius ** 2 - (v3.dot(to, to) - along * along);
    if (along <= 0 || inside < 0) continue;
    const away = along - Math.sqrt(inside);
    if (away <= 0 || away >= nearest) continue;
    nearest = away;
    spot = hasGround(def) ? under(b, v3.sub(v3.scale(ray, away), to), def.radius) : null;
  }
  return spot;
}

/** Where a place is on the picture, CSS px; null: not in sight. */
export function onPicture(s: SimSnapshot, defs: DefLibrary, terrain: TerrainAuthority, camera: CameraState, spot: Spot, width: number, height: number): { x: number; y: number } | null {
  const b = s.bodies.find((x) => x.id === spot.body);
  const def = defs.bodies[spot.body];
  if (!b || !def) return null;
  const up = quat.rotate(b.qFixedToRoot, dirFromLatLon(spot.lat, spot.lon));
  const at = v3.add(b.rRoot, v3.scale(up, def.radius + (groundAt(terrain, def, spot).height ?? 0)));
  // (Over the edge of its world it is behind it.)
  if (v3.dot(v3.sub(camera.positionRoot, at), up) <= 0) return null;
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

/** Everything that is offered in this moment, best first. `spot`: a place the player has put their finger on. */
export function pointedAt(s: SimSnapshot, defs: DefLibrary, terrain: TerrainAuthority, spot: Spot | null): Pointed[] {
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
  const { target } = s.readouts;
  if (target?.ref.kind === 'body') body(target.ref.id);
  const targeted = s.vessels.find((v) => v.id === targetVesselOf(s.readouts));
  if (targeted && targeted.id !== me.id) ship(targeted, target?.ref.kind === 'port' ? target.ref.portId : null);
  // (What is docked to it is part of the same vessel, and a thing to leave.)
  const own = craftOf(me, me.helm.craftId);
  for (const other of me.crafts) if (other.id !== own?.id && other.commandPart !== null) add({ id: `craft ${other.id}`, title: other.name, detail: 'docked', target: craftTarget(me, defs, null, other.id) });
  const away = (v: VesselSnapshot): number => v3.dist(v.rRoot, me.rRoot);
  for (const v of s.vessels.filter((x) => x.id !== me.id && x.bodyId === me.bodyId && isShip(x) && away(x) < NEAR).sort((a, b) => away(a) - away(b)).slice(0, SHIPS)) ship(v);
  const down = s.bodies.find((b) => b.id === me.bodyId);
  if (IN_SPACE.has(me.situation) && hasGround(here) && down) place('below', `${here.name}, below you`, under(down, me.r, here.radius));
  body(me.bodyId);
  for (const b of Object.values(defs.bodies)) if (b.parent === me.bodyId) body(b.id);
  if (here.parent !== null) body(here.parent);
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
  const place = (at: PlaceRef): string => (at.kind === 'point' ? `${world(at.body)}, ${formatLatLon(at.lat, at.lon)}` : at.kind === 'craft' ? craft(at.craft) : at.kind === 'port' ? craft(at.key.craft) : 'the place you chose');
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

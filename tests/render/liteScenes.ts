/**
 * The pictures a phone is shown: a craft on its pad with the site round it, one in orbit, one landed on a body without air, and
 * forty craft in one field; a town there, from outside, out of a window of it and along its doors; and ships with rooms, over the
 * deck, before the bridge and in the hangar. Snapshots made of the library alone: no session, no clock.
 */
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import type { CameraState } from '@/core/contracts/render';
import type { BodySnapshot, SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import type { StandingSnapshot } from '@/core/contracts/viewer';
import { padLocationOf } from '@/core/defs/sites';
import { quat, type Quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { createBodySystem } from '@/sim/bodies';
import { fixedPosition } from '@/sim/frames/bodyFrames';
import { presentationVessel } from '@/sim/view/presentation';
import { neutralFlightBlocks, neutralNavball, privateClockView } from '@/sim/view/snapshot';
import { assembleVessel, vesselPartSnapshots } from '@/sim/vessel/public';
import { vesselBaseY } from '@/sim/vessel/structure';

export const SCENES = ['pad', 'orbit', 'moon', 'forty'] as const;
export const TOWN_SCENES = ['town', 'window', 'doors'] as const;
export const SHIP_SCENES = ['deck', 'bridge', 'hangar'] as const;
export type SceneId = (typeof SCENES)[number] | (typeof TOWN_SCENES)[number] | (typeof SHIP_SCENES)[number];
/** How a town or a ship is found. */
export interface SceneState {
  /** The inner doors of a town are shut, and so are its shutters. */
  shut?: boolean;
  shutters?: boolean;
  /** Modules (by row and place) that have no power; a ship is named by its vehicle. */
  dark?: readonly string[];
  night?: boolean;
  /** How far the eye is from a ship, m. */
  far?: number;
}
/** Which ships, from where they are seen in their own axes (Z up, Y ahead) and how far off where nobody says it, m; null: from within. */
const SHIPS: Record<(typeof SHIP_SCENES)[number], { vehicle: string; at: Vec3; from: Vec3; far: number | null }> = {
  deck: { vehicle: 'rescue-boat', at: { x: 0, y: -4, z: 3 }, from: { x: 0.35, y: -0.85, z: 0.8 }, far: 24 },
  bridge: { vehicle: 'fleet-carrier', at: { x: 29, y: -25, z: 32 }, from: { x: -0.35, y: 0.95, z: 0.1 }, far: 40 },
  hangar: { vehicle: 'fleet-carrier', at: { x: 0, y: 40, z: 9.5 }, from: { x: 6, y: -60, z: 11 }, far: null },
};
/** Rows of modules along north, a tunnel from each to the next, their windows to the east. */
export const TOWN = [
  ['module-store', 'module-node', 'module-hab', 'module-hab'],
  ['module-hab', 'module-node', 'module-commons', 'module-ops'],
  ['module-hab', 'module-node', 'module-commons', 'module-store'],
];
/** What the scenes with rooms are made of. */
export const WITH_ROOMS = [...new Set([...TOWN.flat(), ...Object.values(SHIPS).map((s) => s.vehicle)])];
const PORT = 3.3;
const TUNNEL = 1.4;
const APART = 2 * PORT + TUNNEL;
/** A doorway from sill left to lintel left, as one looks out of it. */
const DOORWAY = [[-0.6, -1.05], [0.6, -1.05], [0.6, 1.05], [-0.6, 1.05]] as const;
const ROW_TO_ROW = 9;
/** Its middle over the ground, m. */
const ON_JACKS = 2.75;
/** A ship stands as on a slip, m. */
const ON_SLIP = 8;
const DOOR_OPEN = 0.62;
const SHUTTER_DOWN = 1.6;
/** How high the Sun stands, by day and by night. */
const DAY = 35;
const NIGHT = -20;
/** The eyes of who stands in a module, over its middle, m. */
const EYES = 0.55;

export interface Scene {
  snapshot: SimSnapshot;
  camera: CameraState;
}

const CRAFT = 40;
const ORBIT_HEIGHT = 4e5;

/** `groundAt`: the height of what is drawn as the ground in a direction, m. */
export function sceneOf(defs: DefLibrary, id: SceneId, groundAt: (bodyId: string, dir: Vec3) => number = () => 0, { shut = false, shutters = false, dark = [], night = false, far }: SceneState = {}): Scene {
  const scenarios = Object.values(defs.scenarios);
  const find = (kind: ScenarioDef['start']['kind'], where: (s: ScenarioDef) => boolean = () => true): ScenarioDef => scenarios.find((s) => s.start.kind === kind && where(s))!;
  const launch = find('pad');
  const site = defs.sites[launch.site]!;
  const landing = find('landed', (s) => s.start.kind === 'landed' && s.start.bodyId !== site.bodyId);
  const flight = find('orbit');
  const stand = launch.pad ?? site.pads?.[0]?.id;
  if (stand === undefined) throw new Error(`site "${site.id}" has no pad`);
  const system = createBodySystem(defs);
  const inTown = (TOWN_SCENES as readonly SceneId[]).includes(id);
  const ship = Object.hasOwn(SHIPS, id) ? SHIPS[id as keyof typeof SHIPS] : null;
  const afield = (id === 'moon' || inTown || ship) && landing.start.kind === 'landed' ? landing.start : null;
  const bodyId = afield?.bodyId ?? site.bodyId;

  const bodiesAt = (ut: number): BodySnapshot[] => {
    const bodies = system.buildBodySnapshots(ut);
    const { rRoot: r, vRoot: v } = bodies.find((b) => b.id === bodyId)!;
    return bodies.map((b) => ({ ...b, rRoot: v3.sub(b.rRoot, r), vRoot: v3.sub(b.vRoot, v) }));
  };
  const place = padLocationOf(site, stand);
  const [lat, lon] = afield ? [afield.latDeg, afield.lonDeg] : [place.latDeg, place.lonDeg];
  const { radius } = defs.bodies[bodyId]!;
  const axesAt = (bodies: readonly BodySnapshot[]): { up: Vec3; east: Vec3; north: Vec3 } => {
    const up = quat.rotate(bodies.find((b) => b.id === bodyId)!.qFixedToRoot, fixedPosition(lat * DEG, lon * DEG, 1));
    const east = v3.normalize(v3.cross({ x: 0, y: 0, z: 1 }, up));
    return { up, east, north: v3.cross(up, east) };
  };
  // The hour at which the Sun stands nearest to so many degrees high: every picture by day has its shadows.
  let ut = launch.startUt;
  for (let i = 0, best = Infinity; i < 240; i++) {
    const t = launch.startUt + i * (bodyId === site.bodyId ? 900 : 3 * 3600);
    const bodies = bodiesAt(t);
    const off = Math.abs(v3.dot(axesAt(bodies).up, v3.normalize(bodies.find((b) => b.id === system.starId)!.rRoot)) - Math.sin((night ? NIGHT : DAY) * DEG));
    if (off < best) [best, ut] = [off, t];
  }
  const bodies = bodiesAt(ut);
  const body = bodies.find((b) => b.id === bodyId)!;
  const { up, east, north } = axesAt(bodies);
  const at = (e: number, n: number, h: number): Vec3 => v3.addScaled(v3.addScaled(v3.scale(up, radius + h), east, e), north, n);

  /** A vehicle of the library with some of its stages gone, standing or flying somewhere. */
  const craft = (name: string, vehicle: string, fired: number, r: Vec3, q: Quat, situation: VesselSnapshot['situation']): VesselSnapshot => {
    const home = createBodySystem(defs).buildBodySnapshots(ut).find((b) => b.id === site.bodyId)!;
    const whole = presentationVessel(defs, vehicle, { body: home, site: site.id, pad: stand });
    const parts = vesselPartSnapshots(assembleVessel(defs, vehicle, { stagesAlreadyFired: fired })).map((p) => ({ ...p, craftId: name }));
    return { ...whole, id: name, name, crafts: [{ ...whole.crafts[0]!, id: name }], parts, bodyId, situation, translationMode: situation === 'orbiting' ? 'rails' : 'landed', r, v: v3.zero(), rRoot: r, vRoot: v3.zero(), q, w: v3.zero(), presentation: false };
  };
  const upright = (heading: number): Quat => {
    const ahead = v3.add(v3.scale(east, Math.sin(heading)), v3.scale(north, Math.cos(heading)));
    return quat.fromBasis(v3.cross(up, ahead), up, ahead);
  };
  const landed = (name: string, vehicle: string, fired: number, e: number, n: number, ground: number): VesselSnapshot => {
    const low = vesselBaseY(assembleVessel(defs, vehicle, { stagesAlreadyFired: fired }));
    return craft(name, vehicle, fired, at(e, n, ground - low), upright(e * 0.7), 'landed');
  };

  const middleOf = (v: VesselSnapshot): Vec3 => {
    const y = v.parts.map((p) => p.localPos.y);
    return v3.add(v.rRoot, quat.rotate(v.q, { x: 0, y: (Math.min(...y) + Math.max(...y)) / 2, z: 0 }));
  };
  const heightOf = (v: VesselSnapshot): number => {
    const y = v.parts.map((p) => p.localPos.y);
    return Math.max(...y) - Math.min(...y);
  };

  /** The module at a place of the town: its doors stand open where another one is behind them. */
  const stands = (craft: string, vehicleId: string, middle: Vec3, radius: number, open: (part: string) => boolean): StandingSnapshot => {
    const parts = vesselPartSnapshots(assembleVessel(defs, vehicleId)).map((p) => ({ ...p, craftId: craft, channels: { names: ['door', 'shutter', 'lamps.on'], values: Float64Array.of(open(p.instanceId) ? DOOR_OPEN : 0, shutters ? SHUTTER_DOWN : 0, 1) } }));
    return { craft, settlement: 'town', vehicleId, body: bodyId, poseRoot: { p: middle, q: quat.fromBasis(east, north, up) }, radius, parts, channels: {}, power: dark.includes(craft) ? 0 : 1, revision: 1 };
  };
  const moduleAt = (row: number, nth: number, ground: number): StandingSnapshot => {
    const last = nth + 1 === TOWN[row]!.length;
    const module = stands(`${row}-${nth}`, TOWN[row]![nth]!, at((row - 1) * ROW_TO_ROW, (nth - 1.5) * APART, ground + ON_JACKS), 5, (part) => !shut && ((part === 'a' && !last) || (part === 'b' && nth > 0)));
    return { ...module, ...(nth + 1 < TOWN[row]!.length ? { tunnels: [[PORT, PORT + TUNNEL].map((y) => DOORWAY.map(([x, z]) => ({ x, y, z })))] } : {}) };
  };

  let vessels: VesselSnapshot[];
  let standing: StandingSnapshot[] = [];
  let to: Vec3;
  let from: Vec3;
  if (id === 'pad') {
    const v = presentationVessel(defs, launch.vehicle, { body, site: site.id, pad: stand });
    vessels = [v];
    to = middleOf(v);
    const out = heightOf(v) * 1.35;
    from = v3.addScaled(v3.addScaled(v3.addScaled(to, east, -out * 0.6), north, -out * 0.8), up, -heightOf(v) * 0.2);
  } else if (id === 'orbit') {
    const v = craft('flown', flight.vehicle, flight.stagesAlreadyFired, at(0, 0, ORBIT_HEIGHT), quat.mul(quat.fromBasis(east, north, up), quat.fromAxisAngle({ x: 0, y: 0, z: 1 }, 0.7)), 'orbiting');
    vessels = [v];
    to = middleOf(v);
    from = v3.addScaled(v3.addScaled(v3.addScaled(to, east, 18), north, -18), up, 14);
  } else if (id === 'moon') {
    const ground = groundAt(bodyId, fixedPosition(lat * DEG, lon * DEG, 1));
    const v = landed('landed', landing.vehicle, landing.stagesAlreadyFired, 0, 0, ground);
    vessels = [v];
    to = middleOf(v);
    from = v3.addScaled(v3.addScaled(v3.addScaled(to, east, 14), north, 12), up, 4);
  } else if (ship) {
    const ground = groundAt(bodyId, fixedPosition(lat * DEG, lon * DEG, 1)) + ON_SLIP;
    vessels = [];
    // (A craft never becomes another: each ship has a name of its own.)
    standing = [stands(ship.vehicle, ship.vehicle, at(0, 0, ground), 180, () => false)];
    const off = ship.far === null ? ship.from : v3.addScaled(ship.at, v3.normalize(ship.from), far ?? ship.far);
    [from, to] = [at(off.x, off.y, ground + off.z), at(ship.at.x, ship.at.y, ground + ship.at.z)];
  } else if (inTown) {
    const ground = groundAt(bodyId, fixedPosition(lat * DEG, lon * DEG, 1));
    vessels = [];
    standing = TOWN.flatMap((row, i) => row.map((_, k) => moduleAt(i, k, ground)));
    const inside = (row: number, nth: number, x: number, y: number, z: number): Vec3 => at((row - 1) * ROW_TO_ROW + x, (nth - 1.5) * APART + y, ground + ON_JACKS + z);
    if (id === 'town') [from, to] = [inside(2, 2, 19, 11, 3), inside(1, 2, 0, -2, 0)];
    else if (id === 'window') [from, to] = [inside(2, 2, -1.2, -0.6, EYES), inside(2, 2, 2.1, 0.8, 0)];
    else [from, to] = [inside(1, 0, 0.3, -1.6, EYES), inside(1, 1, 0, 0, EYES - 0.3)];
  } else {
    const ground = groundAt(bodyId, fixedPosition(lat * DEG, lon * DEG, 1));
    const kinds = scenarios.map((s) => s.vehicle).concat(Object.keys(defs.vehicles)).filter((v, i, all) => all.indexOf(v) === i);
    vessels = Array.from({ length: CRAFT }, (_, i) => {
      const vehicle = kinds[i % kinds.length]!;
      // Every fourth has some of its stages gone: a stump, a lander, a capsule.
      const stages = defs.vehicles[vehicle]!.stages.length;
      return landed(`craft-${i}`, vehicle, i % 4 === 3 ? Math.min(stages, 1 + (i % 6)) : 0, ((i % 8) - 3.5) * 45, 60 + Math.floor(i / 8) * 60, ground);
    }).filter((v) => v.parts.length > 0);
    to = at(0, 160, ground + 25);
    from = at(-60, -130, ground + 45);
  }
  const ahead = v3.normalize(v3.sub(to, from));
  const right = v3.normalize(v3.cross(ahead, up));
  return {
    snapshot: {
      ...neutralFlightBlocks(),
      ut,
      simUt: ut,
      revision: 1,
      frame: { epoch: 0, origin: { kind: 'body', bodyId }, rebase: null },
      time: privateClockView(Math.round(ut * TICKS_PER_SECOND), 1, 1, null),
      warp: { index: 0, factor: 1, maxIndex: 0, limitedBy: null, onRails: false },
      scenario: null,
      surfaceTargets: [],
      terrain: { complete: true, pending: false, incompleteQueries: 0 },
      bodies,
      starId: system.starId,
      vessels,
      ...(standing.length > 0 ? { standing } : {}),
      followedVesselId: null,
      navball: neutralNavball('surface'),
      events: [],
      milestones: [],
      mission: { failed: false, failureReason: null, crewAlive: true },
      cheatCounter: 0,
    },
    camera: { mode: inTown || ship ? 'eyes' : 'chase', kind: id === 'window' || id === 'doors' || id === 'hangar' ? 'interior' : 'external', positionRoot: from, qViewToRoot: quat.fromBasis(right, v3.cross(right, ahead), v3.neg(ahead)), fovY: 0.95, insideVesselId: null, focusVesselId: vessels[0]?.id ?? null, focusBodyId: null, exposureCompensation: 0, minEv100: null, fillLight: 0 },
  };
}

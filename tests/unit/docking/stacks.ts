/**
 * Cargo stacks: boxes of plain parts (a container, a plate, a ship's hull with buoyancy) put one on another on the
 * ground, on a deck that is held and on a hull afloat in the game's own swell.
 */
import type { DefLibrary, PartDef, VehicleDef } from '@/core/contracts/defs';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { Island } from '@/sim/island';
import { holdHere } from '@/sim/support/hold';
import { assembleVessel, computeMassProps, seededCraftIds, type Vessel, vesselClearance } from '@/sim/vessel';
import { flatTerrain } from '../session/fixtures';
import { islandAt, setup, TICK0, type Setup } from '../sim-island/helpers';
import { lander, siteOn } from '../sim-island/town';

type Size = [x: number, y: number, z: number];

export interface BoxKind {
  mass: number;
  size: Size;
  /** Legs: probes of the ground at the four lower corners, in the plane of its lower face. */
  feet?: boolean;
  /** Spheres that carry it in water. */
  buoyancy?: { pos: Size; radius: number }[];
  /** What else its one part has (a seat, an engine), and what the stage key does. */
  part?: Partial<PartDef>;
  stages?: VehicleDef['stages'];
}

/** 20 t, 2.5 m high; `z` is up. */
export const CONTAINER: BoxKind = { mass: 2e4, size: [2.5, 6, 2.5], feet: true };
export const DECK: Size = [40, 300, 20];
/** Height of the deck over the hull's origin, m. */
export const DECK_TOP = 15;

/** A hull of the deck's size that floats, whatever it weighs. */
export function hullOf(mass: number): BoxKind {
  const buoyancy: { pos: Size; radius: number }[] = [];
  for (let i = 0; i < 12; i++) for (const side of [-1, 1]) buoyancy.push({ pos: [12.5 * side, -137.5 + 25 * i, -2], radius: 12.47 * Math.cbrt(mass / 1e8) });
  return { mass, size: DECK, buoyancy };
}

export function withBoxes(base: DefLibrary, kinds: Record<string, BoxKind>): DefLibrary {
  const parts: Record<string, PartDef> = { ...base.parts };
  const vehicles: Record<string, VehicleDef> = { ...base.vehicles };
  const likePart = Object.values(base.parts).find((p) => p.modules.length === 0)!;
  const likeVehicle = Object.values(base.vehicles)[0]!;
  for (const [id, k] of Object.entries(kinds)) {
    const [x, y, z] = k.size;
    const centre: Size = [0, 0, k.buoyancy ? DECK_TOP - z / 2 : 0];
    parts[id] = {
      ...likePart,
      id,
      name: id,
      dryMass: k.mass,
      comOffset: [0, 0, k.buoyancy ? 2 : 0],
      inertiaShape: { kind: 'box', size: k.size },
      bounds: { radius: Math.max(x, z) / 2, yMin: -y / 2, yMax: y / 2 },
      attachNodes: [],
      resources: [],
      aero: [],
      contactPoints: k.feet ? [-1, 1].flatMap((sx) => [-1, 1].map((sy) => ({ pos: [(sx * x) / 2, (sy * y) / 2, -z / 2] as Size, radius: 0.15, crashTolerance: 10 }))) : [],
      collision: [{ kind: 'box', centre, size: k.size }],
      buoyancy: k.buoyancy ?? [],
      joint: { maxAccelG: 50 },
      modules: [],
      visual: null,
      ...k.part,
    } as unknown as PartDef;
    vehicles[id] = { ...likeVehicle, id, name: id, parts: [{ id: 'box', def: id, parent: null, stageGroup: 'g' }], stageGroups: [{ id: 'g', label: id }], stages: k.stages ?? [] } as unknown as VehicleDef;
  }
  return { ...base, parts, vehicles };
}

/** A truck: 20 t on four feet with a seat. */
export function truck(base: DefLibrary): BoxKind {
  const seat = Object.values(base.parts).flatMap((p) => p.modules).find((m) => m.type === 'command' && m.crewCapacity > 0)!;
  return { ...CONTAINER, part: { modules: [seat] } };
}

/** A low truck (0.6 m) that a rocket at its back pushes along at some 40 m/s2, lit by the stage key. */
export function rocketTruck(base: DefLibrary): BoxKind {
  const like = Object.values(base.parts).flatMap((p) => p.modules).find((m) => m.type === 'engine' && m.throttleable);
  if (like?.type !== 'engine') throw new Error('no engine that throttles');
  const { gimbal: _fixed, ...fixed } = like;
  const engine = { ...fixed, thrustVac: 1.2e6, minThrottle: 0.1, nozzles: [{ ...like.nozzles[0]!, pos: [0, -3, 0] as Size, dir: [0, -1, 0] as Size }] };
  const plain = truck(base);
  return {
    ...plain,
    size: [2.5, 6, 0.6],
    part: { modules: [...plain.part!.modules!, engine], resources: like.propellants.map((p) => ({ resource: p.resource, capacity: 5000, tankBottomY: -2, tankHeight: 4 })) },
    stages: [{ label: 'Go', icon: 'engine', actions: [{ kind: 'igniteEngines', parts: ['box'] }] }],
  };
}

export const yardSetup = (base: DefLibrary, kinds: Record<string, BoxKind> = {}): Setup => {
  const defs = withBoxes(base, { container: CONTAINER, hull: hullOf(1e8), ...kinds });
  const s = setup(defs);
  return { ...s, deps: { ...s.deps, terrain: flatTerrain(defs, { earth: -4000 }) } };
};

/** A box with its z axis along the vertical at the equator, its origin `height` over the reference radius, moving with the ground. */
export function box(s: Setup, bodyId: string, vehicle: string, id: string, height: number, over?: Vessel): Vessel {
  const v = assembleVessel(s.defs, vehicle, { stagesAlreadyFired: 0, craft: { craftId: id, ownerId: `o-${id}`, joinedTick: TICK0, ids: seededCraftIds() } });
  computeMassProps(v);
  v.surface = 'none';
  v.hold = null;
  const body = s.system.body(bodyId);
  if (over === undefined) {
    v.q = quat.fromTo({ x: 0, y: 0, z: 1 }, { x: 1, y: 0, z: 0 });
    v.r = { x: body.radius + height, y: 0, z: 0 };
    v.v = v3.cross(body.spin, v.r);
    v.w = quat.rotateInv(v.q, body.spin);
    return v;
  }
  // On another: at `height` along its z axis, turning with it.
  const at = { x: 0, y: 0, z: height };
  v.q = quat.clone(over.q);
  v.w = v3.clone(over.w);
  v.r = v3.add(over.r, quat.rotate(over.q, at));
  v.v = v3.add(over.v, quat.rotate(over.q, v3.cross(over.w, at)));
  return v;
}

export function heldHull(s: Setup, bodyId: string): Island {
  const island = islandAt(s, bodyId);
  const hull = box(s, bodyId, 'hull', 'hull', 5.5);
  hull.hold = holdHere('fixed');
  hull.surface = 'landed';
  island.add(hull);
  return island;
}

/** The hull afloat, after it has found its place in the swell. */
export function floatingHull(s: Setup, seconds = 60): Island {
  const island = islandAt(s, 'earth');
  island.add(box(s, 'earth', 'hull', 'hull', 1));
  for (let i = 0; i < seconds * 120; i++) island.step();
  return island;
}

const heightOf = (s: Setup, kind: string): number => (s.defs.parts[kind]!.collision![0] as { size: Size }).size[2];
const GAP = 0.02;
/** Boxes one on another on the hull's deck, each let down from 2 cm; their ids from the bottom. */
export function stackOn(s: Setup, bodyId: string, island: Island, kinds: readonly string[]): string[] {
  const hull = island.member('hull')!.vessel;
  let top = DECK_TOP;
  return kinds.map((kind, k) => {
    const h = heightOf(s, kind);
    const id = `s${k}`;
    island.add(box(s, bodyId, kind, id, top + GAP + h / 2, hull));
    top += GAP + h;
    return id;
  });
}

/** One more on the hull's deck, let down from 2 cm, `x` across and `y` along it. */
export function setDown(s: Setup, island: Island, kind: string, id: string, x: number, y: number): void {
  const hull = island.member('hull')!.vessel;
  const v = box(s, 'earth', kind, id, DECK_TOP + GAP + heightOf(s, kind) / 2, hull);
  const over = quat.rotate(hull.q, { x, y, z: 0 });
  v.r = v3.add(v.r, over);
  v.v = v3.add(v.v, v3.cross(quat.rotate(hull.q, hull.w), over));
  island.add(v);
}

/** A lander over the hull's deck, its legs `gap` from it, coming down on it at `speed`. */
export function overDeck(d: Setup, island: Island, gap: number, speed = 0): Vessel {
  const hull = island.member('hull')!.vessel;
  const v = lander(d, siteOn(d, 'moon'), 0, 0, 0, v3.zero());
  v.q = quat.normalize(quat.mul(hull.q, quat.fromTo({ x: 0, y: 1, z: 0 }, { x: 0, y: 0, z: 1 })));
  const put = (z: number): void => {
    v.r = v3.add(hull.r, quat.rotate(hull.q, { x: 4, y: 0, z }));
  };
  put(DECK_TOP + 20);
  put(DECK_TOP + 20 - vesselClearance(hull, v) + gap);
  v.v = v3.add(v3.add(hull.v, v3.cross(quat.rotate(hull.q, hull.w), v3.sub(v.r, hull.r))), quat.rotate(hull.q, { x: 0, y: 0, z: -speed }));
  v.w = quat.rotateInv(v.q, quat.rotate(hull.q, hull.w));
  return v;
}

/** Where a member's origin is in another's axes. */
export function seenFrom(island: Island, base: string, id: string): Vec3 {
  const b = island.member(base)!.vessel;
  return quat.rotateInv(b.q, v3.sub(island.member(id)!.vessel.r, b.r));
}

/** The angle between two members' upright axes, rad. */
export function leanOf(island: Island, base: string, id: string): number {
  const up = (x: string): Vec3 => quat.rotate(island.member(x)!.vessel.q, { x: 0, y: 0, z: 1 });
  return Math.acos(Math.min(1, v3.dot(up(base), up(id))));
}

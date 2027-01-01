/** Vehicles on made ground: a country of a few formulas laid round one place of a body, and a rig that is driven there as a player drives. */
import type { DefLibrary, SurfaceDef } from '@/core/contracts/defs';
import { DEFAULT_UNIVERSE_RULES } from '@/core/contracts/net';
import type { TerrainProvider, TerrainResidency } from '@/core/contracts/terrain';
import { stepsOf } from '@/core/controls/bind';
import { quat } from '@/core/math/quat';
import { G0 } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { type BodySystem, createBodySystem } from '@/sim/bodies/bodySystem';
import { utOfTick } from '@/sim/clock';
import { controlProfiles } from '@/sim/control/stations';
import { createIsland, type Island } from '@/sim/island';
import { assembleVessel, computeMassProps, seededCraftIds, structureOf, type Vessel } from '@/sim/vessel';
import type { GroundRig } from './trials';

/** Height and surface at a place `east` and `north` of the middle, m. */
export interface Country {
  height?: (east: number, north: number) => number;
  surface?: string;
}

/** Where a vehicle is set down in it. */
export interface Spot {
  east?: number;
  north?: number;
  /** Of the nose, from north, rad. */
  heading?: number;
  /** Of the lowest wheel over the ground, m. */
  over?: number;
  speed?: number;
}

export interface Ground {
  system: BodySystem;
  terrain: TerrainProvider;
}

/** Its height 0 is so far over the reference radius, m: no sea comes there. */
const DRY = 20;

/** The middle of the country lies on the body's x axis, its east is +y and its north +z. Every other body is smooth. */
export function countryOf(defs: DefLibrary, bodyId: string, { height = () => 0, surface = 'concrete' }: Country = {}): Ground {
  const ground: SurfaceDef = defs.surfaces.classes[surface]!;
  const { radius } = defs.bodies[bodyId]!;
  const heightAt = (id: string, dir: Vec3): number => {
    if (id !== bodyId) return 0;
    const l = v3.len(dir) / radius;
    return DRY + height(dir.y / l, dir.z / l);
  };
  const whole: TerrainResidency = { residentLevel: 0, availableLevel: 0, effectiveLevel: 0, complete: true };
  const here = (): Promise<{ ok: true }> => Promise.resolve({ ok: true });
  return {
    system: createBodySystem(defs),
    terrain: {
      heightAt,
      stableHeightAt: heightAt,
      normalAt: (id, dir, baseline) => {
        const up = v3.normalize(dir);
        if (id !== bodyId) return up;
        const [e, n, half] = [radius * up.y, radius * up.z, baseline / 2];
        const east = v3.normalize(v3.cross(v3.unitZ(), up));
        const rise = v3.scale(east, (height(e + half, n) - height(e - half, n)) / baseline);
        return v3.normalize(v3.sub(up, v3.addScaled(rise, v3.cross(up, east), (height(e, n + half) - height(e, n - half)) / baseline)));
      },
      surfaceKind: () => 'land',
      surfaceAt: () => ground,
      bodyLoaded: () => true,
      loadBody: here,
      loadDisc: here,
      release: () => undefined,
      ensureLoaded: () => Promise.resolve(),
      prewarmCollision: () => 0,
      residency: () => whole,
      elevationRange: (id) => {
        const t = defs.bodies[id]?.terrain;
        return { min: t?.minElevation ?? 0, max: t?.maxElevation ?? 0 };
      },
      stableSurfaceBound: () => 0,
      stableSurfaceBoundAt: () => 0,
    },
  };
}

/** A vehicle of wheels and how low they come under its origin, their struts pressed in as its weight has them where things weigh `pull` of what they do on the Earth. */
export function onWheels(defs: DefLibrary, vehicle: string, tick: number, id: string, ownerId: string, pull = 1): { v: Vessel; lowest: number } {
  const v = assembleVessel(defs, vehicle, { stagesAlreadyFired: 0, craft: { craftId: id, ownerId, joinedTick: tick, ids: seededCraftIds() } });
  computeMassProps(v);
  v.surface = 'none';
  v.hold = null;
  let lowest = Infinity;
  for (const { def, state, hub } of structureOf(v).fitted.wheels) {
    const held = def.wheels.map((w) => (w.preload ?? 0) / w.spring);
    state.travel.forEach((x, i) => void (state.travel[i] = Math.fround(Math.max(0, x * pull - held[i]! * (1 - pull)))));
    hub.forEach((h, i) => void (lowest = Math.min(lowest, h.z + state.travel[i]! - def.tread.radius)));
  }
  return { v, lowest };
}

/** How high the point its parts are placed from is when it stands on its wheels on the Earth, m. */
export const standsAt = (defs: DefLibrary, vehicle: string): number => -onWheels(defs, vehicle, 0, vehicle, vehicle).lowest;

/** One set down in a country, its nose `heading` from north. */
export function parkedIn({ system, terrain }: Ground, defs: DefLibrary, bodyId: string, tick: number, vehicle: string, at: Spot, id: string, ownerId: string): Vessel {
  const { east = 0, north = 0, heading = 0, over = 0, speed = 0 } = at;
  const { radius, mu } = defs.bodies[bodyId]!;
  const { v, lowest } = onWheels(defs, vehicle, tick, id, ownerId, mu / radius ** 2 / G0);
  const place = v3.normalize({ x: radius, y: east, z: north });
  const up = terrain.normalAt(bodyId, place, 1);
  const nose = v3.normalize(v3.reject({ x: 0, y: Math.sin(heading), z: Math.cos(heading) }, up));
  const turn = system.orientation(bodyId, utOfTick(tick));
  v.r = quat.rotate(turn, v3.addScaled(v3.scale(place, radius + terrain.heightAt(bodyId, place)), up, over - lowest));
  v.q = quat.normalize(quat.mul(turn, quat.fromBasis(v3.cross(nose, up), nose, up)));
  const spin = system.spin(bodyId);
  v.v = v3.addScaled(v3.cross(spin, v.r), quat.rotate(v.q, v3.unitY()), speed);
  v.w = quat.rotateInv(v.q, spin);
  for (const { def, state } of structureOf(v).fitted.wheels) state.spin.fill(Math.fround(speed / def.tread.radius));
  return v;
}

/** Where vehicles are measured, what the road there is made of and what the open country. */
const HOME = 'earth';
const ROAD = 'concrete';
const COUNTRY = 'grass';
const TICK0 = 120;
const STEP = 1 / 120;
/** Seconds in which it comes to rest on its springs. */
const SETTLES = 3;
const DRIVER = 'driver';

/**
 * Open country: waves of these lengths, m, that run these ways, rad from the nose, so that no two wheels meet the same. Long ones are
 * higher, as the root of their length, as on every ground that was ever measured. One metre between the deepest hollow and the highest crest.
 */
const WAVES = [[12, 0.2], [6, -0.35], [3, 0.5], [1.5, -0.65]] as const;
const DEEPEST = WAVES.reduce((sum, [length]) => sum + 2 * Math.sqrt(length), 0);
const waves = (east: number, north: number): number =>
  WAVES.reduce((sum, [length, way], i) => sum + Math.sqrt(length) * Math.sin((2 * Math.PI * (north * Math.cos(way) + east * Math.sin(way))) / length + i), 0) / DEEPEST;

export function groundRig(defs: DefLibrary, vehicle: string): GroundRig {
  let ground!: Ground;
  let island!: Island;
  let seat = v3.zero();
  // The seat's velocity after the last step, the shaking there, and what it has turned.
  let was = v3.zero();
  let shake = 0;
  let turned = 0;
  let start = { place: v3.zero(), nose: v3.zero() };
  let seq = 0;

  const car = (): Vessel => island.member(vehicle)!.vessel;
  const fixed = (x: Vec3): Vec3 => quat.rotateInv(ground.system.orientation(HOME, island.ut), x);
  const seatMoves = ({ v, q, w }: Vessel): Vec3 => v3.add(v, quat.rotate(q, v3.cross(w, seat)));
  const say = (i: object): void => {
    const got = island.applyInput({ tick: island.tick, accountId: DRIVER, seq: seq++, ...i } as Parameters<Island['applyInput']>[0]);
    if (!got.accepted) throw new Error(`${vehicle}: ${got.reason ?? 'refused'}`);
  };
  const station = () => {
    for (const part of car().parts) for (const def of part.def.form?.stations ?? []) if (def.helm && def.profile !== null) return { part, def, profile: controlProfiles(defs).get(def.profile)! };
    throw new Error(`${vehicle}: nobody can drive it`);
  };
  const levers = (throttle: number, brake: number, steer: number): void => {
    const { number, def } = station().profile;
    const asked: Record<string, number> = { drive: throttle, brake, steer };
    say({ kind: 'controls', station: 1, controls: { profile: number, values: def.channels.map((c) => (c.by === undefined ? stepsOf(c, asked[c.id] ?? 0) : 0)) } });
  };
  const step = (): void => {
    island.step();
    const v = car();
    const up = v3.normalize(v.r);
    const now = seatMoves(v);
    shake = v3.dot(v3.sub(now, was), up) / STEP / G0;
    was = now;
    turned -= (v.w.z - quat.rotateInv(v.q, ground.system.spin(HOME)).z) * STEP;
  };
  const stand = (slope: number, rough: number): void => {
    const level = slope === 0 && rough === 0;
    ground = countryOf(defs, HOME, { surface: level ? ROAD : COUNTRY, height: (east, north) => north * Math.tan(slope) + rough * waves(east, north) });
    island = createIsland({ defs, ...ground, rules: DEFAULT_UNIVERSE_RULES }, { id: 'trial', tick: TICK0, bodyId: HOME, mode: 'authoritative' });
    island.add(parkedIn(ground, defs, HOME, TICK0, vehicle, {}, vehicle, DRIVER));
    const { part, def } = station();
    seat = v3.fromTuple(def.at);
    say({ kind: 'station', account: DRIVER, vesselId: vehicle, craftId: null, key: { craft: vehicle, part: part.instanceId }, item: def.id, number: 1 });
    for (let t = 0; t < SETTLES; t += STEP) step();
    const v = car();
    start = { place: fixed(v.r), nose: fixed(quat.rotate(v.q, v3.unitY())) };
    turned = 0;
  };

  stand(0, 0);
  const { fitted, probes } = structureOf(car());
  const wheels = fitted.wheels.flatMap((f) => f.hub.map((h) => h.y));
  const v = car();
  const up = quat.rotateInv(v.q, v3.normalize(v.r));
  const over = v3.len(v.r) - (defs.bodies[HOME]!.radius + ground.terrain.heightAt(HOME, fixed(v.r)));
  const clearance = over + Math.min(...probes.map((p) => v3.dot(v3.new(p.x, p.y, p.z), up)));

  return {
    dt: STEP,
    known: { wheelbase: Math.max(...wheels) - Math.min(...wheels), clearance },
    stand,
    levers,
    step,
    read() {
      const vessel = car();
      const { r, v: speed, q } = vessel;
      const way = v3.sub(fixed(r), start.place);
      const over = v3.sub(speed, v3.cross(ground.system.spin(HOME), r));
      const top = v3.normalize(r);
      return {
        ahead: v3.dot(way, start.nose),
        aside: v3.dot(way, v3.cross(start.nose, v3.normalize(start.place))),
        turned,
        speed: v3.dot(over, quat.rotate(q, v3.unitY())),
        shake,
        upright: v3.dot(quat.rotate(q, v3.unitZ()), top),
        fuel: vessel.parts.reduce((sum, p) => sum + p.resources.reduce((a, b) => a + b, 0), 0),
      };
    },
  };
}

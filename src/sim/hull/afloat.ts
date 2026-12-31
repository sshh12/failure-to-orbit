/**
 * A VESSEL AS THE FORMULAS OF THIS FOLDER SEE HER: her hull made ready for the load it was drawn for, and how she lies and goes in
 * the sea about her. Her hull, screws and rudders share one record, looked at once a step.
 */
import type { HullModuleDef, HullModuleState } from '@/core/contracts/machines';
import type { EnvironmentSea, VesselEnvironment } from '@/core/contracts/simInternal';
import { mat3, type Mat3 } from '@/core/math/mat';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { partPoint } from '../vessel/geometry';
import type { PartRuntime, Vessel } from '../vessel/types';
import type { HullForce } from './axes';
import { type AddedMass, buildHull, type Hull, type HullLoad } from './build';
import type { HullMotion, ScrewRace } from './forces';
import { aimSea, newSea, type Sea } from './sea';

export interface Ship {
  readonly hull: Hull;
  readonly state: HullModuleState;
  /** Midships on the centre plane at the still waterline, in the vessel's axes. */
  readonly waterline: Vec3;
  /** Her own inertia with nothing aboard; the hull's periods are for that and the water with her. */
  readonly load: HullLoad;
  /** How she lies and goes (`look`), and the swell about her then. */
  readonly at: HullMotion;
  readonly sea: Sea;
  /** Under her centre of mass, body-fixed. */
  readonly under: Vec3;
  /** What each of her screws does to the water, by the id of its module. */
  readonly races: Map<string, ScrewRace>;
  /** She lies still along a quay, and nobody asks her away from it: her lines may be made fast. */
  berthed: boolean;
}

export const noForce = (): HullForce => ({ fx: 0, fy: 0, fz: 0, tx: 0, ty: 0, tz: 0 });

/** The inertia of a part about its own centre of mass, in its axes. Ships state theirs; a box or a drum will do for the rest. */
function inertiaOf({ def }: PartRuntime): Mat3 {
  const shape = def.inertiaShape;
  if (shape.kind === 'tensor') return [shape.i[0], 0, 0, 0, shape.i[1], shape.yz, 0, shape.yz, shape.i[2]];
  const m = def.dryMass / 12;
  const [x, y, z] = shape.size ?? [1.73 * def.bounds.radius, def.bounds.yMax - def.bounds.yMin, 1.73 * def.bounds.radius];
  return [m * (y * y + z * z), 0, 0, 0, m * (x * x + z * z), 0, 0, 0, m * (x * x + y * y)];
}

/** What a craft weighs as it was built, tanks full: a number of its parts alone, so everybody who steps her has the same hull. */
export function loadOf(parts: readonly PartRuntime[], craft: number): HullLoad & { inertia: Vec3 } {
  const own = parts.filter((p) => p.craft === craft);
  const masses = own.map((p) => p.def.dryMass + (p.def.resources ?? []).reduce((sum, r) => sum + r.capacity, 0));
  const mass = masses.reduce((a, b) => a + b, 0);
  const at = own.map((p) => partPoint(p, p.def.comOffset));
  const com = v3.scale(at.reduce((sum, c, i) => v3.addScaled(sum, c, masses[i]!), v3.zero()), 1 / mass);
  const inertia = v3.zero();
  own.forEach((p, i) => {
    const d = v3.sub(at[i]!, com);
    const I = mat3.rotateTensor(mat3.fromQuat(p.rot), inertiaOf(p));
    inertia.x += I[0] + masses[i]! * (d.y * d.y + d.z * d.z);
    inertia.y += I[4] + masses[i]! * (d.x * d.x + d.z * d.z);
    inertia.z += I[8] + masses[i]! * (d.x * d.x + d.y * d.y);
  });
  return { mass, inertia };
}

const ships = new WeakMap<HullModuleState, { of: number; ship: Ship }>();

/** The ship that a hull module makes of its vessel, where there is a sea. */
export function shipOf(vessel: Vessel, part: PartRuntime, def: HullModuleDef, state: HullModuleState, env: VesselEnvironment & { ocean: EnvironmentSea }): Ship {
  const had = ships.get(state);
  if (had !== undefined && had.of === vessel.parts.length && had.ship.sea.count === env.ocean.swell.length) return had.ship;
  const load = loadOf(vessel.parts, part.craft);
  const ship: Ship = {
    hull: buildHull(def, load, { density: env.ocean.density, gravity: env.mu / (env.radius * env.radius) }),
    state,
    waterline: partPoint(part, [0, 0, 0]),
    load,
    at: { up: v3.unitZ(), gravity: 0, height: 0, v: v3.zero(), w: v3.zero(), waterline: v3.zero() },
    sea: newSea(env.ocean.swell.length),
    under: v3.zero(),
    races: new Map(),
    berthed: false,
  };
  ships.set(state, { of: vessel.parts.length, ship });
  return ship;
}

/** The ship a vessel is, by the first hull aboard; null: she has none, or there is no sea on this body. */
export function shipIn(vessel: Vessel, env: VesselEnvironment): Ship | null {
  if (env.ocean === null) return null;
  for (const p of vessel.parts) {
    for (let m = 0; m < p.modules.length; m++) {
      const [def, state] = [p.def.modules[m]!, p.modules[m]!];
      if (def.type === 'hull' && state.type === 'hull') return shipOf(vessel, p, def, state, env as typeof env & { ocean: EnvironmentSea });
    }
  }
  return null;
}

/**
 * Against the pull that is felt at rest on the turning body, in whatever axes `spin` and `c` (from the body's middle) are given: the
 * plumb line, not the radius, for the sea lies square to it.
 */
export function plumb(mu: number, spin: Vec3, c: Vec3): Vec3 {
  const r = v3.len(c);
  return v3.addScaled(v3.cross(spin, v3.cross(spin, c)), c, mu / (r * r * r));
}

/** How the vessel lies and goes at the start of the step `env` describes, and the swell about her then: into `ship`. */
export function look(ship: Ship, vessel: Vessel, env: VesselEnvironment): void {
  const { at, waterline } = ship;
  const { q, w } = vessel;
  const { com } = vessel.mp;
  const ocean = env.ocean!;
  let c = v3.add(vessel.r, quat.rotate(q, com));
  let v = v3.add(vessel.v, quat.rotate(q, v3.cross(w, com)));
  if (env.origin !== undefined) {
    c = v3.add(c, env.origin.r);
    v = v3.add(v, env.origin.v);
  }
  const against = quat.rotateInv(q, plumb(env.mu, env.spin, c));
  at.gravity = v3.len(against);
  at.up = v3.scale(against, 1 / at.gravity);
  const r = v3.len(c);
  at.height = r - env.radius - ocean.level;
  at.v = quat.rotateInv(q, v3.sub(v, v3.cross(env.spin, c)));
  at.w = v3.sub(w, quat.rotateInv(q, env.spin));
  at.waterline = v3.sub(waterline, com);
  const still = quat.conj(env.qFixedToInertial);
  v3.copyTo(ship.under, quat.rotate(still, v3.scale(c, 1 / r)));
  seaAt(ship.sea, ship.under, quat.mul(still, q), env, env.ut);
}

/** The swell under the direction `n` for a hull that lies `q`, both body-fixed, at `ut`. */
export function seaAt(sea: Sea, n: Vec3, q: Quat, env: VesselEnvironment, ut: number): Sea {
  const ocean = env.ocean!;
  return aimSea(sea, ocean.swell, env.mu / (env.radius * env.radius), env.radius + ocean.level, n, q, ut, ocean.calm(n));
}

/** The water that moves with her for the share of her that is in it, into `out`. */
export function waterWith({ hull }: Ship, share: number, out: AddedMass): void {
  for (const k of ['x', 'y', 'z'] as const) {
    out.linear[k] = share * hull.added.linear[k];
    out.angular[k] = share * hull.added.angular[k];
  }
}

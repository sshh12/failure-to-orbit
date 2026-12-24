/**
 * A HULL READY TO BE STEPPED: the columns of water that carry it, the water that moves with it and its damping, worked out once
 * from the ship's lines, its mass and its natural periods (`HullModuleDef`).
 *
 * The waterplane narrows to both ends as 1 - |s|^e and is cut into columns of equal breadth within a station. Fore and aft and
 * side to side are mirror images: the closed form (./response.ts) and the sums over columns (./forces.ts) rest on that.
 */
import type { HullModuleDef } from '@/core/contracts/machines';
import { TWO_PI } from '@/core/math/scalar';
import type { Vec3 } from '@/core/math/vec3';

/** kg/m^3 and m/s^2. */
export interface Water {
  density: number;
  gravity: number;
}

/** The load every figure of the definition is for. */
export interface HullLoad {
  /** kg */
  mass: number;
  /**
   * The ship's own inertia about the vessel's x (pitch), y (roll) and z (yaw), kg m^2. Periods and yaw radius state the WHOLE:
   * what the ship's own does not make up is the water's. Absent = what a ship of its size has.
   */
  inertia?: Vec3;
}

/** Water that moves with a hull, along and about the vessel's axes: kg and kg m^2. */
export interface AddedMass {
  linear: Vec3;
  angular: Vec3;
}

export interface Hull {
  readonly def: HullModuleDef;
  readonly mass: number;
  readonly water: Water;
  /** Stations from the stern, `dx` m each: their middles ahead of midships, breadth and area. */
  readonly nx: number;
  readonly ny: number;
  readonly dx: number;
  readonly x: Float64Array;
  readonly breadth: Float64Array;
  readonly area: Float64Array;
  /** Waterplane, m^2. */
  readonly waterplane: number;
  /** Water a column holds back at rest, and the most it can (she is under), m. */
  readonly column: number;
  readonly columnMost: number;
  /** Height of the centre of mass, and of the point the columns push at, over the still waterline, m. */
  readonly massHeight: number;
  readonly pushHeight: number;
  /** N/m; N m a rad. */
  readonly stiffness: { heave: number; pitch: number; roll: number };
  readonly added: AddedMass;
  /** N s/m; N m s; and what the stations' damping of a turn about the pitch axis is multiplied by to give the stated share. */
  readonly damping: { heave: number; pitch: number; roll: number; pitchByStation: number };
}

const positive = (x: number): boolean => Number.isFinite(x) && x > 0;

/** What a ship of these lines weighs against a turn when nobody says: radii of a quarter of its length, and 85 % of what rolls. */
const PITCH_RADIUS = 0.25;
const ROLL_SHARE = 0.85;

function work(def: HullModuleDef, load: HullLoad, water: Water): Hull {
  const { length: L, beam: B, draught: T, depth, cwp } = def.waterline;
  const [nx, ny] = def.columns;
  const m = load.mass;
  const g = water.gravity;
  const dx = L / nx;
  const e = cwp / (1 - cwp);
  const breadthTo = (s: number): number => s - (Math.sign(s) * Math.abs(s) ** (e + 1)) / (e + 1);
  const x = new Float64Array(nx);
  const breadth = new Float64Array(nx);
  const area = new Float64Array(nx);
  let waterplane = 0;
  let across = 0;
  let along = 0;
  for (let i = 0; i < nx; i++) {
    const s0 = (2 * i) / nx - 1;
    const s1 = (2 * (i + 1)) / nx - 1;
    x[i] = (i + 0.5) * dx - L / 2;
    breadth[i] = (B * (breadthTo(s1) - breadthTo(s0))) / (s1 - s0);
    area[i] = breadth[i]! * dx;
    waterplane += area[i]!;
    along += area[i]! * x[i]! ** 2;
    for (let j = 0; j < ny; j++) across += (area[i]! / ny) * (((j + 0.5) / ny - 0.5) * breadth[i]!) ** 2;
  }
  const volume = m / water.density;
  const column = volume / waterplane;
  // The height the columns push at that gives the stated metacentric height with this waterplane.
  const pushOverKeel = def.kg + def.gm - across / volume;

  const heave = water.density * g * waterplane;
  const pitch = water.density * g * along + m * g * (pushOverKeel - def.kg);
  const roll = m * g * def.gm;
  const per = (T0: number): number => (T0 / TWO_PI) ** 2;
  const all = { x: pitch * per(def.period.pitch), y: roll * per(def.period.roll), z: (1 + def.addedMass.yaw) * m * (def.yawRadius * L) ** 2 };
  const own = load.inertia ?? { x: m * (PITCH_RADIUS * L) ** 2, y: ROLL_SHARE * all.y, z: m * (def.yawRadius * L) ** 2 };
  const added: AddedMass = {
    linear: { x: def.addedMass.sway * m, y: def.addedMass.surge * m, z: heave * per(def.period.heave) - m },
    angular: { x: all.x - own.x, y: all.y - own.y, z: all.z - own.z },
  };
  const heaveDamping = 2 * def.damping.heave * Math.sqrt(heave * (m + added.linear.z));
  const pitchDamping = 2 * def.damping.pitch * Math.sqrt(pitch * all.x);
  return {
    def,
    mass: m,
    water,
    nx,
    ny,
    dx,
    x,
    breadth,
    area,
    waterplane,
    column,
    columnMost: column + depth - T,
    massHeight: def.kg - T,
    pushHeight: pushOverKeel - T,
    stiffness: { heave, pitch, roll },
    added,
    damping: { heave: heaveDamping, pitch: pitchDamping, roll: 2 * def.damping.roll * Math.sqrt(roll * all.y), pitchByStation: pitchDamping / ((heaveDamping * along) / waterplane) },
  };
}

/** Why a ship cannot be as its file says, in words for whoever wrote it; null = it can. */
export function hullFault(def: HullModuleDef, load: HullLoad, water: Water): string | null {
  const { length, beam, draught, depth, cwp } = def.waterline;
  if (!positive(length) || !positive(beam) || !positive(draught) || !(depth > draught)) return 'its waterline needs a length, a beam, a draught and a depth over the draught';
  if (!(cwp > 0 && cwp < 1)) return `a waterplane of ${cwp} of its box: it lies between 0 and 1`;
  if (!positive(load.mass)) return 'it has no mass';
  if (!def.columns.every((n) => Number.isInteger(n) && n >= 1) || def.columns[0] < 2) return `columns ${def.columns.join(' x ')}: at least 2 along and 1 across`;
  if (!positive(def.gm)) return `a metacentric height of ${def.gm} m: she turns over`;
  if (!positive(def.period.heave) || !positive(def.period.pitch) || !positive(def.period.roll)) return 'its periods must be over 0 s';
  // Without damping the swell's answer has no bound at her own period, and with less than none her motion feeds itself.
  const { damping, residuary } = def;
  if (!positive(damping.heave) || !positive(damping.pitch) || !positive(damping.roll)) return 'its damping in heave, pitch and roll must be over 0';
  if (!(damping.rollWithSpeed >= 0 && damping.rollQuadratic >= 0)) return 'the growth of its roll damping must not be negative';
  if (!positive(def.yawRadius)) return `a yaw radius of ${def.yawRadius} of its length: it must be over 0`;
  if (!(def.wetted >= 0 && def.hullForce.crossFlowCd >= 0 && def.windArea.front >= 0 && def.windArea.side >= 0)) return 'its wetted area, wind areas and cross-flow drag must not be negative: they would push it on';
  if (residuary.length === 0) return 'its table of wave drag is empty';
  if (!residuary.every(([froude, drag], i) => drag >= 0 && (i === 0 || froude > residuary[i - 1]![0]))) return 'its table of wave drag needs rising Froude numbers and no negative drag';
  const h = work(def, load, water);
  const pushOverKeel = h.pushHeight + draught;
  if (pushOverKeel < 0 || pushOverKeel > draught) return `gm ${def.gm} m and kg ${def.kg} m put the push of the water ${pushOverKeel.toFixed(1)} m over the keel, outside the ${draught} m she draws`;
  if (!(h.stiffness.pitch > 0)) return `kg ${def.kg} m: she turns over her bow`;
  // A period shorter than the ship's own mass allows would need water of negative mass: the step would blow up.
  const least = (mass: number, stiffness: number): string => (TWO_PI * Math.sqrt(mass / stiffness)).toFixed(1);
  const { linear, angular } = h.added;
  const own = load.inertia ?? { x: load.mass * (PITCH_RADIUS * length) ** 2, y: 0 };
  if (linear.z < 0) return `a heave period of ${def.period.heave} s: at least ${least(load.mass, h.stiffness.heave)} s with its mass`;
  if (angular.x < 0) return `a pitch period of ${def.period.pitch} s: at least ${least(own.x, h.stiffness.pitch)} s with its inertia`;
  if (angular.y < 0) return `a roll period of ${def.period.roll} s: at least ${least(own.y, h.stiffness.roll)} s with its inertia`;
  if (linear.x < 0 || linear.y < 0 || angular.z < 0) return 'the water that moves with it has negative mass in surge, sway or yaw';
  return null;
}

export function buildHull(def: HullModuleDef, load: HullLoad, water: Water): Hull {
  const fault = hullFault(def, load, water);
  if (fault !== null) throw new Error(`hull: ${fault}`);
  return work(def, load, water);
}

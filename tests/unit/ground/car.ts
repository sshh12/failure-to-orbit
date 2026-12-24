/**
 * Whole vehicles on planes, for the tests of the ground kernels: a rigid body on wheels, with the masses, struts and motors of six
 * kinds of vehicle and the tyres and surfaces the game ships. Axes: x starboard, y ahead, z up; the ground is a plane, which may move.
 */
import fs from 'node:fs';
import path from 'node:path';
import type { SurfaceDef, TyreDef } from '@/core/contracts/defs';
import { quat, v3, type Quat, type Vec3 } from '@/core/math';
import type { StrutDef } from '@/sim/ground/suspension';
import { groundOf, type Ground } from '@/sim/ground/tyre';
import { newWheelForce, stepWheel, type Footing } from '@/sim/ground/wheel';

const DEFS = path.resolve(process.cwd(), 'data/defs');
const read = (file: string): unknown => JSON.parse(fs.readFileSync(path.join(DEFS, file), 'utf8'));
export const TYRES: Record<string, TyreDef> = Object.fromEntries(
  fs.readdirSync(path.join(DEFS, 'tyres')).map((f) => {
    const t = read(`tyres/${f}`) as TyreDef;
    return [t.id, t];
  }),
);
export const SURFACES: Record<string, Ground> = Object.fromEntries((read('surfaces.json') as { classes: SurfaceDef[] }).classes.map((c) => [c.id, groundOf(c)]));

export const EARTH_G = 9.81;
export const MOON_G = 1.625;
/** A sub-step of the simulation. */
export const H = 1 / 480;

export interface Vehicle {
  mass: number;
  comHeight: number;
  /** Where each axle stands along the vehicle, and its share of the steering. */
  axles: { y: number; steer: number }[];
  track: number;
  inertia: Vec3;
  strut: StrutDef;
  tyre: TyreDef;
  /** N at the treads of all wheels, W, m/s. */
  force: number;
  power: number;
  topSpeed: number;
  brake: number;
  /** Share of the brakes at the first axle; the rest by equal parts. */
  brakeFront: number;
  steerMax: number;
  /** The gravity its springs are made for. */
  g: number;
}

function vehicle(v: Omit<Vehicle, 'strut' | 'tyre'> & { spring: number; stroke: number; antiRoll: number; tyre: string }): Vehicle {
  const share = Math.sqrt((v.spring * v.mass) / (2 * v.axles.length));
  return { ...v, tyre: TYRES[v.tyre]!, strut: { spring: v.spring, stroke: v.stroke, compress: 0.5 * share, rebound: 0.9 * share, antiRoll: v.antiRoll } };
}
const inertia = (pitch: number, roll: number, yaw: number): Vec3 => ({ x: pitch, y: roll, z: yaw });
const axles = (front: number, rear: number, rearSteer = 0): Vehicle['axles'] => [
  { y: front, steer: 1 },
  { y: rear, steer: rearSteer },
];

export const VEHICLES = {
  light: vehicle({ mass: 2060, comHeight: 0.7, axles: axles(1.18, -1.28), track: 1.61, inertia: inertia(2900, 850, 3300), spring: 32000, stroke: 0.24, antiRoll: 8000, tyre: 'mud-245', power: 150000, force: 16000, topSpeed: 40, brake: 18500, brakeFront: 0.7, steerMax: 0.58, g: EARTH_G }),
  heavy: vehicle({ mass: 2590, comHeight: 0.82, axles: axles(1.68, -1.62), track: 1.82, inertia: inertia(4900, 1600, 5800), spring: 56000, stroke: 0.24, antiRoll: 12000, tyre: 'mud-317', power: 112000, force: 22000, topSpeed: 31, brake: 19000, brakeFront: 0.6, steerMax: 0.55, g: EARTH_G }),
  truck: vehicle({ mass: 9700, comHeight: 1.45, axles: axles(1.95, -1.95), track: 2.05, inertia: inertia(36000, 14000, 38000), spring: 210000, stroke: 0.22, antiRoll: 60000, tyre: 'road-395', power: 205000, force: 65000, topSpeed: 26, brake: 65000, brakeFront: 0.65, steerMax: 0.55, g: EARTH_G }),
  tractor: vehicle({ mass: 5625, comHeight: 0.55, axles: axles(0.95, -0.85), track: 1.35, inertia: inertia(5300, 2300, 6200), spring: 900000, stroke: 0.05, antiRoll: 0, tyre: 'solid-250', power: 65000, force: 40000, topSpeed: 5.4, brake: 30000, brakeFront: 0.6, steerMax: 0.6, g: EARTH_G }),
  rover: vehicle({ mass: 700, comHeight: 0.75, axles: axles(1.14, -1.14, -1), track: 1.83, inertia: inertia(560, 300, 700), spring: 4300, stroke: 0.25, antiRoll: 0, tyre: 'mesh-229', power: 760, force: 620, topSpeed: 3.9, brake: 900, brakeFront: 0.55, steerMax: 0.384, g: MOON_G }),
  cabin: vehicle({ mass: 4000, comHeight: 1.35, axles: [{ y: 2, steer: 1 }, { y: 0, steer: 0 }, { y: -2, steer: -1 }], track: 3, inertia: inertia(9500, 6000, 10500), spring: 14000, stroke: 0.4, antiRoll: 4000, tyre: 'mesh-610', power: 15000, force: 4200, topSpeed: 5.3, brake: 5200, brakeFront: 0.45, steerMax: 0.5, g: MOON_G }),
};

/** A plane at an instant: a point of it, its normal, and the velocity of a point of it over the sub-step just past. */
export interface Plane {
  p: Vec3;
  n: Vec3;
  v(at: Vec3): Vec3;
}
export type Floor = (t: number, h: number) => Plane;
const STILL = v3.zero();
/** Rising ahead by `ahead` and to starboard by `side`, degrees. */
export function slope(ahead = 0, side = 0): Floor {
  const n = v3.normalize({ x: -Math.tan((side * Math.PI) / 180), y: -Math.tan((ahead * Math.PI) / 180), z: 1 });
  const plane: Plane = { p: v3.zero(), n, v: () => STILL };
  return () => plane;
}

/** A floor that moves: where its middle is and how it lies. */
export type Pose = (t: number) => { p: Vec3; q: Quat };
export const floorOf =
  (pose: Pose): Floor =>
  (t, h) => {
    const now = pose(t);
    const was = pose(t - h);
    return {
      p: now.p,
      n: quat.rotate(now.q, v3.unitZ()),
      v: (at) => v3.scale(v3.sub(at, v3.add(was.p, quat.rotate(was.q, quat.rotateInv(now.q, v3.sub(at, now.p))))), 1 / h),
    };
  };
/** A ship's deck under way at 15 m/s that rolls 3 degrees each way in 11 s and heaves a metre in 8 s: the same again every 88 s. */
export const SWELL = 88;
export const deck: Pose = (t) => ({
  p: { x: 0, y: 15 * t, z: Math.cos((2 * Math.PI * t) / 8) },
  q: quat.fromAxisAngle(v3.unitY(), ((3 * Math.PI) / 180) * Math.cos((2 * Math.PI * t) / 11)),
});
/** A ship on her helm: 18 degrees in ten seconds. */
export const turning: Pose = (t) => ({ p: v3.zero(), q: quat.fromAxisAngle(v3.unitZ(), (Math.PI / 100) * t) });
/** A vehicle parked `x` m abeam of the middle of such a floor, and where on it its wheels stand. */
export function parkedOn(pose: Pose, def: Vehicle, ground: Ground, x: number): Car {
  const c = new Car(def, { ground, floor: floorOf(pose) });
  c.r = v3.add(c.r, quat.rotate(pose(0).q, { x, y: 0, z: 0 }));
  c.v = floorOf(pose)(0, H).v(c.r);
  return c;
}
export const placeOn = (pose: Pose, c: Car): Vec3 => quat.rotateInv(pose(c.t).q, v3.sub(v3.addScaled(c.r, quat.rotate(c.q, v3.unitZ()), -c.def.comHeight), pose(c.t).p));

export interface Hands {
  throttle?: number;
  brake?: number;
  steer?: number;
}
export interface CarOptions {
  ground?: Ground;
  wet?: boolean;
  floor?: Floor;
  /** Motors that hold every wheel at one speed; otherwise the torque is shared evenly. */
  locked?: boolean;
  limit?: boolean;
  /** Set down this high over its rest, m. */
  drop?: number;
  /** The corners of its body meet the ground too, so that it can lie on its side or its roof. */
  body?: boolean;
}

export class Car {
  r: Vec3;
  v = v3.zero();
  q: Quat;
  w = v3.zero();
  t = 0;
  steer = 0;
  readonly wheels: { y: number; x: number; steer: number; brake: number; pair: number }[];
  readonly s: { travel: number[]; travelRate: number[]; spin: number[]; ux: number[]; uy: number[] };
  readonly forces;
  private readonly hubZ: number;
  private readonly corners: Vec3[];
  private readonly floor: Floor;

  constructor(
    readonly def: Vehicle,
    readonly o: CarOptions = {},
  ) {
    const n = 2 * def.axles.length;
    const load = (def.mass * def.g) / n;
    this.hubZ = -(def.comHeight - (def.tyre.radius - load / def.tyre.stiffness)) - load / def.strut.spring;
    this.wheels = def.axles.flatMap((a, k) =>
      [-1, 1].map((side, j) => ({ y: a.y, x: (side * def.track) / 2, steer: a.steer, brake: (def.brake * (k === 0 ? def.brakeFront : (1 - def.brakeFront) / (def.axles.length - 1))) / 2, pair: 2 * k + 1 - j })),
    );
    const [front, rear] = [def.axles[0]!.y + def.tyre.radius, def.axles.at(-1)!.y - def.tyre.radius];
    this.corners = o.body ? [-def.track / 2, def.track / 2].flatMap((x) => [front, rear].flatMap((y) => [def.tyre.radius - def.comHeight, def.comHeight].map((z) => ({ x, y, z })))) : [];
    const row = (): number[] => new Array<number>(n).fill(0);
    this.s = { travel: row(), travelRate: row(), spin: row(), ux: row(), uy: row() };
    this.forces = Array.from({ length: n }, newWheelForce);
    this.floor = o.floor ?? slope();
    const p = this.floor(0, H);
    this.q = quat.fromTo(v3.unitZ(), p.n);
    this.r = v3.addScaled(p.p, p.n, def.comHeight + (o.drop ?? 0));
    this.v = v3.clone(p.v(this.r));
  }

  step(hands: Hands, h = H): void {
    const { def } = this;
    const { strut, tyre } = def;
    const n = this.wheels.length;
    const want = (hands.steer ?? 0) * def.steerMax;
    this.steer += Math.max(-h, Math.min(h, want - this.steer));

    const spin = this.s.spin.reduce((a, b) => a + b, 0) / n;
    const rim = Math.abs(spin) * tyre.radius;
    const throttle = hands.throttle ?? 0;
    const motor = (throttle * Math.min(def.force * tyre.radius, (0.8 * def.power) / Math.max(Math.abs(spin), 0.1)) * Math.max(0, Math.min(1, (1.1 * def.topSpeed - rim) / 0.5))) / n;

    const plane = this.floor(this.t, h);
    const up = quat.rotate(this.q, v3.unitZ());
    const upright = v3.dot(up, plane.n);
    const motion = { v: this.v, w: quat.rotate(this.q, this.w) };
    const before = this.s.travel.slice();
    let force: Vec3 = { x: 0, y: 0, z: -def.mass * def.g };
    let torque = v3.zero();
    this.wheels.forEach((wheel, i) => {
      const a = this.steer * wheel.steer;
      const hub = quat.rotate(this.q, { x: wheel.x, y: wheel.y, z: this.hubZ });
      const from = v3.add(this.r, hub);
      const distance = upright > 0.05 ? v3.dot(v3.sub(from, plane.p), plane.n) / upright : Infinity;
      const on: Footing | null = distance < 5 ? { distance, n: plane.n, v: plane.v(v3.addScaled(from, up, -distance)), ground: this.o.ground ?? SURFACES['concrete']!, wet: this.o.wet ?? false } : null;
      const shared = this.o.locked && throttle !== 0 ? Math.max(-1, Math.min(1, (60 * tyre.inertia * (spin - this.s.spin[i]!)) / (0.5 * def.force * tyre.radius))) * 0.5 * def.force * tyre.radius : 0;
      const place = { hub, up, heading: quat.rotate(this.q, { x: Math.sin(a), y: Math.cos(a), z: 0 }) };
      const ask = { drive: motor + shared, brake: (hands.brake ?? 0) * wheel.brake * tyre.radius, limit: this.o.limit ?? true, mass: def.mass / n, pairTravel: before[wheel.pair]! };
      const f = stepWheel(tyre, strut, place, motion, on, ask, this.s, i, h, this.forces[i]!);
      force = v3.add(force, f.force);
      torque = v3.add(torque, v3.cross(f.at, f.force));
    });
    for (const corner of this.corners) {
      const at = quat.rotate(this.q, corner);
      const deep = -v3.dot(v3.sub(v3.add(this.r, at), plane.p), plane.n);
      if (deep <= 0) continue;
      const v = v3.add(this.v, v3.cross(motion.w, at));
      const rise = v3.dot(v, plane.n);
      const press = Math.max(0, def.mass * (400 * deep - 10 * rise));
      const along = v3.addScaled(v, plane.n, -rise);
      const f = v3.addScaled(v3.scale(plane.n, press), along, (-0.5 * press) / (v3.len(along) + 0.1));
      force = v3.add(force, f);
      torque = v3.add(torque, v3.cross(at, f));
    }

    this.v = v3.addScaled(this.v, force, h / def.mass);
    this.r = v3.addScaled(this.r, this.v, h);
    const m = quat.rotateInv(this.q, torque);
    const { w } = this;
    const I = def.inertia;
    this.w = { x: w.x + (h * (m.x - w.y * w.z * (I.z - I.y))) / I.x, y: w.y + (h * (m.y - w.z * w.x * (I.x - I.z))) / I.y, z: w.z + (h * (m.z - w.x * w.y * (I.y - I.x))) / I.z };
    this.q = quat.normalize(quat.mul(this.q, quat.fromRotVec(v3.scale(this.w, h))));
    this.t += h;
  }

  run(seconds: number, hands: Hands | ((c: Car) => Hands), each?: (c: Car) => void): this {
    for (let i = Math.round(seconds / H); i > 0; i--) {
      this.step(typeof hands === 'function' ? hands(this) : hands);
      each?.(this);
    }
    return this;
  }

  /** Along its nose, m/s. */
  get speed(): number {
    return v3.dot(this.v, quat.rotate(this.q, v3.unitY()));
  }
  /** Of its centre of mass over the ground, m. */
  get height(): number {
    const plane = this.floor(this.t, H);
    return v3.dot(v3.sub(this.r, plane.p), plane.n);
  }
  /** Motion and height together, J. */
  get energy(): number {
    const { def, v, w } = this;
    const turning = def.inertia.x * w.x * w.x + def.inertia.y * w.y * w.y + def.inertia.z * w.z * w.z;
    return 0.5 * (def.mass * v3.dot(v, v) + turning) + def.mass * def.g * this.r.z + this.s.spin.reduce((a, s) => a + 0.5 * def.tyre.inertia * s * s, 0);
  }
  /** Its up against the ground's, degrees. */
  get lean(): number {
    return (v3.angle(quat.rotate(this.q, v3.unitZ()), this.floor(this.t, H).n) * 180) / Math.PI;
  }
  get load(): number {
    return this.forces.reduce((a, f) => a + f.load, 0);
  }
}

export const PARKED: Hands = { brake: 1 };

/** Five ships on a flat sea, stepped as the game steps a vessel, with levers in the test's hands. */
import { readFileSync } from 'node:fs';
import type { FenderModuleDef, HullModuleDef, RudderModuleDef, ScrewModuleDef } from '@/core/contracts/machines';
import { quat, type Quat } from '@/core/math/quat';
import { DEG, G0 } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { assistForces, followAssist, HARBOUR_ASSIST } from '@/sim/hull/assist';
import type { HullForce } from '@/sim/hull/axes';
import { fenderForces, type FenderLine } from '@/sim/hull/berth';
import { buildHull, type Hull, type Water } from '@/sim/hull/build';
import { hullForces, rudderForces, screwForces, turnRudder, turnScrew, windForces, type HullMotion, type ScrewRace } from '@/sim/hull/forces';
import { shareWithWater } from '@/sim/hull/kirchhoff';
import { levelled, swayedAttitude, swayedTurn, swayOf, type Swayed } from '@/sim/hull/response';
import { newSea, type Sea } from '@/sim/hull/sea';

export const DT = 1 / 120;
export const KNOT = 0.514444;
export const SEA_WATER: Water = { density: 1025, gravity: G0 };

interface HullFile extends Omit<HullModuleDef, 'type' | 'id'> {
  mass: number;
  screws: (Omit<ScrewModuleDef, 'type' | 'id' | 'at' | 'power'> & { pos: [number, number, number]; powerMW: number; azimuth?: boolean })[];
  rudders: (Omit<RudderModuleDef, 'type' | 'id' | 'at' | 'screw' | 'maxDeg' | 'rateDeg'> & { pos: [number, number, number]; screw: number })[];
  rudderMaxDeg: number;
  rudderRateDeg: number;
}
const FILES = JSON.parse(readFileSync(new URL('./hulls.json', import.meta.url), 'utf8')) as Record<string, HullFile>;
export const SHIPS = Object.keys(FILES);

export function hullFile(name: string): { def: HullModuleDef; mass: number } {
  const { mass, screws, rudders, rudderMaxDeg, rudderRateDeg, ...def } = FILES[name]!;
  void [screws, rudders, rudderMaxDeg, rudderRateDeg];
  return { def: { ...def, type: 'hull', id: 'hull' } as HullModuleDef, mass };
}

/** A wave on the flat sea: eta = a cos(kx x + ky y - w t + phase). */
export interface Wave {
  kx: number;
  ky: number;
  k: number;
  w: number;
  a: number;
  phase: number;
}

/** An irregular sea of a significant height and peak period that runs along +x, short-crested, the same every time. */
export function irregularSea(height: number, period: number, waves: number): Wave[] {
  let h = 3;
  const random = (): number => {
    h = Math.imul(h ^ (h >>> 15), 2246822519) >>> 0;
    h = Math.imul(h ^ (h >>> 13), 3266489917) >>> 0;
    h = ((h ^ (h >>> 16)) + 0x9e3779b9) >>> 0;
    return h / 2 ** 32;
  };
  const wp = (2 * Math.PI) / period;
  return Array.from({ length: waves }, (_, i) => {
    // Bins of equal energy of the Bretschneider spectrum, spread as cos^2 about the sea's direction.
    const w = wp / (-0.8 * Math.log(((i + 0.5) / waves) * 0.985 + 0.0005)) ** 0.25;
    const share = (i * 0.61803398875) % 1;
    let lo = -Math.PI / 2;
    let hi = Math.PI / 2;
    for (let j = 0; j < 40; j++) {
      const t = (lo + hi) / 2;
      if (0.5 + t / Math.PI + Math.sin(2 * t) / (2 * Math.PI) < share) lo = t;
      else hi = t;
    }
    const k = (w * w) / G0;
    return { k, kx: k * Math.cos(lo), ky: k * Math.sin(lo), w, a: Math.sqrt((2 * (height / 4) ** 2) / waves), phase: 2 * Math.PI * random() };
  });
}

/** The swell on the flat sea as a ship at `p` with attitude `q` meets it. */
export function flatSea(sea: Sea, waves: readonly Wave[], p: Vec3, q: Quat, t: number, calm = 1): Sea {
  waves.forEach((w, i) => {
    const k = quat.rotateInv(q, { x: w.kx, y: w.ky, z: 0 });
    sea.kx[i] = k.x;
    sea.ky[i] = k.y;
    sea.kz[i] = k.z;
    sea.k[i] = w.k;
    sea.w[i] = w.w;
    sea.a[i] = calm * w.a;
    sea.phase[i] = w.kx * p.x + w.ky * p.y - w.w * t + w.phase;
  });
  return sea;
}

export interface Pier {
  a: Vec3;
  b: Vec3;
  fender: Pick<FenderModuleDef, 'count' | 'k' | 'damping' | 'max'>;
}

/** Heading 0 = along +y (north), positive to port. */
export const heading = (q: Quat): number => {
  const bow = quat.rotate(q, v3.unitY());
  return Math.atan2(-bow.x, bow.y);
};

export class Ship {
  readonly hull: Hull;
  readonly file: HullFile;
  /** Centre of mass and attitude (vessel's axes to the flat world's, z up); velocity in the world's axes, turning in the vessel's. */
  p: Vec3;
  q: Quat = quat.identity();
  v: Vec3 = v3.zero();
  w: Vec3 = v3.zero();
  t = 0;
  /** Orders. */
  lever: number[];
  rudder = 0;
  /** Where a turning thruster is to push, rad to port from ahead. */
  aim = 0;
  sideways = 0;
  turning = 0;
  tugs = false;
  revs: number[];
  angle: number[];
  assist = [0, 0];
  pressed: number[] = [];
  waves: readonly Wave[] = [];
  calm = 1;
  wind: Vec3 | null = null;
  pier: Pier | null = null;
  /** Of all screws, N. */
  thrust = 0;
  /** What of her is in the water. */
  share = 1;
  /** Where there is water, from the stern; null = everywhere. */
  wet: Uint8Array | null = null;
  readonly motion: HullMotion;
  private sea: Sea = newSea(0);
  private readonly inertia: number[];

  constructor(
    name: string,
    readonly mass = FILES[name]!.mass,
  ) {
    this.file = FILES[name]!;
    const { def } = hullFile(name);
    this.hull = buildHull(def, { mass: this.file.mass }, SEA_WATER);
    this.p = { x: 0, y: 0, z: this.hull.massHeight };
    this.lever = this.file.screws.map(() => 0);
    this.revs = this.file.screws.map(() => 0);
    this.angle = this.file.rudders.map(() => 0);
    this.motion = { up: v3.unitZ(), gravity: G0, height: 0, v: v3.zero(), w: this.w, waterline: { x: 0, y: 0, z: -this.hull.massHeight } };
    // Her own inertia is what the periods leave when the water has its share.
    const { added, stiffness } = this.hull;
    const own = (k: number, period: number, water: number): number => k * (period / (2 * Math.PI)) ** 2 - water;
    this.inertia = [own(stiffness.pitch, def.period.pitch, added.angular.x), own(stiffness.roll, def.period.roll, added.angular.y), this.file.mass * (def.yawRadius * def.waterline.length) ** 2, 0, 0, 0];
  }

  engines(lever: number): void {
    this.lever.fill(lever);
  }

  /** Speed ahead, m/s. */
  get way(): number {
    return quat.rotateInv(this.q, this.v).y;
  }

  look(): HullMotion {
    const m = this.motion;
    m.up = quat.rotateInv(this.q, v3.unitZ());
    m.height = this.p.z;
    m.v = quat.rotateInv(this.q, this.v);
    m.w = this.w;
    return m;
  }

  pierLine(): FenderLine {
    const own = (a: Vec3): Vec3 => quat.rotateInv(this.q, v3.sub(a, this.p));
    return { a: own(this.pier!.a), b: own(this.pier!.b) };
  }

  /** The swell where she is, as she lies. */
  swell(sea = newSea(this.waves.length), q = this.q): Sea {
    return flatSea(sea, this.waves, this.p, q, this.t, this.calm);
  }

  step(): void {
    const { hull, file } = this;
    if (this.sea.count !== this.waves.length) this.sea = newSea(this.waves.length);
    const m = this.look();
    const f: HullForce = { fx: 0, fy: 0, fz: 0, tx: 0, ty: 0, tz: 0 };
    this.share = hullForces(hull, this.swell(this.sea), m, this.wet, f);
    const point = (pos: readonly number[]): Vec3 => ({ x: pos[0]!, y: pos[1]!, z: pos[2]! - hull.massHeight });
    const races: ScrewRace[] = [];
    this.thrust = 0;
    file.screws.forEach((s, i) => {
      const def: ScrewModuleDef = { ...s, type: 'screw', id: `s${i}`, at: s.pos, power: s.powerMW * 1e6 };
      this.revs[i] = turnScrew(def, this.revs[i]!, this.lever[i]!, DT);
      races.push({ into: 0, behind: 0 });
      this.thrust += screwForces(def, hull.water, m, point(s.pos), this.revs[i]!, s.azimuth ? this.aim : 0, f, races[i]!);
    });
    file.rudders.forEach((r, i) => {
      const def: RudderModuleDef = { type: 'rudder', id: `r${i}`, at: r.pos, area: r.area, aspect: r.aspect, inSlipstream: r.inSlipstream, maxDeg: file.rudderMaxDeg, rateDeg: file.rudderRateDeg };
      this.angle[i] = turnRudder(def, this.angle[i]!, this.rudder, DT);
      rudderForces(def, hull, m, point(r.pos), this.angle[i]!, races[r.screw]!, f);
    });
    followAssist(this.assist, this.sideways, this.turning, this.tugs, DT, HARBOUR_ASSIST);
    assistForces(hull, m, this.assist, HARBOUR_ASSIST, f);
    if (this.wind) windForces(hull, m, 1.225, quat.rotateInv(this.q, this.wind), f);
    if (this.pier) fenderForces(hull, m, this.pierLine(), this.pier.fender, f, this.pressed);
    shareWithWater(hull.added, this.share, this.mass, this.inertia, m, f);

    // A rigid body of her own mass under what is left, as any vessel near the ground is stepped.
    const a = quat.rotate(this.q, { x: f.fx, y: f.fy, z: f.fz });
    this.v = { x: this.v.x + (a.x / this.mass) * DT, y: this.v.y + (a.y / this.mass) * DT, z: this.v.z + (a.z / this.mass - G0) * DT };
    const [xx, yy, zz] = this.inertia as [number, number, number];
    const { x, y, z } = this.w;
    this.w = { x: x + ((f.tx - (y * zz * z - z * yy * y)) / xx) * DT, y: y + ((f.ty - (z * xx * x - x * zz * z)) / yy) * DT, z: z + ((f.tz - (x * yy * y - y * xx * x)) / zz) * DT };
    this.p = v3.addScaled(this.p, this.v, DT);
    this.q = quat.normalize(quat.mul(this.q, quat.fromRotVec(v3.scale(this.w, DT))));
    this.t += DT;
  }

  run(seconds: number, each?: () => void): void {
    for (let i = Math.round(seconds / DT); i > 0; i--) {
      this.step();
      each?.();
    }
  }

  /** Steps until `done`; the seconds it took, or Infinity after `most`. */
  until(done: () => boolean, most: number): number {
    const from = this.t;
    while (!done()) {
      if (this.t - from > most) return Infinity;
      this.step();
    }
    return this.t - from;
  }

  /** How she lies against the still sea. */
  sway(): Swayed {
    const still = levelled(this.q, v3.unitZ());
    return { heave: this.p.z - this.hull.massHeight, ...swayOf(still, this.q), heaveRate: this.v.z, rollRate: this.w.y, pitchRate: -this.w.x };
  }

  /** Puts her where the closed form has her, moving as it does. */
  place(still: { p: Vec3; q: Quat }, along: Vec3, s: Swayed): void {
    this.p = { x: still.p.x, y: still.p.y, z: still.p.z + s.heave };
    this.q = swayedAttitude(still.q, s);
    this.v = { x: along.x, y: along.y, z: along.z + s.heaveRate };
    this.w = swayedTurn(s);
  }

  /** A point of her deck in the world: `at` from midships at the waterline. */
  deck(at: Vec3): Vec3 {
    return v3.add(this.p, quat.rotate(this.q, { x: at.x, y: at.y, z: at.z - this.hull.massHeight }));
  }
}

export const deg = (rad: number): number => rad / DEG;

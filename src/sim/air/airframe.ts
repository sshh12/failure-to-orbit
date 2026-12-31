/**
 * THE FORCE OF THE AIR ON AN AIRFRAME, for one motion through it: any angle, any side, forwards or backwards, from standing in
 * the wash of a propeller to several times the speed of sound. Pure: nothing is kept from one call to the next, so the pilot's
 * law may ask what a control would do and the answer is what the flight will do.
 *
 * Each strip is a profile of a finite wing: attached flow up to the angle at which it stalls, a plate across the wind past
 * it, blended between the two. Wings are taken front to back, and the circulation of each bends the air at the strips behind.
 */
import { WAKE_WIDTH, type Airframe } from './build';

/** The craft's motion through the air and where it is over the ground, all in the vessel's axes. */
export interface AirMotion {
  /** kg/m3 and m/s. */
  density: number;
  sound: number;
  /** Velocity of the centre of mass against the air, m/s; body rate, rad/s. */
  vx: number;
  vy: number;
  vz: number;
  wx: number;
  wy: number;
  wz: number;
  /** Centre of mass. */
  cx: number;
  cy: number;
  cz: number;
  /** Height of the centre of mass over whatever lies below it - ground, deck or sea; Infinity = nothing near - and which way is up, unit. */
  height: number;
  ux: number;
  uy: number;
  uz: number;
}

/**
 * Where an evaluation puts its nine numbers: the force (N) and the torque about the centre of mass (N m), rate damping
 * included, then `D`, N m s: HALF of what the wings brake each axis by. A step takes that half at its end, which keeps a small
 * fast craft from shaking itself apart at any length of step: w+ = (w + dt (M + D w)/I) / (1 + dt D/I).
 */
export const AIR_FORCE = 0;
export const AIR_TORQUE = 3;
export const AIR_DAMPING = 6;
export const AIR_OUT = 9;

/** Lift slope of a real profile, as a share of the ideal 2 pi. */
const SECTION_SLOPE = 0.95;
/** Mach number up to which the subsonic slope holds, and from which the supersonic one does. */
const SUBSONIC = 0.9;
const SUPERSONIC = 1.3;
/** Least M^2 - 1 of the supersonic formulas, which have a pole at 1. */
const LEAST_BETA2 = 0.21;
/**
 * Above the speed of sound the slope falls, and the angle of stall with it would move away without end: no profile holds its
 * flow past this, rad, or past its stall at low speed where that is more.
 */
const HELD_AT_MOST = 0.6;
/** The stump of a broken wing lifts so little for its angle that it would never stall: past this no flow holds at any speed, rad. */
const HELD_BY_STUMP = 0.8;
/** The stall begins this far before the angle of greatest lift and is over `soft` after it, rad. */
const STALL_BEGINS = 0.05;
const STALL_SOFT = 0.14;
/** A wing this many spans up does not feel the ground; one that touches it is taken to be this near. */
const GROUND_FELT = 1.5;
const GROUND_LEAST = 0.03;
/** Flap angle from which the flow over it lets go, rad. */
const FLAP_HOLDS = 0.17;
/** Share of a slender body's volume that is turned with the flow. */
const TURNED = 0.85;
/**
 * A plate tumbles about its own span as long as its edges are slower than this share of the wind: its wake turns with it. What it turns
 * faster is braked by the drag of its two halves, over density, area, chord^2, rate and half its drag coefficient: in a wind across it
 * (times that wind), and in still air (times chord and rate).
 */
const TUMBLES_AT = 0.7;
const TURNING_IN_WIND = 1 / 6;
const TURNING_STILL = 1 / 32;

const smooth = (a: number, b: number, x: number): number => {
  if (x <= a) return 0;
  if (x >= b) return 1;
  const t = (x - a) / (b - a);
  return t * t * (3 - 2 * t);
};

/** Circulation of each wing in the evaluation under way, m2/s: written before it is read. */
let circulation = new Float64Array(8);

/**
 * `controls[i]`: the value of `frame.channels[i]`, in the unit of its kind. `slip[i]`: speed that `frame.discs[i]` adds to the
 * air behind it, m/s.
 */
export function airframeForces(frame: Airframe, air: AirMotion, controls: Float64Array, slip: Float64Array, out: Float64Array): void {
  out.fill(0, 0, AIR_OUT);
  const rho = air.density;
  if (!(rho > 0)) return;
  const { vx, vy, vz, wx, wy, wz, cx, cy, cz } = air;
  const half = 0.5 * rho;
  const speed = Math.sqrt(vx * vx + vy * vy + vz * vz);
  const mach = speed / air.sound;
  const sup = smooth(SUBSONIC, SUPERSONIC, mach);
  const beta = Math.sqrt(Math.max(LEAST_BETA2, mach * mach - 1));
  const beta2 = 1 - Math.min(mach, SUBSONIC) ** 2;
  let fx = 0;
  let fy = 0;
  let fz = 0;
  let tx = 0;
  let ty = 0;
  let tz = 0;
  let dx = 0;
  let dy = 0;
  let dz = 0;

  const { wings, loose } = frame;
  if (circulation.length < wings.length) circulation = new Float64Array(wings.length);
  for (let g = 0; g < wings.length; g++) {
    const wing = wings[g]!;
    const { aspect, cosL, tanL } = wing;
    const spans = (air.height + (wing.x - cx) * air.ux + (wing.y - cy) * air.uy + (wing.z - cz) * air.uz) / wing.span;
    // The mirror image of the wake below the ground takes part of it away.
    const mirrored = spans < GROUND_FELT ? Math.exp(-2.48 * Math.pow(2 * Math.max(spans, GROUND_LEAST), 0.768)) : 0;
    const wake = 1 - mirrored;
    const washed = 1 - 0.5 * mirrored;

    // Lift per rad: Helmbold's below the speed of sound, Ackeret's with a loss at the tips above it.
    const free = aspect / wake;
    const slow = (2 * Math.PI * free) / (2 + Math.sqrt(4 + (free * free * (beta2 + tanL * tanL)) / (SECTION_SLOPE * SECTION_SLOPE))) / cosL;
    const fast = sup > 0 ? Math.min((4 / beta) * (1 - 1 / (2 * Math.max(1, free * beta))), (Math.PI * free) / 2) / cosL : 0;
    const a = slow + (fast - slow) * sup;
    // Drag due to lift, per cl^2: of the wake, and above the speed of sound of the lift leaning back with the wing.
    const drag2 = (wake / (Math.PI * aspect * wing.e)) * (1 - sup) + sup / a;
    const flat = Math.min(1.98, 1.11 + 0.018 * aspect);
    const cos3 = 10 * cosL * cosL * cosL;
    const perCirculation = 0.5 / (WAKE_WIDTH * wing.span);
    let circ = 0;

    for (let s = 0; s < wing.sections.length; s++) {
      const { foil, least: inverted, flaps, fold, sense, strips } = wing.sections[s]!;
      if (fold >= 0 && Math.abs(controls[fold]!) > 1e-6) continue;
      let turned = 0;
      let zero = foil.a0;
      let most = foil.clmax;
      let least = -inverted;
      let cd0 = foil.cd0;
      for (let k = 0; k < flaps.length; k++) {
        const f = flaps[k]!;
        const u = controls[f.channel]!;
        const d = u >= 0 ? u * f.plus : -u * f.minus;
        if (d === 0) continue;
        if (f.kind === 'whole') {
          turned += d;
          continue;
        }
        const angle = Math.abs(d);
        if (f.kind === 'leading') {
          most += f.clm * angle;
          continue;
        }
        const lost = angle - FLAP_HOLDS;
        const eta = lost < 0 ? 0.85 : f.slotted ? Math.max(0.55, 0.85 - 0.36 * lost) : Math.max(0.42, 0.85 - 0.72 * lost);
        const shift = f.tau * eta * d;
        zero -= shift;
        if (d > 0) most += a * shift * f.clm;
        else least += a * shift * f.clm;
        const sin = Math.sin(d);
        cd0 += f.drag * sin * sin;
      }
      const limit = sup > 0 ? Math.min(HELD_BY_STUMP, Math.max(HELD_AT_MOST, most / slow)) : HELD_BY_STUMP;
      const stall = zero + Math.min(most / a, limit);
      const under = zero + Math.max(least / a, -limit);
      const soft = foil.soft ?? STALL_SOFT;
      const cm = foil.cm0 - 0.17 * (foil.a0 - zero) * Math.min(a, 5);
      const dragRise = foil.kA / cosL - foil.tc / (cosL * cosL);
      const waveFast = sup > 0 ? (4 * foil.tc * foil.tc * cosL) / beta : 0;

      for (let i = 0; i < strips.length; i++) {
        const p = strips[i]!;
        const { cx: ccx, cy: ccy, cz: ccz, nx, ny, nz } = p;
        const lx = p.px - cx;
        const ly = p.py - cy;
        const lz = p.pz - cz;
        // The strip's own way through the air: the craft's, its turning, and what wings and propellers ahead have done to the air.
        let ax = vx + wy * lz - wz * ly;
        let ay = vy + wz * lx - wx * lz;
        let az = vz + wx * ly - wy * lx;
        for (let k = 0; k < p.wash.length; k++) {
          const w = p.wash[k]!;
          const c = circulation[w.from]! * washed;
          ax -= w.x * c;
          ay -= w.y * c;
          az -= w.z * c;
        }
        for (let k = 0; k < p.slip.length; k++) {
          const w = p.slip[k]!;
          const v = slip[w.disc]!;
          ax += w.x * v;
          ay += w.y * v;
          az += w.z * v;
        }
        const along = ax * ccx + ay * ccy + az * ccz;
        const normal = ax * nx + ay * ny + az * nz;
        const v2 = along * along + normal * normal;
        if (loose) {
          // A wing that flies along its span throws the air aside where it grows wider, and so is turned across the wind. (Where the
          // wind crosses the chord the lift slope holds the share of the tips.)
          const beside = ax * p.sx + ay * p.sy + az * p.sz;
          const wider = p.wider[beside > 0 ? 0 : 1];
          const b2 = beside * beside;
          if (wider > 0 && b2 > 0) {
            const over = ax * wing.fx + ay * wing.fy + az * wing.fz;
            const thrown = (0.25 * Math.PI * rho * wider * Math.abs(beside) * b2) / (b2 + over * over);
            // At mid chord, by the speed there.
            const middle = 0.25 * p.chord;
            const x = lx - middle * ccx;
            const y = ly - middle * ccy;
            const z = lz - middle * ccz;
            const rx = y * nz - z * ny;
            const ry = z * nx - x * nz;
            const rz = x * ny - y * nx;
            const f = -thrown * (normal - middle * (wx * (ccy * nz - ccz * ny) + wy * (ccz * nx - ccx * nz) + wz * (ccx * ny - ccy * nx)));
            fx += f * nx;
            fy += f * ny;
            fz += f * nz;
            tx += f * rx;
            ty += f * ry;
            tz += f * rz;
            dx += 0.5 * thrown * rx * rx;
            dy += 0.5 * thrown * ry * ry;
            dz += 0.5 * thrown * rz * rz;
          }
        }
        if (v2 < 1e-6) continue;
        const v = Math.sqrt(v2);
        const al = Math.atan2(-normal, along) + turned;

        const apart = al > stall - STALL_BEGINS ? smooth(stall - STALL_BEGINS, stall + soft, al) : smooth(-under - STALL_BEGINS, soft - under, -al);
        let cl = 0;
        let cd = 0;
        let centre = 0;
        if (apart < 1) {
          cl = a * (al - zero);
          let wave = 0;
          const past = mach - (dragRise - Math.abs(cl) / cos3 - 0.1077);
          if (past > 0) {
            const r = Math.min(past, 0.16);
            wave = 20 * r * r * r * r;
            wave += (waveFast - wave) * sup;
          }
          cd = cd0 + cl * cl * drag2 + wave;
          centre = 0.2 * sup;
        }
        if (apart > 0) {
          const sin = Math.sin(al);
          const cn = (flat * sin) / (0.56 + 0.44 * Math.abs(sin));
          cl += (cn * Math.cos(al) - cl) * apart;
          cd += (cn * sin + cd0 - cd) * apart;
          centre += (0.25 - 0.175 * (1 - (2 * Math.abs(al)) / Math.PI) - centre) * apart;
        }

        // Lift across the wind the strip meets, drag along it.
        const q = half * v * p.area;
        const lift = cl * q;
        const drag = cd * q;
        const fc = -lift * normal - drag * along;
        const fn = lift * along - drag * normal;
        const px = fc * ccx + fn * nx;
        const py = fc * ccy + fn * ny;
        const pz = fc * ccz + fn * nz;
        fx += px;
        fy += py;
        fz += pz;
        const back = centre * p.chord;
        const x = lx - back * ccx;
        const y = ly - back * ccy;
        const z = lz - back * ccz;
        const moment = cm * (1 - apart) * q * v * p.chord;
        tx += y * pz - z * py + moment * (ccy * nz - ccz * ny);
        ty += z * px - x * pz + moment * (ccz * nx - ccx * nz);
        tz += x * py - y * px + moment * (ccx * ny - ccy * nx);

        const brake = 0.5 * q * a;
        const rx = ly * nz - lz * ny;
        const ry = lz * nx - lx * nz;
        const rz = lx * ny - ly * nx;
        dx += brake * rx * rx;
        dy += brake * ry * ry;
        dz += brake * rz * rz;
        const sx = ccy * nz - ccz * ny;
        const sy = ccz * nx - ccx * nz;
        const sz = ccx * ny - ccy * nx;
        const turning = wx * sx + wy * sy + wz * sz;
        const excess = Math.abs(turning) - (2 * TUMBLES_AT * v) / p.chord;
        if (excess > 0) {
          const held = half * flat * p.area * p.chord * p.chord * (TURNING_IN_WIND * apart * Math.abs(normal) + TURNING_STILL * p.chord * Math.abs(turning));
          const slows = turning > 0 ? -held * excess : held * excess;
          tx += slows * sx;
          ty += slows * sy;
          tz += slows * sz;
          dx += 0.5 * held * sx * sx;
          dy += 0.5 * held * sy * sy;
          dz += 0.5 * held * sz * sz;
        }
        circ += sense * v * cl * p.area;
      }
    }
    // Its wake is behind a wing only as far as it flies nose first.
    const ahead = speed > 1e-3 ? (vx * wing.fx + vy * wing.fy + vz * wing.fz) / speed : 0;
    circulation[g] = circ * perCirculation * Math.max(0, ahead);
  }

  const pods = frame.pods;
  for (let i = 0; i < pods.length; i++) {
    const p = pods[i]!;
    const lx = p.x - cx;
    const ly = p.y - cy;
    const lz = p.z - cz;
    const ax = vx + wy * lz - wz * ly;
    const ay = vy + wz * lx - wx * lz;
    const az = vz + wx * ly - wy * lx;
    const along = ax * p.ax + ay * p.ay + az * p.az;
    const sx = ax - along * p.ax;
    const sy = ay - along * p.ay;
    const sz = az - along * p.az;
    let area = p.def.cda * (p.channel < 0 ? 1 : controls[p.channel]!);
    if (p.def.wave) area += p.def.wave * smooth(0.88, 1.08, mach) * (mach > 1.15 ? Math.max(0.4, 1 - 0.2895 * Math.pow(mach - 1.15, 0.57)) : 1);
    const ka = -half * area * Math.abs(along) * along;
    const kc = p.def.ld ? -half * p.def.ld * Math.sqrt(sx * sx + sy * sy + sz * sz) : 0;
    const px = ka * p.ax + kc * sx;
    const py = ka * p.ay + kc * sy;
    const pz = ka * p.az + kc * sz;
    // A slender body in a slanting wind is turned across it.
    const turn = rho * (p.def.vol ?? 0) * TURNED * along;
    fx += px;
    fy += py;
    fz += pz;
    tx += ly * pz - lz * py + turn * (sy * p.az - sz * p.ay);
    ty += lz * px - lx * pz + turn * (sz * p.ax - sx * p.az);
    tz += lx * py - ly * px + turn * (sx * p.ay - sy * p.ax);
  }

  if (loose && frame.discs.every((_, i) => slip[i] === 0)) {
    // Still air gives nothing its speed: what the formulas put in, a wing that flies by itself is braked by. (A propeller's wind does.)
    const given = fx * vx + fy * vy + fz * vz + tx * wx + ty * wy + tz * wz;
    if (given > 0) {
      const brake = given / (wx * wx + wy * wy + wz * wz);
      if (Number.isFinite(brake)) {
        tx -= brake * wx;
        ty -= brake * wy;
        tz -= brake * wz;
        dx += 0.5 * brake;
        dy += 0.5 * brake;
        dz += 0.5 * brake;
      }
    }
  }

  out[0] = fx;
  out[1] = fy;
  out[2] = fz;
  out[3] = tx;
  out[4] = ty;
  out[5] = tz;
  out[6] = dx;
  out[7] = dy;
  out[8] = dz;
}

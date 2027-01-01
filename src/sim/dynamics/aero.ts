/**
 * Aerodynamic forces (sim-design 8.2) of the vessel's parts and of its modules, evaluated in the vessel frame about the CoM.
 *
 * Sign convention used throughout: `V` is the velocity of a point of the vessel RELATIVE TO THE AIR (the
 * atmosphere co-rotates with the body). Drag opposes V.
 *
 * Left out: the lift of a slender body at a small angle, (base / side) sin 2a (NASA TN D-6996), which pushes a stack aside at its
 * nose. What that costs: a stack a few degrees off the wind bends and drifts less than a real one, and a dropped stage comes
 * down engines first about twice as fast as it should.
 */
import { PHYSICS_DT, type MachTable } from '@/core/contracts/defs';
import type { ModuleAir } from '../modules/kind';
import { airModules } from '../modules';
import { AERO_AXISYM, AERO_CAPSULE, AERO_LUMP, type AeroElem, type Structure } from '../vessel/structure';
import type { Vessel } from '../vessel/types';

export const FLAT_PLATE_CD = 1.28;
/** Of a cylinder's length: how far from its middle the two points lie whose mean is that of the whole side (Gauss). */
const SIDE_POINTS = 1 / (2 * Math.sqrt(3));
/** Axial-force factor of a blunt capsule flying apex-first, relative to shield-first. */
export const CAPSULE_APEX_FIRST_FACTOR = 0.6;
/** Drag coefficient of a blunt capsule flying side on, over the area of its base. */
const CAPSULE_BROADSIDE = 0.65;

export function machLookup(table: MachTable, mach: number): number {
  const n = table.length;
  if (n === 0) return 0;
  if (mach <= table[0]![0]) return table[0]![1];
  if (mach >= table[n - 1]![0]) return table[n - 1]![1];
  for (let i = 1; i < n; i++) {
    const b = table[i]!;
    if (mach <= b[0]) {
      const a = table[i - 1]!;
      return a[1] + ((b[1] - a[1]) * (mach - a[0])) / (b[0] - a[0]);
    }
  }
  return table[n - 1]![1];
}

/** Refresh the Mach-dependent coefficients of every element (once per step). */
export function refreshAeroCoefficients(st: Structure, mach: number): void {
  for (let i = 0; i < st.aero.length; i++) {
    const e = st.aero[i]!;
    if (e.tabF) e.cdF = machLookup(e.tabF, mach);
    if (e.tabA) e.cdA = machLookup(e.tabA, mach);
  }
}

export interface AeroOut {
  fx: number;
  fy: number;
  fz: number;
  tx: number;
  ty: number;
  tz: number;
}

export const aeroOut: AeroOut = { fx: 0, fy: 0, fz: 0, tx: 0, ty: 0, tz: 0 };

/** The motion in hand as the modules are asked for it; written anew by each call. */
const air: ModuleAir = { density: 0, vx: 0, vy: 0, vz: 0, wx: 0, wy: 0, wz: 0 };

/** Force and moment of one blunt-capsule element for the air-relative velocity V (VES) of its reference point. */
function capsule(e: AeroElem, rho: number, vx: number, vy: number, vz: number, wx: number, wy: number, wz: number, out: AeroOut, lx: number, ly: number, lz: number): void {
  const speed = Math.sqrt(vx * vx + vy * vy + vz * vz);
  if (speed < 1e-6) return;
  const tx = vx / speed;
  const ty = vy / speed;
  const tz = vz / speed;
  const qA = 0.5 * rho * speed * speed * e.area;
  // cos(alpha): alpha is the angle between the shield normal (-axis) and the direction of travel.
  const ta = tx * e.ax + ty * e.ay + tz * e.az;
  const cosA = -ta;
  const sinA = Math.sqrt(Math.max(0, 1 - cosA * cosA));
  const ca = (cosA >= 0 ? 1 : CAPSULE_APEX_FIRST_FACTOR) * e.cdF * cosA * cosA;
  // Axial force opposes the motion along the axis.
  const fa = -qA * ca * (ta >= 0 ? 1 : -1);
  let fx = fa * e.ax;
  let fy = fa * e.ay;
  let fz = fa * e.az;
  // Normal force: along the lateral component of the air's motion relative to the body (-V lateral).
  if (sinA > 1e-9) {
    // (Within 30 degrees of an end the measured lift is the whole of it; from there the side meets the wind more and more.)
    const cn = e.cn * Math.abs(2 * sinA * cosA) + (CAPSULE_BROADSIDE * Math.max(0, sinA * sinA - 0.25)) / 0.75;
    const k = (-qA * cn) / sinA;
    fx += k * (tx - ta * e.ax);
    fy += k * (ty - ta * e.ay);
    fz += k * (tz - ta * e.az);
  }
  // Static moment restoring toward shield-first: q A D Cm_alpha ((-axis) x t).
  const ms = qA * e.diameter * e.cmAlpha;
  let mx = ms * (-e.ay * tz + e.az * ty);
  let my = ms * (-e.az * tx + e.ax * tz);
  let mz = ms * (-e.ax * ty + e.ay * tx);
  // Pitch/yaw damping on the rate component normal to the axis.
  const wa = wx * e.ax + wy * e.ay + wz * e.az;
  const md = (qA * e.diameter * e.diameter * e.cmq) / (2 * speed);
  mx -= md * (wx - wa * e.ax);
  my -= md * (wy - wa * e.ay);
  mz -= md * (wz - wa * e.az);
  out.fx += fx;
  out.fy += fy;
  out.fz += fz;
  out.tx += mx + (ly * fz - lz * fy);
  out.ty += my + (lz * fx - lx * fz);
  out.tz += mz + (lx * fy - ly * fx);
}

/**
 * Sum of the aerodynamic forces of the parts and the modules (VES axes) and their torque about the CoM, written to `out`.
 * (vx, vy, vz): air-relative velocity of the CoM in VES; (wx, wy, wz): angular velocity in VES.
 */
export function evalAero(vessel: Vessel, st: Structure, rho: number, vx: number, vy: number, vz: number, wx: number, wy: number, wz: number, out: AeroOut): void {
  out.fx = out.fy = out.fz = out.tx = out.ty = out.tz = 0;
  if (!(rho > 0)) return;
  const com = vessel.mp.com;
  const half = 0.5 * rho;
  const elems = st.aero;
  for (let i = 0; i < elems.length; i++) {
    const e = elems[i]!;
    // Lever arm of the element reference point and its local velocity V + w x l.
    const lx = e.px - com.x;
    const ly = e.py - com.y;
    const lz = e.pz - com.z;
    const ux = vx + (wy * lz - wz * ly);
    const uy = vy + (wz * lx - wx * lz);
    const uz = vz + (wx * ly - wy * lx);
    if (e.kind === AERO_AXISYM) {
      const va = ux * e.ax + uy * e.ay + uz * e.az;
      // Axial: the leading face takes the drag.
      const fwd = va > 0;
      const cd = fwd ? e.cdF * e.expF : e.cdA * e.expA;
      if (cd > 0) {
        const f = -half * e.area * cd * va * Math.abs(va);
        const fx = f * e.ax;
        const fy = f * e.ay;
        const fz = f * e.az;
        const ax = (fwd ? e.fx : e.bx) - com.x;
        const ay = (fwd ? e.fy : e.by) - com.y;
        const az = (fwd ? e.fz : e.bz) - com.z;
        out.fx += fx;
        out.fy += fy;
        out.fz += fz;
        out.tx += ay * fz - az * fy;
        out.ty += az * fx - ax * fz;
        out.tz += ax * fy - ay * fx;
      }
      // Cross-flow on the side, half of it at each of two points about the centre of pressure: they feel the part's own turning,
      // and brake it as the whole side would.
      const arm = (SIDE_POINTS * e.ld) / e.diameter;
      for (let end = -1; end <= 1; end += 2) {
        const at = end * arm;
        const sx = lx + at * e.ax;
        const sy = ly + at * e.ay;
        const sz = lz + at * e.az;
        const cx = vx + (wy * sz - wz * sy) - va * e.ax;
        const cy = vy + (wz * sx - wx * sz) - va * e.ay;
        const cz = vz + (wx * sy - wy * sx) - va * e.az;
        const k = -0.5 * half * e.ld * e.cdCross * Math.sqrt(cx * cx + cy * cy + cz * cz);
        const fx = k * cx;
        const fy = k * cy;
        const fz = k * cz;
        out.fx += fx;
        out.fy += fy;
        out.fz += fz;
        out.tx += sy * fz - sz * fy;
        out.ty += sz * fx - sx * fz;
        out.tz += sx * fy - sy * fx;
      }
    } else if (e.kind === AERO_CAPSULE) {
      capsule(e, rho, ux, uy, uz, wx, wy, wz, out, lx, ly, lz);
    } else if (e.kind === AERO_LUMP) {
      // The air stops a part, it never throws it back: in air thick enough to do that within a step the drag is the one that
      // is left at the step's end.
      const c = half * e.area * Math.sqrt(ux * ux + uy * uy + uz * uz);
      const f = -c / (1 + (c * PHYSICS_DT) / vessel.parts[e.part]!.def.dryMass);
      const fx = f * ux;
      const fy = f * uy;
      const fz = f * uz;
      out.fx += fx;
      out.fy += fy;
      out.fz += fz;
      out.tx += ly * fz - lz * fy;
      out.ty += lz * fx - lx * fz;
      out.tz += lx * fy - ly * fx;
    } else {
      const vn = ux * e.ax + uy * e.ay + uz * e.az;
      const f = -half * e.area * FLAT_PLATE_CD * Math.abs(vn) * vn;
      const fx = f * e.ax;
      const fy = f * e.ay;
      const fz = f * e.az;
      out.fx += fx;
      out.fy += fy;
      out.fz += fz;
      out.tx += ly * fz - lz * fy;
      out.ty += lz * fx - lx * fz;
      out.tz += lx * fy - ly * fx;
    }
  }
  air.density = rho;
  air.vx = vx;
  air.vy = vy;
  air.vz = vz;
  air.wx = wx;
  air.wy = wy;
  air.wz = wz;
  airModules(vessel, st, air, out);
  takesOnly(vessel, vx, vy, vz, wx, wy, wz, out);
}

/**
 * The air takes energy from a craft and gives it none. In air so thick that the force of this moment, held for a whole step, would
 * throw a light craft back faster than it came, it is given the share of the force that takes the most.
 */
function takesOnly(vessel: Vessel, vx: number, vy: number, vz: number, wx: number, wy: number, wz: number, out: AeroOut): void {
  const { mass, inv } = vessel.mp;
  const { fx, fy, fz, tx, ty, tz } = out;
  const turns = inv[0] * tx * tx + inv[1] * ty * ty + inv[2] * tz * tz + 2 * (inv[3] * tx * ty + inv[4] * tx * tz + inv[5] * ty * tz);
  const push = (fx * fx + fy * fy + fz * fz) / mass + turns;
  const takes = -(fx * vx + fy * vy + fz * vz + tx * wx + ty * wy + tz * wz);
  if (!(push * PHYSICS_DT > takes)) return;
  const k = Math.max(0, takes) / (push * PHYSICS_DT);
  out.fx *= k;
  out.fy *= k;
  out.fz *= k;
  out.tx *= k;
  out.ty *= k;
  out.tz *= k;
}

/** True when the vessel currently flies on an active blunt-capsule element (a lifting capsule). */
export function hasLiftingCapsule(st: Structure): boolean {
  for (const e of st.aero) if (e.kind === AERO_CAPSULE) return true;
  return false;
}

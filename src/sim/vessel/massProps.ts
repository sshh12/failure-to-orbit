/**
 * Mass, centre of mass and inertia tensor of a vessel from its parts and current resource amounts
 * (sim-design 6.2). Propellant is settled at the bottom of its tank, so the CoM moves as tanks drain.
 */
import type { PartDef } from '@/core/contracts/defs';
import type { TensorInertia } from '@/core/contracts/form';
import { mat3, type Mat3 } from '@/core/math/mat';
import type { Vec3 } from '@/core/math/vec3';
import type { MassProps, PartRuntime, Vessel } from './types';
import { panelCentroid } from './structure';

/** I w for the symmetric tensor [xx, yy, zz, xy, xz, yz]. */
export const applyTensor = (i: readonly number[], w: Vec3): Vec3 => ({
  x: i[0]! * w.x + i[3]! * w.y + i[4]! * w.z,
  y: i[3]! * w.x + i[1]! * w.y + i[5]! * w.z,
  z: i[4]! * w.x + i[5]! * w.y + i[2]! * w.z,
});

/** Principal moments (about the shape's own CoM) per unit mass: [Ixx, Iyy (axial), Izz]. */
export function unitInertia(shape: Exclude<PartDef['inertiaShape'], TensorInertia>): [number, number, number] {
  const r = shape.r ?? 0;
  const h = shape.h ?? 0;
  switch (shape.kind) {
    case 'solidCylinder': {
      const t = (3 * r * r + h * h) / 12;
      return [t, (r * r) / 2, t];
    }
    case 'shellCylinder': {
      const t = (6 * r * r + h * h) / 12;
      return [t, r * r, t];
    }
    case 'cone': {
      const t = (3 * r * r) / 20 + (3 * h * h) / 80;
      return [t, (3 * r * r) / 10, t];
    }
    case 'sphere': {
      const s = (2 * r * r) / 5;
      return [s, s, s];
    }
    case 'box': {
      const [x, y, z] = shape.size ?? [0, 0, 0];
      return [(y * y + z * z) / 12, (x * x + z * z) / 12, (x * x + y * y) / 12];
    }
  }
}

/** The principal moments of a published tensor per unit mass, and the turn about X that takes their axes to the part's. */
function principal(t: TensorInertia, mass: number): { unit: [number, number, number]; turn: Mat3 } {
  const [xx, yy, zz] = t.i;
  const angle = Math.atan2(2 * t.yz, yy - zz) / 2;
  const c = Math.cos(angle);
  const s = Math.sin(angle);
  const cross = 2 * t.yz * s * c;
  return {
    unit: [xx / mass, (yy * c * c + cross + zz * s * s) / mass, (yy * s * s - cross + zz * c * c) / mass],
    turn: [1, 0, 0, 0, c, -s, 0, s, c],
  };
}

/** True for a part that is fixed to the ground and therefore not part of the flying mass (unreleased launch clamp). */
export function isGroundFixed(p: PartRuntime): boolean {
  for (let m = 0; m < p.modules.length; m++) {
    if (p.modules[m]!.type === 'launchClamp') return true;
  }
  return false;
}

export function partDryMass(p: PartRuntime): number {
  return p.panel ? p.def.dryMass / p.panel.count : p.def.dryMass;
}

export function partMass(p: PartRuntime): number {
  let m = partDryMass(p);
  for (let r = 0; r < p.resources.length; r++) m += p.resources[r]!;
  return m;
}

// Scratch accumulators (module-level, reused; the function is not re-entrant, which is fine on one thread).
let sm = 0;
let sx = 0;
let sy = 0;
let sz = 0;
let ixx = 0;
let iyy = 0;
let izz = 0;
let ixy = 0;
let ixz = 0;
let iyz = 0;

/** Add a body of mass m at c with principal unit inertia (px, py, pz) in a frame rotated by matrix R (row-major). */
function addBody(m: number, cx: number, cy: number, cz: number, px: number, py: number, pz: number, R: Mat3 | null): void {
  sm += m;
  sx += m * cx;
  sy += m * cy;
  sz += m * cz;
  // Parallel axis about the VES origin.
  ixx += m * (cy * cy + cz * cz);
  iyy += m * (cx * cx + cz * cz);
  izz += m * (cx * cx + cy * cy);
  ixy -= m * cx * cy;
  ixz -= m * cx * cz;
  iyz -= m * cy * cz;
  if (R === null) {
    ixx += m * px;
    iyy += m * py;
    izz += m * pz;
  } else {
    // R diag(p) R^T
    ixx += m * (R[0] * R[0] * px + R[1] * R[1] * py + R[2] * R[2] * pz);
    iyy += m * (R[3] * R[3] * px + R[4] * R[4] * py + R[5] * R[5] * pz);
    izz += m * (R[6] * R[6] * px + R[7] * R[7] * py + R[8] * R[8] * pz);
    ixy += m * (R[0] * R[3] * px + R[1] * R[4] * py + R[2] * R[5] * pz);
    ixz += m * (R[0] * R[6] * px + R[1] * R[7] * py + R[2] * R[8] * pz);
    iyz += m * (R[3] * R[6] * px + R[4] * R[7] * py + R[5] * R[8] * pz);
  }
}

interface RotCache {
  qx: number;
  qy: number;
  qz: number;
  qw: number;
  /** Part -> VES rotation matrix (null = identity) and the matrix that takes the inertia principal frame to VES. */
  rm: Mat3 | null;
  im: Mat3 | null;
  unit: [number, number, number];
}
const rotCache = new WeakMap<PartRuntime, RotCache>();

function partRot(p: PartRuntime): RotCache {
  let c = rotCache.get(p);
  const q = p.rot;
  if (!c || c.qx !== q.x || c.qy !== q.y || c.qz !== q.z || c.qw !== q.w) {
    const identity = q.x === 0 && q.y === 0 && q.z === 0;
    const rm = identity ? null : mat3.fromQuat(q);
    const shape = p.def.inertiaShape;
    let unit: [number, number, number];
    let im = rm;
    if (shape.kind === 'tensor') {
      const own = principal(shape, p.def.dryMass);
      unit = own.unit;
      im = rm ? mat3.mul(rm, own.turn) : own.turn;
    } else unit = unitInertia(shape);
    if (p.panel) {
      // One fairing panel: a thin curved plate, approximated by a box chord x height x sagitta whose
      // principal frame is the part frame rotated about Y by the panel azimuth.
      const half = Math.PI / p.panel.count;
      const b = p.def.bounds;
      const chord = 2 * b.radius * Math.sin(half);
      const sag = b.radius * (1 - Math.cos(half));
      const h = b.yMax - b.yMin;
      unit = [(h * h + sag * sag) / 12, (chord * chord + sag * sag) / 12, (chord * chord + h * h) / 12];
      const az = ((p.panel.index + 0.5) * 2 * Math.PI) / p.panel.count;
      const cs = Math.cos(az);
      const sn = Math.sin(az);
      // Columns: tangential (cos, 0, -sin), Y, radial (sin, 0, cos).
      const local: Mat3 = [cs, 0, sn, 0, 1, 0, -sn, 0, cs];
      im = rm ? mat3.mul(rm, local) : local;
    }
    c = { qx: q.x, qy: q.y, qz: q.z, qw: q.w, rm, im, unit };
    rotCache.set(p, c);
  }
  return c;
}

/** Recompute vessel.mp from the parts. Unreleased launch clamps are ground structure and carry no flight mass. */
export function computeMassProps(vessel: Vessel): void {
  sumDry(vessel);
  sumPropellant(vessel);
  settle(vessel);
}

/** The sums begun with the parts themselves, their tanks empty. */
function sumDry(vessel: Vessel): void {
  sm = sx = sy = sz = ixx = iyy = izz = ixy = ixz = iyz = 0;
  const parts = vessel.parts;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    const def = p.def;
    if (vessel.hold?.kind === 'clamps' && isGroundFixed(p)) continue;
    const rc = partRot(p);
    const R = rc.rm;
    const dry = partDryMass(p);
    let ox = def.comOffset[0];
    let oy = def.comOffset[1];
    let oz = def.comOffset[2];
    if (p.panel) {
      const c = panelCentroid(def, p.panel.index, p.panel.count);
      ox = c.x;
      oy = c.y;
      oz = c.z;
    }
    let cx: number;
    let cy: number;
    let cz: number;
    if (R === null) {
      cx = p.pos.x + ox;
      cy = p.pos.y + oy;
      cz = p.pos.z + oz;
    } else {
      cx = p.pos.x + R[0] * ox + R[1] * oy + R[2] * oz;
      cy = p.pos.y + R[3] * ox + R[4] * oy + R[5] * oz;
      cz = p.pos.z + R[6] * ox + R[7] * oy + R[8] * oz;
    }
    if (dry > 0) addBody(dry, cx, cy, cz, rc.unit[0], rc.unit[1], rc.unit[2], rc.im);
  }
}

/** What is in the tanks, added to the sums. */
function sumPropellant(vessel: Vessel): void {
  const parts = vessel.parts;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    const def = p.def;
    const res = def.resources;
    if (res) {
      if (vessel.hold?.kind === 'clamps' && isGroundFixed(p)) continue;
      const rc = partRot(p);
      const R = rc.rm;
      const shape = def.inertiaShape;
      for (let k = 0; k < res.length; k++) {
        const amount = p.resources[k]!;
        if (amount <= 0) continue;
        const rd = res[k]!;
        const fill = rd.capacity > 0 ? amount / rd.capacity : 0;
        const hf = fill * rd.tankHeight;
        const y = rd.tankBottomY + hf / 2;
        // Tank axis = part Y; the propellant column is a solid cylinder of height hf.
        let tx = p.pos.x;
        let ty = p.pos.y + y;
        let tz = p.pos.z;
        if (R !== null) {
          tx = p.pos.x + R[1] * y;
          ty = p.pos.y + R[4] * y;
          tz = p.pos.z + R[7] * y;
        }
        if (shape.kind === 'tensor' || shape.r === undefined) {
          // Nothing says how wide its tanks are: the fuel is spread as the part is.
          addBody(amount, tx, ty, tz, rc.unit[0], rc.unit[1], rc.unit[2], rc.im);
          continue;
        }
        const rad = shape.r;
        const t = (3 * rad * rad + hf * hf) / 12;
        addBody(amount, tx, ty, tz, t, (rad * rad) / 2, t, R);
      }
    }
  }
}

/** The mass, the centre of mass and the tensor about it, from the sums. */
function settle(vessel: Vessel): void {
  const mp = vessel.mp;
  if (sm <= 0) {
    mp.mass = 0;
    mp.com.x = mp.com.y = mp.com.z = 0;
    mp.i = [1, 1, 1, 0, 0, 0];
    mp.inv = [1, 1, 1, 0, 0, 0];
    return;
  }
  const cx = sx / sm;
  const cy = sy / sm;
  const cz = sz / sm;
  mp.mass = sm;
  mp.com.x = cx;
  mp.com.y = cy;
  mp.com.z = cz;
  // Shift from the origin to the CoM.
  const a = ixx - sm * (cy * cy + cz * cz);
  const b = iyy - sm * (cx * cx + cz * cz);
  const c = izz - sm * (cx * cx + cy * cy);
  const d = ixy + sm * cx * cy;
  const e = ixz + sm * cx * cz;
  const f = iyz + sm * cy * cz;
  const I = mp.i;
  I[0] = a;
  I[1] = b;
  I[2] = c;
  I[3] = d;
  I[4] = e;
  I[5] = f;
  // Symmetric inverse.
  const c00 = b * c - f * f;
  const c01 = e * f - d * c;
  const c02 = d * f - e * b;
  const det = a * c00 + d * c01 + e * c02;
  const inv = mp.inv;
  if (!(Math.abs(det) > 1e-30)) {
    inv[0] = a > 0 ? 1 / a : 1;
    inv[1] = b > 0 ? 1 / b : 1;
    inv[2] = c > 0 ? 1 / c : 1;
    inv[3] = inv[4] = inv[5] = 0;
    return;
  }
  const id = 1 / det;
  inv[0] = c00 * id;
  inv[1] = (a * c - e * e) * id;
  inv[2] = (a * b - d * d) * id;
  inv[3] = c01 * id;
  inv[4] = c02 * id;
  inv[5] = (d * e - a * f) * id;
}

interface MassCache {
  /** The amounts of every part's resources, in part order, and what `computeMassProps` made of them. */
  amounts: Float64Array;
  clamped: boolean;
  /** `Structure.moved` it was taken at. */
  moved: number;
  /** The sums of the parts themselves: a burn changes only what is in the tanks. */
  dry: Float64Array;
  made: MassProps;
}
const massCache = new WeakMap<object, MassCache>();

const sameMassProps = (a: MassProps, b: MassProps): boolean => {
  if (a.mass !== b.mass || a.com.x !== b.com.x || a.com.y !== b.com.y || a.com.z !== b.com.z) return false;
  for (let i = 0; i < 6; i++) if (a.i[i] !== b.i[i] || a.inv[i] !== b.inv[i]) return false;
  return true;
};

/**
 * `computeMassProps`, left out while the tanks hold what they held when it last ran, and of what they are in only once: the
 * same numbers to the bit. `st` is the vessel's structure cache, which every other change of its mass (its parts and where
 * they are) replaces.
 */
export function keepMassProps(vessel: Vessel, st: { readonly moved: number }): void {
  const parts = vessel.parts;
  const clamped = vessel.hold?.kind === 'clamps';
  let c = massCache.get(st);
  const dryKept = c !== undefined && c.clamped === clamped && c.moved === st.moved;
  let same = c !== undefined && dryKept && sameMassProps(c.made, vessel.mp);
  if (c === undefined) {
    let n = 0;
    for (let i = 0; i < parts.length; i++) n += parts[i]!.resources.length;
    c = { amounts: new Float64Array(n), clamped, moved: st.moved, dry: new Float64Array(10), made: { mass: NaN, com: { x: 0, y: 0, z: 0 }, i: [0, 0, 0, 0, 0, 0], inv: [0, 0, 0, 0, 0, 0] } };
    massCache.set(st, c);
  }
  const a = c.amounts;
  for (let i = 0, k = 0; i < parts.length; i++) {
    const res = parts[i]!.resources;
    for (let r = 0; r < res.length; r++, k++) {
      if (a[k] === res[r]) continue;
      a[k] = res[r]!;
      same = false;
    }
  }
  if (same) return;
  const d = c.dry;
  if (dryKept) {
    sm = d[0]!;
    sx = d[1]!;
    sy = d[2]!;
    sz = d[3]!;
    ixx = d[4]!;
    iyy = d[5]!;
    izz = d[6]!;
    ixy = d[7]!;
    ixz = d[8]!;
    iyz = d[9]!;
  } else {
    sumDry(vessel);
    d.set([sm, sx, sy, sz, ixx, iyy, izz, ixy, ixz, iyz]);
  }
  sumPropellant(vessel);
  settle(vessel);
  const mp = vessel.mp;
  c.clamped = clamped;
  c.moved = st.moved;
  c.made.mass = mp.mass;
  c.made.com.x = mp.com.x;
  c.made.com.y = mp.com.y;
  c.made.com.z = mp.com.z;
  for (let i = 0; i < 6; i++) {
    c.made.i[i] = mp.i[i]!;
    c.made.inv[i] = mp.inv[i]!;
  }
}

/** Flight mass of a vessel without recomputing the tensor. */
export function vesselMass(vessel: Vessel): number {
  let m = 0;
  for (const p of vessel.parts) {
    if (vessel.hold?.kind === 'clamps' && isGroundFixed(p)) continue;
    m += partMass(p);
  }
  return m;
}

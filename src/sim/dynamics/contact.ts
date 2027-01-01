/**
 * Ground contact and water (sim-design 9.2-9.4): penalty probes with stick-slip friction evaluated in the
 * rotating body frame, telescoping landing-leg struts, crash tolerances on land and water, buoyancy
 * spheres with slam drag on the shared swell surface.
 *
 * Friction is a bristle model: each touching probe keeps an anchor point fixed to the ground; a spring
 * and damper pull the probe toward it, and the anchor slides when the force would exceed mu * Fn. A
 * resting vessel therefore truly stops instead of creeping.
 *
 * THE CRASH LAW judges how fast a part is driven INTO the surface: the speed of its point along the normal at the first
 * contact, against its crash tolerance. What it does along the surface is friction's: a fast slide brakes the vessel, tips
 * it over (and what then comes down is judged in its turn) and WEARS the part that slides, which is destroyed when it is
 * worn through (`wearOf`, ./crush.ts). In water the slide is the drag's, and its load the joints' and the crew's.
 *
 * A LEG THAT COLLAPSES (its pad met the ground faster than the pad's crash tolerance, or its strut was pushed past its
 * stroke and `LEG_OVERSTROKE`) STILL MEETS THE GROUND: from the sub-step of its collapse, what
 * is left of it is a rigid structural contact at the length its strut had when it collapsed - its pad moved up the strut
 * by that length (kept in the leg's `compression`), with the vessel's structural stiffness and damping and, at its first
 * contact, ITS PAD'S OWN CRASH TOLERANCE (the definitions'). A COLLAPSED LEG CARRIES LOAD, IT DOES NOT SHIELD WHAT IS ABOVE IT
 * (contact-docking builder 18): a leg whose pad met the ground faster than its tolerance gives way, and what is left of it
 * meets the ground at that speed in the same sub-step - the gear part is destroyed and the craft meets the ground with what
 * is above it at the speed it arrives at, each part judged by its own tolerance. A leg that gives way slower (its strut past
 * its stroke, or its pad's lateral limit) carries the craft on what is left of it. It never falls on through the ground.
 *
 * WHAT A PAD STANDS ON is the ground or what was built or parked over it (`Footing`), whichever is higher under it: one law
 * for a plain, a roof and a barge. On open ground a pad has its own friction, on what was built the surface's times its own.
 * The point it sticks to is kept in the axes of the body, and is carried along with a floor that moves over it. Hull points meet the ground and the water alone: what
 * else a hull runs into is the contact solver's (../contact/pass.ts).
 */
import type { SurfaceDef } from '@/core/contracts/defs';
import type { FrameRef } from '@/core/contracts/frames';
import type { SimEvent } from '@/core/contracts/sim';
import type { VesselEnvironment } from '@/core/contracts/simInternal';
import type { SupportHit, SupportQuery } from '@/core/contracts/support';
import type { Quat } from '@/core/math/quat';
import { LEG_BOTTOM_STIFFNESS, LEG_OVERSTROKE, LEG_REBOUND_DAMPING_FACTOR } from '../modules/legs';
import { moduleFeet, modulesAloft, touchModules } from '../modules';
import { eventPartId } from '../vessel/ids';
import type { SupportWorld } from '../support/types';
import { wearOf } from './crush';
import type { Probe, Structure } from '../vessel/structure';
import type { Vessel } from '../vessel/types';

/** Default stiffness of a structural probe for a 20 t vessel, N/m (scaled with vessel mass). */
export const PROBE_STIFFNESS = 4e6;
export const PROBE_REFERENCE_MASS = 20000;
export const PROBE_DAMPING_RATIO = 0.6;
/** Sub-stepping starts when a probe is within this distance of ground or water, m. */
export const CONTACT_RANGE = 5;
/**
 * The least altitude above which no terrain query is made at all, m: the ground ceiling of a body whose ground
 * stands well below it (`VesselEnvironment.groundCeiling`, which the environment hands over per body).
 */
export const TERRAIN_QUERY_CEILING = 25000;
export const WATER_DRAG_CD = 0.8;
/** Linear water damping: force = k rho V_submerged sqrt(g / a) v for a sphere of radius a. */
export const WATER_LINEAR_DAMPING = 0.5;
/** Lateral strut stiffness as a multiple of the axial spring. */
const LEG_LATERAL_STIFFNESS_FACTOR = 4;

/** Rigid-body state used inside the contact sub-steps: CoM position/velocity (BCI), rotation matrix VES->BCI, body rate (VES). */
export interface BodyState {
  rx: number;
  ry: number;
  rz: number;
  vx: number;
  vy: number;
  vz: number;
  /** Row-major 3x3. */
  m: number[];
  wx: number;
  wy: number;
  wz: number;
}

export interface ContactOut {
  /** Force in BCI axes and torque about the CoM in VES axes. */
  fx: number;
  fy: number;
  fz: number;
  tx: number;
  ty: number;
  tz: number;
  maxForce: number;
  anyContact: boolean;
  submergedVolume: number;
  /**
   * Parts destroyed by impact and legs collapsed in this step (the step applies them when it ends). A collapsed leg
   * carries the length its strut had when it collapsed, m: what is left of it meets the ground at that length from the
   * sub-step of its collapse on (`collapseLegs` keeps it in the leg's `compression`).
   */
  crashedParts: number[];
  collapsedLegs: { probe: Probe; crushed: number }[];
  /** Floors that a pad met for the first time in this step, and how fast, m/s. */
  trodden: { on: FrameRef; speed: number }[];
}

/** What there is to stand on besides the ground: who is asked, and the surfaces by their number. */
export interface Footing {
  support: SupportWorld;
  surfaces: readonly SurfaceDef[];
}

export const contactOut: ContactOut = { fx: 0, fy: 0, fz: 0, tx: 0, ty: 0, tz: 0, maxForce: 0, anyContact: false, submergedVolume: 0, crashedParts: [], collapsedLegs: [], trodden: [] };

function rotInvQ(q: Quat, x: number, y: number, z: number, out: number[]): void {
  // rotate by conj(q)
  const qx = -q.x;
  const qy = -q.y;
  const qz = -q.z;
  const tx = 2 * (qy * z - qz * y);
  const ty = 2 * (qz * x - qx * z);
  const tz = 2 * (qx * y - qy * x);
  out[0] = x + q.w * tx + (qy * tz - qz * ty);
  out[1] = y + q.w * ty + (qz * tx - qx * tz);
  out[2] = z + q.w * tz + (qx * ty - qy * tx);
}

function rotQ(q: Quat, x: number, y: number, z: number, out: number[]): void {
  const tx = 2 * (q.y * z - q.z * y);
  const ty = 2 * (q.z * x - q.x * z);
  const tz = 2 * (q.x * y - q.y * x);
  out[0] = x + q.w * tx + (q.y * tz - q.z * ty);
  out[1] = y + q.w * ty + (q.z * tx - q.x * tz);
  out[2] = z + q.w * tz + (q.x * ty - q.y * tx);
}

const tmp = [0, 0, 0];
const dirObj = { x: 0, y: 0, z: 0 };

/** The length leg probe `pr` was crushed by in this step (it collapsed in an earlier sub-step), or -1. */
function crushedInStep(out: ContactOut, pr: Probe): number {
  const c = out.collapsedLegs;
  for (let i = 0; i < c.length; i++) if (c[i]!.probe === pr) return c[i]!.crushed;
  return -1;
}

/** The broadphase of a vessel that is known to be far from every surface: no probe is in range, nothing is asked of the terrain. */
export function noContactBroadphase(vessel: Vessel, st: Structure): boolean {
  st.waterHere = false;
  st.waterHeight = -Infinity;
  st.buried = false;
  vessel.groundClearance = Infinity;
  clearNear(st);
  return false;
}

/**
 * Decide whether this step needs contact sub-steps: finds the probes within CONTACT_RANGE (plus the
 * distance covered in one step) of terrain or water, samples the water surface, and stores the height of
 * the lowest probe in vessel.groundClearance. `qFixed` is BCBF -> BCI at the start of the step. `standing`: there are other
 * floors about, and a pad may stand on one of them out of reach of the ground.
 */
export function contactBroadphase(vessel: Vessel, st: Structure, env: VesselEnvironment, dt: number, standing = false): boolean {
  const r = vessel.r;
  const rr = Math.sqrt(r.x * r.x + r.y * r.y + r.z * r.z);
  const alt = rr - env.radius;
  st.waterHere = false;
  st.waterHeight = -Infinity;
  st.buried = false;
  if (alt - st.boundingRadius > env.groundCeiling || !(rr > 0)) {
    vessel.groundClearance = Infinity;
    clearNear(st, standing);
    return false;
  }
  const qf = env.qFixedToInertial;
  rotInvQ(qf, r.x / rr, r.y / rr, r.z / rr, tmp);
  dirObj.x = tmp[0]!;
  dirObj.y = tmp[1]!;
  dirObj.z = tmp[2]!;
  let hT = env.terrainHeight(dirObj, Math.max(0.3, 0.02 * Math.max(alt, 0)));
  if (alt - hT - st.boundingRadius < 50) hT = env.terrainHeight(dirObj);
  // Backstop: no point of a vessel whose origin is deeper than its bounding radius can be above ground.
  st.buried = alt - hT < -st.boundingRadius;
  let surface = hT;
  if (env.ocean !== null && env.surfaceKind(dirObj) === 'water') {
    st.waterHere = true;
    st.waterHeight = env.ocean.waterHeight(dirObj);
    if (st.waterHeight > surface) surface = st.waterHeight;
  }
  // Speed relative to the rotating surface.
  const sp = env.spin;
  const vx = vessel.v.x - (sp.y * r.z - sp.z * r.y);
  const vy = vessel.v.y - (sp.z * r.x - sp.x * r.z);
  const vz = vessel.v.z - (sp.x * r.y - sp.y * r.x);
  const margin = CONTACT_RANGE + Math.sqrt(vx * vx + vy * vy + vz * vz) * dt * 2;
  const clear = alt - surface - st.boundingRadius;
  if (clear > margin + st.boundingRadius) {
    vessel.groundClearance = Math.max(0, clear);
    clearNear(st, standing);
    return false;
  }
  // THE WATER IS ASKED FOR AT EACH POINT, on a shore: a craft with its middle over the beach floats by what is over the sea.
  // (With its middle over the sea all of it is: what of it is over the beach stands on the beach.)
  const ocean = env.ocean;
  const shore = ocean !== null && !st.waterHere && hT - ocean.waterHeight(dirObj) < 2 * st.boundingRadius;
  /** The water over the ground at `dirObj`, which stands at `ground`; -Infinity: none. */
  const waterAt = (ground: number): number => {
    const h = ocean!.waterHeight(dirObj);
    return h > ground && env.surfaceKind(dirObj) === 'water' ? h : -Infinity;
  };
  // Per-probe pass.
  const q = vessel.q;
  let minGap = Infinity;
  let any = false;
  // `crushed` < 0: the probe where it is; >= 0: a collapsed leg's pad, moved up its strut by that length.
  const visit = (pr: Probe, crushed: number): void => {
    if (crushed < 0) rotQ(q, pr.x, pr.y, pr.z, tmp);
    else {
      const sv = pr.legs!.strut[pr.leg]!;
      rotQ(q, pr.x + crushed * sv.x, pr.y + crushed * sv.y, pr.z + crushed * sv.z, tmp);
    }
    const px = r.x + tmp[0]!;
    const py = r.y + tmp[1]!;
    const pz = r.z + tmp[2]!;
    const pl = Math.sqrt(px * px + py * py + pz * pz);
    rotInvQ(qf, px / pl, py / pl, pz / pl, tmp);
    dirObj.x = tmp[0]!;
    dirObj.y = tmp[1]!;
    dirObj.z = tmp[2]!;
    const ground = env.terrainHeight(dirObj);
    let gap = pl - env.radius - ground - pr.radius;
    pr.water = shore ? waterAt(ground) : st.waterHeight;
    if (pr.water > -Infinity) gap = Math.min(gap, pl - env.radius - pr.water);
    pr.near = gap < margin;
    pr.hasNormal = false;
    if (pr.near) any = true;
    if (gap < minGap) minGap = gap;
  };
  for (let i = 0; i < st.probes.length; i++) visit(st.probes[i]!, -1);
  for (let i = 0; i < st.feet.length; i++) st.feet[i]!.near = false;
  moduleFeet(st, visit);
  if ((st.waterHere || shore) && env.ocean !== null) {
    for (let i = 0; i < st.buoy.length; i++) {
      const b = st.buoy[i]!;
      rotQ(q, b.x, b.y, b.z, tmp);
      const px = r.x + tmp[0]!;
      const py = r.y + tmp[1]!;
      const pz = r.z + tmp[2]!;
      const pl = Math.sqrt(px * px + py * py + pz * pz);
      rotInvQ(qf, px / pl, py / pl, pz / pl, tmp);
      dirObj.x = tmp[0]!;
      dirObj.y = tmp[1]!;
      dirObj.z = tmp[2]!;
      b.waterHeight = shore ? waterAt(env.terrainHeight(dirObj)) : env.ocean.waterHeight(dirObj);
      const gap = pl - env.radius - b.waterHeight - b.radius;
      if (gap < margin) any = true;
      if (gap < minGap) minGap = gap;
    }
  } else {
    for (let i = 0; i < st.buoy.length; i++) st.buoy[i]!.waterHeight = -Infinity;
  }
  if (shore) st.waterHere = st.probes.some(isOverWater) || st.feet.some(isOverWater) || st.buoy.some((b) => b.waterHeight > -Infinity);
  vessel.groundClearance = Number.isFinite(minGap) ? Math.max(0, minGap) : Math.max(0, clear);
  return any;
}

const isOverWater = (p: Probe): boolean => p.water > -Infinity;

/** A probe that touched is off what it touched. A collapsed leg keeps the length it was crushed by. */
function letGo(pr: Probe, crushed: number): void {
  if (!pr.s.inContact) return;
  pr.s.inContact = false;
  pr.s.hasAnchor = false;
  if (pr.legs === null) return;
  pr.legs.state.contact[pr.leg] = false;
  if (crushed < 0) pr.legs.state.compression[pr.leg] = 0;
}

function leave(p: Probe): void {
  p.near = false;
  p.s.inContact = false;
  p.s.hasAnchor = false;
  p.s.wet = false;
}

/** `standing`: the pads keep what they hold, for a floor other than the ground may be under them. */
function clearNear(st: Structure, standing = false): void {
  for (let i = 0; i < st.probes.length; i++) leave(st.probes[i]!);
  for (let i = 0; i < st.feet.length; i++) {
    if (!standing) leave(st.feet[i]!);
    else {
      st.feet[i]!.near = false;
      st.feet[i]!.s.wet = false;
    }
  }
  if (!standing) modulesAloft(st);
  for (let i = 0; i < st.buoy.length; i++) st.carried.buoyWet[i] = false;
}

const nrm = [0, 0, 0];
const anc = [0, 0, 0];

/** How far under a pad a floor is looked for beyond what the pad covers in two sub-steps, m. */
const PAD_LOOK = 0.3;
/** Length over which the floor under a pad is levelled, m. */
const PAD_BASELINE = 0.3;
/** A floor that goes over the ground slower than this stands still, m/s: the arithmetic of a planet's turn is no motion. */
const FLOOR_STILL = 1e-6;
const under: SupportQuery = { probe: 'skid', from: { x: 0, y: 0, z: 0 }, dir: { x: 0, y: 0, z: 0 }, reach: 0, sub: 0, baseline: PAD_BASELINE, self: -1, built: true };
const floorHit: SupportHit = { frame: { kind: 'orbit', body: '' }, gap: 0, at: { x: 0, y: 0, z: 0 }, n: { x: 0, y: 0, z: 0 }, v: { x: 0, y: 0, z: 0 }, surface: -1, wet: false, carrier: -1 };
/** What a pad lays on the floor under it, and where. */
const laidAt = { x: 0, y: 0, z: 0 };
const laid = { x: 0, y: 0, z: 0 };

/**
 * Contact and buoyancy forces for the rigid-body state `b`. `qf` is BCBF -> BCI at the evaluation time, `h` the length of
 * the sub-step the forces act for, s (the wear of what slides). First-contact crash checks append to out.crashedParts /
 * out.collapsedLegs and emit touchdown / splash events. `sub`: which sub-step of the step it is, for `footing`.
 */
export function evalContact(vessel: Vessel, st: Structure, env: VesselEnvironment, b: BodyState, qf: Quat, ut: number, h: number, sub: number, footing: Footing | null, events: SimEvent[], out: ContactOut): void {
  out.fx = out.fy = out.fz = out.tx = out.ty = out.tz = 0;
  out.maxForce = 0;
  out.anyContact = false;
  out.submergedVolume = 0;
  const com = vessel.mp.com;
  const mass = vessel.mp.mass;
  const m = b.m;
  const sp = env.spin;
  const kDef = PROBE_STIFFNESS * (mass / PROBE_REFERENCE_MASS);
  const cDef = 2 * PROBE_DAMPING_RATIO * Math.sqrt((kDef * mass) / 4);

  /**
   * The contact of one probe. `crushed` < 0: the probe as it is (a structural probe, or the pad of a leg that stands).
   * `crushed` >= 0: WHAT IS LEFT OF A COLLAPSED LEG - a rigid structural contact, its pad moved up the strut by `crushed`
   * (the vessel's structural stiffness and damping; its pad's own crash tolerance at its first contact).
   */
  const doProbe = (pr: Probe, crushed: number): void => {
    const lg = pr.legs;
    pr.floor = false;
    if (!pr.near && (footing === null || lg === null)) return;
    let lx: number;
    let ly: number;
    let lz: number;
    if (crushed < 0) {
      lx = pr.x - com.x;
      ly = pr.y - com.y;
      lz = pr.z - com.z;
    } else {
      const sv = pr.legs!.strut[pr.leg]!;
      lx = pr.x + crushed * sv.x - com.x;
      ly = pr.y + crushed * sv.y - com.y;
      lz = pr.z + crushed * sv.z - com.z;
    }
    // Lever and point in BCI.
    const Lx = m[0]! * lx + m[1]! * ly + m[2]! * lz;
    const Ly = m[3]! * lx + m[4]! * ly + m[5]! * lz;
    const Lz = m[6]! * lx + m[7]! * ly + m[8]! * lz;
    const px = b.rx + Lx;
    const py = b.ry + Ly;
    const pz = b.rz + Lz;
    const pl = Math.sqrt(px * px + py * py + pz * pz);
    const upx = px / pl;
    const upy = py / pl;
    const upz = pz / pl;
    // Velocity of the point relative to the rotating ground.
    const cxv = b.wy * lz - b.wz * ly;
    const cyv = b.wz * lx - b.wx * lz;
    const czv = b.wx * ly - b.wy * lx;
    let vx = b.vx + m[0]! * cxv + m[1]! * cyv + m[2]! * czv - (sp.y * pz - sp.z * py);
    let vy = b.vy + m[3]! * cxv + m[4]! * cyv + m[5]! * czv - (sp.z * px - sp.x * pz);
    let vz = b.vz + m[6]! * cxv + m[7]! * cyv + m[8]! * czv - (sp.x * py - sp.y * px);

    // Water entry (crash check only; buoyancy comes from the spheres).
    if (st.waterHere && pr.near) {
      const wet = pl - env.radius - pr.water < 0;
      if (wet && !pr.s.wet && -(vx * upx + vy * upy + vz * upz) > pr.crashWater) addCrash(pr, out);
      pr.s.wet = wet;
    }

    let depth = -Infinity;
    if (pr.near) {
      rotInvQ(qf, upx, upy, upz, tmp);
      dirObj.x = tmp[0]!;
      dirObj.y = tmp[1]!;
      dirObj.z = tmp[2]!;
      depth = env.radius + env.terrainHeight(dirObj) + pr.radius - pl;
    }
    // How the floor under the pad goes over the ground; null: it is the ground.
    let floor: SupportHit | null = null;
    let fvx = 0;
    let fvy = 0;
    let fvz = 0;
    if (lg !== null && footing !== null) {
      under.from.x = px;
      under.from.y = py;
      under.from.z = pz;
      under.dir.x = -upx;
      under.dir.y = -upy;
      under.dir.z = -upz;
      under.sub = sub;
      under.reach = pr.radius + lg.def.legs[pr.leg]!.stroke + LEG_OVERSTROKE + 2 * h * Math.sqrt(vx * vx + vy * vy + vz * vz) + PAD_LOOK;
      if (footing.support.cast(under, floorHit)) {
        pr.floor = true;
        if (pr.radius - floorHit.gap > depth) {
          floor = floorHit;
          depth = pr.radius - floor.gap;
          fvx = floor.v.x - (sp.y * floor.at.z - sp.z * floor.at.y);
          fvy = floor.v.y - (sp.z * floor.at.x - sp.x * floor.at.z);
          fvz = floor.v.z - (sp.x * floor.at.y - sp.y * floor.at.x);
          if (fvx * fvx + fvy * fvy + fvz * fvz < FLOOR_STILL * FLOOR_STILL) fvx = fvy = fvz = 0;
          vx -= fvx;
          vy -= fvy;
          vz -= fvz;
        }
      }
    }
    if (depth <= 0) {
      letGo(pr, crushed);
      return;
    }
    if (floor === null && !pr.hasNormal) {
      const n = env.terrainNormal(dirObj);
      rotQ(qf, n.x, n.y, n.z, nrm);
      pr.nx = nrm[0]!;
      pr.ny = nrm[1]!;
      pr.nz = nrm[2]!;
      pr.hasNormal = true;
    }
    const nx = floor === null ? pr.nx : floor.n.x;
    const ny = floor === null ? pr.ny : floor.n.y;
    const nz = floor === null ? pr.nz : floor.n.z;
    const nUp = nx * upx + ny * upy + nz * upz;
    const dn = depth * nUp;
    const vn = vx * nx + vy * ny + vz * nz;
    const tvx = vx - vn * nx;
    const tvy = vy - vn * ny;
    const tvz = vz - vn * nz;

    if (!pr.s.inContact) {
      // First contact: the touchdown event, then the crash law (a contact that goes on is not judged again). A leg pad's
      // leg collapses; any other probe's part is destroyed.
      if (vessel.airborneTime > 0.5 && !out.anyContact && !vessel.contact.anyContact) {
        events.push({ type: 'touchdown', ut, vesselId: vessel.id, speed: Math.sqrt(vx * vx + vy * vy + vz * vz), surface: 'land', partId: eventPartId(vessel, vessel.parts[pr.part]!) });
        vessel.airborneTime = 0;
      }
      if (floor !== null && crushed < 0) out.trodden.push({ on: floor.frame, speed: -vn });
      if (-vn > pr.crash) {
        if (lg !== null && crushed < 0) collapse(pr, Math.max(0, strutCompression(pr, dn, nx, ny, nz)));
        // (What is left of a collapsed leg is judged by its pad's own tolerance: a leg that gave way because its pad met
        // the ground faster than that meets it at the same speed in the same sub-step, and the gear part is destroyed.)
        else addCrash(pr, out);
        return;
      }
      pr.s.inContact = true;
    }

    // Normal force.
    let fn: number;
    let kt: number;
    let ct: number;
    if (lg !== null && crushed < 0) {
      const legDef = lg.def.legs[pr.leg]!;
      const sv = lg.strut[pr.leg]!;
      const sx = m[0]! * sv.x + m[1]! * sv.y + m[2]! * sv.z;
      const sy = m[3]! * sv.x + m[4]! * sv.y + m[5]! * sv.z;
      const sz = m[6]! * sv.x + m[7]! * sv.y + m[8]! * sv.z;
      let un = sx * nx + sy * ny + sz * nz;
      if (un < 0.3) un = 0.3;
      const s = dn / un;
      const sDot = -vn / un;
      // Asymmetric damper: the strut resists extension harder than compression, so it does not kick back.
      let fa = legDef.preload * Math.min(1, s / 0.01) + legDef.k * s + legDef.c * (sDot >= 0 ? sDot : LEG_REBOUND_DAMPING_FACTOR * sDot);
      if (s > legDef.stroke) {
        fa += LEG_BOTTOM_STIFFNESS * (s - legDef.stroke);
        if (s > legDef.stroke + LEG_OVERSTROKE) {
          collapse(pr, s);
          return;
        }
      }
      if (fa < 0) fa = 0;
      fn = fa * un;
      lg.state.contact[pr.leg] = true;
      lg.state.compression[pr.leg] = Math.min(s, legDef.stroke);
      kt = legDef.k * LEG_LATERAL_STIFFNESS_FACTOR;
      ct = legDef.c;
    } else {
      // A structural probe (its own stiffness, damping, or the vessel's), or what is left of a collapsed leg (the vessel's).
      const k = crushed >= 0 || Number.isNaN(pr.k) ? kDef : pr.k;
      const c = crushed >= 0 || Number.isNaN(pr.c) ? cDef : pr.c;
      fn = k * dn - c * vn;
      if (fn < 0) fn = 0;
      kt = k;
      ct = c;
      if (lg !== null) lg.state.contact[pr.leg] = true;
    }

    // Friction toward the anchor.
    let ftx = 0;
    let fty = 0;
    let ftz = 0;
    if (!pr.s.hasAnchor) {
      rotInvQ(qf, px, py, pz, anc);
      pr.s.ax = anc[0]!;
      pr.s.ay = anc[1]!;
      pr.s.az = anc[2]!;
      pr.s.hasAnchor = true;
    }
    rotQ(qf, pr.s.ax, pr.s.ay, pr.s.az, anc);
    let dx = px - anc[0]!;
    let dy = py - anc[1]!;
    let dz = pz - anc[2]!;
    const dnn = dx * nx + dy * ny + dz * nz;
    dx -= dnn * nx;
    dy -= dnn * ny;
    dz -= dnn * nz;
    ftx = -kt * dx - ct * tvx;
    fty = -kt * dy - ct * tvy;
    ftz = -kt * dz - ct * tvz;
    let mu = Number.isNaN(pr.mu) ? env.surfaceFriction : pr.mu;
    // (A pad's number is its grip on open ground. What was built says how slippery it is itself.)
    if (floor !== null) {
      const made = footing!.surfaces[floor.surface]!;
      mu = (floor.wet ? made.frictionWet : made.friction) * (Number.isNaN(pr.mu) ? 1 : pr.mu);
    }
    const cap = mu * fn;
    const ft = Math.sqrt(ftx * ftx + fty * fty + ftz * ftz);
    if (ft > cap) {
      const sc = ft > 0 ? cap / ft : 0;
      ftx *= sc;
      fty *= sc;
      ftz *= sc;
      // Slide: move the anchor so that the spring alone carries at most the friction limit.
      const dl = Math.sqrt(dx * dx + dy * dy + dz * dz);
      const keep = dl > 0 ? Math.min(1, cap / (kt * dl)) : 0;
      rotInvQ(qf, px - dx * keep, py - dy * keep, pz - dz * keep, anc);
      pr.s.ax = anc[0]!;
      pr.s.ay = anc[1]!;
      pr.s.az = anc[2]!;
      // What slides is worn. (A replica holds it at worn through: the part's end is the server's to say.)
      const part = vessel.parts[pr.part]!;
      part.wear = Math.min(1, part.wear + wearOf(part, pr.crash, cap * Math.sqrt(tvx * tvx + tvy * tvy + tvz * tvz) * h));
      if (part.wear === 1) addCrash(pr, out);
    }
    if (fvx !== 0 || fvy !== 0 || fvz !== 0) {
      rotInvQ(qf, fvx * h, fvy * h, fvz * h, anc);
      pr.s.ax += anc[0]!;
      pr.s.ay += anc[1]!;
      pr.s.az += anc[2]!;
    }
    const fx = fn * nx + ftx;
    const fy = fn * ny + fty;
    const fz = fn * nz + ftz;
    if (floor !== null) {
      laidAt.x = px;
      laidAt.y = py;
      laidAt.z = pz;
      laid.x = -fx;
      laid.y = -fy;
      laid.z = -fz;
      footing!.support.react(floor.carrier, laidAt, laid);
    }
    out.fx += fx;
    out.fy += fy;
    out.fz += fz;
    // Torque in VES: l x (R^T F).
    const bx = m[0]! * fx + m[3]! * fy + m[6]! * fz;
    const by = m[1]! * fx + m[4]! * fy + m[7]! * fz;
    const bz = m[2]! * fx + m[5]! * fy + m[8]! * fz;
    out.tx += ly * bz - lz * by;
    out.ty += lz * bx - lx * bz;
    out.tz += lx * by - ly * bx;
    if (fn > out.maxForce) out.maxForce = fn;
    out.anyContact = true;
  };

  /** The strut's axial compression that puts leg pad `pr` `dn` into the ground along the normal `n` (the strut law's own). */
  const strutCompression = (pr: Probe, dn: number, nx: number, ny: number, nz: number): number => {
    const sv = pr.legs!.strut[pr.leg]!;
    let un = (m[0]! * sv.x + m[1]! * sv.y + m[2]! * sv.z) * nx + (m[3]! * sv.x + m[4]! * sv.y + m[5]! * sv.z) * ny + (m[6]! * sv.x + m[7]! * sv.y + m[8]! * sv.z) * nz;
    if (un < 0.3) un = 0.3;
    return dn / un;
  };

  /**
   * Leg pad `pr` gives way with its strut `s` into its stroke: the collapse is the step's to apply when it ends, and what is
   * left of the leg meets the ground from this same sub-step, at that length (its pad's friction anchor is the pad's no more).
   */
  const collapse = (pr: Probe, s: number): void => {
    out.collapsedLegs.push({ probe: pr, crushed: s });
    pr.s.hasAnchor = false;
    doProbe(pr, s);
  };

  for (let i = 0; i < st.probes.length; i++) doProbe(st.probes[i]!, -1);
  // (In the step of its collapse a leg's pad is at the length it gave way at.)
  touchModules(vessel, st, { env, body: b, qf, ut, h, events, touch: (pr, crushed) => doProbe(pr, crushed < 0 ? crushedInStep(out, pr) : crushed) }, out);

  // Buoyancy and slam drag.
  if (st.waterHere && env.ocean !== null && st.buoy.length > 0) {
    const rhoW = env.ocean.density;
    for (let i = 0; i < st.buoy.length; i++) {
      const s = st.buoy[i]!;
      const lx = s.x - com.x;
      const ly = s.y - com.y;
      const lz = s.z - com.z;
      const Lx = m[0]! * lx + m[1]! * ly + m[2]! * lz;
      const Ly = m[3]! * lx + m[4]! * ly + m[5]! * lz;
      const Lz = m[6]! * lx + m[7]! * ly + m[8]! * lz;
      const px = b.rx + Lx;
      const py = b.ry + Ly;
      const pz = b.rz + Lz;
      const pl = Math.sqrt(px * px + py * py + pz * pz);
      const a = s.radius;
      let h = env.radius + s.waterHeight - pl + a;
      if (h <= 0) {
        st.carried.buoyWet[i] = false;
        continue;
      }
      if (h > 2 * a) h = 2 * a;
      const upx = px / pl;
      const upy = py / pl;
      const upz = pz / pl;
      const cxv = b.wy * lz - b.wz * ly;
      const cyv = b.wz * lx - b.wx * lz;
      const czv = b.wx * ly - b.wy * lx;
      const vx = b.vx + m[0]! * cxv + m[1]! * cyv + m[2]! * czv - (sp.y * pz - sp.z * py);
      const vy = b.vy + m[3]! * cxv + m[4]! * cyv + m[5]! * czv - (sp.z * px - sp.x * pz);
      const vz = b.vz + m[6]! * cxv + m[7]! * cyv + m[8]! * czv - (sp.x * py - sp.y * px);
      const speed = Math.sqrt(vx * vx + vy * vy + vz * vz);
      if (!st.carried.buoyWet[i]) {
        st.carried.buoyWet[i] = true;
        if (!vessel.inWater) {
          vessel.inWater = true;
          events.push({ type: 'splash', ut, vesselId: vessel.id, speed });
        }
      }
      const V = (Math.PI * h * h * (3 * a - h)) / 3;
      out.submergedVolume += V;
      const g = env.mu / (pl * pl);
      const fb = rhoW * g * V;
      // Quadratic slam drag plus a linear term standing in for wave-radiation damping of the floating body.
      const kd = -0.5 * rhoW * WATER_DRAG_CD * Math.PI * a * a * (V / s.volume) * speed - WATER_LINEAR_DAMPING * rhoW * V * Math.sqrt(g / a);
      const fx = fb * upx + kd * vx;
      const fy = fb * upy + kd * vy;
      const fz = fb * upz + kd * vz;
      out.fx += fx;
      out.fy += fy;
      out.fz += fz;
      const bx = m[0]! * fx + m[3]! * fy + m[6]! * fz;
      const by = m[1]! * fx + m[4]! * fy + m[7]! * fz;
      const bz = m[2]! * fx + m[5]! * fy + m[8]! * fz;
      out.tx += ly * bz - lz * by;
      out.ty += lz * bx - lx * bz;
      out.tz += lx * by - ly * bx;
    }
  }
}

function addCrash(pr: Probe, out: ContactOut): void {
  if (out.crashedParts.indexOf(pr.part) < 0) out.crashedParts.push(pr.part);
}

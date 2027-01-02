/**
 * Derived, cached description of a vessel's structure: everything that only changes when parts are added
 * or removed (staging, failures) - actuator lists with VES-frame geometry, propellant flow groups, exposed
 * aerodynamic elements, contact probes, buoyancy spheres, thermal surfaces.
 */
import type { ContactPointDef, MachTable, PartDef } from '@/core/contracts/defs';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { freeProbe, newProbe, partDir, partPoint, STRUCTURAL_CRASH_TOLERANCE } from './geometry';
import { vesselAir, type VesselAir } from '../air/vesselAir';
import type { PartFit } from '../modules/kind';
import type { LegsRef } from '../modules/legs';
import { emptyFittings, emptyRuns, fitModules, moduleFeet, settleModules, shieldedBy, type ModuleRuns } from '../modules';
import { stowedCrafts } from './stowed';
import type { CarriedState, HeatShieldDef, HeatShieldState, PartRuntime, ProbeState, Vessel } from './types';

export { partDir, partPoint, STRUCTURAL_CRASH_TOLERANCE } from './geometry';
export { legFootLocal } from '../modules/legs';

export interface TankRef {
  part: number;
  res: number;
}

export interface Probe {
  part: number;
  /** Position in VES (leg feet: updated every step). */
  x: number;
  y: number;
  z: number;
  radius: number;
  /** Explicit stiffness / damping / friction, or NaN = vessel-scaled default. */
  k: number;
  c: number;
  mu: number;
  crash: number;
  crashWater: number;
  /** Leg foot: owning legs entry and leg index (null for every other probe). */
  legs: LegsRef | null;
  leg: number;
  /** Within contact range in the current step. */
  near: boolean;
  /** Height of the water over the reference radius where the probe is in the current step, m; -Infinity where there is none. */
  water: number;
  /** A leg's pad: something that was built is right under it in the current sub-step, and the strut takes the load. */
  floor: boolean;
  /** The probe's state between steps (contact flag, wet flag, friction anchor): an entry of `Vessel.carried.probes`. */
  s: ProbeState;
  /** Cached terrain normal (BCI) for the current step and whether it is valid. */
  nx: number;
  ny: number;
  nz: number;
  hasNormal: boolean;
}

/**
 * What a structure keeps of ONE module of a kind: its definition, its state and what the step needs of them, worked out once.
 * A kind that keeps something adds its record here from its own file (../modules/).
 */
export interface ModuleRefs {}

/** The records of every kind, each list in the order of the parts. */
export type Fittings = { readonly [K in keyof ModuleRefs]: ModuleRefs[K][] };

export const AERO_AXISYM = 0;
export const AERO_CAPSULE = 1;
export const AERO_PLATE = 2;
/** A turning lump of no stated shape: drag against the wind whichever way it comes. */
export const AERO_LUMP = 3;

export interface AeroElem {
  kind: number;
  part: number;
  /** Axis (+Y of the part, nose/apex direction) or plate normal, VES unit vector. */
  ax: number;
  ay: number;
  az: number;
  /** Centre of pressure for cross-flow / capsule reference point / plate position, VES. */
  px: number;
  py: number;
  pz: number;
  /** Axisym: forward and aft face centres, VES. */
  fx: number;
  fy: number;
  fz: number;
  bx: number;
  by: number;
  bz: number;
  area: number;
  /** Axisym: length * diameter and cross-flow coefficient. */
  ld: number;
  cdCross: number;
  /** Exposed fraction of the forward / aft face. */
  expF: number;
  expA: number;
  tabF: MachTable | null;
  tabA: MachTable | null;
  /** Coefficients at the current Mach number (refreshed once per step). */
  cdF: number;
  cdA: number;
  diameter: number;
  cn: number;
  cmAlpha: number;
  cmq: number;
}

export interface ThermalSurf {
  /** Index into PartRuntime.temps. */
  index: number;
  axisym: boolean;
  /** VES normal (flat) or part axis (axisym). */
  nx: number;
  ny: number;
  nz: number;
  area: number;
  noseRadius: number;
  emissivity: number;
  heatCap: number;
  maxTemp: number;
}

export interface ThermalRef {
  part: number;
  /** Centre and radius of the part envelope in VES (wake shadowing). */
  cx: number;
  cy: number;
  cz: number;
  radius: number;
  surfaces: ThermalSurf[];
  shield: { def: HeatShieldDef; state: HeatShieldState; res: number } | null;
  /** True when the part has a flat surface (a blunt face) in addition to an axisymmetric skin. */
  hasFlat: boolean;
}

export interface BuoyRef {
  part: number;
  x: number;
  y: number;
  z: number;
  radius: number;
  volume: number;
  /** Water surface height above the reference radius under this sphere for the current step, m. */
  waterHeight: number;
}

export interface Structure {
  /**
   * The vessel's state between steps that is ordered like this structure (`Vessel.carried`): probe states,
   * `buoyWet[i]` for `buoy[i]`, and `wake[i]` for `thermal[i]` (1 = exposed, WAKE_FACTOR = in the wake of an
   * upstream part; refreshed periodically).
   */
  carried: CarriedState;
  /** How often a load in it has been moved since it was made (./branch.ts): what was measured of the parts' places is measured again. */
  moved: number;
  /** The modules that act together, by kind. */
  fitted: Fittings;
  /** The modules that act one by one, by what they do. */
  runs: ModuleRuns;
  aero: AeroElem[];
  /** Its wings and what else of it an aircraft shows the wind, asked once a step; null = it has none. */
  airframe: VesselAir | null;
  thermal: ThermalRef[];
  /** The probes of the vessel's structure, which meet the ground at all times. */
  probes: Probe[];
  /** The probes of modules, which meet it as their kind says (`feet`, `contact` of ../modules/kind.ts). */
  feet: Probe[];
  buoy: BuoyRef[];
  buoyVolume: number;
  /** Open water under some point of the vessel in the current step, and its height above the reference radius under the middle (-Infinity: none there). */
  waterHere: boolean;
  waterHeight: number;
  boundingRadius: number;
  /** Lowest y of any probe or bound in VES (where the vessel rests). */
  baseY: number;
  sasAvailable: boolean;
  /** No part of it gives command, and none has a canopy: a piece of it alone is wreckage, whatever state it is in. */
  bare: boolean;
  /** Maximum commanded rate, rad/s. */
  maxRate: number;
  crew: number;
  /** Occupied seat positions in VES, 3 numbers per seat (the g-load is felt there). */
  seats: number[];
  /** Set by the contact broad phase when the whole vessel is below the terrain surface. */
  buried: boolean;
  minJointG: number;
  anyQAlpha: boolean;
  /** Tumbling-average drag area for the reduced tier, m^2; lumped thermal properties. */
  cdAAverage: number;
  lumpHeatCap: number;
  lumpMaxTemp: number;
  lumpEmissivity: number;
}

const Y_AXIS: Vec3 = { x: 0, y: 1, z: 0 };

/** Azimuth (rad) of the centre of fairing panel `index` of `count`, measured about +Y from +Z toward +X. */
export function panelAzimuth(index: number, count: number): number {
  return ((index + 0.5) * 2 * Math.PI) / count;
}

/** Radial unit vector of a panel centre in the part frame. */
export function panelRadial(index: number, count: number): Vec3 {
  const az = panelAzimuth(index, count);
  return { x: Math.sin(az), y: 0, z: Math.cos(az) };
}

/** Centroid of a panel (thin cylindrical sector) in the part frame. */
export function panelCentroid(def: PartDef, index: number, count: number): Vec3 {
  const half = Math.PI / count;
  const rc = (def.bounds.radius * Math.sin(half)) / half;
  const rad = panelRadial(index, count);
  return { x: rad.x * rc, y: (def.bounds.yMin + def.bounds.yMax) / 2, z: rad.z * rc };
}

const DEFAULT_PROBE_RADIUS = 0.05;

/** An end face counts as covered by the authored probes when one lies within this fraction of the part's length (at least 0.5 m) of it. */
const END_COVER_FRACTION = 0.25;
const END_COVER_MIN = 0.5;

/**
 * Contact points of a part: the authored ones, completed with probes derived from the bounds cylinder
 * (a ring of eight plus the axis point, inset so that the probe spheres touch the bounds from inside) on
 * every end face that the authored set leaves uncovered - both faces for a definition that lists none,
 * the mount face of an engine whose points describe the bell only. Every part therefore collides with
 * the ground in any attitude when it flies on its own after a break-up.
 */
function contactPointsOf(def: PartDef): ContactPointDef[] {
  const authored = def.contactPoints ?? [];
  const out = authored.slice();
  const b = def.bounds;
  const reach = Math.max(END_COVER_FRACTION * (b.yMax - b.yMin), END_COVER_MIN);
  const rad = Math.min(DEFAULT_PROBE_RADIUS, b.radius / 2, (b.yMax - b.yMin) / 2);
  const ring = b.radius - rad;
  for (const end of [b.yMin, b.yMax]) {
    if (authored.some((c) => Math.abs(c.pos[1] - end) <= reach)) continue;
    const y = end === b.yMin ? end + rad : end - rad;
    for (let i = 0; i < 8; i++) {
      const a = (i * Math.PI) / 4;
      out.push({ pos: [ring * Math.sin(a), y, ring * Math.cos(a)], radius: rad, crashTolerance: STRUCTURAL_CRASH_TOLERANCE });
    }
    out.push({ pos: [0, y, 0], radius: rad, crashTolerance: STRUCTURAL_CRASH_TOLERANCE });
  }
  return out;
}

function isShieldedBy(parts: PartRuntime[], target: PartRuntime): boolean {
  // (A fairing shields what is inside it, whatever craft it is of; one of its panels flying alone shields nothing.)
  for (const p of parts) if (p !== target && !p.panel && shieldedBy(p, target)) return true;
  return false;
}

/** Tanks of the flow group (craft, stage group) that hold `resource`. Docking never pools propellant. */
function tanksFor(parts: PartRuntime[], craft: number, group: string, resource: string): TankRef[] {
  const out: TankRef[] = [];
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    if (p.craft !== craft || p.stageGroup !== group || !p.def.resources) continue;
    for (let r = 0; r < p.def.resources.length; r++) {
      if (p.def.resources[r]!.resource === resource) out.push({ part: i, res: r });
    }
  }
  return out;
}

/** The face of the body a part states to the air, m^2; 0 for legs, an engine or a strut, which hide nothing behind them from the wind. */
function faceArea(p: PartRuntime): number {
  let area = 0;
  for (const e of p.def.aero ?? []) if (e.kind === 'axisymBody' || e.kind === 'bluntCapsule') area = Math.max(area, e.refArea);
  return area;
}

/** Largest share of the face of part `i` that one unshielded body ahead of it (sign +1) or behind it (-1) along its axis covers. */
function coverFraction(parts: PartRuntime[], i: number, sign: number): number {
  const p = parts[i]!;
  const axis = quat.rotate(p.rot, Y_AXIS);
  const b = p.def.bounds;
  const centre = partPoint(p, [0, (b.yMin + b.yMax) / 2, 0]);
  const half = (b.yMax - b.yMin) / 2;
  const own = faceArea(p);
  let best = 0;
  for (let j = 0; j < parts.length; j++) {
    if (j === i) continue;
    const o = parts[j]!;
    if (o.shielded || o.panel) continue;
    const ob = o.def.bounds;
    const oc = partPoint(o, [0, (ob.yMin + ob.yMax) / 2, 0]);
    const d = v3.sub(oc, centre);
    const along = v3.dot(d, axis) * sign;
    // The other part must extend beyond this part's end face on that side.
    if (along + (ob.yMax - ob.yMin) / 2 <= half + 1e-6 || along <= 0) continue;
    const lateral = v3.len(v3.addScaled(d, axis, -v3.dot(d, axis)));
    if (lateral > 0.5 * b.radius) continue;
    best = Math.max(best, Math.min(1, faceArea(o) / own));
  }
  return best;
}

/**
 * Mark the structure cache stale after a change of the part set (a split, a weld, a dock, a destroyed
 * part) and start the state that is ordered like it afresh: the next structure begins with every probe
 * free, every sphere dry and every surface exposed.
 */
export function invalidateStructure(vessel: Vessel): void {
  vessel.struct = null;
  vessel.carried = null;
}

/**
 * Tie a new structure to the vessel's carried state: the vessel's own when it has this structure's lengths (a copy, or a
 * decoded vessel whose cache is being rebuilt); otherwise A FRESH BLOCK OF THE STRUCTURE'S OWN - every probe free, every
 * sphere dry, every surface exposed - THAT THE VESSEL IS NOT GIVEN HERE. A READ THAT BUILDS A STRUCTURE (a read-out, a
 * placement's base point, the pass's or the island's question, a test's probe) CHANGES NOTHING OF THE VESSEL: its bytes and
 * its state hash are what they were, whoever looked (contact-docking builder 24, the lead's item 3; builder 20 found that the
 * block was given at every build). THE STEP WRITES THE BLOCK: it adopts the structure's (`adoptCarried`) before anything of it
 * writes into it. A structure is a cache derived from the parts; what the block starts as is the same whenever it is made.
 */
function linkCarried(vessel: Vessel, s: Structure): void {
  let c = vessel.carried;
  if (c === null || c.probes.length !== s.probes.length + s.feet.length || c.buoyWet.length !== s.buoy.length || c.wake.length !== s.thermal.length) {
    c = { probes: [], buoyWet: s.buoy.map(() => false), wake: s.thermal.map(() => 1) };
    for (let i = 0; i < s.probes.length + s.feet.length; i++) c.probes.push(freeProbe());
  }
  let k = 0;
  for (const pr of s.probes) pr.s = c.probes[k++]!;
  for (const pr of s.feet) pr.s = c.probes[k++]!;
  s.carried = c;
}

/**
 * THE STEP TAKES THE STRUCTURE'S CARRIED STATE AS THE VESSEL'S (`linkCarried`): what a step writes between steps (a probe's
 * contact and anchor, a sphere's wetness, a surface's wake) is the vessel's state from the step on. Called by the integrator
 * on the structure it takes, before any of it is written; a no-op for a vessel whose block the structure already holds.
 */
export function adoptCarried(vessel: Vessel, s: Structure): void {
  if (vessel.carried !== s.carried) vessel.carried = s.carried;
}

/**
 * WHAT A PART SET SAYS OF ITSELF, STORED IN THE VESSEL'S BYTES: each part's `shielded` (inside a closed fairing),
 * every docking port's state (free, occupied, docked, disabled: its tree, its links, its shielding), every antenna's
 * `deployed` (out in the open and off the pad's clamps). A function of the parts, the links and the hold, MADE TRUE WHERE ONE
 * OF THEM CHANGES - a division (`separateVessel`), a merge, a weld, a dock, the clamps' release and every hold a division
 * fixes, the assembly - and again by every structure built (`rebuildStructure`), which so finds it as it makes it: A READ
 * THAT BUILDS A STRUCTURE CHANGES NO BYTE (contact-docking builder 24, the lead's item 3; until then the build was where it
 * was made true, and a vessel's bytes between a division and its next step depended on who had looked).
 */
export function settleStored(vessel: Vessel): void {
  const parts = vessel.parts;
  for (const p of parts) p.shielded = isShieldedBy(parts, p);
  settleModules(vessel);
}

export function rebuildStructure(vessel: Vessel): Structure {
  const parts = vessel.parts;
  const n = parts.length;
  // (What the part set says of itself, as every change of it has made it already: `settleStored`.)
  settleStored(vessel);

  const s: Structure = {
    carried: { probes: [], buoyWet: [], wake: [] },
    moved: 0,
    fitted: emptyFittings(),
    runs: emptyRuns(),
    aero: [],
    airframe: null,
    thermal: [],
    probes: [],
    feet: [],
    buoy: [],
    buoyVolume: 0,
    waterHere: false,
    waterHeight: -Infinity,
    boundingRadius: 0,
    baseY: Infinity,
    sasAvailable: false,
    bare: !parts.some(({ def: { modules, form } }) => modules.some((m) => m.type === 'command' || m.type === 'parachute') || form?.stations?.some((x) => x.helm) === true),
    maxRate: 0,
    crew: 0,
    seats: [],
    buried: false,
    minJointG: Infinity,
    anyQAlpha: false,
    cdAAverage: 0,
    lumpHeatCap: Infinity,
    lumpMaxTemp: Infinity,
    lumpEmissivity: 0.8,
  };

  const stowed = stowedCrafts(vessel);
  s.airframe = vesselAir(parts, stowed);
  for (let i = 0; i < n; i++) {
    const p = parts[i]!;
    const def = p.def;
    const b = def.bounds;
    const axis = quat.rotate(p.rot, Y_AXIS);
    const centre = partPoint(p, [0, (b.yMin + b.yMax) / 2, 0]);
    const halfH = (b.yMax - b.yMin) / 2;
    s.boundingRadius = Math.max(s.boundingRadius, v3.len(centre) + Math.hypot(b.radius, halfH));
    if (p.parent >= 0) {
      if (def.joint.maxAccelG < s.minJointG) s.minJointG = def.joint.maxAccelG;
      if (def.joint.maxQAlpha !== undefined) s.anyQAlpha = true;
    }
    const fit: PartFit = { tanks: (resource) => tanksFor(parts, p.craft, p.stageGroup, resource), ownProbes: false, standsOnBase: false, shield: null };
    fitModules(s, p, i, fit, stowed.has(p.craft));

    if (!fit.ownProbes) {
      const pts = p.panel ? [] : contactPointsOf(def);
      for (const c of pts) {
        const pos = partPoint(p, c.pos);
        s.probes.push(
          newProbe(
            i,
            pos,
            c.radius,
            c.k ?? NaN,
            c.c ?? NaN,
            c.mu ?? NaN,
            c.crashTolerance,
            c.crashToleranceWater ?? c.crashTolerance,
          ),
        );
        if (!fit.standsOnBase) s.baseY = Math.min(s.baseY, pos.y - c.radius);
      }
      if (p.panel) {
        const c = panelCentroid(def, p.panel.index, p.panel.count);
        s.probes.push(newProbe(i, partPoint(p, [c.x, c.y, c.z]), 0.3, NaN, NaN, NaN, 6, 6));
      }
    }
    if (fit.standsOnBase) s.baseY = Math.min(s.baseY, partPoint(p, [0, b.yMin, 0]).y);

    for (const bs of p.panel ? [] : (def.buoyancy ?? [])) {
      const pos = partPoint(p, bs.pos);
      const volume = (4 / 3) * Math.PI * bs.radius ** 3;
      s.buoy.push({ part: i, x: pos.x, y: pos.y, z: pos.z, radius: bs.radius, volume, waterHeight: -Infinity });
      s.buoyVolume += volume;
    }

    // Thermal surfaces.
    const surfaces: ThermalSurf[] = [];
    let hasFlat = false;
    for (let k = 0; k < def.thermal.surfaces.length; k++) {
      const sd = def.thermal.surfaces[k]!;
      const axisym = sd.normal === 'axisym';
      let nrm = axis;
      if (sd.normal !== 'axisym') {
        nrm = v3.normalize(partDir(p, sd.normal));
        hasFlat = true;
      }
      if (p.panel) nrm = partDir(p, v3.toTuple(panelRadial(p.panel.index, p.panel.count)));
      surfaces.push({
        index: k,
        axisym: axisym && !p.panel,
        nx: nrm.x,
        ny: nrm.y,
        nz: nrm.z,
        area: p.panel ? sd.area / p.panel.count : sd.area,
        noseRadius: sd.noseRadius,
        emissivity: sd.emissivity,
        heatCap: sd.arealHeatCapacity,
        maxTemp: sd.maxTemp,
      });
      if (sd.arealHeatCapacity < s.lumpHeatCap) s.lumpHeatCap = sd.arealHeatCapacity;
      if (sd.maxTemp < s.lumpMaxTemp) {
        s.lumpMaxTemp = sd.maxTemp;
        s.lumpEmissivity = sd.emissivity;
      }
    }
    s.thermal.push({ part: i, cx: centre.x, cy: centre.y, cz: centre.z, radius: b.radius, surfaces, shield: fit.shield, hasFlat });
  }
  if (!(s.maxRate > 0)) s.maxRate = 10 * DEG;
  if (!Number.isFinite(s.baseY)) {
    for (const p of parts) s.baseY = Math.min(s.baseY, partPoint(p, [0, p.def.bounds.yMin, 0]).y);
  }

  // Aerodynamic elements with stack shadowing.
  for (let i = 0; i < n; i++) {
    const p = parts[i]!;
    if (p.shielded) continue;
    const def = p.def;
    const b = def.bounds;
    const axis = quat.rotate(p.rot, Y_AXIS);
    if (p.panel) {
      const half = Math.PI / p.panel.count;
      const nrm = partDir(p, v3.toTuple(panelRadial(p.panel.index, p.panel.count)));
      const c = panelCentroid(def, p.panel.index, p.panel.count);
      const pos = partPoint(p, [c.x, c.y, c.z]);
      const area = 2 * b.radius * Math.sin(half) * (b.yMax - b.yMin);
      s.aero.push(plate(i, nrm, pos, area));
      s.cdAAverage += (area * 1.28) / 2;
      continue;
    }
    // A blunt capsule flies on its capsule model while its shield face is uncovered (free flight); mated to
    // a stack below it, it is an ordinary axisymmetric nose and uses its axisymBody element instead.
    const capsuleFree = (def.aero ?? []).some((e) => e.kind === 'bluntCapsule') && coverFraction(parts, i, -1) <= 0.25;
    for (const e of def.aero ?? []) {
      if (e.kind === 'axisymBody') {
        if (capsuleFree) continue;
        const cp = partPoint(p, [0, b.yMin + e.cpFraction * e.length, 0]);
        const f = partPoint(p, [0, b.yMax, 0]);
        const a = partPoint(p, [0, b.yMin, 0]);
        s.aero.push({
          kind: AERO_AXISYM,
          part: i,
          ax: axis.x,
          ay: axis.y,
          az: axis.z,
          px: cp.x,
          py: cp.y,
          pz: cp.z,
          fx: f.x,
          fy: f.y,
          fz: f.z,
          bx: a.x,
          by: a.y,
          bz: a.z,
          area: e.refArea,
          ld: e.length * e.diameter,
          cdCross: e.cdCross,
          expF: 1 - coverFraction(parts, i, 1),
          expA: 1 - coverFraction(parts, i, -1),
          tabF: e.cdAxialFwd,
          tabA: e.cdAxialAft,
          cdF: 0,
          cdA: 0,
          diameter: e.diameter,
          cn: 0,
          cmAlpha: 0,
          cmq: 0,
        });
        s.cdAAverage += (e.refArea * 1.0 + 2 * e.length * e.diameter * e.cdCross) / 3;
      } else if (e.kind === 'bluntCapsule') {
        if (!capsuleFree) continue;
        const ref = partPoint(p, e.refPoint);
        s.aero.push({
          kind: AERO_CAPSULE,
          part: i,
          ax: axis.x,
          ay: axis.y,
          az: axis.z,
          px: ref.x,
          py: ref.y,
          pz: ref.z,
          fx: 0,
          fy: 0,
          fz: 0,
          bx: 0,
          by: 0,
          bz: 0,
          area: e.refArea,
          ld: 0,
          cdCross: 0,
          expF: 1,
          expA: 1,
          tabF: e.cdTable,
          tabA: null,
          cdF: 0,
          cdA: 0,
          diameter: e.diameter,
          cn: e.cn,
          cmAlpha: e.cmAlpha,
          cmq: e.cmq,
        });
        s.cdAAverage += e.refArea * 0.9;
      } else if (e.kind === 'flatPlate') {
        s.aero.push(plate(i, v3.normalize(partDir(p, e.normal)), partPoint(p, e.pos), e.area));
        s.cdAAverage += (e.area * 1.28) / 2;
      }
    }
  }
  // Wreckage none of whose parts states a shape (loose engines, struts) falls as a lump, not as in a vacuum. (A hull and an airframe have laws of their own, which the step does not ask yet.)
  if (parts.every((p) => !p.def.aero?.length && !p.def.modules.some((m) => m.type === 'hull'))) {
    for (let i = 0; i < n; i++) if (!parts[i]!.shielded) s.aero.push(lump(i, parts[i]!));
    for (const e of s.aero) s.cdAAverage += e.area;
  }
  if (s.cdAAverage === 0) s.cdAAverage = Math.PI * s.boundingRadius * s.boundingRadius * 0.3;
  if (!Number.isFinite(s.lumpHeatCap)) s.lumpHeatCap = 6000;
  if (!Number.isFinite(s.lumpMaxTemp)) s.lumpMaxTemp = 800;
  linkCarried(vessel, s);
  vessel.struct = s;
  return s;
}

/** A part as a tumbling cylinder of its bounds: the mean of its outline over all directions is a quarter of its surface. */
function lump(index: number, p: PartRuntime): AeroElem {
  const { radius, yMin, yMax } = p.def.bounds;
  return { ...plate(index, Y_AXIS, partPoint(p, [0, (yMin + yMax) / 2, 0]), (Math.PI * radius * (radius + yMax - yMin)) / 2), kind: AERO_LUMP };
}

function plate(part: number, n: Vec3, pos: Vec3, area: number): AeroElem {
  return {
    kind: AERO_PLATE,
    part,
    ax: n.x,
    ay: n.y,
    az: n.z,
    px: pos.x,
    py: pos.y,
    pz: pos.z,
    fx: 0,
    fy: 0,
    fz: 0,
    bx: 0,
    by: 0,
    bz: 0,
    area,
    ld: 0,
    cdCross: 0,
    expF: 1,
    expA: 1,
    tabF: null,
    tabA: null,
    cdF: 0,
    cdA: 0,
    diameter: 0,
    cn: 0,
    cmAlpha: 0,
    cmq: 0,
  };
}

export function structureOf(vessel: Vessel): Structure {
  return (vessel.struct as Structure | null) ?? rebuildStructure(vessel);
}

/**
 * Lowest point of the vessel along its own Y axis, in VES (m): the base of the launch clamps while they
 * hold it, otherwise the lowest contact probe (deployed leg pads included; a collapsed leg's pad where what
 * is left of it stands, moved up its strut by the length it was crushed by). The orchestrator stands a
 * vessel on a surface by putting this point on the ground.
 */
export function vesselBaseY(vessel: Vessel): number {
  const st = structureOf(vessel);
  let base = st.baseY;
  moduleFeet(st, (pr, crushed) => {
    base = Math.min(base, crushed < 0 ? pr.y - pr.radius : pr.y + crushed * pr.legs!.strut[pr.leg]!.y - pr.radius);
  });
  return base;
}

/**
 * Builds a runtime Vessel from a VehicleDef: one craft with its part tree, attach nodes resolved into part
 * poses, module states, the command part's crew and cockpit, and (for scenarios that start mid-mission) the
 * stages that are considered already fired. Two docking ports mated in the vehicle file become a dock link.
 */
import { NEUTRAL_CONTROLS } from '@/core/contracts/controls';
import { rememberStages } from '@/core/defs/stageWords';
import type { DefLibrary, PartDef, VehicleDef } from '@/core/contracts/defs';
import { DEFAULT_UNIVERSE_RULES, type LendPolicy } from '@/core/contracts/net';
import type { LaunchBuild } from '@/core/defs/loads';
import { childPose, parentsFirst, within } from '@/core/defs/placement';
import { facesFit, facesOf, fittingFaces } from '@/core/defs/sockets';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { INITIAL_PART_TEMP, type CraftRuntime, type PartRuntime, type Vessel } from './types';
import { closeLatch, linkOfLatch, takeHold } from './branch';
import { assemblyId, assertIssuedId, assertLaunchName, type CraftIdSource } from './ids';
import { createModuleRt, createModuleState, placeModules } from '../modules';
import { copyState } from '../modules/fields';
import { holdHere } from '../support/hold';
import { cloneStation } from './stationState';
import { invalidateStructure, settleStored } from './structure';

export class VesselAssemblyError extends Error {
  constructor(vehicleId: string, message: string) {
    super(`vehicles/${vehicleId}.json: ${message}`);
    this.name = 'VesselAssemblyError';
  }
}

/** What the file of a vehicle says wrong is said with the file's name. */
function ofFile<T>(vehicleId: string, read: () => T): T {
  try {
    return read();
  } catch (e) {
    throw new VesselAssemblyError(vehicleId, (e as Error).message);
  }
}

function findNode(def: PartDef, id: string): PartDef['attachNodes'][number] | undefined {
  return def.attachNodes.find((n) => n.id === id);
}

/** Who a new craft is: its id from the universe's id source, its owner and name, when it was made and what it lends. */
export interface CraftIdentity {
  /** Default: the vehicle id (a display vessel that is its own universe). */
  craftId?: string;
  /** Default: null (nobody). */
  ownerId?: string | null;
  /** Default: the vehicle's name. */
  name?: string;
  /** Default: 0. */
  joinedTick?: number;
  /** Default: the default lend policy of the rules document (`docking.defaultLendPolicy` of DEFAULT_UNIVERSE_RULES). */
  policy?: LendPolicy;
  /** Instance id of the craft's root part. Default: the root part of the vehicle. */
  root?: string;
  /**
   * Where the ids of the vehicle's FURTHER craft come from, when its file mates several trees by docking
   * ports (each tree is a craft). Default: `<craftId>-2`, `<craftId>-3`, ... (a display vessel that is its
   * own universe).
   */
  ids?: CraftIdSource;
}

const clonePolicy = (p: LendPolicy): LendPolicy => ({ lendAttitude: p.lendAttitude, lendEngines: p.lendEngines, lendPropellant: p.lendPropellant, helm: typeof p.helm === 'string' ? p.helm : p.helm.slice() });

export function createCraft(vehicle: VehicleDef, identity: CraftIdentity = {}): CraftRuntime {
  return {
    craftId: identity.craftId ?? vehicle.id,
    vehicleId: vehicle.id,
    vehicle,
    ownerId: identity.ownerId ?? null,
    name: identity.name ?? vehicle.name,
    joinedTick: identity.joinedTick ?? 0,
    parent: null,
    root: identity.root ?? vehicle.parts.find((p) => p.parent === null)?.id ?? '',
    nextStage: 0,
    stageLockout: 0,
    pending: [],
    sinceStaging: Infinity,
    policy: clonePolicy(identity.policy ?? DEFAULT_UNIVERSE_RULES.docking.defaultLendPolicy),
  };
}

/** A copy of a craft record with its own pending queue and policy (the vehicle definition is shared). */
export function cloneCraft(c: CraftRuntime): CraftRuntime {
  return { ...c, pending: c.pending.map((p) => ({ ...p })), policy: clonePolicy(c.policy) };
}

export function emptyVessel(id: string, name: string, craft: CraftRuntime): Vessel {
  return {
    id,
    name,
    crafts: [craft],
    links: [],
    flows: [],
    helm: { craft: 0, controlPart: 0 },
    parts: [],
    r: v3.zero(),
    v: v3.zero(),
    q: quat.identity(),
    w: v3.zero(),
    age: 0,
    stepCount: 0,
    sas: {
      enabled: false,
      mode: 'stability',
      holdDir: null,
      holdTurn: null,
      target: quat.identity(),
      hasTarget: false,
      inputActive: [false, false, false],
      releaseTimer: [-1, -1, -1],
      hold: [1, 1, 1],
      integral: [0, 0, 0],
      externalTorque: [0, 0, 0],
    },
    rcsEnabled: false,
    fineControl: false,
    lightsOn: false,
    throttle: 0,
    appliedControls: { ...NEUTRAL_CONTROLS, translate: v3.zero() },
    hold: null,
    surface: 'none',
    mp: { mass: 0, com: v3.zero(), i: [1, 1, 1, 0, 0, 0], inv: [1, 1, 1, 0, 0, 0] },
    aero: {
      q: 0,
      mach: 0,
      aoa: 0,
      density: 0,
      pressure: 0,
      temperature: 4,
      airVelocity: v3.zero(),
      heatFlux: 0,
      plasmaIntensity: 0,
      liftDirVes: null,
      force: v3.zero(),
      torque: v3.zero(),
    },
    thrust: 0,
    authority: [0, 0, 0],
    gLoad: 0,
    properAccel: v3.zero(),
    gDose: 0,
    crewAlive: true,
    sun: { dir: { x: 1, y: 0, z: 0 }, visibility: 1 },
    contact: { anyContact: false, maxForce: 0, waterSubmersion: 0 },
    groundClearance: Infinity,
    restTimer: 0,
    splashTimer: 0,
    airborneTime: Infinity,
    inWater: false,
    destroyed: false,
    carried: null,
    struct: null,
  };
}

export function createPart(instanceId: string, def: PartDef, stageGroup: string): PartRuntime {
  return {
    instanceId,
    def,
    craft: 0,
    parent: -1,
    stageGroup,
    pos: v3.zero(),
    rot: quat.identity(),
    resources: (def.resources ?? []).map((r) => r.capacity),
    modules: def.modules.map(createModuleState),
    rt: def.modules.map(createModuleRt),
    temps: def.thermal.surfaces.map(() => INITIAL_PART_TEMP),
    shielded: false,
    panel: null,
    stress: 0,
    wear: 0,
    command: null,
  };
}

/**
 * Roll of port part `b` about the docking axis relative to port part `a`: the angle from the part +X axis of
 * `a` to that of `b`, both projected onto the plane normal to the axis (unit, VES), measured right-handed about it.
 */
export function linkRoll(a: PartRuntime, b: PartRuntime, axis: Vec3): number {
  const ref = (p: PartRuntime): Vec3 => {
    let x = v3.reject(quat.rotate(p.rot, { x: 1, y: 0, z: 0 }), axis);
    // A port whose X axis lies along the docking axis is measured by its Z axis instead.
    if (v3.len(x) < 1e-6) x = v3.reject(quat.rotate(p.rot, { x: 0, y: 0, z: 1 }), axis);
    return v3.normalize(x);
  };
  const xa = ref(a);
  const xb = ref(b);
  return Math.atan2(v3.dot(v3.cross(xa, xb), axis), v3.dot(xa, xb));
}

/**
 * The complete vehicle as it stands on the pad (no stage fired). A vehicle of one tree is one craft and its
 * id is the id of the vessel. A vehicle whose file mates trees by docking ports is an assembly from the
 * start: every tree is a craft of its own (the tree of the vehicle's root part takes the given identity,
 * each further tree an id of its own), with the same vehicle definition and its own stage pointer, and the
 * vessel has the assembly id of its first two craft.
 */
export function buildVehicle(defs: DefLibrary, vehicleId: string, identity: CraftIdentity = {}): Vessel {
  const vehicle = defs.vehicles[vehicleId];
  if (!vehicle) throw new VesselAssemblyError(vehicleId, 'unknown vehicle');
  const roots = vehicle.parts.filter((p) => p.parent === null);
  if (roots.length !== 1) throw new VesselAssemblyError(vehicleId, `expected exactly one root part (parent null), found ${roots.length}`);
  const groups = new Set(vehicle.stageGroups.map((g) => g.id));
  const craft = createCraft(vehicle, identity);
  // What the vehicle's stages say about themselves is read from the library once, here, where it is at hand
  // (the snapshot's `StageInfo` words: src/core/defs/stageWords.ts). Not state: nothing of it is saved or hashed.
  rememberStages(vehicle, (id) => defs.parts[id]);
  assertIssuedId(craft.craftId, `craft of vehicle "${vehicleId}"`);
  // (S1 of ./ident.ts: a part's origin is the craft of its tree and its instance id - what its place says, held nowhere.)
  for (const pl of vehicle.parts) assertLaunchName(pl.id, `vehicles/${vehicleId}.json: part instance id`);
  const vessel = emptyVessel(craft.craftId, craft.name, craft);

  const placed = ofFile(vehicleId, () => parentsFirst(vehicle));
  const index = new Map(placed.map((pl, i) => [pl.id, i]));

  for (const pl of placed) {
    const def = defs.parts[pl.def];
    if (!def) throw new VesselAssemblyError(vehicleId, `part "${pl.id}" uses unknown def "${pl.def}"`);
    if (!groups.has(pl.stageGroup)) throw new VesselAssemblyError(vehicleId, `part "${pl.id}" uses unknown stage group "${pl.stageGroup}"`);
    const part = createPart(pl.id, def, pl.stageGroup);
    if (pl.resources) {
      for (const [res, kg] of Object.entries(pl.resources)) {
        const k = (def.resources ?? []).findIndex((r) => r.resource === res);
        if (k < 0) throw new VesselAssemblyError(vehicleId, `part "${pl.id}" has no tank for "${res}"`);
        part.resources[k] = kg;
      }
    }
    if (pl.parent !== null) {
      const pi = index.get(pl.parent)!;
      const parent = vessel.parts[pi]!;
      const at = ofFile(vehicleId, () => within(parent, childPose(pl, def, parent.def)));
      part.rot = at.rot;
      part.pos = at.pos;
      // Two docking ports mated in the file: the joint is a dock link (the craft can undock it in flight) and
      // the child is the root of its own tree. Every other joint is a tree edge.
      const pn = pl.parentNode !== undefined ? findNode(parent.def, pl.parentNode) : undefined;
      const cn = pl.node !== undefined ? findNode(def, pl.node) : undefined;
      if (pn && cn && pn.kind === 'dock' && cn.kind === 'dock') {
        const axis = v3.normalize(quat.rotate(parent.rot, v3.fromTuple(pn.dir)));
        vessel.links.push({ a: pi, b: vessel.parts.length, roll: linkRoll(parent, part, axis), join: 'mated', gap: 0 });
      } else part.parent = pi;
    }
    placeModules(part, vessel.parts.length, vehicle);
    vessel.parts.push(part);
  }
  // Every tree that a dock link joins to another is its own craft.
  const treeRoots: number[] = [];
  for (let i = 0; i < vessel.parts.length; i++) if (vessel.parts[i]!.parent < 0) treeRoots.push(i);
  if (treeRoots.length > 1) {
    let issued = 1;
    const source: CraftIdSource = identity.ids ?? { next: () => `${craft.craftId}-${++issued}` };
    const craftOfRoot = new Map<number, number>([[treeRoots[0]!, 0]]);
    for (let k = 1; k < treeRoots.length; k++) {
      const mate = createCraft(vehicle, { ...identity, craftId: source.next(vehicle.id), root: vessel.parts[treeRoots[k]!]!.instanceId });
      assertIssuedId(mate.craftId, `craft of vehicle "${vehicleId}"`);
      if (vessel.crafts.some((c) => c.craftId === mate.craftId)) throw new VesselAssemblyError(vehicleId, `the id source issued "${mate.craftId}" twice`);
      craftOfRoot.set(treeRoots[k]!, vessel.crafts.length);
      vessel.crafts.push(mate);
    }
    for (const p of vessel.parts) {
      let r = p;
      let at = vessel.parts.indexOf(p);
      while (r.parent >= 0) {
        at = r.parent;
        r = vessel.parts[at]!;
      }
      p.craft = craftOfRoot.get(at)!;
    }
    vessel.id = assemblyId(vessel.crafts[0]!.craftId, vessel.crafts[1]!.craftId, craft.joinedTick);
  }
  if (vessel.parts.some((p) => p.modules.some((m) => m.type === 'launchClamp'))) {
    vessel.hold = holdHere('clamps');
    vessel.surface = 'prelaunch';
  }
  vessel.helm.controlPart = defaultControlPart(vessel, 0);
  // Ports: a pair mated in the file is docked, a port under a stacked part is occupied, the rest disarmed; with them what
  // else the part set says of itself (shielding, antennas: `settleStored`), so that no structure built later changes a byte.
  settleStored(vessel);
  return vessel;
}

/**
 * A launch with its loads as one vessel on the pad: the launched vehicle and every load a craft of its own, its id from
 * `identity.ids`, in the order of the build. The identity's owner, policy and tick are everybody's; a load has the name it was
 * loaded under.
 */
export function buildLaunch(defs: DefLibrary, launch: LaunchBuild, identity: CraftIdentity = {}): Vessel {
  const [carrier, ...loads] = launch.crafts;
  const vessel = buildVehicle(defs, carrier!.vehicle, identity);
  let issued = vessel.crafts.length;
  const ids: CraftIdSource = identity.ids ?? { next: () => `${vessel.crafts[0]!.craftId}-${++issued}` };
  // Where the parts of each craft of the build begin.
  const first = [0];
  for (const load of loads) {
    const other = buildVehicle(defs, load.vehicle, { ...identity, ids, craftId: load.craftId ?? ids.next(load.vehicle), name: load.name });
    if (other.crafts.some((c) => vessel.crafts.some((x) => x.craftId === c.craftId))) throw new VesselAssemblyError(load.vehicle, `the id source issued "${other.crafts[0]!.craftId}" twice`);
    for (const p of other.parts) for (const [resource, kg] of Object.entries(load.resources[p.instanceId] ?? {})) p.resources[p.def.resources!.findIndex((r) => r.resource === resource)] = kg;
    first.push(takeAboard(vessel, other, load.pose));
  }
  if (loads.length === 0) return vessel;
  const partOf = (end: { craft: number; part: string }): number => vessel.parts.findIndex((p, i) => i >= first[end.craft]! && p.instanceId === end.part);
  for (const { a, b, join } of launch.links) {
    const [pa, pb] = [partOf(a), partOf(b)];
    const face = fittingFaces(vessel.parts[pa]!.def, vessel.parts[pb]!.def)!.a.out;
    vessel.links.push({ a: pa, b: pb, roll: linkRoll(vessel.parts[pa]!, vessel.parts[pb]!, quat.rotate(vessel.parts[pa]!.rot, face)), join, gap: 0 });
    if (join !== 'latch') continue;
    // (What holds it lets it go again: the latch of that part that takes such a load.)
    const { modules } = vessel.parts[pa]!.def;
    const m = modules.findIndex((d) => d.type === 'latch' && facesOf(vessel.parts[pb]!.def).some((f) => facesFit({ cls: d.cls, mates: [] }, f)));
    if (m < 0) continue;
    closeLatch(vessel, pa, m, pb, 0);
    takeHold(vessel, pa, m, linkOfLatch(vessel, pa, m), 0);
  }
  vessel.id = assemblyId(vessel.crafts[0]!.craftId, vessel.crafts[1]!.craftId, identity.joinedTick ?? 0);
  invalidateStructure(vessel);
  settleStored(vessel);
  return vessel;
}

/** The parts and craft of `other`, standing in `base`'s frame at `pose`, become `base`'s; returns where its parts begin. Its links and its pumps come with it; nothing joins the two yet. */
export function takeAboard(base: Vessel, other: Vessel, pose: { pos: Vec3; rot: Quat }): number {
  const { pos, rot } = pose;
  const partOffset = base.parts.length;
  const craftOffset = base.crafts.length;
  const identity = rot.x === 0 && rot.y === 0 && rot.z === 0 && rot.w === 1;
  for (const p of other.parts) {
    p.pos = v3.add(pos, quat.rotate(rot, p.pos));
    if (!identity) p.rot = quat.normalize(quat.mul(rot, p.rot));
    if (p.parent >= 0) p.parent += partOffset;
    p.craft += craftOffset;
    base.parts.push(p);
  }
  base.crafts.push(...other.crafts);
  for (const l of other.links) base.links.push({ ...l, a: l.a + partOffset, b: l.b + partOffset });
  base.flows.push(...other.flows);
  other.flows = [];
  other.parts = [];
  other.crafts = [];
  other.links = [];
  return partOffset;
}

/** The part a craft is flown from when nobody chose one: its first command part, else its first part. */
export function defaultControlPart(vessel: Vessel, craft: number): number {
  let first = -1;
  for (let i = 0; i < vessel.parts.length; i++) {
    const p = vessel.parts[i]!;
    if (p.craft !== craft) continue;
    if (p.command !== null) return i;
    if (first < 0) first = i;
  }
  return first < 0 ? 0 : first;
}

/** Deep copy of the dynamic state (definitions are shared). The structure cache is rebuilt on demand. */
export function cloneVessel(src: Vessel): Vessel {
  const out: Vessel = {
    ...src,
    parts: src.parts.map((p) => ({
      ...p,
      pos: v3.clone(p.pos),
      rot: quat.clone(p.rot),
      resources: p.resources.slice(),
      modules: p.modules.map((m) => copyState(m)),
      rt: p.rt.map((r) => copyState(r)),
      temps: p.temps.slice(),
      panel: p.panel ? { ...p.panel } : null,
      command: p.command ? { ...p.command, crew: p.command.crew.map((c) => ({ ...c })) } : null,
      ...(p.stations ? { stations: p.stations.map(cloneStation) } : {}),
    })),
    crafts: src.crafts.map(cloneCraft),
    links: src.links.map((l) => ({ ...l })),
    flows: src.flows.map((f) => ({ ...f })),
    helm: { ...src.helm },
    sun: { dir: v3.clone(src.sun.dir), visibility: src.sun.visibility },
    r: v3.clone(src.r),
    v: v3.clone(src.v),
    q: quat.clone(src.q),
    w: v3.clone(src.w),
    sas: {
      ...src.sas,
      holdDir: src.sas.holdDir ? v3.clone(src.sas.holdDir) : null,
      holdTurn: null,
      target: quat.clone(src.sas.target),
      inputActive: [...src.sas.inputActive],
      releaseTimer: [...src.sas.releaseTimer],
      hold: [...src.sas.hold],
      integral: [...src.sas.integral],
      externalTorque: [...src.sas.externalTorque],
    },
    appliedControls: { ...src.appliedControls, translate: v3.clone(src.appliedControls.translate) },
    mp: { mass: src.mp.mass, com: v3.clone(src.mp.com), i: [...src.mp.i], inv: [...src.mp.inv] },
    aero: {
      ...src.aero,
      airVelocity: v3.clone(src.aero.airVelocity),
      liftDirVes: src.aero.liftDirVes ? v3.clone(src.aero.liftDirVes) : null,
      force: v3.clone(src.aero.force),
      torque: v3.clone(src.aero.torque),
    },
    authority: [...src.authority],
    properAccel: v3.clone(src.properAccel),
    contact: { ...src.contact },
    carried: src.carried ? { probes: src.carried.probes.map((p) => ({ ...p })), buoyWet: src.carried.buoyWet.slice(), wake: src.carried.wake.slice() } : null,
    struct: null,
  };
  return out;
}

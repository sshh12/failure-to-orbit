/**
 * THE NUMBERS OF A VESSEL FOR A STATE COPY (`Island.saveState` / `restoreState` of
 * src/sim/island/state.ts): everything a step, a command or an input changes of a vessel, written into a
 * typed array that is reused between saves, and put back INTO THE VESSEL'S OWN OBJECTS. No ids, no
 * definitions, no structure: those are the vessel's SHAPE (`VesselShape`), which a state copy is valid for and
 * which is held against the vessel before anything is written.
 *
 * WHAT IS IN IT is what the vessel codec writes of a vessel (`writeVesselCore`, `writeCrafts`, `writeParts`,
 * `writeCarried` of ./codec.ts; the same fields in the same order) less its shape: the helm, the pose and the
 * rates, the age, SAS, the switches, the controls applied, the hold with its anchor, the surface state, the
 * mass properties, the air, the loads, the sun sample, the contact summary and its timers; of each craft the
 * owner, the stage stack's place, its timers, the lend policy and the pending actions; of each part the
 * resources, the temperatures, the shielding, the joint's stress, the wear, the crew's dose, every module's state and
 * runtime; and the state that is ordered like the structure (probes, wet spheres, wakes).
 *
 * WHAT IS THE SHAPE, and so not in it: the vessel's id; of each part the instance id, the definition, the
 * craft, the parent, the stage group, the pose in the vessel, the fairing panel it is; of each craft the id
 * (and with it the vehicle, the lineage, the root, who sits in which seat); the docked links; the vessel's
 * identity (its parts' origins and counts, its craft's solo ids, ./ident.ts: almost always nothing). Each of them
 * changes only with a structural operation (a stage, a break, a dock, an undock, a destroyed part, a weld), and the
 * pieces of such an operation are other vessels. `hasVesselShape` holds every one of them against a vessel
 * but what goes with a craft's id. (The tick a craft JOINED is state: the piece of a break-up that a replica
 * made a tick after the server's is put right by a whole member of the same parts with another tick.)
 *
 * STRINGS AND SHARED VALUES (the labels, an account, a SAS mode, a hold, a chute's state, a port's peer, the
 * action of a pending stage entry) are held by reference in `StateBuffer.refs`, never copied.
 *
 * THE STRUCTURE CACHE (`Vessel.struct`) is derived from the shape AND from state (the crew alive, the hold of
 * the clamps, the shielding); every change of what it derives from replaces the cache object
 * (`invalidateStructure`, `rebuildStructure`). A copy remembers the object it was taken under, and the cache
 * is kept at a restore exactly when the vessel still has that very object (the rule of ./capture.ts); else it
 * is dropped and made again on demand from the restored state, as a decoded vessel's is.
 *
 * NO ALLOCATION PER SAVE once the buffer has its size; a restore allocates only where an object the state has
 * is absent on the vessel (a hold direction, an anchor, a lift direction, a pending action, a port's peer, a
 * sun sample that changed).
 */
import type { PartDef } from '@/core/contracts/defs';
import type { ModuleState } from '@/core/contracts/sim';
import { identKey } from './ident';
import type { CarriedState, ModuleRt, PendingAction, ProbeState, Vessel } from './types';

/** What a state copy of a vessel is valid for: the ids, the part set and where each part is. Two vessels of one shape take each other's numbers. */
export interface VesselShape {
  readonly id: string;
  readonly instanceIds: readonly string[];
  readonly defs: readonly PartDef[];
  readonly stageGroups: readonly string[];
  /** Per part, `PART_NUMBERS` numbers: its craft, its parent, the panel it is (index and count, -1 for none), its pose in the vessel. */
  readonly parts: Float64Array;
  readonly craftIds: readonly string[];
  /** Per link: the two port parts and the roll. */
  readonly links: readonly number[];
  /** What the vessel states of its identity (./ident.ts `identKey`: its parts' origins and counts, its craft's solo ids; '' for almost every vessel). */
  readonly ident: string;
}

const PART_NUMBERS = 11;

export function vesselShapeOf(v: Vessel): VesselShape {
  const parts = new Float64Array(v.parts.length * PART_NUMBERS);
  let k = 0;
  for (const p of v.parts) {
    parts[k++] = p.craft;
    parts[k++] = p.parent;
    parts[k++] = p.panel === null ? -1 : p.panel.index;
    parts[k++] = p.panel === null ? -1 : p.panel.count;
    parts[k++] = p.pos.x;
    parts[k++] = p.pos.y;
    parts[k++] = p.pos.z;
    parts[k++] = p.rot.x;
    parts[k++] = p.rot.y;
    parts[k++] = p.rot.z;
    parts[k++] = p.rot.w;
  }
  const links: number[] = [];
  for (const l of v.links) links.push(l.a, l.b, l.roll);
  return { id: v.id, instanceIds: v.parts.map((p) => p.instanceId), defs: v.parts.map((p) => p.def), stageGroups: v.parts.map((p) => p.stageGroup), parts, craftIds: v.crafts.map((c) => c.craftId), links, ident: identKey(v) };
}

/** The vessel has this shape. */
export function hasVesselShape(v: Vessel, s: VesselShape): boolean {
  const parts = v.parts;
  const n = parts.length;
  if (v.id !== s.id || n !== s.defs.length || v.crafts.length !== s.craftIds.length || v.links.length * 3 !== s.links.length || identKey(v) !== s.ident) return false;
  const ids = s.instanceIds;
  const defs = s.defs;
  const groups = s.stageGroups;
  const a = s.parts;
  for (let i = 0, k = 0; i < n; i++, k += PART_NUMBERS) {
    const p = parts[i]!;
    if (p.def !== defs[i] || p.instanceId !== ids[i] || p.stageGroup !== groups[i] || p.craft !== a[k] || p.parent !== a[k + 1]) return false;
    if ((p.panel === null ? -1 : p.panel.index) !== a[k + 2] || (p.panel === null ? -1 : p.panel.count) !== a[k + 3]) return false;
    if (p.pos.x !== a[k + 4] || p.pos.y !== a[k + 5] || p.pos.z !== a[k + 6] || p.rot.x !== a[k + 7] || p.rot.y !== a[k + 8] || p.rot.z !== a[k + 9] || p.rot.w !== a[k + 10]) return false;
  }
  for (let i = 0; i < v.crafts.length; i++) if (v.crafts[i]!.craftId !== s.craftIds[i]) return false;
  for (let i = 0; i < v.links.length; i++) {
    const l = v.links[i]!;
    if (l.a !== s.links[3 * i] || l.b !== s.links[3 * i + 1] || l.roll !== s.links[3 * i + 2]) return false;
  }
  return true;
}

/** Two shapes are one. */
export function sameVesselShape(a: VesselShape, b: VesselShape): boolean {
  if (a === b) return true;
  if (a.id !== b.id || a.defs.length !== b.defs.length || a.craftIds.length !== b.craftIds.length || a.links.length !== b.links.length || a.ident !== b.ident) return false;
  for (let i = 0; i < a.defs.length; i++) if (a.defs[i] !== b.defs[i] || a.instanceIds[i] !== b.instanceIds[i] || a.stageGroups[i] !== b.stageGroups[i]) return false;
  for (let i = 0; i < a.parts.length; i++) if (a.parts[i] !== b.parts[i]) return false;
  for (let i = 0; i < a.craftIds.length; i++) if (a.craftIds[i] !== b.craftIds[i]) return false;
  for (let i = 0; i < a.links.length; i++) if (a.links[i] !== b.links[i]) return false;
  return true;
}

/**
 * Where a state copy is written: numbers in a typed array, strings and shared values by reference. A WRITE PAST
 * THE ARRAY'S END IS DROPPED (a typed array's rule): whoever writes looks at `n` against `num.length` when a
 * unit is done, and writes the unit again after `reserve` (`n` and `r` put back to its start).
 */
export class StateBuffer {
  num: Float64Array;
  /** Numbers written. */
  n = 0;
  refs: unknown[] = [];
  /** References written. */
  r = 0;

  constructor(capacity = 256) {
    this.num = new Float64Array(capacity);
  }

  /** Room for `count` numbers in all; what is held is kept. */
  reserve(count: number): void {
    if (count <= this.num.length) return;
    const next = new Float64Array(Math.max(count, this.num.length * 2));
    next.set(this.num);
    this.num = next;
  }
}

/** A layout that does not read as it was written: a fault of this module or a copy given to a vessel of another shape. */
export class VesselStateError extends Error {}

function writeModule(a: Float64Array, n: number, b: StateBuffer, ms: ModuleState): number {
  switch (ms.type) {
    case 'command':
      a[n++] = ms.crew;
      a[n++] = ms.crewAlive ? 1 : 0;
      return n;
    case 'engine':
      a[n++] = ms.active ? 1 : 0;
      a[n++] = ms.throttleActual;
      a[n++] = ms.thrust;
      a[n++] = ms.massFlow;
      a[n++] = ms.ambientPressure;
      a[n++] = ms.pressureRatio;
      a[n++] = ms.gimbal[0];
      a[n++] = ms.gimbal[1];
      a[n++] = ms.ignitionAge;
      a[n++] = ms.shutdownAge;
      a[n++] = ms.ignitionsLeft === null ? 0 : 1;
      a[n++] = ms.ignitionsLeft === null ? 0 : ms.ignitionsLeft;
      a[n++] = ms.flameout ? 1 : 0;
      return n;
    case 'rcs': {
      a[n++] = ms.enabled ? 1 : 0;
      const l = ms.levels;
      for (let i = 0; i < l.length; i++) a[n++] = l[i]!;
      return n;
    }
    case 'reactionWheel':
      a[n++] = ms.torque.x;
      a[n++] = ms.torque.y;
      a[n++] = ms.torque.z;
      return n;
    case 'decoupler':
      a[n++] = ms.fired ? 1 : 0;
      return n;
    case 'fairing':
      a[n++] = ms.jettisoned ? 1 : 0;
      return n;
    case 'launchClamp':
      a[n++] = ms.released ? 1 : 0;
      return n;
    case 'les':
      a[n++] = ms.fired ? 1 : 0;
      a[n++] = ms.jettisoned ? 1 : 0;
      return n;
    case 'legs': {
      a[n++] = ms.deploy;
      const c = ms.compression;
      for (let i = 0; i < c.length; i++) a[n++] = c[i]!;
      const br = ms.broken;
      for (let i = 0; i < br.length; i++) a[n++] = br[i] ? 1 : 0;
      const ct = ms.contact;
      for (let i = 0; i < ct.length; i++) a[n++] = ct[i] ? 1 : 0;
      return n;
    }
    case 'parachute':
      a[n++] = ms.inflation;
      a[n++] = ms.deployAge;
      a[n++] = ms.lineDir.x;
      a[n++] = ms.lineDir.y;
      a[n++] = ms.lineDir.z;
      b.refs[b.r++] = ms.state;
      b.refs[b.r++] = ms.envelope;
      return n;
    case 'heatShield':
      a[n++] = ms.ablatorFraction;
      a[n++] = ms.surfaceTemp;
      return n;
    case 'light':
      a[n++] = ms.on ? 1 : 0;
      return n;
    case 'antenna':
      a[n++] = ms.deployed ? 1 : 0;
      return n;
    case 'dockingPort':
      a[n++] = ms.armed ? 1 : 0;
      a[n++] = ms.progress;
      b.refs[b.r++] = ms.state;
      b.refs[b.r++] = ms.peer === null ? null : ms.peer.vesselId;
      b.refs[b.r++] = ms.peer === null ? null : ms.peer.partKey;
      return n;
  }
}

function readModule(a: Float64Array, n: number, b: StateBuffer, ms: ModuleState): number {
  switch (ms.type) {
    case 'command':
      ms.crew = a[n++]!;
      ms.crewAlive = a[n++] !== 0;
      return n;
    case 'engine':
      ms.active = a[n++] !== 0;
      ms.throttleActual = a[n++]!;
      ms.thrust = a[n++]!;
      ms.massFlow = a[n++]!;
      ms.ambientPressure = a[n++]!;
      ms.pressureRatio = a[n++]!;
      ms.gimbal[0] = a[n++]!;
      ms.gimbal[1] = a[n++]!;
      ms.ignitionAge = a[n++]!;
      ms.shutdownAge = a[n++]!;
      ms.ignitionsLeft = a[n] !== 0 ? a[n + 1]! : null;
      n += 2;
      ms.flameout = a[n++] !== 0;
      return n;
    case 'rcs': {
      ms.enabled = a[n++] !== 0;
      const l = ms.levels;
      for (let i = 0; i < l.length; i++) l[i] = a[n++]!;
      return n;
    }
    case 'reactionWheel':
      ms.torque.x = a[n++]!;
      ms.torque.y = a[n++]!;
      ms.torque.z = a[n++]!;
      return n;
    case 'decoupler':
      ms.fired = a[n++] !== 0;
      return n;
    case 'fairing':
      ms.jettisoned = a[n++] !== 0;
      return n;
    case 'launchClamp':
      ms.released = a[n++] !== 0;
      return n;
    case 'les':
      ms.fired = a[n++] !== 0;
      ms.jettisoned = a[n++] !== 0;
      return n;
    case 'legs': {
      ms.deploy = a[n++]!;
      const c = ms.compression;
      for (let i = 0; i < c.length; i++) c[i] = a[n++]!;
      const br = ms.broken;
      for (let i = 0; i < br.length; i++) br[i] = a[n++] !== 0;
      const ct = ms.contact;
      for (let i = 0; i < ct.length; i++) ct[i] = a[n++] !== 0;
      return n;
    }
    case 'parachute':
      ms.inflation = a[n++]!;
      ms.deployAge = a[n++]!;
      ms.lineDir.x = a[n++]!;
      ms.lineDir.y = a[n++]!;
      ms.lineDir.z = a[n++]!;
      ms.state = b.refs[b.r++] as typeof ms.state;
      ms.envelope = b.refs[b.r++] as typeof ms.envelope;
      return n;
    case 'heatShield':
      ms.ablatorFraction = a[n++]!;
      ms.surfaceTemp = a[n++]!;
      return n;
    case 'light':
      ms.on = a[n++] !== 0;
      return n;
    case 'antenna':
      ms.deployed = a[n++] !== 0;
      return n;
    case 'dockingPort': {
      ms.armed = a[n++] !== 0;
      ms.progress = a[n++]!;
      ms.state = b.refs[b.r++] as typeof ms.state;
      const vesselId = b.refs[b.r++] as string | null;
      const partKey = b.refs[b.r++] as string | null;
      if (vesselId === null || partKey === null) ms.peer = null;
      else if (ms.peer === null || ms.peer.vesselId !== vesselId || ms.peer.partKey !== partKey) ms.peer = { vesselId, partKey };
      return n;
    }
  }
}

function writeRt(a: Float64Array, n: number, rt: ModuleRt): number {
  switch (rt.type) {
    case 'engine':
      a[n++] = rt.lit ? 1 : 0;
      a[n++] = rt.burnLeft;
      a[n++] = rt.started ? 1 : 0;
      a[n++] = rt.cmdX;
      a[n++] = rt.cmdZ;
      return n;
    case 'rcs':
      a[n++] = rt.pulseCooldown;
      a[n++] = rt.firing ? 1 : 0;
      return n;
    case 'legs':
      a[n++] = rt.target;
      return n;
    case 'parachute':
      a[n++] = rt.canopies;
      return n;
    case 'none':
      return n;
  }
}

function readRt(a: Float64Array, n: number, rt: ModuleRt): number {
  switch (rt.type) {
    case 'engine':
      rt.lit = a[n++] !== 0;
      rt.burnLeft = a[n++]!;
      rt.started = a[n++] !== 0;
      rt.cmdX = a[n++]!;
      rt.cmdZ = a[n++]!;
      return n;
    case 'rcs':
      rt.pulseCooldown = a[n++]!;
      rt.firing = a[n++] !== 0;
      return n;
    case 'legs':
      rt.target = a[n++]!;
      return n;
    case 'parachute':
      rt.canopies = a[n++]!;
      return n;
    case 'none':
      return n;
  }
}

/**
 * Append the state of a vessel to the buffer. The first two numbers of the unit are how many numbers and how
 * many references it is (held against what a restore reads). The caller looks at `b.n > b.num.length` after
 * it (`StateBuffer`).
 */
export function writeVesselState(b: StateBuffer, v: Vessel): void {
  const a = b.num;
  const refs = b.refs;
  const head = b.n;
  const r0 = b.r;
  let n = head + 2;
  refs[b.r++] = v.struct;
  refs[b.r++] = v.name;
  a[n++] = v.helm.craft;
  a[n++] = v.helm.controlPart;
  a[n++] = v.r.x;
  a[n++] = v.r.y;
  a[n++] = v.r.z;
  a[n++] = v.v.x;
  a[n++] = v.v.y;
  a[n++] = v.v.z;
  a[n++] = v.q.x;
  a[n++] = v.q.y;
  a[n++] = v.q.z;
  a[n++] = v.q.w;
  a[n++] = v.w.x;
  a[n++] = v.w.y;
  a[n++] = v.w.z;
  a[n++] = v.age;
  a[n++] = v.stepCount;
  const s = v.sas;
  a[n++] = s.enabled ? 1 : 0;
  refs[b.r++] = s.mode;
  const hd = s.holdDir;
  a[n++] = hd === null ? 0 : 1;
  a[n++] = hd === null ? 0 : hd.x;
  a[n++] = hd === null ? 0 : hd.y;
  a[n++] = hd === null ? 0 : hd.z;
  a[n++] = s.target.x;
  a[n++] = s.target.y;
  a[n++] = s.target.z;
  a[n++] = s.target.w;
  a[n++] = s.hasTarget ? 1 : 0;
  for (let i = 0; i < 3; i++) {
    a[n++] = s.inputActive[i] ? 1 : 0;
    a[n++] = s.releaseTimer[i]!;
    a[n++] = s.hold[i]!;
    a[n++] = s.integral[i]!;
    a[n++] = s.externalTorque[i]!;
  }
  a[n++] = v.rcsEnabled ? 1 : 0;
  a[n++] = v.fineControl ? 1 : 0;
  a[n++] = v.lightsOn ? 1 : 0;
  a[n++] = v.throttle;
  const ac = v.appliedControls;
  a[n++] = ac.pitch;
  a[n++] = ac.yaw;
  a[n++] = ac.roll;
  a[n++] = ac.translate.x;
  a[n++] = ac.translate.y;
  a[n++] = ac.translate.z;
  a[n++] = ac.throttle;
  refs[b.r++] = v.hold;
  const an = v.anchor;
  a[n++] = an === null ? 0 : 1;
  a[n++] = an === null ? 0 : an.rFixed.x;
  a[n++] = an === null ? 0 : an.rFixed.y;
  a[n++] = an === null ? 0 : an.rFixed.z;
  a[n++] = an === null ? 0 : an.qFixed.x;
  a[n++] = an === null ? 0 : an.qFixed.y;
  a[n++] = an === null ? 0 : an.qFixed.z;
  a[n++] = an === null ? 0 : an.qFixed.w;
  refs[b.r++] = v.surface;
  const mp = v.mp;
  a[n++] = mp.mass;
  a[n++] = mp.com.x;
  a[n++] = mp.com.y;
  a[n++] = mp.com.z;
  for (let i = 0; i < 6; i++) a[n++] = mp.i[i]!;
  for (let i = 0; i < 6; i++) a[n++] = mp.inv[i]!;
  const ae = v.aero;
  a[n++] = ae.q;
  a[n++] = ae.mach;
  a[n++] = ae.aoa;
  a[n++] = ae.density;
  a[n++] = ae.pressure;
  a[n++] = ae.temperature;
  a[n++] = ae.airVelocity.x;
  a[n++] = ae.airVelocity.y;
  a[n++] = ae.airVelocity.z;
  a[n++] = ae.heatFlux;
  a[n++] = ae.plasmaIntensity;
  const ld = ae.liftDirVes;
  a[n++] = ld === null ? 0 : 1;
  a[n++] = ld === null ? 0 : ld.x;
  a[n++] = ld === null ? 0 : ld.y;
  a[n++] = ld === null ? 0 : ld.z;
  a[n++] = ae.force.x;
  a[n++] = ae.force.y;
  a[n++] = ae.force.z;
  a[n++] = ae.torque.x;
  a[n++] = ae.torque.y;
  a[n++] = ae.torque.z;
  a[n++] = v.thrust;
  a[n++] = v.authority[0];
  a[n++] = v.authority[1];
  a[n++] = v.authority[2];
  a[n++] = v.gLoad;
  a[n++] = v.properAccel.x;
  a[n++] = v.properAccel.y;
  a[n++] = v.properAccel.z;
  a[n++] = v.gDose;
  a[n++] = v.crewAlive ? 1 : 0;
  a[n++] = v.sun.dir.x;
  a[n++] = v.sun.dir.y;
  a[n++] = v.sun.dir.z;
  a[n++] = v.sun.visibility;
  a[n++] = v.contact.anyContact ? 1 : 0;
  a[n++] = v.contact.maxForce;
  a[n++] = v.contact.waterSubmersion;
  a[n++] = v.groundClearance;
  a[n++] = v.restTimer;
  a[n++] = v.splashTimer;
  a[n++] = v.airborneTime;
  a[n++] = v.inWater ? 1 : 0;
  a[n++] = v.destroyed ? 1 : 0;

  const crafts = v.crafts;
  for (let k = 0; k < crafts.length; k++) {
    const c = crafts[k]!;
    refs[b.r++] = c.name;
    refs[b.r++] = c.ownerId;
    refs[b.r++] = c.policy.helm;
    a[n++] = c.joinedTick;
    a[n++] = c.nextStage;
    a[n++] = c.stageLockout;
    a[n++] = c.sinceStaging;
    a[n++] = c.policy.lendAttitude ? 1 : 0;
    a[n++] = c.policy.lendEngines ? 1 : 0;
    a[n++] = c.policy.lendPropellant ? 1 : 0;
    const pending = c.pending;
    a[n++] = pending.length;
    for (let i = 0; i < pending.length; i++) {
      const pa = pending[i]!;
      a[n++] = pa.timeLeft;
      a[n++] = pa.stageIndex;
      refs[b.r++] = pa.action;
    }
  }

  const parts = v.parts;
  for (let k = 0; k < parts.length; k++) {
    const p = parts[k]!;
    const res = p.resources;
    for (let i = 0; i < res.length; i++) a[n++] = res[i]!;
    const temps = p.temps;
    for (let i = 0; i < temps.length; i++) a[n++] = temps[i]!;
    a[n++] = p.shielded ? 1 : 0;
    a[n++] = p.stress;
    a[n++] = p.wear;
    if (p.command !== null) a[n++] = p.command.gDose;
    const modules = p.modules;
    const rt = p.rt;
    for (let m = 0; m < modules.length; m++) {
      n = writeModule(a, n, b, modules[m]!);
      n = writeRt(a, n, rt[m]!);
    }
  }

  const c = v.carried;
  if (c === null) a[n++] = 0;
  else {
    a[n++] = 1;
    const probes = c.probes;
    a[n++] = probes.length;
    a[n++] = c.buoyWet.length;
    a[n++] = c.wake.length;
    for (let i = 0; i < probes.length; i++) {
      const p = probes[i]!;
      a[n++] = p.inContact ? 1 : 0;
      a[n++] = p.wet ? 1 : 0;
      a[n++] = p.hasAnchor ? 1 : 0;
      a[n++] = p.ax;
      a[n++] = p.ay;
      a[n++] = p.az;
    }
    for (let i = 0; i < c.buoyWet.length; i++) a[n++] = c.buoyWet[i] ? 1 : 0;
    for (let i = 0; i < c.wake.length; i++) a[n++] = c.wake[i]!;
  }
  a[head] = n - head;
  a[head + 1] = b.r - r0;
  b.n = n;
}

/**
 * Put the state at the buffer's place into a vessel of the shape it was taken of (the caller has held the
 * shape against it: `hasVesselShape`), into the vessel's own objects, and move the place past it. Returns
 * true when the vessel keeps its structure cache (it is the one the state was taken under); false when the
 * cache was dropped: what the caller derived from it (the command authority) is to be made again.
 */
export function readVesselState(b: StateBuffer, v: Vessel): boolean {
  const a = b.num;
  const refs = b.refs;
  const head = b.n;
  const r0 = b.r;
  let n = head + 2;
  const struct = refs[b.r++];
  v.name = refs[b.r++] as string;
  v.helm.craft = a[n++]!;
  v.helm.controlPart = a[n++]!;
  v.r.x = a[n++]!;
  v.r.y = a[n++]!;
  v.r.z = a[n++]!;
  v.v.x = a[n++]!;
  v.v.y = a[n++]!;
  v.v.z = a[n++]!;
  v.q.x = a[n++]!;
  v.q.y = a[n++]!;
  v.q.z = a[n++]!;
  v.q.w = a[n++]!;
  v.w.x = a[n++]!;
  v.w.y = a[n++]!;
  v.w.z = a[n++]!;
  v.age = a[n++]!;
  v.stepCount = a[n++]!;
  const s = v.sas;
  s.enabled = a[n++] !== 0;
  s.mode = refs[b.r++] as typeof s.mode;
  if (a[n] === 0) s.holdDir = null;
  else if (s.holdDir === null) s.holdDir = { x: a[n + 1]!, y: a[n + 2]!, z: a[n + 3]! };
  else {
    s.holdDir.x = a[n + 1]!;
    s.holdDir.y = a[n + 2]!;
    s.holdDir.z = a[n + 3]!;
  }
  n += 4;
  s.target.x = a[n++]!;
  s.target.y = a[n++]!;
  s.target.z = a[n++]!;
  s.target.w = a[n++]!;
  s.hasTarget = a[n++] !== 0;
  for (let i = 0; i < 3; i++) {
    s.inputActive[i] = a[n++] !== 0;
    s.releaseTimer[i] = a[n++]!;
    s.hold[i] = a[n++]!;
    s.integral[i] = a[n++]!;
    s.externalTorque[i] = a[n++]!;
  }
  v.rcsEnabled = a[n++] !== 0;
  v.fineControl = a[n++] !== 0;
  v.lightsOn = a[n++] !== 0;
  v.throttle = a[n++]!;
  const ac = v.appliedControls;
  ac.pitch = a[n++]!;
  ac.yaw = a[n++]!;
  ac.roll = a[n++]!;
  ac.translate.x = a[n++]!;
  ac.translate.y = a[n++]!;
  ac.translate.z = a[n++]!;
  ac.throttle = a[n++]!;
  v.hold = refs[b.r++] as Vessel['hold'];
  if (a[n] === 0) v.anchor = null;
  else if (v.anchor === null) v.anchor = { rFixed: { x: a[n + 1]!, y: a[n + 2]!, z: a[n + 3]! }, qFixed: { x: a[n + 4]!, y: a[n + 5]!, z: a[n + 6]!, w: a[n + 7]! } };
  else {
    const an = v.anchor;
    an.rFixed.x = a[n + 1]!;
    an.rFixed.y = a[n + 2]!;
    an.rFixed.z = a[n + 3]!;
    an.qFixed.x = a[n + 4]!;
    an.qFixed.y = a[n + 5]!;
    an.qFixed.z = a[n + 6]!;
    an.qFixed.w = a[n + 7]!;
  }
  n += 8;
  v.surface = refs[b.r++] as Vessel['surface'];
  const mp = v.mp;
  mp.mass = a[n++]!;
  mp.com.x = a[n++]!;
  mp.com.y = a[n++]!;
  mp.com.z = a[n++]!;
  for (let i = 0; i < 6; i++) mp.i[i] = a[n++]!;
  for (let i = 0; i < 6; i++) mp.inv[i] = a[n++]!;
  const ae = v.aero;
  ae.q = a[n++]!;
  ae.mach = a[n++]!;
  ae.aoa = a[n++]!;
  ae.density = a[n++]!;
  ae.pressure = a[n++]!;
  ae.temperature = a[n++]!;
  ae.airVelocity.x = a[n++]!;
  ae.airVelocity.y = a[n++]!;
  ae.airVelocity.z = a[n++]!;
  ae.heatFlux = a[n++]!;
  ae.plasmaIntensity = a[n++]!;
  if (a[n] === 0) ae.liftDirVes = null;
  else if (ae.liftDirVes === null) ae.liftDirVes = { x: a[n + 1]!, y: a[n + 2]!, z: a[n + 3]! };
  else {
    ae.liftDirVes.x = a[n + 1]!;
    ae.liftDirVes.y = a[n + 2]!;
    ae.liftDirVes.z = a[n + 3]!;
  }
  n += 4;
  ae.force.x = a[n++]!;
  ae.force.y = a[n++]!;
  ae.force.z = a[n++]!;
  ae.torque.x = a[n++]!;
  ae.torque.y = a[n++]!;
  ae.torque.z = a[n++]!;
  v.thrust = a[n++]!;
  v.authority[0] = a[n++]!;
  v.authority[1] = a[n++]!;
  v.authority[2] = a[n++]!;
  v.gLoad = a[n++]!;
  v.properAccel.x = a[n++]!;
  v.properAccel.y = a[n++]!;
  v.properAccel.z = a[n++]!;
  v.gDose = a[n++]!;
  v.crewAlive = a[n++] !== 0;
  // The sun sample is an object a sample replaces (the environment of the member reads its direction by reference):
  // another sample is another object.
  const sun = v.sun;
  if (!Object.is(sun.dir.x, a[n]) || !Object.is(sun.dir.y, a[n + 1]) || !Object.is(sun.dir.z, a[n + 2]) || !Object.is(sun.visibility, a[n + 3])) v.sun = { dir: { x: a[n]!, y: a[n + 1]!, z: a[n + 2]! }, visibility: a[n + 3]! };
  n += 4;
  v.contact.anyContact = a[n++] !== 0;
  v.contact.maxForce = a[n++]!;
  v.contact.waterSubmersion = a[n++]!;
  v.groundClearance = a[n++]!;
  v.restTimer = a[n++]!;
  v.splashTimer = a[n++]!;
  v.airborneTime = a[n++]!;
  v.inWater = a[n++] !== 0;
  v.destroyed = a[n++] !== 0;

  const crafts = v.crafts;
  for (let k = 0; k < crafts.length; k++) {
    const c = crafts[k]!;
    c.name = refs[b.r++] as string;
    c.ownerId = refs[b.r++] as string | null;
    c.policy.helm = refs[b.r++] as typeof c.policy.helm;
    c.joinedTick = a[n++]!;
    c.nextStage = a[n++]!;
    c.stageLockout = a[n++]!;
    c.sinceStaging = a[n++]!;
    c.policy.lendAttitude = a[n++] !== 0;
    c.policy.lendEngines = a[n++] !== 0;
    c.policy.lendPropellant = a[n++] !== 0;
    const count = a[n++]!;
    if (c.pending.length !== count) {
      const pending: PendingAction[] = [];
      for (let i = 0; i < count; i++) pending.push({ action: refs[b.r + i] as PendingAction['action'], timeLeft: 0, stageIndex: 0 });
      c.pending = pending;
    }
    for (let i = 0; i < count; i++) {
      const pa = c.pending[i]!;
      pa.timeLeft = a[n++]!;
      pa.stageIndex = a[n++]!;
      pa.action = refs[b.r++] as PendingAction['action'];
    }
  }

  const parts = v.parts;
  for (let k = 0; k < parts.length; k++) {
    const p = parts[k]!;
    const res = p.resources;
    for (let i = 0; i < res.length; i++) res[i] = a[n++]!;
    const temps = p.temps;
    for (let i = 0; i < temps.length; i++) temps[i] = a[n++]!;
    p.shielded = a[n++] !== 0;
    p.stress = a[n++]!;
    p.wear = a[n++]!;
    if (p.command !== null) p.command.gDose = a[n++]!;
    const modules = p.modules;
    const rt = p.rt;
    for (let m = 0; m < modules.length; m++) {
      n = readModule(a, n, b, modules[m]!);
      n = readRt(a, n, rt[m]!);
    }
  }

  // The state that is ordered like the structure: into the objects the structure's probes point at where the
  // lists have the state's lengths; else the lists are made, and the cache with them (it links to lists of its lengths).
  let keep = struct !== null && v.struct === struct;
  if (a[n++] === 0) {
    if (v.carried !== null) {
      v.carried = null;
      keep = false;
    }
    // (No carried state: no structure had been built for the part set. The vessel has none either from here.)
    if (struct === null) keep = false;
  } else {
    const probes = a[n++]!;
    const buoy = a[n++]!;
    const wake = a[n++]!;
    let c: CarriedState | null = v.carried;
    if (c === null || c.probes.length !== probes || c.buoyWet.length !== buoy || c.wake.length !== wake) {
      const list: ProbeState[] = [];
      for (let i = 0; i < probes; i++) list.push({ inContact: false, wet: false, hasAnchor: false, ax: 0, ay: 0, az: 0 });
      c = { probes: list, buoyWet: new Array<boolean>(buoy).fill(false), wake: new Array<number>(wake).fill(1) };
      v.carried = c;
      keep = false;
    }
    for (let i = 0; i < probes; i++) {
      const p = c.probes[i]!;
      p.inContact = a[n++] !== 0;
      p.wet = a[n++] !== 0;
      p.hasAnchor = a[n++] !== 0;
      p.ax = a[n++]!;
      p.ay = a[n++]!;
      p.az = a[n++]!;
    }
    for (let i = 0; i < buoy; i++) c.buoyWet[i] = a[n++] !== 0;
    for (let i = 0; i < wake; i++) c.wake[i] = a[n++]!;
  }
  if (n - head !== a[head] || b.r - r0 !== a[head + 1]) {
    throw new VesselStateError(`the state copy of "${v.id}" does not read as it was written (${a[head]} numbers and ${a[head + 1]} references written, ${n - head} and ${b.r - r0} read): the vessel is not to be used`);
  }
  b.n = n;
  if (!keep) v.struct = null;
  return keep;
}

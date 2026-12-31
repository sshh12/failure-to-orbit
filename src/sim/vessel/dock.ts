/**
 * Docking as a structural operation:
 * the momentum-conserving merge of two vessels through a pair of port parts, and the undock that removes a
 * link and lets the component pass of split.ts divide the forest.
 *
 * This is NOT the weld of split.ts (`mergeVessels`, the released launch clamps): a dock joins two craft that
 * each keep their own tree and root, records the joint as a link, and conserves the linear and the angular
 * momentum of the pair.
 *
 * What decides THAT two ports dock (capture envelopes, soft capture, the hard-dock dwell, the port states)
 * is the island's contact and capture pass; it calls `dockMerge` with the two port parts once they are mated.
 */
import type { LinkJoin } from '@/core/contracts/assembly';
import { fittingFaces } from '@/core/defs/sockets';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { ringsToClose } from '../assembly/close';
import { linkRoll, takeAboard } from './assemble';
import { assemblyId, findPartByKey, partKeyOf } from './ids';
import { applyTensor, computeMassProps } from './massProps';
import { pump } from './pump';
import { separateVessel, crewAliveOf, gDoseOf } from './split';
import { invalidateStructure, partDir, partPoint, settleStored } from './structure';
import type { PartRuntime, StepContext, Vessel } from './types';

/** Linear momentum (BCI axes, kg m/s) and angular momentum about the centre of mass (BCI axes, kg m^2/s) of a vessel, with the position and velocity of its centre of mass. */
export interface Momentum {
  mass: number;
  com: Vec3;
  comVelocity: Vec3;
  linear: Vec3;
  angular: Vec3;
}

/** Momentum of a vessel from its mass properties (which must be current). */
export function momentumOf(vessel: Vessel): Momentum {
  const mp = vessel.mp;
  const com = v3.add(vessel.r, quat.rotate(vessel.q, mp.com));
  const comVelocity = v3.add(vessel.v, quat.rotate(vessel.q, v3.cross(vessel.w, mp.com)));
  return {
    mass: mp.mass,
    com,
    comVelocity,
    linear: v3.scale(comVelocity, mp.mass),
    angular: quat.rotate(vessel.q, applyTensor(mp.i, vessel.w)),
  };
}

/**
 * Total momentum of several bodies about their common centre of mass: the sum of the linear momenta, and
 * the sum of the spin angular momenta plus the orbital terms m (c_i - c) x (v_i - v).
 */
export function combinedMomentum(bodies: readonly Momentum[]): Momentum {
  let mass = 0;
  let com = v3.zero();
  let linear = v3.zero();
  for (const b of bodies) {
    mass += b.mass;
    com = v3.addScaled(com, b.com, b.mass);
    linear = v3.add(linear, b.linear);
  }
  com = v3.scale(com, 1 / mass);
  const comVelocity = v3.scale(linear, 1 / mass);
  let angular = v3.zero();
  for (const b of bodies) {
    angular = v3.add(angular, b.angular);
    angular = v3.addScaled(angular, v3.cross(v3.sub(b.com, com), v3.sub(b.comVelocity, comVelocity)), b.mass);
  }
  return { mass, com, comVelocity, linear, angular };
}

/** The mating face of a port part: the position and outward direction of its first attach node of kind 'dock', in VES. */
export function dockFace(part: PartRuntime): { pos: Vec3; dir: Vec3 } | null {
  const node = part.def.attachNodes.find((n) => n.kind === 'dock');
  if (!node) return null;
  return { pos: partPoint(part, node.pos), dir: v3.normalize(partDir(part, node.dir)) };
}

/** Which of two vessels is the base of a dock: the heavier one; at equal mass the one with the lower id. */
export function dockBase(a: Vessel, b: Vessel): Vessel {
  if (a.mp.mass !== b.mp.mass) return a.mp.mass > b.mp.mass ? a : b;
  return a.id < b.id ? a : b;
}

/**
 * The pose of `other`'s VES frame in `base`'s VES frame that puts the mating faces of the two port parts
 * exactly on each other (faces coincident, directions opposed) with the least rotation from the pose the
 * vessels have now. This is the snap that removes the residual offset of a capture.
 */
export function snapPose(base: Vessel, other: Vessel, basePort: number, otherPort: number): { pos: Vec3; rot: Quat } {
  const fa = dockFace(base.parts[basePort]!);
  const fb = dockFace(other.parts[otherPort]!);
  if (!fa || !fb) throw new Error('snapPose: both parts must have an attach node of kind "dock"');
  const measured = quat.normalize(quat.mul(quat.conj(base.q), other.q));
  // Turn other's face direction (as it is now, in base axes) onto the opposite of the base's face direction.
  const now = quat.rotate(measured, fb.dir);
  const rot = quat.normalize(quat.mul(quat.fromTo(now, v3.neg(fa.dir)), measured));
  return { pos: v3.sub(fa.pos, quat.rotate(rot, fb.pos)), rot };
}

/**
 * Dock `other` to `base` through the port parts `basePort` (index into `base.parts`) and `otherPort` (index
 * into `other.parts`) at tick `tick`. `base` becomes the merged vessel; `other` is emptied and must be
 * discarded by the caller (its row becomes a tombstone).
 *
 *  - The parts of `other` are re-expressed in the base's VES frame, each craft keeping its own tree and
 *    root: no tree is re-rooted. By default the two vessels are joined in the relative pose they have at
 *    this instant; `pose` (the pose of other's VES frame in the base's, e.g. `snapPose`) replaces it.
 *  - A link joins the two parts: `mated` (two dock faces; whatever other ports of the two sides now stand face to face are
 *    linked too, so a ring closes), `stowed` (the same, and `other` is a load that `base` takes into its bay) or `latch` (`base` holds, `other` is held: pass no `pose`. Of two sides at rest both rest on).
 *  - Linear momentum of both fixes the velocity of the new centre of mass; angular momentum about the new
 *    centre of mass, spin and orbital terms, fixes the angular velocity through the merged inertia tensor:
 *    w = I^-1 L.
 *  - The craft of `other` are appended with `joinedTick = tick`; each keeps its stage stack, pending
 *    actions, owner and policy. Nothing pools: a flow group stays (craft, stage group).
 *  - The helm, the SAS and the name of the base stay. The id follows ARCHITECTURE section 3: an assembly
 *    keeps its id when craft join it; two vessels that were not assemblies become `a~<lower id>~<tick>`.
 */
export function dockMerge(base: Vessel, other: Vessel, basePort: number, otherPort: number, tick: number, pose?: { pos: Vec3; rot: Quat }, join: Exclude<LinkJoin, 'flex'> = 'mated'): void {
  if (base === other) throw new Error('dockMerge: a vessel cannot dock to itself (a second link between two of its own ports is addLink)');
  const pa = base.parts[basePort];
  const pb = other.parts[otherPort];
  if (!pa || !pb) throw new Error('dockMerge: no such port part');
  if (join !== 'latch' && (!dockFace(pa) || !dockFace(pb))) throw new Error(`dockMerge: parts "${pa.instanceId}" and "${pb.instanceId}" must both have an attach node of kind "dock"`);
  for (const c of other.crafts) {
    if (base.crafts.some((x) => x.craftId === c.craftId)) throw new Error(`dockMerge: craft "${c.craftId}" is in both vessels`);
  }
  pump(base, tick);
  pump(other, tick);
  computeMassProps(base);
  computeMassProps(other);
  const total = combinedMomentum([momentumOf(base), momentumOf(other)]);
  // A latch that closes on a load at rest moves nothing: whoever slept sleeps on.
  const rests = join === 'latch' && base.hold !== null && other.hold !== null;

  // Geometry: other's frame in the base's frame.
  const at = pose ?? { pos: quat.rotateInv(base.q, v3.sub(other.r, base.r)), rot: quat.normalize(quat.mul(quat.conj(base.q), other.q)) };
  const baseWasAssembly = base.crafts.length > 1;
  const otherWasAssembly = other.crafts.length > 1;
  for (const c of other.crafts) c.joinedTick = tick;
  const first = takeAboard(base, other, at);
  base.links.push({ a: basePort, b: otherPort + first, roll: jointRoll(pa, pb, join), join, gap: 0 });
  if (join !== 'latch') base.links.push(...ringsToClose(base, first));

  // Identity.
  if (!baseWasAssembly) base.id = otherWasAssembly ? other.id : assemblyId(base.id, other.id, tick);
  // Crew: what the command parts aboard say. A dose stays with its command part and is not shared.
  base.crewAlive = crewAliveOf(base.parts);
  base.gDose = gDoseOf(base.parts);
  if (base.hold === 'asleep' && !rests) {
    base.hold = null;
    base.anchor = null;
  }

  // Momentum: the merged body moves with the common centre of mass and turns with w = I^-1 L.
  invalidateStructure(base);
  computeMassProps(base);
  if (!rests) {
    const mp = base.mp;
    const w = applyTensor(mp.inv, quat.rotateInv(base.q, total.angular));
    base.w = w;
    base.v = v3.sub(total.comVelocity, quat.rotate(base.q, v3.cross(w, mp.com)));
  }

  invalidateStructure(other);
  // What the merged part set says of itself (the mated ports docked, shielding, antennas), made true here (`settleStored`).
  settleStored(base);
}

/** The roll a joint of these two parts is written down with; 0 for a latch on parts that state no face for it. */
function jointRoll(a: PartRuntime, b: PartRuntime, join: LinkJoin): number {
  const held = join === 'latch' ? fittingFaces(a.def, b.def)?.a.out : undefined;
  const axis = held !== undefined ? quat.rotate(a.rot, held) : dockFace(a)?.dir;
  return axis === undefined ? 0 : linkRoll(a, b, axis);
}

/** Join two parts of ONE vessel by a further link: a ring closes (A to B to C to A), or a second latch closes on a load. Nothing moves. */
export function addLink(vessel: Vessel, a: number, b: number, join: LinkJoin = 'mated', gap = 0): void {
  const pa = vessel.parts[a];
  const pb = vessel.parts[b];
  if (!pa || !pb || a === b) throw new Error('addLink: no such pair of port parts');
  if (join !== 'latch' && (!dockFace(pa) || !dockFace(pb))) throw new Error(`addLink: parts "${pa.instanceId}" and "${pb.instanceId}" must both have an attach node of kind "dock"`);
  if (vessel.links.some((l) => (l.a === a && l.b === b) || (l.a === b && l.b === a))) return;
  vessel.links.push({ a, b, roll: jointRoll(pa, pb, join), join, gap });
  relinked(vessel, join);
}

/** A link has come or gone within one vessel: its ports are docked or free by it, and by a latch a craft is a load or none. */
function relinked(vessel: Vessel, join: LinkJoin): void {
  if (join === 'latch') vessel.struct = null;
  settleStored(vessel);
}

/** N s with which the two ports of a link push each other off: a pair has the weaker of its two springs, as it has the tighter of every limit; 0 where no port is. */
export function springOf(vessel: Vessel, link: number): number {
  const { a, b } = vessel.links[link]!;
  const springs = [a, b].flatMap((part) => vessel.parts[part]!.def.modules.flatMap((m) => (m.type === 'dockingPort' ? [m.undockImpulse] : [])));
  return springs.length === 0 ? 0 : Math.min(...springs);
}

/**
 * Release link `link` of `vessel` and divide the forest into its connected components (separateVessel:
 * each piece keeps the rigid-body motion it had, so momentum is conserved by construction). `impulse` (N s)
 * is the spring of the pair (`springOf`): it acts equal and opposite along the port axis AT THE PORT, so a side port
 * gives both a push and a turn (dv = J / m, dw = I^-1 (r x J)). When the link was one of several that hold
 * the two sides together (a ring), nothing separates and no impulse is applied: only the link is gone.
 * A latch has no spring, and what it lets go of at rest rests on.
 * Returns the newly created vessels (already appended to ctx.spawned) and emits `undocked`.
 */
export function undock(vessel: Vessel, link: number, impulse: number, ctx: StepContext): Vessel[] {
  const l = vessel.links[link];
  if (!l) throw new Error(`undock: vessel "${vessel.id}" has no link ${link}`);
  const partA = vessel.parts[l.a]!;
  const spring = l.join === 'latch' ? 0 : impulse;
  const face = dockFace(partA);
  if (!face && spring !== 0) throw new Error(`undock: port part "${partA.instanceId}" has no attach node of kind "dock"`);
  const vesselId = vessel.id;
  const keyA = partKeyOf(vessel, l.a);
  const keyB = partKeyOf(vessel, l.b);
  // The port axis and the point the spring acts at, in BCI, before anything is re-rooted.
  const axis = face ? quat.rotate(vessel.q, face.dir) : v3.zero();
  const point = face ? v3.add(vessel.r, quat.rotate(vessel.q, face.pos)) : vessel.r;
  vessel.links.splice(link, 1);
  const { hold: held, anchor, surface } = vessel;
  const was = { r: vessel.r, q: vessel.q };
  const created = separateVessel(vessel, [], [], ctx);
  if (created.length === 0) relinked(vessel, l.join);
  if (created.length > 0) {
    const all = [vessel, ...created];
    if (held !== null && l.join === 'latch') {
      for (const v of all) {
        v.hold = held === 'clamps' && !v.parts.some((p) => p.def.modules.some((m) => m.type === 'launchClamp')) ? 'asleep' : held;
        v.surface = surface;
        // (Each stands where it stood: its frame may be another than the one the anchor was of.)
        if (anchor) v.anchor = { rFixed: v3.add(anchor.rFixed, quat.rotate(anchor.qFixed, quat.rotateInv(was.q, v3.sub(v.r, was.r)))), qFixed: quat.normalize(quat.mul(anchor.qFixed, quat.mul(quat.conj(was.q), v.q))) };
      }
    } else if (held === 'asleep') {
      for (const v of all) {
        v.hold = null;
        v.anchor = null;
        v.restTimer = 0;
      }
    }
    if (spring !== 0) {
      for (const v of all) {
        if (v.hold !== null) continue;
        // The side that holds port A is pushed against A's outward direction, the other side along it.
        const sign = findPartByKey(v, keyA) >= 0 ? -1 : 1;
        applyImpulseAt(v, v3.scale(axis, sign * spring), point);
      }
    }
  }
  ctx.events.push({ type: 'undocked', ut: ctx.ut, vesselId, partId: keyA, otherPartId: keyB, newVesselIds: created.map((v) => v.id) });
  return created;
}

/** Apply an impulse J (BCI axes, N s) to a vessel at the point `at` (BCI): dv = J / m at the centre of mass, dw = I^-1 (r x J). */
export function applyImpulseAt(vessel: Vessel, J: Vec3, at: Vec3): void {
  const mp = vessel.mp;
  if (!(mp.mass > 0)) return;
  const com = v3.add(vessel.r, quat.rotate(vessel.q, mp.com));
  const comVelocity = v3.add(vessel.v, quat.rotate(vessel.q, v3.cross(vessel.w, mp.com)));
  const torque = quat.rotateInv(vessel.q, v3.cross(v3.sub(at, com), J));
  const w = v3.add(vessel.w, applyTensor(mp.inv, torque));
  const vCom = v3.addScaled(comVelocity, J, 1 / mp.mass);
  vessel.w = w;
  vessel.v = v3.sub(vCom, quat.rotate(vessel.q, v3.cross(w, mp.com)));
}


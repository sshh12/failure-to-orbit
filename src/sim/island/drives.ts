/**
 * WHAT A DRIVE TAKES ALONG AND WHAT STOPS IT. The joint itself goes by its law (../modules/drive.ts); here is who stands on it, what
 * hangs from it, whether that is too heavy where the craft is now, and whether somebody is in its way. The server's alone to judge:
 * a replica is told what came of it, a `joint` input and how those who ride are held.
 *
 * All of it is looked at in the axes of the craft the joint is of, and at one instant.
 */
import type { FrameRef, FrameState } from '@/core/contracts/frames';
import { mat3 } from '@/core/math/mat';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { TICKS_PER_SECOND } from '../clock';
import { channelsOf, moduleFeet } from '../modules';
import { aimOf, driveAt, drivenChannels, driveFor, type DriveOf, driveState, goes, jointAtMark, restsAt } from '../modules/drive';
import { soleOf } from '../modules/pad';
import { makersFor } from '../settlement/makers';
import { matrixOf } from '../support/set';
import type { SupportSet } from '../support/types';
import { placeSet, type Stand, StepSupport } from '../support/world';
import { type PartRuntime, partMass, structureOf, type Vessel } from '../vessel';
import { loadsOn, massOf } from '../vessel/branch';
import { collidersOf } from '../vessel/collide/colliders';
import { newClosest, newPiece, type Piece, pieceDistance, SEGMENT, transformPiece } from '../vessel/collide/convex';
import { findPart, nameOfPart } from '../vessel/ids';
import type { IslandInput } from './api';
import { sizeOf } from './boarding';
import { footingOf, newHit, SOLE, tiedOn, UNDERFOOT } from './carriers';
import type { IslandImpl } from './island';
import { driveJoint, hangsFrom, jointAt, partMotion } from './joints';
import { type Rec, wake } from './members';
import { around } from './persons';
import { movesOver, wakeNow } from './rest';
import { SUPPORT_GAP } from './supports';

type JointInput = Extract<IslandInput, { kind: 'joint' }>;

/** Somebody is met by what is this far ahead of a joint, ticks. */
const AHEAD = 0.1 * TICKS_PER_SECOND;
/** Two solids are in each other's way when they would be so deep in each other, m, and deeper than they are. */
const DEEP = 0.02;
const DEEPER = 1e-3;

const HOME: FrameState = { o: v3.zero(), r: quat.identity(), v: v3.zero(), w: v3.zero() };

/** Whether a joint goes with a drive: one that its channel moves, or that hangs from one. */
function goesWith(p: PartRuntime, d: DriveOf): (joint: string | undefined) => boolean {
  const own = p.def.form!.joints.filter((j) => j.channel === d.hung.channel);
  return (joint) => own.some((j) => hangsFrom(p, joint, j.id));
}

const sets = new WeakMap<PartRuntime, SupportSet>();
function setOf(island: IslandImpl, p: PartRuntime): SupportSet {
  let set = sets.get(p);
  if (set === undefined) sets.set(p, (set = makersFor(island.deps.defs).solid(p)));
  return set;
}

/** A place of another member in the axes of a vessel. */
const inAxes = (of: Vessel, x: Vessel, p: Vec3): Vec3 => quat.rotateInv(of.q, v3.sub(v3.add(x.r, quat.rotate(x.q, p)), of.r));

const near = (a: Vessel, b: Vessel): boolean => v3.dist(a.r, b.r) < structureOf(a).boundingRadius + structureOf(b).boundingRadius + UNDERFOOT;

// ------------------------------------------------------------------------------------------------- what goes along

/** Who stands on a joint, or lies on who does. `points`: where, in their own axes; `whole`: with all they stand on. */
interface Rider {
  rec: Rec;
  frame: FrameRef;
  points: Vec3[];
  whole: boolean;
}

function ridersOf(island: IslandImpl, rec: Rec, p: PartRuntime, moves: (joint: string | undefined) => boolean): Rider[] {
  // (In free fall nobody stands on anything.)
  if (island.reference !== null) return [];
  const { vessel: own } = rec;
  const { craftId } = own.crafts[p.craft]!;
  const out: Rider[] = [];
  const others = island.active.filter((o) => o !== rec && !o.removed && o.vessel.parts.length > 0 && near(o.vessel, own));
  if (others.length === 0) return out;
  const { tick } = island;
  const floors = new StepSupport({ at: () => HOME }, island.deps.rules.support.heavyRatio);
  const stand: Stand = {
    carrier: -1,
    at: () => HOME,
    placed: own.parts.flatMap((x) => {
      const place = (joint: string) => (): FrameState => {
        const at = partMotion(x, joint, tick, 1);
        return { ...HOME, o: at.p, r: at.q };
      };
      return placeSet(setOf(island, x), own.crafts[x.craft]!.craftId, x.instanceId, x.def.form?.joints ?? [], x.pos, x.rot, place);
    }),
  };
  floors.begin(island.ut, null, [stand]);
  const isOn = (f: FrameRef): boolean => f.kind === 'part' && f.craft === craftId && f.part === p.instanceId && moves(f.joint);
  for (const o of others) {
    const { vessel: v } = o;
    if (v.hold !== null && isOn(v.hold.frame)) {
      out.push({ rec: o, frame: v.hold.frame, points: [], whole: true });
      continue;
    }
    const down = quat.rotateInv(own.q, v3.scale(v3.normalize(v.r), -1));
    const points: Vec3[] = [];
    let frame: FrameRef | null = null;
    let feet = 0;
    moduleFeet(structureOf(v), (foot) => {
      feet++;
      const hit = newHit();
      const from = inAxes(own, v, foot);
      if (!floors.cast({ probe: 'skid', from, dir: down, reach: foot.radius + UNDERFOOT, sub: 0, baseline: SOLE, self: -1 }, hit) || !isOn(hit.frame)) return;
      frame ??= hit.frame;
      points.push({ x: foot.x, y: foot.y, z: foot.z });
    });
    if (frame !== null) out.push({ rec: o, frame, points, whole: points.length === feet });
  }
  for (let more = out.length > 0; more; ) {
    more = false;
    for (const o of others) {
      if (o.vessel.hold?.kind !== 'asleep' || out.some((r) => r.rec === o)) continue;
      const { on, by } = island.supports.carriersOf(o);
      const under = out.find((r) => on.includes(r.rec));
      if (under === undefined || ![...on, ...by].every((x) => out.some((r) => r.rec === x))) continue;
      out.push({ rec: o, frame: under.frame, points: [], whole: true });
      more = true;
    }
  }
  return out;
}

/** Why a drive does not move what is on it; null = it does. */
function tooMuch(island: IslandImpl, rec: Rec, part: number, d: DriveOf, moves: (joint: string | undefined) => boolean, riders: readonly Rider[]): string | null {
  const { vessel: v } = rec;
  const p = v.parts[part]!;
  const loads = loadsOn(v, part, moves, island.tick);
  if (loads.some((l) => !l.free)) return 'Something else holds the load as well';
  if (loads.length > 0 && v.hold === null && v.surface === 'none') return 'Not in flight: a load hangs from it';
  if (riders.some((r) => !r.whole && r.rec.vessel.hold !== null)) return 'Something stands half on it';
  if (d.def.load === undefined) return null;
  const all = [
    ...riders.map(({ rec: { vessel: x } }) => ({ mass: x.mp.mass, at: inAxes(v, x, x.mp.com) })),
    ...loads.map(({ parts }) => {
      const mass = massOf(v, parts);
      return { mass, at: v3.scale(parts.reduce((sum, i) => v3.addScaled(sum, v.parts[i]!.pos, partMass(v.parts[i]!)), v3.zero()), 1 / mass) };
    }),
  ];
  // (A jack bears its share of the craft it is of.)
  const feet = p.def.modules.filter((m) => m.type === 'pad' && moves(jointAtMark(p.def.form, m))).length;
  if (feet > 0) {
    const craft = v.parts.filter((x) => x.craft === p.craft);
    const every = craft.reduce((sum, x) => sum + x.def.modules.filter((m) => m.type === 'pad').length, 0);
    all.push({ mass: (craft.reduce((sum, x) => sum + partMass(x), 0) * feet) / every, at: v3.zero() });
  }
  const mass = all.reduce((sum, x) => sum + x.mass, 0);
  if (!(mass > 0)) return null;
  const g = island.frames.base(island.bodyId).info.mu / v3.lenSq(v.r);
  const down = quat.rotateInv(v.q, v3.scale(v3.normalize(v.r), -1));
  const { hung } = d;
  const own = { p: p.pos, q: p.rot };
  const channels = channelsOf(p, island.tick);
  const at = jointAt(p, own, hung.id, channels);
  const axis = quat.rotate(jointAt(p, own, hung.parent === '' ? undefined : hung.parent, channels).q, v3.fromTuple(hung.axis));
  const slides = hung.type === 'slide';
  const force = Math.abs(all.reduce((sum, x) => sum + x.mass * g * v3.dot(slides ? down : v3.cross(v3.sub(x.at, at.p), down), axis), 0));
  if (force <= d.def.load) return null;
  const tonnes = (kg: number): string => `${(kg / 1000).toFixed(1)} t`;
  return `Too heavy: ${tonnes(mass)} on it, and it moves ${tonnes((mass * d.def.load) / force)} here`;
}

/** A foot that a drive moves stands on something, or will: its craft is lifted or let down by it. One that a load has under it goes through the air. */
function takesWeight(island: IslandImpl, rec: Rec, p: PartRuntime, d: DriveOf, moves: (joint: string | undefined) => boolean): boolean {
  if (!d.bears) return false;
  const height = footingOf(island, rec);
  return p.def.modules.some((m) => {
    if (m.type === 'wheels') return m.wheels.some((w) => moves(w.on));
    if (m.type !== 'pad' || !moves(jointAtMark(p.def.form, m))) return false;
    return [false, true].some((aims) => height(v3.add(p.pos, quat.rotate(p.rot, v3.fromTuple(soleOf(p, m, drivenChannels(p, island.tick, aims)))))) < SUPPORT_GAP);
  });
}

/** The `joint` input: a joint of a craft goes where it is told, from where it is, with all that is on it. Null, or why not. */
export function moveJoint(island: IslandImpl, rec: Rec | null, input: JointInput): string | null {
  const { joint, to, met } = input;
  const f = around(island).find(input.key);
  if (rec === null || f?.rec !== rec) return 'No such part';
  const { part: p } = f;
  const d = driveFor(p, joint);
  if (d === null || !Number.isFinite(to)) return 'Nothing moves that';
  const moves = goesWith(p, d);
  const riders = island.mode === 'authoritative' && met === undefined ? ridersOf(island, rec, p, moves) : [];
  const { vessel: v } = rec;
  if (island.mode === 'authoritative' && met === undefined) {
    const wrong = tooMuch(island, rec, v.parts.indexOf(p), d, moves, riders);
    if (wrong !== null) return wrong;
  }
  driveJoint(p, joint, to, island.tick, met);
  // (What is followed of a replica's copy moves with it: the replica applies this too.)
  const twin = island.shadows.get(rec)?.rec.vessel;
  const i = twin === undefined ? -1 : findPart(twin, input.key);
  if (i >= 0) driveJoint(twin!.parts[i]!, joint, to, island.tick, met);
  for (const { rec: r, frame, points } of riders) {
    const { hold } = r.vessel;
    if (hold === null || hold.kind !== 'asleep' || (hold.frame.kind === 'part' && points.length === 0 && moves(hold.frame.joint))) continue;
    const at = partMotion(p, (frame as { joint?: string }).joint, island.tick, 1);
    movesOver(island, r, tiedOn(island, r.vessel, frame, { o: v3.add(v.r, quat.rotate(v.q, at.p)), r: quat.normalize(quat.mul(v.q, at.q)) }, points));
  }
  if (v.hold?.kind === 'asleep' && takesWeight(island, rec, p, d, moves)) wakeNow(island, rec);
  wake(island, rec);
  return null;
}

// --------------------------------------------------------------------------------------------------- what is in the way

const closest = newClosest();

/** Everybody and everything that a joint could meet, as solids in the axes of its vessel. */
function othersNear(island: IslandImpl, rec: Rec, p: PartRuntime, moves: (joint: string | undefined) => boolean): Piece[] {
  const { vessel: own } = rec;
  const { craftId } = own.crafts[p.craft]!;
  const rules = island.deps.rules.person;
  const out: Piece[] = [];
  const at = around(island);
  const reach = structureOf(own).boundingRadius;
  for (const { person: s } of island.persons) {
    if (rules === undefined || s.mode === 'station' || s.mode === 'path') continue;
    const { frame } = s;
    if (frame.kind === 'part' && frame.craft === craftId && frame.part === p.instanceId && moves(frame.joint)) continue;
    const f = at.now(frame);
    if (f === null) continue;
    const feet = quat.rotateInv(own.q, v3.sub(v3.add(f.o, quat.rotate(f.r, s.p)), own.r));
    if (v3.len(feet) > reach + UNDERFOOT + rules.size.h) continue;
    const { r, h, step } = sizeOf(s, at, rules);
    const up = quat.rotateInv(own.q, quat.rotate(f.r, s.up));
    const half = Math.max(0, (h - step - 2 * r) / 2);
    const c = v3.addScaled(feet, up, step + r + half);
    const side = v3.anyOrthogonal(up);
    const other = v3.cross(up, side);
    out.push(Object.assign(newPiece(), { kind: SEGMENT, cx: c.x, cy: c.y, cz: c.z, ax: up.x, ay: up.y, az: up.z, ux: side.x, uy: side.y, uz: side.z, wx: other.x, wy: other.y, wz: other.z, hh: half, margin: r, bound: half + r }));
  }
  const beside = island.active.filter((o) => o !== rec && !o.removed && o.vessel.parts.length > 0 && near(o.vessel, own));
  if (beside.length === 0) return out;
  const along = new Set(ridersOf(island, rec, p, moves).map((r) => r.rec));
  const m = mat3.fromQuat(quat.conj(own.q));
  for (const o of beside) {
    if (along.has(o)) continue;
    const R = mat3.mul(m, mat3.fromQuat(o.vessel.q));
    const t = inAxes(own, o.vessel, v3.zero());
    for (const x of collidersOf(o.vessel).pieces) out.push(transformPiece(x, R, t.x, t.y, t.z, newPiece()));
  }
  return out;
}

/** What is in the way of a drive that is under way: 'stop' when it would be met at once, 'halt' while there is room to come to rest; null: nothing. */
function inTheWay(island: IslandImpl, rec: Rec, p: PartRuntime, d: DriveOf): 'halt' | 'stop' | null {
  const s = driveState(p, d);
  const { tick } = island;
  const moves = goesWith(p, d);
  const others = othersNear(island, rec, p, moves);
  if (others.length === 0) return null;
  const { joints } = p.def.form!;
  const groups = setOf(island, p).groups.flatMap((g) => (g.joint > 0 && moves(joints[g.joint - 1]!.id) ? [{ joint: joints[g.joint - 1]!.id, pieces: g.pieces }] : []));
  /** How deep each of the others is in the joint's solids at a tick, less than nothing when it is in them. */
  const depths = (at: number): number[] => {
    const channels = channelsOf(p, at);
    const solids = groups.flatMap(({ joint, pieces }) => {
      const pose = jointAt(p, { p: p.pos, q: p.rot }, joint, channels);
      const R = matrixOf(pose.q, new Float64Array(9));
      return pieces.map((x) => transformPiece(x, R, pose.p.x, pose.p.y, pose.p.z, newPiece()));
    });
    return others.map((o) => {
      let least = Infinity;
      for (const x of solids) if (Math.hypot(x.cx - o.cx, x.cy - o.cy, x.cz - o.cz) < x.bound + o.bound) least = Math.min(least, pieceDistance(x, o, closest));
      return least;
    });
  };
  const now = depths(tick);
  const meets = (at: number): boolean => depths(at).some((x, i) => x < -DEEP && x < now[i]! - DEEPER);
  if (meets(tick + AHEAD)) return 'stop';
  if (s.next !== null) return null;
  // As far as it runs on when it is stopped now, and what it covers until it is asked again.
  const [rests, up] = [restsAt(d, s, tick), s.to > s.from];
  for (let n = 2; ; n++) {
    const at = driveAt(d, s, tick + (n - 1) * AHEAD);
    if (at.done || (up ? at.q >= rests : at.q <= rests)) return null;
    if (meets(tick + n * AHEAD)) return 'halt';
  }
}

/** The drives that stop for whoever is in their way are looked at once a control tick. What comes of it is told as an input, which a replay applies. */
export function watchJoints(island: IslandImpl): void {
  if (island.mode !== 'authoritative' || island.replays) return;
  const { tick } = island;
  for (const rec of island.active) {
    if (rec.removed || rec.vessel.parts.length === 0) continue;
    for (const { part, of: d, state } of structureOf(rec.vessel).fitted.drive) {
      if (d.def.stop === undefined || !goes(d, state, tick)) continue;
      const met = inTheWay(island, rec, rec.vessel.parts[part]!, d);
      if (met === null) continue;
      const deed: JointInput = { kind: 'joint', tick, accountId: '', seq: 0, key: nameOfPart(rec.vessel, part), joint: d.def.joint, to: aimOf(d, state), met };
      if (moveJoint(island, rec, deed) === null) (island.report.deeds ??= []).push(deed);
    }
  }
}

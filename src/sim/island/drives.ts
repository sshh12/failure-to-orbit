/**
 * WHAT A DRIVE TAKES ALONG AND WHAT STOPS IT. The joint itself goes by its law (../modules/drive.ts); here is who stands on it, what
 * hangs from it, whether that is too heavy where the craft is now, and whether somebody is in its way. The server's alone to judge:
 * a replica is told what came of it, a `joint` input and how those who ride are held.
 *
 * All of it is looked at in the axes of the craft the joint is of, and at one instant.
 */
import type { FrameRef, FrameState, Pose } from '@/core/contracts/frames';
import type { DriveModuleState } from '@/core/contracts/machines';
import { mat3 } from '@/core/math/mat';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { TICKS_PER_SECOND } from '../clock';
import { channelsOf, moduleFeet } from '../modules';
import { aimOf, driveAt, drivenChannels, driveFor, type DriveOf, drivesOf, driveState, goes, held, jointAtMark, restsAt, sendOn, underWay } from '../modules/drive';
import { soleOf } from '../modules/pad';
import { makersFor } from '../settlement/makers';
import { matrixOf } from '../support/set';
import type { SupportSet } from '../support/types';
import { placeSet, type Stand, StepSupport } from '../support/world';
import { type PartRuntime, partMass, structureOf, type Vessel } from '../vessel';
import { loadsOn, massOf } from '../vessel/branch';
import { collidersOf, newRelPose, relPoseOf, walkPairs } from '../vessel/collide/colliders';
import { newClosest, newPiece, type Piece, pieceDistance, SEGMENT, transformPiece } from '../vessel/collide/convex';
import { findPart, nameOfPart } from '../vessel/ids';
import type { IslandInput } from './api';
import { sizeOf } from './boarding';
import { carryAll, footingOf, newHit, SOLE, tiedOn, UNDERFOOT } from './carriers';
import type { IslandImpl } from './island';
import { driveJoint, hangsFrom, jointAt, partMotion, waitsYet } from './joints';
import { type Rec, wake } from './members';
import { around } from './persons';
import { movesOver, wakeNow } from './rest';
import { nextControlTick } from './schedule';
import { SUPPORT_GAP, SUPPORT_LEAN } from './supports';

type JointInput = Extract<IslandInput, { kind: 'joint' }>;

/** Somebody is met by what is this far ahead of a joint, ticks. */
const AHEAD = 0.1 * TICKS_PER_SECOND;
/** One that was stopped is looked at again after this many ticks. */
const LOOKS = 2 * TICKS_PER_SECOND;
/** Two solids are in each other's way when they would be so deep in each other, m, and deeper than they are. */
const DEEP = 0.02;
const DEEPER = 1e-3;

const HOME: FrameState = { o: v3.zero(), r: quat.identity(), v: v3.zero(), w: v3.zero() };

type Moves = (joint: string | undefined) => boolean;
const known = new WeakMap<DriveOf, Moves>();
/** Whether a joint goes with a drive: one that its channel moves, or that hangs from one. */
function goesWith(p: PartRuntime, d: DriveOf): Moves {
  let moves = known.get(d);
  if (moves === undefined) {
    const { joints } = p.def.form!;
    const own = joints.filter((j) => j.channel === d.hung.channel);
    const all = new Set(joints.flatMap((x) => (own.some((j) => hangsFrom(p, x.id, j.id)) ? [x.id] : [])));
    known.set(d, (moves = (joint) => joint !== undefined && all.has(joint)));
  }
  return moves;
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

type Joint = Extract<FrameRef, { kind: 'part' }>;
type Load = ReturnType<typeof loadsOn>[number];

/** Who stands on a joint, on what hangs from it, or lies on who does. `points`: where, in their own axes; `whole`: with all they stand on; `tied`: they are held on it already. */
interface Rider {
  rec: Rec;
  frame: Joint;
  points: Vec3[];
  whole: boolean;
  tied: boolean;
}

/** The joint that takes along what is on `frame`: a joint that goes with the drive, or a part of what hangs from one; null: neither. */
function jointUnder(own: Vessel, part: number, moves: Moves, loads: readonly Load[]): (frame: FrameRef) => Joint | null {
  const { craft, part: name } = nameOfPart(own, part);
  return (frame) => {
    if (frame.kind !== 'part') return null;
    if (frame.craft === craft && frame.part === name) return moves(frame.joint) ? frame : null;
    if (loads.length === 0) return null;
    const i = findPart(own, frame);
    const load = i < 0 ? undefined : loads.find((l) => l.parts.includes(i));
    return load === undefined ? null : { kind: 'part', craft, part: name, joint: load.on };
  };
}

const pose = newRelPose();
/** The parts of a vessel that another lies on with its hull. */
function partsUnder(own: Vessel, v: Vessel): Set<number> {
  const out = new Set<number>();
  const set = collidersOf(own);
  const up = quat.rotateInv(own.q, v3.normalize(v.r));
  const m = mat3.fromQuat(own.q);
  relPoseOf(m, mat3.fromQuat(v.q), v.r.x - own.r.x, v.r.y - own.r.y, v.r.z - own.r.z, pose);
  walkPairs(set, collidersOf(v), pose, SUPPORT_GAP, (h) => {
    if (h.nx * up.x + h.ny * up.y + h.nz * up.z > SUPPORT_LEAN) out.add(set.pieces[h.pieceA]!.part);
    return SUPPORT_GAP;
  });
  return out;
}

function ridersOf(island: IslandImpl, rec: Rec, part: number, moves: Moves, loads: readonly Load[], among: readonly Rec[] = island.active): Rider[] {
  // (In free fall nobody stands on anything.)
  if (island.reference !== null) return [];
  const { vessel: own } = rec;
  const out: Rider[] = [];
  const others = among.filter((o) => o !== rec && !o.removed && o.vessel.parts.length > 0 && near(o.vessel, own));
  if (others.length === 0) return out;
  const under = jointUnder(own, part, moves, loads);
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
  for (const o of others) {
    const { vessel: v } = o;
    const on = v.hold === null ? null : under(v.hold.frame);
    if (on !== null) {
      out.push({ rec: o, frame: on, points: [], whole: true, tied: on === v.hold!.frame });
      continue;
    }
    const down = quat.rotateInv(own.q, v3.scale(v3.normalize(v.r), -1));
    const points: Vec3[] = [];
    let frame: Joint | null = null;
    let feet = 0;
    moduleFeet(structureOf(v), (foot) => {
      feet++;
      const hit = newHit();
      const from = inAxes(own, v, foot);
      if (!floors.cast({ probe: 'skid', from, dir: down, reach: foot.radius + UNDERFOOT, sub: 0, baseline: SOLE, self: -1 }, hit)) return;
      const joint = under(hit.frame);
      if (joint === null) return;
      frame ??= joint;
      points.push({ x: foot.x, y: foot.y, z: foot.z });
    });
    let whole = points.length === feet;
    if (frame === null && loads.length > 0) {
      const hung = [...partsUnder(own, v)].map((i) => under({ kind: 'part', ...nameOfPart(own, i) }));
      frame = hung.find((x) => x !== null) ?? null;
      whole = hung.every((x) => x !== null);
    }
    if (frame !== null) out.push({ rec: o, frame, points, whole, tied: false });
  }
  for (let more = out.length > 0; more; ) {
    more = false;
    for (const o of others) {
      if (o.vessel.hold?.kind !== 'asleep' || out.some((r) => r.rec === o)) continue;
      const { on, by } = island.supports.carriersOf(o);
      const low = out.find((r) => on.includes(r.rec));
      if (low === undefined || ![...on, ...by].every((x) => out.some((r) => r.rec === x))) continue;
      out.push({ rec: o, frame: low.frame, points: [], whole: true, tied: false });
      more = true;
    }
  }
  return out;
}

/** Why a drive does not move what is on it; null = it does. */
function tooMuch(island: IslandImpl, rec: Rec, part: number, d: DriveOf, moves: Moves, loads: readonly Load[], riders: readonly Rider[]): string | null {
  const { vessel: v } = rec;
  const p = v.parts[part]!;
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
function takesWeight(island: IslandImpl, rec: Rec, p: PartRuntime, d: DriveOf, moves: Moves): boolean {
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
  const { tick } = island;
  const f = around(island).find(input.key);
  if (rec === null || f?.rec !== rec) return 'No such part';
  const { part: p } = f;
  const d = driveFor(p, joint);
  if (d === null || !Number.isFinite(to)) return 'Nothing moves that';
  const moves = goesWith(p, d);
  const { vessel: v } = rec;
  let riders: Rider[] = [];
  if (island.mode === 'authoritative' && (met === undefined || met === 'go')) {
    const part = v.parts.indexOf(p);
    const loads = loadsOn(v, part, moves);
    riders = ridersOf(island, rec, part, moves, loads);
    // (One that waited was judged as it was let go on: `watchJoints`.)
    const wrong = met === undefined ? tooMuch(island, rec, part, d, moves, loads, riders) : null;
    if (wrong !== null) return wrong;
  }
  const s = driveState(p, d);
  const next = { ...s };
  driveJoint(v, p, d, next, to, tick, met);
  // (What is on one that stands still, whatever it waits for, lies on something that rests.)
  const off = underWay(d, next, tick);
  const loose = off ? riders.filter((r) => !r.tied && r.rec.vessel.hold?.kind === 'asleep') : [];
  for (const { rec: r, frame, points } of loose) {
    const at = partMotion(p, frame.joint, tick, 1);
    movesOver(island, r, tiedOn(island, r.vessel, frame, { o: v3.add(v.r, quat.rotate(v.q, at.p)), r: quat.normalize(quat.mul(v.q, at.q)) }, points));
  }
  // (They are where a page that is told of it puts them, which hears of the joint next.)
  if (loose.length > 0) carryAll(island);
  Object.assign(s, next);
  // (What is followed of a replica's copy moves with it: the replica applies this too.)
  const twin = island.shadows.get(rec)?.rec.vessel;
  const its = twin?.parts[findPart(twin, input.key)];
  if (its !== undefined) driveJoint(twin!, its, d, driveState(its, d), to, tick, met);
  wake(island, rec);
  if (off && v.hold?.kind === 'asleep' && takesWeight(island, rec, p, d, moves)) wakeNow(island, rec);
  return null;
}

// --------------------------------------------------------------------------------------------------- what is in the way

const closest = newClosest();

/** Least x, y, z and greatest x, y, z, in the axes of a vessel. */
type Box = [number, number, number, number, number, number];
const meets = (b: Box, x: number, y: number, z: number, r: number): boolean =>
  x + r > b[0] && x - r < b[3] && y + r > b[1] && y - r < b[4] && z + r > b[2] && z - r < b[5];

/** The solids of a joint, in its axes. */
interface Solids {
  joint: string;
  pieces: readonly Piece[];
  bounds: Float64Array;
}

/** What the solids pass through that stand at each of these poses in turn. */
function boxAbout(solids: readonly Solids[], poses: readonly Pose[][]): Box {
  const out: Box = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (const at of poses) {
    solids.forEach(({ bounds: b }, i) => {
      const { p, q } = at[i]!;
      const R = matrixOf(q, new Float64Array(9));
      const c = [0, 1, 2].map((k) => (b[k]! + b[k + 3]!) / 2);
      const h = [0, 1, 2].map((k) => (b[k + 3]! - b[k]!) / 2);
      [p.x, p.y, p.z].forEach((o, k) => {
        const row = [R[3 * k]!, R[3 * k + 1]!, R[3 * k + 2]!];
        const middle = o + row[0]! * c[0]! + row[1]! * c[1]! + row[2]! * c[2]!;
        const half = Math.abs(row[0]!) * h[0]! + Math.abs(row[1]!) * h[1]! + Math.abs(row[2]!) * h[2]!;
        out[k] = Math.min(out[k]!, middle - half);
        out[k + 3] = Math.max(out[k + 3]!, middle + half);
      });
    });
  }
  return out;
}

/** Everybody and everything in a box that does not go with a drive, as solids in the axes of its vessel. `riders`: who does, where that is known. */
function othersIn(island: IslandImpl, rec: Rec, part: number, moves: Moves, box: Box, riders: readonly Rider[] | null): Piece[] {
  const { vessel: own } = rec;
  const out: Piece[] = [];
  const loads = loadsOn(own, part, moves);
  const under = jointUnder(own, part, moves, loads);
  const along = new Set(riders?.map((r) => r.rec));
  const loose: Rec[] = [];
  const beside: { o: Rec; t: Vec3 }[] = [];
  for (const o of island.active) {
    if (o === rec || o.removed || o.vessel.parts.length === 0 || along.has(o)) continue;
    const { hold } = o.vessel;
    if (hold !== null && under(hold.frame) !== null) {
      along.add(o);
      continue;
    }
    const t = inAxes(own, o.vessel, v3.zero());
    if (!meets(box, t.x, t.y, t.z, collidersOf(o.vessel).radius)) continue;
    beside.push({ o, t });
    // (Whoever sleeps on it was tied to it when it set out.)
    if (hold === null && riders === null) loose.push(o);
  }
  if (loose.length > 0) for (const r of ridersOf(island, rec, part, moves, loads, loose)) along.add(r.rec);
  const m = mat3.fromQuat(quat.conj(own.q));
  for (const { o, t } of beside) {
    if (along.has(o)) continue;
    const R = mat3.mul(m, mat3.fromQuat(o.vessel.q));
    for (const x of collidersOf(o.vessel).pieces) {
      const c = mat3.mulVec(R, { x: x.cx, y: x.cy, z: x.cz });
      if (meets(box, t.x + c.x, t.y + c.y, t.z + c.z, x.bound)) out.push(transformPiece(x, R, t.x, t.y, t.z, newPiece()));
    }
  }
  const rules = island.deps.rules.person;
  if (rules === undefined || island.persons.length === 0) return out;
  const at = around(island);
  for (const { person: s } of island.persons) {
    if (s.mode === 'station' || s.mode === 'path') continue;
    const { frame } = s;
    if (under(frame) !== null || (frame.kind === 'part' && along.has(at.find(frame)?.rec as Rec))) continue;
    const f = at.now(frame);
    if (f === null) continue;
    const feet = quat.rotateInv(own.q, v3.sub(v3.add(f.o, quat.rotate(f.r, s.p)), own.r));
    if (!meets(box, feet.x, feet.y, feet.z, rules.size.h)) continue;
    const { r, h, step } = sizeOf(s, at, rules);
    const up = quat.rotateInv(own.q, quat.rotate(f.r, s.up));
    const half = Math.max(0, (h - step - 2 * r) / 2);
    const c = v3.addScaled(feet, up, step + r + half);
    const side = v3.anyOrthogonal(up);
    const other = v3.cross(up, side);
    out.push(Object.assign(newPiece(), { kind: SEGMENT, cx: c.x, cy: c.y, cz: c.z, ax: up.x, ay: up.y, az: up.z, ux: side.x, uy: side.y, uz: side.z, wx: other.x, wy: other.y, wz: other.z, hh: half, margin: r, bound: half + r }));
  }
  return out;
}

/** The first of some ticks to come at which a drive that does as `s` says would meet somebody; -1: at none. */
function meetsAt(island: IslandImpl, rec: Rec, part: number, d: DriveOf, s: DriveModuleState, ticks: readonly number[], riders: readonly Rider[] | null): number {
  if (island.active.length < 2 && island.persons.length === 0) return -1;
  const p = rec.vessel.parts[part]!;
  const moves = goesWith(p, d);
  const { joints } = p.def.form!;
  const solids = setOf(island, p).groups.flatMap((g): Solids[] => {
    const joint = joints[g.joint - 1]?.id;
    return joint !== undefined && moves(joint) && g.pieces.length > 0 ? [{ joint, pieces: g.pieces, bounds: g.tree.bounds }] : [];
  });
  if (solids.length === 0) return -1;
  const own = { p: p.pos, q: p.rot };
  const mine = drivesOf(p.def).indexOf(d);
  const poses = [island.tick, ...ticks].map((at) => {
    const channels = drivenChannels(p, at);
    channels.values[mine] = driveAt(d, s, at).q;
    return solids.map(({ joint }) => jointAt(p, own, joint, channels));
  });
  const others = othersIn(island, rec, part, moves, boxAbout(solids, poses), riders);
  if (others.length === 0) return -1;
  /** How deep each of the others is in the joint's solids at a pose, less than nothing when it is in them. */
  const depths = (at: readonly Pose[]): number[] => {
    const there = solids.flatMap(({ pieces }, i) => {
      const { p: o, q } = at[i]!;
      const R = matrixOf(q, new Float64Array(9));
      return pieces.map((x) => transformPiece(x, R, o.x, o.y, o.z, newPiece()));
    });
    return others.map((o) => {
      let least = Infinity;
      for (const x of there) if (Math.hypot(x.cx - o.cx, x.cy - o.cy, x.cz - o.cz) < x.bound + o.bound) least = Math.min(least, pieceDistance(x, o, closest));
      return least;
    });
  };
  const now = depths(poses[0]!);
  return poses.slice(1).findIndex((at) => depths(at).some((x, i) => x < -DEEP && x < now[i]! - DEEPER));
}

/** What is in the way of a drive that is under way: 'stop' when it would be met at once, 'halt' while there is room to come to rest; null: nothing. */
function inTheWay(island: IslandImpl, rec: Rec, part: number, d: DriveOf, s: DriveModuleState): 'halt' | 'stop' | null {
  const { tick } = island;
  const ticks = [tick + AHEAD];
  // As far as it runs on when it is stopped now, and what it covers until it is asked again.
  if (s.next === null) {
    const [rests, up] = [restsAt(d, s, tick), s.to > s.from];
    for (let at = driveAt(d, s, tick + AHEAD); !at.done && (up ? at.q < rests : at.q > rests); at = driveAt(d, s, ticks[ticks.length - 1]!)) ticks.push(tick + (ticks.length + 1) * AHEAD);
  }
  const first = meetsAt(island, rec, part, d, s, ticks, null);
  return first < 0 ? null : first === 0 ? 'stop' : 'halt';
}

/** Whether a drive that stands and is to go on may set out: what is on it now is not too much, and the way is free for as long as it would stand if it were stopped again. */
function mayGoOn(island: IslandImpl, rec: Rec, part: number, d: DriveOf, s: DriveModuleState): boolean {
  const { tick } = island;
  const moves = goesWith(rec.vessel.parts[part]!, d);
  const loads = loadsOn(rec.vessel, part, moves);
  const riders = ridersOf(island, rec, part, moves, loads);
  if (tooMuch(island, rec, part, d, moves, loads, riders) !== null) return false;
  if (d.def.stop === undefined) return true;
  const gone = { ...s };
  sendOn(d, gone, tick);
  const ticks = [tick + AHEAD];
  while (ticks.length * AHEAD < LOOKS && !driveAt(d, gone, ticks[ticks.length - 1]!).done) ticks.push(tick + (ticks.length + 1) * AHEAD);
  return meetsAt(island, rec, part, d, gone, ticks, riders) < 0;
}

/** When a drive that was stopped was last looked at. (Forgotten with it: then it is looked at once more.) */
const looked = new WeakMap<DriveModuleState, number>();

/** What becomes of a drive at a control tick: it is stopped, it goes on, or (null) neither. */
function whatOf(island: IslandImpl, rec: Rec, part: number, d: DriveOf, s: DriveModuleState): JointInput['met'] | null {
  const { tick } = island;
  if (goes(d, s, tick)) return d.def.stop === undefined ? null : inTheWay(island, rec, part, d, s);
  if (!held(d, s, tick)) return null;
  if (s.blocked) {
    if (tick - Math.max(s.since, looked.get(s) ?? -Infinity) < LOOKS) return null;
    looked.set(s, tick);
  }
  if (waitsYet(rec.vessel, rec.vessel.parts[part]!, d, tick) !== null) return null;
  return mayGoOn(island, rec, part, d, s) ? 'go' : s.blocked ? null : 'stop';
}

/**
 * Once a control tick: a drive under way that stops for whoever is in its way is stopped, and one that waits, or was stopped, goes on when
 * it can. What comes of it is told as an input, which a replay applies. One that stands costs its island no step: it is looked at when that is.
 */
export function watchJoints(island: IslandImpl): void {
  if (island.mode !== 'authoritative' || island.replays) return;
  const { tick } = island;
  for (const rec of island.active) {
    if (rec.removed || rec.vessel.parts.length === 0) continue;
    for (const { part, of: d, state } of structureOf(rec.vessel).fitted.drive) {
      const met = whatOf(island, rec, part, d, state);
      if (met === null) continue;
      const deed: JointInput = { kind: 'joint', tick, accountId: '', seq: 0, key: nameOfPart(rec.vessel, part), joint: d.def.joint, to: aimOf(d, state), met };
      if (moveJoint(island, rec, deed) === null) (island.report.deeds ??= []).push(deed);
    }
  }
}

/** The tick an island on rails must land at to look again who is in the way of a drive under way, and whose that is. Null: none is. */
export function nextLook(island: IslandImpl): { tick: number; vesselId: string } | null {
  for (const { removed, vessel: v } of island.active) {
    if (removed || v.parts.length === 0) continue;
    if (structureOf(v).fitted.drive.some(({ of: d, state }) => d.def.stop !== undefined && underWay(d, state, island.tick))) return { tick: nextControlTick(island.tick), vesselId: v.id };
  }
  return null;
}

/**
 * A LOAD GOES WHERE ITS LATCH GOES. What a latch holds is part of the vessel; when the latch hangs from a powered joint all of it, with
 * whatever is docked to it, is carried along: a branch of the vessel, one body that keeps its shape.
 *
 * WHERE A BRANCH IS FOLLOWS FROM WHAT THE VESSEL KEEPS AND THE TICK, never from where it was a moment ago: a page that comes in half
 * way has it to the bit. For that the place in the latch, and that of each part beside the one that is held, are whole steps of a fine
 * grid, so that measuring them again gives the same.
 */
import type { Pose } from '@/core/contracts/frames';
import type { LatchModuleState } from '@/core/contracts/machines';
import { jointPose } from '@/core/form/pose';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { drivenChannels, drivesOf, driveState, goes, jointAtMark } from '../modules/drive';
import { findPartByKey, findPartOfLineage, partKeyOf } from './ids';
import { partMass } from './massProps';
import type { Structure } from './structure';
import type { PartRuntime, Vessel } from './types';

/** Steps to a metre, and to the whole of a turn's numbers. */
const GRID = 2 ** 30;

const step = (x: number): number => Math.round(x * GRID) / GRID + 0;
const steps = (p: Vec3): Vec3 => ({ x: step(p.x), y: step(p.y), z: step(p.z) });

/** A turn of whole steps: three of its numbers are, and the one that follows from them is never a small one. */
function turnSteps(q: Quat): Quat {
  const n = [q.x, q.y, q.z, q.w];
  const k = n.findIndex((x) => Math.abs(x) > 0.4);
  const s = n.map((x, i) => (i === k ? 0 : step(x * Math.sign(n[k]!))));
  s[k] = Math.sqrt(Math.max(0, 1 - s.reduce((sum, x) => sum + x * x, 0)));
  return { x: s[0]!, y: s[1]!, z: s[2]!, w: s[3]! };
}

const within = (at: Pose, x: Pose): Pose => ({ p: quat.rotateInv(at.q, v3.sub(x.p, at.p)), q: quat.normalize(quat.mul(quat.conj(at.q), x.q)) });
const placed = (at: Pose, x: Pose): Pose => ({ p: v3.add(at.p, quat.rotate(at.q, x.p)), q: quat.normalize(quat.mul(at.q, x.q)) });
const settled = ({ p, q }: Pose): Pose => ({ p: steps(p), q: turnSteps(q) });
const poseOf = (p: PartRuntime): Pose => ({ p: p.pos, q: p.rot });

/** Where a joint of a part, or the part itself, is at a tick, in the axes of the vessel. */
function jointIn(p: PartRuntime, joint: string | undefined, tick: number): Pose {
  if (joint === undefined || !p.def.form) return poseOf(p);
  return placed(poseOf(p), jointPose(p.def.form, joint, drivenChannels(p, tick), { p: v3.zero(), q: quat.identity() }));
}

/** The joint a latch rides on; undefined: its part itself. */
export const jointOfLatch = (p: PartRuntime, m: number): string | undefined => {
  const def = p.def.modules[m];
  return def?.type === 'latch' ? jointAtMark(p.def.form, def) : undefined;
};

/** Where in the axes of a latch's joint a part stands, as the latch keeps it when it closes on it. */
function heldAt(v: Vessel, holder: number, m: number, part: number, tick: number): number[] {
  const p = v.parts[holder]!;
  const { p: at, q } = settled(within(jointIn(p, jointOfLatch(p, m), tick), poseOf(v.parts[part]!)));
  return [at.x, at.y, at.z, q.x, q.y, q.z, q.w];
}

const heldPose = ({ held: h }: LatchModuleState): Pose => ({ p: { x: h[0]!, y: h[1]!, z: h[2]! }, q: { x: h[3]!, y: h[4]!, z: h[5]!, w: h[6]! } });

/** Where a closed latch has the part it holds at a tick. */
const loadPose = (p: PartRuntime, m: number, tick: number): Pose => placed(jointIn(p, jointOfLatch(p, m), tick), heldPose(p.modules[m] as LatchModuleState));

const linkTo = (v: Vessel, holder: number, part: number): number => (part < 0 ? -1 : v.links.findIndex((l) => l.join === 'latch' && l.a === holder && l.b === part));

/** The link by which latch `m` of part `holder` holds its load; -1: it holds none. */
export function linkOfLatch(v: Vessel, holder: number, m: number): number {
  const s = v.parts[holder]!.modules[m] as LatchModuleState | undefined;
  return s?.closed !== true || s.load === null ? -1 : linkTo(v, holder, findPartByKey(v, s.load));
}

/** A latch closes on a part that it is linked to, where that stands. */
export function closeLatch(v: Vessel, holder: number, m: number, part: number, tick: number): void {
  const s = v.parts[holder]!.modules[m] as LatchModuleState;
  s.closed = true;
  s.load = partKeyOf(v, part);
  s.held = heldAt(v, holder, m, part, tick);
}

/** The parts of a vessel have changed: a latch whose load is gone is open, and one whose load is of another craft now knows it by its new name. */
export function settleLatches(v: Vessel): void {
  v.parts.forEach((p, i) => {
    for (const s of p.modules) {
      if (s.type !== 'latch' || !s.closed) continue;
      const load = s.load ?? '';
      let part = findPartByKey(v, load);
      if (part < 0) part = findPartOfLineage(v, load.slice(0, load.indexOf('/')), load.slice(load.indexOf('/') + 1));
      s.closed = linkTo(v, i, part) >= 0;
      s.load = s.closed ? partKeyOf(v, part) : null;
    }
  });
}

/** The parts that go with the held side of a link; null: they hang from the rest of the vessel by more than it, or are its root. */
export function branchOf(v: Vessel, link: number): number[] | null {
  const { a, b } = v.links[link]!;
  const near: number[][] = v.parts.map(() => []);
  const join = (x: number, y: number): void => void (near[x]!.push(y), near[y]!.push(x));
  v.parts.forEach((p, i) => p.parent >= 0 && join(i, p.parent));
  v.links.forEach((l, i) => i !== link && join(l.a, l.b));
  const seen = new Set([b]);
  for (const x of seen) for (const y of near[x]!) seen.add(y);
  return seen.has(a) || seen.has(0) ? null : [...seen].sort((x, y) => x - y);
}

/** The parts that a latch closing on one of them takes: all it is one craft with, and what that carries. What holds it itself, by another latch, is no part of it. */
export function loadWith(v: Vessel, part: number): number[] {
  const seen = new Set([part]);
  for (const x of seen) {
    const { parent } = v.parts[x]!;
    if (parent >= 0) seen.add(parent);
    v.parts.forEach((p, i) => p.parent === x && seen.add(i));
    for (const l of v.links) {
      if (l.a === x) seen.add(l.b);
      else if (l.b === x && l.join !== 'latch') seen.add(l.a);
    }
  }
  return [...seen];
}

/** What hangs from the joints that go with one drive of a part: the branches its latches hold, the joint each hangs from, and whether it is free to go. */
export function loadsOn(v: Vessel, part: number, moves: (joint: string) => boolean): { parts: number[]; on: string; free: boolean }[] {
  const p = v.parts[part]!;
  const at = p.def.modules.flatMap((d, m) => {
    const link = d.type === 'latch' ? linkOfLatch(v, part, m) : -1;
    return link < 0 ? [] : [{ link, on: jointOfLatch(p, m) }];
  });
  const goes = (on: string | undefined): on is string => on !== undefined && moves(on);
  const links = new Map(at.flatMap(({ link, on }) => (goes(on) ? [[link, on] as const] : [])));
  return [...links].map(([link, on]) => {
    const parts = branchOf(v, link);
    return { parts: parts ?? [v.links[link]!.b], on, free: parts !== null && at.every((x) => x.link !== link || goes(x.on)) };
  });
}

export const massOf = (v: Vessel, parts: readonly number[]): number => parts.reduce((sum, i) => sum + partMass(v.parts[i]!), 0);

const same = (a: Pose, b: Pose): boolean => a.p.x === b.p.x && a.p.y === b.p.y && a.p.z === b.p.z && a.q.x === b.q.x && a.q.y === b.q.y && a.q.z === b.q.z && a.q.w === b.q.w;

/** Put a branch where its latch has it. False: it is there. */
function put(v: Vessel, holder: number, m: number, link: number, tick: number): boolean {
  const { b } = v.links[link]!;
  const held = v.parts[b]!;
  const to = loadPose(v.parts[holder]!, m, tick);
  if (same(to, poseOf(held))) return false;
  const parts = branchOf(v, link);
  if (parts === null) return false;
  const from = poseOf(held);
  for (const i of parts) {
    const p = v.parts[i]!;
    const at = i === b ? to : placed(to, settled(within(from, poseOf(p))));
    p.pos = at.p;
    p.rot = at.q;
  }
  return true;
}

/** A latch has just closed on a load that is free to go: everything of it stands on the grid of its latch from now on. */
export function takeHold(v: Vessel, holder: number, m: number, link: number, tick: number): void {
  if (put(v, holder, m, link, tick)) v.struct = null;
}

/** The vessels some load of which was under way when it was last put. */
const carrying = new WeakSet<Vessel>();
/** A load of a vessel is on its way with the joint it hangs from: where it stands in the vessel is no news until it has arrived. */
export const loadUnderWay = (v: Vessel): boolean => carrying.has(v);

/**
 * The loads of a vessel are put where their latches are at a tick. A vessel that is held meets nothing by its own points, so its
 * structure stays and says that something in it has moved (`Structure.moved`); it is made again when the load has arrived.
 */
export function moveBranches(v: Vessel, st: Structure, tick: number): void {
  const { latch: list } = st.fitted;
  carrying.delete(v);
  if (list.length === 0) return;
  // (What hangs from a load goes after it.)
  const at = list.flatMap((l) => (l.state.closed ? [{ ...l, link: linkOfLatch(v, l.part, l.mod) }] : [])).filter((l) => l.link >= 0);
  if (at.length > 1) at.sort((x, y) => (branchOf(v, y.link)?.length ?? 0) - (branchOf(v, x.link)?.length ?? 0));
  const done = new Set<number>();
  let moved = false;
  let under = false;
  for (const { part, mod, link } of at) {
    if (done.has(link)) continue;
    done.add(link);
    if (put(v, part, mod, link, tick)) moved = true;
    under ||= drivesOf(v.parts[part]!.def).some((d) => goes(d, driveState(v.parts[part]!, d), tick));
  }
  if (under) carrying.add(v);
  if (!moved) return;
  if (under && v.hold !== null) st.moved++;
  else v.struct = null;
}

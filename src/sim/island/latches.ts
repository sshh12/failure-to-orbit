/**
 * A LATCH CLOSES ON A LOAD AND LETS IT GO. A load that is held is part of the vessel that holds it, and goes where the latch goes
 * (../vessel/branch.ts). It may be handed from one latch to another: the second closes while the first still holds, so at no instant
 * is it nobody's. What the last one lets go of rests on where it stands, or falls.
 *
 * Whether a load is where the latch can take it is the server's to judge; every holder of the island then does the same by itself.
 */
import type { PartKey } from '@/core/contracts/ids';
import type { LatchModuleDef, LatchModuleState } from '@/core/contracts/machines';
import { facesFit, facesOf } from '@/core/defs/sockets';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { bears } from './supports';
import { computeMassProps, structureOf, type Vessel } from '../vessel';
import { closeLatch, jointOfLatch, linkOfLatch, loadWith, massOf, takeHold } from '../vessel/branch';
import { addLink, dockMerge, undock } from '../vessel/dock';
import { findPart, nameOfPart, partKeyOf, samePart } from '../vessel/ids';
import type { StepContext } from '../vessel/types';
import type { IslandInput } from './api';
import { standsAlone } from './carriers';
import { absorbed, divided } from './divisions';
import type { IslandImpl } from './island';
import { jointStirs, partMotion } from './joints';
import { afterStructureChange, fresh, type Rec } from './members';
import { settlePumps } from './pumps';
import { envAt } from './reference';
import { pushEvents } from './report';
import { wakeNow } from './rest';

type LatchInput = Extract<IslandInput, { kind: 'latch' }>;

interface Latch {
  rec: Rec;
  part: number;
  m: number;
  def: LatchModuleDef;
  state: LatchModuleState;
}

function latchOf(rec: Rec | null, key: PartKey, id: string): Latch | null {
  if (rec === null) return null;
  const part = findPart(rec.vessel, key);
  const p = rec.vessel.parts[part];
  const m = p?.def.modules.findIndex((x) => x.type === 'latch' && (x.id ?? x.at) === id) ?? -1;
  const [def, state] = [p?.def.modules[m], p?.modules[m]];
  return def?.type === 'latch' && state?.type === 'latch' ? { rec, part, m, def, state } : null;
}

/** A point that something is held at or by: where it is, which way it looks and how it moves, in the axes of the island. */
interface Spot {
  p: Vec3;
  out: Vec3 | null;
  v: Vec3;
}

const spotOf = (v: Vessel, p: Vec3, out: Vec3 | null, own = v3.zero()): Spot => ({
  p: v3.add(v.r, quat.rotate(v.q, p)),
  out: out && quat.rotate(v.q, out),
  v: v3.add(v.v, quat.rotate(v.q, v3.add(v3.cross(v.w, p), own))),
});

/** Where a latch takes hold. */
function mouthOf(island: IslandImpl, { rec: { vessel: v }, part, m, def }: Latch): Spot {
  const p = v.parts[part]!;
  const mark = p.def.form?.marks.find((x) => x.id === def.at);
  const at = partMotion(p, jointOfLatch(p, m), island.tick, 1);
  const x = quat.rotate(at.q, v3.fromTuple(mark?.at ?? [0, 0, 0]));
  const own = at.v === undefined ? v3.zero() : v3.add(at.v, v3.cross(quat.rotate(at.q, at.w!), x));
  return spotOf(v, v3.add(at.p, x), mark?.out === undefined ? null : v3.normalize(quat.rotate(at.q, v3.fromTuple(mark.out))), own);
}

/** By how much a face of a part is out of a latch's reach: the distance, and why it does not take it; null: it does. */
function short(mouth: Spot, def: LatchModuleDef, v: Vessel, part: number): { far: number; why: string | null } | null {
  const p = v.parts[part]!;
  let best: { far: number; why: string | null } | null = null;
  for (const face of facesOf(p.def)) {
    if (!facesFit({ cls: def.cls, mates: [] }, face)) continue;
    const at = spotOf(v, v3.add(p.pos, quat.rotate(p.rot, face.pos)), quat.rotate(p.rot, face.out));
    const far = v3.dist(at.p, mouth.p);
    if (best !== null && far >= best.far) continue;
    const why =
      far > def.reach.distance ? `It is ${far.toFixed(2)} m from the latch`
      : mouth.out !== null && v3.angle(mouth.out, v3.neg(at.out!)) > def.reach.angleDeg * DEG ? 'It is not in line with the latch'
      : v3.dist(at.v, mouth.v) > def.reach.speed ? 'It moves too fast'
      : null;
    best = { far, why };
  }
  return best;
}

/** What a latch would hold were it closed now; null: nothing within its reach. */
export function withinReach(island: IslandImpl, rec: Rec, key: PartKey, id: string): PartKey | null {
  const l = latchOf(rec, key, id);
  if (l === null || l.state.closed) return null;
  const mouth = mouthOf(island, l);
  let best: { far: number; key: PartKey } | null = null;
  for (const o of island.active) {
    if (o.removed) continue;
    fresh(island, o);
    if (v3.dist(o.vessel.r, mouth.p) > structureOf(o.vessel).boundingRadius + l.def.reach.distance) continue;
    o.vessel.parts.forEach((_, i) => {
      const s = o === rec && i === l.part ? null : short(mouth, l.def, o.vessel, i);
      if (s !== null && s.why === null && (best === null || s.far < best.far)) best = { far: s.far, key: nameOfPart(o.vessel, i) };
    });
  }
  return (best as { key: PartKey } | null)?.key ?? null;
}

const tonnes = (kg: number): string => `${(kg / 1000).toFixed(1)} t`;

function refused(island: IslandImpl, l: Latch, other: Rec, part: number): string | null {
  const s = short(mouthOf(island, l), l.def, other.vessel, part);
  if (s === null) return 'It does not fit';
  if (s.why !== null) return s.why;
  const { vessel: v } = other;
  const same = other === l.rec;
  if (!same && v.hold !== null && v.hold.kind !== 'asleep') return 'It is held fast';
  // (Another latch may hold it still, and lets go of it next.)
  const load = loadWith(v, part);
  if (same && load.includes(l.part)) return 'It is part of the same craft';
  const mass = massOf(v, load);
  return mass > l.def.load ? `Too heavy: ${tonnes(mass)}, and it holds ${tonnes(l.def.load)}` : null;
}

/** All the parts of a vessel are where they were, and one more link is among them, or one less: it is told whole. */
function relinked(island: IslandImpl, rec: Rec): void {
  afterStructureChange(island, rec);
  if (island.recordOps && island.mode === 'authoritative' && !island.outcomes.has(rec)) island.outcomes.set(rec, []);
}

function close(island: IslandImpl, l: Latch, other: Rec, part: number): void {
  const { rec, m } = l;
  const { vessel: v } = rec;
  let load = part;
  if (other === rec) addLink(v, l.part, part, 'latch');
  else {
    settlePumps(island, rec);
    settlePumps(island, other);
    computeMassProps(v);
    computeMassProps(other.vessel);
    const [idBefore, absorbedId, own, theirs] = [v.id, other.vessel.id, partKeyOf(v, l.part), partKeyOf(other.vessel, part)];
    // (Nobody flies from a load: whoever sits in it does not take a helm that stands free.)
    const { pilot } = rec;
    load += v.parts.length;
    dockMerge(v, other.vessel, l.part, part, island.tick, undefined, 'latch');
    absorbed(island, rec, other, idBefore, absorbedId);
    rec.pilot = pilot;
    pushEvents(island, [{ type: 'docked', ut: island.ut, vesselId: v.id, partId: own, otherPartId: theirs, absorbedVesselId: absorbedId }]);
  }
  closeLatch(v, l.part, m, load, island.tick);
  takeHold(v, l.part, m, linkOfLatch(v, l.part, m), island.tick);
  relinked(island, rec);
}

function open(island: IslandImpl, l: Latch): void {
  const { rec, part, m, state } = l;
  const { vessel: v } = rec;
  const link = linkOfLatch(v, part, m);
  // (Several latches of one part may hold one load: the last of them lets it go.)
  const shared = v.parts[part]!.def.modules.some((d, i) => i !== m && d.type === 'latch' && linkOfLatch(v, part, i) === link);
  state.closed = false;
  state.load = null;
  if (link < 0 || shared) return relinked(island, rec);
  // (Whoever sleeps on a load under way is tied to the joint that has it: they stay with the load.)
  const [p, joint] = [v.parts[part]!, jointOfLatch(v.parts[part]!, m)];
  const key = nameOfPart(v, part);
  const onIt = ({ vessel: { hold: h } }: Rec): boolean => h?.kind === 'asleep' && h.frame.kind === 'part' && samePart(key, h.frame) && h.frame.joint === joint;
  if (jointStirs(p, joint, island.tick)) for (const x of island.active) if (onIt(x)) wakeNow(island, x);
  settlePumps(island, rec);
  const ctx: StepContext = { ut: island.ut, env: envAt(island, rec, island.ut), instant: false, events: [], spawned: [] };
  const { helm, id } = v;
  const controlKey = helm.controlPart >= 0 && helm.controlPart < v.parts.length ? partKeyOf(v, helm.controlPart) : null;
  undock(v, link, 0, ctx);
  divided(island, rec, id, ctx.spawned, ctx.events, controlKey);
  pushEvents(island, ctx.events);
  if (ctx.spawned.length === 0) return relinked(island, rec);
  for (const x of island.active.slice()) {
    if (x !== rec && !ctx.spawned.includes(x.vessel)) continue;
    if (x.vessel.hold?.kind !== 'asleep') continue;
    const borne = island.active.some((o) => o !== x && !o.removed && o.vessel.hold !== null && bears(o.vessel, x.vessel) === 'weight');
    if (!borne && !standsAlone(island, x)) wakeNow(island, x);
  }
}

/** The `latch` input: a latch closes on a part, or (`load` null) lets go of what it holds. Null, or why not. */
export function workLatch(island: IslandImpl, rec: Rec | null, input: LatchInput): string | null {
  const l = latchOf(rec, input.key, input.latch);
  if (l === null) return 'No such latch';
  const { load } = input;
  if (load === null) {
    if (!l.state.closed) return 'It holds nothing';
    open(island, l);
    return null;
  }
  if (l.state.closed) return 'It holds something already';
  const other = island.recs.find((r) => findPart(r.vessel, load) >= 0);
  if (other === undefined) return 'There is nothing to hold';
  fresh(island, l.rec);
  fresh(island, other);
  const part = findPart(other.vessel, load);
  const why = island.mode === 'authoritative' ? refused(island, l, other, part) : null;
  if (why === null) close(island, l, other, part);
  return why;
}

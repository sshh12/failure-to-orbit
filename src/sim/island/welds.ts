/**
 * DEBRIS THAT BECOMES ONE BODY: which pieces may be welded, and the two rules that weld them (the vessel budget, the contact
 * pair budget).
 */
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { Vessel } from '../vessel';
import { cloneVessel } from '../vessel/assemble';
import { collidersOf } from '../vessel/collide/colliders';
import { weldDebris } from '../vessel/weld';
import { encodeVesselBlob } from './codec';
import { absorbed } from './divisions';
import { isDebris } from './far';
import type { IslandImpl } from './island';
import { reach } from './links';
import { byId, type Rec } from './members';
import { executeIslandOp } from './ops';
import { voidShadow } from './twins';

/** The owners of a vessel's craft as one key (sorted, each once; nobody = the empty key). */
export function ownersOf(v: Vessel): string {
  const ids = new Set<string>();
  for (const c of v.crafts) if (c.ownerId !== null) ids.add(c.ownerId);
  return [...ids].sort().join('\n');
}

export function weldable(island: IslandImpl, vesselId: string): boolean {
  const rec = island.byVesselId.get(vesselId);
  return rec !== undefined && mergeable(island, rec);
}

/**
 * The member may be welded into another, or take another (`Island.weldable` has the rule; a protected member does
 * neither): DEBRIS (`debris`) that is no admitted copy, or a copy THE DIRECTORY HAS COMMITTED (reservation 'committed':
 * a copy that is 'none' is a passive vessel's, whose parts are the directory's row).
 */
function mergeable(island: IslandImpl, rec: Rec): boolean {
  return debris(island, rec) && (rec.admittedFromHead === null || rec.reservation === 'committed');
}

/**
 * A PIECE OF DEBRIS as the outcomes judge one (the debris tolerances: `contactDue`, `contactTolerance`, the follow of a
 * piece that left a contact) and as the weld rule starts from: a piece nobody flies, sits in, attends, reserves or
 * protects. An unreserved copy ('none') and a committed one ('committed') are debris here alike.
 */
/** A PIECE OF DEBRIS by what it is (one craft that left another, nothing of it commands; free and whole), whoever attends or protects it: what the protection cap counts. */
export function pieceOfDebris(island: IslandImpl, rec: Rec): boolean {
  const v = rec.vessel;
  return v.hold === null && !v.destroyed && v.parts.length > 0 && v.crafts.length === 1 && v.crafts[0]!.parent !== null && isDebris(v);
}

export function debris(island: IslandImpl, rec: Rec): boolean {
  if (rec.removed || rec.attended || rec.pilot !== null || (rec.reservation !== 'none' && rec.reservation !== 'committed') || rec.protected) return false;
  const v = rec.vessel;
  if (v.hold !== null || v.destroyed || v.parts.length === 0 || v.crafts.length !== 1 || v.crafts[0]!.parent === null || !isDebris(v)) return false;
  for (const seat of island.seats.values()) if (seat.vesselId === v.id) return false;
  return true;
}

/**
 * FRAGMENT MERGING UNDER THE VESSEL BUDGET (`Island.weldable` has the rule; called at a control tick, above the
 * budget, on the states of that tick). Deterministic: the candidates in id order, the lightest first, the
 * nearest partner, ties by id. Each weld is made as a replica makes it, by the two operations it is sent: the
 * absorbed member is REMOVED and the other is REPLACED by the welded vessel in the vessel codec's bytes (so
 * the server holds what a replica that decodes those bytes holds, to the bit).
 */
export function mergeFragments(island: IslandImpl): void {
  let over = island.recs.length - island.deps.rules.docking.islandVesselBudget;
  const cand: Rec[] = [];
  for (const rec of island.active) if (mergeable(island, rec)) cand.push(rec);
  if (over <= 0 || cand.length < 2) return;
  const gone = new Set<Rec>();
  // Passes over the pieces that are left, lightest first, until the island is at its budget or a pass welds nothing
  // (a piece that took another in one pass is, as it is then, a piece of the next).
  for (let welded = true; welded && over > 0; ) {
    welded = false;
    const order = cand.filter((r) => !gone.has(r)).sort((a, b) => a.vessel.mp.mass - b.vessel.mp.mass || byId(a.vessel.id, b.vessel.id));
    for (const small of order) {
      if (over <= 0) break;
      if (gone.has(small) || small.vessel.mp.mass > island.tuning.fragmentMergeMass) continue;
      const reach = collidersOf(small.vessel).radius;
      let partner: Rec | null = null;
      let least = Infinity;
      for (const other of cand) {
        if (other === small || gone.has(other)) continue;
        const gap = v3.dist(small.vessel.r, other.vessel.r) - reach - collidersOf(other.vessel).radius;
        if (gap < least) {
          partner = other;
          least = gap;
        }
      }
      if (partner === null || least > island.tuning.fragmentMergeDistance) continue;
      // The heavier stays (equal mass: the lower id), as at a dock.
      const stays = partner.vessel.mp.mass > small.vessel.mp.mass || (partner.vessel.mp.mass === small.vessel.mp.mass && byId(partner.vessel.id, small.vessel.id) < 0) ? partner : small;
      const ends = stays === partner ? small : partner;
      weld(island, stays, ends, 'budget');
      gone.add(ends);
      over--;
      welded = true;
    }
  }
}

/**
 * THE COST BACKSTOP OF CONTACT (`Island.weldable` has the rule beside the vessel
 * budget's). What a wreck costs is its PAIRS IN CONTACT, not its members: 200 pieces 30 m apart are a step of a
 * millisecond, the same 200 in one pile forty. So, at a control tick, on the states of that tick: when the pass
 * solved more pairs of members in the step that ended here than the rules' `contactPairBudget`, pieces of debris
 * that TOUCH (the pass made a contact between the two in that step: at rest on each other, struck, sliding or
 * parting) are welded, one pair at a time, THE PAIR THAT IS SLOWEST AT ITS CONTACT FIRST (the speed of the two
 * pieces against each other at their deepest contact, as the tick's states have it: what a weld takes away; of
 * equal speeds the pair with the lighter piece, then the nearer pair, then by id), the lighter of the two into
 * the heavier (equal mass: the lower id stays), until the step's pairs, counted again with every weld (a weld
 * folds the absorbed piece's pairs into the staying one's), are no more than the budget or no pair that touches
 * may be welded. The vessel budget's limits of mass and distance do not apply: the two touch.
 *
 * MEMORYLESS: it reads the pass's record of the one step (`PairPass.solved`: made by the step from the state
 * before it, so an island decoded at any tick has the same) and the states of the tick. What may be welded is
 * `mergeable`, as under the vessel budget: never a piloted, attended or reserved member, a craft that was
 * launched as one, a member the host protects, a vessel held on the body, an admitted copy the directory has not
 * committed. The same weld (`weld`).
 */
export function weldTouching(island: IslandImpl): void {
  const budget = island.tuning.contactPairBudget;
  const solved = island.pass.solved(island.tick - 1);
  if (solved.length <= budget) return;
  // The step's pairs between members that are members still, the contact points as points of the frame (a weld
  // moves no part: a point stays the staying vessel's material point).
  interface Touch {
    a: Rec;
    b: Rec;
    /** The pass made a contact between the two; then the points of the deepest one. */
    touch: boolean;
    pa: Vec3;
    pb: Vec3;
  }
  let pairs: Touch[] = [];
  for (const p of solved) {
    const a = island.byVesselId.get(p.a);
    const b = island.byVesselId.get(p.b);
    if (!a || !b || a.removed || b.removed || a === b) continue;
    const pa = v3.add(a.vessel.r, quat.rotate(a.vessel.q, { x: p.pointA[0], y: p.pointA[1], z: p.pointA[2] }));
    const pb = v3.add(b.vessel.r, quat.rotate(b.vessel.q, { x: p.pointB[0], y: p.pointB[1], z: p.pointB[2] }));
    pairs.push({ a, b, touch: p.gap < Infinity, pa, pb });
  }
  /** The velocity of the material point of a vessel that stands at the frame's point `p`. */
  const velocityAt = (v: Vessel, p: Vec3): Vec3 => v3.add(v.v, quat.rotate(v.q, v3.cross(v.w, quat.rotateInv(v.q, v3.sub(p, v.r)))));
  while (pairs.length > budget) {
    let best: Touch | null = null;
    let bestSpeed = Infinity;
    let bestMass = Infinity;
    let bestGap = Infinity;
    for (const p of pairs) {
      if (!p.touch || !mergeable(island, p.a) || !mergeable(island, p.b)) continue;
      const va = p.a.vessel;
      const vb = p.b.vessel;
      const speed = v3.dist(velocityAt(vb, p.pb), velocityAt(va, p.pa));
      const mass = Math.min(va.mp.mass, vb.mp.mass);
      const gap = v3.dist(va.r, vb.r) - collidersOf(va).radius - collidersOf(vb).radius;
      // (The pairs are in the order the pass solved them, the island's pair order by id: of equals the first stays.)
      if (speed < bestSpeed || (speed === bestSpeed && (mass < bestMass || (mass === bestMass && gap < bestGap)))) {
        best = p;
        bestSpeed = speed;
        bestMass = mass;
        bestGap = gap;
      }
    }
    if (best === null) return;
    const { a, b } = best;
    const stays = a.vessel.mp.mass > b.vessel.mp.mass || (a.vessel.mp.mass === b.vessel.mp.mass && byId(a.vessel.id, b.vessel.id) < 0) ? a : b;
    const ends = stays === a ? b : a;
    weld(island, stays, ends, 'contact');
    // The pairs of the piece that ended are the staying one's: each pair of members once (of two that fold into
    // one, the one that touches; of two that touch, the first).
    const next: Touch[] = [];
    for (const p of pairs) {
      if (p.a === ends) p.a = stays;
      if (p.b === ends) p.b = stays;
      if (p.a === p.b) continue;
      const at = next.findIndex((x) => (x.a === p.a && x.b === p.b) || (x.a === p.b && x.b === p.a));
      if (at < 0) next.push(p);
      else if (p.touch && !next[at]!.touch) next[at] = p;
    }
    pairs = next;
  }
}

/** Weld the member `ends` into the member `stays`: the report's entry and event, and the two operations, executed here as on a replica. */
function weld(island: IslandImpl, stays: Rec, ends: Rec, rule: 'contact' | 'budget'): void {
  // On copies: the vessel that ends leaves the island as it was (its departure carries it), the one that stays
  // becomes what the blob decodes to.
  const welded = cloneVessel(stays.vessel);
  const absorbed = cloneVessel(ends.vessel);
  const mass = absorbed.mp.mass;
  const parts = absorbed.parts.length;
  const record = weldDebris(welded, absorbed);
  const bytes = encodeVesselBlob(island, welded);
  const endsId = ends.vessel.id;
  (island.report.merged ??= []).push({ vesselId: endsId, intoVesselId: stays.vessel.id, craftId: record.craftId, parent: record.parent, mass, parts, rule, renamed: record.renamed });
  island.report.events.push({ type: 'vesselRemoved', ut: island.ut, vesselId: endsId, reason: 'limit' });
  // (What a replica holds of either is no longer what the island follows: the welded vessel is told whole.)
  voidShadow(island, stays);
  voidShadow(island, ends);
  // (Reason 'removed': the object was not lost. Its `vesselRemoved` event is the one above, the server's.)
  executeIslandOp(island, { op: 'remove', slot: ends.slot, reason: 'removed' }, undefined);
  executeIslandOp(island, { op: 'replace', slot: stays.slot, vessel: { encoding: 'raw', rawLength: bytes.length, bytes } }, undefined);
}

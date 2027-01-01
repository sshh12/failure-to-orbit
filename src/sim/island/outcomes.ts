/**
 * WHAT A REPLICA IS TOLD OF A MEMBER: threshold outcomes, and the law of a contact's outcomes.
 */
import type { SimEvent } from '@/core/contracts/sim';
import { v3 } from '@/core/math/vec3';
import { atRest } from '../support/hold';
import { structureOf, type Vessel } from '../vessel';
import { eventPartId } from '../vessel/ids';
import { POSE_CORRECTION_MAX_ANGLE, POSE_CORRECTION_MAX_DISTANCE, POSE_CORRECTION_MAX_RATE, POSE_CORRECTION_MAX_SPEED, type ThresholdOutcome } from './api';
import { encodeMember, encodeStateOutcome } from './codec';
import type { IslandImpl } from './island';
import { reach } from './links';
import { fresh, type Rec } from './members';
import { checksumOfVessel } from './ops';
import { pushOp } from './report';
import type { PreStep } from './step';
import { following, type Shadow, shadowExact, shadowFrom, shadowKept, voidShadow } from './twins';
import { debris } from './welds';

/** The order of `ThresholdOutcome` (an operation lists them in it). */
export const OUTCOME_ORDER: readonly ThresholdOutcome[] = ['partDestroyed', 'jointBroken', 'crewLost', 'chuteFailed', 'touchdown', 'splash', 'splashed', 'asleep', 'awake'];

/**
 * THE THRESHOLDS TOLD AT THEIR TICK (`toldAtTick`): each a decision of the server about a member's own state that a
 * predicting island does not make - the sleep and the wake and THE FAMILY: a splashdown confirmed, a crew lost, a canopy failed; and a leg's collapse (`legCollapsed`: a
 * `jointBroken` of a leg). The step that decides one writes the member's `outcome` at its end, stamped with its tick. The other
 * kinds stay with the control tick: what they change of a member comes with their own operations at their tick (a part
 * destroyed, a joint broken: `destroy`, `split`), or nothing of its state (`touchdown`, `splash`: events).
 */
export const TOLD_AT_TICK: ReadonlySet<ThresholdOutcome> = new Set<ThresholdOutcome>(['splashed', 'crewLost', 'chuteFailed', 'asleep', 'awake']);

/** Whether a step's `jointBroken` events name a leg that collapsed (a part with legs, still the vessel's: failure.ts `collapseLegs`) - not a joint that divided the vessel. */
export function legCollapsed(events: readonly SimEvent[], v: Vessel): boolean {
  for (const e of events) {
    if (e.type !== 'jointBroken') continue;
    for (const p of v.parts) if (eventPartId(v, p) === e.partId && p.modules.some((m) => m.type === 'legs')) return true;
  }
  return false;
}

/** The threshold outcomes of one member's step (authoritative mode): from its events, and from what the step changed without an event. */
export function thresholdOutcomes(events: readonly SimEvent[], pre: PreStep, v: Vessel): ThresholdOutcome[] {
  const seen = new Set<ThresholdOutcome>();
  for (const e of events) {
    if (e.type === 'partDestroyed' || e.type === 'jointBroken' || e.type === 'crewLost' || e.type === 'chuteFailed' || e.type === 'touchdown' || e.type === 'splash') seen.add(e.type);
  }
  if (v.surface === 'splashed' && pre.surface !== 'splashed') seen.add('splashed');
  if (atRest(v.hold) && !atRest(pre.hold)) seen.add('asleep');
  if (atRest(pre.hold) && !atRest(v.hold)) seen.add('awake');
  return OUTCOME_ORDER.filter((o) => seen.has(o));
}

/**
 * ONE MEMBER'S `outcome` OPERATION, stamped with the island's tick (the step that made it is over, its upkeep included): the
 * state-only form where it is exact, else the member whole; and what the island goes on following of it. Written for every
 * member with a threshold outcome at a control tick, and at once for one whose step decided what is told at its tick
 * (`toldAtTick`: a sleep, a wake and the family).
 */
export function writeOutcome(island: IslandImpl, rec: Rec, outcomes: ThresholdOutcome[], touched: Set<Rec> | null, follow: boolean): void {
  // (A member in the Armed tier is not stepped: what is written of it is its state at this tick, `fresh`.)
  fresh(island, rec);
  const inTouch = touched !== null && touched.has(rec);
  // (Followed on: a member still in contact; and, where the island follows the break-ups, one under the threshold watch.)
  const s = island.shadows.get(rec);
  const until = follow && outcomes.length > 0 ? island.tick + island.followTicks : (s?.until ?? 0);
  const keep = rec.vessel.hold === null && (inTouch || (follow && ((rec.thresholdWatch && rec.mode === 'integrated') || until > island.tick)));
  // THE STATE-ONLY FORM where it is exact (`compactOutcomes`, `StateOp`): a shadow that is what a replica holds,
  // and the shadow with the stated leaves IS the member in the vessel codec's bytes. A threshold kind is told
  // so only where the island follows what a replica made of the operations that came with it (`followOps`).
  const state = island.compactOutcomes && (outcomes.length === 0 || follow) && s !== undefined && s.ok && rec.vessel.hold === null && shadowKept(island, rec, s) ? encodeStateOutcome(island, rec, s.rec.vessel) : null;
  if (state !== null) {
    pushOp(island, { tick: island.tick, vesselId: rec.vessel.id, body: { op: 'outcome', slot: rec.slot, outcomes, member: state }, checksum: checksumOfVessel(rec.vessel) });
    // (The shadow has taken the same leaves: it is the member, and goes on as what the replica holds.)
    if (!keep) island.shadows.delete(rec);
    else {
      s!.touch = inTouch;
      s!.until = until;
      s!.moved = false;
    }
    return;
  }
  const member = encodeMember(island, rec);
  pushOp(island, { tick: island.tick, vesselId: rec.vessel.id, body: { op: 'outcome', slot: rec.slot, outcomes, member }, checksum: checksumOfVessel(rec.vessel) });
  // What the replica holds of this member from here: the blob. One still in contact is followed from it.
  if (keep) {
    const next = shadowFrom(island, rec, member);
    next.touch = inTouch;
    next.until = until;
  } else island.shadows.delete(rec);
}

/**
 * THE LAW OF A CONTACT'S OUTCOMES: a pair at rest costs nothing on the wire.
 * A replica solves no contact: between two outcomes it steps a member in contact alone, from the state the last
 * outcome gave it, under the controls the member has. The island keeps that very state for every such member
 * (a SHADOW: the vessel decoded from the outcome's blob, stepped alone in the predict mode at every tick), and
 * a member that took the sub-stepped path with another since the last control tick is due an outcome (from the
 * tick this is found, `outcomePending`; the operation is written at the control tick)
 *  - when it has no shadow (its first tick in contact; its structure, its frame or its control state changed;
 *    an operation was applied to it; the island was restored: shadows are not state), or
 *  - when its position, velocity or attitude differs from the shadow's by more than the reconciliation
 *    tolerances (the rules' `outcomePositionTolerance`, `...Velocity...`, `...Angle...`: what the client compares with);
 *    A PIECE OF DEBRIS THAT GRINDS, by more than the debris tolerances (`contactDue` has that rule).
 * Two craft that lie against each other in free fall move as one, each almost as it would alone: they are told
 * when the tide between them has moved a replica's copy by the tolerance, seconds apart, where each control
 * tick told both before. A member that has LEFT contact while its shadow is not its state to the bit is told
 * once more, exactly, and is followed no longer. (A member held on the body is never told for contact: the pass
 * does not move it.)
 */
export function contactOutcomes(island: IslandImpl, touched: Set<Rec>, controlTick: boolean): void {
  const follow = following(island);
  for (const r of touched) {
    // (A member held on the body is told nothing for contact; where the island follows the break-ups its twin is kept
    // while it is touched, for what a contact may break of it.)
    if (r.removed || (r.vessel.hold !== null && !follow)) island.shadows.delete(r);
    const s = island.shadows.get(r);
    if (s) {
      s.touch = true;
      s.apart = undefined;
    }
    if (r.removed || r.vessel.hold !== null || island.outcomes.has(r)) continue;
    if (!s || !s.ok || contactDue(island, r, s, controlTick)) island.outcomes.set(r, []);
  }
  if (!controlTick) return;
  for (const [r, s] of island.shadows) {
    if (touched.has(r)) continue;
    // (A FOLLOWED MEMBER MAY BE IN THE ARMED TIER by now - a piece born of a break whose neighbours are all gone is on
    // its conic half a second later and Armed at the next control tick, inside its follow time: it is held against
    // its twin as it is AT THIS TICK, `fresh`, not as it stood when it was last looked at.)
    if (!r.removed) fresh(island, r);
    // A PIECE OF DEBRIS THAT LEFT A CONTACT IS FOLLOWED ON for the rules' `outcomeFollowTime` (pieces of a wreck that
    // grinds part and meet again within ticks; put right at every parting, each was told thirty times a second all
    // the same): judged by the debris tolerances as in the contact (`contactDue`), and put right, exactly and once,
    // when it has stayed apart that long - or goes on under the tolerances when it touches again before.
    if (s.touch && s.ok && !r.removed && r.vessel.hold === null && !island.outcomes.has(r) && debris(island, r)) {
      s.apart ??= island.tick;
      if (island.tick - s.apart < island.followTicks) {
        if (contactDue(island, r, s, true)) island.outcomes.set(r, []);
        else continue;
      }
    }
    // It left the sub-stepped path (or the island): what the replica holds of it is put right once, and let go.
    if (!r.removed && r.vessel.hold === null && !island.outcomes.has(r) && (!s.ok || !shadowExact(island, r, s))) {
      island.outcomes.set(r, []);
      if (s.apart !== undefined) island.counters.debrisDueApart++;
    }
    // (Kept under the threshold watch where the island follows the break-ups: the twin of a member that may break next.)
    if (!island.outcomes.has(r) && !(follow && !r.removed && r.vessel.hold === null && ((r.thresholdWatch && r.mode === 'integrated') || s.until > island.tick))) island.shadows.delete(r);
    else s.touch = false;
  }
}

/**
 * A MEMBER IN CONTACT THAT IS FOLLOWED IS DUE AN OUTCOME (`contactOutcomes`): it has left the reconciliation
 * tolerances against what a replica holds of it - EXCEPT A PIECE OF DEBRIS (THE GRINDING PAIR). A wreck that grinds told every member of such a pair at every control tick (measured: the
 * tenth that grinds hardest leaves the 0.2 mm inside one control tick, and is 12 cm off after a whole second
 * without a word, against a client's bound for a piece of 5 m). So, for a member that is DEBRIS (`debris`:
 * a piece nobody flies, sits in, attends, reserves or protects - a piloted or targeted craft keeps the rule
 * above) and that was told before (it has a twin: the contact persists), an outcome is due
 *  - when it has left THE DEBRIS TOLERANCES (the rules' `debrisOutcomePositionTolerance` and `...Velocity...`,
 *    `debrisOutcomeTolerance`): its origin stands further from the twin's, or its rim by the two attitudes (the
 *    angle between them times the bounding radius), than the one; its velocity, or its rim's by the two body
 *    rates, differs by more than the other; or
 *  - when it has left the reconciliation tolerances and WHAT STANDS BETWEEN THE TWO HAS STOPPED CHANGING: from
 *    one control tick to the next by no more than the reconciliation tolerance of position, for the rules'
 *    `outcomeFollowTime` on end. It grinds no longer (nor is it pushed out of another piece: the pass corrects
 *    a penetration in position, at a speed, without a velocity), and it is put right once: a wreck that has
 *    come to rest is within the reconciliation tolerances again.
 * NOTHING OF THE FLIGHT CHANGES: this says WHEN an outcome is due, and an outcome changes no member of the
 * authoritative island. A replica's copy of a grinding piece is within the debris tolerances of the server's
 * at every tick (it is judged at every tick), where it was within the reconciliation tolerances.
 */
function contactDue(island: IslandImpl, rec: Rec, s: Shadow, controlTick: boolean): boolean {
  const a = rec.vessel;
  const b = s.rec.vessel;
  if (a.parts.length !== s.parts || a.id !== s.id || island.reference !== s.reference || island.bodyId !== s.bodyId) return true;
  const dr = v3.dist(a.r, b.r);
  const dv = v3.dist(a.v, b.v);
  const turned = 2 * Math.acos(Math.min(1, Math.abs(a.q.x * b.q.x + a.q.y * b.q.y + a.q.z * b.q.z + a.q.w * b.q.w)));
  const t = island.tuning;
  if (dr <= t.outcomePositionTolerance && dv <= t.outcomeVelocityTolerance && turned <= t.outcomeAngleTolerance) return false;
  if (!debris(island, rec)) return true;
  const d = island.debrisTolerance;
  const reach = structureOf(a).boundingRadius;
  const rim = v3.dist(a.w, b.w) * reach;
  const off = Math.max(dr, turned * reach);
  // (Which tolerance it left is counted, `IslandCounters`: what the stream's outcomes of debris are made of.)
  if (off > d.position) {
    island.counters.debrisDuePosition++;
    return true;
  }
  if (dv > d.velocity || rim > d.velocity) {
    island.counters.debrisDueVelocity++;
    return true;
  }
  // Within the debris tolerances: not due while what stands between the two still changes. Looked at once a control tick.
  if (!controlTick) return false;
  if (s.off === undefined || Math.abs(off - s.off) > t.outcomePositionTolerance) s.still = island.tick;
  s.off = off;
  if (island.tick - (s.still ?? island.tick) < island.followTicks) return false;
  island.counters.debrisDueStill++;
  return true;
}

export function outcomePending(island: IslandImpl, vesselId: string): boolean {
  const rec = island.byVesselId.get(vesselId);
  if (!rec) return false;
  // The island's own record: due since the step that found it, until the control tick's step has reported the
  // operation (`contactOutcomes` judges the members in contact at every tick). Not "in contact": a member held on
  // the body, one asleep and told so, and two craft at rest against each other within the tolerances are not due.
  const due = island.outcomes.get(rec);
  if (due === undefined) return false;
  // DUE, AND A POSE WOULD NOT DO MEANWHILE. A member that lies awake on its support under its weight is due in
  // every control interval (a replica that steps it alone lets it fall), but it is millimetres and a third of a
  // metre per second from what the replica holds: a pose of it is a correction the replica takes, and keeps it
  // on its support between two outcomes (and where a sender thins the outcomes). So: pending when the outcome
  // is a threshold's (the replica holds the member at its limits), when the island does not know what a replica
  // holds of it (no shadow: a first touch, a blast, a structural change), or when the member is beyond half the
  // bounds of a pose correction from the shadow.
  if (due.length > 0) return true;
  const s = island.shadows.get(rec);
  if (!s || !s.ok || s.moved === true) return true;
  fresh(island, rec);
  const a = rec.vessel;
  const b = s.rec.vessel;
  if (a.parts.length !== s.parts || a.id !== s.id || island.reference !== s.reference || island.bodyId !== s.bodyId) return true;
  const turned = 2 * Math.acos(Math.min(1, Math.abs(a.q.x * b.q.x + a.q.y * b.q.y + a.q.z * b.q.z + a.q.w * b.q.w)));
  return v3.dist(a.r, b.r) > 0.5 * POSE_CORRECTION_MAX_DISTANCE || v3.dist(a.v, b.v) > 0.5 * POSE_CORRECTION_MAX_SPEED || turned > 0.5 * POSE_CORRECTION_MAX_ANGLE || v3.dist(a.w, b.w) > 0.5 * POSE_CORRECTION_MAX_RATE;
}

export function replicaLost(island: IslandImpl, vesselId: string): void {
  const rec = island.byVesselId.get(vesselId);
  // (And of every member whose twin was cut from this one's while both are followed: `voidShadow`.)
  if (rec) voidShadow(island, rec);
}

export function outcomeLost(island: IslandImpl, vesselId: string): void {
  const rec = island.byVesselId.get(vesselId);
  if (!rec) return;
  voidShadow(island, rec);
  // A MEMBER THE ISLAND NO LONGER FOLLOWS (its last outcome put it right and its twin was let go: a piece that left
  // its contact) HAS NO TWIN TO VOID - and the island would take it, at its next touch, for a member a replica
  // holds to the bit, and tell it in a state form against a state the replica never had. And A MEMBER HELD ON THE
  // BODY (asleep, on its clamps) is told nothing for a contact, with a twin or without: a replica that lost the
  // word that put it to sleep would keep stepping it. Either is DUE A WHOLE OUTCOME AT ONCE (written at the next
  // control tick; until then no twin is made of it: every place that makes one from a member's own state looks
  // for an outcome that is due).
  if ((!island.shadows.has(rec) || rec.vessel.hold !== null) && !island.outcomes.has(rec) && !rec.removed && island.recordOps && island.mode === 'authoritative') island.outcomes.set(rec, []);
}

export function inContact(island: IslandImpl, vesselId: string): boolean {
  const rec = island.byVesselId.get(vesselId);
  if (!rec) return false;
  // (A member followed under the threshold watch alone is the replica's to the bit: `Shadow.touch`.)
  if (island.shadows.get(rec)?.touch === true) return true;
  for (const g of island.contactGroups) if (g.includes(rec)) return true;
  return false;
}

export function contactTolerance(island: IslandImpl, vesselId: string): { position: number; velocity: number; angle: number } | null {
  const rec = island.byVesselId.get(vesselId);
  if (!rec || !inContact(island, vesselId)) return null;
  const t = island.tuning;
  if (!debris(island, rec)) return { position: t.outcomePositionTolerance, velocity: t.outcomeVelocityTolerance, angle: t.outcomeAngleTolerance };
  const d = island.debrisTolerance;
  return { position: d.position, velocity: d.velocity, angle: d.position / structureOf(rec.vessel).boundingRadius };
}

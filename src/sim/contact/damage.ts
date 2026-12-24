/**
 * What a collision between two vessels destroys:
 * a pure function of the two vessels as they stand after the tick and of the tick's impacts as the pair pass
 * recorded them. It decides; the island executes (parts destroyed with the cause 'collision', joints cut),
 * so that every outcome is an operation of the island's journal.
 *
 * THE CRASH LAW (the lead's decision of 2026-12-08; the same law as the ground's,
 * src/sim/dynamics/contact.ts): A PART IS DESTROYED WHEN THE SPEED AT WHICH IT MEETS WHAT IT HITS IS OVER ITS CRASH
 * TOLERANCE (`crashToleranceOf`: `PartDef.crashTolerance`, else the lowest of its contact points', else
 * `contact.defaultCrashTolerance`). Against another vessel that speed is THE PART'S VESSEL'S CHANGE OF VELOCITY IN AN
 * INELASTIC MEETING, seen from the frame the two share after the blow (their centre of mass):
 *
 *     dv_own = |v_rel| x m_other / (m_own + m_other)
 *
 * with |v_rel| the speed the two contact points close at along the normal at the impact (`ImpactRecord.speed`: how fast one is
 * driven INTO the other; a fast slide over a deck brakes the vessel by friction and crashes nothing, as on the ground)
 * and the masses the two vessels' own (a vessel held on the body included: what it carries is its mass, not the body's).
 * Against a much heavier vessel a part meets nearly the whole closing speed, as against the ground; against an equal one
 * half of it; against a much lighter one nearly nothing. No other factor: a part that may meet faster by design says so in
 * its definition. At the tolerance is within `TOLERANCE_RELATIVE_ERROR` of it. Each impact (a pair of parts that touched
 * closing faster than the restitution speed: a contact that goes on - resting, sliding - is none) is judged once, at the
 * fastest meeting of the tick. (THE ENERGY RULE OF BEFORE IS GONE: half of 1/2 mu vn^2 (1 - e^2) against 1/2 m_part tol^2
 * read the part's mass against the effective mass at the contact, which no form of this law does - the 60 kg cover lived at
 * 9 m/s against the station. Its floor, the normal closing at or under the tolerance destroys nothing, is in the law: dv_own
 * is never more than |v_rel|.)
 *
 * Three regimes:
 *
 *  CONTACT   no part is over its tolerance: the impulses of the pass were the whole of it.
 *  CRASH     the pass's solve stands (the vessels bounced or stopped); the parts the law names are destroyed. JOINTS: the
 *            velocity change of each vessel, (`PairImpacts.impulse`) / mass, taken over the time in which the two
 *            parts of the hardest impact, and what they are mounted on once they are crushed, stop the vessels against each
 *            other (src/sim/dynamics/crush.ts: two springs in a row), is an acceleration; every joint whose `maxAccelG`
 *            is below it breaks. THE CREW: a crewed command part that is not
 *            destroyed loses its crew when its vessel's dv_own is over `crewBlowLimit` (src/sim/dynamics/failure.ts).
 *  HYPERVELOCITY   above `contact.hypervelocitySpeed` of normal closing nothing is solved. The lighter vessel is the
 *            impactor. When its kinetic energy at the relative speed, over the target's mass, exceeds
 *            `contact.hypervelocitySpecificEnergy`, every part of both vessels is destroyed. Otherwise the
 *            impactor is destroyed and the target loses the mass m_impactor (v / reference speed)^2: its
 *            parts in order of the distance of their centres from the impact point (ties by part index),
 *            taken whole until that mass is reached; and the law's parts besides (a target whose dv_own at the impact
 *            is over a part's tolerance). Survivors keep their velocity.
 */
import type { UniverseRules } from '@/core/contracts/net';
import { G0 } from '@/core/math/scalar';
import { stoppingTime } from '../dynamics/crush';
import { crewBlowLimit } from '../dynamics/failure';
import { partMass } from '../vessel/massProps';
import { partPoint } from '../vessel/structure';
import type { PartRuntime, Vessel } from '../vessel/types';
import type { PairImpacts } from './pass';
import { contactTuning } from './tuning';

export type CollisionRegime = 'contact' | 'crash' | 'hypervelocity';

export interface CollisionPlan {
  regime: CollisionRegime;
  /** Parts to destroy, by index in each vessel's part list, ascending. */
  destroyA: number[];
  destroyB: number[];
  /** Joints to cut (the child part of each), among the parts that are not destroyed, ascending. */
  cutA: number[];
  cutB: number[];
  /** The equivalent acceleration each vessel's joints were judged by, g (crash regime; 0 otherwise). */
  gA: number;
  gB: number;
  /** Crewed command parts that are not destroyed and lose their crew to the blow (their vessel's dv over `crewBlowLimit`), ascending. */
  crewA: number[];
  crewB: number[];
}

/** The speed above which a vessel-to-vessel contact destroys a part, m/s. */
export function crashToleranceOf(p: PartRuntime, rules: UniverseRules): number {
  if (p.def.crashTolerance !== undefined) return p.def.crashTolerance;
  let low = Infinity;
  for (const c of p.def.contactPoints ?? []) if (c.crashTolerance < low) low = c.crashTolerance;
  return Number.isFinite(low) ? low : rules.contact.defaultCrashTolerance;
}

const ascending = (s: Set<number>): number[] => [...s].sort((x, y) => x - y);

/**
 * THE RELATIVE ERROR WITHIN WHICH A CLOSING SPEED IS AT A PART'S CRASH TOLERANCE (review 1, finding 8): one part in a
 * million. The speed the pass records at an impact is the closing speed with the sub-step's forces added (`bodyOfRun`
 * of ./pass.ts); a ferry stated at exactly 2.5 m/s against a station is recorded 1.6e-7 m/s above it (6.4e-8 of it), and
 * the floor "no part is destroyed at or under its tolerance" lost the port whose tolerance is 2.5. A measure of the
 * arithmetic, not a number of the rules (no rule set states a tolerance to a millionth): 2.5 um/s at 2.5 m/s.
 */
export const TOLERANCE_RELATIVE_ERROR = 1e-6;

function brokenJoints(v: Vessel, g: number, destroyed: Set<number>): number[] {
  const out: number[] = [];
  for (let i = 0; i < v.parts.length; i++) {
    const p = v.parts[i]!;
    if (p.parent < 0 || destroyed.has(i) || destroyed.has(p.parent)) continue;
    if (g > p.def.joint.maxAccelG) out.push(i);
  }
  return out;
}

/** Parts of `v` nearest to `point` (VES), whole, until `mass` is reached. */
function nearestParts(v: Vessel, point: readonly [number, number, number], mass: number): number[] {
  const order = v.parts
    .map((p, i) => {
      const b = p.def.bounds;
      const c = partPoint(p, [0, (b.yMin + b.yMax) / 2, 0]);
      return { i, d: Math.hypot(c.x - point[0], c.y - point[1], c.z - point[2]) };
    })
    .sort((x, y) => x.d - y.d || x.i - y.i);
  const out: number[] = [];
  let sum = 0;
  for (const o of order) {
    if (sum >= mass) break;
    out.push(o.i);
    sum += partMass(v.parts[o.i]!);
  }
  return out.sort((x, y) => x - y);
}

const all = (v: Vessel): number[] => v.parts.map((_, i) => i);

/**
 * THE SPEED EACH VESSEL OF A PAIR MEETS THE OTHER AT, for a meeting whose two contact points close at `speed` along the
 * normal: each vessel's change of velocity in an inelastic meeting, `speed x m_other / (m_own + m_other)`.
 */
export function meetingSpeeds(a: Vessel, b: Vessel, speed: number): { a: number; b: number } {
  const ma = a.mp.mass;
  const mb = b.mp.mass;
  const m = ma + mb;
  if (!(m > 0)) return { a: 0, b: 0 };
  return { a: (speed * mb) / m, b: (speed * ma) / m };
}

/** Over a part's crash tolerance (at it is within `TOLERANCE_RELATIVE_ERROR`). */
const over = (speed: number, tol: number): boolean => speed > tol * (1 + TOLERANCE_RELATIVE_ERROR);

/** Crewed command parts of `v` with a live crew, not among `destroyed`, that a blow of `dv` takes the crew of. */
function crewLostTo(v: Vessel, dv: number, destroyed: ReadonlySet<number>): number[] {
  const out: number[] = [];
  for (let i = 0; i < v.parts.length; i++) {
    if (destroyed.has(i)) continue;
    const p = v.parts[i]!;
    if (p.modules.some((m) => m.type === 'command' && m.crew > 0 && m.crewAlive) && over(dv, crewBlowLimit(p))) out.push(i);
  }
  return out;
}

/**
 * The time the two parts of the pair's hardest impact take to stop the vessels against each other, s (0: nothing had to be
 * stopped, or neither part is there any more). What they stop is the impulse the pass gave: the vessels' masses as one moves
 * against the other (a held one does not), at the speed that impulse takes off it - a brush in passing presses little.
 */
function stopOf(rules: UniverseRules, a: Vessel, b: Vessel, rec: PairImpacts): number {
  let hardest = rec.impacts[0]!;
  for (const im of rec.impacts) if (im.speed > hardest.speed) hardest = im;
  const inverse = (a.hold === null ? 1 / a.mp.mass : 0) + (b.hold === null ? 1 / b.mp.mass : 0);
  if (!(inverse > 0 && rec.impulse > 0)) return 0;
  const tolerance = (p: PartRuntime): number => crashToleranceOf(p, rules);
  const side = (v: Vessel, part: number): number => (v.parts[part] ? stoppingTime(v, part, tolerance, 1 / inverse, rec.impulse * inverse) : 0);
  return Math.hypot(side(a, hardest.partA), side(b, hardest.partB));
}

/** What the impacts of one pair in one tick destroy and break. `a` and `b` are the vessels of `rec.a` and `rec.b`. */
export function planCollision(rules: UniverseRules, a: Vessel, b: Vessel, rec: PairImpacts): CollisionPlan {
  const cr = rules.contact;
  const { hypervelocityReferenceSpeed: HYPERVELOCITY_REFERENCE_SPEED } = contactTuning(rules);
  const plan: CollisionPlan = { regime: 'contact', destroyA: [], destroyB: [], cutA: [], cutB: [], gA: 0, gB: 0, crewA: [], crewB: [] };
  if (rec.impacts.length === 0) return plan;
  // THE LAW, at every impact of the tick; and the largest change of velocity of each vessel (its crew's blow).
  const da = new Set<number>();
  const db = new Set<number>();
  let dvA = 0;
  let dvB = 0;
  for (const im of rec.impacts) {
    const meets = meetingSpeeds(a, b, im.speed);
    if (meets.a > dvA) dvA = meets.a;
    if (meets.b > dvB) dvB = meets.b;
    const pa = a.parts[im.partA];
    const pb = b.parts[im.partB];
    // (A part the vessel's own step has shed or destroyed since the pass looked is no longer this vessel's: index -1.)
    if (pa && over(meets.a, crashToleranceOf(pa, rules))) da.add(im.partA);
    if (pb && over(meets.b, crashToleranceOf(pb, rules))) db.add(im.partB);
  }
  if (rec.hypervelocity) {
    plan.regime = 'hypervelocity';
    const ma = a.mp.mass;
    const mb = b.mp.mass;
    // The lighter vessel strikes (equal mass: the one with the higher id, so the lower id is the target as it is the base of a dock).
    const aStrikes = ma < mb;
    const mImpactor = aStrikes ? ma : mb;
    const mTarget = aStrikes ? mb : ma;
    const v = rec.relSpeed;
    if ((0.5 * mImpactor * v * v) / mTarget > cr.hypervelocitySpecificEnergy) {
      plan.destroyA = all(a);
      plan.destroyB = all(b);
      return plan;
    }
    const lost = mImpactor * (v / HYPERVELOCITY_REFERENCE_SPEED) ** 2;
    const hit = rec.impacts[0]!;
    if (aStrikes) {
      plan.destroyA = all(a);
      for (const i of nearestParts(b, hit.pointB, lost)) db.add(i);
      plan.destroyB = ascending(db);
      plan.crewB = crewLostTo(b, dvB, db);
    } else {
      plan.destroyB = all(b);
      for (const i of nearestParts(a, hit.pointA, lost)) da.add(i);
      plan.destroyA = ascending(da);
      plan.crewA = crewLostTo(a, dvA, da);
    }
    return plan;
  }
  plan.destroyA = ascending(da);
  plan.destroyB = ascending(db);
  plan.crewA = crewLostTo(a, dvA, da);
  plan.crewB = crewLostTo(b, dvB, db);
  const time = stopOf(rules, a, b, rec);
  plan.gA = time > 0 && a.mp.mass > 0 && a.hold === null ? rec.impulse / a.mp.mass / time / G0 : 0;
  plan.gB = time > 0 && b.mp.mass > 0 && b.hold === null ? rec.impulse / b.mp.mass / time / G0 : 0;
  plan.cutA = brokenJoints(a, plan.gA, da);
  plan.cutB = brokenJoints(b, plan.gB, db);
  if (plan.destroyA.length > 0 || plan.destroyB.length > 0 || plan.cutA.length > 0 || plan.cutB.length > 0 || plan.crewA.length > 0 || plan.crewB.length > 0) plan.regime = 'crash';
  return plan;
}

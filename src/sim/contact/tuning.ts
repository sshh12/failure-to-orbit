/**
 * THE NUMBERS OF THE PAIR PASS, THE DAMAGE REGIMES, THE LAW OF A CONTACT'S OUTCOMES AND FRAGMENT MERGING AS THE
 * RULES STATE THEM (the brief: every number of the damage regimes is a rule field).
 *
 * Nothing in src/sim states one of these numbers: the pass, the damage plan and the island take them from
 * `contactTuning(rules)`, and that is `rules.contact`: the contract has every one of them as a field of
 * `UniverseRules.contact`, with the values flown in its default document
 * (answered by the server's commit 47ba10d8). There is no stand-in: a rule set that does not state one of them
 * as a finite number is refused by the field's name.
 */
import type { UniverseRules } from '@/core/contracts/net';

/** The fields of `UniverseRules.contact` that are the authoritative island's own (the contract's words for each are beside its field). */
export const CONTACT_TUNING_FIELDS = [
  // The pair pass: the speculative-contact margin, the slack of the bounding-sphere sweep, how far beyond one sub-step's closing a contact is made, the gap at which a fast pair's impact is timed.
  'speculativeMargin',
  'sweepSlack',
  'contactReach',
  'impactTolerance',
  // Penetration that is left alone, the fraction of the rest corrected per sub-step, the largest speed a correction adds.
  'penetrationSlop',
  'correctionFraction',
  'correctionMaxSpeed',
  // The damage regimes: the time a collision's velocity change is taken over, the speed a hypervelocity impactor's removed mass is measured by, the least velocity change by which a blast reaches a vessel.
  'impactTime',
  'hypervelocityReferenceSpeed',
  'explosionReachMinDeltaV',
  // The rolling resistance of a contact that rests; how long a pair's collisions are one that was told.
  'restRollingTime',
  'collisionEventInterval',
  // THE LAW OF A CONTACT'S OUTCOMES: a member in contact is told when it differs by more than these (m, m/s, rad)
  // from what a replica that steps it alone since its last outcome holds; and how long the island follows a
  // replica's copy after a threshold outcome or a break (`followOps` of src/sim/island/twins.ts: the form of an outcome only).
  'outcomePositionTolerance',
  'outcomeVelocityTolerance',
  'outcomeAngleTolerance',
  'outcomeFollowTime',
  // FRAGMENT MERGING above the island's vessel budget (`mergeFragments` of src/sim/island/welds.ts): the mass a weld may absorb, the gap it may close.
  'fragmentMergeMass',
  'fragmentMergeDistance',
  // THE COST BACKSTOP OF CONTACT (`weldTouching` of src/sim/island/welds.ts): the pairs of members the pass may solve in one step.
  'contactPairBudget',
  // THE GRINDING PAIR (`debrisOutcomeTolerance`): how far (m) and how fast (m/s) a piece of debris in a lasting contact may
  // differ from what a replica predicts of it before it is told (the contract's fields).
  'debrisOutcomePositionTolerance',
  'debrisOutcomeVelocityTolerance',
] as const satisfies readonly (keyof UniverseRules['contact'])[];

export type ContactTuning = Pick<UniverseRules['contact'], (typeof CONTACT_TUNING_FIELDS)[number]>;

const made = new WeakMap<UniverseRules, Readonly<ContactTuning>>();

/**
 * The numbers as a rule set states them: each is its field of `rules.contact`. One object per rules document (a
 * rules document is not changed once it is handed to an island). A document that does not state one of them as
 * a finite number is no rule set of this build: refused, by the field's name.
 */
export function contactTuning(rules: UniverseRules): Readonly<ContactTuning> {
  let out = made.get(rules);
  if (out !== undefined) return out;
  const stated = rules.contact;
  const next = {} as ContactTuning;
  for (const name of CONTACT_TUNING_FIELDS) {
    const value: unknown = stated[name];
    if (typeof value !== 'number' || !Number.isFinite(value)) throw new Error(`contactTuning: the rules do not state contact.${name} (${String(value)})`);
    next[name] = value;
  }
  out = Object.freeze(next);
  made.set(rules, out);
  return out;
}

/**
 * THE TOLERANCE OF A DEBRIS MEMBER IN A CONTACT THAT PERSISTS (`contactDue` of src/sim/island/outcomes.ts; the lead's order of
 * 2026-12-03: a wreck that grinds told every member in such a pair at every control tick, 23 kB a second a
 * pair): TWO RULE FIELDS of `rules.contact`, `debrisOutcomePositionTolerance` (m) and
 * `debrisOutcomeVelocityTolerance` (m/s), read as every number of contact is (`contactTuning`: a document that does not
 * state them is no rule set of this build, refused by the field's name; nothing is put in their place). The contract's
 * default document states 0.25 m AND 1 m/s (the lead's decision of 2026-12-03, after the server's seed 1116 was flown on
 * 0.25 m/s; request server-persistence-15, d82be883). THE POSITION TOLERANCE BOUNDS WHAT A PILOT CAN SEE: a piece's origin
 * and its rim are never further from the truth than it, plus what the ticks to the next control tick add. THE VELOCITY
 * TOLERANCE ONLY DECIDES HOW EARLY a correction is sent: at 0.25 m/s a staging wreck that is struck several times a second
 * sent 92 of 196 debris outcomes for a velocity and not one for a position. A negative one is refused too.
 */

export interface DebrisOutcomeTolerance {
  /** How far a debris member in a lasting contact may stand from what a replica predicts of it, m (its origin, and its rim by its attitude). */
  position: number;
  /** And by how much its velocity may differ, m/s (its origin's, and its rim's by its body rate). */
  velocity: number;
}

const madeDebris = new WeakMap<UniverseRules, Readonly<DebrisOutcomeTolerance>>();

export function debrisOutcomeTolerance(rules: UniverseRules): Readonly<DebrisOutcomeTolerance> {
  let out = madeDebris.get(rules);
  if (out !== undefined) return out;
  const t = contactTuning(rules);
  for (const name of ['debrisOutcomePositionTolerance', 'debrisOutcomeVelocityTolerance'] as const) {
    if (t[name] < 0) throw new Error(`debrisOutcomeTolerance: the rules state contact.${name} as ${t[name]}`);
  }
  out = Object.freeze({ position: t.debrisOutcomePositionTolerance, velocity: t.debrisOutcomeVelocityTolerance });
  madeDebris.set(rules, out);
  return out;
}

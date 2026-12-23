/**
 * THE NUMBERS OF CONTACT ARE THE RULES' (`contactTuning` of src/sim/contact/tuning.ts; requests lead-16 and
 * server-persistence-13, answered by the server's commit 47ba10d8): the pass, the damage plan and the island
 * take each from `rules.contact`, where the contract has every one of them as a field with the value flown.
 * Flown here with rule sets that state three of them otherwise: the margin of the integrator rule, the time a
 * collision's impulse is taken over, the mass a weld may absorb.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_UNIVERSE_RULES, type UniverseRules } from '@/core/contracts/net';
import { G0 } from '@/core/math/scalar';
import { planCollision } from '@/sim/contact/damage';
import type { PairImpacts } from '@/sim/contact/pass';
import { CONTACT_TUNING_FIELDS, contactTuning, type ContactTuning } from '@/sim/contact/tuning';
import { createIsland } from '@/sim/island';
import { loadLibrary, setup, TICK0, type Setup } from '../sim-island/helpers';
import { approach, craft, FERRY, lowOrbit, STATION } from './scenes';

let s: Setup;
beforeAll(async () => {
  s = setup(await loadLibrary());
});

/** The default rules with some of the contact numbers stated. */
const stating = (over: Partial<ContactTuning>): UniverseRules => ({ ...DEFAULT_UNIVERSE_RULES, contact: { ...DEFAULT_UNIVERSE_RULES.contact, ...over } });

/** The values flown (the golden mission, the fleet, every seeded wreck): what the contract's default document must state. */
const FLOWN: ContactTuning = {
  speculativeMargin: 0.01,
  sweepSlack: 0.05,
  contactReach: 0.005,
  impactTolerance: 0.002,
  penetrationSlop: 0.005,
  correctionFraction: 0.2,
  correctionMaxSpeed: 0.5,
  impactTime: 0.05,
  hypervelocityReferenceSpeed: 1000,
  explosionReachMinDeltaV: 0.001,
  restRollingTime: 0.25,
  collisionEventInterval: 1,
  outcomePositionTolerance: 2e-4,
  outcomeVelocityTolerance: 2e-4,
  outcomeAngleTolerance: 2e-5,
  outcomeFollowTime: 1,
  fragmentMergeMass: 5000,
  fragmentMergeDistance: 5,
  contactPairBudget: 8,
  debrisOutcomePositionTolerance: 0.25,
  debrisOutcomeVelocityTolerance: 1,
};

describe('the numbers of contact as the rules state them', () => {
  it('every number of the tuning is a field of the contract\'s contact rules with the value flown; a rule set that states some otherwise has those and the others as before; there is no stand-in', () => {
    // The twenty names (the two of the grinding pair), each a field of the contract's default document, each with the value flown.
    expect([...CONTACT_TUNING_FIELDS].sort()).toEqual(Object.keys(FLOWN).sort());
    for (const name of CONTACT_TUNING_FIELDS) {
      expect(name in DEFAULT_UNIVERSE_RULES.contact, name).toBe(true);
      expect(DEFAULT_UNIVERSE_RULES.contact[name], name).toBe(FLOWN[name]);
    }
    // `contactTuning` is the rules: the default document's values, to the number.
    expect(contactTuning(DEFAULT_UNIVERSE_RULES)).toEqual(FLOWN);
    const t = contactTuning(stating({ impactTime: 0.1, fragmentMergeDistance: 12 }));
    expect(t.impactTime).toBe(0.1);
    expect(t.fragmentMergeDistance).toBe(12);
    expect({ ...t, impactTime: FLOWN.impactTime, fragmentMergeDistance: FLOWN.fragmentMergeDistance }).toEqual(FLOWN);
    // A document that does not state one of them is refused by the field's name: nothing is put in its place.
    for (const name of CONTACT_TUNING_FIELDS) {
      const contact: Record<string, unknown> = { ...DEFAULT_UNIVERSE_RULES.contact };
      delete contact[name];
      expect(() => contactTuning({ ...DEFAULT_UNIVERSE_RULES, contact: contact as unknown as UniverseRules['contact'] }), name).toThrow(`contact.${name}`);
    }
    expect(() => contactTuning(stating({ contactPairBudget: Number.NaN }))).toThrow('contact.contactPairBudget');
  });

  it('the damage plan takes the impulse over the rules\' time: twice the time, half the g a joint is held against', () => {
    const orbit = lowOrbit(s.defs, 'earth', 400e3);
    const station = craft(s.defs, STATION, 'station', orbit, { x: 0, y: 0, z: 0 });
    const ferry = craft(s.defs, FERRY, 'ferry', orbit, { x: 0, y: 0, z: 10 });
    const rec: PairImpacts = { impacts: [{ partA: 0, partB: 0, point: { x: 0, y: 0, z: 5 }, normal: { x: 0, y: 0, z: 1 }, speed: 1, impulse: 4000 }], relSpeed: 1, impulse: 4000, hypervelocity: false } as unknown as PairImpacts;
    const now = planCollision(DEFAULT_UNIVERSE_RULES, station, ferry, rec);
    const slow = planCollision(stating({ impactTime: 0.1 }), station, ferry, rec);
    expect(now.gB).toBeCloseTo(4000 / ferry.mp.mass / 0.05 / G0, 9);
    expect(slow.gB).toBeCloseTo(now.gB / 2, 12);
  });

  it('the island\'s pass takes the margin of the integrator rule from its rules: a ferry 5 cm from a wall and at rest is free under the default centimetre and in the contact regime under 20 cm', () => {
    const run = (rules: UniverseRules): number => {
      const scene = approach(s, 0, 0.05);
      const island = createIsland({ ...s.deps, rules }, { id: 'i-2', tick: TICK0, bodyId: 'earth' });
      for (const m of scene.island.members.slice()) island.add(scene.island.remove(m.vessel.id)!);
      for (let i = 0; i < 8; i++) island.step();
      return island.counters.pairSubsteps;
    };
    expect(run(DEFAULT_UNIVERSE_RULES)).toBe(0);
    expect(run(stating({ speculativeMargin: 0.2 }))).toBeGreaterThan(0);
  });
});

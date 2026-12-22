/**
 * MERGING BY PREDICTED APPROACH (ARCHITECTURE 6.1, 7.3; hand-off 1.L, first item) on real islands.
 *
 * Two attended craft in separate islands of one clock, on courses that bring them together: head-on and
 * crossing, at 0.1, 1, 7 and 14 km/s closing speed. What is proven for every one of them: the two are members
 * of ONE island before either is inside the other's ARMED MARGIN (`armedMarginBase + armedClosingTime x
 * closing speed`: where contact begins to be evaluated; the collision itself is contact-docking's), the merge
 * tick was decided ahead and neither island stepped past it, and the pilots keep their seats. Under the host's
 * own executor in step; with one island LAGGING its clock by two seconds; with both coasting on RAILS and
 * advanced in jumps of ten seconds; with one island integrating under thrust beside one on rails; in BOTH
 * ORDERS of the islands; and the same merge tick and the same island hash in a second run and in a replay of
 * the kept island's journal from its checkpoint.
 */
import { describe, expect, it } from 'vitest';
import type { JournalRow } from '@/core/contracts/universe';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { IslandInput } from '@/sim/island';
import { structureOf } from '@/sim/vessel';
import { replayJournal } from '@/universe/host';
import { controls } from '../unit/sim-island/helpers';
import type { UniverseRules } from '@/core/contracts/net';
import { TPS, rulesWith } from './fixtures';
import { FERRY, hostRig, type HostRig } from './hostRig';
import { rule } from './mutation';

type Mode = 'inStep' | 'lagging' | 'rails' | 'burning';

interface Pass {
  /** The tick the merge was decided at, the merge tick, and the later of the two islands' ticks when it was decided. */
  decidedAt: number;
  mergeTick: number;
  /** The gap between the two craft's bounding spheres and their closing speed when both stood at the merge tick, in one island from there. */
  gap: number;
  closing: number;
  armedMargin: number;
  joinDistance: number;
  /** The smallest gap of the whole pass, and whether the two were in one island at every control tick from the merge on until they parted again. */
  closest: number;
  together: boolean;
  hash: string;
  rg: HostRig;
  checkpoint: { bytes: Uint8Array; journalIndex: number; tick: number } | null;
  kept: string;
}

/** Fly one pass. `first`: which craft is entered and seated first (the order of the islands). `throttle`: of the craft under thrust (`burning`). */
async function pass(closing: number, geometry: 'headOn' | 'crossing', mode: Mode, first: 'alpha' | 'beta' = 'alpha', rules: UniverseRules | undefined = undefined, throttle = 0.2): Promise<Pass> {
  const rg = await hostRig(rules, { padDuties: false });
  const c = rg.u.rules.claim;
  const join = c.joinDistanceBase + c.joinClosingTime * closing;
  // Six seconds of flight and 1.5 km outside the join distance at the start.
  const start = join + closing * 6 + 1500;
  // (Head on WITH A MISS OF 300 m, radially: the two pass each other. On one line they meet, and from the day the
  // pair pass of contact-docking acts inside an island they are destroyed there; what is tested here is the merge.)
  // (The crossing too: under thrust the burning craft is carried along its orbit, across the other's line.)
  const offset: Vec3 = geometry === 'headOn' ? { x: 300, y: start, z: 0 } : { x: 100, y: 150, z: start };
  const dv: Vec3 = geometry === 'headOn' ? { x: 0, y: -closing, z: 0 } : { x: 0, y: 0, z: -closing };
  const enter = (id: 'alpha' | 'beta'): void => {
    if (id === 'alpha') rg.ship('alpha', 'ann', v3.zero(), v3.zero(), FERRY);
    else rg.ship('beta', 'bob', offset, dv, FERRY);
    rg.seat(id === 'alpha' ? 'ann' : 'bob', id);
  };
  enter(first);
  enter(first === 'alpha' ? 'beta' : 'alpha');
  const islandOf = (id: string) => rg.host.islandOfMember(id)!;
  expect(islandOf('alpha').id).not.toBe(islandOf('beta').id);
  // Under thrust for the whole pass: alpha's island is integrated at 120 Hz while beta's coasts on rails. (On the
  // slow crossing a burn of half a minute carries the burning craft a kilometre out of the encounter: there BOTH
  // burn alike, so the pass is the same pass and both islands are integrated.)
  if (mode === 'burning') {
    expect(rg.host.input('ann', { kind: 'controls', vesselId: 'alpha', controls: controls({ throttle }), sasHold: null }).receipt?.accepted).toBe(true);
    if (geometry === 'crossing' && closing <= 100) expect(rg.host.input('bob', { kind: 'controls', vesselId: 'beta', controls: controls({ throttle }), sasHold: null }).receipt?.accepted).toBe(true);
  }
  const radii = structureOf(rg.host.vesselOf('alpha')!.vessel).boundingRadius + structureOf(rg.host.vesselOf('beta')!.vessel).boundingRadius;
  const measure = (): { gap: number; closing: number } => {
    const a = islandOf('alpha').island.stateOf('alpha')!;
    const b = islandOf('beta').island.stateOf('beta')!;
    const d = v3.sub(b.r, a.r);
    const dist = v3.len(d);
    return { gap: dist - radii, closing: -v3.dot(d, v3.sub(b.v, a.v)) / dist };
  };
  // What the journal says: the tick the merge was decided for, and the moment the two were one island.
  let decidedAt = -1;
  let mergeTick = -1;
  let atMerge: { gap: number; closing: number } | null = null;
  let checkpoint: Pass['checkpoint'] = null;
  let kept = '';
  rg.host.taps.push({
    journal: (islandId: string, row: JournalRow): void => {
      if (!rg.host.islandOfMember('alpha') || !rg.host.islandOfMember('beta')) return;
      const input = row.kind === 'input' ? (row.input as IslandInput) : null;
      if (input && input.kind === 'mergeAt' && input.mergeTick !== null && mergeTick < 0) {
        mergeTick = input.mergeTick;
        decidedAt = Math.max(islandOf('alpha').island.tick, islandOf('beta').island.tick);
        // Neither island has stepped past the tick it is told.
        expect(islandOf('alpha').island.tick).toBeLessThanOrEqual(mergeTick);
        expect(islandOf('beta').island.tick).toBeLessThanOrEqual(mergeTick);
      }
      if (row.kind === 'remove' && atMerge === null && mergeTick >= 0 && islandOf('alpha').island.tick === mergeTick && islandOf('beta').island.tick === mergeTick) {
        // Both stand at the merge tick and one island is about to give its vessel to the other: where the two craft are at that tick.
        atMerge = measure();
        kept = islandOf('alpha').id === islandId ? islandOf('beta').id : islandOf('alpha').id;
        checkpoint = rg.host.checkpoint(kept);
      }
    },
  });
  let closest = Infinity;
  let together = true;
  let merged = false;
  let burnt = false;
  const look = (): void => {
    if (mode === 'burning' && islandOf('alpha').island.mustIntegrate() && rg.u.vessel('alpha')!.integrated) burnt = true;
    const one = islandOf('alpha').id === islandOf('beta').id;
    const m = measure();
    if (islandOf('alpha').island.tick === islandOf('beta').island.tick) closest = Math.min(closest, m.gap);
    if (one) merged = true;
    // From the merge on they stay one island for as long as they are within the join distance of each other.
    else if (merged && m.gap < c.joinDistanceBase + c.joinClosingTime * Math.max(0, m.closing)) together = false;
  };
  const seconds = (start - join) / closing + 2 * c.joinClosingTime + 6;
  if (mode === 'inStep' || mode === 'burning') {
    const total = Math.ceil(seconds * 10);
    for (let k = 0; k < total; k++) {
      rg.run(0.1);
      look();
    }
  } else {
    // An executor of its own: the islands are advanced by hand, alpha's to the clock, beta's two seconds behind it
    // (`lagging`), or both on rails in jumps of ten seconds (`rails`): a host's `advanceTo` lands where it must.
    const lag = mode === 'lagging' ? 2 * TPS : 0;
    const bring = (id: string, target: number): void => {
      for (let guard = 0; guard < 100_000; guard++) {
        const h = islandOf(id);
        const to = h.island.mergeTick !== null ? Math.min(target, h.island.mergeTick) : target;
        if (h.island.tick >= to) return;
        if (rg.host.advanceTo(h.id, mode === 'rails' ? to : Math.min(to, h.island.tick + 4)) === null) {
          const report = rg.host.step(h.id);
          if (!report || report.held) return;
        }
      }
      throw new Error('an island did not come to its tick');
    };
    const jump = mode === 'rails' ? 10_000 : 100;
    for (let done = 0; done < seconds * 1000 + jump; done += jump) {
      rg.time.advance(jump);
      const live = rg.u.liveTick();
      // Twice: an island that waited at the merge tick for the other goes on once the two are one.
      for (let again = 0; again < 2; again++) {
        bring('alpha', live);
        bring('beta', live - lag);
      }
      look();
    }
  }
  expect(mergeTick, `a merge was decided (${geometry} ${closing} m/s ${mode}; closest ${closest.toFixed(0)} m)`).toBeGreaterThan(0);
  expect(atMerge, 'the two became one island at the merge tick').not.toBeNull();
  if (mode === 'burning') expect(burnt, 'the island of the craft under thrust was integrated').toBe(true);
  const at = atMerge!;
  const h = islandOf('alpha');
  return {
    decidedAt,
    mergeTick,
    gap: at.gap,
    closing: at.closing,
    armedMargin: c.armedMarginBase + c.armedClosingTime * Math.max(0, at.closing),
    joinDistance: c.joinDistanceBase + c.joinClosingTime * Math.max(0, at.closing),
    closest,
    together,
    hash: h.island.hash(),
    rg,
    checkpoint,
    kept,
  };
}

const SPEEDS = [100, 1000, 7000, 14_000];

describe('two attended craft in separate islands are in one island before the distance at which contact is evaluated', () => {
  for (const geometry of ['headOn', 'crossing'] as const) {
    for (const closing of SPEEDS) {
      // (The fast passes are the rule's mutation check: with the prediction off, an island steps through the encounter.)
      const test = closing >= 7000 ? (title: string, fn: () => Promise<void>, timeout: number): void => rule('merge.predicted', title, fn, timeout) : it;
      test(`${geometry} at ${closing / 1000} km/s: in step, with one island lagging two seconds, on rails in jumps of ten seconds, and with one island under thrust`, async () => {
        for (const mode of ['inStep', 'lagging', 'rails', 'burning'] as const) {
          const p = await pass(closing, geometry, mode);
          const label = `${geometry} ${closing} m/s ${mode}`;
          // The closing speed is the one asked for (to within the curvature of six seconds of orbit).
          expect(p.closing, label).toBeGreaterThan(closing * 0.97);
          // THE PROOF: at the tick from which the two are one island, neither is inside the other's armed margin.
          expect(p.gap, `${label}: the gap at the merge tick against the armed margin`).toBeGreaterThan(p.armedMargin);
          // And it is no early merge of two craft that are nowhere near: within the join distance and the lead the merge is decided with.
          expect(p.gap, label).toBeLessThanOrEqual(p.joinDistance + p.closing * (p.rg.u.rules.claim.joinClosingTime + 4 / TPS));
          // Decided ahead, never behind: the merge tick is at or after the tick of the island that was further on.
          expect(p.mergeTick, label).toBeGreaterThanOrEqual(p.decidedAt);
          // They went on to pass each other (the collision is not this package's), in one island all the way.
          expect(p.closest, label).toBeLessThan(p.armedMargin);
          expect(p.together, label).toBe(true);
          // The pilots are at their helms in the island that holds both.
          const h = p.rg.host.islandOfMember('alpha')!;
          if (h.island.member('beta')) {
            expect(h.island.member('alpha')!.pilot).toBe('ann');
            expect(h.island.member('beta')!.pilot).toBe('bob');
          }
        }
      }, 300_000);
    }
  }

  // REVIEW 2, N5. The reviewer: 60 km/s head-on, the mover burning: still two islands at a gap of 119,449 m and one
  // island first at 118,949 m, against an armed margin of 120,200 m; "sound" at 15.5 km/s and, coasting, at
  // 60 km/s. It is the PHASE of the control tick and no property of the thrust: the merge tick was the first control
  // tick inside the join distance, which is up to a control tick of closing inside it (1,000 m at 30 km/s, 2,000 m
  // at 60, 4,000 m at 120), and the join distance leaves 800 m to the armed margin.
  for (const closing of [30_000, 60_000, 120_000]) {
    rule('merge.tickAhead', `head-on at ${closing / 1000} km/s, coasting and with the mover under thrust, in both orders of the islands: one island while the gap is still OUTSIDE THE JOIN DISTANCE, a control tick of closing at most (review 2, N5)`, async () => {
      for (const mode of ['inStep', 'burning'] as const) {
        const ticks: number[] = [];
        for (const first of ['alpha', 'beta'] as const) {
          const p = await pass(closing, 'headOn', mode, first);
          const label = `head-on ${closing} m/s ${mode}, ${first} first`;
          expect(p.closing, label).toBeGreaterThan(closing * 0.97);
          // THE PROOF: not only outside the armed margin: outside the join distance of the closing speed they have there.
          expect(p.gap, `${label}: the gap at the merge tick against the armed margin`).toBeGreaterThan(p.armedMargin);
          expect(p.gap, `${label}: the gap at the merge tick against the join distance`).toBeGreaterThan(p.joinDistance);
          // And no earlier than it must be: within a control tick of closing of the join distance (and what the burn took off the straight line).
          expect(p.gap, label).toBeLessThanOrEqual(p.joinDistance + (p.closing * 4) / TPS + 50);
          expect(p.mergeTick, label).toBeGreaterThanOrEqual(p.decidedAt);
          expect(p.together, label).toBe(true);
          ticks.push(p.mergeTick);
        }
        // The order of the islands decides nothing.
        expect(ticks[1], `head-on ${closing} m/s ${mode}`).toBe(ticks[0]);
      }
    }, 600_000);
  }

  rule('merge.thrustAhead', 'rules that leave 5 m between the join distance and the armed margin, head-on at 100 m/s, the mover at full throttle for the whole approach (it closes 6 m more than its straight line in the two seconds of the look-ahead, and its armed margin grows by 12 m): the merge tick allows for the worst-case acceleration of the rules, and the two are one island outside the armed margin of the closing speed they then have', async () => {
    const base = rulesWith({}).claim;
    const rules = rulesWith({ claim: { armedMarginBase: base.joinDistanceBase - 5 } });
    for (const first of ['alpha', 'beta'] as const) {
      const p = await pass(100, 'headOn', 'burning', first, rules, 1);
      const label = `head-on 100 m/s at full throttle, ${first} first`;
      // (The burn did close the pair faster than it came.)
      expect(p.closing, label).toBeGreaterThan(101);
      expect(p.gap, `${label}: the gap at the merge tick against the armed margin`).toBeGreaterThan(p.armedMargin);
      // The allowance is the rules' worst case over the look-ahead (a t (t / 2 + armedClosingTime), t the lead and a control tick), less what the rules leave already.
      const t = rules.claim.joinClosingTime + 4 / TPS;
      expect(p.gap, label).toBeLessThanOrEqual(p.joinDistance + rules.claim.reachAcceleration * t * (t / 2 + rules.claim.armedClosingTime) + (p.closing * 4) / TPS);
      expect(p.together, label).toBe(true);
    }
  }, 600_000);

  it('both orders of the islands, a second run and a replay of the journal: the same merge tick and the same island', async () => {
    for (const closing of [1000, 14_000]) {
      const a = await pass(closing, 'crossing', 'inStep', 'alpha');
      const again = await pass(closing, 'crossing', 'inStep', 'alpha');
      const b = await pass(closing, 'crossing', 'inStep', 'beta');
      // A second run decides the same and ends in the same island, to the bit.
      expect(again.mergeTick).toBe(a.mergeTick);
      expect(again.hash).toBe(a.hash);
      // The other order of the islands (the other craft entered and seated first): the same tick, the same gap.
      expect(b.mergeTick).toBe(a.mergeTick);
      expect(b.gap).toBeCloseTo(a.gap, 6);
      expect(b.gap).toBeGreaterThan(b.armedMargin);
      // The kept island replayed from its checkpoint at the merge tick (the other's vessels enter it by value, with
      // their seats, as journal rows) has the hash of the island that flew on.
      const live = a.rg.host.islands.get(a.kept)!;
      const replayed = replayJournal(a.rg.host.islandDeps, a.checkpoint!.bytes, a.rg.host.journalOf(a.kept, a.checkpoint!.journalIndex));
      expect(replayed.tick).toBe(live.island.tick);
      expect(replayed.hash()).toBe(live.island.hash());
    }
  }, 300_000);
});

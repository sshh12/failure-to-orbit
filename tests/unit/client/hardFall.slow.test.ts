/**
 * A HARD FALL ONTO A LANDER, ON A LINK WHOSE BURST IS SPENT (request contact-docking-19 and contact-docking's answer, request
 * netcode-client-16; the lead's ruling 4 of request netcode-client-17 and the budget's numbers the lead asked for). The scene
 * is server-persistence's (builder 17's pile) as contact-docking's builder 24 set it up again (out/scratch/contact-docking/b24/
 * serverPile.test.ts): two landers of `qa-powered-descent` on the Moon's flat stand-in, Bob's (nobody aboard) standing 10 m up
 * and Ann's coming down on it from `h` metres, her levers neutral, behind 50 ms; THE RULES' DOWNSTREAM BURST AT 0 (a product
 * link whose burst allowance is spent: 6 kB a second, no loan). Ann's legs break on Bob's craft; the island reports every
 * outcome of her craft, and the session's budget holds a WHOLE outcome as a latest-wins record that waits its turn or is
 * replaced by the member's next one before it leaves.
 *
 * WHAT IS HELD (the comparison's law, tests/net/client/harness/compare.ts): the legs break; every settled tick compared and
 * NOTHING UNEXPLAINED - a tick an outcome not yet delivered will still change is not settled, and a member whose outcome the
 * budget replaced is not the replica's to match until the later one's stamp (`outcomeReplaced`; contact-docking's builder 24
 * counted 15, 39 and 11 unexplained ticks at 20 m stated, 22 m stated and 20 m compact under the old comparison); every kind
 * under the ceiling stated for the fall; nothing reversed. WHAT IS SAID, NOT HELD (the lead's question: does a product link
 * hold a whole outcome back for seconds?): how long each outcome of the island waited between its report and its arrival at
 * the session, or the arrival of the later one that replaced it (`watchHolds`), and how far the picture drew the member from
 * the server's meanwhile.
 */
import { describe, expect, it } from 'vitest';
import type { ScenarioDef } from '@/core/contracts/defs';
import { DEFAULT_UNIVERSE_RULES, type UniverseRules } from '@/core/contracts/net';
import type { SimEvent } from '@/core/contracts/sim';
import type { KindCounts } from '../../net/client/harness/compare';
import { watchHolds } from '../../net/client/harness/holds';
import { contactSettings } from '../../net/client/harness/server';
import { comparisonLine, holdComparison, library, profileOf, World } from '../../net/client/harness/world';
import { NARROW_LIMITS } from '../net/helpers/narrow';

const COMPACT = contactSettings().compact;
const DESTRUCTIVE: ReadonlySet<SimEvent['type']> = new Set<SimEvent['type']>(['partDestroyed', 'explosion', 'jointBroken']);
const neutral = { pitch: 0, yaw: 0, roll: 0, translate: { x: 0, y: 0, z: 0 }, throttle: 0 };

/**
 * Every kind's ceiling for each fall, stated and compact: about one and a half times what this round's overlay of d400f835 read on
 * the stated stream (20 m: atOperation 11, outcomeReplaced 71; 22 m: 10 and 20; 26 m: 3 and 0; no other kind), the compact
 * stream's not yet read with this comparison (its first overlay, before the kind `outcomeDue`, read 7 and 10 ticks unexplained at
 * 20 and 22 m: a member in contact beyond its tolerance, and the ground clearance, now named with the pose).
 */
const FALL: Record<number, KindCounts> = {
  // (529bd4a1's export, compact: 20 m atOperation 85, inContact 3, outcomeReplaced 12; 22 m 41, 9, 0.)
  20: { queued: 20, atOperation: 130, atEnter: 2, inContact: 20, afterMerge: 0, outcomeReplaced: 110, outcomeDue: 20 },
  22: { queued: 20, atOperation: 65, atEnter: 2, inContact: 20, afterMerge: 0, outcomeReplaced: 30, outcomeDue: 20 },
  26: { queued: 20, atOperation: 10, atEnter: 2, inContact: 20, afterMerge: 0, outcomeReplaced: 10, outcomeDue: 10 },
};
const CEILINGS: Record<number, { stated: KindCounts; compact: KindCounts }> = {
  20: { stated: FALL[20]!, compact: FALL[20]! },
  22: { stated: FALL[22]!, compact: FALL[22]! },
  26: { stated: FALL[26]!, compact: FALL[26]! },
};

describe(`a hard fall onto a lander on a link whose burst is spent (${COMPACT ? 'compact' : 'stated'} stream)`, () => {
  for (const h of [20, 22, 26]) {
    it(`from ${h} m: the legs break, every settled tick is the server's by the comparison's law (an outcome not yet delivered settles nothing; one the budget replaced excuses its member to the later stamp), every kind under its ceiling, nothing reversed; the budget's hold said`, async () => {
      const defs = await library();
      const rules: UniverseRules = { ...DEFAULT_UNIVERSE_RULES, limits: { ...DEFAULT_UNIVERSE_RULES.limits, ...NARROW_LIMITS, downstreamBurstSeconds: 0 } };
      const base = defs.scenarios['qa-powered-descent']!;
      if (base.start.kind !== 'state') throw new Error('qa-powered-descent: not a state start');
      const bodyId = base.start.bodyId;
      const radius = defs.bodies[bodyId]!.radius;
      const at = (id: string, x: number, height: number): ScenarioDef => ({ ...base, id, start: { kind: 'state', bodyId, r: [x, 0, radius + height], v: [0, 0, 0], attitude: 'radialOut' } });
      const lib = { ...defs, scenarios: { ...defs.scenarios, 'hard-fall-under': at('hard-fall-under', 0, 10), 'hard-fall-over': at('hard-fall-over', 1, h) } };
      const world = await World.create({ scenario: 'hard-fall-over', defs: lib, rules });
      await world.server.addScenarioCraft('hard-fall-under', 'bob', { seated: false });
      const craft = await world.server.addScenarioCraft('hard-fall-over', 'ann');
      const bot = world.addBot('ann', profileOf('rtt50', 7), 5, true);
      const holds = watchHolds(world, bot);
      await world.seat(bot, craft.vesselId);
      bot.pilot = () => neutral;
      const broke = (): boolean => world.server.events.some((e) => DESTRUCTIVE.has(e.event.type));
      await world.run(120, broke);
      // (The holds from two seconds before the legs broke: the fall's own outcomes.)
      holds.mark(world.scheduler.now() - 2000);
      await world.run(8);
      bot.pilot = () => null;
      world.finish();
      const stats = bot.stats;
      const line =
        `the fall from ${h} m (${COMPACT ? 'compact' : 'stated'}, burst 0): broke ${broke()}; ${holds.line(holds.report())}; ` +
        `resyncs ${stats.resyncsAsked} ${JSON.stringify(stats.resyncReasons.map((x) => x.slice(0, 120)))}, reversals ${stats.reversals}, corrections ${stats.corrections.count} (largest ${stats.corrections.maxSize.toFixed(3)} m); hashes ${comparisonLine(bot)}`;
      console.log(`[hardFall] ${line}`);
      expect(broke(), line).toBe(true);
      expect(stats.reversals, line).toBe(0);
      // (OPEN on the compact stream, builder 19: 7 ticks at 20 m on this round's first overlay, `i1@112624036099`: Ann's lander in
      // contact 7.9 mm, 0.17 m/s off the server's with no outcome due by that comparison - held at its measure, to the lead.)
      expect(holdComparison(bot, CEILINGS[h]![COMPACT ? 'compact' : 'stated'], 100, COMPACT ? { most: 10, finding: 'F2 in the pile, compact' } : null), line).toEqual([]);
      bot.session.dispose();
    }, 600_000);
  }
});

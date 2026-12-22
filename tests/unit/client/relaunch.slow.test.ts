/**
 * A TOUCHDOWN, A STAND AND A LIFT-OFF, COMPARED BY MEMBER (review 2's finding 5; the lead's ruling 5 of request
 * netcode-client-17; contact-docking's 7a2cd117, request contact-docking-21: THE SLEEP AND THE WAKE ARE TOLD AT THEIR TICK, and a
 * predicting island counts the rest by the server's rule). The reviewer's probe (out/scratch/netcode-client-review-2/probes/
 * relaunch.test.ts) taken into the suite: the package's powered descent of `qa-powered-descent` (the scripted mission pilot of
 * tests/net/client/harness/flights.ts) behind 150 ms, on the harness's server or the product's shard rig (`NET_SERVER=rig`); the
 * lander STANDS ten seconds (the server puts it to sleep), the pilot opens the throttle for four (the craft wakes and lifts off)
 * and closes it; eight seconds of coast. On e8d0ce16 the reviewer found the replica stepping the craft on for 1,866 steps after
 * the server's sleep (2 mm, 1 mm/s; `cannotRail` 1,449), every such tick called `resting` by the comparison of then.
 *
 * WHAT IS HELD: the descent lands; every settled tick of the whole flight the server's by the comparison's law (no kind names a
 * rest count any more: a landed craft is the server's to the bit, its count included), every kind under its ceiling; nothing
 * asked or reversed. SAID: the replica's `schedule.cannotRail` (a craft that sleeps on the server and is integrated by the
 * replica cannot follow the server's runs: it has no cause after a sleep told at its tick), at each stage of the flight.
 */
import { describe, expect, it } from 'vitest';
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import type { SimEvent } from '@/core/contracts/sim';
import { createMissionPilot } from '@/pilot';
import { buildSurfaceTargets } from '@/sim/nav';
import type { KindCounts } from '../../net/client/harness/compare';
import { contactSettings, type InProcessServer } from '../../net/client/harness/server';
import { makeShardRig } from '../../net/client/harness/shard';
import { comparisonLine, holdComparison, library, profileOf, World, type WorldServer } from '../../net/client/harness/world';
import { ON_RIG } from './dockScene';

const COMPACT = contactSettings().compact;
const STAND = 10;
const BURN = 4;
const AFTER = 8;
const still = (throttle: number) => ({ pitch: 0, yaw: 0, roll: 0, translate: { x: 0, y: 0, z: 0 }, throttle });

/** Every kind's ceiling for the flight, by server and stream. */
/**
 * (The harness, stated, on this round's overlay of d400f835: 30,916 settled ticks compared, 16,908 of them `queued` - the
 * pilot's lever samples wait in the server's queue at nearly every tick - and no other kind, nothing unexplained: the ceilings
 * are that and a fifth more; on the rig, where every tick is hashed, twice it. `outcomeDue` 0: no outcome of a lone lander is
 * due outside its own tick's.)
 */
const RELAUNCH: KindCounts = { queued: 20_500, atOperation: 20, atEnter: 2, inContact: 0, afterMerge: 0, outcomeReplaced: 0, outcomeDue: 0 };
const RELAUNCH_RIG: KindCounts = { ...RELAUNCH, queued: 41_000 };
const CEILINGS: Record<'harness' | 'rig', { stated: KindCounts; compact: KindCounts }> = {
  harness: { stated: RELAUNCH, compact: RELAUNCH },
  rig: { stated: RELAUNCH_RIG, compact: RELAUNCH_RIG },
};

describe(`a touchdown, a stand of ${STAND} s and a lift-off, behind 150 ms (${ON_RIG ? 'the shard rig' : 'the harness'}, ${COMPACT ? 'compact' : 'stated'})`, () => {
  it('the lander lands, sleeps on the server, wakes at its lift-off and flies on: every settled tick the server\'s by member, every kind under its ceiling, nothing asked or reversed', async () => {
    const defs = await library();
    const base = defs.scenarios['qa-powered-descent']!;
    const scenario: ScenarioDef = { ...base, id: 'net-relaunch', milestones: [] };
    const lib: DefLibrary = { ...defs, scenarios: { ...defs.scenarios, [scenario.id]: scenario } };
    type Server = WorldServer & Pick<InProcessServer, 'addScenarioCraft' | 'host'>;
    let world: World<Server>;
    if (ON_RIG) {
      const rig = await World.on({ scenario: scenario.id, defs: lib }, makeShardRig);
      await rig.server.start();
      world = rig;
    } else world = await World.create({ scenario: scenario.id, defs: lib });
    const craft = await world.server.addScenarioCraft(scenario.id, 'ann', { seated: scenario.start.kind === 'pad' });
    const bot = world.addBot('ann', profileOf('rtt150', 3), 5, true);
    // (Whether the server's island put her craft to sleep, and when it woke it: the ticks.)
    const holds = { slept: null as number | null, woke: null as number | null };
    world.server.host.taps.push({
      advanced: (islandId) => {
        const island = world.server.host.islands.get(islandId)?.island;
        const v = island?.member(craft.vesselId)?.vessel;
        if (!island || !v) return;
        if (v.hold === 'asleep' && holds.slept === null) holds.slept = island.tick;
        if (v.hold !== 'asleep' && holds.slept !== null && holds.woke === null) holds.woke = island.tick;
      },
    });
    await world.seat(bot, craft.vesselId);
    bot.session.setFlight({ surfaceTargets: buildSurfaceTargets(lib, scenario), liftoffUt: scenario.startUt });
    const pilot = createMissionPilot(lib, scenario, { physicsWarp: false });
    const shown = new Set<SimEvent['type']>();
    let prevUt = bot.session.peek().simUt;
    let arrived = false;
    let mode: 'descent' | 'stand' | 'burn' | 'coast' = 'descent';
    bot.pilot = (s, commands) => {
      if (mode === 'descent') {
        if (arrived || pilot.failure !== null) return null;
        const controls = pilot.update(s, commands, s.simUt - prevUt);
        prevUt = s.simUt;
        return controls;
      }
      return still(mode === 'burn' ? 1 : 0);
    };
    bot.onFrame = (snapshot) => {
      for (const e of snapshot.events) shown.add(e.type);
      if (!arrived && pilot.phase === 'surface' && shown.has('touchdown')) arrived = true;
    };
    await world.run(1200, () => arrived || pilot.failure !== null);
    const lines: string[] = [`the descent: ${arrived ? 'LANDED' : `NOT LANDED (${pilot.failure ?? pilot.phase})`} at ${(world.scheduler.now() / 1000).toFixed(1)} s`];
    const at = (label: string): void => {
      const rs = bot.session.replica.stats;
      const st = bot.stats;
      lines.push(`${label}: hashes ${comparisonLine(bot)}; resyncs ${st.resyncsAsked} ${JSON.stringify(st.resyncReasons.map((x) => x.slice(0, 140)))}, islands entered ${st.enters}, corrections ${st.corrections.count} (largest ${st.corrections.maxSize.toExponential(2)} m), cannotRail ${rs.schedule.cannotRail}, beyondRing ${rs.schedule.beyondRing}, slow checked ${rs.slowChecked} differed ${rs.slowDiffered}`);
    };
    at('at the touchdown');
    mode = 'stand';
    await world.run(STAND);
    at(`after standing ${STAND} s`);
    mode = 'burn';
    await world.run(BURN);
    at(`after ${BURN} s of full throttle`);
    mode = 'coast';
    await world.run(AFTER);
    bot.pilot = () => null;
    await world.run(3);
    world.finish();
    at(`${AFTER} s after the engine was closed, the flight ended`);
    lines.push(`the server's island put her craft to sleep at ${holds.slept ?? 'NEVER'} and woke it at ${holds.woke ?? 'NEVER'}`);
    const line = lines.join('\n  ');
    console.log(`[relaunch ${ON_RIG ? 'rig' : 'harness'} ${COMPACT ? 'compact' : 'stated'}]\n  ${line}`);
    expect(arrived, line).toBe(true);
    expect(holds.slept, line).not.toBeNull();
    expect(holds.woke, line).not.toBeNull();
    expect(bot.stats.resyncsAsked, line).toBe(0);
    expect(bot.stats.reversals, line).toBe(0);
    expect(holdComparison(bot, CEILINGS[ON_RIG ? 'rig' : 'harness'][COMPACT ? 'compact' : 'stated'], 1000), line).toEqual([]);
    bot.session.dispose();
  }, 1_080_000);
});

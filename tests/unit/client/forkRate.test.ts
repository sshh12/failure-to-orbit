/**
 * A PILOT's FIRST CHANGE OF RATE AWAY FROM THE LIVE CLOCK (filed by server-persistence's builder 20 from a
 * two-pilot flight on the stack). Since the server's directory states `shared: true` (5836f1e9), her first change forks her ship
 * onto a clock of her own (src/universe/timeRules.ts `setRate` -> `forkVessel`): the clock's word names the change PENDING the
 * rules' lead ahead, and HER ISLAND IS SENT WHOLE with the change's `rate` input in its queue - no `input` operation carries it.
 * The replica held the word against the operations alone (`checkRateWords`), counted it `unmatched` and ASKED FOR THE ISLAND
 * AGAIN, though the island it was sent held the very input. Her second change (on her own clock) is carried as ever.
 *
 * THE FLIGHT: Ann alone in a low orbit (cruise.test's scene), behind 150 ms, on the harness's server or the product's shard rig
 * (`NET_SERVER=rig`), on the contact stream of the run; she asks 2x (warp level 1), flies three seconds, asks 1x, flies three.
 * WHAT IS HELD: no island asked for, no word unmatched or contradicted, nothing reversed, both changes taken (the replica at 1x at
 * the end); and the case flies the request's path where the server forks: a word whose input came in an island's queue
 * (`rateWords.entered`) - on the rig, where the shard states `shared`. The harness's count is said.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import { contactSettings, type InProcessServer } from '../../net/client/harness/server';
import { makeShardRig } from '../../net/client/harness/shard';
import { library, profileOf, World, type WorldServer } from '../../net/client/harness/world';
import { ON_RIG } from './dockScene';

const COMPACT = contactSettings().compact;
let defs: DefLibrary;

beforeAll(async () => {
  const base = await library();
  const scenario: ScenarioDef = { ...base.scenarios['qa-leo']!, id: 'net-leo', milestones: [] };
  defs = { ...base, scenarios: { ...base.scenarios, [scenario.id]: scenario } };
});

describe(`a pilot's first change of rate away from the live clock (${ON_RIG ? 'the shard rig' : 'the harness'}, ${COMPACT ? 'compact' : 'stated'})`, () => {
  it('2x and back to 1x: the change\'s input that came in the queue of the island sent is the word\'s - nothing asked, nothing unmatched, nothing reversed', async () => {
    type Server = WorldServer & Pick<InProcessServer, 'addScenarioCraft' | 'host'>;
    let world: World<Server>;
    if (ON_RIG) {
      const rig = await World.on({ scenario: 'net-leo', defs }, makeShardRig);
      await rig.server.start();
      world = rig;
    } else world = await World.create({ scenario: 'net-leo', defs });
    const craft = await world.server.addScenarioCraft('net-leo', 'ann', { seated: false });
    const bot = world.addBot('ann', profileOf('rtt150', 5));
    await world.seat(bot, craft.vesselId);
    await world.run(1);
    const s = bot.session;
    const enters0 = bot.stats.enters;
    const up = s.commands.setWarpLevel(1);
    await world.run(3);
    const rateUp = s.peek().time!.rate;
    const down = s.commands.setWarpLevel(0);
    await world.run(3);
    world.finish();
    const w = s.replica.stats.rateWords;
    const line = `asked 2x ${JSON.stringify(up)} -> rate ${rateUp}, 1x ${JSON.stringify(down)} -> rate ${s.peek().time!.rate}; islands entered ${bot.stats.enters - enters0} after the first ask; the words ${JSON.stringify(w)}; resyncs ${bot.stats.resyncsAsked} ${JSON.stringify(bot.stats.resyncReasons.map((x) => x.slice(0, 160)))}; reversals ${bot.stats.reversals}; replays ${JSON.stringify(s.replica.stats.rollbackCauses)}`;
    console.log(`[forkRate ${ON_RIG ? 'rig' : 'harness'} ${COMPACT ? 'compact' : 'stated'}] ${line}`);
    expect(up.ok, line).toBe(true);
    expect(rateUp, line).toBe(2);
    expect(s.peek().time!.rate, line).toBe(1);
    expect(bot.stats.resyncsAsked, line).toBe(0);
    expect(w.unmatched, line).toBe(0);
    expect(w.contradicted, line).toBe(0);
    expect(bot.stats.reversals, line).toBe(0);
    if (ON_RIG) expect(w.entered, line).toBeGreaterThan(0);
    s.dispose();
  }, 300_000);
});

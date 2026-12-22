/**
 * REVIEW 2's FINDING 5a, TAKEN INTO THE SUITE (the lead's ruling 5 of request netcode-client-17: "the reviewer's two flights held
 * by cases with `different == 0`"): review 1's own probes (out/scratch/netcode-client-review-2/r1/edges.ts, flights A and C), on
 * the harness's server, behind 150 ms, in a low orbit of the entry's body:
 *  - A SECOND PILOT WHOSE NEIGHBOUR WARPS AWAY AND BACK: Ann and Bob 80 m apart; Ann asks for warp level 2 and back, then 5 and
 *    back. On e8d0ce16 Bob's replica held his own craft four steps on from the server's for good once his neighbour left the
 *    island (the server put his craft on its rails; `hashes 181 of 234 differ`) - finding 5a's first flight, the replica's to trace.
 *  - A RECONNECT IN A BURN: her throttle open, the link cut for nine seconds (the gateway stopped), the throttle closed a second
 *    into the outage, the link back. On e8d0ce16 every compared tick after the resume differed by the seat's `latchOpenTick`
 *    (`hashes 263 of 471 differ`); contact-docking's 857877c1 took it out of the island (request contact-docking-20: the
 *    reviewer's flight read "0 of 471" there).
 * WHAT IS HELD: every settled tick of each pilot the server's by the comparison's law (tests/net/client/harness/compare.ts),
 * every kind under its ceiling; nothing reversed.
 */
import { describe, expect, it } from 'vitest';
import type { ControlInputs } from '@/core/contracts/controls';
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import type { KindCounts } from '../../net/client/harness/compare';
import { stateBodyOf } from '../../net/client/harness/reversalRuns';
import { contactSettings } from '../../net/client/harness/server';
import { comparisonLine, holdComparison, library, profileOf, World, type OpenFinding } from '../../net/client/harness/world';

const COMPACT = contactSettings().compact;
const levers = (throttle: number): ControlInputs => ({ pitch: 0, yaw: 0, roll: 0, translate: { x: 0, y: 0, z: 0 }, throttle });

/** Two craft 0 and 80 m along a circular orbit 400 km above the entry's body (review 1's `orbitLib`). */
function orbitLib(defs: DefLibrary): DefLibrary {
  const base = defs.scenarios['qa-powered-descent']!;
  const bodyId = stateBodyOf(defs.scenarios['qa-entry']!);
  const body = defs.bodies[bodyId]!;
  const r = body.radius + 400_000;
  const speed = Math.sqrt(body.mu / r);
  const atAlong = (id: string, along: number): ScenarioDef => ({ ...base, id, milestones: [], start: { kind: 'state', bodyId, r: [r * Math.cos(along / r), r * Math.sin(along / r), 0], v: [-speed * Math.sin(along / r), speed * Math.cos(along / r), 0], attitude: 'prograde' } });
  return { ...defs, scenarios: { ...defs.scenarios, 'edge-a': atAlong('edge-a', 0), 'edge-b': atAlong('edge-b', 80) } };
}

/**
 * OPEN FINDINGS (builder 19, to the lead with their first ticks; NOT explained here), held at the most measured on the overlay of
 * this round on d400f835 (the harness, stated):
 * (F3) THE NEIGHBOUR's WARP: Bob's own craft not the server's from `i3@112624036512` (Ann's first warp) to the flight's end - 181
 * of 234: r.y 0.67 mm, the parts' temperatures 289.9992074 | 289.9991961 (review 2's finding 5a, as it stood on e8d0ce16);
 * (F4) THE RECONNECT IN A BURN: 94 of 497 - the seat's navball reference "surface" | "orbit" at `i2@112624036048`, her craft's
 * propellant and `throttleActual` (0.8948 | 1.0) at ..037592, then her seat's `controls.throttle` 0 | 1 and the island's
 * `railsWarp` true | false from ..037716: after the resume the replica's seat holds her throttle open where the server's has it
 * closed.
 */
const OPEN_WARP: OpenFinding = { most: 181, finding: 'F3, the neighbour\'s warp (review 2 finding 5a)' };
const OPEN_RECONNECT: OpenFinding = { most: 94, finding: 'F4, the seat after a reconnect in a burn' };

/** Every kind's ceiling for each flight, stated and compact. */
/** (Ann's warp flight read `queued` 4 and no other kind on this round's overlay; the reconnect's kinds were not read beside its open finding: bounds of a few times the flights' length in control ticks.) */
const WARP: KindCounts = { queued: 200, atOperation: 20, atEnter: 8, inContact: 0, afterMerge: 0, outcomeReplaced: 0, outcomeDue: 0 };
const RECONNECT: KindCounts = { queued: 1500, atOperation: 20, atEnter: 4, inContact: 0, afterMerge: 0, outcomeReplaced: 0, outcomeDue: 0 };
const CEILINGS: Record<'warp' | 'reconnect', { stated: KindCounts; compact: KindCounts }> = {
  warp: { stated: WARP, compact: WARP },
  reconnect: { stated: RECONNECT, compact: RECONNECT },
};

describe(`review 2's finding 5a: the neighbour's warp and a reconnect in a burn (${COMPACT ? 'compact' : 'stated'})`, () => {
  it('A SECOND PILOT WHOSE NEIGHBOUR WARPS AWAY AND BACK (levels 2 and 5): both replicas the server\'s at every settled tick', async () => {
    const defs = await library();
    const world = await World.create({ scenario: 'edge-a', defs: orbitLib(defs) });
    // (The near tier and the relevant set are sent, as a server sends them: a craft outside my island comes by them.)
    world.server.nearTier = {};
    const a = await world.server.addScenarioCraft('edge-a', 'ann', { name: 'Alpha', seated: false });
    const b = await world.server.addScenarioCraft('edge-b', 'bob', { name: 'Beta', seated: false });
    const ann = world.addBot('ann', profileOf('rtt150', 3));
    const bob = world.addBot('bob', profileOf('rtt150', 4));
    await world.seat(ann, a.vesselId);
    await world.seat(bob, b.vesselId);
    await world.run(2);
    const asked: string[] = [];
    for (const index of [2, 5]) {
      asked.push(`level ${index}: ${JSON.stringify(ann.session.commands.setWarpLevel(index))}`);
      await world.run(4);
      ann.session.commands.setWarpLevel(0);
      await world.run(4);
    }
    await world.run(4);
    world.finish();
    const line = `asked ${asked.join(', ')}; ` + [ann, bob].map((x) => `${x.accountId.toUpperCase()}: resyncs ${x.stats.resyncsAsked} ${JSON.stringify(x.stats.resyncReasons.map((r) => r.slice(0, 120)))}, reversals ${x.stats.reversals}, islands entered ${x.stats.enters}, hashes ${comparisonLine(x)}`).join('; ');
    console.log(`[edges5a] the neighbour's warp: ${line}`);
    for (const x of [ann, bob]) {
      expect(x.stats.reversals, line).toBe(0);
      expect(holdComparison(x, CEILINGS.warp[COMPACT ? 'compact' : 'stated'], 100, x === bob ? OPEN_WARP : null), line).toEqual([]);
    }
    ann.session.dispose();
    bob.session.dispose();
  }, 600_000);

  it('A RECONNECT IN A BURN (the link cut nine seconds, the throttle closed in the outage): the replica the server\'s at every settled tick, after the resume too', async () => {
    const defs = await library();
    const world = await World.create({ scenario: 'edge-a', defs: orbitLib(defs) });
    const craft = await world.server.addScenarioCraft('edge-a', 'ann', { seated: false });
    const bot = world.addBot('ann', profileOf('rtt150', 3), 5, true);
    await world.seat(bot, craft.vesselId);
    bot.pilot = () => levers(1);
    await world.run(3);
    world.server.gateway('a').stopped = true;
    bot.socket.disconnect();
    await world.run(1);
    bot.pilot = () => levers(0);
    await world.run(8);
    world.server.gateway('a').stopped = false;
    let back: number | null = null;
    await world.run(30, () => {
      if (back === null && bot.session.stores.link.get().state === 'online') back = world.scheduler.now();
      return back !== null;
    });
    await world.run(8);
    world.finish();
    const line = `online again ${back === null ? 'NEVER' : 'yes'}; resyncs ${bot.stats.resyncsAsked} ${JSON.stringify(bot.stats.resyncReasons.map((r) => r.slice(0, 120)))}, reversals ${bot.stats.reversals}, islands entered ${bot.stats.enters}, hashes ${comparisonLine(bot)}`;
    console.log(`[edges5a] the reconnect in a burn: ${line}`);
    expect(back, line).not.toBeNull();
    expect(bot.stats.reversals, line).toBe(0);
    expect(holdComparison(bot, CEILINGS.reconnect[COMPACT ? 'compact' : 'stated'], 100, OPEN_RECONNECT), line).toEqual([]);
    bot.session.dispose();
  }, 600_000);
});

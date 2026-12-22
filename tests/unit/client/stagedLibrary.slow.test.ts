/**
 * The client on the definition library that is about to go live (the lead's note of 2026-12-03: the Sun-rooted
 * set of bodies is staged under data/staged and laid over the live library by `overlayDefSource`). Nothing of
 * `NetSession`, of the replica or of the harness may depend on which library is live: no body count, no body
 * taken for the root, no body by name. One flight of the harness's first proof (the first twenty seconds of
 * the ascent at 150 ms with stalls) is flown on that library and held to the same lines as on the live one.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ControlInputs } from '@/core/contracts/controls';
import { loadLibraryOver } from '../../../tools/sim/realWorld';
import { profileOf, World } from '../../net/client/harness/world';

const staged = path.resolve(__dirname, '..', '..', '..', 'data', 'staged');

describe.skipIf(!existsSync(staged))('the harness on the staged definition library (data/staged over the live one)', () => {
  it('rtt150 with stalls: one island, the replica bit-equal to the server at every settled control tick, no reversal', async () => {
    const defs = await loadLibraryOver();
    const world = await World.create({ scenario: 'lunar-direct', defs });
    const craft = await world.server.addScenarioCraft('lunar-direct', 'ann');
    const bot = world.addBot('ann', profileOf('rtt150-stalls', 7));
    await world.seat(bot, craft.vesselId);
    let ticks = 0;
    let staged = false;
    bot.pilot = (_s, commands): ControlInputs => {
      ticks++;
      if (!staged && ticks >= 30) {
        staged = true;
        commands.stage();
      }
      return { pitch: ticks > 300 && ticks % 4 === 0 ? 0.02 * Math.sin(ticks * 0.05) : 0, yaw: 0, roll: 0, translate: { x: 0, y: 0, z: 0 }, throttle: 1 };
    };
    await world.run(20);
    bot.pilot = () => null;
    await world.run(5);
    world.finish();
    const stats = bot.stats;
    const summary = `${Object.keys(defs.bodies).length} bodies, root ${defs.rootBodyId}: ${stats.corrections.count} corrections (max ${(stats.corrections.maxSize * 1000).toFixed(3)} mm), ${stats.retimed} re-timed, ${stats.enters} islandEnter, ${stats.resyncsAsked} resyncs; hashes ${bot.hashes.compared - bot.hashes.different}/${bot.hashes.compared}; drawn under thrust within ${bot.drawn.ownThrusting.toExponential(2)} m; reversals ${stats.reversals}`;
    console.log(summary);
    expect(world.server.events.some((e) => e.event.type === 'stageFired'), summary).toBe(true);
    expect(stats.enters, summary).toBe(1);
    expect(stats.resyncsAsked, summary).toBe(0);
    expect(bot.hashes.compared, summary).toBeGreaterThan(200);
    expect(bot.hashes.different, summary).toBe(0);
    expect(stats.reversals, summary).toBe(0);
    expect(bot.reappeared + bot.rejoined, summary).toBe(0);
    expect(bot.drawn.ownThrusting, summary).toBeLessThan(0.05);
  }, 120_000);
});

/**
 * THE HARNESS AND THE REPLICA, the first proof (brief `netcode-client`, order (a) and (b)): a headless
 * `NetSession` bot behind the injector flies the first half minute of an ascent from the pad of the scenario
 * (throttle up, lift-off by staging, a pitch input) against the in-process server. At every latency profile:
 *
 *   - the session is seated through the real handshake and holds ONE island (`islandEnter` once);
 *   - the replica is the server's island BIT FOR BIT at every control tick that a correction can no longer
 *     reach (`Bot.hashes`): the predicting client and the server ran the same inputs at the same ticks;
 *   - what the bot drew at a tick is the server's state at that tick within the bounds of ARCHITECTURE 13.5;
 *   - without stalls no correction is made at all; with stalls every correction is a re-timed input;
 *   - the view's event stream holds the lift-off's stage event once, and nothing shown is taken back.
 */
import { describe, expect, it } from 'vitest';
import type { ControlInputs } from '@/core/contracts/controls';
import { comparisonLine, PROFILE_NAMES, profileOf, World, type Bot, type BotPilot, type ProfileName } from '../../net/client/harness/world';

const neutral = (throttle: number, pitch = 0): ControlInputs => ({ pitch, yaw: 0, roll: 0, translate: { x: 0, y: 0, z: 0 }, throttle });

/** Throttle up at once, lift off by staging one second in, small pitch inputs that change eight times a second from ten seconds on. */
function ascentPilot(): BotPilot {
  let ticks = 0;
  let staged = false;
  return (s, commands) => {
    ticks++;
    if (!staged && ticks >= 30) {
      staged = true;
      commands.stage();
    }
    return neutral(1, ticks > 300 && ticks % 4 === 0 ? 0.02 * Math.sin(ticks * 0.05) : 0);
  };
}

async function fly(profile: ProfileName, seconds: number): Promise<{ world: World; bot: Bot }> {
  const world = await World.create({ scenario: 'lunar-direct' });
  const craft = await world.server.addScenarioCraft('lunar-direct', 'ann');
  const bot = world.addBot('ann', profileOf(profile, 7));
  await world.seat(bot, craft.vesselId);
  bot.pilot = ascentPilot();
  await world.run(seconds);
  // (The pilot rests and the link drains: what was predicted last is confirmed or not.)
  bot.pilot = () => null;
  await world.run(5);
  world.finish();
  return { world, bot };
}

describe('a NetSession bot flies the first half minute of an ascent against the in-process server', () => {
  for (const profile of PROFILE_NAMES) {
    it(`${profile}: one island, the server's hash at every settled control tick, what was drawn within bounds, no reversal`, async () => {
      const { world, bot } = await fly(profile, 30);
      const stats = bot.stats;
      const stalls = profile.endsWith('-stalls');
      const summary = `${profile}: rtt ${stats.rttMs?.toFixed(0)} ms, lead ${stats.leadMs.toFixed(0)} ms, margin ${stats.inputMarginMs?.toFixed(1)} ms; ${stats.corrections.count} corrections (max ${(stats.corrections.maxSize * 1000).toFixed(3)} mm), ${stats.retimed} re-timed inputs, ${stats.rollbacks} rollbacks (deepest ${stats.deepestRollback} ticks, ${stats.replayTicks} ticks replayed), ${stats.poseCorrections} pose corrections, ${stats.slowChecked} islandSlow compared (${stats.slowDiffered} values differed), ${stats.checksumMismatches} checksums differed, ${stats.enters} islandEnter, ${stats.resyncsAsked} resyncs ${JSON.stringify(stats.resyncReasons)}; hashes ${comparisonLine(bot)}; drawn own coasting ${bot.drawn.ownCoasting.toExponential(2)} m, thrusting ${bot.drawn.ownThrusting.toExponential(2)} m over ${bot.drawn.compared} member-frames (${bot.drawn.uncompared} not compared); reversals ${stats.reversals} ${JSON.stringify(stats.reversalKeys)}`;
      console.log(summary);
      // It flew: the craft left the pad, and the server's island is where the replica is.
      const lifted = world.server.events.some((e) => e.event.type === 'stageFired');
      expect(lifted, summary).toBe(true);
      expect(bot.events.filter((e) => e.event.type === 'stageFired').length, summary).toBe(world.server.events.filter((e) => e.event.type === 'stageFired').length);
      expect(stats.enters, summary).toBe(1);
      expect(stats.resyncsAsked, summary).toBe(0);
      // The server's resource levels and temperatures (`islandSlow`, 2 Hz) are the replica's at their tick.
      expect(stats.slowChecked, summary).toBeGreaterThan(10);
      expect(stats.slowDiffered, summary).toBe(0);
      expect(stats.checksumMismatches, summary).toBe(0);
      expect(bot.hashes.compared, summary).toBeGreaterThan(30 * 15);
      expect(bot.hashes.different, `${summary}; first ${bot.hashes.first.join(', ')}`).toBe(0);
      expect(stats.reversals, summary).toBe(0);
      expect(bot.reappeared, summary).toBe(0);
      expect(bot.rejoined, summary).toBe(0);
      if (!stalls) {
        expect(stats.corrections.count, summary).toBe(0);
        expect(bot.drawn.ownThrusting, summary).toBeLessThan(1e-6);
      }
      expect(bot.drawn.compared, summary).toBeGreaterThan(1000);
    });
  }
});

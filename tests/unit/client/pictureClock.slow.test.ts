/**
 * THE PICTURE's CLOCK NEVER GOES BACK (review 2's finding 11; the lead's second item of builder 22's round: "a replica's clock
 * never goes back").
 *
 * WHAT THE REVIEW SAW: once a flight, in a third of the flights of the profile `rtt300-stalls`, the picture's clock (`myTick`, the
 * replica's island's tick) went back 7 to 13 ticks: every vessel of that frame drawn a tenth of a second earlier than in the frame
 * before. TRACED BY BUILDER 21 (out/scratch/netcode-client/b21/probes/f11clock.test.ts, seed 1023): `advance` restored the ring
 * for an outcome that ENDS THE ISLAND's LAST MEMBER and replayed from there - and `run` stands an island that holds no member
 * where it is (it moves nothing, and its ground is not asked for: builder 14, request netcode-client-11), so the replay stood at
 * the outcome's tick, 7 ticks below the tick the replica had stood at and the picture had drawn.
 *
 * THE LINE: AN ISLAND THAT HOLDS NO MEMBER STANDS WHERE THE REPLICA STOOD, NEVER LOWER (`PredictingReplica.tick`): a replay or
 * an island sent again that leaves the island empty below that tick leaves the replica's tick, and the picture's, where it was.
 * Held here at the session over the seeds the review named (1023 and 231, staging at rtt300-stalls), by frame: the picture's
 * tick and the replica's never lower than in the frame before. (Every offset of the ring at which an island's last member can
 * end inside a replay: tests/unit/client/replica.test.ts, "AN ISLAND WHOSE LAST MEMBER ENDS INSIDE A REPLAY".)
 */
import { describe, expect, it } from 'vitest';
import type { SimSnapshot } from '@/core/contracts/sim';
import { reversalRun, runOf } from '../../net/client/harness/reversalRuns';
import { library, type Bot, type World } from '../../net/client/harness/world';

describe('the picture\'s clock never goes back (review 2\'s finding 11)', () => {
  it.each([1023, 231])('SEED %i (staging at rtt300-stalls): no frame draws an earlier tick than the frame before, and the replica never stands lower than it stood', async (seed) => {
    const defs = await library();
    let frames = 0;
    let pictureBack = 0;
    let replicaBack = 0;
    let emptied = 0;
    const where: string[] = [];
    const r = await reversalRun(defs, seed, {
      watch: (world: World, bot: Bot) => {
        let prevTick: number | null = null;
        let prevReplica: number | null = null;
        let hadMembers = true;
        return () => {
          const s: SimSnapshot | null = bot.last;
          const replica = bot.session.replica;
          if (!s || !s.time || !replica.island) return;
          frames++;
          const members = replica.island.members.length;
          if (hadMembers && members === 0) emptied++;
          hadMembers = members > 0;
          if (prevTick !== null && s.time.myTick < prevTick) {
            pictureBack++;
            if (where.length < 4) where.push(`the picture's clock ${prevTick} -> ${s.time.myTick} at ${world.scheduler.now().toFixed(0)} ms (members ${members})`);
          }
          if (prevReplica !== null && replica.tick < prevReplica) {
            replicaBack++;
            if (where.length < 4) where.push(`the replica ${prevReplica} -> ${replica.tick} at ${world.scheduler.now().toFixed(0)} ms (members ${members})`);
          }
          prevTick = s.time.myTick;
          prevReplica = replica.tick;
        };
      },
    });
    const line = `seed ${seed} (${runOf(seed).kind}, ${runOf(seed).profile}): ${frames} frames, the picture's clock back ${pictureBack} time(s), the replica's ${replicaBack}; the island emptied ${emptied} time(s); reversals ${r.reversals}, resyncs ${r.resyncsAsked} ${JSON.stringify(where)}`;
    console.log(line);
    expect(runOf(seed).profile, line).toBe('rtt300-stalls');
    expect(frames, line).toBeGreaterThan(300);
    expect(pictureBack, line).toBe(0);
    expect(replicaBack, line).toBe(0);
    expect(r.reversals, line).toBe(0);
  }, 300_000);
});

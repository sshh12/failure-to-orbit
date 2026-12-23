/**
 * THE LANES' EXECUTOR OF A SHARD: WHEN the islands are stepped. What is stepped, how
 * far it may go and what an input stamped for a tick becomes are the universe's (`Universe.plan`, the scheduler
 * interface: the caller says how much up-time it has, the universe answers each island's lane, target, limit,
 * due tick and commit lag; `UniverseHost.run`, the one loop every lane runs). NO RULE IS HERE: this file
 * chooses the up-time a pass hands that loop.
 *
 *   REAL TIME   every island to its clock at the pass's up-time (`run({ upMs: now })`): the lane of every
 *               island while `rules.time.lagCap` is 0, which is the default, and then this file adds nothing to
 *               a pass but one comparison.
 *   TRAILING    (single-owner islands once `lagCap` > 0) tick k may be stepped any time before wall(k) + L, IN
 *               BATCHES: nothing is stepped while every island stands at or past its due tick (the clock's tick
 *               less its commit lag L); when one falls short of it the loop is handed an up-time that lies
 *               L - batch behind now, so the islands land a batch past their due tick and the next `batchTicks`
 *               ticks ask for nothing. An island therefore stands between L - batch and L behind its clock: AN
 *               INPUT THAT ARRIVES LATE BY LESS THAN L - batch FINDS ITS TICK NOT YET STEPPED, is applied at its
 *               stamp and costs its pilot no correction (6.2), and frames leave at the batch rate.
 *
 * ONE LOOP, ONE UP-TIME A PASS: `UniverseHost.run` takes one budget for all its islands, so while any island
 * of the host is in the real-time lane (two owners, contact), is an un-paced run, has no lag at this moment (a
 * threshold watch, another owner within reach) or is on a clock that does not run at 1x, EVERY island is brought
 * to its clock: a trailing island beside it is stepped early, which the lane allows and which saves nothing.
 * The saving for a host of mixed lanes needs the universe's loop to take a budget per island (said in the
 * hand-off; not asked for while `lagCap` is 0).
 *
 * NO PASS AWAITS GROUND: an island whose next step has none stands, and falls behind alone if that lasts
 * (src/universe/host.ts). The pilots of every other island have their messages on time.
 *
 * A FREEZE (a drain, a lost database) brings every island to its clock first (`flush`): the frozen universe is
 * the one the real-time lane would have left (decision 3.10: every island at its clock; one that stands for ground
 * is put on its own clock where it stands).
 */
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { UniverseHost } from '@/universe/host';
import type { DirectoryPort } from '@/universe/port';

export interface LaneCounts {
  /** Passes whose islands were brought to their clock (the real-time lane; a flush; a host of mixed lanes). */
  realTime: number;
  /** Trailing batches stepped, the passes that stepped nothing because no island was due, and the ticks the batches stepped. */
  batches: number;
  skipped: number;
  batchTicks: number;
}

export class LaneExecutor {
  readonly counts: LaneCounts = { realTime: 0, batches: 0, skipped: 0, batchTicks: 0 };

  constructor(
    /** The host's port (the plan, the rules and the clocks are on it). */
    private readonly u: DirectoryPort,
    private readonly host: UniverseHost,
    /** The trailing lane's batch, ticks (a setting: `TRAILING_BATCH_TICKS`). */
    private readonly batch: number,
  ) {
    if (!Number.isInteger(batch) || batch < 1) throw new Error(`shard: the trailing lane's batch must be a whole number of ticks, at least 1 (not ${batch})`);
  }

  /** One pass at up-time `upMs`. `flush`: every island to its clock, whatever its lane. */
  pass(upMs: number, flush = false): void {
    if (flush || this.u.rules.time.lagCap <= 0) {
      this.counts.realTime++;
      this.host.run({ upMs }, flush ? { terrainGraceTicks: 0 } : {});
      return;
    }
    const plans = this.u.plan({ upMs }, (id) => this.host.factsOf(id));
    let minLag = Infinity;
    let due = false;
    for (const p of plans) {
      // (An island that is held stands where it is in every lane; it decides nothing here.)
      if (p.heldFor.length > 0) continue;
      if (p.lane !== 'trailing' || p.lagTicks <= 0 || this.u.clocks.get(p.clockId)?.rate !== 1) {
        minLag = 0;
        break;
      }
      if (p.lagTicks < minLag) minLag = p.lagTicks;
      if (p.tick < p.dueTick) due = true;
    }
    if (!Number.isFinite(minLag) || minLag <= 0) {
      // No island, or one that must be at its clock now: the real-time lane's pass for everybody.
      this.counts.realTime++;
      this.host.run({ upMs });
      return;
    }
    if (!due) {
      // Nothing is due: what the directory's timers and the calls since the last pass decided is carried out, and nothing is stepped.
      this.counts.skipped++;
      this.host.settle();
      return;
    }
    const before = new Map<string, number>();
    for (const h of this.host.islands.values()) before.set(h.id, h.island.tick);
    // The islands land a batch past the shortest lag's due tick, never past their clock.
    const behind = Math.max(0, minLag - this.batch);
    this.host.run({ upMs: upMs - (behind * 1000) / TICKS_PER_SECOND });
    this.counts.batches++;
    // (The ticks stepped by the islands that stand before and after: one that split off or merged in this batch is not counted.)
    for (const h of this.host.islands.values()) {
      const from = before.get(h.id);
      if (from !== undefined) this.counts.batchTicks += h.island.tick - from;
    }
  }
}

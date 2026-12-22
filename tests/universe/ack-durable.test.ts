/**
 * AN ACKNOWLEDGEMENT LEAVES WHEN THE BATCH THAT HOLDS ITS JOURNAL ROW IS DURABLE (15.1, write then tell; request
 * universe-directory-12 item 2). `HostMessages.take` hands the pending batch to the store and then releases what
 * is durable. It released an `inputAck` only when THE BATCH IT HAD JUST MADE was durable: with a store that is
 * durable at `write` that always holds, with one that commits later (any database; the server's is 250 ms late)
 * it holds only in a `take` that made no batch, and an island under thrust makes one at every `take`. The first
 * shard core flew six seconds with one input and was told no acknowledgement.
 */
import { describe, expect, it } from 'vitest';
import { v3 } from '@/core/math/vec3';
import type { IslandInput } from '@/sim/island';
import { FERRY } from './hostRig';
import { flyControlTicks, rigWithMessages, wireExact } from './replica';

describe('an acknowledgement and its own batch (request universe-directory-12 item 2)', () => {
  it('a store that commits one batch late: an island under thrust is told every acknowledgement, each when the batch of its journal row is durable and not before', async () => {
    const { rg, feed } = await rigWithMessages();
    rg.ship('alpha', 'ann', v3.zero(), v3.zero(), FERRY);
    rg.seat('ann', 'alpha');
    feed.take('ann');
    /** The batch that holds the journal row of an input of ann, by the input's number. */
    const batchOf = (seq: number): number | null => {
      for (const b of rg.storage.batches) {
        for (const w of b.writes) {
          if (w.kind !== 'journal' || w.row.kind !== 'input') continue;
          const input = w.row.input as IslandInput;
          if (input.kind === 'controls' && input.accountId === 'ann' && input.seq === seq) return b.seq;
        }
      }
      return null;
    };
    // FROM HERE THE STORE IS ONE BATCH BEHIND: a batch is durable when the next one has been taken.
    rg.storage.lag();
    const told: { seq: number; slice: number; durable: number; batch: number | null }[] = [];
    const pressed: { seq: number; slice: number }[] = [];
    let batches = 0;
    let takes = 0;
    await flyControlTicks(rg, 4, (k) => {
      const press = (throttle: number): void => {
        const answer = rg.host.input('ann', { kind: 'controls', vesselId: 'alpha', controls: wireExact({ throttle }), sasHold: null });
        expect(answer.acceptance.accepted).toBe(true);
        pressed.push({ seq: answer.seq, slice: k });
      };
      if (k === 3) press(1);
      if (k === 40) press(0.5);
      if (k === 41) press(0.8);
      if (k === 90) press(1);
      const before = rg.storage.batches.length;
      const durable = rg.storage.durableSeq;
      for (const m of feed.take('ann')) {
        if (m.type !== 'inputAck') continue;
        for (const range of m.stamped) for (let seq = range.from; seq <= range.to; seq++) told.push({ seq, slice: k, durable, batch: batchOf(seq) });
        for (const late of m.late) told.push({ seq: late.seq, slice: k, durable, batch: batchOf(late.seq) });
      }
      takes++;
      if (rg.storage.batches.length > before) batches++;
      rg.storage.settle(rg.storage.batches[rg.storage.batches.length - 1]!.seq - 1);
    });
    // (The premise: under thrust all but a few takes made a batch, so "the batch just made is durable" was never true.)
    expect(batches).toBeGreaterThan(takes * 0.9);
    expect(rg.storage.durableSeq).toBe(rg.storage.batches[rg.storage.batches.length - 1]!.seq - 1);
    // EVERY INPUT WAS ACKNOWLEDGED, ONCE, in order, at the first take that found its batch durable: the take of its
    // own slice hands the batch over, the next one's batch makes it durable (the store's lag), the one after tells.
    expect(told.map((t) => t.seq)).toEqual(pressed.map((p) => p.seq));
    for (const [i, t] of told.entries()) expect(t.slice - pressed[i]!.slice, `input ${t.seq}`).toBe(2);
    // ... AND NONE BEFORE ITS OWN BATCH WAS DURABLE (the store's durable number when the take was made).
    for (const t of told) {
      expect(t.batch, `input ${t.seq}`).not.toBeNull();
      expect(t.batch!, `input ${t.seq} told at slice ${t.slice}`).toBeLessThanOrEqual(t.durable);
    }
    rg.host.dispose();
  }, 120_000);

  it('a store that takes batches and makes none durable is told no acknowledgement; when it settles, all of them', async () => {
    const { rg, feed } = await rigWithMessages();
    rg.ship('alpha', 'ann', v3.zero(), v3.zero(), FERRY);
    rg.seat('ann', 'alpha');
    feed.take('ann');
    rg.storage.lag();
    let acks = 0;
    const take = (): void => {
      for (const m of feed.take('ann')) if (m.type === 'inputAck') acks += m.stamped.reduce((n, r) => n + r.to - r.from + 1, 0) + m.late.length;
    };
    await flyControlTicks(rg, 1, (k) => {
      if (k === 2 || k === 12) rg.host.input('ann', { kind: 'controls', vesselId: 'alpha', controls: wireExact({ throttle: k === 2 ? 1 : 0.4 }), sasHold: null });
      take();
    });
    expect(acks).toBe(0);
    // The first input's batch alone: its acknowledgement, and not the second's.
    rg.storage.settle(rg.storage.batches.find((b) => b.writes.some((w) => w.kind === 'journal' && w.row.kind === 'input' && (w.row.input as IslandInput).kind === 'controls'))!.seq);
    take();
    expect(acks).toBe(1);
    rg.storage.settle();
    take();
    expect(acks).toBe(2);
    rg.host.dispose();
  }, 120_000);
});

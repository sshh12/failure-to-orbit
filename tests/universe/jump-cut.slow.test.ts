/**
 * A CLOCK'S JUMP IS ONE LANDING (request contact-docking-9, the lead's decision; the island's side contact-docking's
 * 66b3bf75, island codec version 7: the `jump` input, `Island.jumpTo`, `nextCutTick`). F18's probe as a case: Ann alone in
 * her capsule on a host of a shared universe (the canonical cut), her clock jumped 60 s, an hour and 30 days ahead
 * (`jumpToTick`), then passes of one control tick. Switch `host.jump`.
 *
 *   one landing   the island's first rails advance after the jump goes from where it stood to the jump's tick T in one call;
 *                 no pass is guarded (PASS_LANDINGS), the pilot is never behind
 *   the journal   holds the `jump` input, stamped where the island stood, naming T - and no `advance` row for the landing at
 *                 T (a landing the rule implies: F19's item 2); the journal replayed from a checkpoint before the jump and
 *                 from one after it, and brought by the rule to the live island's tick, is the live island to the byte
 *   the replica   Ann's, fed the stream alone (protocol 10's carrier on), lands at T and is the island's replicated hash
 *                 there and at the ticks of the grid after it
 */
import { describe, expect } from 'vitest';
import { WARP_LEVELS } from '@/core/contracts/defs';
import { CONTROL_TICK_STEPS } from '@/core/contracts/sim';
import type { IslandInput } from '@/sim/island';
import { fillByRule, replayJournal } from '@/universe/host';
import { TPS } from '@/universe/records';
import { CAPSULE, hostRig } from './hostRig';
import { rule } from './mutation';
import { messagesOver } from './portRig';
import { Replica } from './replica';

const PASS_MS = (CONTROL_TICK_STEPS * 1000) / TPS;

async function jump(seconds: number): Promise<void> {
  // (`recordOps`: the island's log, its step schedule among it, is what the stream carries to a replica.)
  const rg = await hostRig(undefined, { padDuties: false, shared: true, recordOps: true });
  const feed = messagesOver(rg.host, rg.u, { carryInputs: true });
  rg.parked('alpha', 'ann', 0, undefined, CAPSULE);
  rg.seat('ann', 'alpha');
  await rg.fly(2);
  // (Ann on a clock of her own first - she forks at 2x and comes back to 1x - so that the jump moves her clock and her
  // island stays hers: a jump off the live clock forks, and the session is sent the new island.)
  const clockNow = (): number => rg.u.tickOf(rg.u.clocks.get(rg.u.pilots.get('ann')!.clockId!)!);
  expect(rg.u.timeRequest('ann', clockNow(), { kind: 'setRate', warpIndex: WARP_LEVELS.indexOf(2) }).ok).toBe(true);
  rg.host.settle();
  await rg.fly(1);
  expect(rg.u.timeRequest('ann', clockNow(), { kind: 'setRate', warpIndex: WARP_LEVELS.indexOf(1) }).ok).toBe(true);
  rg.host.settle();
  await rg.fly(1);
  const ann = new Replica(rg, feed, 'ann');
  ann.cut = 'canonical';
  ann.hashes = new Map();
  ann.sync();
  const h0 = rg.host.islandOfMember('alpha')!;
  const before = rg.host.checkpoint(h0.id)!;
  const at = h0.island.tick;
  const T = at + seconds * TPS;
  const answer = rg.u.timeRequest('ann', clockNow(), { kind: 'jumpToTick', tick: T });
  expect(answer.ok, JSON.stringify(answer)).toBe(true);
  rg.host.settle();
  // The host's landings on rails, and the island's replicated hash at every tick of its grid it lands at, from T on.
  const advances: { from: number; to: number }[] = [];
  const server = new Map<number, string>();
  let last = rg.host.islandOfMember('alpha')!.island.tick;
  rg.host.taps.push({
    advanced: (islandId, _r, onRails) => {
      const h = rg.host.islands.get(islandId)!;
      if (onRails && h.island.tick !== last) advances.push({ from: last, to: h.island.tick });
      last = h.island.tick;
      if (h.island.tick >= T && h.island.tick % 4 === 0 && !server.has(h.island.tick)) server.set(h.island.tick, h.island.replicatedHash());
    },
  });
  let afterJump: ReturnType<typeof rg.host.checkpoint> = null;
  const replicaAt: { tick: number; mine: string; server: string }[] = [];
  for (let pass = 0; pass < 8; pass++) {
    rg.time.advance(PASS_MS);
    await rg.host.runAwaited({ upMs: rg.time.upMs() });
    ann.sync();
    const h = rg.host.islandOfMember('alpha')!;
    expect(ann.island!.tick).toBe(h.island.tick);
    replicaAt.push({ tick: h.island.tick, mine: ann.island!.replicatedHash(), server: h.island.replicatedHash() });
    expect(h.behind, `pass ${pass}: never behind`).toBe(false);
    expect(h.guarded ?? 0, `pass ${pass}: no pass guarded`).toBe(0);
    if (pass === 0) {
      expect(h.island.tick).toBeGreaterThanOrEqual(T);
      afterJump = rg.host.checkpoint(h.id);
    }
  }
  // THE JOURNAL: the jump input where the island stood (it rested; the pass brought it to its clock's tick first), naming T.
  const h = rg.host.islandOfMember('alpha')!;
  const rows = rg.host.journalOf(h.id, before.journalIndex);
  const jumps = rows.filter((r) => r.kind === 'input' && (r.input as IslandInput).kind === 'jump').map((r) => r.input as Extract<IslandInput, { kind: 'jump' }>);
  expect(jumps.map((j) => j.toTick)).toEqual([T]);
  const stamp = jumps[0]!.tick;
  expect(stamp).toBeGreaterThanOrEqual(at);
  // ONE LANDING: the rails advance from where the island stood when it was told goes to T in one call; none lands between.
  expect(advances.filter((a) => a.to > stamp && a.to <= T), JSON.stringify(advances.slice(0, 4))).toEqual([{ from: stamp, to: T }]);
  // (No `advance` row for it: a landing the rule implies.)
  expect(rows.filter((r) => r.kind === 'advance' && r.tick === T)).toEqual([]);
  for (const cp of [before, afterJump!]) {
    const island = replayJournal(rg.host.islandDeps, cp.bytes, rg.host.journalOf(h.id, cp.journalIndex), { canonicalCut: true });
    expect(fillByRule(island, h.island.tick)).toBe(true);
    expect(island.hash(), `replayed from the checkpoint at ${cp.tick}`).toBe(h.island.hash());
  }
  // THE REPLICA, fed the stream alone, is the island at every pass end from the jump on (the first at T or just past it).
  expect(replicaAt.length).toBe(8);
  expect(replicaAt[0]!.tick - T).toBeLessThan(4);
  const said = rows.map((r) => `${r.kind}${r.kind === 'input' ? `:${(r.input as IslandInput).kind}` : ''}@${r.tick - T}${r.input && (r.input as { from?: number }).from !== undefined ? `<-${(r.input as { from: number }).from - T}` : ''}`).join(' ');
  for (const r of replicaAt) expect(r.mine, `Ann's replica at ${r.tick} (T + ${r.tick - T}); the journal from the checkpoint, ticks from T: ${said}; runs heard ${JSON.stringify(ann.heardRuns.map((x) => [x.first - T, x.count]))}`).toBe(r.server);
  expect(ann.reasons()).toEqual([['entered', 1]]);
  expect(h.id).toBe(h0.id);
  rg.host.dispose();
}

/**
 * KILLED BETWEEN A JUMP'S DECISION AND ITS LANDING (F20; found as the long seeded scenario's seed 1 with shared hosts,
 * host-restore.test.ts, red on 47bf5699): the batch of the decision holds the directory's record of the island at T and
 * the island where it stood. The host restored from that batch brings the island BY THE RULE TO WHERE IT STOOD - the tick
 * the batch says (`hosted/<island>`), not the record - and gives it the `jump` input there, as the host that never stopped
 * does: the same journal rows from the batch on, the same island at every pass end. (Filled to the record, the restored
 * island stood at T at once: no `jump` input, another journal - F19's rule, the twin.) Switch `restore.stands`.
 */
async function killedAtTheJump(seconds: number): Promise<void> {
  const flights: { rows: string; ends: string[] }[] = [];
  for (const kill of [false, true]) {
    const rg = await hostRig(undefined, { padDuties: false, shared: true, recordOps: true });
    rg.parked('alpha', 'ann', 0, undefined, CAPSULE);
    rg.seat('ann', 'alpha');
    await rg.fly(2);
    const clockNow = (): number => rg.u.tickOf(rg.u.clocks.get(rg.u.pilots.get('ann')!.clockId!)!);
    expect(rg.u.timeRequest('ann', clockNow(), { kind: 'setRate', warpIndex: WARP_LEVELS.indexOf(2) }).ok).toBe(true);
    rg.host.settle();
    await rg.fly(1);
    expect(rg.u.timeRequest('ann', clockNow(), { kind: 'setRate', warpIndex: WARP_LEVELS.indexOf(1) }).ok).toBe(true);
    rg.host.settle();
    await rg.fly(1);
    const h0 = rg.host.islandOfMember('alpha')!;
    const at = h0.island.tick;
    const T = clockNow() + seconds * TPS;
    expect(rg.u.timeRequest('ann', clockNow(), { kind: 'jumpToTick', tick: T }).ok).toBe(true);
    rg.host.settle();
    // THE BATCH OF THE DECISION: the directory holds the island at T, the island stands where it stood.
    rg.u.flush();
    expect(rg.u.islands.get(h0.id)!.tick).toBe(T);
    expect(h0.island.tick).toBe(at);
    const index = h0.journal.length;
    if (kill) await rg.restore(rg.storage.read()!);
    const ends: string[] = [];
    for (let pass = 0; pass < 6; pass++) {
      rg.time.advance(PASS_MS);
      await rg.host.runAwaited({ upMs: rg.time.upMs() });
      const h = rg.host.islandOfMember('alpha')!;
      ends.push(`${h.island.tick - T} ${h.island.hash()}`);
    }
    const h = rg.host.islandOfMember('alpha')!;
    // (The rows from the batch on: the restored host's journal holds those since the island's checkpoint, which the batch's rows end.)
    const rows = kill ? h.journal.filter((r) => r.seq! >= h0.seq) : h.journal.slice(index);
    flights.push({ rows: rows.map((r) => `${r.seq} ${r.kind}${r.kind === 'input' ? `:${(r.input as IslandInput).kind}` : ''}@${r.tick - T}`).join(' '), ends });
    if (!kill) expect(rows.filter((r) => r.kind === 'input' && (r.input as IslandInput).kind === 'jump').length).toBe(1);
    rg.host.dispose();
  }
  expect(flights[1]!.rows, 'the journal from the batch of the decision on').toBe(flights[0]!.rows);
  expect(flights[1]!.ends, 'the island at every pass end').toEqual(flights[0]!.ends);
}

describe('a clock\'s jump is one landing on a shared host (request contact-docking-9)', () => {
  rule('restore.stands', 'KILLED BETWEEN A JUMP\'S DECISION AND ITS LANDING (60 s): the restored host brings the island to where the batch says it stood and gives it the jump input there, as the host that never stopped - the same journal rows and the same island at every pass end', () => killedAtTheJump(60), 120_000);
  rule('host.jump', 'A JUMP OF 60 s: one rails advance to its tick, the jump input in the journal and no advance row there, the replays the live island, the replica the island at T and after', () => jump(60), 120_000);
  rule('host.jump', 'A JUMP OF AN HOUR: the same', () => jump(3600), 120_000);
  rule('host.jump', 'A JUMP OF 30 DAYS: the same', () => jump(30 * 86_400), 120_000);
});

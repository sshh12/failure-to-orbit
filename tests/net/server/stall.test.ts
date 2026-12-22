/**
 * A BATCH WRITER THAT WAITS IS A FREEZE, NEVER A LOSS (review 1 of this package, finding 1, the BLOCKER; the
 * lead's decision: the clocks never run far ahead of what is durable). On the host stack, combined shape, one
 * isolate, a pilot under thrust, and THE REVIEWER'S CASE: a connection of the test's own holds the lease's row
 * (`select ... for update`), which the writer's transaction must read: every batch waits behind it and nothing
 * fails. Before the cure the process stayed `active`, the pilot was sent 8.7 s of flight and told nothing, and a
 * kill rolled 8,675 ms back.
 *
 *  0. COMMITS OF 0.7 s AND 2 s STOP NOBODY: the pilot's frames go on, and nothing is told as written meanwhile;
 *  1. A WAIT PAST THE BOUND (`DURABLE_BOUND_MS`, 3000) IS A FREEZE: the process is `recovering`, the pilot is
 *     told `recovering`, the island stands at one tick, no frame is sent past it, nothing is acknowledged, and the
 *     public status says so;
 *  2. THE LOCK LET GO: the transaction lands, the clocks run again FROM THE FROZEN TICK: no island is sent anew,
 *     no frame goes back, the pilot is told, and its samples are acknowledged again;
 *  3. THE SAME WAIT, 8.6 s OF IT, AND THE PROCESS KILLED WHILE THE WRITER WAITS: the island is restored at a tick
 *     no further behind the last frame the client was sent than the bound and what it takes to notice it.
 *
 *   STACK_NAME=fto-server-persistence NET=1 STACK_GAME_ACCOUNTS_PER_ADDRESS_HOUR=1000 npm run stack -- --fresh --rules=default -- npx vitest run tests/net/server/stall.test.ts
 *
 * The numbers: out/scratch/server-persistence/stall.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import { loadLibrary, repoRoot } from '../../../tools/sim/realWorld';
import { WireClient } from './client';
import { ops, recordScript, SCENARIO, ScriptPlayer, type Ops } from './script';
import { control, endpoints, servedCommit, sleep, stackState, until } from './stack';

const SCRIPT_S = 80;
/** The bound the game role runs with (its default unless the stack was given another). */
const BOUND_MS = Number(process.env.STACK_GAME_DURABLE_BOUND_MS ?? 3000);
/** How long a pilot may still be told of what was durable before: a second, and the way to them. */
const DURABLE_TOLD_MS = 1_200;
/** What it takes to notice the bound and to stand: the watch's period, a pass, the link's flush, a frame on its way. */
const NOTICE_MS = 200;
const msOf = (ticks: number): number => (ticks * 1000) / TICKS_PER_SECOND;

type StoreOps = Ops['store'] & { waiting: number; paused: boolean; oldestUnwrittenMs: number | null };
type RecoveryOps = { count: number; stalls: number; boundMs: number; last: { why: string; stall?: boolean; freezeMs: number } | null; now: { why: string; stall: boolean; forMs: number } | null };

describe('a batch writer that waits: combined shape, host stack, one isolate', () => {
  it('is noticed within the bound and is a freeze the pilot is told of; the transaction landing, the clocks run on from the frozen tick; a kill inside the wait loses no more than the bound', async () => {
    const commit = servedCommit();
    const file = path.join(repoRoot, 'out', 'scratch', 'server-persistence', 'stall.json');
    const report: Record<string, unknown> = { where: 'host stack (Windows host Node processes, embedded Postgres 18), combined shape, ONE isolate; never a pinned-image number', commit, boundMs: BOUND_MS };
    const write = (): void => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify(report, null, 1)}\n`);
    };
    const defs = await loadLibrary();
    const scenario = defs.scenarios[SCENARIO]!;
    const api = endpoints().api[0]!;
    const health = (await (await fetch(`${api}/healthz`)).json()) as { buildId: string };
    await until('the game process active', async () => (await ops()).state === 'active', 60_000, 200);
    const first = await ops();
    expect((first as unknown as { recovery: RecoveryOps }).recovery.boundMs).toBe(BOUND_MS);

    const client = await WireClient.create(`ST${(Date.now() % 1_000_000).toString(36).toUpperCase()}`.slice(0, 14), health.buildId, first.defsHash);
    client.connect();
    await client.untilOnline(20_000);
    const reference = await recordScript(Math.ceil((client.tickNow()! + 40 * TICKS_PER_SECOND) / 4) * 4, SCRIPT_S);
    const seat = await client.spawn({ vehicleId: scenario.vehicle, site: scenario.site, pad: scenario.pad!, slot: { kind: 'live' }, name: 'Stall' });
    expect(seat.ok, `the spawn: ${seat.ok ? '' : seat.reason}`).toBe(true);
    const vesselId = seat.ok ? seat.vesselId : '';
    const player = new ScriptPlayer(client, reference.script, Math.ceil((client.tickNow()! + 2 * TICKS_PER_SECOND) / 4) * 4);
    let playing = true;
    const pump = setInterval(() => {
      if (playing) player.play(SCRIPT_S * TICKS_PER_SECOND);
    }, 5);
    const islandOf = (o: Ops): NonNullable<Ops['islands']>[number] | undefined => o.islands?.find((i) => i.members.includes(vesselId));
    const notices = (kind: string): number => client.of('notice').filter((n) => n.kind === kind).length;
    /** The lease's row held by a connection of the test's own: what the writer's transaction waits behind. */
    const hold = async (): Promise<{ release: () => Promise<void> }> => {
      const lock = new pg.Client({ connectionString: stackState().postgres.url });
      await lock.connect();
      await lock.query('begin');
      await lock.query(`select token from lobby.lease where name = 'directory' for update`);
      return {
        release: async () => {
          await lock.query('rollback').catch(() => undefined);
          await lock.end().catch(() => undefined);
        },
      };
    };

    try {
      // Ten seconds of powered flight first: frames, acknowledgements, a writer that commits.
      await sleep(10_000);
      const before = await ops();
      expect(before.state).toBe('active');
      expect(client.ackedInputs).toBeGreaterThanOrEqual(1);
      expect(client.frameTick).toBeGreaterThan(0);
      expect(client.durableTick).toBeGreaterThan(0);
      const entersBefore = client.counts.get('islandEnter') ?? 0;

      // 0. SLOW COMMITS: the longest the pilot went without a newer frame, and the freezes counted.
      const slow: { commitMs: number; longestWithoutAFrameMs: number; stalls: number; durableDuring: number }[] = [];
      for (const commitMs of [0, 700, 2_000]) {
        const stallsBefore = ((await ops()) as unknown as { recovery: RecoveryOps }).recovery.stalls;
        const held = commitMs > 0 ? await hold() : null;
        let at = performance.now();
        let tick = client.frameTick;
        let longest = 0;
        const watch = setInterval(() => {
          const now = performance.now();
          longest = Math.max(longest, now - at);
          if (client.frameTick > tick) [tick, at] = [client.frameTick, now];
        }, 5);
        // (The pilot is told once a second: what was durable before the wait may still be on its way for so long.)
        await sleep(Math.min(commitMs, DURABLE_TOLD_MS));
        const durableAt = client.durableTick;
        await sleep(Math.max(0, commitMs - DURABLE_TOLD_MS));
        const durableDuring = client.durableTick - durableAt;
        await held?.release();
        await sleep(2_000);
        clearInterval(watch);
        const durable = client.durableTick;
        await until('the flight written again', () => client.durableTick > durable, 5_000, 10);
        slow.push({ commitMs, longestWithoutAFrameMs: Math.round(longest), stalls: ((await ops()) as unknown as { recovery: RecoveryOps }).recovery.stalls - stallsBefore, durableDuring });
      }
      report.slowCommits = slow;
      write();
      console.log(JSON.stringify(slow));
      for (const s of slow) if (s.commitMs + 500 < BOUND_MS) expect(s, `a commit of ${s.commitMs} ms`).toMatchObject({ stalls: 0 });
      for (const s of slow) if (s.commitMs > DURABLE_TOLD_MS) expect(s.durableDuring, `told durable during a commit of ${s.commitMs} ms`).toBe(0);
      const stallsBefore = ((await ops()) as unknown as { recovery: RecoveryOps }).recovery.stalls;

      // 1. THE WAIT, NOTICED.
      const one = await hold();
      const t0 = performance.now();
      await until('the process recovering', async () => (await ops()).state === 'recovering', 5_000, 20);
      const noticedMs = performance.now() - t0;
      await until('the pilot told recovering', () => notices('recovering') >= 1, 2_000, 10);
      // (The writer's interval may still be running when the lock is taken: a batch is handed over, waits up to it, then waits behind the lock.)
      expect(noticedMs, 'from the lock to the freeze, ms').toBeLessThan(BOUND_MS + 250 + NOTICE_MS + 300);
      await sleep(300);
      const a = await ops();
      const frozenTick = islandOf(a)!.tick;
      const acked = client.ackedInputs;
      const toldDurable = client.durableTick;
      const durable = a.store.durableSeq;
      const status = (await (await fetch(`${endpoints().pub[0]}/status.json`)).json()) as { state: string };
      expect(status.state).toBe('recovering');
      await sleep(2_000);
      const b = await ops();
      expect(b.state).toBe('recovering');
      expect((b as unknown as { recovery: RecoveryOps }).recovery.now).toMatchObject({ stall: true });
      // THE ISLAND STANDS, no frame past it, nothing durable, nothing acknowledged.
      expect(islandOf(b)!.tick).toBe(frozenTick);
      expect(client.frameTick).toBeLessThanOrEqual(frozenTick);
      expect(b.store.durableSeq).toBe(durable);
      expect(client.ackedInputs).toBe(acked);
      expect(client.durableTick).toBe(toldDurable);
      expect((b.store as StoreOps).oldestUnwrittenMs!).toBeGreaterThan(2_000);

      // 2. THE LOCK LET GO: the clocks run on from the frozen tick.
      const tRelease = performance.now();
      await one.release();
      await until('the process active again', async () => (await ops()).state === 'active', 5_000, 20);
      const resumedMs = performance.now() - tRelease;
      await until('the pilot told the clocks run again', () => notices('info') >= 1, 2_000, 10);
      await until('frames again', () => client.frameTick > frozenTick, 3_000, 10);
      await until('the durable tick the pilot is told moves again', () => client.durableTick > toldDurable, 5_000, 10);
      const c = await ops();
      const recovery = (c as unknown as { recovery: RecoveryOps }).recovery;
      expect(recovery.last).toMatchObject({ stall: true });
      expect(recovery.stalls).toBe(stallsBefore + 1);
      // No island anew, the same lease, nothing rolled back.
      expect(client.counts.get('islandEnter') ?? 0).toBe(entersBefore);
      expect(c.lease.token).toBe(before.lease.token);
      expect(islandOf(c)!.tick).toBeGreaterThan(frozenTick);
      expect(c.store.durableSeq).toBeGreaterThan(durable);
      report.wait = { noticedAfterMs: Math.round(noticedMs), heldForMs: Math.round(tRelease - t0), freezeMs: Math.round(recovery.last!.freezeMs), resumedAfterTheReleaseMs: Math.round(resumedMs), frozenTick, framesPastTheFrozenTick: 0, acknowledgedMeanwhile: 0 };
      write();

      // 3. THE REVIEWER'S CASE: 8.6 s behind the lock, then the process killed while its writer waits.
      await sleep(3_000);
      const two = await hold();
      const t1 = performance.now();
      await until('the process recovering', async () => (await ops()).state === 'recovering', 5_000, 20);
      await sleep(Math.max(0, 8_600 - (performance.now() - t1)));
      const last = await ops();
      expect(last.state).toBe('recovering');
      const stood = islandOf(last)!.tick;
      playing = false;
      client.blocked = true;
      const seen = { frameTick: client.frameTick, durableTick: client.durableTick };
      await control('kill', 'game');
      await sleep(150);
      await two.release();
      const started = await control('start', 'game');
      expect(started.ok).toBe(true);
      await until('the game process active after the kill', async () => (await ops().catch(() => null))?.state === 'active', 60_000, 100);
      const after = await ops();
      const mine = after.ready!.islands.find((i) => (after.islands ?? []).some((x) => x.islandId === i.islandId && x.members.includes(vesselId)));
      expect(mine, 'the pilot\'s island was restored').toBeDefined();
      const lostMs = msOf(seen.frameTick - mine!.tick);
      report.kill = { waitedMs: Math.round(performance.now() - t1), islandStoodAtTick: stood, lastFrameTheClientWasSent: seen.frameTick, durableTickTheClientWasTold: seen.durableTick, restoredTick: mine!.tick, lostMs: Math.round(lostMs), boundMs: BOUND_MS, restoredInexact: after.ready!.restoredInexact };
      write();
      console.log(JSON.stringify(report, null, 1));
      expect(after.ready!.restoredInexact).toEqual([]);
      // Never before what the client was told durable, and no more behind its last frame than the bound and its notice.
      expect(mine!.tick).toBeGreaterThanOrEqual(seen.durableTick);
      expect(lostMs, 'ms between the last frame the client was sent and the restored tick').toBeLessThanOrEqual(BOUND_MS + NOTICE_MS);
    } finally {
      clearInterval(pump);
      client.stop();
    }
  }, 240_000);
});

/**
 * THE RESERVATION TAIL OF THE KILL ROW, MEASURED WITHOUT A KILL (combined shape, host stack, ONE isolate). The row
 * says "at most 250 ms re-run"; what a kill rolls back of a flight is how old the oldest batch that is not durable
 * is when the process dies, plus the control tick its own pass stepped. Three reservation points lost 300 to 325 ms
 * (seeds 31, 58, 82) and the suspects were two: the WRITER's turn, and the ISOLATE's pass held up by the ground of
 * a site that is named for the first time. This suite reads both where they stand, with nobody killed:
 *
 *   - a pilot under thrust alone for four minutes (`ALONE_S`): the store's own account of every transaction (`lag`: hand-over
 *     to durable of its oldest batch; `commit`), the isolate's passes (their length, HOW LATE each began);
 *   - a reservation on the OTHER site, whose ground the isolate loads at that moment; a second one there (the site
 *     is held now); one on the pilot's own site: for each the answer's latency, the transactions of its second, the
 *     passes that were long or late with what they carried, the site's load, and the longest the flying pilot went
 *     without a frame.
 *
 *   STACK_NAME=fto-server-persistence NET=1 STACK_GAME_ACCOUNTS_PER_ADDRESS_HOUR=1000 npm run stack -- --fresh --rules=default -- npx vitest run tests/net/server/tail.test.ts
 *
 * WHAT IT HOLDS (asserted): every reservation is seated; the run made at least 1,000 transactions' ages (`ALONE_S`,
 * four minutes under thrust alone: the precondition); no transaction's oldest batch was older than the row's 250 ms
 * less one control tick when it became durable, in ninety-nine of a hundred (`TAIL_ASSERT=0` only prints). THE
 * LARGEST AGE IS REPORTED, NOT ASSERTED (the lead's decision of 2026-12-08, builder 18's miss: a line on the largest of
 * a sample is a line no writer can keep - a commit can always be slower than every one before it, and a turn later
 * than the host's timers were): printed with what made it - the wait for its turn, the commit, how late the writer's
 * timer fired and the reserve it was armed with (`StoreStats.lagMax`) - and kept in the record. The kill row's own
 * line (each kill's loss against 250 ms) is tests/net/server/kill.test.ts's. The numbers: out/scratch/
 * server-persistence/tail.json. HOST NUMBERS, never a pinned-image or deployed number.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import { CONTROL_TICK_STEPS } from '@/core/contracts/sim';
import { hashLibrary } from '@/core/defs/hash';
import { loadLibrary, repoRoot } from '../../../tools/sim/realWorld';
import { WireClient } from './client';
import { ops, recordScript, SCENARIO, ScriptPlayer, type Ops } from './script';
import { endpoints, servedCommit, sleep, until } from './stack';

/**
 * THE FLIGHT ALONE, s (`TAIL_ALONE_S`). THE LEAD'S DECISION OF 2026-12-08 (builder 17's item 5): A 99TH PERCENTILE IS
 * READ FROM AT LEAST 1,000 AGES (`SAMPLES_MIN`), and a run of one commit and one shape gives them itself: the writer
 * makes about four transactions a second while a pilot is under thrust, so four minutes alone and the rest of the
 * suite make some 1,050 (builder 16's runs made 170 to 176, and the statistic was the second largest of them). Not a
 * pool of runs: a stack serves HEAD, and two runs a few minutes apart are seldom of one commit on this machine.
 */
const ALONE_S = Number(process.env.TAIL_ALONE_S ?? 240);
/** The ascent's script covers the whole flight: the climb to T+8 s, the flight alone and the reservations. */
const SCRIPT_S = ALONE_S + 40;
const SAMPLES_MIN = 1000;
const CONTROL_MS = (CONTROL_TICK_STEPS * 1000) / TICKS_PER_SECOND;
/** The row's bound on a batch's age when it is durable: 250 ms less the control tick its pass stepped. */
const BOUND_MS = 250 - CONTROL_MS;
/** THE KILL ROW's 250 ms (what a player can lose): the largest age and the control tick its pass stepped are REPORTED against it, not asserted (the lead's decision of 2026-12-08). */
const ROW_MS = 250;
const ASSERT = process.env.TAIL_ASSERT !== '0';

type StoreLag = Ops['store'] & { lagP50: number | null; lagP99: number | null; lagMax: { ms: number; commitMs: number; waitedMs: number; batches: number; rows: number; lateMs?: number | null; reserveMs?: number | null } | null; lagRecent: number[]; commitRecent: number[] };
type Slow = { upMs: number; passMs: number; lateMs: number; what: string[] };

describe('the reservation tail of the kill row, without a kill: combined shape, host stack, one isolate', () => {
  it('a pilot under thrust; reservations on a site whose ground is loaded for them and on sites that are held: the writer\'s lag and the isolate\'s passes', async () => {
    const report: Record<string, unknown> = { where: 'host stack (Windows host Node processes, embedded Postgres 18), combined shape, ONE isolate; never a pinned-image number', commit: servedCommit(), boundMs: BOUND_MS };
    const file = path.join(repoRoot, 'out', 'scratch', 'server-persistence', 'tail.json');
    const write = (): void => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify(report, null, 1)}\n`);
    };
    const defs = await loadLibrary();
    const scenario = defs.scenarios[SCENARIO]!;
    const health = (await (await fetch(`${endpoints().api[0]}/healthz`)).json()) as { buildId: string };
    await until('the game process active', async () => (await ops()).state === 'active', 60_000, 200);
    const first = await ops();
    expect(first.rules?.id, 'flown on the default rules: start the stack with --rules=default').toBe('default');
    expect(first.defsHash).toBe(hashLibrary(defs));

    const rank = { light: 0, medium: 1, heavy: 2 } as const;
    const own = defs.sites[scenario.site]!;
    const need = rank[own.pads.find((p) => p.id === scenario.pad)!.class];
    const fits = (siteId: string): { site: string; pad: string }[] => defs.sites[siteId]!.pads.filter((p) => rank[p.class] >= need).map((p) => ({ site: siteId, pad: p.id }));
    const other = Object.values(defs.sites).filter((s) => s.id !== own.id && s.bodyId === own.bodyId && fits(s.id).length >= 2).sort((a, b) => (a.id < b.id ? -1 : 1))[0];
    expect(other, 'a second site of the launch body with two pads that take the vehicle').toBeDefined();
    const ownPads = fits(own.id).filter((p) => p.pad !== scenario.pad);

    let made = 0;
    const account = async (tag: string): Promise<WireClient> => {
      const c = await WireClient.create(`T${tag}${(Date.now() % 1_000_000).toString(36).toUpperCase()}${made++}`.slice(0, 14), health.buildId, first.defsHash);
      c.connect();
      await c.untilOnline(20_000);
      return c;
    };

    // The pilot, under thrust on the script.
    const pilot = await account('P');
    const seat = await pilot.spawn({ vehicleId: scenario.vehicle, site: own.id, pad: scenario.pad!, slot: { kind: 'live' }, name: 'Tail' });
    expect(seat.ok, `the pilot's seat: ${seat.ok ? '' : seat.reason}`).toBe(true);
    const startOne = Math.ceil((pilot.tickNow()! + 40 * TICKS_PER_SECOND) / 4) * 4;
    const reference = await recordScript(startOne, SCRIPT_S);
    const player = new ScriptPlayer(pilot, reference.script, Math.ceil((pilot.tickNow()! + 2 * TICKS_PER_SECOND) / 4) * 4);
    // The longest the pilot goes without a new frame, ms, since `gap.max` was last set to 0.
    const gap = { tick: -1, at: performance.now(), max: 0 };
    const pump = setInterval(() => {
      player.play(SCRIPT_S * TICKS_PER_SECOND);
      const now = performance.now();
      if (pilot.frameTick !== gap.tick) {
        gap.tick = pilot.frameTick;
        gap.at = now;
      } else gap.max = Math.max(gap.max, now - gap.at);
    }, 4);
    const storeOf = (o: Ops): StoreLag => o.store as StoreLag;
    const slowOf = (o: Ops): Slow[] => ((o.shard as unknown as { slow?: Slow[] } | null)?.slow ?? []);
    const round = (x: number | null | undefined): number | null => (x === null || x === undefined ? null : Math.round(x * 10) / 10);
    try {
      await until('the pilot at T+8 s', () => player.at(8 * TICKS_PER_SECOND), 120_000, 20);

      // ---- THE FLIGHT ALONE, `ALONE_S` seconds.
      const a = await ops();
      gap.max = 0;
      const lateAlone: number[] = [];
      const passAlone: number[] = [];
      for (let i = 0; i < ALONE_S; i++) {
        await sleep(1000);
        const o = await ops();
        lateAlone.push((o.shard as unknown as { lateMax?: number } | null)?.lateMax ?? 0);
        passAlone.push(o.shard?.passMax ?? 0);
      }
      const b = await ops();
      report.alone = { seconds: ALONE_S, transactions: b.store.transactions - a.store.transactions, lagP50Ms: round(storeOf(b).lagP50), lagP99Ms: round(storeOf(b).lagP99), lagMax: storeOf(b).lagMax, commitP50Ms: round(b.store.commitP50), commitP99Ms: round(b.store.commitP99), passMaxMs: round(Math.max(...passAlone)), lateMaxMs: round(Math.max(...lateAlone)), longestWithoutAFrameMs: round(gap.max), slowPasses: slowOf(b).filter((s) => s.upMs > (a.shard?.upMs ?? 0)) };
      write();

      // ---- THE RESERVATIONS: the other site (its ground is loaded now), the other site again (held), the pilot's own site (held).
      const otherPads = fits(other!.id);
      const plan = [
        { what: 'the other site, named for the first time (its ground is loaded for this request)', pad: otherPads[0]! },
        { what: 'the other site again (held)', pad: otherPads[1]! },
        { what: 'the pilot\'s own site (held)', pad: ownPads[0]! },
        { what: 'the pilot\'s own site again (held)', pad: ownPads[1] ?? ownPads[0]! },
      ];
      const points: Record<string, unknown>[] = [];
      for (const [k, p] of plan.entries()) {
        const actor = await account(`R${k}`);
        await sleep(600);
        const o0 = await ops();
        gap.max = 0;
        const t0 = performance.now();
        const r = await actor.spawn({ vehicleId: scenario.vehicle, site: p.pad.site, pad: p.pad.pad, slot: { kind: 'live' }, name: `Res ${k}` });
        const seatMs = performance.now() - t0;
        await sleep(1500);
        const o1 = await ops();
        const s1 = storeOf(o1);
        const n = Math.min(16, o1.store.transactions - o0.store.transactions);
        points.push({
          what: p.what,
          pad: `${p.pad.site}/${p.pad.pad}`,
          seated: r.ok ? true : r.reason,
          seatMs: round(seatMs),
          sitesHeldBefore: o0.shard?.ground.sites,
          sitesHeldAfter: o1.shard?.ground.sites,
          siteLoadMs: o1.shard && o0.shard && o1.shard.ground.sites.length > o0.shard.ground.sites.length ? round(o1.shard.ground.lastSiteMs) : null,
          transactions: n,
          lagMs: n > 0 ? s1.lagRecent.slice(-n) : [],
          commitMs: n > 0 ? s1.commitRecent.slice(-n) : [],
          slowPasses: slowOf(o1).filter((s) => s.upMs > (o0.shard?.upMs ?? 0)).map((s) => ({ passMs: round(s.passMs), lateMs: round(s.lateMs), what: s.what })),
          pilotLongestWithoutAFrameMs: round(gap.max),
        });
        expect(r.ok, `reservation ${k} (${p.what}): ${r.ok ? '' : r.reason}`).toBe(true);
        actor.stop();
        report.reservations = points;
        write();
      }
      const end = await ops();
      const s = storeOf(end);
      // (`reserve`: what the writer kept of its interval at the end and its measured parts, server/db/reserve.ts; `uptimeS`: the transactions a second are `transactions / uptimeS`.)
      const samples = (end.store as { lagSamples?: number }).lagSamples ?? 0;
      // (`batches`: the store's batches of the process's life, so a run states its batches a transaction - what the reserve costs.)
      // THE LARGEST AGE, REPORTED WITH WHAT MADE IT (not asserted): the wait for its turn, the commit, the turn's lateness and the reserve it was armed with.
      const m = s.lagMax;
      const largest = m ? { ageMs: round(m.ms), plusControlTickMs: round(m.ms + CONTROL_MS), againstRowMs: ROW_MS, waitedMs: round(m.waitedMs), commitMs: round(m.commitMs), turnLateMs: m.lateMs == null ? null : round(m.lateMs), reserveMs: m.reserveMs == null ? null : round(m.reserveMs), batches: m.batches, rows: m.rows } : null;
      console.log(`THE LARGEST AGE of ${samples} (reported, not asserted): ${largest ? `${largest.ageMs} ms = waited ${largest.waitedMs} + commit ${largest.commitMs}; + a control tick ${largest.plusControlTickMs} ms against the kill row's ${ROW_MS}; the turn ${largest.turnLateMs === null ? 'not the writer\'s timer\'s' : `${largest.turnLateMs} ms late, armed with a reserve of ${largest.reserveMs} ms`}; ${largest.batches} batches, ${largest.rows} rows` : 'none'}`);
      report.whole = { transactions: end.store.transactions, batches: end.store.batches, lagSamples: samples, largest, largestAgePlusControlTickMs: s.lagMax ? round(s.lagMax.ms + CONTROL_MS) : null, rowMs: ROW_MS, uptimeS: (end as { uptimeS?: number }).uptimeS ?? null, lagP50Ms: round(s.lagP50), lagP99Ms: round(s.lagP99), lagMax: s.lagMax, commitP50Ms: round(end.store.commitP50), commitP99Ms: round(end.store.commitP99), reserve: (end.store as { reserve?: unknown }).reserve ?? null, destroyed: pilot.of('event').filter((m) => m.event.type === 'partDestroyed').length };
      write();
      console.log(JSON.stringify(report, null, 1));
      // THE PRECONDITION: the percentile is read from at least `SAMPLES_MIN` ages (the store keeps every one of the run).
      expect(samples, `the ages the 99th percentile is read from (the store's; ${end.store.transactions} transactions)`).toBeGreaterThanOrEqual(SAMPLES_MIN);
      if (ASSERT) expect(s.lagP99!, `the 99th percentile of a batch's age when it is durable, of ${samples} (the row's 250 ms less a control tick; the largest, reported: ${JSON.stringify(largest)})`).toBeLessThanOrEqual(BOUND_MS);
    } finally {
      clearInterval(pump);
      pilot.stop();
    }
  }, 900_000);
});

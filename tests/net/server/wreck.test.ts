/**
 * A WRECK ON A PAD, THROUGH THE GATEWAY (combined shape, host stack, ONE isolate). Since contact between vessels
 * is real in every island (ARCHITECTURE 7.4; contact-docking's pair pass), a stack that falls back on its pad
 * strikes the clamps it left and the ground, and the server tells each touched member's `outcome` at the control
 * tick; a replica solves no contact. WHAT THE GATEWAY OWES: under a wreck the budget sheds the outcomes first, an
 * operation is never starved, and a pilot's deltas keep their floor. This suite makes the wreck over the wire and
 * reads, for a minute from the first part that breaks, what it costs each of two links:
 *
 *   - THE PILOT of the craft that fell (`WRECK_THRUST_S` seconds of full throttle, default 4, then the throttle
 *     closed): it holds the wreck's island for as long as it has a seat in it;
 *   - A WATCHER seated on another pad of the same site, who never touches a lever.
 *
 * Per second and per link (the gateway's own account of each session's budget, `/ops.json` `gateway.sessions`):
 * bytes by class, the outcomes released and the records the budget replaced, the rate of the island's deltas, the
 * longest a record that nothing replaces has waited. Every five seconds each of the two sends a command and the
 * time to its answer is taken: AN OPERATION IS ANSWERED INSIDE `WRECK_ANSWER_MS` (1,500) THROUGHOUT (asserted).
 *
 * THE CONTACT STREAM THIS SUITE FLIES IS THE ONE THE CLIENT'S LINE WAS FLOWN ON: BOTH SETTINGS ON
 * (`STACK_GAME_COMPACT_OUTCOMES=on`: the state form; `STACK_GAME_WITHHOLD_POSES=on`: both withheld-pose rules, the
 * host's and the session layer's). THE SERVER'S DEFAULTS ARE OFF, awaiting the user's word (the lead, 2026-12-03),
 * so the command states them and the suite refuses a stack that has not both; `WRECK_STATED=1` flies the
 * stated-pose stream with whole members on purpose (the comparison of 5.8).
 *
 *   STACK_NAME=fto-server-persistence NET=1 STACK_GAME_ACCOUNTS_PER_ADDRESS_HOUR=1000 STACK_GAME_COMPACT_OUTCOMES=on STACK_GAME_WITHHOLD_POSES=on npm run stack -- --fresh --rules=default -- npx vitest run tests/net/server/wreck.test.ts
 *
 * The numbers: out/scratch/server-persistence/wreck-compact-withhold.json (`wreck.json` with `WRECK_STATED=1`).
 * HOST NUMBERS on a loopback link, never a deployed number.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { hashLibrary } from '@/core/defs/hash';
import { loadLibrary, repoRoot } from '../../../tools/sim/realWorld';
import { WireClient } from './client';
import { LEAD_TICKS, ops, SCENARIO, type Ops } from './script';
import { endpoints, servedCommit, sleep, until } from './stack';

const THRUST_S = Number(process.env.WRECK_THRUST_S ?? 4);
const WATCH_S = Number(process.env.WRECK_WATCH_S ?? 60);
const ANSWER_MS = Number(process.env.WRECK_ANSWER_MS ?? 1500);

interface SessionLine {
  accountId: string;
  sentBytes: [number, number, number, number];
  superseded: [number, number, number, number];
  outcomes: number;
  pinned: number;
  deltas: number;
  deltaRateHz: number;
  farDeltas: number;
  framesDropped: number;
  nearDropped: number;
  maxReliableWaitMs: number;
  stateOutcomes: number;
  stateOutcomesLost: number;
  structureReserveBytes: number;
  loanBytes: number;
  loanPeakBytes: number;
  loanOpen: number;
  capHeld: number;
}

const lineOf = (o: Ops, accountId: string): SessionLine | null => ((o.gateway as unknown as { sessions?: SessionLine[] } | null)?.sessions ?? []).find((s) => s.accountId === accountId) ?? null;
const sum = (v: readonly number[]): number => v.reduce((a, b) => a + b, 0);

describe('a wreck on a pad through the gateway: combined shape, host stack, one isolate', () => {
  it(`a craft falls back on its pad after ${THRUST_S} s of thrust; for ${WATCH_S} s its pilot's link and a watcher's are read by class, and their commands are answered`, async () => {
    const report: Record<string, unknown> = { where: 'host stack (Windows host Node processes, embedded Postgres 18), combined shape, ONE isolate, a loopback link; never a deployed number', commit: servedCommit(), thrustS: THRUST_S, watchS: WATCH_S };
    const file = path.join(repoRoot, 'out', 'scratch', 'server-persistence', `wreck${process.env.WRECK_THRUST_S ? `-${THRUST_S}` : ''}${process.env.STACK_GAME_COMPACT_OUTCOMES === 'on' ? '-compact' : ''}${process.env.STACK_GAME_WITHHOLD_POSES === 'on' ? '-withhold' : ''}.json`);
    const write = (): void => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify(report, null, 1)}\n`);
    };
    // THE STREAM IS STATED, NEVER ASSUMED: both settings on (the file's header), or the stated-pose stream on purpose.
    const both = process.env.STACK_GAME_COMPACT_OUTCOMES === 'on' && process.env.STACK_GAME_WITHHOLD_POSES === 'on';
    if (process.env.WRECK_STATED === '1') expect(process.env.STACK_GAME_COMPACT_OUTCOMES !== 'on' && process.env.STACK_GAME_WITHHOLD_POSES !== 'on', 'WRECK_STATED=1 flies the stated-pose stream: neither setting on').toBe(true);
    else expect(both, 'this suite flies the contact stream with both settings on: start the stack with STACK_GAME_COMPACT_OUTCOMES=on STACK_GAME_WITHHOLD_POSES=on (or WRECK_STATED=1 for the stated-pose stream)').toBe(true);
    const defs = await loadLibrary();
    const scenario = defs.scenarios[SCENARIO]!;
    const health = (await (await fetch(`${endpoints().api[0]}/healthz`)).json()) as { buildId: string };
    await until('the game process active', async () => (await ops()).state === 'active', 60_000, 200);
    const first = await ops();
    expect(first.defsHash).toBe(hashLibrary(defs));
    const rules = (await (await fetch(`${endpoints().pub[0]}/status.json`)).json()) as { rulesId: string };
    report.rules = rules.rulesId;

    const rank = { light: 0, medium: 1, heavy: 2 } as const;
    const own = defs.sites[scenario.site]!;
    const need = rank[own.pads.find((p) => p.id === scenario.pad)!.class];
    const beside = own.pads.filter((p) => p.id !== scenario.pad && rank[p.class] >= need)[0];
    expect(beside, 'a second pad of the site that takes the vehicle').toBeDefined();
    const tag = (Date.now() % 1_000_000).toString(36).toUpperCase();
    const pilot = await WireClient.create(`WRK${tag}`.slice(0, 14), health.buildId, first.defsHash);
    const watcher = await WireClient.create(`WAT${tag}`.slice(0, 14), health.buildId, first.defsHash);
    for (const c of [pilot, watcher]) {
      c.connect();
      await c.untilOnline(20_000);
    }
    try {
      const seatP = await pilot.spawn({ vehicleId: scenario.vehicle, site: own.id, pad: scenario.pad!, slot: { kind: 'live' }, name: 'Wreck' });
      const seatW = await watcher.spawn({ vehicleId: scenario.vehicle, site: own.id, pad: beside!.id, slot: { kind: 'live' }, name: 'Watcher' });
      expect(seatP.ok && seatW.ok, `the two seats: ${JSON.stringify([seatP, seatW])}`).toBe(true);
      const vesselId = seatP.ok ? seatP.vesselId : '';
      await sleep(1500);

      // ---- THE FALL: the first stage lit and the clamps let go, full throttle, then the throttle closed.
      const levers = (throttle: number) => ({ throttle, pitch: 0, yaw: 0, roll: 0, tx: 0, ty: 0, tz: 0 });
      const t0 = pilot.tickNow()! + LEAD_TICKS;
      pilot.input(levers(255), t0, null);
      pilot.command(t0, { kind: 'stage' });
      await sleep(THRUST_S * 1000);
      // (THE BURN IS CUT BY WALL TIME: its length in ticks is this run's own, and with it the wreck. Two runs are two wrecks.)
      const tCut = pilot.tickNow()! + LEAD_TICKS;
      pilot.input(levers(0), tCut, null);
      const tClosed = performance.now();
      // (`WRECK_MUST_BREAK=0`: a fall that breaks nothing is measured all the same, from twelve seconds after the
      // throttle closed: a hard landing whose contacts are told without a part lost.)
      const mustBreak = process.env.WRECK_MUST_BREAK !== '0';
      const destroyedAt = await until('the first part of the falling craft to break', () => pilot.of('event').some((m) => m.event.type === 'partDestroyed'), mustBreak ? 90_000 : 12_000, 20).then(
        () => performance.now(),
        () => null,
      );
      report.fall = { burnTicks: tCut - t0, brokeAfterTheThrottleClosedMs: destroyedAt === null ? null : Math.round(destroyedAt - tClosed), contactOutcomesBeforeTheWatch: pilot.of('islandOp').filter((m) => m.body.op === 'outcome').length };
      if (mustBreak) expect(destroyedAt, 'the craft came down and a part broke (a wreck): lengthen WRECK_THRUST_S if it settled whole, or WRECK_MUST_BREAK=0').not.toBeNull();

      // ---- THE MINUTE: each link by the gateway's account of its budget, once a second; a command of each every five.
      const commands: { who: string; atS: number; answerMs: number | null; ok: boolean | null; reason: string | null }[] = [];
      const ask = (who: string, c: WireClient, atS: number): void => {
        const tick = c.tickNow();
        if (tick === null) return;
        const sent = performance.now();
        const id = c.command(tick + LEAD_TICKS, { kind: 'lights' });
        const entry: (typeof commands)[number] = { who, atS, answerMs: null, ok: null, reason: null };
        commands.push(entry);
        void until(`the answer to a command of ${who}`, () => c.of('commandResult').some((m) => m.cmdId === id), 10_000, 10).then(
          () => {
            const m = c.of('commandResult').find((x) => x.cmdId === id)!;
            entry.answerMs = Math.round(performance.now() - sent);
            entry.ok = m.ok;
            entry.reason = m.reason;
          },
          () => undefined,
        );
      };
      // THE OUTCOMES AS THE PILOT'S CLIENT IS SENT THEM, BY FORM (a whole member, or the island codec's state form:
      // its first byte is 0; docs/requests/server-persistence-9.md), and when the last one arrived.
      const outcomesOf = (c: WireClient) => c.of('islandOp').filter((m) => m.body.op === 'outcome');
      const arrival = { count: outcomesOf(pilot).length, firstMs: null as number | null, lastMs: null as number | null, t0: performance.now() };
      const watch = setInterval(() => {
        const n = outcomesOf(pilot).length;
        if (n === arrival.count) return;
        arrival.count = n;
        arrival.lastMs = performance.now() - arrival.t0;
        arrival.firstMs ??= arrival.lastMs;
      }, 5);
      const outcomesBefore = outcomesOf(pilot).length;
      const seconds: Record<string, unknown>[] = [];
      let before = await ops();
      const start = before;
      const islandOf = (o: Ops): NonNullable<Ops['islands']>[number] | undefined => o.islands?.find((i) => i.members.includes(vesselId));
      const perLink = (a: Ops, b: Ops, c: WireClient): Record<string, unknown> | null => {
        const x = lineOf(a, c.accountId);
        const y = lineOf(b, c.accountId);
        if (!x || !y) return null;
        return { bytesByClass: y.sentBytes.map((v, i) => v - x.sentBytes[i]!), outcomes: y.outcomes - x.outcomes, replaced: y.superseded.map((v, i) => v - x.superseded[i]!), deltas: y.deltas - x.deltas, deltaRateHz: y.deltaRateHz, maxReliableWaitMs: Math.round(y.maxReliableWaitMs) };
      };
      const counts = (c: WireClient): Record<string, number> => Object.fromEntries(['islandOp', 'islandDelta', 'islandKey', 'near', 'event', 'islandEnter'].map((t) => [t, c.counts.get(t) ?? 0]));
      let countsBefore = { pilot: counts(pilot), watcher: counts(watcher) };
      for (let s = 0; s < WATCH_S; s++) {
        if (s % 5 === 2) {
          ask('pilot', pilot, s);
          ask('watcher', watcher, s);
        }
        await sleep(1000);
        const o = await ops();
        const countsNow = { pilot: counts(pilot), watcher: counts(watcher) };
        const heard = (who: 'pilot' | 'watcher'): Record<string, number> => Object.fromEntries(Object.entries(countsNow[who]).map(([t, n]) => [t, n - countsBefore[who][t]!]));
        seconds.push({ s, island: islandOf(o) ? { members: islandOf(o)!.members.length, pilots: islandOf(o)!.pilots.length } : null, islands: o.islands?.length ?? 0, passP99Ms: o.shard?.passP99, passMaxMs: o.shard?.passMax, busy: o.shard?.busy, pilot: perLink(before, o, pilot), watcher: perLink(before, o, watcher), heard: { pilot: heard('pilot'), watcher: heard('watcher') } });
        before = o;
        countsBefore = countsNow;
      }
      await sleep(ANSWER_MS);
      clearInterval(watch);
      {
        const all = outcomesOf(pilot);
        const sent = all.slice(outcomesBefore);
        const form = (list: typeof all) => {
          const state = list.filter((m) => m.body.op === 'outcome' && m.body.member[0] === 0);
          const bytes = (l: typeof all): number => l.reduce((n, m) => n + (m.body.op === 'outcome' ? m.body.member.length : 0), 0);
          return { whole: list.length - state.length, wholeMemberBytes: bytes(list) - bytes(state), state: state.length, stateMemberBytes: bytes(state) };
        };
        const ticks = sent.map((m) => m.tick);
        // (The first part broke before the watch began: every outcome from the fall on is counted, and those of the minute apart.)
        report.outcomes = {
          // (`STACK_GAME_WITHHOLD_POSES=on` is both withheld-pose rules since builder 9: the host's in the shard, the session layer's in the gateway.)
          compactOutcomes: process.env.STACK_GAME_COMPACT_OUTCOMES === 'on',
          withholdPoses: process.env.STACK_GAME_WITHHOLD_POSES === 'on',
          fromTheFall: form(all),
          inTheMinute: form(sent),
          theLastArrivedAfterMs: arrival.lastMs === null ? null : Math.round(arrival.lastMs),
          theLastArrivedAfterControlTicks: arrival.lastMs === null ? null : Math.round(arrival.lastMs / (1000 / 30)),
          stampedOverTicks: ticks.length > 0 ? Math.max(...ticks) - Math.min(...ticks) : 0,
        };
      }
      const end = await ops();
      const whole = (c: WireClient): Record<string, unknown> | null => {
        const x = lineOf(start, c.accountId);
        const y = lineOf(end, c.accountId);
        if (!x || !y) return null;
        const bytes = y.sentBytes.map((v, i) => v - x.sentBytes[i]!);
        const firstFive = seconds.slice(0, 5).map((r) => sum(((r[c === pilot ? 'pilot' : 'watcher'] as { bytesByClass: number[] } | null)?.bytesByClass ?? [])));
        const rest = seconds.slice(5).map((r) => sum(((r[c === pilot ? 'pilot' : 'watcher'] as { bytesByClass: number[] } | null)?.bytesByClass ?? [])));
        // (`islandRecordsReplaced` is the budget's `superseded[1]`: EVERY record of the island's class that a newer
        // one replaced while it waited, deltas and keys with the outcomes. Until builder 11 this report named it
        // "outcomes replaced before they left", which it never was. The loan's numbers are of the session's life.)
        return { bytesByClass: { control: bytes[0], island: bytes[1], near: bytes[2], relevantAndViews: bytes[3] }, bytesPerS: Math.round(sum(bytes) / WATCH_S), bytesPerSFirstFive: Math.round(sum(firstFive) / Math.max(1, firstFive.length)), bytesPerSAfterFive: Math.round(sum(rest) / Math.max(1, rest.length)), peakBytesInASecond: Math.max(...firstFive, ...rest), outcomesReleased: y.outcomes - x.outcomes, islandRecordsReplaced: y.superseded[1]! - x.superseded[1]!, pinned: y.pinned - x.pinned, deltas: y.deltas - x.deltas, framesDropped: y.framesDropped - x.framesDropped, maxReliableWaitMsEver: Math.round(y.maxReliableWaitMs), stateOutcomes: y.stateOutcomes, stateOutcomesLetGo: y.stateOutcomesLost, structureReserveBytes: y.structureReserveBytes, loanBytes: Math.round(y.loanBytes), loanPeakBytes: Math.round(y.loanPeakBytes), loanOpenAtTheEnd: Math.round(y.loanOpen), heldForTheCap: y.capHeld };
      };
      const lost = (o: Ops): number => (o.gateway as unknown as { replicasLost?: number } | null)?.replicasLost ?? 0;
      report.minute = { pilot: whole(pilot), watcher: whole(watcher), partsDestroyed: pilot.of('event').filter((m) => m.event.type === 'partDestroyed').length, islandAtStart: islandOf(start) ? islandOf(start)!.members.length : null, islandAtEnd: islandOf(end) ? islandOf(end)!.members.length : null, replicasToldLost: lost(end) - lost(start), sustainedBudgetBytesPerS: 6000 };
      report.commands = commands;
      report.seconds = seconds;
      write();
      console.log(JSON.stringify({ ...report, seconds: undefined }, null, 1));
      // AN OPERATION IS NOT STARVED: every command sent during the minute was answered, inside the bound.
      for (const c of commands) expect(c.answerMs, `the command of the ${c.who} at second ${c.atS} of the wreck's minute (answered ${c.ok === null ? 'never' : c.ok ? 'ok' : `no: ${c.reason}`})`).not.toBeNull();
      const slowest = Math.max(...commands.map((c) => c.answerMs ?? Infinity));
      expect(slowest, 'the slowest answer to a command while the wreck lay there, ms').toBeLessThanOrEqual(ANSWER_MS);
    } finally {
      pilot.stop();
      watcher.stop();
    }
  }, 400_000);
});

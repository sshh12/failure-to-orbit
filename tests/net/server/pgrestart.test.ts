/**
 * POSTGRES RESTARTED UNDER A LIVE DIRECTORY (the brief's row; ARCHITECTURE 15.4), ON THE HOST STACK, ONE ISOLATE,
 * the combined shape: the database is stopped and started again by the launcher (`pg_ctl stop`, a stated time
 * down, `pg_ctl start`) while a pilot is under thrust and while a claim is being committed, and the game process
 * LIVES THROUGH IT:
 *
 *   STACK_NAME=fto-server-persistence NET=1 STACK_GAME_ACCOUNTS_PER_ADDRESS_HOUR=1000 \
 *     npm run stack -- --fresh --rules=default -- npx vitest run tests/net/server/pgrestart.test.ts
 *
 * (about three minutes; the numbers are out/scratch/server-persistence/pgrestart.json.)
 *
 * WHAT MUST HOLD at every point, each checked and each failure kept:
 *  1. THE CLOCKS FREEZE: while the process says `recovering` the pilot's island stands at one tick, the tick the
 *     shard states as frozen, and the live clock with it;
 *  2. THE LEASE IS TAKEN AGAIN WITH A HIGHER TOKEN, by the same process (its instance tag is the same: no restart);
 *  3. THE KEPT BATCHES ARE WRITTEN EXACTLY ONCE: no chunk of the journal overlaps another of its island, no island
 *     has two checkpoints of one transaction, the store's head is the process's durable batch, and every input
 *     sample the pilot sent is acknowledged or was told dropped (none is silent);
 *  4. NOTHING IS ROLLED BACK: the island steps on from the frozen tick (never a tick below it), the client is
 *     sent no new island (no `islandEnter`: its replica holds) and its frames' ticks never go back, its socket is
 *     the one it had (no reconnect);
 *  5. THE FREEZE IS THE DATABASE'S RESTART PLUS AT MOST 2 s (the process's own account, `recovery.last.freezeMs`,
 *     against what the launcher measured from the stop's start to the server accepting connections);
 *  6. A CLAIM UNDER WAY (the attach of a pilot who left its seat in flight, sent a moment before the stop) is
 *     answered once, made, and the craft is there once.
 *
 * NOT HERE (said in the hand-off): a dock commit (no docking mechanics over the wire), the split shape, the
 * pinned image, a restart that outlasts the sockets' loss timeout.
 */
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import { hashLibrary } from '@/core/defs/hash';
import { loadLibrary, repoRoot } from '../../../tools/sim/realWorld';
import { WireClient } from './client';
import { LEAD_TICKS, ops, recordScript, SCENARIO, ScriptPlayer, type Ops } from './script';
import { endpoints, pgRestart, servedCommit, sleep, stackState, until } from './stack';

const SCRIPT_S = 80;
/** A claim is of a craft that has left its pad's record (31 s after its seat at full throttle). */
const CLEAR_S = 34;

interface Point {
  kind: 'ascent' | 'claim';
  /** How far into the flight, s. */
  atS: number;
  mode: 'fast' | 'immediate';
  downMs: number;
  /** A claim: how long before the stop the attach is sent, ms. */
  delayMs: number;
}

const POINTS: Point[] = [
  { kind: 'ascent', atS: 10, mode: 'fast', downMs: 0, delayMs: 0 },
  { kind: 'ascent', atS: 20, mode: 'immediate', downMs: 1500, delayMs: 0 },
  { kind: 'claim', atS: CLEAR_S, mode: 'fast', downMs: 0, delayMs: 40 },
  { kind: 'claim', atS: CLEAR_S + 8, mode: 'fast', downMs: 500, delayMs: 0 },
];

/** What the store holds twice, if anything: journal chunks of one island that overlap, checkpoints of one island in one transaction; and its head. */
async function storeTwice(): Promise<{ journalOverlaps: number; checkpointTwice: number; head: number; crafts: { id: string; vessel_id: string; owner_account: string | null }[] }> {
  const c = new pg.Client({ connectionString: stackState().postgres.url });
  await c.connect();
  try {
    const n = async (text: string): Promise<number> => Number((await c.query<{ n: string }>(text)).rows[0]!.n);
    const journalOverlaps = await n('select count(*) as n from lobby.island_jrnl a join lobby.island_jrnl b on a.island_id = b.island_id and a.seq <= b.seq_to and b.seq <= a.seq_to and a.ctid <> b.ctid');
    const checkpointTwice = await n('select count(*) as n from (select island_id, ord from lobby.island_ckpt group by island_id, ord having count(*) > 1) x');
    const head = await n('select seq as n from lobby.store_head where id = 1');
    const crafts = (await c.query<{ id: string; vessel_id: string; owner_account: string | null }>('select id, vessel_id, owner_account from lobby.craft')).rows;
    return { journalOverlaps, checkpointTwice, head, crafts };
  } finally {
    await c.end();
  }
}

describe('Postgres restarted under a live directory: combined shape, host stack, one isolate', () => {
  it('during an ascent and during a claim commit: the clocks freeze, the lease is taken again with a higher token, the kept batches are written once, nothing is rolled back', async () => {
    const commit = servedCommit();
    const file = path.join(repoRoot, 'out', 'scratch', 'server-persistence', 'pgrestart.json');
    const points: Record<string, unknown>[] = [];
    const failures: string[] = [];
    const summary: Record<string, unknown> = { where: 'host stack (Windows host Node processes, embedded Postgres 18), combined shape, ONE isolate; never a pinned-image number', commit, points, failures };
    const write = (): void => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify(summary, null, 1)}\n`);
    };
    const defs = await loadLibrary();
    const scenario = defs.scenarios[SCENARIO]!;
    const health = (await (await fetch(`${endpoints().api[0]}/healthz`)).json()) as { buildId: string };
    await until('the game process active', async () => (await ops()).state === 'active', 60_000, 200);
    const first = await ops();
    summary.rules = first.rules;
    expect(first.rules?.id, 'flown on the default rules: start the stack with --rules=default').toBe('default');
    expect(first.defsHash).toBe(hashLibrary(defs));

    const client = await WireClient.create(`PG${(Date.now() % 1_000_000).toString(36).toUpperCase()}`.slice(0, 14), health.buildId, first.defsHash);
    client.connect();
    await client.untilOnline(20_000);
    const startOne = Math.ceil((client.tickNow()! + 40 * TICKS_PER_SECOND) / 4) * 4;
    const reference = await recordScript(startOne, SCRIPT_S);
    const seat = await client.spawn({ vehicleId: scenario.vehicle, site: scenario.site, pad: scenario.pad!, slot: { kind: 'live' }, name: 'Pg restart' });
    expect(seat.ok, `the spawn: ${seat.ok ? '' : seat.reason}`).toBe(true);
    const vesselId = seat.ok ? seat.vesselId : '';
    const player = new ScriptPlayer(client, reference.script, Math.ceil((client.tickNow()! + 2 * TICKS_PER_SECOND) / 4) * 4);
    const firstSeq = client.nextInputSeq();
    let playing = true;
    const pump = setInterval(() => {
      if (playing) player.play(SCRIPT_S * TICKS_PER_SECOND);
    }, 5);
    const islandOf = (o: Ops): NonNullable<Ops['islands']>[number] | undefined => o.islands?.find((i) => i.members.includes(vesselId));
    // The client's frames, sampled: their ticks never go back, and the longest time without one is the freeze as a pilot sees it.
    let lastFrameTick = client.frameTick;
    let lastFrameAt = performance.now();
    let frameGapMs = 0;
    let wentBack = 0;
    const frames = setInterval(() => {
      const t = client.frameTick;
      if (t === lastFrameTick) return;
      if (t < lastFrameTick) wentBack++;
      frameGapMs = Math.max(frameGapMs, performance.now() - lastFrameAt);
      lastFrameTick = t;
      lastFrameAt = performance.now();
    }, 5);

    try {
      for (const [n, p] of POINTS.entries()) {
        const point: Record<string, unknown> = { ...p };
        points.push(point);
        const fail = (what: string): void => {
          failures.push(`point ${n} (${p.kind} at T+${p.atS} s, ${p.mode}, down ${p.downMs} ms): ${what}`);
        };
        await until(`the flight at T+${p.atS} s`, () => player.at(p.atS * TICKS_PER_SECOND), 120_000, 5);
        let reqId = -1;
        if (p.kind === 'claim') {
          // The pilot leaves its seat in flight (the craft flies on, unattended) and claims it again.
          const c = new pg.Client({ connectionString: stackState().postgres.url });
          await c.connect();
          try {
            await until('the craft off its pad\'s record', async () => (await c.query<{ pad: string | null }>('select pad from lobby.vessel where id = $1', [vesselId])).rows[0]?.pad === null, 40_000, 500);
          } finally {
            await c.end();
          }
          playing = false;
          const left = await client.detach();
          if (!left.ok) fail(`the pilot could not leave its seat: ${left.reason}`);
          await sleep(300);
        }
        const before = await ops();
        const entersBefore = client.of('islandEnter').length;
        const connectsBefore = client.connects;
        const recoveriesBefore = before.recovery?.count ?? 0;
        frameGapMs = 0;
        wentBack = 0;
        lastFrameAt = performance.now();

        // What the process says of itself while the database is away.
        const seen: { state: string; tick: number | null; live: number | null }[] = [];
        let watching = true;
        const watcher = (async (): Promise<void> => {
          while (watching) {
            try {
              const o = await ops();
              seen.push({ state: o.state, tick: islandOf(o)?.tick ?? null, live: o.universe?.liveTick ?? null });
            } catch {
              // (A reading that met the process between two states: the next one counts.)
            }
            await sleep(60);
          }
        })();

        // ---- THE RESTART.
        if (p.kind === 'claim') reqId = client.sendAttach(vesselId);
        if (p.delayMs > 0) await sleep(p.delayMs);
        const answeredBefore = p.kind === 'claim' ? client.answerTo(reqId) !== null : null;
        const restart = await pgRestart(p.mode, p.downMs);
        point.restart = { stopMs: Math.round(restart.stopMs), downMs: Math.round(restart.downMs), startMs: Math.round(restart.startMs), ms: Math.round(restart.ms) };
        let after = await ops();
        await until('the process active again, its recovery counted', async () => ((after = await ops()), after.state === 'active' && (after.recovery?.count ?? 0) > recoveriesBefore), 40_000, 50);
        watching = false;
        await watcher;
        const rec = after.recovery!.last!;
        point.recovery = { why: rec.why, freezeMs: Math.round(rec.freezeMs), attempts: rec.attempts, token: rec.token, previous: rec.previous, batchesKeptAtTheLoss: rec.batchesKeptAtTheLoss, batchesWrittenAfter: rec.batchesWrittenAfter, batchesTheDatabaseAlreadyHeld: rec.batchesTheDatabaseAlreadyHeld };
        point.answeredBeforeTheStop = answeredBefore;

        // 2. The same process, a higher token.
        if (after.instance !== before.instance) fail(`the process is another (${before.instance} -> ${after.instance}): it did not live through the restart`);
        if (!(BigInt(after.lease.token ?? '0') > BigInt(before.lease.token ?? '0'))) fail(`the lease's token is ${after.lease.token} after ${before.lease.token}`);
        if (after.lease.token !== rec.token) fail(`the process holds the token ${after.lease.token} and its recovery took ${rec.token}`);
        point.tokens = { before: before.lease.token, after: after.lease.token };

        // 1. The clocks froze: every reading of the recovering process shows the island at the frozen tick (or, in the
        // one pass before the freeze was carried out, short of it), and the last of them at it.
        const frozen = rec.frozenIslands.find((i) => (islandOf(after)?.islandId ?? '') === i.id);
        const recovering = seen.filter((s) => s.state === 'recovering' && s.tick !== null);
        point.readingsWhileRecovering = recovering.length;
        if (!frozen) fail('the recovery states no frozen tick of the pilot\'s island');
        else {
          point.frozenTick = frozen.tick;
          for (const s of recovering) if (s.tick! > frozen.tick) fail(`the island stood at ${s.tick} while the process was recovering, past the frozen tick ${frozen.tick}`);
          const lastReading = recovering.at(-1);
          if (lastReading && lastReading.tick !== frozen.tick) fail(`the last reading of the recovering process shows the island at ${lastReading.tick}, not at the frozen tick ${frozen.tick}`);
          const lives = new Set(recovering.slice(1).map((s) => s.live));
          if (lives.size > 1) fail(`the live clock moved while the process was recovering: ${[...lives].join(', ')}`);
          // 4. Nothing rolled back: the island goes on from the frozen tick.
          const now = islandOf(after);
          if (!now || now.tick < frozen.tick) fail(`after the recovery the island stands at ${now?.tick ?? 'nothing'}, before the frozen tick ${frozen.tick}`);
          await until('the island stepping on', async () => (islandOf(await ops())?.tick ?? -1) > frozen.tick, 20_000, 50).catch(() => fail('the island did not step on after the recovery'));
        }
        if (client.of('islandEnter').length !== entersBefore + (p.kind === 'claim' ? 1 : 0)) fail(`the client was sent ${client.of('islandEnter').length - entersBefore} island(s) anew across the restart`);
        if (client.connects !== connectsBefore) fail(`the client connected ${client.connects - connectsBefore} time(s) anew: its socket did not live through the restart`);

        // 5. The freeze against the database's restart.
        point.freezeBeyondTheRestartMs = Math.round(rec.freezeMs - restart.ms);
        if (rec.freezeMs > restart.ms + 2000) fail(`the freeze took ${Math.round(rec.freezeMs)} ms; the database's restart took ${Math.round(restart.ms)} ms`);

        // 6. The claim: answered once, made, the craft there once.
        if (p.kind === 'claim') {
          const answered = await until('the answer to the claim', () => client.answerTo(reqId) !== null, 10_000, 20).then(() => true, () => false);
          const answer = client.answerTo(reqId);
          point.answer = answer ? (answer.ok ? 'ok' : answer.reason) : null;
          if (!answered) fail('the claim was never answered');
          else if (!answer!.ok) fail(`the claim was refused: ${answer!.reason}`);
          if (client.kept.filter((m) => m.type === 'seatResult' && m.reqId === reqId).length > 1) fail('the claim was answered more than once');
          await sleep(300);
          const pilots = islandOf(await ops())?.pilots ?? [];
          if (!pilots.some((x) => x.accountId === client.accountId)) fail('the claim is answered and the pilot is not aboard');
          // The script goes on from now: what it held for the time without a seat is passed over (a client never
          // stamps behind a sample it has sent: the session layer repeats only what is within a quarter of a
          // second of its newest stamp), and the levers are stated again where the pilot left them.
          const now = client.tickNow()!;
          while (player.next < player.script.length && player.startTick + player.script[player.next]!.offset <= now + LEAD_TICKS) {
            const e = player.script[player.next++]!;
            if (e.input.kind === 'controls') player.lastControls = e;
          }
          if (player.lastControls) player.send(player.lastControls, now + LEAD_TICKS);
          playing = true;
        }

        // 3. Written once; no input silent.
        // BY NUMBER, of the samples sent UP TO HERE (the script plays on, and the newest few are always on their way
        // to their batch: a count against everything sent can never be met while a flight is steered).
        const upTo = client.nextInputSeq();
        await until('every input sample acknowledged or told dropped', () => client.silent(firstSeq, upTo).length === 0, 10_000, 50).catch(() => fail(`of the input samples ${firstSeq} to ${upTo - 1} these are neither acknowledged nor told dropped: ${client.silent(firstSeq, upTo).join(', ')}`));
        const twice = await storeTwice();
        const settled = await ops();
        point.store = { journalOverlaps: twice.journalOverlaps, checkpointTwice: twice.checkpointTwice, head: twice.head, durableSeq: settled.store.durableSeq };
        if (twice.journalOverlaps > 0) fail(`${twice.journalOverlaps} journal chunk(s) overlap another of their island: a batch was written twice`);
        if (twice.checkpointTwice > 0) fail(`${twice.checkpointTwice} island(s) have two checkpoints of one transaction`);
        if (twice.head > settled.store.durableSeq) fail(`the store's head is batch ${twice.head}, past the process's durable batch ${settled.store.durableSeq}`);
        const mine = twice.crafts.filter((c) => c.vessel_id === vesselId);
        if (mine.length !== 1 || mine[0]!.owner_account !== client.accountId) fail(`the craft is there ${mine.length} times after the restart`);
        point.inputs = { sent: player.sentInputs, acknowledged: client.ackedInputs, toldDropped: client.droppedInputs, late: client.lateInputs };
        point.client = { longestTimeWithoutAFrameMs: Math.round(frameGapMs), framesWentBack: wentBack };
        if (wentBack > 0) fail(`the client's frames went back ${wentBack} time(s)`);
        point.destroyed = client.of('event').filter((m) => m.event.type === 'partDestroyed').length;
        point.failures = failures.filter((x) => x.startsWith(`point ${n} `)).length;
        write();
        console.log(`pg restart point ${JSON.stringify(point)}`);
      }
    } finally {
      clearInterval(pump);
      clearInterval(frames);
      client.stop();
    }
    summary.connections = (await ops()).connections;
    write();
    expect(failures, 'Postgres restarted under a live directory').toEqual([]);
  }, 600_000);
});

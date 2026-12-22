/**
 * THE SHARD ON TWO THREADS AGAINST THE SHARD IN ONE ISOLATE (server/shard/split.ts; the directory seam's stage 5
 * with the sessions on it): the ONE `Universe` on this thread with the directory's half of the shard, the join
 * of every session's stream and the frames; the shard's core with its host, its islands and the sessions'
 * `IslandStream` in a worker thread, behind a mirror and the door.
 *
 *   ONE INPUT LOG BOTH WAYS   the flight log of `./flightLog.ts` (two pilots under thrust with moving levers, a
 *                             seat left and a socket lost, a resync, the documents, seeds, a migration, a freeze
 *                             and a thaw, a drain, a restart from the store, the flight going on) flown on the
 *                             core in one isolate and on the two threads: EVERY WORD THE SHARD SAYS IS THE SAME,
 *                             IN ORDER AND TO THE BYTE: the batches for the store, every frame of every session,
 *                             every acknowledgement, the islands' ticks and hashes three times a second, the
 *                             drained and the restored island. The first word that differs is named.
 *   WHAT THE SEAM CARRIES     how many exchanges of the mirror and calls of the door a pass makes, and what a
 *                             pass takes both ways (printed; no line of time is asserted).
 *
 * The worker runs the sources under tsx; the ground is the flat stand-in. The numbers are written to
 * out/scratch/server-persistence/split.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { InputSample } from '@/core/contracts/net';
import type { FromShard, IslandLine, Seed } from '../../../server/link/messages';
import { firstDifference, flyLog, recordOf } from './flightLog';
import { makeRig, type Rig } from './rig';

const report: Record<string, unknown> = { where: 'the unit rig: one process, the directory on the test thread, the shard\'s core in a worker thread under tsx; the flat stand-in for ground; the rig\'s clock' };
function keep(): void {
  const dir = process.env.SP_SCRATCH_DIR ?? path.join(process.cwd(), 'out', 'scratch', 'server-persistence');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'split.json'), `${JSON.stringify(report, null, 1)}\n`);
}

describe('the shard on two threads: the universe and the join on this thread, the core with its islands in a worker', () => {
  it('ONE INPUT LOG BOTH WAYS: every word the shard says, the batches, every session\'s frames, the islands\' ticks and hashes, the same to the byte as one isolate', async () => {
    const tOne = performance.now();
    const one = await flyLog(await makeRig(null, { rules: 'default', shape: 'one' }));
    const oneMs = performance.now() - tOne;
    const tSplit = performance.now();
    const first = await makeRig(null, { rules: 'default', shape: 'split' });
    expect(first.shape).toBe('split');
    const split = await flyLog(first);
    const splitMs = performance.now() - tSplit;

    const a = recordOf(one.rigs);
    const b = recordOf(split.rigs);
    // The flight is a flight: both islands under thrust, a drain, a restore, and frames to five sessions.
    expect(a.counts.server).toBeGreaterThan(400);
    // (A batch for every pass in which something flew or was decided: how many more a session's own pass leaves is the universe's, request universe-directory-31 item 2.)
    expect(a.counts.batch).toBeGreaterThan(300);
    expect(a.counts.ack).toBeGreaterThan(250);
    expect(Object.keys(a.sessions).sort()).toEqual(['0/1', '0/2', '0/3', '1/11', '1/12']);
    expect(one.frozen.islands.length).toBeGreaterThan(0);
    expect(one.ready.islands.map((i) => [i.islandId, i.tick, i.hash])).toEqual(one.frozen.islands.map((i) => [i.islandId, i.tick, i.hash]));

    // TO THE BYTE: no word differs (the first one that does is said whole, both ways), and so not one session's message.
    const differs = firstDifference(a, b);
    const seam = split.rigs.map((r) => r.seam!);
    const passes = seam.reduce((n, s) => n + s.passes, 0);
    report.comparison = {
      words: a.lines.length,
      counts: a.counts,
      digest: { oneIsolate: a.digest, twoThreads: b.digest },
      firstWordThatDiffers: differs,
      sessions: Object.fromEntries(Object.entries(a.sessions).map(([k, v]) => [k, v.length])),
      drained: one.frozen.islands.map((i) => [i.islandId, i.tick, i.hash]),
      // (`told`: the exchanges by which the worker's stream handed on an effect the directory decided for a session: one an effect, not one a tick.)
      seam: { passes, exchanges: seam.reduce((n, s) => n + s.exchanges, 0), told: seam.reduce((n, s) => n + s.told, 0), doorCalls: seam.reduce((n, s) => n + s.doorCalls, 0), exchangesPerPass: seam.reduce((n, s) => n + s.exchanges, 0) / passes, doorCallsPerPass: seam.reduce((n, s) => n + s.doorCalls, 0) / passes },
      wallMs: { oneIsolate: oneMs, twoThreads: splitMs, note: 'the whole flight with its rigs\' starts (two worker threads under tsx in the second)' },
    };
    keep();
    // (Two flights that differ are kept whole, word for word, for whoever looks for the cause.)
    if (differs) {
      const dir = process.env.SP_SCRATCH_DIR ?? path.join(process.cwd(), 'out', 'scratch', 'server-persistence');
      fs.writeFileSync(path.join(dir, 'split-words-one.txt'), `${a.lines.join('\n')}\n`);
      fs.writeFileSync(path.join(dir, 'split-words-two.txt'), `${b.lines.join('\n')}\n`);
    }
    console.log(`the shard on two threads, one input log both ways: ${JSON.stringify(report.comparison)}`);
    expect(differs, 'the first word the two shards say differently').toBeNull();
    expect(b.lines.length).toBe(a.lines.length);
    expect(b.digest).toBe(a.digest);
    for (const [session, list] of Object.entries(a.sessions)) expect(b.sessions[session], `the messages of session ${session}`).toEqual(list);
    // The same island was drained and the same restored, tick and hash.
    expect(split.frozen.islands).toEqual(one.frozen.islands);
    expect(split.ready.islands).toEqual(one.ready.islands);
    // And the two stores hold the same universe when the flights end (the reference rules of the storage contract over the same batches).
    expect(split.rigs[1]!.stored.seq).toBe(one.rigs[1]!.stored.seq);
    expect([...split.rigs[1]!.stored.vessels.keys()].sort()).toEqual([...one.rigs[1]!.stored.vessels.keys()].sort());
    // (And the two logs: what a shard writes of its own work, line for line.)
    expect(split.rigs.map((r) => r.logged)).toEqual(one.rigs.map((r) => r.logged));
  }, 600_000);

  /**
   * A WORKER KILLED UNDER ITS DIRECTORY (15.4: "a worker dies, the directory survives"), TO THE UNIVERSE'S RULE FOR
   * A HOST THAT IS GONE (src/universe/hostGone.ts; server/shard/split.ts `workerGone`, `passAlone`, `takeOver`):
   * the directory, its clocks and its sessions stand; the dead isolate's islands are fenced and held, their
   * pilot on a clock of her own that stands, and she is told so; another isolate restores exactly those islands
   * from the store, read when it holds every batch the directory handed it; the directory follows each back and
   * releases it, its pilot behind the clock she was on with the rejoin offered; NOTHING IS RUN FAST, AND NO
   * LEVER SAMPLE IS LEFT UNANSWERED: each is acknowledged or told dropped, once.
   */
  const SEAT = { vehicleId: 'meridian-lunar', site: 'ka-lae', pad: 'lc-1' };
  const LEAD = 18;
  interface Killed {
    /** The island's hash at every tick a pass left it at. */
    hashes: Map<number, string>;
    /** Every tick a line of the island was seen at, in the order the lines were said. */
    ticks: number[];
    acked: number[];
    dropped: number[];
    sent: number;
    /** The samples acknowledged or told dropped when the worker was ended, and those sent by then. */
    answeredAtTheKill: number;
    sentAtTheKill: number;
    enters: number;
    tookOver: Extract<FromShard, { t: 'tookOver' }> | null;
    before: IslandLine | null;
    gone: Awaited<ReturnType<Rig['kill']>> | null;
    killWallMs: number;
    said: Record<string, number>;
    logged: Record<string, unknown>[];
    /** What the pilot's session was sent from the kill on: her own clock's messages and the notices, in order. */
    clocks: { rate: number; limitedBy: string | null; text: string | null; offers: string[] }[];
    notices: { kind: string; text: string }[];
    /** How many messages of an island (its frames, its operations, its events) she was sent between the worker's end and the hand-over to the next. */
    islandMessagesInTheOutage: number;
    seam: Rig['seam'];
  }
  /**
   * A pilot lifts off and flies `passes` passes with a lever sample each (the island's line is asked BEFORE each
   * sample: every line is an island as a pass left it). Before pass `at` the island's line is taken (`before`);
   * then the worker is ended: BETWEEN two passes with nothing in flight (`between`), between two passes WITH THE
   * LAST PASS'S SAMPLE STILL UNACKNOWLEDGED (`pending`: its acknowledgement waited for its batch in the dead
   * core), or WITH A PASS UNDER WAY that carries three samples (`midPass`); and another takes over. Or never (the
   * flight the others are held against, with the same passes). `outageS`: the rig's clock stands that much
   * later at the hand-over.
   */
  async function flight(how: 'never' | 'between' | 'pending' | 'midPass', o: { at?: number; passes?: number; outageS?: number } = {}): Promise<Killed> {
    const at = o.at ?? 120;
    const passes = o.passes ?? 240;
    const a = await makeRig(null, { rules: 'default', shape: 'split' });
    const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
    const pass = async (): Promise<void> => {
      await a.run(1 / 30 - 0.001);
      await settled();
    };
    a.tell({ t: 'open', session: 1, accountId: 'acc-1', callsign: 'ANN', token: 'tok-1', resume: false });
    for (let n = 0; n < 6; n++) await pass();
    a.client(1, { type: 'spawn', reqId: 1, request: { ...SEAT, slot: { kind: 'live' }, name: 'Killed' } });
    for (let n = 0; n < 30; n++) await pass();
    const t0 = await a.liveTick();
    const out: Killed = { hashes: new Map(), ticks: [], acked: [], dropped: [], sent: 0, answeredAtTheKill: 0, sentAtTheKill: 0, enters: 0, tookOver: null, before: null, gone: null, killWallMs: 0, said: {}, logged: a.logged, clocks: [], notices: [], islandMessagesInTheOutage: 0, seam: a.seam };
    let asked = 1000;
    a.client(1, { type: 'command', cmdId: 7, tick: t0 + LEAD, command: { kind: 'sas', on: true } }, { type: 'command', cmdId: 8, tick: t0 + LEAD, command: { kind: 'stage' } });
    const levers = (k: number, more = 0): InputSample => ({ seq: ++out.sent, applyTick: t0 + LEAD + 4 * k + more, sasHold: null, throttle: 255, pitch: -(k % 4), yaw: k % 7 === 0 ? 2 : 0, roll: 0, tx: 0, ty: 0, tz: 0 });
    const sample = (k: number, n = 1): void => {
      a.tell({ t: 'ask', id: ++asked, what: 'islands' });
      a.client(1, { type: 'input', samples: Array.from({ length: n }, (_, i) => levers(k, i)) });
    };
    const answered = (): number => a.said.filter((m) => m.t === 'ack' || m.t === 'drop').length;
    let messagesAtTheKill = 0;
    const kill = async (): Promise<void> => {
      out.answeredAtTheKill = answered();
      out.sentAtTheKill = out.sent;
      messagesAtTheKill = (a.messages.get(1) ?? []).length;
      const t = performance.now();
      out.gone = await a.kill({ midPass: how === 'midPass', ...(o.outageS !== undefined ? { outageS: o.outageS } : {}) });
      out.killWallMs = performance.now() - t;
      out.tookOver = a.last('tookOver') ?? null;
      await settled();
    };
    for (let k = 0; k < passes; k++) {
      if (k === at) {
        // (Asked twice: the pass that answers the first question brings the island to the clock, the second finds it standing there.)
        await a.islands();
        out.before = (await a.islands())[0] ?? null;
        await settled();
        if (how === 'between') await kill();
        else if (how === 'pending') {
          // (The pass of this sample is whole: its journal row is with the store, its acknowledgement waits in the core that is ended now.)
          sample(k);
          await pass();
          await kill();
          continue;
        } else if (how === 'midPass') {
          // (With a pass under way: the pass that carries these three samples is the one the thread ends in. The
          // clock goes on by its control tick after it.)
          sample(k, 3);
          await kill();
          await a.jump(1 / 30);
          await settled();
          continue;
        }
      }
      sample(k);
      await pass();
    }
    // (The last samples' acknowledgements wait for their batch: a few passes more.)
    for (let n = 0; n < 8; n++) await pass();
    for (const m of a.said) {
      out.said[m.t] = (out.said[m.t] ?? 0) + 1;
      if (m.t === 'ack') out.acked.push(m.seq);
      if (m.t === 'drop') out.dropped.push(m.seq);
      // (The FIRST line seen at a tick: the island as the pass that brought it there left it. A line asked again at
      // the same tick, after a sample was queued for a later one, is the same island with another queue.)
      if (m.t === 'answer' && Array.isArray(m.data)) {
        for (const line of m.data as IslandLine[]) {
          out.ticks.push(line.tick);
          if (!out.hashes.has(line.tick)) out.hashes.set(line.tick, line.hash);
        }
      }
    }
    const sent = a.messages.get(1) ?? [];
    out.enters = sent.filter((m) => m.type === 'islandEnter').length;
    if (how !== 'never') {
      const since = sent.slice(messagesAtTheKill);
      for (const m of since) {
        if (m.type === 'clock' && m.role === 'own') out.clocks.push({ rate: m.clock.rate, limitedBy: m.clock.limitedBy?.kind ?? null, text: m.clock.limitedBy?.text ?? null, offers: m.offers.map((x) => x.kind) });
        if (m.type === 'notice') out.notices.push({ kind: m.kind, text: m.text });
      }
      const enter = since.findIndex((m) => m.type === 'islandEnter');
      out.islandMessagesInTheOutage = since.slice(0, Math.max(0, enter)).filter((m) => m.type.startsWith('island') || m.type === 'event' || m.type === 'near').length;
    }
    return out;
  }

  /** How two flights compare tick for tick: the ticks both saw, and those whose hash differs. */
  const compared = (killed: Killed, never: Killed): { compared: number; differ: number[] } => {
    let n = 0;
    const differ: number[] = [];
    for (const [tick, hash] of killed.hashes) {
      const other = never.hashes.get(tick);
      if (other === undefined) continue;
      n++;
      if (other !== hash) differ.push(tick);
    }
    return { compared: n, differ };
  };
  /** Every sample of a flight was answered once: acknowledged or told dropped, never both, never neither. */
  const answeredOnce = (f: Killed): void => {
    const all = [...f.acked, ...f.dropped];
    expect(all.length, 'answers: one a sample').toBe(f.sent);
    expect(new Set(all).size, 'no sample answered twice').toBe(f.sent);
    expect([...new Set(all)].sort((x, y) => x - y)).toEqual(Array.from({ length: f.sent }, (_, i) => i + 1));
  };

  it('A WORKER KILLED BETWEEN TWO PASSES: another isolate takes the island from the store at the tick and hash it stood at; the session keeps its socket and is sent the island whole; no acknowledged input is lost; AND THE FLIGHT GOES ON AS THE FLIGHT THAT WAS NEVER KILLED, hash for hash', async () => {
    const never = await flight('never');
    const killed = await flight('between');
    // The flight that was never killed is a flight under thrust, every sample acknowledged.
    expect(never.hashes.size).toBeGreaterThan(200);
    expect(never.acked.length).toBe(never.sent);
    expect(never.enters).toBe(1);
    // THE DIRECTORY STOOD: the island was fenced (a new epoch) and held for the next host with its pilot aboard,
    // nothing of it was closed, the session kept (no socket lost, nothing opened again). (THE ISLAND THE PILOT FLEW IN before
    // the kill, by the line taken then - the directory's number for it, not the case's: it was i1 until a launch was booked
    // before its seat, request universe-directory-45 way (a), and is i2 since.)
    expect(killed.gone!.gone.held.map((g) => [g.islandId, g.pilots])).toEqual([[killed.before!.islandId, ['acc-1']]]);
    expect(killed.gone!.gone.held[0]!.epoch).toBeGreaterThan(1);
    expect(killed.gone!.gone.closed).toEqual([]);
    expect(killed.gone!.sessions).toBe(1);
    expect(killed.said.opened).toBe(1);
    expect(killed.said.tookOver).toBe(1);
    // THE ISLAND IS BACK AT THE TICK AND HASH IT STOOD AT WHEN THE WORKER WAS ENDED (every pass's rows were with the
    // directory, and the store has what the directory made), which is the hash that tick has in the flight never killed.
    const restored = killed.tookOver!.islands;
    expect(restored).toHaveLength(1);
    expect({ tick: restored[0]!.tick, hash: restored[0]!.hash }).toEqual({ tick: killed.before!.tick, hash: killed.before!.hash });
    expect(never.hashes.get(restored[0]!.tick)).toBe(restored[0]!.hash);
    expect(killed.tookOver!.restoredInexact).toEqual([]);
    // THE SESSION IS SENT ITS ISLAND WHOLE, ONCE MORE (the stream that knew what its replica held is gone with the host).
    expect(killed.enters).toBe(2);
    // NO ACKNOWLEDGED INPUT IS LOST, and none is dropped: every sample is acknowledged in both flights.
    expect(killed.dropped).toEqual([]);
    expect(killed.acked.length).toBe(killed.sent);
    answeredOnce(killed);
    // SHE WAS TOLD: her clock, which stood (rate 0, held, in words), then a clock of her own that runs again; and
    // a notice in words that the flight was restored.
    expect(killed.clocks.length).toBeGreaterThanOrEqual(2);
    expect(killed.clocks[0]).toMatchObject({ rate: 0, limitedBy: 'held' });
    expect(killed.clocks[0]!.text).toMatch(/failed/);
    expect(killed.clocks.at(-1)!.rate).toBe(1);
    expect(killed.notices.filter((n) => n.text.startsWith('Flight restored:'))).toHaveLength(1);
    // (Nothing she was told was rolled back: the store was read when it held every batch.)
    expect(killed.notices.filter((n) => n.kind === 'resync')).toEqual([]);
    // AND THE FLIGHT GOES ON AS THE ONE THAT WAS NEVER KILLED: every tick both flights saw has one hash (the rig's
    // clock did not move over the kill: an outage is another case).
    const c = compared(killed, never);
    report.killBetweenPasses = { held: killed.gone!.gone.held, restored: restored.map((i) => [i.islandId, i.tick, i.hash]), ticksCompared: c.compared, ticksThatDiffer: c.differ.length, firstThatDiffers: c.differ[0] ?? null, inputs: { sent: killed.sent, acknowledged: killed.acked.length, dropped: killed.dropped.length }, islandEnters: killed.enters, passesAlone: killed.gone!.alone, herClocks: killed.clocks, notices: killed.notices, killToTheNewWorkersFirstPassWallMs: killed.killWallMs, note: 'the wall time holds the second worker thread\'s start under tsx (the transpiler, the library)' };
    keep();
    console.log(`the shard on two threads, a worker killed between two passes: ${JSON.stringify(report.killBetweenPasses)}`);
    expect(c.compared).toBeGreaterThan(200);
    expect(c.differ).toEqual([]);
  }, 600_000);

  it('A WORKER KILLED WITH AN ACKNOWLEDGEMENT WAITING IN IT: the sample\'s journal row is with the store, so the island that comes back has it, and THE DIRECTORY SAYS THE ACKNOWLEDGEMENT THE DEAD CORE HELD; every sample is answered once, none is flown twice', async () => {
    const never = await flight('never');
    const killed = await flight('pending');
    // THE ISLAND CAME BACK EXACT (the sample is in its queue: the store held the batch of the pass that took it).
    expect(killed.tookOver!.restoredInexact).toEqual([]);
    // (At the kill one sample more was sent than answered: the one whose acknowledgement waited for its batch.)
    expect(killed.sentAtTheKill - killed.answeredAtTheKill).toBe(1);
    expect(killed.dropped).toEqual([]);
    answeredOnce(killed);
    // (Nothing was flown again from a frame: the sample was in the island that came back.)
    expect(killed.seam!.replayed).toBe(0);
    const c = compared(killed, never);
    report.killWithAnAcknowledgementWaiting = { inputs: { sent: killed.sent, acknowledged: killed.acked.length, dropped: killed.dropped.length, sentAtTheKill: killed.sentAtTheKill, answeredAtTheKill: killed.answeredAtTheKill }, replayed: killed.seam!.replayed, ticksCompared: c.compared, ticksThatDiffer: c.differ.length };
    keep();
    console.log(`the shard on two threads, a worker killed with an acknowledgement waiting in it: ${JSON.stringify(report.killWithAnAcknowledgementWaiting)}`);
    // (The ticks are in the report and not held to the flight never killed: the worker ended a control tick after
    // the island's last step, so its pilot is that much behind the clock she was on and each line of the island
    // is taken with one sample more in its queue, which an island's hash covers.)
  }, 600_000);

  it('AN OUTAGE OF ONE AND A HALF SECONDS: the island stands still for it and is NOT run fast afterwards (four ticks a pass from where it was restored: no jump to the clock); its pilot is told her clock stands, then that the flight was restored and by how much she is behind; nothing of an island is sent in the outage; every sample is answered once', async () => {
    const killed = await flight('between', { outageS: 1.5 });
    const restored = killed.tookOver!.islands;
    expect({ tick: restored[0]!.tick, hash: restored[0]!.hash }).toEqual({ tick: killed.before!.tick, hash: killed.before!.hash });
    // THE ISLAND STOOD STILL AND IS NOT RUN FAST: from the tick it was restored at, every line of it is at most a
    // control tick past the one before (a jump to its clock would be 180 ticks in one).
    const after = killed.ticks.filter((t) => t >= restored[0]!.tick);
    const steps = after.slice(1).map((t, i) => t - after[i]!);
    expect(after.length).toBeGreaterThan(100);
    expect(Math.max(...steps)).toBeLessThanOrEqual(8);
    // IN THE OUTAGE SHE WAS SENT NOTHING OF AN ISLAND, and was told her clock, which stood.
    expect(killed.islandMessagesInTheOutage).toBe(0);
    expect(killed.gone!.alone).toBeGreaterThan(40);
    expect(killed.clocks[0]).toMatchObject({ rate: 0, limitedBy: 'held' });
    // AFTER IT: a clock of her own at 1x, a notice that says how far she is behind, and the rejoin among her offers.
    expect(killed.clocks.at(-1)!.rate).toBe(1);
    const notice = killed.notices.find((n) => n.text.startsWith('Flight restored:'));
    expect(notice?.text).toMatch(/^Flight restored: the server that flew it failed\. It stood for 1\.[45] s/);
    expect(notice?.text).toMatch(/behind the clock you were on/);
    // (The rejoin is offered when the flight is next at rest or coasting: this one is under thrust to its end. What she was offered is in the report.)
    expect(killed.notices.filter((n) => n.kind === 'resync')).toEqual([]);
    answeredOnce(killed);
    report.killWithAnOutage = { outageS: 1.5, passesAlone: killed.gone!.alone, restored: restored.map((i) => [i.islandId, i.tick, i.hash]), theLargestStepOfTheIslandAfter: Math.max(...steps), herClocks: killed.clocks, notices: killed.notices, inputs: { sent: killed.sent, acknowledged: killed.acked.length, dropped: killed.dropped.length } };
    keep();
    console.log(`the shard on two threads, a worker killed and an outage of 1.5 s: ${JSON.stringify(report.killWithAnOutage)}`);
  }, 600_000);

  it('A WORKER KILLED WITH A PASS UNDER WAY THAT CARRIES THREE SAMPLES: the directory is not left waiting, another isolate takes the island from what was written, the session is sent it whole, the flight goes on under its pilot, AND EVERY SAMPLE IS ANSWERED ONCE: those of the dying pass are in the island that comes back (acknowledged by the directory), flown again from the frame that carried them, or told dropped', async () => {
    const never = await flight('never');
    const killed = await flight('midPass');
    // (The island the pilot flew in before the kill, by its line: see the case above.)
    expect(killed.gone!.gone.held.map((g) => [g.islandId, g.pilots])).toEqual([[killed.before!.islandId, ['acc-1']]]);
    expect(killed.gone!.sessions).toBe(1);
    expect(killed.said.tookOver).toBe(1);
    // THE LINE: no sample waits for ever. Three were handed to the pass the worker died in.
    expect(killed.sentAtTheKill - killed.answeredAtTheKill).toBeGreaterThanOrEqual(3);
    answeredOnce(killed);
    const restored = killed.tookOver!.islands;
    expect(restored).toHaveLength(1);
    // Restored at the tick the island stood at before the pass it ended in, with the hash of that tick: what the
    // store held is the island as the last whole pass left it.
    expect({ tick: restored[0]!.tick, hash: restored[0]!.hash }).toEqual({ tick: killed.before!.tick, hash: killed.before!.hash });
    expect(never.hashes.get(restored[0]!.tick)).toBe(restored[0]!.hash);
    expect(killed.enters).toBe(2);
    // THE FLIGHT GOES ON: the island is stepped far past the tick it was restored at.
    const last = Math.max(...killed.hashes.keys());
    expect(last - restored[0]!.tick).toBeGreaterThan(100 * 4);
    const c = compared(killed, never);
    // (How the three of the dying pass were answered depends on where in the pass the thread ended: said, not asserted.)
    report.killInAPass = { restored: restored.map((i) => [i.islandId, i.tick, i.hash]), lastTick: last, ticksCompared: c.compared, ticksThatDiffer: c.differ.length, firstThatDiffers: c.differ.length > 0 ? Math.min(...c.differ) : null, inputs: { sent: killed.sent, acknowledged: killed.acked.length, dropped: killed.dropped.length, sentAtTheKill: killed.sentAtTheKill, answeredAtTheKill: killed.answeredAtTheKill }, flownAgainFromTheirFrame: killed.seam!.replayed, lostWithTheWorker: killed.seam!.lostWithAWorker, notices: killed.notices, logged: killed.logged.map((l) => l.event) };
    keep();
    console.log(`the shard on two threads, a worker killed with a pass under way: ${JSON.stringify(report.killInAPass)}`);
  }, 600_000);

  /**
   * TEN AND A HUNDRED ISLANDS (the row: "its 100 islands restored by another isolate within 10 s"): as many ships
   * parked by value on one orbit, each attended by its own pilot who holds its attitude (an island each, stepped
   * at the control rate for three seconds), and the worker ended between two passes. EVERY ISLAND IS BACK AT THE
   * TICK AND HASH IT STOOD AT and every session is sent its island; what the takeover took is printed, with the
   * part of it that is the second thread's start (the same kill with one island): a time of this rig, no line.
   */
  it('A WORKER KILLED WITH TEN AND WITH A HUNDRED ISLANDS: every island is restored at the tick and hash it stood at and every session is sent its island; what the takeover took, printed', async () => {
    const many = async (n: number): Promise<{ islands: number; restored: number; same: number; wallMs: number; passMsBefore: number; journalRows: number; checkpointBytes: number }> => {
      const a = await makeRig(null, { rules: 'default', shape: 'split' });
      const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
      const pass = async (): Promise<void> => {
        await a.run(1 / 30 - 0.001);
        await settled();
      };
      for (let i = 0; i < n; i++) a.tell({ t: 'open', session: i + 1, accountId: `acc-${i}`, callsign: `P${i}`, token: `tok-${i}`, resume: false });
      for (let k = 0; k < 6; k++) await pass();
      const made = await a.seed(...Array.from({ length: n }, (_, i): Seed => ({ form: 'vehicles', orbit: { bodyId: 'earth', periapsisAltitude: 400_000, apoapsisAltitude: 400_000, inclinationDeg: 20, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg: (i * 360) / n }, crafts: [{ vehicleId: 'solstice-kestrel', stagesAlreadyFired: 4, ownerId: `acc-${i}`, name: `Ship ${i}` }] })));
      const ships = made.made.map((m) => {
        if (!m.ok) throw new Error(`a ship was not seeded: ${m.error}`);
        return m.vesselId;
      });
      for (let i = 0; i < n; i++) a.client(i + 1, { type: 'attach', reqId: 1, vesselId: ships[i]!, clockId: null });
      for (let k = 0; k < 10; k++) await pass();
      const t0 = await a.liveTick();
      // Three seconds attended: every pilot holds its attitude with a lever sample each pass (SAS on first).
      for (let i = 0; i < n; i++) a.client(i + 1, { type: 'command', cmdId: 2, tick: t0 + LEAD, command: { kind: 'sas', on: true } });
      const w0 = performance.now();
      for (let k = 0; k < 90; k++) {
        for (let i = 0; i < n; i++) a.client(i + 1, { type: 'input', samples: [{ seq: k + 1, applyTick: t0 + LEAD + 4 * k, sasHold: null, throttle: 0, pitch: (k + i) % 3, yaw: 0, roll: 0, tx: 0, ty: 0, tz: 0 }] });
        await pass();
      }
      const passMsBefore = (performance.now() - w0) / 90;
      await a.islands();
      const before = await a.islands();
      await settled();
      const t = performance.now();
      const gone = await a.kill();
      const wallMs = performance.now() - t;
      const took = a.last('tookOver')!;
      const byId = new Map(before.map((l) => [l.islandId, l]));
      const same = took.islands.filter((l) => byId.get(l.islandId)?.tick === l.tick && byId.get(l.islandId)?.hash === l.hash).length;
      expect(gone.sessions).toBe(n);
      expect(gone.gone.held).toHaveLength(before.length);
      expect(took.restoredInexact).toEqual([]);
      for (let k = 0; k < 4; k++) await pass();
      // (Every session whose pilot is aboard an island is sent it again.)
      const entered = [...a.messages.entries()].filter(([, list]) => list.filter((m) => m.type === 'islandEnter').length >= 2).length;
      expect(entered).toBe(before.length);
      let journalRows = 0;
      let checkpointBytes = 0;
      for (const island of a.stored.islands.values()) {
        journalRows += island.journal.length;
        checkpointBytes += island.checkpoint?.bytes?.length ?? 0;
      }
      return { islands: before.length, restored: took.islands.length, same, wallMs, passMsBefore, journalRows, checkpointBytes };
    };
    const one = await many(1);
    const ten = await many(10);
    const hundred = await many(100);
    report.manyIslands = { one, ten, hundred, note: 'wallMs: from the worker\'s end to the end of the new worker\'s first pass, on the test\'s thread: the second thread\'s start under tsx (the transpiler, the library) is in every one of them, and is what the row with one island is made of; ships parked by value on one orbit, each attended and holding its attitude for three seconds' };
    keep();
    console.log(`the shard on two threads, a worker killed with one, ten and a hundred islands: ${JSON.stringify(report.manyIslands)}`);
    for (const m of [one, ten, hundred]) {
      expect(m.restored).toBe(m.islands);
      expect(m.same).toBe(m.islands);
    }
    expect(ten.islands).toBe(10);
    expect(hundred.islands).toBe(100);
  }, 900_000);
});

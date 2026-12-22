/**
 * A WORKER ISOLATE KILLED UNDER THE GATEWAY (docs/ARCHITECTURE.md 15.4: "a worker dies, the directory survives";
 * the brief's row "a worker isolate killed during an ascent ... the operator's terminate-worker command"). On the
 * host stack, combined shape, THE UNIVERSE ON THE GAME PROCESS'S MAIN THREAD AND ITS ISLANDS IN ONE WORKER
 * (`STACK_GAME_ISLAND_WORKERS=1`): a pilot under thrust, the operator's command (`POST /ops/fault/worker`), and
 * WHAT THE PILOT SEES AND FOR HOW LONG:
 *
 *  1. THE PROCESS STANDS: it stays `active`, the lease and its token are the same, the pilot's socket is the
 *     same one (no reconnect, nothing closed), no notice of a restart;
 *  2. THE ISLAND STANDS STILL FOR THE OUTAGE and is then sent whole, once: the longest gap between two frames is
 *     measured at the client, beside the outage as the directory's thread saw it and the restore in the new isolate;
 *  3. THE ISLAND IS RESTORED AT A TICK THE STORE HELD: how far behind the last frame the pilot was sent (what is
 *     flown again: at most a batch) is measured and held to the writer's interval and a pass;
 *  4. THE FLIGHT GOES ON, AND NO SAMPLE IS LEFT UNANSWERED: the pilot moves a lever thirty times a second from two
 *     seconds before the kill to ten seconds after it, so samples are in flight when the worker ends (in its
 *     pass, and acknowledgements waiting in it for their batch); every sample sent up to the hand-over is
 *     acknowledged or told dropped (`silent` is empty);
 *  5. TO THE UNIVERSE'S RULE FOR A HOST THAT IS GONE (src/universe/hostGone.ts): THE ISLAND IS NOT RUN FAST
 *     AFTERWARDS (no frame jumps to the clock: ten seconds on it stands behind the live clock by about the
 *     outage); the pilot was told her clock STANDS (rate 0, held, in words) during the outage, then a notice in
 *     words that the flight was restored and how far she is behind, and she is on a clock of her own at 1x.
 *
 * With ONE worker there is no other worker's session to hold untouched.
 *
 *   STACK_NAME=fto-server-persistence NET=1 STACK_GAME_ISLAND_WORKERS=1 STACK_GAME_ACCOUNTS_PER_ADDRESS_HOUR=1000 npm run stack -- --fresh --rules=default -- npx vitest run tests/net/server/worker.test.ts
 *
 * The numbers: out/scratch/server-persistence/worker.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import { loadLibrary, repoRoot } from '../../../tools/sim/realWorld';
import { WireClient } from './client';
import { ops, recordScript, SCENARIO, ScriptPlayer, type Ops } from './script';
import { endpoints, servedCommit, sleep, stackState, until } from './stack';

const SCRIPT_S = 80;
/** The writer's interval the game role runs with (its default unless the stack was given another): what a kill may fly again, with a pass and the commit under way. */
const BATCH_MS = Number(process.env.STACK_GAME_BATCH_MS ?? 250);
const msOf = (ticks: number): number => (ticks * 1000) / TICKS_PER_SECOND;

type Takeover = { last: { at: string; code: number; outageMs: number; restoreMs: number; sessions: number; islands: { id: string; tick: number; hash: string }[]; restoredInexact: string[] } | null; now: unknown };
type WorkerOps = Ops & { islandWorkers: number; takeover: Takeover; link: Record<string, number> | null };

describe('a worker isolate killed under the gateway: combined shape, host stack, the universe on the main thread', () => {
  it('the process, the lease and the pilot\'s socket stand; the island stands still for the outage, is restored from the store by another isolate and sent whole once; the flight goes on and samples are acknowledged again', async () => {
    const commit = servedCommit();
    const file = path.join(process.env.SP_SCRATCH_DIR ?? path.join(repoRoot, 'out', 'scratch', 'server-persistence'), 'worker.json');
    const report: Record<string, unknown> = { where: 'host stack (Windows host Node processes, embedded Postgres 18), combined shape, the universe on the main thread and ONE worker isolate; never a pinned-image number', commit };
    const write = (): void => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify(report, null, 1)}\n`);
    };
    const defs = await loadLibrary();
    const scenario = defs.scenarios[SCENARIO]!;
    const api = endpoints().api[0]!;
    const health = (await (await fetch(`${api}/healthz`)).json()) as { buildId: string };
    await until('the game process active', async () => (await ops()).state === 'active', 60_000, 200);
    const first = (await ops()) as WorkerOps;
    expect(first.islandWorkers, 'this suite flies the universe on the main thread: STACK_GAME_ISLAND_WORKERS=1').toBe(1);

    const client = await WireClient.create(`WK${(Date.now() % 1_000_000).toString(36).toUpperCase()}`.slice(0, 14), health.buildId, first.defsHash);
    client.connect();
    await client.untilOnline(20_000);
    const reference = await recordScript(Math.ceil((client.tickNow()! + 40 * TICKS_PER_SECOND) / 4) * 4, SCRIPT_S);
    const seat = await client.spawn({ vehicleId: scenario.vehicle, site: scenario.site, pad: scenario.pad!, slot: { kind: 'live' }, name: 'Worker' });
    expect(seat.ok, `the spawn: ${seat.ok ? '' : seat.reason}`).toBe(true);
    const vesselId = seat.ok ? seat.vesselId : '';
    const player = new ScriptPlayer(client, reference.script, Math.ceil((client.tickNow()! + 2 * TICKS_PER_SECOND) / 4) * 4);
    const pump = setInterval(() => player.play(SCRIPT_S * TICKS_PER_SECOND), 5);
    // THE PILOT'S FRAMES AS THEY ARRIVE: when the newest frame's tick moved, on this process's clock.
    const frames: { atMs: number; tick: number }[] = [];
    let lastTick = -1;
    const watch = setInterval(() => {
      if (client.frameTick === lastTick) return;
      lastTick = client.frameTick;
      frames.push({ atMs: performance.now(), tick: lastTick });
    }, 2);
    const islandOf = (o: Ops): NonNullable<Ops['islands']>[number] | undefined => o.islands?.find((i) => i.members.includes(vesselId));

    // THE PILOT'S OWN HAND ON A LEVER, thirty times a second while it is switched on: the throttle open, the yaw
    // lever between two notches, each sample stamped a tenth of a second ahead of her clock as she reads it (inside
    // the rules' round-trip allowance: a stamp beyond it is told dropped at the gateway and reaches no island).
    let wiggle = false;
    let wiggles = 0;
    const hand = setInterval(() => {
      const now = client.tickNow();
      if (!wiggle || now === null) return;
      client.input({ throttle: 255, pitch: 0, yaw: wiggles++ % 2, roll: 0, tx: 0, ty: 0, tz: 0 }, Math.ceil((now + TICKS_PER_SECOND / 10) / 4) * 4, null);
    }, 33);

    try {
      // Eighteen seconds first (the script's lift-off and the ascent under way), then two with her hand on the lever: frames, acknowledgements, a writer that commits.
      await sleep(18_000);
      wiggle = true;
      await sleep(2_000);
      const before = (await ops()) as WorkerOps;
      expect(before.state).toBe('active');
      expect(before.takeover.last).toBeNull();
      expect(client.ackedInputs).toBeGreaterThanOrEqual(1);
      expect(client.frameTick).toBeGreaterThan(0);
      const entersBefore = client.counts.get('islandEnter') ?? 0;
      const connectsBefore = client.connects;
      const noticesBefore = client.of('notice').length;
      const gapsBefore = frames.slice(1).map((f, i) => f.atMs - frames[i]!.atMs);
      const ackedBefore = client.ackedInputs;
      const sentBefore = client.nextInputSeq() - 1;

      // THE OPERATOR'S COMMAND: the worker isolate is ended without a word.
      const frameBefore = client.frameTick;
      const clocksBefore = client.of('clock').length;
      // (What is in flight at the command: the samples sent and not answered yet.)
      const inFlightAtTheCommand = client.silent(1, client.nextInputSeq() - 1).length;
      const tKill = performance.now();
      const res = await fetch(`${api}/ops/fault/worker`, { method: 'POST', headers: { 'x-ops-token': stackState().control!.token } });
      expect(res.status).toBe(202);
      await until('another worker has the islands', async () => ((await ops()) as WorkerOps).takeover.last !== null, 30_000, 20);
      const tTold = performance.now();
      await until('frames past the last one before the kill', () => client.frameTick > frameBefore, 30_000, 5);
      const tFrames = performance.now();
      // (Every sample numbered below this one was sent before the island's frames went on.)
      const sentByThen = client.nextInputSeq();
      const after = (await ops()) as WorkerOps;
      const took = after.takeover.last!;

      // 1. THE PROCESS, THE LEASE AND THE SOCKET STAND.
      expect(after.state).toBe('active');
      expect(after.instance).toBe(before.instance);
      expect(after.lease.token).toBe(before.lease.token);
      expect(client.connects).toBe(connectsBefore);
      expect(client.closes).toEqual([]);
      expect(client.online).toBe(true);

      // 2. THE ISLAND WAS RESTORED BY ANOTHER ISOLATE, AND SENT WHOLE ONCE.
      expect(took.islands).toHaveLength(1);
      expect(took.restoredInexact).toEqual([]);
      expect(took.sessions).toBe(1);
      await until('the island sent whole', () => (client.counts.get('islandEnter') ?? 0) > entersBefore, 5_000, 10);
      expect(client.counts.get('islandEnter') ?? 0).toBe(entersBefore + 1);

      // 3. AT A TICK THE STORE HELD: how far behind the last frame the pilot had been sent (what is flown again).
      const restoredTick = took.islands[0]!.tick;
      const flownAgainMs = msOf(Math.max(0, frameBefore - restoredTick));
      expect(flownAgainMs, 'what is flown again, ms: at most the writer\'s interval, the commit under way and a pass').toBeLessThanOrEqual(BATCH_MS + 250);

      // 4. THE FLIGHT GOES ON: ten more seconds with her hand on the lever, then two for the last answers; frames,
      // and samples acknowledged again.
      await sleep(10_000);
      wiggle = false;
      await sleep(2_000);
      const later = (await ops()) as WorkerOps;
      expect(later.state).toBe('active');
      expect(islandOf(later)?.tick ?? 0).toBeGreaterThan(restoredTick + 5 * TICKS_PER_SECOND);
      expect(client.ackedInputs).toBeGreaterThan(ackedBefore);
      expect(client.connects).toBe(connectsBefore);
      // NO SAMPLE IS LEFT UNANSWERED: every one sent up to the hand-over is acknowledged or told dropped.
      const silent = client.silent(1, sentByThen);
      expect(silent, 'samples sent up to the hand-over that were neither acknowledged nor told dropped').toEqual([]);

      // 5. TO THE RULE. THE ISLAND WAS NOT RUN FAST: twelve seconds after the hand-over it has flown at most twelve
      // seconds and a half from where it was restored (a jump to its clock would add the outage), and it stands
      // behind the live clock.
      const flownSinceMs = msOf(islandOf(later)!.tick - restoredTick);
      const sinceTakeoverMs = performance.now() - tTold;
      expect(flownSinceMs, 'what the island flew since it was restored, ms: no more than the time since').toBeLessThanOrEqual(sinceTakeoverMs + 500);
      // SHE WAS TOLD: her clock stood (rate 0, held, in words), then a notice that the flight was restored; she is on a clock of her own at 1x.
      const clocks = client.of('clock').slice(clocksBefore).filter((m) => m.role === 'own');
      const held = clocks.find((m) => m.clock.rate === 0 && m.clock.limitedBy?.kind === 'held');
      expect(held, 'her clock, standing and held, told during the outage').toBeDefined();
      const restoredNotice = client.of('notice').slice(noticesBefore).find((n) => n.text.startsWith('Flight restored:'));
      expect(restoredNotice?.text ?? '', 'the notice in words').toMatch(/^Flight restored: the server that flew it failed/);
      // (Nothing she was told was rolled back: the store was read when it held every batch.)
      expect(client.of('notice').slice(noticesBefore).filter((n) => n.kind === 'resync')).toEqual([]);
      expect(client.ownClock?.rate).toBe(1);
      expect(client.ownClock?.id, 'a clock of her own, not the live one').not.toBe('live');

      // WHAT THE PILOT SAW: the longest gap between two frames over the kill, against the gaps of the ten seconds before it.
      const over = frames.filter((f) => f.atMs >= tKill - 100);
      const gaps = over.slice(1).map((f, i) => ({ ms: f.atMs - over[i]!.atMs, fromTick: over[i]!.tick, toTick: f.tick }));
      const longest = gaps.reduce((m, g) => (g.ms > m.ms ? g : m), { ms: 0, fromTick: 0, toTick: 0 });
      const sorted = gapsBefore.slice().sort((x, y) => x - y);
      const sentAfter = client.nextInputSeq() - 1;
      report.kill = {
        islandWorkers: after.islandWorkers,
        // (The directory's thread: from the worker's end to the new worker's word that it has the islands; the restore inside the new isolate.)
        outageMsAsTheDirectorySawIt: Math.round(took.outageMs),
        restoreMsInTheNewIsolate: Math.round(took.restoreMs),
        // (This process: from the command to /ops.json stating the takeover, and to the first frame past the last one before the kill.)
        commandToTakeoverStatedMs: Math.round(tTold - tKill),
        commandToFramesPastTheLastMs: Math.round(tFrames - tKill),
        theLongestGapBetweenTwoFramesMs: Math.round(longest.ms),
        thatGap: { fromTick: longest.fromTick, toTick: longest.toTick, ticksBack: Math.max(0, longest.fromTick - longest.toTick) },
        gapsOfTheTenSecondsBefore: { p50Ms: Math.round(sorted[Math.floor(sorted.length / 2)] ?? 0), maxMs: Math.round(sorted[sorted.length - 1] ?? 0) },
        lastFrameBeforeTheKill: frameBefore,
        restored: took.islands[0],
        flownAgainMs: Math.round(flownAgainMs),
        islandEnters: (client.counts.get('islandEnter') ?? 0) - entersBefore,
        noticesSince: client.of('notice').slice(noticesBefore).map((n) => ({ kind: n.kind, text: n.text })),
        herClockInTheOutage: held ? { rate: held.clock.rate, limitedBy: held.clock.limitedBy } : null,
        ownClockAfter: client.ownClock ? { id: client.ownClock.id, kind: client.ownClock.kind, rate: client.ownClock.rate, limitedBy: client.ownClock.limitedBy?.kind ?? null } : null,
        offersAfter: clocks.at(-1)?.offers.map((x) => x.kind) ?? [],
        islandTwelveSecondsOn: islandOf(later) ? { tick: islandOf(later)!.tick, behind: islandOf(later)!.behind, held: islandOf(later)!.held, flownSinceItWasRestoredMs: Math.round(flownSinceMs), sinceTheTakeoverWasStatedMs: Math.round(sinceTakeoverMs) } : null,
        // (`inFlightAtTheCommand`: sent and not answered when the command was given. `silentOfThoseSentUpToTheTakeover`: the samples sent before the frames went on that were neither acknowledged nor told dropped twelve seconds later.)
        inputs: { sentBefore, acknowledgedBefore: ackedBefore, inFlightAtTheCommand, sentAfter, acknowledged: client.ackedInputs, toldDropped: client.droppedInputs, late: client.lateInputs, silentOfThoseSentUpToTheTakeover: silent },
        seam: later.link,
        reconnects: client.connects - connectsBefore,
      };
      write();
      console.log(`a worker isolate killed under the gateway: ${JSON.stringify(report.kill)}`);
    } finally {
      clearInterval(pump);
      clearInterval(hand);
      clearInterval(watch);
      client.stop();
    }
  }, 300_000);
});

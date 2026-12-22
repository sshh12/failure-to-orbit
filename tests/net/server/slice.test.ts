/**
 * THE VERTICAL SLICE, ONE LINE THROUGH ALL OF IT (combined shape, host stack): a wire-level client makes an
 * account, connects through the endpoint document, spawns on a pad, and flies a scripted ascent; the game
 * process is stopped by the drain and started again DURING THE ASCENT and again IN ORBIT; each time every
 * island is back at its durable tick with the same island hash, held for its client until the client resumes,
 * and the live clock did not advance while the process was down.
 *
 * THE SCRIPT is a flight of the generic ascent pilot on an in-process session of the same vehicle on the same
 * pad at the same tick, recorded as the island's own inputs (what the seat sent: controls, velocity reference,
 * commands, each with its tick) with the levers on the wire's grid, and played back over the socket at those
 * ticks. The client has no replica: it cannot steer, it replays.
 *
 * THE RULES ARE THE DEFAULT ONES (the pad duties of 9.4 with range safety: universe-directory-12 item 1 is mended
 * by ce8fdc17), on a new database:
 *
 *   STACK_NAME=fto-server-persistence NET=1 npm run stack -- --fresh --rules=default -- npx vitest run tests/net/server
 *
 * (the stack's own default is the library's rule set `local`; the store suite of the same directory runs beside it)
 *
 * THE LINE AS IT STANDS: the ascent to T+45 s, every input acknowledged, the drain and the restart, the resume
 * with the pilot's last durable input number, thirty more seconds of flight, every input acknowledged (about
 * four minutes of wall time). `SLICE_ORBIT=1` plays the script to its end and restarts once more in orbit: THAT
 * PART IS RED (run of 2026-12-03 04:12Z: the craft was destroyed before the script's orbit tick; a replay without
 * a replica cannot correct). THE FLIGHT TO ORBIT OVER THE WIRE IS THE JOINT GATE'S: it needs a client that steers
 * on the server's state, and netcode-client's `NetSession` flies the first half minute of an ascent today, not a
 * whole flight (its hand-off). The numbers of a run are written to out/scratch/server-persistence/slice.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ControlInputs, Pilot, PlayerCommands } from '@/core/contracts/controls';
import { TICKS_PER_SECOND, type WireControls } from '@/core/contracts/net';
import { CONTROL_TICK_STEPS, type SimSnapshot } from '@/core/contracts/sim';
import { hashLibrary } from '@/core/defs/hash';
import { createAscentPilot } from '@/pilot/generic/ascent';
import { runHeadless } from '@/pilot/runner';
import { utOfTick } from '@/sim/clock';
import type { IslandInput } from '@/sim/island';
import { analyzeVehicle } from '@/sim/vessel/analyze';
import { PILOT_ACCOUNT } from '@/session/api';
import type { UniverseHost } from '@/universe/host';
import { controlsOfWire } from '@/universe/messages';
import { createRealTerrain, loadLibrary, openSession, repoRoot } from '../../../tools/sim/realWorld';
import { withScenario } from '../../unit/session/fixtures';
import { Db } from '../../../server/db/pool';
import { PgStore } from '../../../server/db/store';
import { WireClient } from './client';
import { recordScript as keptScript } from './script';
import { control, endpoints, servedCommit, sleep, stackState, until } from './stack';

const SCENARIO = 'fleet-azimuth-pathfinder';
const ORBIT = process.env.SLICE_ORBIT === '1';
/** How far ahead of the pilot's clock an input is sent, ticks (150 ms: the local link has no lag to speak of). */
const LEAD_TICKS = 18;
/** The game role's batch interval in ticks (`STACK_GAME_BATCH_MS` when the run states one, else the role's 250 ms): an `inputAck` trails its sample by up to it. */
const BATCH_TICKS = (Number(process.env.STACK_GAME_BATCH_MS ?? 250) / 1000) * TICKS_PER_SECOND;
/** How far past the newest frame of its island the player takes the pilot's clock to be, at most, after a resume and until the two agree, ticks (`play`). */
const FRAME_SLACK_TICKS = 2 * CONTROL_TICK_STEPS;
const clamp = (v: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, v));
const wireOf = (c: ControlInputs): WireControls => ({ throttle: clamp(Math.round(c.throttle * 255), 0, 255), pitch: clamp(Math.round(c.pitch * 127), -127, 127), yaw: clamp(Math.round(c.yaw * 127), -127, 127), roll: clamp(Math.round(c.roll * 127), -127, 127), tx: clamp(Math.round(c.translate.x * 127), -127, 127), ty: clamp(Math.round(c.translate.y * 127), -127, 127), tz: clamp(Math.round(c.translate.z * 127), -127, 127) });

type ScriptEntry = { offset: number; input: Extract<IslandInput, { kind: 'controls' | 'reference' | 'command' }> };

interface Ops {
  state: string;
  instance: string;
  build: string;
  rules: { id: string; version: number } | null;
  defsHash: string;
  lease: { token: string | null };
  connections: number;
  ready: { restored: boolean; restoreMs: number; outageMs: number; islands: { islandId: string; tick: number; hash: string }[]; restoredInexact: string[] } | null;
  store: { transactions: number; batches: number; rows: number; bytes: number; journalRows: number; journalBytesRaw: number; journalBytesStored: number; checkpoints: number; checkpointBytesStored: number; durableSeq: number; commitP50: number | null; commitP99: number | null };
  gateway: { bytesOut: number; framesToShard: number; inputs: Record<string, number> } | null;
  mainThread: { totals: { wallMs: number; activeMs: number; idleMs: number; sections: Record<string, { ms: number; n: number }> } };
  shard: { passP50: number; passP99: number; busy: number; heapUsedBytes: number; liveTick: number; islands: number; inputs: Record<string, number> } | null;
  memory: { rssBytes: number; heapUsedBytes: number };
  cpu: { user: number; system: number };
  islands: { islandId: string; tick: number; hash: string; held: boolean; behind: boolean; members: string[]; pilots: { accountId: string; connected: boolean }[] }[] | null;
  universe: { liveTick: number; upMs: number } | null;
}

async function ops(): Promise<Ops> {
  const res = await fetch(`${endpoints().api[0]}/ops.json`, { headers: { 'x-ops-token': stackState().control!.token } });
  if (res.status !== 200) throw new Error(`/ops.json answered ${res.status}`);
  return (await res.json()) as Ops;
}

/** The last line of the game process's log with `event` (the old process is gone when its drain is read). */
function lastLogged(event: string): Record<string, unknown> {
  const lines = fs.readFileSync(path.join(stackState().dataDir, 'logs', 'game.log'), 'utf8').split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!lines[i]!.includes(`"event":"${event}"`)) continue;
    return JSON.parse(lines[i]!) as Record<string, unknown>;
  }
  throw new Error(`the game log has no "${event}" line`);
}

/** The reference flight from `startTick`: the island's inputs of the pilot's seat, by their offset from the start. */
async function recordScript(startTick: number): Promise<{ script: ScriptEntry[]; orbitOffset: number; simSeconds: number; periapsis: number; apoapsis: number; cpuSeconds: number }> {
  const t0 = performance.now();
  const defs = await loadLibrary();
  const base = defs.scenarios[SCENARIO]!;
  const lib = withScenario(defs, { ...base, id: 'slice', startUt: utOfTick(startTick), milestones: [] });
  const sim = openSession(lib, 'slice', { terrain: await createRealTerrain(defs) });
  await sim.ready;
  const script: ScriptEntry[] = [];
  (sim as unknown as { universeHost: UniverseHost }).universeHost.taps.push({
    journal: (_islandId, row) => {
      if (row.kind !== 'input') return;
      const input = row.input as IslandInput;
      if (input.accountId !== PILOT_ACCOUNT || (input.kind !== 'controls' && input.kind !== 'reference' && input.kind !== 'command')) return;
      script.push({ offset: input.tick - startTick, input: structuredClone(input) });
    },
  });
  const inner = createAscentPilot(analyzeVehicle(defs, defs.vehicles[base.vehicle]!), {});
  // The levers on the wire's grid: the reference flies what the server will be sent, to the bit.
  const pilot: Pilot = {
    update: (snapshot: SimSnapshot, commands: PlayerCommands, dt: number): ControlInputs => controlsOfWire(wireOf(inner.update(snapshot, commands, dt))),
    get done() {
      return inner.done;
    },
    get failure() {
      return inner.failure;
    },
  } as Pilot;
  const result = await runHeadless(sim, pilot, { maxSimTime: 2400 });
  if (result.reason !== 'done' || inner.orbitUt === null) throw new Error(`the reference flight did not reach orbit: ${result.reason} ${result.failure ?? ''}`);
  const readouts = result.last.readouts;
  return { script, orbitOffset: Math.round((inner.orbitUt - utOfTick(startTick)) * TICKS_PER_SECOND), simSeconds: result.simTime, periapsis: readouts.periapsisAltitude, apoapsis: readouts.apoapsisAltitude, cpuSeconds: (performance.now() - t0) / 1000 };
}

describe('the vertical slice: combined shape, host stack', () => {
  it('spawn, a scripted ascent, a drain and a restart during the ascent (and in orbit with SLICE_ORBIT=1): every island back at its durable tick with the same hash, held for its client', async () => {
    // (Refused on a stack whose server processes run the working tree: deploy/local/headSnapshot.ts.)
    const report: Record<string, unknown> = { where: 'host stack (Windows host Node processes, embedded Postgres 18), combined shape', commit: servedCommit(), orbit: ORBIT };
    const defs = await loadLibrary();
    const scenario = defs.scenarios[SCENARIO]!;
    expect(scenario.start.kind).toBe('pad');
    expect(scenario.resources).toBeUndefined();
    const health = (await (await fetch(`${endpoints().api[0]}/healthz`)).json()) as { buildId: string };
    await until('the game process active', async () => (await ops()).state === 'active', 60_000, 200);
    const first = await ops();
    report.rules = first.rules;
    report.build = first.build;
    expect(first.rules?.id, 'this line is flown on the default rules: start the stack with --rules=default and without STACK_RULES_FILE').toBe('default');
    expect(first.defsHash).toBe(hashLibrary(defs));
    expect(first.islands).toEqual([]);

    const client = await WireClient.create(`SLICE${Date.now() % 100000}`, health.buildId, first.defsHash);
    client.connect();
    report.connectMs = await client.untilOnline(15_000);

    // (Online is the welcome; the pilot's clock needs the first time-sync answer as well: run of 2026-12-03 16:22Z read it one message early.)
    await until('the client reads its clock', () => client.tickNow() !== null, 5_000, 10);
    // The script, recorded for a start a little ahead of the live clock; then the craft on its pad.
    let startTick = Math.ceil((client.tickNow()! + (ORBIT ? 75 : 25) * TICKS_PER_SECOND) / 4) * 4;
    // THE SCRIPT: with `SLICE_ORBIT=1` the whole flight, flown here and now on the working tree's simulation; without
    // it THE KEPT SCRIPT of the stack suites (`./script.ts`: its entries are offsets from lift-off), because a
    // reference flown on the working tree is not the flight the server's HEAD makes while another builder has
    // src/sim half edited (run of 2026-12-03 17:04Z: four files of src/sim uncommitted, the replay broke apart at
    // T+55 s with the player at its levers 0.03 s after the restored island moved; the run of 16:36Z, no file of
    // src/sim uncommitted, flew whole), and a replay cannot correct.
    const reference = ORBIT ? await recordScript(startTick) : await keptScript(startTick, 95).then((k) => ({ ...k, orbitOffset: 0 }));
    report.reference = { inputs: reference.script.length, orbitAtS: reference.orbitOffset / TICKS_PER_SECOND, simSeconds: reference.simSeconds, periapsisKm: reference.periapsis / 1000, apoapsisKm: reference.apoapsis / 1000, cpuSeconds: reference.cpuSeconds };
    expect(client.tickNow()!, 'the reference flight took longer than the start was set ahead').toBeLessThan(startTick - 20 * TICKS_PER_SECOND);
    await until('twenty seconds before the start', () => client.tickNow()! >= startTick - 20 * TICKS_PER_SECOND, 120_000, 50);
    const seat = await client.spawn({ vehicleId: scenario.vehicle, site: scenario.site, pad: scenario.pad!, slot: { kind: 'live' }, name: 'Slice 1' });
    expect(seat).toMatchObject({ ok: true });
    const vesselId = (seat as { vesselId: string }).vesselId;
    expect(client.counts.get('islandEnter')).toBe(1);

    // The player: every entry of the script is sent LEAD_TICKS ahead of the pilot's clock.
    let next = 0;
    let sent = 0;
    /** The input samples among what was sent (the rest are commands: answered, not acknowledged). */
    let sentInputs = 0;
    let lastControls: ScriptEntry | null = null;
    /** The stamp of each lever sample by the client's number of it (the samples are numbered from 1). */
    const stamps = new Map<number, number>();
    const send = (e: ScriptEntry, tick: number): void => {
      const i = e.input;
      if (i.kind === 'controls') {
        client.input(wireOf(i.controls), tick, i.sasHold);
        sentInputs++;
        stamps.set(sentInputs, tick);
      } else if (i.kind === 'reference') client.command(tick, { kind: 'velocityReference', reference: i.reference });
      else client.command(tick, i.command);
      sent++;
    };
    /**
     * EVERY INPUT SAMPLE THE CLIENT SENT IS ACKNOWLEDGED, within the batch interval and a little: by an `inputAck`
     * (applied as stamped, or late with its tick), or BY THE RESUME'S `lastInputSeq` (`queuedAtFreeze`: a sample
     * whose journal row the drain's flush made durable and whose `inputAck` was never told, because the batch that
     * held it was not yet written when the island froze, or because the island held it in its lever queue for a
     * stamp ahead; the welcome's number is its acknowledgement, and a queued one is applied by the restored island
     * at its stamp).
     */
    /** Samples that were on their way when the process stopped (sent, never held by the server): sent again after the resume under new numbers. */
    let lostInFlight = 0;
    /** Their numbers (the session layer may send one again by itself while the island stands: the gateway then tells it dropped, and its entry is the one the player goes back to). */
    const onTheirWay = new Set<number>();
    /** The number of the last sample sent before each resume (the record prints the sends around it). */
    const resumedAt: number[] = [];
    /** Samples the resume acknowledged and no `inputAck` had: each with its stamp, for the record. */
    const queuedAtFreeze: { seq: number; stamp: number }[] = [];
    /** The script entry of each lever sample, by the client's number of it. */
    const entryOf = new Map<number, number>();
    /** The samples up to number `upTo` that nothing has answered: no `inputAck`, not on their way at a stop, not acknowledged by a resume. (THE PLAYER MAY PLAY ON while this is waited for: it asks about the samples sent when it was called.) */
    const unanswered = (upTo: number): number[] => {
      const byResume = new Set(queuedAtFreeze.map((q) => q.seq));
      const out: number[] = [];
      for (let seq = 1; seq <= upTo; seq++) if (!client.answeredSeqs.has(seq) && !onTheirWay.has(seq) && !byResume.has(seq)) out.push(seq);
      return out;
    };
    const allAcknowledged = async (when: string): Promise<void> => {
      const upTo = sentInputs;
      await until(`every input acknowledged ${when} (to number ${upTo})`, () => unanswered(upTo).length === 0, 3_000, 20).catch(() => undefined);
      const o = await ops();
      expect(unanswered(upTo), `the acknowledgements ${when}: ${JSON.stringify({ acked: client.ackedInputs, lostInFlight, queuedAtFreeze: queuedAtFreeze.length, upTo, sentInputs, gateway: o.gateway?.inputs, shard: o.shard?.inputs })}`).toEqual([]);
    };
    /** Every lever sample as it was sent: the client's number, its stamp, and where the client's clock and the newest frame of the island stood. */
    const sendLog: { seq: number; stamp: number; clock: number; frame: number }[] = [];
    /** True from a resume until the client's clock and the newest frame of the island agree again (`play`). */
    let boundByFrames = false;
    const play = (untilOffset: number): boolean => {
      const clock = client.online ? client.tickNow() : null;
      if (clock === null) return false;
      // AFTER A RESUME THE PLAYER'S CLOCK IS NOT AHEAD OF THE ISLAND'S OWN FRAMES until the two agree (builder 10,
      // after the run of 2026-12-03 17:33Z on af581031 broke apart at T+57.2 s with no sample late and one told
      // dropped; WHICH sample, that run's record did not say): a sample stamped beyond what the gateway admits is
      // DROPPED, and a replay that has moved on never sends its entry again, so the levers stand a control tick
      // longer than the script says. The client's estimate of the pilot's clock can run ahead of an island that
      // stood for a resume; the frames cannot. NOT BEFORE THE FIRST RESUME: a craft at rest on its pad is sent a
      // key a second, and a player bound to those frames sent the lift-off's first sample 36 ticks late (the run
      // of 17:39Z on 7af5a174, which had the bound everywhere and flew whole).
      if (boundByFrames && clock >= client.frameTick && clock - client.frameTick <= FRAME_SLACK_TICKS) boundByFrames = false;
      const now = boundByFrames ? Math.min(clock, client.frameTick + FRAME_SLACK_TICKS) : clock;
      while (next < reference.script.length && reference.script[next]!.offset <= untilOffset && startTick + reference.script[next]!.offset <= now + LEAD_TICKS) {
        const e = reference.script[next++]!;
        if (e.input.kind === 'controls') lastControls = e;
        send(e, startTick + e.offset);
        if (e.input.kind === 'controls') {
          entryOf.set(sentInputs, next - 1);
          sendLog.push({ seq: sentInputs, stamp: startTick + e.offset, clock, frame: client.frameTick });
        }
      }
      return next >= reference.script.length || reference.script[next]!.offset > untilOffset;
    };
    /**
     * THE PLAYER IS ONE PUMP THAT NEVER PAUSES WHILE THE ISLAND FLIES (builder 10, from the flight of 2026-12-03
     * 18:26Z on a8aaf385, whose record names it: sample 615, stamped T+45.033 s, was SENT TWO TICKS AFTER ITS
     * STAMP). Until now `flyTo(offset)` played the entries stamped up to `offset` and nothing beyond: for the last
     * `LEAD_TICKS` before T+45 s nothing was sent ahead, so when the clock reached T+45 s the island's lever queue
     * was empty and the samples that followed left behind their stamps or a few ticks ahead of them (615: -2;
     * the first after the pause for the acknowledgements, 617 or 619: +3, +2), each applied late with its
     * `inputAck`, and the `late` in it, cut off by the drain. Every flight of this slice had that displaced
     * lever at T+45.03 to T+45.2 s; two of six happened to fly whole. The pump plays whatever is due within the
     * lead, every 4 ms, from the first entry to the end; `playing` is false only from the stop of the process
     * until the restored island steps (nothing is played while an island stands).
     */
    let playing = true;
    const pump = setInterval(() => {
      if (playing) play(Number.MAX_SAFE_INTEGER);
    }, 4);
    pump.unref();
    const flyTo = async (offset: number, timeoutS: number): Promise<void> => {
      await until(`the island's clock at T+${(offset / TICKS_PER_SECOND).toFixed(0)} s (the script at entry ${next} of ${reference.script.length})`, () => client.online && client.tickNow()! >= startTick + offset, timeoutS * 1000, 5);
    };
    const mine = (o: Ops): NonNullable<Ops['islands']>[number] => o.islands!.find((i) => i.members.includes(vesselId))!;
    /** The lever rows of the pilot's island in the store, from two seconds before `frozenTick` on: the journal row's own tick, the sample's stamp, and whether its levers are the script's entry of that stamp. */
    const journalAtRest: { rowAtS: number; stampAtS: number; aheadOfTheFreeze: number; asTheScript: boolean | null }[] = [];
    const leverRowsAtRest = async (frozenTick: number): Promise<typeof journalAtRest> => {
      const db = new Db({ url: stackState().postgres.url, schema: 'lobby', appName: 'suite-slice-journal' });
      try {
        const store = new PgStore({ db, leaseName: 'directory', token: () => null, intervalMs: 250, codec: () => ({ vessel: 0, island: 0, defsHash: '' }), wallMs: () => Date.now() });
        const stored = await store.read();
        const out: typeof journalAtRest = [];
        const byStamp = new Map(reference.script.filter((e) => e.input.kind === 'controls').map((e) => [startTick + e.offset, e]));
        for (const [, island] of stored?.islands ?? []) {
          for (const row of island.journal) {
            if (row.kind !== 'input') continue;
            const input = row.input as IslandInput;
            if (input.kind !== 'controls' || input.accountId !== client.accountId || input.tick < frozenTick - 2 * TICKS_PER_SECOND) continue;
            const entry = byStamp.get(input.tick);
            const same = entry && entry.input.kind === 'controls' ? JSON.stringify(wireOf(entry.input.controls)) === JSON.stringify(wireOf(input.controls)) : null;
            out.push({ rowAtS: Math.round(((row.tick - startTick) / TICKS_PER_SECOND) * 1000) / 1000, stampAtS: Math.round(((input.tick - startTick) / TICKS_PER_SECOND) * 1000) / 1000, aheadOfTheFreeze: input.tick - frozenTick, asTheScript: same });
          }
        }
        return out;
      } finally {
        await db.close();
      }
    };

    /** The game process is stopped by the drain and started again; what must hold of it holds. */
    const restart = async (label: string): Promise<Record<string, unknown>> => {
      // THE PLAYER PLAYS ON UNTIL THE PROCESS IS GONE, with no bound but its lead: until builder 9 it stopped at the
      // offset it had flown to while the island flew on to the drain's tick (0.13 s in the run of 2026-12-03
      // 17:09Z), and the samples of that while were sent after the restart, 3 to 19 ticks late. A replay cannot
      // correct: THE ISLAND'S LEVER QUEUE IS KEPT `LEAD_TICKS` DEEP TO THE TICK IT IS FROZEN AT, so the restored
      // island holds its levers for that long after it moves again.
      // AND IT PLAYS ON THROUGH THIS FUNCTION'S OWN WAITS (builder 10: THE LEVER THAT MOVED in the broken flights of
      // 2026-12-03 18:14Z and 18:20Z, both frozen at T+45.2 s, both apart at T+57.192 s). Until now the interval
      // began after the wait for the acknowledgements below, which lasts a batch interval: the player stood still
      // for about 0.1 s, the island's lever queue ran dry, and the first sample after the pause (number 619,
      // stamped T+45.167 s) left TWO TICKS ahead of its stamp where the lead is 18. A sample two ticks ahead
      // reaches the island after its stamp and is applied late; and the `inputAck` that would have said so was
      // in the batch the drain cut off (it is one of the samples the resume acknowledges alone). The whole flight
      // of 17:39Z had the same pause and its first sample three ticks ahead.
      // (The pump above is what plays on: through this wait, through the stop, until the process is gone.)
      await allAcknowledged(`before the restart ${label}`);
      const before = await ops();
      const tStop = performance.now();
      // The client's network is down from here: it cannot resume before it is let.
      client.blocked = true;
      const stopped = await control('stop', 'game').finally(() => {
        playing = false;
      });
      const inputsBefore = sentInputs;
      const drain = lastLogged('drain-frozen') as { freezeMs: number; flushMs: number; liveTick: number; islands: { id: string; tick: number; hash: string }[] };
      // THE DURABLE JOURNAL, READ WHILE THE PROCESS IS DOWN (builder 10, after the flight of 2026-12-03 18:14Z on
      // f118c36e broke apart with no sample late and none lost by the server's own account): the lever samples the
      // store holds for the island around the tick it froze at, each held against the script's entry of its stamp.
      // What the restored island will apply is this and what the player sends after the resume.
      journalAtRest.push(...(await leverRowsAtRest(drain.islands[0]!.tick)));
      const started = await control('start', 'game');
      await until('the new game process active', async () => (await ops()).state === 'active', 60_000, 100);
      const downMs = performance.now() - tStop;
      const after = await ops();
      // Each island at its durable tick with the same hash; nothing replayed otherwise than it was flown.
      expect(after.ready!.restored).toBe(true);
      expect(after.ready!.restoredInexact).toEqual([]);
      expect(after.ready!.islands.map((i) => ({ id: i.islandId, tick: i.tick, hash: i.hash }))).toEqual(drain.islands);
      expect(BigInt(after.lease.token!)).toBe(BigInt(before.lease.token!) + 1n);
      expect(after.instance).not.toBe(before.instance);
      // The live clock did not advance while the process was down (it stands for the resume window).
      expect(Math.floor(after.universe!.liveTick)).toBe(Math.floor(drain.liveTick));
      // HELD FOR ITS CLIENT: the pilot's socket is gone, the island stands at its durable tick.
      const held = mine(after);
      expect(held.pilots).toEqual([{ accountId: client.accountId, connected: false }]);
      await sleep(1500);
      const still = mine(await ops());
      expect(still.tick).toBe(held.tick);
      expect(still.hash).toBe(held.hash);
      // The client's network is back: it finds the gateway through the endpoint document and resumes its session.
      const tBack = performance.now();
      client.blocked = false;
      await client.untilOnline(30_000);
      const resumeMs = performance.now() - tBack;
      const resumed = client.of('welcome').at(-1)!;
      // THE PILOT'S LAST DURABLE INPUT ACROSS THE RESTART, in the client's own number (the samples are numbered from
      // 1): the last one the server held when it froze. The player sent until the socket went, so a few of the
      // newest may have been on their way: those are sent again from the script, with their stamps (THE PLAYER
      // GOES BACK TO THE ENTRY AFTER THE LAST DURABLE SAMPLE). Nothing else is restated: the restored island holds
      // its queue.
      expect(resumed.resumed).toMatchObject({ vesselId });
      const durable = resumed.resumed!.lastInputSeq;
      expect(durable, 'the last durable input is one the client sent').toBeLessThanOrEqual(inputsBefore);
      expect(inputsBefore - durable, 'samples on their way when the process stopped').toBeLessThanOrEqual(8);
      if (durable < inputsBefore) {
        lostInFlight += inputsBefore - durable;
        next = entryOf.get(durable + 1)!;
        for (let seq = durable + 1; seq <= inputsBefore; seq++) onTheirWay.add(seq);
      }
      resumedAt.push(sentInputs);
      boundByFrames = true;
      // WHAT THE RESUME'S NUMBER ACKNOWLEDGES AND NO `inputAck` DID (the run of 2026-12-03 17:25Z on f1f30f12, the
      // first with the player that plays on until the process is gone: seven samples, numbers 615 to 621, and the
      // flight whole with no sample late). AN `inputAck` IS THE SERVER'S WORD THAT THE SAMPLE IS DURABLE: the shard
      // holds it until the batch with the sample's journal row is written (`acksWaiting`), so it trails the sample
      // by up to the writer's interval; and the player keeps the island's lever queue `LEAD_TICKS` deep. So when
      // the drain freezes the island, the samples of its last batch interval and those queued for stamps ahead are
      // durable by the drain's flush and untold: the welcome's number is their acknowledgement. (The run of 17:29Z
      // on 4880ae1d held them to two control ticks before the frozen tick and was red by that line alone: sample
      // 615 was stamped 16 ticks before it, inside the batch interval.) A sample stamped EARLIER than a batch
      // interval and two control ticks before the freeze and never acknowledged is a real miss: this line is red.
      for (let seq = 1; seq <= durable; seq++) {
        if (client.answeredSeqs.has(seq)) continue;
        queuedAtFreeze.push({ seq, stamp: stamps.get(seq)! });
        // WHETHER SUCH A SAMPLE WAS APPLIED AT ITS STAMP NOBODY TELLS (its `inputAck`, with `late`, was never sent):
        // the test holds that it was SENT with most of its lead, so that it cannot have been late unseen.
        const sentAt = sendLog.find((s) => s.seq === seq);
        expect(sentAt === undefined ? 0 : sentAt.stamp - sentAt.clock, `sample ${seq}, acknowledged by the resume alone, was sent this many ticks ahead of its stamp (the lead is ${LEAD_TICKS})`).toBeGreaterThanOrEqual(LEAD_TICKS / 2);
        expect(stamps.get(seq)!, `sample ${seq}, acknowledged by the resume alone, was stamped ${held.tick - stamps.get(seq)!} ticks before the tick the island froze at (the writer's interval is ${BATCH_TICKS} ticks)`).toBeGreaterThan(held.tick - BATCH_TICKS - 2 * CONTROL_TICK_STEPS);
      }
      void lastControls;
      await until('the pilot connected again in the universe', async () => mine(await ops()).pilots[0]!.connected, 5_000, 100);
      return { label, stopMs: stopped.ms, startMs: started.ms, downMs, freezeMs: drain.freezeMs, flushMs: drain.flushMs, restoreMs: after.ready!.restoreMs, outageMs: after.ready!.outageMs, resumeMs, islandTick: held.tick, islandHash: held.hash, connectionsAfter: after.connections };
    };

    // 1. THE ASCENT, to T+45 s; the drain and the restart; the flight goes on.
    const tFlight = performance.now();
    await flyTo(45 * TICKS_PER_SECOND, 180);
    const midFlight = await ops();
    expect(mine(midFlight).tick).toBeGreaterThan(startTick + 40 * TICKS_PER_SECOND);
    report.restartInAscent = await restart('during the ascent');
    // The resume window holds the live clock; then the island steps from the recovered tick. THE PLAYER IS BACK AT
    // ITS LEVERS THE MOMENT THE ISLAND MOVES: until builder 9 this wait looked at /ops.json four times a second, so
    // the levers stood still for the first half second of the restored flight (0.458 s in the run of 2026-12-03
    // 16:23Z) and the entries of that while arrived late, at once. THAT, AND NOT THE RESTORE, BROKE THE STACK TEN
    // SECONDS LATER (three joints at T+54.4 s near the largest dynamic pressure, then the pieces met:
    // tests/unit/server/restartFlight.test.ts flies the same gap WITHOUT a restart and breaks the same way, and a
    // restart without the gap flies whole). The island's stepping is read from the frames the client is sent, and
    // NOTHING IS PLAYED WHILE THE ISLAND STANDS (the run of 16:36Z played on through the hold: the client's own
    // estimate of a clock that stands runs ahead of it, and the gateway dropped four samples as `future`).
    {
      const restoredTick = (report.restartInAscent as { islandTick: number }).islandTick;
      await until('the island stepping again', () => client.frameTick > restoredTick, 120_000, 2);
      playing = true;
      play(Number.MAX_SAFE_INTEGER);
    }
    const stepping = await ops();
    await flyTo(75 * TICKS_PER_SECOND, 180);
    // (The flight this slice asserts ends here: the pump stops, and what it sent ahead of T+75 s is acknowledged below.)
    if (!ORBIT) playing = false;
    const flown = await ops();
    {
      // THE MAIN THREAD over the powered flight after the restart, one pilot: its utilisation and what of it the writer, the gateway and the link took.
      const a = stepping.mainThread.totals;
      const b = flown.mainThread.totals;
      const seconds = (b.wallMs - a.wallMs) / 1000;
      const msPerS: Record<string, number> = {};
      for (const [name, s] of Object.entries(b.sections)) msPerS[name] = Math.round(((s.ms - (a.sections[name]?.ms ?? 0)) / seconds) * 1000) / 1000;
      report.mainThread = { seconds, utilisation: (b.activeMs - a.activeMs) / (b.activeMs - a.activeMs + b.idleMs - a.idleMs), msPerS, note: 'one pilot under thrust; the /ops.json polls of this suite are in the utilisation and in no section' };
    }
    {
      // THE FLIGHT'S OWN RECORD OF ITS STRUCTURE (out/scratch/server-persistence/slice-record.json): every event,
      // operation, island sent whole and command answer the client was sent, by its offset from the start, with
      // the islands' members before the drain, after the restore and now. Written before anything of it is
      // asserted: a part destroyed after a restart is read here (which vessels existed, what split them, when).
      const offsetS = (tick: number): number => Math.round(((tick - startTick) / TICKS_PER_SECOND) * 1000) / 1000;
      const record = client.kept.flatMap((m): Record<string, unknown>[] => {
        if (m.type === 'event') return [{ atS: offsetS(m.tick), type: 'event', event: m.event }];
        if (m.type === 'islandOp') {
          const b = m.body;
          const body = b.op === 'add' || b.op === 'replace' ? { op: b.op, bytes: b.vessel.rawLength } : b.op === 'outcome' ? { op: b.op, slot: b.slot, outcomes: b.outcomes, memberBytes: b.member.byteLength } : b.op === 'capture' ? { ...b, state: b.state.byteLength } : b;
          return [{ atS: offsetS(m.tick), type: 'islandOp', epoch: m.epoch, seq: m.seq, vesselId: m.vesselId, body }];
        }
        if (m.type === 'islandEnter') return [{ atS: offsetS(m.tick), type: 'islandEnter', islandId: m.islandId, epoch: m.epoch, members: m.members, stateBytes: m.state.rawLength }];
        if (m.type === 'commandResult') return [{ type: 'commandResult', cmdId: m.cmdId, ok: m.ok, reason: m.reason }];
        if (m.type === 'welcome') return [{ type: 'welcome', resumed: m.resumed }];
        return [];
      });
      const membersOf = (o: Ops): unknown => o.islands?.map((i) => ({ islandId: i.islandId, atS: offsetS(i.tick), members: i.members, held: i.held, behind: i.behind }));
      fs.mkdirSync(path.join(repoRoot, 'out', 'scratch', 'server-persistence'), { recursive: true });
      fs.writeFileSync(path.join(repoRoot, 'out', 'scratch', 'server-persistence', 'slice-record.json'), `${JSON.stringify({ commit: servedCommit(), startTick, restart: report.restartInAscent, lateInputs: client.lateInputs, late: client.lateSamples.map((l) => ({ seq: l.seq, stampAtS: stamps.has(l.seq) ? offsetS(stamps.get(l.seq)!) : null, appliedAtS: offsetS(l.appliedTick), lateTicks: stamps.has(l.seq) ? l.appliedTick - stamps.get(l.seq)! : null })), droppedInputs: client.droppedInputs, dropped: client.droppedSamples.map((d) => ({ seq: d.seq, reason: d.reason, stampAtS: stamps.has(d.seq) ? offsetS(stamps.get(d.seq)!) : null, onItsWay: onTheirWay.has(d.seq) })), lostInFlight, queuedAtFreeze: queuedAtFreeze.map((q) => ({ seq: q.seq, stampAtS: offsetS(q.stamp) })), journalAtRest: { leverRows: journalAtRest.length, aheadOfTheFreeze: journalAtRest.filter((r) => r.aheadOfTheFreeze > 0).length, notTheScript: journalAtRest.filter((r) => r.asTheScript !== true), newest: journalAtRest.slice(-12) }, sendsAroundTheResume: sendLog.filter((s) => resumedAt.some((at) => s.seq > at - 6 && s.seq <= at + 24)).map((s) => ({ seq: s.seq, stampAtS: offsetS(s.stamp), clockAtS: offsetS(s.clock), frameAtS: offsetS(s.frame), leadTicks: s.stamp - s.clock, aheadOfFrameTicks: s.stamp - s.frame })), islands: { beforeTheDrain: membersOf(midFlight), steppingAgain: membersOf(stepping), now: membersOf(flown) }, record }, null, 1)}\n`);
    }
    expect(mine(flown).members).toContain(vesselId);
    // NO ENTRY OF THE SCRIPT WAS LOST: the only samples the server told dropped are those that were on their way at
    // the stop (the player has sent their entries again under new numbers).
    expect(client.droppedSamples.filter((d) => !onTheirWay.has(d.seq)), 'samples told dropped whose entries the player never sent again').toEqual([]);
    // (A joint that broke is a flight that came apart, whether or not its pieces met: until contact between
    // vessels was real this line saw only a part destroyed, and pieces passed through one another.)
    expect(client.of('event').filter((m) => m.event.type === 'partDestroyed' || m.event.type === 'jointBroken')).toEqual([]);
    report.afterRestart = { lateInputs: client.lateInputs, ackedInputs: client.ackedInputs, sent, sentInputs, flownToS: 75, gatewayInputs: flown.gateway?.inputs, shardInputs: flown.shard?.inputs, clientOwnClock: client.ownClock, clientLiveClock: client.liveClock, clientTick: client.tickNow(), islandTick: mine(flown).tick };
    fs.mkdirSync(path.join(repoRoot, 'out', 'scratch', 'server-persistence'), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, 'out', 'scratch', 'server-persistence', 'slice.json'), `${JSON.stringify(report, null, 1)}\n`);
    await allAcknowledged('after the restart');
    {
      // What the process wrote and held since the restart (its counters start with it): thirty seconds of powered flight and the resume window before them.
      const o = flown;
      const seconds = o.store.transactions > 0 ? (performance.now() - tFlight) / 1000 : 1;
      report.sinceRestart = { rows: o.store.rows, bytes: o.store.bytes, journalRows: o.store.journalRows, journalBytesRaw: o.store.journalBytesRaw, journalBytesStored: o.store.journalBytesStored, checkpoints: o.store.checkpoints, checkpointBytesStored: o.store.checkpointBytesStored, transactions: o.store.transactions, batches: o.store.batches, commitP50Ms: o.store.commitP50, commitP99Ms: o.store.commitP99, wallSecondsOfFlightSoFar: seconds };
      report.process = { rssMB: o.memory.rssBytes / 2 ** 20, mainHeapMB: o.memory.heapUsedBytes / 2 ** 20, isolateHeapMB: (o.shard?.heapUsedBytes ?? 0) / 2 ** 20, passP50Ms: o.shard?.passP50, passP99Ms: o.shard?.passP99, shardBusy: o.shard?.busy, socketBytesOut: o.gateway?.bytesOut, cpuUserS: o.cpu.user / 1e6, cpuSystemS: o.cpu.system / 1e6, connections: o.connections };
    }

    // THE FLIGHT TO ORBIT BY REPLAY IS A MEASURED MISS (docs/handoff/server-persistence.md): `SLICE_ORBIT=1` runs it.
    if (ORBIT) {
      // 2. TO ORBIT, by the script's end; the server's own account of the orbit (the `ships` message).
      await flyTo(reference.script.at(-1)!.offset, reference.simSeconds + 300);
      await until('the script past its orbit tick', () => client.tickNow()! >= startTick + reference.orbitOffset + 15 * TICKS_PER_SECOND, (reference.simSeconds + 300) * 1000, 100);
      const ship = (): { periapsisAltitude: number; apoapsisAltitude: number } | null => {
        const m = client.newest.get('ships');
        const s = m && m.type === 'ships' ? m.ships.find((x) => x.vesselId === vesselId) : null;
        return s?.orbit ?? null;
      };
      report.atOrbitTick = { lateInputs: client.lateInputs, ackedInputs: client.ackedInputs, sent, destroyed: client.of('event').filter((m) => m.event.type === 'partDestroyed').length, firstDestroyedTick: client.of('event').find((m) => m.event.type === 'partDestroyed')?.tick ?? null, startTick, islands: (await ops()).islands };
      fs.mkdirSync(path.join(repoRoot, 'out', 'scratch', 'server-persistence'), { recursive: true });
      fs.writeFileSync(path.join(repoRoot, 'out', 'scratch', 'server-persistence', 'slice.json'), `${JSON.stringify(report, null, 1)}\n`);
      await until('a ships message after the orbit tick', () => ship() !== null, 30_000, 200);
      await sleep(11_000);
      const orbit = ship()!;
      report.orbit = { periapsisKm: orbit.periapsisAltitude / 1000, apoapsisKm: orbit.apoapsisAltitude / 1000, referencePeriapsisKm: reference.periapsis / 1000, lateInputs: client.lateInputs, ackedInputs: client.ackedInputs, sent, flightWallS: (performance.now() - tFlight) / 1000 };
      const end = await ops();
      const seconds = (performance.now() - tFlight) / 1000;
      report.written = { seconds, rowsPerS: end.store.rows / seconds, bytesPerS: end.store.bytes / seconds, journalRowsPerS: end.store.journalRows / seconds, journalRawBytesPerS: end.store.journalBytesRaw / seconds, journalStoredBytesPerS: end.store.journalBytesStored / seconds, checkpoints: end.store.checkpoints, checkpointBytes: end.store.checkpointBytesStored, transactions: end.store.transactions, commitP50Ms: end.store.commitP50, commitP99Ms: end.store.commitP99, note: 'since the restart during the ascent (the counters are the process\'s)' };
      report.process = { rssMB: end.memory.rssBytes / 2 ** 20, mainHeapMB: end.memory.heapUsedBytes / 2 ** 20, isolateHeapMB: (end.shard?.heapUsedBytes ?? 0) / 2 ** 20, passP50Ms: end.shard?.passP50, passP99Ms: end.shard?.passP99, shardBusy: end.shard?.busy, socketBytesOut: end.gateway?.bytesOut, cpuUserS: end.cpu.user / 1e6, cpuSystemS: end.cpu.system / 1e6 };
      fs.mkdirSync(path.join(repoRoot, 'out', 'scratch', 'server-persistence'), { recursive: true });
      fs.writeFileSync(path.join(repoRoot, 'out', 'scratch', 'server-persistence', 'slice.json'), `${JSON.stringify(report, null, 1)}\n`);
      expect(orbit.periapsisAltitude, 'the craft is in orbit by the server\'s own account').toBeGreaterThan(150_000);
      // 3. THE DRAIN AND THE RESTART IN ORBIT.
      report.restartInOrbit = await restart('in orbit');
    }
    fs.mkdirSync(path.join(repoRoot, 'out', 'scratch', 'server-persistence'), { recursive: true });
    fs.writeFileSync(path.join(repoRoot, 'out', 'scratch', 'server-persistence', 'slice.json'), `${JSON.stringify(report, null, 1)}\n`);
    console.log(JSON.stringify(report, null, 1));
    clearInterval(pump);
    client.stop();
    expect(client.lateInputs, 'inputs applied later than their stamp').toBeLessThanOrEqual(ORBIT ? 60 : 30);
  }, 3_000_000);
});

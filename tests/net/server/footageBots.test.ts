/**
 * FOOTAGE ONLY, SKIPPED UNLESS FOOTAGE_BOTS=1 (a tool, not a check: tools/footage films the shell's menu over a
 * live stack with it): FIVE WIRE-LEVEL BOT PILOTS on the local stack, for the menu shots that read the real
 * server's /live.json (the trailer effort's c24-mp-pads, c25-mp-hub). A copy of five.test.ts with readable
 * callsigns and craft names, and with the ascents started by the recorder's word instead of on a fixed clock. Like
 * five.test.ts it holds the served definitions to the client's own (`defsHash`): a tree whose definitions differ
 * from the stack's (a scenario file of its own) cannot fly against it.
 *
 *   1. five accounts TEST-01..TEST-05 spawn the scenario's craft ('Test 01'..'Test 05') 4 s apart on
 *      ka-lae lc-2, lc-3, lc-4, lc-5 and madrakah lc-1, and SIT ON THEIR PADS;
 *   2. when the file out/trailer/groups/g7-bots.go appears (or after BOTS_MAX_HOLD_S), each plays the recorded
 *      ascent script (the first SCRIPT_S s of the generic ascent pilot's flight, tests/net/server/script.ts),
 *      the starts BOTS_STAGGER_S apart;
 *   3. they stay connected (in flight) until out/trailer/groups/g7-bots.end appears (or BOTS_MAX_FLY_S), then leave.
 *
 * Every step is written to out/trailer/groups/g7-bots.status.json. Run it inside the stack (NET=1), with the switch:
 *   FOOTAGE_BOTS=1 STACK_NAME=trailer NET=1 npm run stack -- --fresh --rules=default -- npx vitest run tests/net/server/footageBots.test.ts
 * It waits on files for up to BOTS_MAX_HOLD_S + BOTS_MAX_FLY_S (250 + 900 s): never part of `npm run test:net`.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import { hashLibrary } from '@/core/defs/hash';
import { loadLibrary, repoRoot } from '../../../tools/sim/realWorld';
import { WireClient } from './client';
import { ops, recordScript, SCENARIO, ScriptPlayer } from './script';
import { endpoints, servedCommit, sleep, until } from './stack';

const SCRIPT_S = Number(process.env.BOTS_SCRIPT_S ?? 150);
const MAX_HOLD_S = Number(process.env.BOTS_MAX_HOLD_S ?? 250);
const MAX_FLY_S = Number(process.env.BOTS_MAX_FLY_S ?? 900);
const STAGGER_S = Number(process.env.BOTS_STAGGER_S ?? 4);
const SEATS = [
  { site: 'ka-lae', pad: 'lc-2' },
  { site: 'ka-lae', pad: 'lc-3' },
  { site: 'ka-lae', pad: 'lc-4' },
  { site: 'ka-lae', pad: 'lc-5' },
  { site: 'madrakah', pad: 'lc-1' },
];
const DIR = path.join(repoRoot, 'out', 'trailer', 'groups');
const STATUS = path.join(DIR, 'g7-bots.status.json');
const GO = path.join(DIR, 'g7-bots.go');
const END = path.join(DIR, 'g7-bots.end');

describe.skipIf(process.env.FOOTAGE_BOTS !== '1')('trailer footage: five bot pilots on the local stack (FOOTAGE_BOTS=1)', () => {
  it('five bots sit on five pads, fly the ascent on the word, and stay in flight until told to leave', async () => {
    const status: Record<string, unknown> = { startedAt: new Date().toISOString(), commit: servedCommit(), phase: 'starting', events: [] as string[] };
    const log = (line: string): void => {
      (status.events as string[]).push(`${new Date().toISOString()} ${line}`);
      console.log(`[bots] ${line}`);
      fs.mkdirSync(DIR, { recursive: true });
      fs.writeFileSync(STATUS, `${JSON.stringify(status, null, 1)}\n`);
    };
    const defs = await loadLibrary();
    const scenario = defs.scenarios[SCENARIO]!;
    const health = (await (await fetch(`${endpoints().api[0]}/healthz`)).json()) as { buildId: string };
    await until('the game process active', async () => (await ops()).state === 'active', 60_000, 200);
    const first = await ops();
    status.rules = first.rules;
    status.serverDefsHash = first.defsHash;
    expect(first.defsHash).toBe(hashLibrary(defs));
    log(`server active: build ${health.buildId}, defs ${first.defsHash}, rules ${JSON.stringify(first.rules)}; vehicle ${scenario.vehicle}`);

    // The script first (the cached first SCRIPT_S s of the ascent: no recording when the cache holds them).
    const ref = await recordScript(0, SCRIPT_S);
    log(`script: ${ref.script.length} entries over ${SCRIPT_S} s (recorded in ${ref.cpuSeconds.toFixed(1)} s; 0 = cached)`);

    const clients: WireClient[] = [];
    const seats: { callsign: string; name: string; site: string; pad: string; vesselId: string }[] = [];
    for (let k = 0; k < SEATS.length; k++) {
      const callsign = `TEST-0${k + 1}`;
      const name = `Test 0${k + 1}`;
      const client = await WireClient.create(callsign, health.buildId, first.defsHash);
      client.connect();
      await client.untilOnline(15_000);
      clients.push(client);
      const seat = await client.spawn({ vehicleId: scenario.vehicle, site: SEATS[k]!.site, pad: SEATS[k]!.pad, slot: { kind: 'live' }, name });
      if (!seat.ok) {
        log(`${callsign} REFUSED on ${SEATS[k]!.site}/${SEATS[k]!.pad}: ${seat.reason}`);
        throw new Error(`${callsign} found no seat: ${seat.reason}`);
      }
      seats.push({ callsign: client.callsign, name, ...SEATS[k]!, vesselId: seat.vesselId });
      status.seats = seats;
      // FLOWN TO at once (src/universe/pads.ts flownTo: "its first input"): one sample with every lever at rest. The
      // pad is then 'occupied' ("In use" in the menu) and its stay is maxStay (300 s); an unflown seat is 'reserved'
      // ("Taken · by a briefing") and is rolled back after reservationHold (90 s), too short for the pad shot.
      client.input({ throttle: 0, pitch: 0, yaw: 0, }, client.tickNow()! + 18);
      log(`${client.callsign} seated '${name}' on ${SEATS[k]!.site}/${SEATS[k]!.pad} (${seat.vesselId}); first input sent (flown to)`);
      if (k < SEATS.length - 1) await sleep(4_000);
    }
    status.phase = 'seated';
    log(`all ${seats.length} seated; holding on the pads until ${path.basename(GO)} (at most ${MAX_HOLD_S} s)`);

    const holdT0 = performance.now();
    while (!fs.existsSync(GO) && performance.now() - holdT0 < MAX_HOLD_S * 1000) await sleep(250);
    const players: ScriptPlayer[] = [];
    const startNow = Math.ceil((clients[0]!.tickNow()! + 2 * TICKS_PER_SECOND) / 4) * 4;
    for (let k = 0; k < clients.length; k++) players.push(new ScriptPlayer(clients[k]!, ref.script, startNow + Math.round(k * STAGGER_S * TICKS_PER_SECOND / 4) * 4));
    status.phase = 'ascent';
    status.ascentStarts = players.map((p, k) => ({ callsign: seats[k]!.callsign, startTick: p.startTick }));
    log(`${fs.existsSync(GO) ? 'GO' : 'hold timed out'} after ${((performance.now() - holdT0) / 1000).toFixed(1)} s: ascents from tick ${startNow}, ${STAGGER_S} s apart`);
    const pump = setInterval(() => {
      for (const p of players) p.play(SCRIPT_S * TICKS_PER_SECOND);
    }, 5);
    try {
      const flyT0 = performance.now();
      let lastNote = 0;
      while (!fs.existsSync(END) && performance.now() - flyT0 < MAX_FLY_S * 1000) {
        await sleep(500);
        if (performance.now() - lastNote > 15_000) {
          lastNote = performance.now();
          const o = await ops().catch(() => null);
          const destroyed = clients.map((c) => c.of('event').filter((m) => m.event.type === 'partDestroyed').length);
          status.flight = { seconds: Math.round((performance.now() - flyT0) / 1000), sent: players.map((p) => p.sent), acked: clients.map((c) => c.ackedInputs), online: clients.map((c) => c.online), partsDestroyed: destroyed, islands: o?.islands?.length ?? null };
          log(`in flight ${status.flight && (status.flight as { seconds: number }).seconds} s: sent ${players.map((p) => p.sent).join(',')}, online ${clients.map((c) => (c.online ? 1 : 0)).join('')}, parts destroyed ${destroyed.join(',')}`);
        }
      }
      status.phase = 'leaving';
      log(`${fs.existsSync(END) ? 'END' : 'flight time out'}: leaving`);
    } finally {
      clearInterval(pump);
    }
    for (const c of clients) c.stop();
    status.phase = 'done';
    log('done');
    expect(seats.length).toBe(SEATS.length);
  }, 2_400_000);
});

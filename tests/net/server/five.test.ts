/**
 * FIVE PILOTS UNDER THRUST AT ONCE (combined shape, host stack, ONE isolate): five wire-level clients on five pads
 * (four of the scenario's site, one of another) replay the first minute and a half of the ascent's script; the
 * game process's own account (`/ops.json`) is read with one pilot under thrust and with five: the vCPU of the
 * whole process, the main thread's utilisation and what of it the writer, the gateway and the link took, the
 * shard's pass, the working set and what the terrain authority holds. Every input of every client acknowledged.
 *
 *   STACK_NAME=fto-server-persistence NET=1 npm run stack -- --fresh --rules=default -- npx vitest run tests/net/server/five.test.ts
 *
 * The numbers are written to out/scratch/server-persistence/five.json. HOST NUMBERS: Windows host Node, embedded
 * Postgres; never a pinned-image or deployed number, and five scripted ascents at once are not the "normal mix".
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import { hashLibrary } from '@/core/defs/hash';
import { loadLibrary, repoRoot } from '../../../tools/sim/realWorld';
import { WireClient } from './client';
import { mainThreadBetween, ops, recordScript, SCENARIO, ScriptPlayer, type Ops } from './script';
import { endpoints, servedCommit, sleep, until } from './stack';

const SCRIPT_S = 95;
const PILOTS = 5;
const mb = (bytes: number): number => Math.round((bytes / 2 ** 20) * 10) / 10;

/** The process between two readings: vCPU (user and system time of every thread over wall time), the main thread, the shard as last reported. */
function between(a: Ops, b: Ops): Record<string, unknown> {
  const main = mainThreadBetween(a, b);
  const cpuS = (b.cpu.user + b.cpu.system - a.cpu.user - a.cpu.system) / 1e6;
  return { seconds: main.seconds, vCpu: cpuS / main.seconds, mainThreadUtilisation: main.utilisation, mainMsPerS: main.msPerS, transactions: b.store.transactions - a.store.transactions, storeBatchesPerS: (b.store.batches - a.store.batches) / main.seconds, storeRowsPerS: (b.store.rows - a.store.rows) / main.seconds, storeBytesPerS: (b.store.bytes - a.store.bytes) / main.seconds, socketBytesPerS: ((b.gateway?.bytesOut ?? 0) - (a.gateway?.bytesOut ?? 0)) / main.seconds, commitP99Ms: b.store.commitP99 };
}

function standing(o: Ops): Record<string, unknown> {
  return { rssMB: mb(o.memory.rssBytes), mainHeapMB: mb(o.memory.heapUsedBytes), mainArrayBuffersMB: mb(o.memory.arrayBuffersBytes), isolateHeapMB: mb(o.shard?.heapUsedBytes ?? 0), islands: o.shard?.islands, sessions: o.shard?.sessions, terrain: o.shard?.terrain ? { storeMB: mb(o.shard.terrain.bytes), chargedMB: mb(o.shard.terrain.charged), memoMB: mb(o.shard.terrain.memoBytes), bodies: Object.fromEntries(Object.entries(o.shard.terrain.bodies).map(([id, b]) => [id, mb(b.bytes)])) } : null, sites: o.shard?.ground.sites, connections: o.connections };
}

describe('five pilots under thrust at once: combined shape, host stack', () => {
  it('five clients spawn on five pads and fly the script\'s first minute and a half; the process\'s account with one pilot under thrust and with five', async () => {
    const report: Record<string, unknown> = { where: 'host stack (Windows host Node processes, embedded Postgres 18), combined shape, one isolate', commit: servedCommit() };
    const file = path.join(repoRoot, 'out', 'scratch', 'server-persistence', 'five.json');
    const write = (): void => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify(report, null, 1)}\n`);
    };
    const defs = await loadLibrary();
    const scenario = defs.scenarios[SCENARIO]!;
    const health = (await (await fetch(`${endpoints().api[0]}/healthz`)).json()) as { buildId: string };
    await until('the game process active', async () => (await ops()).state === 'active', 60_000, 200);
    const first = await ops();
    report.rules = first.rules;
    expect(first.defsHash).toBe(hashLibrary(defs));
    report.empty = standing(first);

    // Five accounts, five sockets, five pads: the scenario's own, more of its site, and the last pilot on another site first.
    const own = defs.sites[scenario.site]!;
    const others = Object.values(defs.sites).filter((s) => s.id !== own.id && s.bodyId === own.bodyId).sort((a, b) => (a.id < b.id ? -1 : 1));
    const ownPads = [scenario.pad!, ...own.pads.map((p) => p.id).filter((id) => id !== scenario.pad)].map((pad) => ({ site: own.id, pad }));
    const otherPads = others.flatMap((s) => s.pads.map((p) => ({ site: s.id, pad: p.id })));
    const taken = new Set<string>();
    const clients: WireClient[] = [];
    const seats: { site: string; pad: string; vesselId: string; spawnMs: number }[] = [];
    for (let k = 0; k < PILOTS; k++) {
      const client = await WireClient.create(`FIVE${k}X${Date.now() % 100000}`, health.buildId, first.defsHash);
      client.connect();
      await client.untilOnline(15_000);
      clients.push(client);
      const candidates = (k === PILOTS - 1 ? [...otherPads, ...ownPads] : ownPads).filter((c) => !taken.has(`${c.site}/${c.pad}`));
      let seated = false;
      const refusals: string[] = [];
      for (const c of candidates) {
        const t0 = performance.now();
        const seat = await client.spawn({ vehicleId: scenario.vehicle, site: c.site, pad: c.pad, slot: { kind: 'live' }, name: `Five ${k + 1}` });
        if (seat.ok) {
          taken.add(`${c.site}/${c.pad}`);
          seats.push({ ...c, vesselId: seat.vesselId, spawnMs: performance.now() - t0 });
          seated = true;
          break;
        }
        refusals.push(`${c.site}/${c.pad}: ${seat.reason}`);
        taken.add(`${c.site}/${c.pad}`);
      }
      expect(seated, `pilot ${k + 1} found no pad (${refusals.join('; ')})`).toBe(true);
    }
    report.seats = seats.map((s) => ({ pad: `${s.site}/${s.pad}`, spawnMs: Math.round(s.spawnMs) }));
    const seatedOps = await ops();
    report.seated = standing(seatedOps);
    expect(seatedOps.shard?.terrain === null || Object.keys(seatedOps.shard!.terrain!.bodies).length >= 1).toBe(true);

    // The script: the ascent's first minute and a half, recorded once; every pilot plays it from its own start.
    const startOne = Math.ceil((clients[0]!.tickNow()! + 40 * TICKS_PER_SECOND) / 4) * 4;
    const reference = await recordScript(startOne, SCRIPT_S);
    report.reference = { inputs: reference.script.length, cpuSeconds: reference.cpuSeconds };
    expect(clients[0]!.tickNow()!, 'the reference flight took longer than the start was set ahead').toBeLessThan(startOne - 2 * TICKS_PER_SECOND);
    const players = clients.map((c) => new ScriptPlayer(c, reference.script, startOne));
    let playing = 1;
    const pump = setInterval(() => {
      for (let k = 0; k < playing; k++) players[k]!.play(SCRIPT_S * TICKS_PER_SECOND);
    }, 5);
    try {
      // ONE PILOT UNDER THRUST: from T+8 s of the first pilot, fifteen seconds.
      await until('the first pilot at T+8 s', () => players[0]!.at(8 * TICKS_PER_SECOND), 120_000, 20);
      const a1 = await ops();
      await sleep(15_000);
      const b1 = await ops();
      report.onePilot = { ...between(a1, b1), shard: { busy: b1.shard?.busy, passP50Ms: b1.shard?.passP50, passP99Ms: b1.shard?.passP99 }, ...standing(b1) };
      write();

      // THE OTHER FOUR start three seconds from now, each on its own clock reading; then FIVE AT ONCE for thirty seconds.
      const startRest = Math.ceil((clients[1]!.tickNow()! + 3 * TICKS_PER_SECOND) / 4) * 4;
      for (let k = 1; k < PILOTS; k++) players[k]!.startTick = startRest;
      playing = PILOTS;
      await until('the other four at T+8 s', () => players.slice(1).every((p) => p.at(8 * TICKS_PER_SECOND)), 120_000, 20);
      const a5 = await ops();
      const busy: number[] = [];
      const p50: number[] = [];
      const p99: number[] = [];
      for (let i = 0; i < 6; i++) {
        await sleep(5_000);
        const o = await ops();
        busy.push(o.shard?.busy ?? 0);
        p50.push(o.shard?.passP50 ?? 0);
        p99.push(o.shard?.passP99 ?? 0);
      }
      const b5 = await ops();
      const mean = (v: number[]): number => v.reduce((x, y) => x + y, 0) / v.length;
      report.fivePilots = { ...between(a5, b5), shard: { busyMean: mean(busy), busyMax: Math.max(...busy), passP50Ms: mean(p50), passP99MsMax: Math.max(...p99) }, ...standing(b5), islandsFlying: b5.islands?.filter((i) => i.pilots.some((p) => p.connected)).length, pollsInTheWindow: 7 };
      write();
      // Every pilot's craft is there and under way: nothing was destroyed while five flew.
      expect(b5.islands!.flatMap((i) => i.members).filter((id) => seats.some((s) => s.vesselId === id)).length).toBe(PILOTS);
      for (const c of clients) expect(c.of('event').filter((m) => m.event.type === 'partDestroyed'), `${c.callsign}: parts destroyed`).toEqual([]);
    } finally {
      clearInterval(pump);
    }
    // EVERY INPUT SAMPLE OF EVERY PILOT IS ACKNOWLEDGED.
    await until('every input acknowledged', () => players.every((p) => p.client.ackedInputs >= p.sentInputs), 5_000, 20).catch(() => undefined);
    const end = await ops();
    report.inputs = { perPilot: players.map((p) => ({ sent: p.sentInputs, acked: p.client.ackedInputs, late: p.client.lateInputs })), gateway: end.gateway?.inputs, shard: end.shard?.inputs };
    write();
    console.log(JSON.stringify(report, null, 1));
    for (const p of players) expect(p.client.ackedInputs, `${p.client.callsign}: acknowledged of ${p.sentInputs} sent`).toBe(p.sentInputs);
    for (const c of clients) c.stop();
  }, 900_000);
});

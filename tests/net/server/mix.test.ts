/**
 * THE NORMAL MIX, FIVE WIRE-LEVEL CLIENTS FOR THIRTY MINUTES (the brief's cost row: "5 wire-level clients flying
 * the normal mix for 30 minutes at most 0.75 GB and 0.15 vCPU for game"), ON THE HOST STACK, ONE ISOLATE: never a
 * pinned-image number.
 *
 *   STACK_NAME=fto-server-persistence NET=1 STACK_GAME_ACCOUNTS_PER_ADDRESS_HOUR=1000 \
 *     npm run stack -- --fresh --rules=default -- npx vitest run tests/net/server/mix.test.ts
 *
 * (`MIX_MINUTES`, 30 by default; the numbers go to out/scratch/server-persistence/mix.json.)
 *
 * WHAT THE MIX IS, and where it is said. ARCHITECTURE 28.6 makes "active" a number: "integrated objects per
 * connected bot ... the ratio meets the mix's target (0.75 for the normal mix, 1.35 for the launch-day mix)";
 * its bots "spawn, fly a real ascent with staging, circularise, warp for coasts and transfers". Nothing says
 * which share of the 0.75 thrusts. THE READING FLOWN HERE (the lead's, 2026-12-03): of five pilots TWO UNDER
 * THRUST, TWO COASTING INTEGRATED, ONE PARKED, rotating: every pilot goes round parked on its pad (a seeded 6
 * to 22 s) -> 30 s of the ascent script from lift-off -> 26 s of coasting on closed throttle, still seated (the
 * craft is in the air: integrated) -> leaves the seat (a craft still on its pad's record is rolled back to the
 * hangar; one that cleared it falls on unattended and is one more integrated object until it is gone) -> the
 * next pad. That is 2.1 : 1.9 : 1.0 by time and about 0.8 integrated objects per client before what flies on
 * unattended; THE RATIO MEASURED is printed beside the architecture's 0.75. A wire-level client has no replica:
 * it cannot circularise or warp (the flight to orbit over the wire is the joint gate's), so no pilot here is on
 * rails at warp; the parked fifth stands for it (at rest and on rails an island costs no step).
 *
 * WHAT ONE ISLAND COSTS: the isolate's time in its passes (`shard.totals`: all, the stepping, what the sessions
 * are handed) is read every five seconds with how many pilots thrust and coast in that window, and fitted:
 * ms per second = base + thrust x n(thrust) + coast x n(coast); the base with five at rest on their pads and
 * with nobody connected is measured before the mix starts.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import { hashLibrary } from '@/core/defs/hash';
import { loadLibrary, repoRoot } from '../../../tools/sim/realWorld';
import { WireClient } from './client';
import { LEAD_TICKS, mainThreadBetween, ops, recordScript, SCENARIO, ScriptPlayer, type Ops } from './script';
import { endpoints, servedCommit, sleep, stackState, until } from './stack';

const MINUTES = Number(process.env.MIX_MINUTES ?? 30);
const PILOTS = 5;
const THRUST_S = 30;
const COAST_S = 26;
/**
 * How long a pilot stands on its pad before a flight, s. 6 to 22 (the default) with no time away is builder 4's
 * composition: two under thrust, two coasting, one parked, which holds 2.0 integrated objects a client with what
 * flies on unattended. THE ARCHITECTURE'S NORMAL MIX BY ITS NUMBER (28.6: 0.75 integrated objects per connected
 * client) is the same flights with each pilot AWAY between two of them (`MIX_AWAY_*`, below): a flight leaves
 * about 140 object-seconds of integration behind, the pilot's own 56 among them, so 0.75 a client is one flight
 * in 186 s. The ratio measured is printed beside the 0.75 either way. (NOT a longer park: see `MIX_AWAY_*`.)
 */
const PARK_MIN_S = Number(process.env.MIX_PARK_MIN_S ?? 6);
const PARK_MAX_S = Number(process.env.MIX_PARK_MAX_S ?? 22);
/**
 * How long a pilot is AWAY between two flights: connected, without a craft (a player in the menu, on the map, or
 * on rails at warp: nothing of it is stepped), s. 0 (the default): builder 4's mix. THE ARCHITECTURE'S MIX IS
 * `MIX_AWAY_MIN_S=90 MIX_AWAY_MAX_S=138 MIX_LABEL=architecture` WITH THE PARK TIMES LEFT AT 6 TO 22 (NOT a longer
 * park: a craft that stands on its pad for minutes is rolled back by the pad duties and its pilot's levers are
 * all told dropped; the suite fails now when fewer than 98 of 100 samples are acknowledged).
 */
const AWAY_MIN_S = Number(process.env.MIX_AWAY_MIN_S ?? 0);
const AWAY_MAX_S = Number(process.env.MIX_AWAY_MAX_S ?? 0);
const LABEL = process.env.MIX_LABEL ?? '';
const SAMPLE_MS = 5000;
const mb = (bytes: number): number => Math.round((bytes / 2 ** 20) * 10) / 10;

type Phase = 'parked' | 'thrust' | 'coast' | 'between' | 'away';

interface Sample {
  atMs: number;
  o: Ops;
  phases: Record<Phase, number>;
  /** Vessels in islands whose tick moved since the last sample: the integrated objects. */
  integrated: number;
}

/**
 * POSTGRES AS THE HOST SEES IT (Windows only; null elsewhere): the working sets of the postmaster and its children
 * summed, and their processor time. THE SUM COUNTS SHARED MEMORY ONCE PER PROCESS THAT TOUCHED IT (the shared
 * buffers are in every backend's working set), so it is an upper bound and NOT what a container's cgroup would
 * state; the processor time of a backend that ended between two readings is not in the second.
 */
function postgresNow(): { rssBytes: number; cpuS: number; processes: number } | null {
  const pid = stackState().postgres.postmasterPid;
  if (process.platform !== 'win32' || !pid) return null;
  const ps = `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid} OR ParentProcessId=${pid}"; $p | ForEach-Object { "g $($_.ProcessId) $($_.WorkingSetSize) $([double]$_.KernelModeTime + [double]$_.UserModeTime)" }`;
  const r = spawnSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8', windowsHide: true });
  let rssBytes = 0;
  let cpuS = 0;
  let processes = 0;
  for (const line of (r.stdout ?? '').split(/\r?\n/)) {
    const m = /^g (\d+) (\d+) ([\d.eE+]+)$/.exec(line.trim());
    if (!m) continue;
    processes++;
    rssBytes += Number(m[2]);
    // (Win32_Process states processor time in units of 100 ns.)
    cpuS += Number(m[3]) / 1e7;
  }
  return processes > 0 ? { rssBytes, cpuS, processes } : null;
}

/** Least squares of y on the columns of x (with the intercept as a column of ones), by the normal equations. */
function fit(x: number[][], y: number[]): number[] {
  const n = x[0]!.length;
  const a = Array.from({ length: n }, () => new Array<number>(n + 1).fill(0));
  for (let r = 0; r < x.length; r++) for (let i = 0; i < n; i++) {
    for (let j = 0; j < n; j++) a[i]![j]! += x[r]![i]! * x[r]![j]!;
    a[i]![n]! += x[r]![i]! * y[r]!;
  }
  for (let i = 0; i < n; i++) {
    let p = i;
    for (let r = i + 1; r < n; r++) if (Math.abs(a[r]![i]!) > Math.abs(a[p]![i]!)) p = r;
    [a[i], a[p]] = [a[p]!, a[i]!];
    if (Math.abs(a[i]![i]!) < 1e-12) return new Array<number>(n).fill(NaN);
    for (let r = 0; r < n; r++) {
      if (r === i) continue;
      const k = a[r]![i]! / a[i]![i]!;
      for (let c = i; c <= n; c++) a[r]![c]! -= k * a[i]![c]!;
    }
  }
  return a.map((row, i) => row[n]! / row[i]!);
}

describe('the normal mix: five wire-level clients, combined shape, host stack, one isolate', () => {
  it(`${MINUTES} minutes of two under thrust, two coasting, one parked, rotating: vCPU, working set, bytes per client by class, rows and bytes written, commit latency; what one island costs`, async () => {
    const report: Record<string, unknown> = { where: 'host stack (Windows host Node processes, embedded Postgres 18), combined shape, ONE isolate; never a pinned-image number', commit: servedCommit(), minutes: MINUTES, label: LABEL, parkS: [PARK_MIN_S, PARK_MAX_S], thrustS: THRUST_S, coastS: COAST_S };
    const file = path.join(repoRoot, 'out', 'scratch', 'server-persistence', `mix${LABEL ? `-${LABEL}` : ''}${MINUTES === 30 ? '' : `-${MINUTES}`}.json`);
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
    expect(first.rules?.id, 'the mix is flown on the default rules: start the stack with --rules=default').toBe('default');
    expect(first.defsHash).toBe(hashLibrary(defs));

    /** The isolate's time between two readings, ms per second: all, the stepping, what the sessions are handed. */
    const shardBetween = (a: Ops, b: Ops): { seconds: number; busy: number; step: number; tell: number } => {
      const seconds = (b.mainThread.totals.wallMs - a.mainThread.totals.wallMs) / 1000;
      const x = a.shard!.totals;
      const y = b.shard!.totals;
      return { seconds, busy: (y.busyMs - x.busyMs) / seconds, step: (y.stepMs - x.stepMs) / seconds, tell: (y.tellMs - x.tellMs) / seconds };
    };
    const cpuBetween = (a: Ops, b: Ops): number => (b.cpu.user + b.cpu.system - a.cpu.user - a.cpu.system) / 1e6 / ((b.mainThread.totals.wallMs - a.mainThread.totals.wallMs) / 1000);

    // NOBODY CONNECTED: the base (the shard is awake: both home bodies held; no site yet).
    await sleep(2500);
    const e0 = await ops();
    await sleep(10_000);
    const e1 = await ops();
    report.nobody = { vCpu: cpuBetween(e0, e1), shardMsPerS: shardBetween(e0, e1), mainThread: mainThreadBetween(e0, e1).utilisation, rssMB: mb(e1.memory.rssBytes) };

    // The pads the vehicle may stand on, dealt round the five pilots.
    const rank = { light: 0, medium: 1, heavy: 2 } as const;
    const own = defs.sites[scenario.site]!;
    const need = rank[own.pads.find((p) => p.id === scenario.pad)!.class];
    const sites = [own, ...Object.values(defs.sites).filter((s) => s.id !== own.id && s.bodyId === own.bodyId).sort((a, b) => (a.id < b.id ? -1 : 1))];
    const pads = sites.flatMap((s) => s.pads.filter((p) => rank[p.class] >= need).map((p) => ({ site: s.id, pad: p.id })));
    report.pads = pads.length;
    expect(pads.length, 'three pads a pilot').toBeGreaterThanOrEqual(3 * PILOTS);

    const clients: WireClient[] = [];
    for (let k = 0; k < PILOTS; k++) {
      const c = await WireClient.create(`MIX${k}X${Date.now() % 100000}`, health.buildId, first.defsHash);
      c.connect();
      await c.untilOnline(15_000);
      clients.push(c);
    }
    const startOne = Math.ceil((clients[0]!.tickNow()! + 30 * TICKS_PER_SECOND) / 4) * 4;
    const reference = await recordScript(startOne, THRUST_S + 10);
    report.reference = { inputs: reference.script.length, inputsInTheBurn: reference.script.filter((e) => e.offset <= THRUST_S * TICKS_PER_SECOND && e.input.kind === 'controls').length, cpuSeconds: reference.cpuSeconds };

    const phase: Phase[] = new Array<Phase>(PILOTS).fill('between');
    const players: (ScriptPlayer | null)[] = new Array<ScriptPlayer | null>(PILOTS).fill(null);
    const flights = new Array<number>(PILOTS).fill(0);
    const sent = new Array<number>(PILOTS).fill(0);
    const errors: string[] = [];
    const spawnMs: number[] = [];
    let seed = 0x2f6e2b1;
    const rnd = (): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 2 ** 32;
    };
    const pump = setInterval(() => {
      for (let k = 0; k < PILOTS; k++) if (phase[k] === 'thrust') players[k]?.play(THRUST_S * TICKS_PER_SECOND);
    }, 5);

    /** One pilot on a pad, seated and at rest; its next pad each time. */
    const perPilot = Math.floor(pads.length / PILOTS);
    const turns = new Array<number>(PILOTS).fill(0);
    /** Every pilot has pads of its own and goes round them: a pad is asked for again only after the pilot's other pads. */
    const padOf = (k: number, turn: number): { site: string; pad: string } => pads[k + PILOTS * (turn % perPilot)]!;
    const seatOn = async (k: number): Promise<void> => {
      const c = clients[k]!;
      for (let tries = 0; tries < perPilot; tries++) {
        const p = padOf(k, turns[k]!++);
        const t0 = performance.now();
        const r = await c.spawn({ vehicleId: scenario.vehicle, site: p.site, pad: p.pad, slot: { kind: 'live' }, name: `Mix ${k + 1}` }, 30_000);
        if (r.ok) {
          spawnMs.push(performance.now() - t0);
          return;
        }
      }
      throw new Error(`pilot ${k + 1} found no pad`);
    };

    // FIVE AT REST ON THEIR PADS: what a parked craft costs.
    for (let k = 0; k < PILOTS; k++) {
      await seatOn(k);
      phase[k] = 'parked';
    }
    await sleep(2000);
    const p0 = await ops();
    await sleep(10_000);
    const p1 = await ops();
    report.fiveParked = { vCpu: cpuBetween(p0, p1), shardMsPerS: shardBetween(p0, p1), mainThread: mainThreadBetween(p0, p1).utilisation, rssMB: mb(p1.memory.rssBytes), islands: p1.islands?.length };
    write();

    // THE MIX.
    const tEnd = performance.now() + MINUTES * 60_000;
    const cycle = async (k: number): Promise<void> => {
      const c = clients[k]!;
      // (The first round's rest is the pilot's turn in the rotation.)
      const away = (): number => AWAY_MIN_S + (AWAY_MAX_S - AWAY_MIN_S) * rnd();
      let rest = (k * (THRUST_S + COAST_S + (PARK_MIN_S + PARK_MAX_S) / 2 + (AWAY_MIN_S + AWAY_MAX_S) / 2)) / PILOTS;
      if (AWAY_MAX_S > 0) {
        // A pilot that is away has no craft (one that stands on its pad longer than the pad duties allow is rolled
        // back, and every lever after that is told dropped: the first run of this mix, 09:22Z, flew almost nothing).
        phase[k] = 'away';
        await c.detach().catch(() => undefined);
        await sleep(rest * 1000);
        await seatOn(k);
        rest = PARK_MIN_S + (PARK_MAX_S - PARK_MIN_S) * rnd();
      }
      while (performance.now() < tEnd) {
        try {
          phase[k] = 'parked';
          await sleep(rest * 1000);
          rest = PARK_MIN_S + (PARK_MAX_S - PARK_MIN_S) * rnd();
          // Thirty seconds of the ascent from lift-off.
          const player = new ScriptPlayer(c, reference.script, Math.ceil((c.tickNow()! + LEAD_TICKS + 8) / 4) * 4);
          players[k] = player;
          phase[k] = 'thrust';
          flights[k]!++;
          await until(`pilot ${k + 1} at T+${THRUST_S} s`, () => player.at(THRUST_S * TICKS_PER_SECOND), (THRUST_S + 40) * 1000, 10);
          sent[k]! += player.sentInputs;
          // The throttle closed: coasting, seated, in the air.
          phase[k] = 'coast';
          c.input({ throttle: 0, pitch: 0, yaw: 0, roll: 0, tx: 0, ty: 0, tz: 0 }, c.tickNow()! + LEAD_TICKS, null);
          sent[k]!++;
          await sleep(COAST_S * 1000);
          // The pilot leaves; (connected and without a craft for the time away, where the mix has one;) the next pad.
          phase[k] = 'between';
          await c.detach().catch(() => undefined);
          if (AWAY_MAX_S > 0 && performance.now() < tEnd) {
            phase[k] = 'away';
            await sleep(away() * 1000);
            phase[k] = 'between';
          }
          await seatOn(k);
        } catch (e) {
          errors.push(`pilot ${k + 1}, flight ${flights[k]}: ${(e as Error).message}`);
          phase[k] = 'between';
          await sleep(3000);
          await c.detach().catch(() => undefined);
          await seatOn(k).catch((e2: unknown) => void errors.push(`pilot ${k + 1}: ${(e2 as Error).message}`));
        }
      }
    };
    const samples: Sample[] = [];
    const count = (): Record<Phase, number> => ({ parked: phase.filter((p) => p === 'parked').length, thrust: phase.filter((p) => p === 'thrust').length, coast: phase.filter((p) => p === 'coast').length, between: phase.filter((p) => p === 'between').length, away: phase.filter((p) => p === 'away').length });
    let lastTicks = new Map<string, number>();
    const sample = async (): Promise<void> => {
      const o = await ops();
      const ticks = new Map((o.islands ?? []).map((i) => [i.islandId, i.tick]));
      let integrated = 0;
      for (const i of o.islands ?? []) if (lastTicks.has(i.islandId) && lastTicks.get(i.islandId) !== i.tick) integrated += i.members.length;
      lastTicks = ticks;
      samples.push({ atMs: performance.now(), o, phases: count(), integrated });
    };
    // Postgres, once a minute (a reading is a PowerShell call: not in every five-second window).
    const pgReadings: { atMs: number; rssBytes: number; cpuS: number; processes: number }[] = [];
    const readPg = (): void => {
      const p = postgresNow();
      if (p) pgReadings.push({ atMs: performance.now(), ...p });
    };
    const sampler = (async (): Promise<void> => {
      let n = 0;
      readPg();
      while (performance.now() < tEnd) {
        await sample();
        if (++n % 12 === 0) readPg();
        await sleep(SAMPLE_MS);
      }
      await sample();
      readPg();
    })();
    try {
      await Promise.all([sampler, ...clients.map((_, k) => cycle(k))]);
    } finally {
      clearInterval(pump);
    }

    // ---- what the thirty minutes were.
    const a = samples[0]!.o;
    const b = samples.at(-1)!.o;
    const seconds = (b.mainThread.totals.wallMs - a.mainThread.totals.wallMs) / 1000;
    const mean = (v: number[]): number => v.reduce((x, y) => x + y, 0) / Math.max(1, v.length);
    const rss = samples.map((s) => s.o.memory.rssBytes);
    const classes = (o: Ops): number[] => (o.gateway as unknown as { bytesByClass?: number[] }).bytesByClass ?? [0, 0, 0, 0];
    const byClass = classes(b).map((v, i) => (v - classes(a)[i]!) / seconds / PILOTS);
    const main = mainThreadBetween(a, b);
    const composition = { thrust: mean(samples.map((s) => s.phases.thrust)), coast: mean(samples.map((s) => s.phases.coast)), parked: mean(samples.map((s) => s.phases.parked)), between: mean(samples.map((s) => s.phases.between)), away: mean(samples.map((s) => s.phases.away)) };
    const shard = shardBetween(a, b);
    report.mix = {
      seconds,
      flights: flights.reduce((x, y) => x + y, 0),
      composition,
      integratedObjectsPerClient: mean(samples.slice(1).map((s) => s.integrated)) / PILOTS,
      architectureNormalMix: 0.75,
      inputsPerSecondPerClient: ((b.gateway!.inputs.accepted ?? 0) - (a.gateway!.inputs.accepted ?? 0)) / seconds / PILOTS,
      vCpu: cpuBetween(a, b),
      row: { vCpu: 0.15, GB: 0.75 },
      shardMsPerS: shard,
      mainThread: { utilisation: main.utilisation, msPerS: main.msPerS },
      rssMB: { mean: mb(mean(rss)), max: mb(Math.max(...rss)), last: mb(b.memory.rssBytes) },
      isolateHeapMB: mb(b.shard?.heapUsedBytes ?? 0),
      terrainMB: b.shard?.terrain ? { store: mb(b.shard.terrain.bytes), charged: mb(b.shard.terrain.charged) } : null,
      socketBytesPerSPerClient: { all: (b.gateway!.bytesOut - a.gateway!.bytesOut) / seconds / PILOTS, control: byClass[0], island: byClass[1], nearTier: byClass[2], relevantAndViews: byClass[3] },
      written: { transactionsPerS: (b.store.transactions - a.store.transactions) / seconds, rowsPerS: (b.store.rows - a.store.rows) / seconds, bytesPerS: (b.store.bytes - a.store.bytes) / seconds, journalRowsPerS: (b.store.journalRows - a.store.journalRows) / seconds, journalStoredBytesPerS: (b.store.journalBytesStored - a.store.journalBytesStored) / seconds, checkpoints: b.store.checkpoints - a.store.checkpoints, checkpointStoredBytes: b.store.checkpointBytesStored - a.store.checkpointBytesStored },
      commitMs: { p50: b.store.commitP50, p99: b.store.commitP99, p99Max: Math.max(...samples.map((s) => s.o.store.commitP99 ?? 0)) },
      connections: b.connections,
      postgres:
        pgReadings.length >= 2
          ? {
              note: 'Windows working sets of the postmaster and its children SUMMED (shared buffers counted once per process that touched them: an upper bound, not a cgroup number), and their processor time between the first and the last reading',
              rssMB: { mean: mb(mean(pgReadings.map((p) => p.rssBytes))), max: mb(Math.max(...pgReadings.map((p) => p.rssBytes))), last: mb(pgReadings.at(-1)!.rssBytes) },
              vCpu: (pgReadings.at(-1)!.cpuS - pgReadings[0]!.cpuS) / ((pgReadings.at(-1)!.atMs - pgReadings[0]!.atMs) / 1000),
              processes: pgReadings.at(-1)!.processes,
              readings: pgReadings.length,
            }
          : null,
      spawnMs: { median: [...spawnMs].sort((x, y) => x - y)[Math.floor(spawnMs.length / 2)], max: Math.max(...spawnMs) },
      inputs: { sent: sent.reduce((x, y) => x + y, 0), acked: clients.reduce((n, c) => n + c.ackedInputs, 0), late: clients.reduce((n, c) => n + c.lateInputs, 0), saidDropped: clients.reduce((n, c) => n + c.droppedInputs, 0), gateway: b.gateway?.inputs, shard: b.shard?.inputs },
      errors,
    };
    // WHAT ONE ISLAND COSTS: the windows between the samples, with the pilots' phases at both ends averaged.
    {
      const x: number[][] = [];
      const yBusy: number[] = [];
      const yStep: number[] = [];
      const yTell: number[] = [];
      const yCpu: number[] = [];
      for (let i = 1; i < samples.length; i++) {
        const p = samples[i - 1]!;
        const q = samples[i]!;
        const w = shardBetween(p.o, q.o);
        if (!(w.seconds > 1)) continue;
        x.push([1, (p.phases.thrust + q.phases.thrust) / 2, (p.phases.coast + q.phases.coast) / 2]);
        yBusy.push(w.busy);
        yStep.push(w.step);
        yTell.push(w.tell);
        yCpu.push(cpuBetween(p.o, q.o) * 1000);
      }
      const per = (c: number[]): Record<string, number> => ({ baseMsPerS: c[0]!, thrustMsPerS: c[1]!, coastMsPerS: c[2]!, thrustMsPerControlTick: c[1]! / 30, coastMsPerControlTick: c[2]! / 30 });
      const parked = report.fiveParked as { shardMsPerS: { busy: number } };
      const nobody = report.nobody as { shardMsPerS: { busy: number } };
      report.perIsland = {
        windows: x.length,
        note: 'ms of the isolate per second = base + thrust x n(thrust) + coast x n(coast), fitted over the five-second windows; a control tick is a thirtieth of a second',
        shardPass: per(fit(x, yBusy)),
        ofItStepping: per(fit(x, yStep)),
        ofItSessions: per(fit(x, yTell)),
        processCpuMsPerS: per(fit(x, yCpu)),
        atRestMsPerSPerIsland: (parked.shardMsPerS.busy - nobody.shardMsPerS.busy) / PILOTS,
        atRestMsPerControlTickPerIsland: (parked.shardMsPerS.busy - nobody.shardMsPerS.busy) / PILOTS / 30,
      };
    }
    write();
    console.log(JSON.stringify(report, null, 1));
    for (const c of clients) c.stop();
    expect(errors, 'the pilots\' rounds').toEqual([]);
    // A MIX IN WHICH THE LEVERS DID NOT ARRIVE IS NO MIX (the run of 09:22Z: 564 of 10,152 samples acknowledged, the rest told dropped, and the suite was green).
    const totalSent = sent.reduce((x, y) => x + y, 0);
    const totalAcked = clients.reduce((n, c) => n + c.ackedInputs, 0);
    expect(totalAcked, `input samples acknowledged of the ${totalSent} sent`).toBeGreaterThanOrEqual(0.98 * totalSent);
  }, (MINUTES + 10) * 60_000);
});

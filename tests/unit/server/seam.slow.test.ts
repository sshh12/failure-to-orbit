/**
 * THE DIRECTORY SEAM ON REAL WORKER THREADS (server/shard/seam.ts, server/link/exchange.ts; the seam's stage 5,
 * docs/handoff/universe-directory.md 0.000000000000000.A): ONE `Universe` on this thread, `UniverseHost`s with
 * their islands in worker isolates, each behind a mirror whose every exchange is a call the isolate waits for.
 *
 *   THE SAME FLIGHT BOTH WAYS    one input log (a launch from a pad under the default rules, twenty seconds of
 *                                powered flight) flown with the host in this isolate and with the host in a
 *                                worker: the same island ticks and hashes at every pass, and the same batches
 *                                row for row (K = 0: no rule's number changes);
 *   THE EXCHANGE'S COST          what one blocking exchange takes across two threads, against the universe's
 *                                figure for the mirror in one isolate, and what this thread spends per pass;
 *   AN ISLAND MIGRATES BY VALUE  between two isolates of one process (`emigrate` / `immigrate`, the bytes handed
 *                                over): the hashes of the flight that never moved;
 *   AN ISOLATE KILLED            in the ascent: the directory and its store stand, and another isolate takes the
 *                                island from what was written.
 *
 * The flat stand-in is the ground; the worker threads run the sources under tsx (their start is the transpiler's).
 * The numbers are written to out/scratch/server-persistence/seam.json.
 */
import fs from 'node:fs';
import path from 'node:path';
import { performance as nodePerformance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { MessageChannel, Worker } from 'node:worker_threads';
import { afterEach, describe, expect, it } from 'vitest';
import type { ScenarioDef } from '@/core/contracts/defs';
import { DEFAULT_UNIVERSE_RULES, TICKS_PER_SECOND, type WireCommand } from '@/core/contracts/net';
import { DEFAULT_CHECKPOINT_CADENCE, type DirectoryWrite, type StoredUniverse, type UniverseStorage } from '@/core/contracts/universe';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { canonicalPoseOp } from '@/net';
import { createBodySystem } from '@/sim/bodies/bodySystem';
import { utOfTick } from '@/sim/clock';
import type { IslandCommand } from '@/sim/island';
import { placeStart, warmStartSurface } from '@/sim/island/start';
import type { Vessel } from '@/sim/vessel';
import { analyzeVehicle } from '@/sim/vessel/analyze';
import { UniverseHost, type SeatInput } from '@/universe/host';
import { controlsOfWire } from '@/universe/messages';
import type { PortVessel } from '@/universe/port';
import { applyBatch, emptyStored } from '@/universe/stored';
import { Universe } from '@/universe/universe';
import { exchangeCells, SharedTime } from '../../../server/link/exchange';
import { HostSeat, type HostLine, type HostStats } from '../../../server/shard/seam';
import { flatTerrain, loadLibrary } from '../session/fixtures';
import type { SeamWorkerInit } from './seamWorker';

const EPOCH = 112_588_900_000;
const WALL0 = 1_900_000_000_000;
const PASS_MS = 1000 / 30;
const LEAD = 18;
const VEHICLE = 'azimuth-pathfinder';
const SITE = 'ka-lae';
const PAD = 'lc-4';
const here = path.dirname(fileURLToPath(import.meta.url));

type Batch = { seq: number; upMs: number; wallMs: number; writes: DirectoryWrite[] };

/** The store of the test: every batch is durable at once, kept as the storage contract's value and as text. */
class MemoryStore implements UniverseStorage {
  durableSeq = 0;
  readonly stored: StoredUniverse = emptyStored();
  readonly texts: string[] = [];

  write(batch: Batch): void {
    this.texts.push(JSON.stringify(batch, (_k, v: unknown) => (v instanceof Uint8Array ? `bytes:${Buffer.from(v).toString('hex')}` : v instanceof Map ? [...v] : v instanceof Set ? [...v] : v)));
    applyBatch(this.stored, batch);
    this.durableSeq = batch.seq;
  }

  read(): null {
    return null;
  }
}

/** What flies the islands: a host in this isolate, or the seat of one in a worker. */
interface Flier {
  settle(): Promise<void>;
  input(accountId: string, input: SeatInput, stampTick: number): Promise<unknown>;
  pass(): Promise<HostLine[]>;
}

interface Isolate {
  worker: Worker;
  seat: HostSeat;
  startMs: number;
  handleMs: { n: number; ms: number };
  end(): Promise<void>;
}

const started: Isolate[] = [];
afterEach(async () => {
  for (const i of started.splice(0)) await i.end();
});

async function isolate(u: Universe, time: SharedTime, stored: StoredUniverse | null): Promise<Isolate> {
  const { port1, port2 } = new MessageChannel();
  const cells = exchangeCells();
  const news = new Int32Array(new SharedArrayBuffer(4));
  let alive = true;
  const t0 = performance.now();
  const worker = new Worker(path.join(here, 'seamWorker.ts'), { execArgv: ['--import', 'tsx'], workerData: { kind: 'seam-test-isolate', port: port2, cells, news, time: time.memory, stored } satisfies SeamWorkerInit, transferList: [port2] });
  const handleMs = { n: 0, ms: 0 };
  const seat = new HostSeat({
    universe: u,
    port: port1,
    cells,
    news,
    alive: () => alive,
    onFatal: () => undefined,
    timed: (ms) => {
      handleMs.n++;
      handleMs.ms += ms;
    },
  });
  worker.on('error', (e) => seat.fail(e));
  worker.on('exit', () => {
    alive = false;
    seat.fail(new Error('the isolate exited'));
  });
  const out: Isolate = {
    worker,
    seat,
    startMs: 0,
    handleMs,
    end: async () => {
      alive = false;
      await worker.terminate();
    },
  };
  started.push(out);
  await seat.ready;
  out.startMs = performance.now() - t0;
  return out;
}

interface Bench {
  u: Universe;
  time: SharedTime;
  store: MemoryStore;
  up: number;
  /** The seat's vessel and the tick the script starts at. */
  vesselId: string;
  start: number;
  passes: number;
  /** Every island at every pass: `id:tick:hash`. */
  record: string[];
}

async function bench(): Promise<Bench & { defs: Awaited<ReturnType<typeof loadLibrary>> }> {
  const defs = await loadLibrary();
  const time = new SharedTime();
  time.set(0, WALL0);
  const store = new MemoryStore();
  // (A shared universe's directory, as a shard's core makes it: `DirectoryCore.makeUniverse`, request -24 part 2.)
  const u = new Universe({ defs, system: createBodySystem(defs), rules: defs.rules?.default ?? DEFAULT_UNIVERSE_RULES, time, storage: store, epochTick: EPOCH, shared: true });
  return { defs, u, time, store, up: 0, vesselId: '', start: 0, passes: 0, record: [] };
}

/** A host in this isolate, as a shard's core makes it (`ShardCore.materialise`). */
function localHost(b: Awaited<ReturnType<typeof bench>>): Flier & { host: UniverseHost } {
  const { defs, u } = b;
  let host!: UniverseHost;
  const materialise = (asked: PortVessel): Vessel | null => {
    const rec = u.vessels.get(asked.id);
    if (!rec || rec.pad === null || rec.pad === undefined || !rec.landed || rec.crafts.length !== 1) return null;
    const craft = rec.crafts[0]!;
    const [siteId, padId] = rec.pad.split('/') as [string, string];
    const tick = rec.headTick;
    const sc: ScenarioDef = { id: `spawn:${craft.craftId}`, name: craft.name, vehicle: craft.vehicleId, site: siteId, pad: padId, startUt: utOfTick(tick), start: { kind: 'pad' }, stagesAlreadyFired: 0, target: null, suggestedLanding: null, milestones: [] };
    const vessel = placeStart(defs, host.frames, sc, padId, { craftId: craft.craftId, ids: u.craftIds }, tick, true).vessel;
    const name = craft.name.trim();
    if (name !== '') vessel.name = name;
    for (const c of vessel.crafts) {
      c.ownerId = craft.ownerId;
      if (c.craftId === craft.craftId && name !== '') c.name = name;
    }
    const fixed = quat.rotateInv(host.frames.orientAt(rec.bodyId, utOfTick(tick)), vessel.r);
    const radius = v3.len(vessel.r);
    u.setState(rec, tick, rec.bodyId, true, { x: Math.asin(fixed.z / radius), y: Math.atan2(fixed.y, fixed.x), z: radius - host.frames.info(rec.bodyId).radius }, { x: 0, y: 0, z: 0 });
    warmStartSurface(host.frames, rec.bodyId, vessel, utOfTick(tick));
    return vessel;
  };
  host = new UniverseHost({ universe: u, terrain: flatTerrain(defs), recordOps: true, shared: true, canonicalPose: canonicalPoseOp, checkpoints: DEFAULT_CHECKPOINT_CADENCE, materialise });
  const lines = (): HostLine[] => [...host.islands.values()].sort((x, y) => (x.id < y.id ? -1 : 1)).map((h) => ({ islandId: h.id, clockId: h.clockId, tick: h.island.tick, hash: h.island.hash(), members: h.island.members.map((m) => m.vessel.id), behind: h.behind }));
  return {
    host,
    settle: () => Promise.resolve(host.settle()),
    input: (accountId, input, stampTick) => Promise.resolve(host.input(accountId, input, stampTick)),
    pass: async () => {
      await host.runAwaited({ upMs: b.time.upMs() });
      return lines();
    },
  };
}

/** A pilot connected and seated on the pad, half a second of passes later. */
async function seated(b: Bench & { defs: Awaited<ReturnType<typeof loadLibrary>> }, f: Flier): Promise<void> {
  const { defs, u } = b;
  u.connect('acc-1', 'ANN', 'tok-1');
  await f.settle();
  const vehicle = defs.vehicles[VEHICLE]!;
  const site = defs.sites[SITE]!;
  const caps = analyzeVehicle(defs, vehicle, { rules: u.rules, launchBodyId: site.bodyId });
  const answer = u.spawn('acc-1', 1, { vehicleId: VEHICLE, site: SITE, pad: PAD, slot: { kind: 'live' }, name: 'Seam' }, { vehicleId: vehicle.id, massKg: caps.massWet, diameter: caps.diameter, radius: Math.max(caps.height, caps.diameter) / 2, command: true });
  await f.settle();
  expect(answer).toMatchObject({ state: 'seated' });
  b.vesselId = (answer as { vesselId: string }).vesselId;
  await fly(b, f, 0.5, false);
  b.start = Math.ceil((u.liveTick() + 2 * TICKS_PER_SECOND) / 4) * 4;
}

/**
 * `seconds` of passes at the control rate: the script's entries that are due go to the host (a lever sample every
 * pass, stamped `LEAD` ticks ahead: full throttle, a pitch lever that moves; `sas` and the lift-off `stage` at the
 * start tick), every island is brought to its clock, the heartbeat's batch is made once a second.
 */
async function fly(b: Bench, f: Flier, seconds: number, levers = true): Promise<void> {
  const { u } = b;
  const until = b.passes + Math.round(seconds * 30);
  while (b.passes < until) {
    b.passes++;
    b.up = b.passes * PASS_MS;
    b.time.set(Math.floor(b.up), WALL0 + Math.floor(b.up));
    if (levers) {
      const now = Math.ceil(u.liveTick());
      const k = b.passes;
      const stamp = Math.max(b.start, now + LEAD);
      if (!u.pilots.get('acc-1')!.flown) {
        u.flownTo('acc-1');
        const command = (c: WireCommand): SeatInput => ({ kind: 'command', vesselId: b.vesselId, command: c as IslandCommand });
        await f.input('acc-1', command({ kind: 'sas', on: true }), b.start);
        await f.input('acc-1', command({ kind: 'stage' }), b.start);
      }
      await f.input('acc-1', { kind: 'controls', vesselId: b.vesselId, controls: controlsOfWire({ throttle: 255, pitch: -(k % 4), yaw: k % 7 === 0 ? 2 : 0, roll: 0, tx: 0, ty: 0, tz: 0 }), sasHold: null }, stamp);
    }
    const lines = await f.pass();
    for (const l of lines) b.record.push(`${l.islandId}:${l.tick}:${l.hash}:${l.members.length}`);
    // (Written, then told: a shard makes the batch of what was decided at every pass in which a session is handed
    // something, `HostMessages.take`; the heartbeat's batch once a second.)
    u.flush(b.passes % 30 === 0);
  }
}

const report: Record<string, unknown> = { where: 'the unit rig: one process, the directory on the test thread, the hosts in worker threads under tsx; the flat stand-in for ground' };
function keep(): void {
  const dir = process.env.SP_SCRATCH_DIR ?? path.join(process.cwd(), 'out', 'scratch', 'server-persistence');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'seam.json'), `${JSON.stringify(report, null, 1)}\n`);
}

const percentile = (sorted: number[], p: number): number => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;
/** The first record two flights differ at; -1: none. */
const differsAt = (x: string[], y: string[]): number => {
  for (let i = 0; i < Math.max(x.length, y.length); i++) if (x[i] !== y[i]) return i;
  return -1;
};

describe('the directory seam across two isolates: the universe on this thread, its hosts in worker threads', () => {
  it('ONE INPUT LOG BOTH WAYS: the same ticks, hashes and batches with the host in this isolate and in a worker; what an exchange costs', async () => {
    const SECONDS = 20;
    // In this isolate.
    const a = await bench();
    const local = localHost(a);
    await seated(a, local);
    const tLocal = performance.now();
    await fly(a, local, SECONDS);
    const localMs = performance.now() - tLocal;
    // In a worker.
    const b = await bench();
    const iso = await isolate(b.u, b.time, null);
    await seated(b, iso.seat);
    await iso.seat.stats();
    const before = { handle: { ...iso.handleMs }, elu: nodePerformance.eventLoopUtilization() };
    const tWorker = performance.now();
    await fly(b, iso.seat, SECONDS);
    const workerMs = performance.now() - tWorker;
    const elu = nodePerformance.eventLoopUtilization(before.elu);
    const stats: HostStats = await iso.seat.stats();

    // THE SAME FLIGHT: it left the pad and climbed, and every pass of it is the pass of the host in one isolate.
    expect(a.record.length).toBeGreaterThan(SECONDS * 30);
    expect(new Set(a.record.map((l) => l.split(':')[2])).size, 'the island moved').toBeGreaterThan(SECONDS * 25);
    expect(b.record).toEqual(a.record);
    // THE SAME BATCHES, row for row and byte for byte (one batch sequence, the directory's).
    expect(b.store.texts.length).toBe(a.store.texts.length);
    for (let i = 0; i < a.store.texts.length; i++) expect(b.store.texts[i] === a.store.texts[i], `batch ${i + 1} of ${a.store.texts.length} differs`).toBe(true);

    const us = stats.callUs.slice().sort((x, y) => x - y);
    const passes = SECONDS * 30;
    const handle = { n: iso.handleMs.n - before.handle.n, ms: iso.handleMs.ms - before.handle.ms };
    report.comparison = {
      passes,
      records: a.record.length,
      batches: a.store.texts.length,
      equal: true,
      wallMsPerPass: { oneIsolate: localMs / passes, worker: workerMs / passes },
      exchangesPerPass: stats.callUs.length / passes,
      exchangeUs: { mean: us.reduce((s, x) => s + x, 0) / Math.max(1, us.length), p50: percentile(us, 0.5), p90: percentile(us, 0.9), p99: percentile(us, 0.99), max: us.at(-1) ?? 0 },
      slept: stats.sleeps,
      directoryThread: {
        handleUsPerExchange: (handle.ms * 1000) / Math.max(1, handle.n),
        handleMsPerPass: handle.ms / passes,
        // (Everything this thread did for the flight: the exchanges with their copies, the driver's notes, the batches.)
        activeMsPerPass: elu.active / passes,
        activeMsPerSecondAtTheControlRate: (elu.active / passes) * 30,
      },
      universeFigure: 'docs/handoff/universe-directory.md 0.000000000000000.C: the mirror in one isolate, two pilots under thrust: 0.021 ms of the directory and 0.033 ms of two structuredClone a control tick for 2.09 exchanges (about 10 us and 16 us an exchange)',
    };
    keep();
    console.log(`the seam, one input log both ways: ${JSON.stringify(report.comparison)}`);
  }, 600_000);

  it('AN ISLAND MIGRATES BY VALUE between two isolates of one universe: the flight that never moved, hash for hash', async () => {
    const a = await bench();
    const local = localHost(a);
    await seated(a, local);
    await fly(a, local, 16);

    // THE CONTROL: the same migration between two hosts of THIS isolate.
    const c = await bench();
    const first = localHost(c);
    await seated(c, first);
    await fly(c, first, 8);
    const second = localHost(c);
    const [id] = [...first.host.islands.keys()];
    const inProcess = first.host.emigrate(id!);
    expect(inProcess).not.toBeNull();
    second.host.immigrate(inProcess!);
    first.host.dispose();
    await fly(c, second, 8);
    // (THE PILOT'S INPUT NUMBER TRAVELS WITH THE ISLAND since the universe's 2063fa90, `MigratingIsland.inputSeqs`:
    // request universe-directory-25, item 1. Until then the receiving host numbered the pilot's inputs from 1
    // again, the first pass after the move differed, and this test handed the number on itself to show it.)
    report.migrationInOneIsolate = { firstRecordThatDiffers: differsAt(c.record, a.record), records: a.record.length, movedAtRecord: c.record.findIndex((l) => l.startsWith(`i1:${inProcess!.tick}:`)) };
    keep();

    const b = await bench();
    const one = await isolate(b.u, b.time, null);
    const two = await isolate(b.u, b.time, null);
    await seated(b, one.seat);
    await fly(b, one.seat, 8);
    const [line] = await one.seat.lines();
    const t0 = performance.now();
    const moving = await one.seat.emigrate(line!.islandId);
    expect(moving, 'an island in the air, in no contact, leaves its host').not.toBeNull();
    const bytes = moving!.bytes.byteLength;
    const arrived = await two.seat.immigrate(moving!);
    const moveMs = performance.now() - t0;
    expect({ tick: arrived.tick, hash: arrived.hash }).toEqual({ tick: line!.tick, hash: line!.hash });
    expect(await one.seat.lines()).toEqual([]);
    await fly(b, two.seat, 8);
    report.migration = { islandBytes: bytes, moveMs, passesAfter: 8 * 30, firstRecordThatDiffers: differsAt(b.record, a.record), firstRecordThatDiffersFromTheControl: differsAt(b.record, c.record), movedAtRecord: b.record.findIndex((l) => l.startsWith(`i1:${line!.tick}:`)) };
    keep();
    console.log(`the seam, a migration: ${JSON.stringify({ inOneIsolate: report.migrationInOneIsolate, betweenIsolates: report.migration })}`);
    // THE TRANSPORT ADDS NOTHING: between two isolates the migration is the migration between two hosts of one.
    expect(differsAt(b.record, c.record), 'between two isolates as between two hosts of one').toBe(-1);
    // AND IT IS THE FLIGHT THAT NEVER MOVED, HASH FOR HASH, the pilot's levers moving after the move: between two
    // hosts of one isolate and between two isolates.
    expect(differsAt(c.record, a.record), 'a migration between two hosts of one isolate against the flight that never moved').toBe(-1);
    expect(differsAt(b.record, a.record), 'a migration between two isolates against the flight that never moved').toBe(-1);
  }, 600_000);

  it('AN ISOLATE KILLED IN THE ASCENT: the directory and its store stand; another isolate takes the island from what was written, and the flight goes on', async () => {
    // THE FLIGHT THAT WAS NEVER KILLED (a host in this isolate, the same log).
    const a = await bench();
    const unkilled = localHost(a);
    await seated(a, unkilled);
    await fly(a, unkilled, 12);

    const b = await bench();
    const first = await isolate(b.u, b.time, null);
    await seated(b, first.seat);
    await fly(b, first.seat, 10);
    const [before] = await first.seat.lines();
    // Killed inside a pass (the next one is under way when the thread ends).
    b.time.set(Math.floor(b.up + PASS_MS), WALL0 + Math.floor(b.up + PASS_MS));
    const dying = first.seat.pass();
    const tKill = performance.now();
    await first.worker.terminate();
    await expect(dying).rejects.toThrow();
    // THE DIRECTORY STANDS: its records, the pilot's seat, and a batch made without the host that is gone.
    expect(b.u.pilots.get('acc-1')).toMatchObject({ vesselId: b.vesselId, connected: true });
    const seq = b.u.flush(true);
    expect(b.store.durableSeq).toBe(seq);
    const record = b.u.islands.get(before!.islandId)!;
    const written = b.store.stored.islands.get(before!.islandId)!;
    // ANOTHER ISOLATE, from the store's value: the island at the tick its last written row says.
    const second = await isolate(b.u, b.time, structuredClone(b.store.stored));
    const ready = await second.seat.ready;
    const restoredMs = performance.now() - tKill;
    expect(ready.restored).toHaveLength(1);
    // (Every pass's rows were written before the kill, `fly`: the island is back at the tick and hash it was last seen
    // at. What a host had not written when it died is run again from the gateway's input buffer: 15.4, at most a batch.)
    expect({ tick: ready.restored[0]!.tick, hash: ready.restored[0]!.hash }).toEqual({ tick: before!.tick, hash: before!.hash });
    expect(ready.restoredInexact).toEqual([]);
    // THE PILOT IS BACK AT THE LEVERS: two more seconds of the same log on the second isolate. (A pilot who says
    // nothing is not flown on: the same host in one isolate steps 21 ticks after its pilot's last sample and stands.)
    await second.seat.settle();
    await fly(b, second.seat, 2);
    const [after] = await second.seat.lines();
    const differs = differsAt(b.record, a.record);
    report.kill = {
      islands: 1,
      before: { tick: before!.tick, hash: before!.hash },
      directory: { tick: record.tick, epoch: record.epoch },
      written: { checkpointTick: written.checkpoint?.tick ?? null, journalRows: written.journal.length },
      restored: ready.restored.map((l) => ({ tick: l.tick, hash: l.hash, members: l.members.length })),
      killToReadyMs: restoredMs,
      restoreMs: ready.restoreMs,
      after: { tick: after?.tick ?? null, behind: after?.behind ?? null, ticksInTwoSeconds: (after?.tick ?? before!.tick) - before!.tick, firstRecordThatDiffersFromTheFlightNeverKilled: differs, records: a.record.length },
      note: 'killToReadyMs holds the second isolate\'s start under tsx (the transpiler, the library); restoreMs is the host\'s restore alone: the checkpoint decoded and its journal replayed (here the whole flight since the pad: 10.5 s)',
    };
    keep();
    console.log(`the seam, an isolate killed: ${JSON.stringify(report.kill)}`);
    expect(after!.tick - before!.tick, 'the restored island flies on under its pilot').toBeGreaterThan(1.9 * TICKS_PER_SECOND);
    // THE FLIGHT THAT WAS NEVER KILLED, hash for hash (nothing was unwritten at the kill, and a restored host goes on from the store's input numbers).
    expect(differs).toBe(-1);
  }, 600_000);
});

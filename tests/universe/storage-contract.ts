/**
 * THE SUITE OF THE STORAGE CONTRACT (src/core/contracts/universe.ts: `UniverseStorage`, `DirectoryWrite`,
 * `StoredUniverse`; review 1, finding 3). It holds ANY store to the contract: `MemoryStorage` here
 * (./storage-contract.test.ts), the store over Postgres in server-persistence (it calls `storageContract`
 * with its own `make`).
 *
 * How: a seeded hour of a small universe is run once on the in-process store and its batches are kept. The
 * store under test is given the same batches; after every one that it says is durable, what it reads must be
 * what the reference rules (`applyBatch`) make of the batches up to there, and a directory restored from it
 * must be, member by member, the directory restored from the reference. Then the cases a database can get
 * wrong: a batch is all or nothing; a batch it has seen is passed over; what was taken and is not durable is
 * not read; a checkpoint drops the journal before it and closing an island drops both; the sign of a zero
 * and every float survive; a document of 60 kB and a journal of 5,000 rows read back whole.
 */
import { describe, expect, it } from 'vitest';
import type { DirectoryWrite, StoredUniverse, StoredValue, UniverseStorage } from '@/core/contracts/universe';
import { ManualTime, MemoryStorage } from '@/universe/memory';
import { applyBatch, emptyStored, type Batch } from '@/universe/stored';
import { restoreUniverse } from '@/universe/universe';
import { circular, fly, heavyCrowd, heavyRequest, rig, rulesWith, ship, type Rig } from './fixtures';
import { stateDiff } from './restore-audit';

/** A store under test: the store, and how the suite makes what it took durable when it is not at `write` (absent: it is). */
export interface StoreUnderTest {
  storage: UniverseStorage;
  settle?: () => void | Promise<void>;
  dispose?: () => void | Promise<void>;
}

const sortedKeys = <V>(m: Map<string, V>): string[] => [...m.keys()].sort();

/** What two `StoredUniverse`s differ in; empty when they hold the same (the order of their maps is not compared: it is the store's own). */
export function storedDiff(a: StoredUniverse, b: StoredUniverse): string[] {
  const out: string[] = [];
  const same = (x: unknown, y: unknown): boolean => {
    if (Object.is(x, y)) return true;
    if (x instanceof Uint8Array && y instanceof Uint8Array) return x.length === y.length && x.every((v, i) => v === y[i]);
    if (typeof x !== 'object' || typeof y !== 'object' || x === null || y === null) return false;
    if (Array.isArray(x) !== Array.isArray(y)) return false;
    const kx = Object.keys(x).filter((k) => (x as Record<string, unknown>)[k] !== undefined).sort();
    const ky = Object.keys(y).filter((k) => (y as Record<string, unknown>)[k] !== undefined).sort();
    if (kx.length !== ky.length || kx.some((k, i) => k !== ky[i])) return false;
    return kx.every((k) => same((x as Record<string, unknown>)[k], (y as Record<string, unknown>)[k]));
  };
  const maps = (name: string, x: Map<string, unknown>, y: Map<string, unknown>): void => {
    const kx = sortedKeys(x);
    const ky = sortedKeys(y);
    if (kx.join('\n') !== ky.join('\n')) out.push(`${name}: keys differ (${kx.length} against ${ky.length}; first only in one: ${kx.find((k) => !y.has(k)) ?? ky.find((k) => !x.has(k))})`);
    else for (const k of kx) if (!same(x.get(k), y.get(k))) out.push(`${name}[${k}] differs`);
  };
  if (a.seq !== b.seq) out.push(`seq ${a.seq} against ${b.seq}`);
  if (a.upMs !== b.upMs) out.push(`upMs ${a.upMs} against ${b.upMs}`);
  if (a.wallMs !== b.wallMs) out.push(`wallMs ${a.wallMs} against ${b.wallMs}`);
  maps('vessels', a.vessels, b.vessels);
  maps('removed', a.removed, b.removed);
  maps('islands', a.islands, b.islands);
  maps('parked', a.parked, b.parked);
  for (const table of new Set([...a.rows.keys(), ...b.rows.keys()])) maps(`rows.${table}`, a.rows.get(table) ?? new Map(), b.rows.get(table) ?? new Map());
  if (!same(a.outages, b.outages)) out.push('outages differ');
  return out.slice(0, 12);
}

/** An hour of a small universe on the in-process store: sessions, ships, a warp, a jump, a queue, sweeps, an outage. Its batches, and the rig that made them. */
export async function referenceRun(): Promise<{ rg: Rig; batches: Batch[] }> {
  const rules = rulesWith({ expiry: { craftRetention: 1200, debrisRetention: 120, sweepInterval: 5 }, pads: { reservationHold: 20, maxStay: 60, safingTime: 4, meanCycle: 30 } });
  const rg = await rig(rules);
  const u = rg.u;
  const tell = (): void => {
    u.drainEffects();
    u.flush();
  };
  for (const [i, account] of ['ann', 'bob', 'cat', 'dan'].entries()) {
    u.connect(account);
    ship(rg, `ship-${account}`, account, circular(rg.mu, 7_000_000 + 400_000 * i, 0.4, 0.2 * i));
    tell();
  }
  fly(rg, 'ann', 'ship-ann');
  tell();
  u.timeRequest('ann', u.liveTick(), { kind: 'setRate', warpIndex: 3 });
  tell();
  // A pad crowd: every heavy pad of a site taken, and four heavy requests that wait behind them.
  const crowd = heavyCrowd(rg, 'eve');
  tell();
  for (const [i, account] of ['fay', 'gus', 'hal', 'ida'].entries()) {
    heavyRequest(rg, account, crowd, i + 1);
    tell();
  }
  for (let s = 0; s < 240; s++) {
    rg.wait(1);
    if (s % 5 === 0) u.sweepIfDue();
    if (s === 60) u.socketLost('bob');
    if (s === 90) u.timeRequest('ann', u.liveTick(), { kind: 'hold', on: true });
    if (s === 120) {
      rg.time.down(40_000);
      u.noteOutage(rg.time.wallMs() - 40_000, rg.time.wallMs());
    }
    if (s === 150) u.leave('cat');
    tell();
  }
  return { rg, batches: rg.storage.batches.slice() };
}

/** The suite, for the store `make` makes (a new, empty one at every call). */
export function storageContract(name: string, make: () => StoreUnderTest | Promise<StoreUnderTest>): void {
  describe(`the storage contract: ${name}`, () => {
    const settled = async (s: StoreUnderTest): Promise<void> => {
      if (s.settle) await s.settle();
    };

    it('nothing was written: reads null', async () => {
      const s = await make();
      expect(await s.storage.read()).toBeNull();
      expect(s.storage.durableSeq).toBe(0);
      await s.dispose?.();
    });

    it('after every batch of a seeded hour: what is read is what the reference rules make of the batches, and the directory restored from it is the directory restored from the reference', async () => {
      const { rg, batches } = await referenceRun();
      expect(batches.length).toBeGreaterThan(50);
      const s = await make();
      const reference = emptyStored();
      let compared = 0;
      for (const [i, batch] of batches.entries()) {
        s.storage.write(batch);
        applyBatch(reference, batch);
        // (Every third batch and the last: a read of a database costs what it costs.)
        if (i % 3 !== 0 && i !== batches.length - 1) continue;
        await settled(s);
        expect(s.storage.durableSeq).toBe(batch.seq);
        const read = await s.storage.read();
        expect(read).not.toBeNull();
        expect(storedDiff(reference, read!), `after batch ${batch.seq}`).toEqual([]);
        const deps = (): Parameters<typeof restoreUniverse>[0] => ({ defs: rg.defs, system: rg.system, rules: rg.u.rules, time: new ManualTime(batch.upMs, 0), storage: new MemoryStorage(), epochTick: 0 });
        expect(stateDiff(restoreUniverse(deps(), reference), restoreUniverse(deps(), read!)), `the directory restored after batch ${batch.seq}`).toEqual([]);
        compared++;
      }
      expect(compared).toBeGreaterThan(15);
      await s.dispose?.();
    }, 300_000);

    it('a batch that was taken and is not durable is not read; a batch the store has seen is passed over', async () => {
      const s = await make();
      const doc = (n: number): DirectoryWrite => ({ kind: 'row', table: 'meta', key: 'sweep', row: { lastSweepWallMs: n } });
      s.storage.write({ seq: 1, upMs: 10, wallMs: 1010, writes: [doc(1)] });
      await settled(s);
      s.storage.write({ seq: 2, upMs: 20, wallMs: 1020, writes: [doc(2)] });
      const before = await s.storage.read();
      // Either the second batch is durable already (a store that is at `write`), or it is not in what is read.
      if (s.storage.durableSeq < 2) expect(before!.rows.get('meta')!.get('sweep')).toEqual({ lastSweepWallMs: 1 });
      await settled(s);
      expect(s.storage.durableSeq).toBe(2);
      // The same batch again (a directory that reconnected and wrote the batch it had kept, 15.4): nothing changes.
      s.storage.write({ seq: 2, upMs: 20, wallMs: 1020, writes: [doc(99)] });
      await settled(s);
      const after = await s.storage.read();
      expect(after!.seq).toBe(2);
      expect(after!.upMs).toBe(20);
      expect(after!.wallMs).toBe(1020);
      expect(after!.rows.get('meta')!.get('sweep')).toEqual({ lastSweepWallMs: 2 });
      await s.dispose?.();
    });

    it('a row replaces, null deletes; a removed vessel takes its row, its live part, its chain and its document with it and stays removed', async () => {
      const s = await make();
      const row = (headTick: number): DirectoryWrite => ({ kind: 'vessel', row: { vesselId: 'v', kind: 'ship', status: 'passive', holder: { kind: 'directory' }, epoch: 0, headTick, state: null, radius: 1, massKg: 1, crafts: [], clockId: null, reservation: null, mergedInto: null, splitInto: null, lineageTick: null, expiryBaseWallMs: 0, expiresWallMs: null } });
      s.storage.write({ seq: 1, upMs: 1, wallMs: 1001, writes: [{ kind: 'parked', vesselId: 'v', doc: '{"at":1}' }, { kind: 'parked', vesselId: 'nobody', doc: '{}' }, row(1), { kind: 'row', table: 'mirror', key: 'v', row: { headTick: 5 } }, { kind: 'row', table: 'chain', key: 'v', row: { headTick: 1 } }] });
      await settled(s);
      let read = (await s.storage.read())!;
      expect(read.vessels.get('v')!.headTick).toBe(1);
      expect(read.rows.get('mirror')!.get('v')).toEqual({ headTick: 5 });
      expect([...read.parked], 'a document is that of a row, and written before or after it').toEqual([['v', '{"at":1}']]);
      // A row written after the live part: the store drops the live part (the row holds it).
      s.storage.write({ seq: 2, upMs: 2, wallMs: 1002, writes: [row(9), { kind: 'row', table: 'pad', key: 'p', row: { withdrawn: true } }] });
      await settled(s);
      read = (await s.storage.read())!;
      expect(read.vessels.get('v')!.headTick).toBe(9);
      expect(read.parked.get('v'), 'a row that is written again keeps its document').toBe('{"at":1}');
      expect(read.rows.get('mirror')!.has('v')).toBe(false);
      s.storage.write({ seq: 3, upMs: 3, wallMs: 1003, writes: [{ kind: 'removed', vesselId: 'v', reason: 'expired', wallMs: 77 }, { kind: 'row', table: 'pad', key: 'p', row: null }] });
      await settled(s);
      read = (await s.storage.read())!;
      expect(read.vessels.has('v')).toBe(false);
      expect(read.rows.get('chain')!.has('v')).toBe(false);
      expect(read.parked.has('v')).toBe(false);
      expect(read.rows.get('pad')!.has('p')).toBe(false);
      expect(read.removed.get('v')).toEqual({ reason: 'expired', wallMs: 77 });
      await s.dispose?.();
    });

    it('a journal is read in order from its checkpoint on; a checkpoint drops the rows before it; closing the island drops both', async () => {
      const s = await make();
      const rows = (from: number, to: number): DirectoryWrite[] => Array.from({ length: to - from }, (_, i) => ({ kind: 'journal', row: { islandId: 'i7', epoch: 1, kind: 'step', tick: 1000 + from + i, input: null, seq: from + i } }) as DirectoryWrite);
      const bytes = (n: number): Uint8Array => Uint8Array.from({ length: 300 }, (_, i) => (i * 7 + n) % 256);
      s.storage.write({ seq: 1, upMs: 1, wallMs: 1001, writes: [{ kind: 'checkpoint', checkpoint: { islandId: 'i7', epoch: 1, tick: 1000, journalSeq: 0, bytes: bytes(1), host: { opSeq: 0 } } }, ...rows(0, 5000)] });
      await settled(s);
      let island = (await s.storage.read())!.islands.get('i7')!;
      expect(island.journal.length).toBe(5000);
      expect(island.journal.map((r) => r.seq)).toEqual(Array.from({ length: 5000 }, (_, i) => i));
      expect([...island.checkpoint!.bytes!]).toEqual([...bytes(1)]);
      s.storage.write({ seq: 2, upMs: 2, wallMs: 1002, writes: [...rows(5000, 5010), { kind: 'checkpoint', checkpoint: { islandId: 'i7', epoch: 1, tick: 6005, journalSeq: 5005, bytes: bytes(2), host: { opSeq: 3 } } }, ...rows(5010, 5012)] });
      await settled(s);
      island = (await s.storage.read())!.islands.get('i7')!;
      expect(island.journal.map((r) => r.seq)).toEqual([5005, 5006, 5007, 5008, 5009, 5010, 5011]);
      expect(island.checkpoint!.journalSeq).toBe(5005);
      expect(island.checkpoint!.host).toEqual({ opSeq: 3 });
      expect([...island.checkpoint!.bytes!]).toEqual([...bytes(2)]);
      s.storage.write({ seq: 3, upMs: 3, wallMs: 1003, writes: [{ kind: 'checkpoint', checkpoint: { islandId: 'i7', epoch: 1, tick: 6012, journalSeq: 5012, bytes: null, host: null } }] });
      await settled(s);
      expect((await s.storage.read())!.islands.has('i7')).toBe(false);
      await s.dispose?.();
    });

    it('an island that closed and was opened again under its id holds what came after, also when both were taken before either was written', async () => {
      const step = (seq: number): DirectoryWrite => ({ kind: 'journal', row: { islandId: 'i7', epoch: 1, kind: 'step', tick: seq, input: null, seq } });
      const mark = (journalSeq: number, bytes: number[] | null): DirectoryWrite => ({ kind: 'checkpoint', checkpoint: { islandId: 'i7', epoch: 1, tick: 1, journalSeq, bytes: bytes && Uint8Array.from(bytes), host: null } });
      const s = await make();
      s.storage.write({ seq: 1, upMs: 1, wallMs: 1001, writes: [mark(0, [1]), step(0), step(1), step(2)] });
      await settled(s);
      s.storage.write({ seq: 2, upMs: 2, wallMs: 1002, writes: [step(3), mark(4, null)] });
      s.storage.write({ seq: 3, upMs: 3, wallMs: 1003, writes: [mark(0, [2]), step(0)] });
      await settled(s);
      const island = (await s.storage.read())!.islands.get('i7')!;
      expect([...island.checkpoint!.bytes!]).toEqual([2]);
      expect(island.journal.map((r) => r.seq)).toEqual([0]);
      await s.dispose?.();
    });

    it('every number is read back to the bit, the sign of a zero included; a document of 60 kB is read back whole', async () => {
      const s = await make();
      const numbers = [0, -0, 1 / 3, -1e-310, 5e-324, 1.7976931348623157e308, 2 ** 53 - 1, -(2 ** 53 - 1), 112_588_900_000.5, 0.1 + 0.2];
      const big: StoredValue = { list: Array.from({ length: 6000 }, (_, i) => `entry-${i}`), text: 'ż'.repeat(2000) };
      s.storage.write({ seq: 1, upMs: 1, wallMs: 1001, writes: [{ kind: 'row', table: 'look', key: 'i1', row: numbers }, { kind: 'row', table: 'meta', key: 'rules', row: big }] });
      await settled(s);
      const read = (await s.storage.read())!;
      const got = read.rows.get('look')!.get('i1') as number[];
      expect(got.length).toBe(numbers.length);
      for (const [i, n] of numbers.entries()) expect(Object.is(got[i], n), `number ${i}: ${n} read as ${got[i]}`).toBe(true);
      expect(read.rows.get('meta')!.get('rules')).toEqual(big);
      await s.dispose?.();
    });
  });
}

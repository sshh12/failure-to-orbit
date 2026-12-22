/**
 * The store over Postgres against the storage contract (tests/universe/storage-contract.ts: the same batches,
 * the same `StoredUniverse`, the directory restored from it), and what the contract cannot ask of a store in
 * memory: the lease's fence on every write transaction, the kept batch after a fault, the partitions, the
 * marker of the dump job, the start check and the encoding.
 *
 * Runs on the host stack's embedded Postgres 18, each case in a lobby schema of its own.
 */
import pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import type { DirectoryWrite } from '@/core/contracts/universe';
import { Lease } from '../../../server/db/lease';
import { Db } from '../../../server/db/pool';
import { openSchema, SCHEMA_VERSION } from '../../../server/db/schema';
import { LeaseLost, periodOf, PgStore } from '../../../server/db/store';
import { storageContract } from '../../universe/storage-contract';
import { scratchLobby, sleep, stackState } from './stack';

const lobbies: { dispose: () => Promise<void> }[] = [];
// A case's lobbies go with the case: each holds up to four connections, and the cluster has 40 for everybody
// (the suite ran out of them, "too many clients already", the day it had a thirteenth case beside a game process).
afterEach(async () => {
  for (const l of lobbies.splice(0)) await l.dispose();
});

async function makeStore(tag: string, intervalMs = 5): Promise<{ lobby: Awaited<ReturnType<typeof scratchLobby>>; store: PgStore; faults: Error[]; wall: { ms: number } }> {
  const lobby = await scratchLobby(tag);
  lobbies.push(lobby);
  const faults: Error[] = [];
  const wall = { ms: Date.now() };
  const store = new PgStore({ db: lobby.db, leaseName: 'directory', token: () => lobby.lease.token, intervalMs, codec: () => ({ vessel: 4, island: 1, defsHash: 'test' }), wallMs: () => wall.ms, onFault: (e) => faults.push(e) });
  await store.open();
  return { lobby, store, faults, wall };
}

storageContract('PgStore on the embedded Postgres', async () => {
  const { store } = await makeStore('contract');
  return { storage: store, settle: () => store.flushNow() };
});

const doc = (n: number): DirectoryWrite => ({ kind: 'row', table: 'meta', key: 'sweep', row: { lastSweepWallMs: n } });

describe('the store over Postgres: what the contract does not ask', () => {
  it('the sign of a zero, every float and a name outside Windows-1252 read back to the bit', async () => {
    const { store } = await makeStore('bits');
    const values = [-0, 0, 5e-324, 1.7976931348623157e308, 0.1 + 0.2, -123456789.12345679, 2 ** 53 - 1];
    store.write({ seq: 1, upMs: 0.1 + 0.2, wallMs: 1e12 + 0.5, writes: [{ kind: 'row', table: 'meta', key: 'bits', row: { values, name: 'Союз-7 火星 🚀' } }] });
    await store.flushNow();
    const read = (await store.read())!;
    const got = read.rows.get('meta')!.get('bits') as { values: number[]; name: string };
    expect(got.values.map((v) => Object.is(v, -0))).toEqual(values.map((v) => Object.is(v, -0)));
    expect(got.values).toEqual(values);
    expect(got.name).toBe('Союз-7 火星 🚀');
    expect(read.upMs).toBe(0.1 + 0.2);
    expect(read.wallMs).toBe(1e12 + 0.5);
  });

  it('the pilots\' last input numbers travel beside their batch and are written in its transaction: the newest of an account stands, with its session; a failed transaction keeps them with its batches', async () => {
    const { lobby, store, faults } = await makeStore('inputs', 60_000);
    expect(await store.readSessionInputs()).toEqual([]);
    store.write({ seq: 1, upMs: 1, wallMs: 1001, writes: [doc(1)] }, [{ accountId: 'acc-b', session: 's-b', seq: 7 }]);
    store.write({ seq: 2, upMs: 2, wallMs: 1002, writes: [doc(2)] }, [{ accountId: 'acc-a', session: 's-a1', seq: 40 }, { accountId: 'acc-b', session: 's-b', seq: 9 }]);
    store.write({ seq: 3, upMs: 3, wallMs: 1003, writes: [] });
    await store.flushNow();
    expect(store.stats.transactions).toBe(1);
    expect(await store.readSessionInputs()).toEqual([{ accountId: 'acc-a', session: 's-a1', seq: 40 }, { accountId: 'acc-b', session: 's-b', seq: 9 }]);
    // Another session of an account numbers from its own start: the row is the newer session's.
    store.write({ seq: 4, upMs: 4, wallMs: 1004, writes: [doc(4)] }, [{ accountId: 'acc-a', session: 's-a2', seq: 3 }]);
    await store.flushNow();
    expect((await store.readSessionInputs())[0]).toEqual({ accountId: 'acc-a', session: 's-a2', seq: 3 });
    // A transaction that fails writes neither the batch nor its numbers; resumed, both are written once.
    await lobby.db.use('spare', async (c) => {
      await c.query('alter table session_input rename to session_input_away');
    });
    store.write({ seq: 5, upMs: 5, wallMs: 1005, writes: [doc(5)] }, [{ accountId: 'acc-b', session: 's-b', seq: 12 }]);
    await store.flushNow();
    expect(faults.length).toBe(1);
    expect(store.durableSeq).toBe(4);
    await lobby.db.use('spare', async (c) => {
      await c.query('alter table session_input_away rename to session_input');
    });
    store.resume();
    await store.flushNow();
    expect(store.durableSeq).toBe(5);
    expect(await store.readSessionInputs()).toEqual([{ accountId: 'acc-a', session: 's-a2', seq: 3 }, { accountId: 'acc-b', session: 's-b', seq: 12 }]);
  });

  it('several batches inside one interval are one transaction; a heartbeat does not move the dump marker, a document does', async () => {
    const { lobby, store } = await makeStore('merge', 60_000);
    const changeSeq = async (): Promise<number> => lobby.db.use('reader', async (c) => Number((await c.query<{ value: string }>(`select value from meta where key = 'change_seq'`)).rows[0]!.value));
    for (let seq = 1; seq <= 40; seq++) store.write({ seq, upMs: seq, wallMs: 1000 + seq, writes: [doc(seq)] });
    await store.flushNow();
    expect(store.stats.transactions).toBe(1);
    expect(store.stats.batches).toBe(40);
    expect(store.durableSeq).toBe(40);
    expect((await store.read())!.rows.get('meta')!.get('sweep')).toEqual({ lastSweepWallMs: 40 });
    const before = await changeSeq();
    expect(before).toBe(1);
    // A heartbeat: a batch with nothing in it (the up-time of an idle universe).
    store.write({ seq: 41, upMs: 41, wallMs: 1041, writes: [] });
    await store.flushNow();
    expect(await changeSeq()).toBe(before);
    expect((await store.read())!.upMs).toBe(41);
    store.write({ seq: 42, upMs: 42, wallMs: 1042, writes: [doc(42)] });
    await store.flushNow();
    expect(await changeSeq()).toBe(before + 1);
  });

  it('THE INTERVAL IS A BATCH\'S AGE WHEN IT IS DURABLE (the kill row\'s 250 ms): batches handed over at every control tick for six seconds, with every commit slowed to 40 ms, are each durable inside the interval; the writer begins early by its margin and the commit it measures', async () => {
    // (Until builder 8 the timer was armed for a whole interval when a transaction ended: a batch handed over as a
    // commit began waited for that commit, the interval and its own commit. With commits of 40 ms that is 330 ms.)
    const INTERVAL = 250;
    const { lobby, store } = await makeStore('interval', INTERVAL);
    const slow = new PgStore({ db: lobby.db, leaseName: 'directory', token: () => lobby.lease.token, intervalMs: INTERVAL, marginMs: 50, codec: () => ({ vessel: 4, island: 1, defsHash: 'test' }), wallMs: () => Date.now() });
    await slow.open();
    expect(store.durableSeq).toBe(0);
    // Every writer transaction of this lobby takes 40 ms more: a trigger on the head it moves.
    await lobby.db.use('spare', async (c) => {
      await c.query(`create function ${lobby.schema}.slow_head() returns trigger language plpgsql as $$ begin perform pg_sleep(0.04); return new; end $$`);
      await c.query(`create trigger slow_head before update on ${lobby.schema}.store_head for each row execute function ${lobby.schema}.slow_head()`);
    });
    const t0 = performance.now();
    let seq = 0;
    while (performance.now() - t0 < 6000) {
      seq++;
      slow.write({ seq, upMs: seq, wallMs: Date.now(), writes: [doc(seq)] });
      await sleep(33);
    }
    await slow.flushNow();
    const lag = slow.stats.lagMs.slice().sort((a, b) => a - b);
    const commit = slow.stats.commitMs.slice().sort((a, b) => a - b);
    const line = { transactions: slow.stats.transactions, batches: slow.stats.batches, commitMedianMs: Math.round(commit[Math.floor(commit.length / 2)]!), lagMedianMs: Math.round(lag[Math.floor(lag.length / 2)]!), lagP99Ms: Math.round(lag[Math.min(lag.length - 1, Math.floor(lag.length * 0.99))]!), lagMax: slow.stats.lagMax, reserveMs: Math.round(slow.reserveMs()) };
    console.log(`the writer's interval: ${JSON.stringify(line)}`);
    expect(commit[Math.floor(commit.length / 2)]!).toBeGreaterThanOrEqual(40);
    expect(slow.durableSeq).toBe(seq);
    // The writer keeps its margin and the commit it measures: about 90 ms of the 250.
    expect(slow.reserveMs()).toBeGreaterThanOrEqual(85);
    expect(slow.reserveMs()).toBeLessThanOrEqual(125);
    // EVERY transaction's oldest batch was durable inside the interval, but for a timer's grain: the first
    // transactions, before a commit was measured, have the margin alone to cover theirs (50 ms against the 40 of
    // the trigger and the first transaction's own work: the run of 14:28Z had 250.98 ms once, the first); from
    // then on the measured commit is in the reserve, and the median stands 40 ms and more inside.
    expect(slow.stats.lagMax!.ms, `the oldest batch of a transaction when it was durable (${JSON.stringify(slow.stats.lagMax)})`).toBeLessThanOrEqual(INTERVAL + 16);
    expect(lag[Math.floor(lag.length / 2)]!).toBeLessThanOrEqual(INTERVAL - 30);
    // (Before the cure the same load gave a batch that waited for a commit, the interval and its own commit: 330 ms.)
    expect(lag[Math.min(lag.length - 1, Math.floor(lag.length * 0.9))]!).toBeLessThanOrEqual(INTERVAL);
  }, 30_000);

  it('a second directory stays in standby while the first holds the lock; once the token moves the old writer writes nothing and keeps its batch', async () => {
    const { lobby, store, faults } = await makeStore('fence');
    store.write({ seq: 1, upMs: 1, wallMs: 1001, writes: [doc(1)] });
    await store.flushNow();
    // The second directory process: its own connections on the same lobby.
    const db2 = new Db({ url: lobby.url, schema: lobby.schema, appName: 'test-second' });
    const lease2 = new Lease({ db: db2, name: 'directory', holder: 'second', onLost: () => undefined });
    try {
      expect(await lease2.tryLock()).toBe(false);
      // The first one's lease session dies (its process is gone, or Postgres dropped it): the lock is free.
      await lobby.db.drop('lease');
      expect(await lease2.tryLock()).toBe(true);
      const got = await lease2.takeToken();
      expect(got).toMatchObject({ held: true, token: 2n, previous: 1n });
      // The old writer still believes it holds token 1: its transaction reads the row and stops.
      store.write({ seq: 2, upMs: 2, wallMs: 1002, writes: [doc(2)] });
      await store.flushNow();
      expect(faults.length).toBe(1);
      expect(faults[0]).toBeInstanceOf(LeaseLost);
      expect(store.durableSeq).toBe(1);
      expect(store.stats.paused).toBe(true);
      expect(store.stats.waiting).toBe(1);
      // The new holder writes; nothing of the old one's batch is there, and no row was written twice.
      const store2 = new PgStore({ db: db2, leaseName: 'directory', token: () => lease2.token, intervalMs: 5, codec: () => ({ vessel: 4, island: 1, defsHash: 'test' }), wallMs: () => Date.now() });
      expect(await store2.open()).toBe(1);
      expect((await store2.read())!.rows.get('meta')!.get('sweep')).toEqual({ lastSweepWallMs: 1 });
      store2.write({ seq: 2, upMs: 5, wallMs: 1005, writes: [doc(200)] });
      await store2.flushNow();
      expect((await store2.read())!.rows.get('meta')!.get('sweep')).toEqual({ lastSweepWallMs: 200 });
      // A process that held token 1 and lost its session may not take the lease back as if nothing had happened.
      expect(await lobby.lease.takeToken(1n)).toEqual({ held: false, reason: 'superseded' });
    } finally {
      await db2.close();
    }
  });

  it('a transaction that fails writes nothing and its batches are written once when the store is resumed', async () => {
    const { lobby, store, faults } = await makeStore('kept');
    store.write({ seq: 1, upMs: 1, wallMs: 1001, writes: [doc(1)] });
    await store.flushNow();
    // The database fails the transaction half way (the journal's table is not there when its statement comes, after the documents were written).
    await lobby.db.use('spare', async (c) => {
      await c.query('alter table island_jrnl rename to island_jrnl_away');
    });
    store.write({ seq: 2, upMs: 2, wallMs: 1002, writes: [doc(2), { kind: 'journal', row: { islandId: 'i1', epoch: 1, kind: 'step', tick: 9, input: null, seq: 0 } }] });
    store.write({ seq: 3, upMs: 3, wallMs: 1003, writes: [doc(3)] });
    await store.flushNow();
    expect(faults.length).toBe(1);
    expect(store.durableSeq).toBe(1);
    await lobby.db.use('spare', async (c) => {
      await c.query('alter table island_jrnl_away rename to island_jrnl');
    });
    // All or nothing: the document of batch 2 was written before the statement that failed, and is not there.
    const half = (await store.read())!;
    expect(half.seq).toBe(1);
    expect(half.rows.get('meta')!.get('sweep')).toEqual({ lastSweepWallMs: 1 });
    store.write({ seq: 4, upMs: 4, wallMs: 1004, writes: [doc(4)] });
    store.resume();
    await store.flushNow();
    expect(store.durableSeq).toBe(4);
    const read = (await store.read())!;
    expect(read.rows.get('meta')!.get('sweep')).toEqual({ lastSweepWallMs: 4 });
    expect(read.islands.get('i1')!.journal.length).toBe(1);
  });

  it('partitions are made with the first row of a period and dropped by the retention rule, never while an open island needs them', async () => {
    const { lobby, store, wall } = await makeStore('parts');
    const t0 = Date.UTC(2031, 0, 1, 10, 2, 0);
    wall.ms = t0;
    const partitions = async (): Promise<string[]> =>
      lobby.db.use('reader', async (c) => (await c.query<{ relname: string }>(`select k.relname from pg_inherits i join pg_class k on k.oid = i.inhrelid join pg_class p on p.oid = i.inhparent where k.relkind = 'r' and p.relnamespace = (select oid from pg_namespace where nspname = current_schema()) order by 1`)).rows.map((r) => r.relname));
    const ckpt = (islandId: string, journalSeq: number, bytes: Uint8Array | null): DirectoryWrite => ({ kind: 'checkpoint', checkpoint: { islandId, epoch: 1, tick: 1, journalSeq, bytes, host: null } });
    const step = (islandId: string, seq: number): DirectoryWrite => ({ kind: 'journal', row: { islandId, epoch: 1, kind: 'step', tick: seq, input: null, seq } });
    expect(await partitions()).toEqual([]);
    // Two islands open at 10:02; `rest` never writes again (it coasts), `busy` checkpoints at 13:31 and 13:37.
    store.write({ seq: 1, upMs: 1, wallMs: t0, writes: [ckpt('rest', 0, new Uint8Array([1])), step('rest', 0), ckpt('busy', 0, new Uint8Array([2])), step('busy', 0)] });
    await store.flushNow();
    wall.ms = Date.UTC(2031, 0, 1, 13, 31, 0);
    store.write({ seq: 2, upMs: 2, wallMs: wall.ms, writes: [step('busy', 1), ckpt('busy', 2, new Uint8Array([3]))] });
    await store.flushNow();
    wall.ms = Date.UTC(2031, 0, 1, 13, 37, 0);
    store.write({ seq: 3, upMs: 3, wallMs: wall.ms, writes: [step('busy', 2), ckpt('busy', 3, new Uint8Array([4]))] });
    await store.flushNow();
    expect(await partitions()).toEqual(['island_ckpt_203101011000', 'island_ckpt_203101011330', 'island_ckpt_203101011335', 'island_jrnl_2031010110', 'island_jrnl_2031010113']);
    // (Made by the writer on its own path: nobody made them ahead in this case.)
    expect(store.retention.madeOnWriter).toBe(5);
    // 14:00: `rest` is still open and its only checkpoint is in the 10:00 partitions: nothing may go.
    wall.ms = Date.UTC(2031, 0, 1, 14, 0, 0);
    expect(await store.dropExpired()).toEqual([]);
    expect((await store.read())!.islands.get('rest')!.journal.length).toBe(1);
    // 16:00, `rest` STILL OPEN AND COASTING: the 13:00 journal holds only rows of `busy` before its newest checkpoint, which
    // nobody needs - it goes (review 2's finding 9: by the oldest open island's checkpoint it was pinned); the 10:00 journal,
    // where `rest`'s tail is, stays, and so do the checkpoints from `rest`'s on.
    wall.ms = Date.UTC(2031, 0, 1, 16, 0, 0);
    expect(await store.dropExpired()).toEqual(['island_jrnl_2031010113']);
    expect((await store.read())!.islands.get('rest')!.journal.length).toBe(1);
    expect((await store.read())!.islands.get('busy')!.journal).toEqual([]);
    // `rest` closes; three hours later the 10:00 partitions hold nothing an open island needs.
    store.write({ seq: 4, upMs: 4, wallMs: wall.ms, writes: [ckpt('rest', 1, null)] });
    await store.flushNow();
    wall.ms = Date.UTC(2031, 0, 1, 17, 0, 0);
    expect((await store.dropExpired()).sort()).toEqual(['island_ckpt_203101011000', 'island_jrnl_2031010110']);
    const read = (await store.read())!;
    expect(read.islands.has('rest')).toBe(false);
    expect(read.islands.get('busy')!.checkpoint!.journalSeq).toBe(3);
    expect(periodOf(Date.UTC(2031, 0, 1, 13, 37, 0), 5).suffix).toBe('203101011335');
  });

  it('THE RETENTION RULE NEVER HOLDS THE WRITER UP (review 1, finding 2): while a reader holds its lock on a partition (what a dump holds for as long as it runs) the drop is given up within its lock timeout, a batch handed over meanwhile is durable at once, and the next sweep drops the partition', async () => {
    const { lobby, store, wall, faults } = await makeStore('retn');
    wall.ms = Date.UTC(2031, 0, 1, 10, 0, 0);
    // A day of the event log that the retention rule lets go of forty days later.
    store.write({ seq: 1, upMs: 1, wallMs: wall.ms, writes: [{ kind: 'outage', fromWallMs: 1, toWallMs: 2 }] });
    await store.flushNow();
    wall.ms += 40 * 86_400_000;
    store.write({ seq: 2, upMs: 2, wallMs: wall.ms, writes: [{ kind: 'outage', fromWallMs: 3, toWallMs: 4 }] });
    await store.flushNow();
    expect(store.durableSeq).toBe(2);
    // What pg_dump holds on every table it dumps: ACCESS SHARE, here for four seconds.
    const dump = new pg.Client({ connectionString: stackState().postgres.url });
    await dump.connect();
    try {
      await dump.query('begin');
      await dump.query(`lock table ${lobby.schema}.event_log_20310101 in access share mode`);
      const t0 = performance.now();
      const drop = store.dropExpired();
      // A batch handed over while the drop asks for its lock: it is durable long before the reader lets go.
      await new Promise((r) => setTimeout(r, 50));
      store.write({ seq: 3, upMs: 3, wallMs: wall.ms, writes: [{ kind: 'outage', fromWallMs: 5, toWallMs: 6 }] });
      await store.flushNow();
      const batchMs = performance.now() - t0;
      expect(store.durableSeq).toBe(3);
      // (The reviewer's case before the cure: 4,009 ms, 5 ms after the reader let go.)
      expect(batchMs, 'ms from the drop\'s start to the batch durable').toBeLessThan(1500);
      // The drop came back WITHOUT the partition, within its lock timeout, and said so; nothing faulted.
      expect(await drop).toEqual([]);
      expect(performance.now() - t0).toBeLessThan(1500);
      expect(store.retention).toMatchObject({ dropped: 0, passedOver: 1, lastPassedOver: 'event_log_20310101' });
      expect(faults).toEqual([]);
      expect(store.stats.paused).toBe(false);
      await dump.query('rollback');
    } finally {
      await dump.end().catch(() => undefined);
    }
    // THE NEXT SWEEP, the reader gone: the partition is dropped.
    expect(await store.dropExpired()).toEqual(['event_log_20310101']);
    expect(store.retention).toMatchObject({ dropped: 1, passedOver: 1 });
  });

  it('THE PARTITIONS ARE MADE AHEAD, OUTSIDE THE BATCH\'s PATH (review 2 of server-persistence, finding 10): while a reader holds ACCESS SHARE on the journal and the checkpoints (what pg_dump holds for as long as it runs) the next half hour\'s partitions are made all the same (attached, never created under the parent\'s exclusive lock), and THE FIRST BATCH INTO A NEW PERIOD IS DURABLE AT ONCE; the twin, a store nobody made them ahead for: that batch waits for the reader, as the reviewer measured', async () => {
    const ckpt = (islandId: string, journalSeq: number): DirectoryWrite => ({ kind: 'checkpoint', checkpoint: { islandId, epoch: 1, tick: journalSeq, journalSeq, bytes: new Uint8Array([journalSeq + 1]), host: null } });
    const step = (islandId: string, seq: number): DirectoryWrite => ({ kind: 'journal', row: { islandId, epoch: 1, kind: 'step', tick: seq, input: null, seq } });
    const seen: Record<string, { durableInMs: number | null; made: string[]; retention: unknown }> = {};
    for (const ahead of [true, false]) {
      const { lobby, store, wall, faults } = await makeStore(ahead ? 'ahead' : 'noahead');
      // A batch at 10:59 in the 10:00 hour (its partitions made by the writer: nobody made them ahead yet).
      wall.ms = Date.UTC(2031, 0, 1, 10, 59, 0);
      store.write({ seq: 1, upMs: 1, wallMs: wall.ms, writes: [ckpt('i', 0), step('i', 0)] });
      await store.flushNow();
      const dump = new pg.Client({ connectionString: stackState().postgres.url });
      await dump.connect();
      try {
        await dump.query('begin');
        await dump.query(`lock table ${lobby.schema}.island_jrnl, ${lobby.schema}.island_ckpt in access share mode`);
        // UNDER THE READER's LOCK: the partitions of the next half hour (the game role makes them at its start and once a minute).
        const made = ahead ? await store.makeAhead() : [];
        // 11:00:01, A NEW PERIOD of the journal and of the checkpoints.
        wall.ms = Date.UTC(2031, 0, 1, 11, 0, 1);
        const t0 = performance.now();
        store.write({ seq: 2, upMs: 2, wallMs: wall.ms, writes: [step('i', 1), ckpt('i', 1)] });
        const flushed = store.flushNow().then(() => performance.now() - t0);
        const durableInMs = await Promise.race([flushed, sleep(1500).then(() => null)]);
        seen[ahead ? 'ahead' : 'twin'] = { durableInMs, made, retention: { ...store.retention } };
        await dump.query('rollback');
        await flushed;
        expect(store.durableSeq).toBe(2);
        expect(faults).toEqual([]);
      } finally {
        await dump.end().catch(() => undefined);
      }
    }
    console.log(`finding 10: ${JSON.stringify(seen)}`);
    // MADE AHEAD: under the reader's lock, every period of the next half hour (journal 11:00; checkpoints 11:00 to 11:25; the day's event log).
    expect(seen['ahead']!.made).toEqual(expect.arrayContaining(['island_jrnl_2031010111', 'island_ckpt_203101011100', 'island_ckpt_203101011125', 'event_log_20310101']));
    expect(seen['ahead']!.durableInMs, 'the first batch of the new period, partitions made ahead').not.toBeNull();
    expect(seen['ahead']!.durableInMs!).toBeLessThan(500);
    // (The writer made the 10:00 hour's two itself - the first batch, before anybody made them ahead - and none after.)
    expect(seen['ahead']!.retention).toMatchObject({ madeOnWriter: 2, aheadPassedOver: 0 });
    // THE TWIN: the same batch on the writer's own path waits for the reader (the finding as it stood).
    expect(seen['twin']!.durableInMs, 'the twin: the batch waits behind the reader').toBeNull();
  });

  it('a row set aside is kept with the batch that removes its ship, and read back whole', async () => {
    const lobby = await scratchLobby('aside');
    lobbies.push(lobby);
    const store = new PgStore({ db: lobby.db, leaseName: 'directory', token: () => lobby.lease.token, intervalMs: 5, codec: () => ({ vessel: 6, island: 8, defsHash: 'lib-a' }), build: 'build-a', wallMs: () => Date.UTC(2031, 0, 1) });
    await store.open();
    store.write({ seq: 1, upMs: 1, wallMs: 1, writes: [{ kind: 'dyn', vesselId: 'v', bytes: new Uint8Array([1, 2, 3]) }] });
    await store.flushNow();
    store.setAside({ table: 'vessel_dyn', key: 'v', error: 'cut short', vessels: ['v'], data: new Uint8Array([9, 8, 7]) });
    store.write({ seq: 2, upMs: 2, wallMs: 2, writes: [{ kind: 'dyn', vesselId: 'v', bytes: null }] });
    await store.flushNow();
    expect((await store.read())!.dyn.size).toBe(0);
    expect(await store.keptAside()).toBe(1);
    const row = await lobby.db.use('reader', async (c) => (await c.query<{ error: string; vessels: string[]; build: string; enc: number; data: Buffer }>('select error, vessels, build, enc, data from set_aside')).rows[0]!);
    expect(row).toMatchObject({ error: 'cut short', vessels: ['v'], build: 'build-a', enc: 0 });
    expect([...row.data]).toEqual([9, 8, 7]);
  });

  it('A JOURNAL TAIL OF ANOTHER BUILD IS NAMED (review 2 of server-persistence, finding 12; request -23 part 1): every chunk carries the build that wrote it; the tail after an island\'s newest checkpoint written by build A is another\'s to build B, with its rows, ticks and journal numbers, and nothing to A; a checkpoint that covers it ends it; what the checkpoints and the vessels were written under is read back', async () => {
    const lobby = await scratchLobby('tail');
    lobbies.push(lobby);
    const wall = { ms: Date.UTC(2031, 0, 1, 10, 0, 0) };
    const a = new PgStore({ db: lobby.db, leaseName: 'directory', token: () => lobby.lease.token, intervalMs: 5, codec: () => ({ vessel: 6, island: 8, defsHash: 'lib-a' }), build: 'build-a', wallMs: () => wall.ms });
    await a.open();
    const ckpt = (islandId: string, journalSeq: number): DirectoryWrite => ({ kind: 'checkpoint', checkpoint: { islandId, epoch: 1, tick: 100 + journalSeq, journalSeq, bytes: new Uint8Array([journalSeq + 1]), host: null } });
    const step = (islandId: string, seq: number): DirectoryWrite => ({ kind: 'journal', row: { islandId, epoch: 1, kind: 'step', tick: 100 + seq, input: null, seq } });
    // Island i: a checkpoint at journal 0, then a tail of rows 0 to 4 (ticks 100 to 104); island j: a checkpoint and no tail past it.
    a.write({ seq: 1, upMs: 1, wallMs: wall.ms, writes: [ckpt('i', 0), ckpt('j', 3), step('j', 0), step('j', 1), step('j', 2)] });
    await a.flushNow();
    for (let s = 0; s < 5; s++) a.write({ seq: 2 + s, upMs: 2 + s, wallMs: wall.ms, writes: [step('i', s)] });
    await a.flushNow();
    expect(await a.foreignTails('build-a')).toEqual([]);
    const toB = await a.foreignTails('build-b');
    expect(toB).toEqual([{ islandId: 'i', builds: ['build-a'], rows: 5, seqFrom: 0, seqTo: 4, tickFrom: 100, tickTo: 104 }]);
    // What the blobs were written under, read back.
    expect(await a.writtenUnder()).toEqual({ checkpoints: [{ codec: 8, defsHash: 'lib-a', count: 2 }], dyn: [] });
    // A checkpoint that covers the tail (a drain's): no tail is anybody's.
    a.write({ seq: 7, upMs: 7, wallMs: wall.ms, writes: [ckpt('i', 5)] });
    await a.flushNow();
    expect(await a.foreignTails('build-b')).toEqual([]);
  });

  it('THE SPARE CONNECTION IS BOUNDED (review 2 of server-persistence, finding 11): a statement past its timeout ends with 57014 within the timeout and the connection serves the next; a user that would find the queue\'s bound waiting is refused AT ONCE (`DbBusy`) while the ones inside it are served in turn', async () => {
    const lobby = await scratchLobby('spare');
    lobbies.push(lobby);
    const db = new Db({ url: stackState().postgres.url, schema: lobby.schema, appName: 'finding11', statementTimeoutMs: { spare: 300 } });
    try {
      // THE TIMEOUT: a statement that would wait 5 s (a lock on the lease's row, in the reviewer's words) ends at 300 ms.
      const t0 = performance.now();
      const slow = await db.use('spare', (c) => c.query('select pg_sleep(5)')).then(
        () => 'returned',
        (e: { code?: string }) => e.code ?? 'error',
      );
      const slowMs = performance.now() - t0;
      expect(slow).toBe('57014');
      expect(slowMs).toBeLessThan(2000);
      expect((await db.use('spare', (c) => c.query<{ one: number }>('select 1 as one'))).rows[0]!.one).toBe(1);
      // THE QUEUE's BOUND: one user in its turn (200 ms), two more waiting; with a bound of 3 the fourth is refused at once.
      const order: string[] = [];
      const users = [0, 1, 2].map((k) => db.use('spare', async (c) => (await c.query('select pg_sleep(0.2)'), order.push(`user ${k}`)), { queueMax: 3 }));
      await sleep(20);
      expect(db.waiting('spare')).toBe(3);
      const t1 = performance.now();
      const refused = await db.use('spare', async () => 'served', { queueMax: 3 }).then(
        (x) => x,
        (e: Error) => e.name,
      );
      expect(refused).toBe('DbBusy');
      expect(performance.now() - t1).toBeLessThan(50);
      await Promise.all(users);
      expect(order).toEqual(['user 0', 'user 1', 'user 2']);
      expect(db.waiting('spare')).toBe(0);
      // (A user without a bound waits its turn as before.)
      expect(await db.use('spare', async () => 'served')).toBe('served');
    } finally {
      await db.close();
    }
  });

  it('a lobby is opened again as it is; one of another schema version is refused, and its accounts are still there', async () => {
    const { lobby } = await makeStore('schema');
    await lobby.db.use('writer', async (c) => {
      expect(await openSchema(c, lobby.schema)).toEqual({ schema: lobby.schema, version: SCHEMA_VERSION, created: false });
      await c.query(`insert into account (id, callsign) values (gen_random_uuid(), 'Ann')`);
      await c.query('update schema_version set version = $1', [SCHEMA_VERSION - 1]);
      await expect(openSchema(c, lobby.schema)).rejects.toThrow(new RegExp(`is of schema version ${SCHEMA_VERSION - 1} and this build reads version ${SCHEMA_VERSION} only: wipe it`));
      expect((await c.query('select callsign from account')).rows).toEqual([{ callsign: 'Ann' }]);
    });
  });

  it('the start check: this cluster is UTF8 with the built-in locale provider, and a database of another encoding is refused', async () => {
    const { startCheck } = await import('../../../server/db/schema');
    const url = stackState().postgres.url;
    const c = new pg.Client({ connectionString: url });
    await c.connect();
    const name = `t_latin_${process.pid}`;
    try {
      expect(await startCheck(c)).toMatchObject({ serverEncoding: 'UTF8', localeProvider: 'builtin' });
      await c.query(`drop database if exists ${name}`);
      await c.query(`create database ${name} template template0 encoding 'WIN1252' locale_provider libc locale 'C'`);
      const other = new pg.Client({ connectionString: url.replace(/\/[^/]+$/, `/${name}`) });
      await other.connect();
      try {
        await expect(startCheck(other)).rejects.toThrow(/WIN1252.*needs UTF8 and the built-in provider/);
      } finally {
        await other.end();
      }
    } finally {
      await c.query(`drop database if exists ${name}`);
      await c.end();
    }
  });
});

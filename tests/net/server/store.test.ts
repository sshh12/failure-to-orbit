/**
 * The store over Postgres against the storage contract (tests/universe/storage-contract.ts: the same batches,
 * the same `StoredUniverse`, the directory restored from it), and what the contract cannot ask of a store in
 * memory: the lease's fence on every write transaction, the kept batch after a fault, what the tables keep, the
 * marker of the dump job, the start check and the encoding.
 *
 * Runs on the host stack's embedded Postgres 18, each case in a lobby schema of its own.
 */
import pg from 'pg';
import { afterEach, describe, expect, it } from 'vitest';
import type { DirectoryWrite } from '@/core/contracts/universe';
import { Lease } from '../../../server/db/lease';
import { Db } from '../../../server/db/pool';
import { openSchema, TABLES_VERSION } from '../../../server/db/schema';
import { LeaseLost, PgStore } from '../../../server/db/store';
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
  const store = new PgStore({ db: lobby.db, leaseName: 'directory', token: () => lobby.lease.token, intervalMs, wallMs: () => wall.ms, onFault: (e) => faults.push(e) });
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
    const slow = new PgStore({ db: lobby.db, leaseName: 'directory', token: () => lobby.lease.token, intervalMs: INTERVAL, marginMs: 50, wallMs: () => Date.now() });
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
      const store2 = new PgStore({ db: db2, leaseName: 'directory', token: () => lease2.token, intervalMs: 5, wallMs: () => Date.now() });
      expect(await store2.open()).toBe(1);
      expect((await store2.read())!.rows.get('meta')!.get('sweep')).toEqual({ lastSweepWallMs: 1 });
      store2.write({ seq: 2, upMs: 5, wallMs: 1005, writes: [doc(200)] });
      await store2.flushNow();
      expect((await store2.read())!.rows.get('meta')!.get('sweep')).toEqual({ lastSweepWallMs: 200 });
      // A process that held token 1 and lost its session may not take the lease back as if nothing had happened: not while
      // the other has the lock, and not after.
      await expect(lobby.lease.takeToken(1n)).rejects.toThrow(/lease session was lost/);
      await db2.close();
      expect(await lobby.lease.tryLock()).toBe(true);
      expect(await lobby.lease.takeToken(1n)).toEqual({ held: false, reason: 'superseded' });
    } finally {
      await db2.close();
    }
  });

  it('a directory whose lease session dies the moment after it took the lock is no directory: the token is not to be had without the lock, and both are when it asks again', async () => {
    const { lobby } = await makeStore('locked');
    expect(await lobby.lease.tryLock()).toBe(true);
    const pid = await lobby.db.use('lease', async (c) => (await c.query<{ pid: number }>('select pg_backend_pid() as pid')).rows[0]!.pid);
    await lobby.db.use('spare', (c) => c.query('select pg_terminate_backend($1)', [pid]));
    for (let k = 0; k < 100 && lobby.db.has('lease'); k++) await sleep(20);
    await expect(lobby.lease.takeToken(1n)).rejects.toThrow(/lease session was lost/);
    await expect(lobby.lease.renew()).rejects.toThrow(/lease session was lost/);
    expect(await lobby.lease.tryLock()).toBe(true);
    expect(await lobby.lease.takeToken(1n)).toMatchObject({ held: true, token: 2n });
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

  /** Rows the journal and the checkpoints hold, per island. */
  const held = async (lobby: { db: Db }): Promise<{ journal: Record<string, number>; checkpoints: string[] }> =>
    lobby.db.use('spare', async (c) => ({
      journal: Object.fromEntries((await c.query<{ id: string; n: string }>('select island_id as id, count(*) as n from island_jrnl group by 1 order by 1')).rows.map((r) => [r.id, Number(r.n)])),
      checkpoints: (await c.query<{ id: string }>('select island_id as id from island_ckpt order by 1')).rows.map((r) => r.id),
    }));
  const ckpt = (islandId: string, journalSeq: number, bytes: Uint8Array | null = new Uint8Array([journalSeq % 251])): DirectoryWrite => ({ kind: 'checkpoint', checkpoint: { islandId, epoch: 1, tick: journalSeq, journalSeq, bytes, host: null } });
  const step = (islandId: string, seq: number): DirectoryWrite => ({ kind: 'journal', row: { islandId, epoch: 1, kind: 'step', tick: seq, input: null, seq } });

  it('A MONTH OF FLIGHTS LEAVES WHAT A RESTART NEEDS: flights that ended leave no journal and no checkpoint, one that stands open all the month keeps its checkpoint and the tail after it, one that flies on keeps the last of each', async () => {
    const { lobby, store, faults, wall } = await makeStore('month');
    const t0 = Date.UTC(2031, 0, 1, 10, 2, 0);
    wall.ms = t0;
    let seq = 0;
    const batch = async (...writes: DirectoryWrite[]): Promise<void> => {
      store.write({ seq: ++seq, upMs: seq, wallMs: wall.ms, writes });
      await store.flushNow();
    };
    // `rest` coasts from the first day on: a checkpoint, three rows after it, and never another word.
    await batch(ckpt('rest', 0), ckpt('busy', 0));
    for (let k = 0; k < 3; k++) await batch(step('rest', k));
    for (let day = 0; day < 30; day++) {
      wall.ms = t0 + day * 86_400_000;
      const id = `flight-${day}`;
      await batch(ckpt(id, 0), step(id, 0), step('busy', 4 * day));
      await batch(step(id, 1), step('busy', 4 * day + 1));
      await batch(step(id, 2), ckpt(id, 2), step('busy', 4 * day + 2), ckpt('busy', 4 * day + 3), step('busy', 4 * day + 3));
      await batch(step(id, 3), ckpt(id, 4, null));
    }
    expect(faults).toEqual([]);
    expect(await held(lobby)).toEqual({ journal: { busy: 1, rest: 3 }, checkpoints: ['busy', 'rest'] });
    const read = (await store.read())!;
    expect(read.islands.get('rest')!.journal.map((r) => r.seq)).toEqual([0, 1, 2]);
    expect(read.islands.get('rest')!.checkpoint!.journalSeq).toBe(0);
    expect(read.islands.get('busy')!.checkpoint!.journalSeq).toBe(119);
    expect(read.islands.get('busy')!.journal.map((r) => r.seq)).toEqual([119]);
  });

  it('A CRASH IN THE MIDDLE OF A CHECKPOINT OR OF A CLOSE LOSES NOTHING: whichever statement fails, the island is read as it stood before the batch, and as the batch says once it is written', async () => {
    const { lobby, store, faults } = await makeStore('midway', 60_000);
    store.write({ seq: 1, upMs: 1, wallMs: 1001, writes: [ckpt('a', 0), step('a', 0), step('a', 1), ckpt('b', 0), step('b', 0)] });
    await store.flushNow();
    const whole = (await store.read())!;
    store.write({ seq: 2, upMs: 2, wallMs: 1002, writes: [step('a', 2), ckpt('a', 3), step('a', 3), ckpt('b', 1, null)] });
    for (const [table, when] of [['island_ckpt', 'insert or update or delete'], ['island_jrnl', 'delete'], ['island_jrnl', 'insert'], ['store_head', 'update']] as const) {
      await lobby.db.use('spare', async (c) => {
        await c.query(`create or replace function ${lobby.schema}.crash() returns trigger language plpgsql as $$ begin raise exception 'the power went'; end $$`);
        await c.query(`create trigger crash before ${when} on ${table} for each row execute function ${lobby.schema}.crash()`);
      });
      store.resume();
      await store.flushNow();
      expect(faults.at(-1)?.message, `${table}, ${when}`).toBe('the power went');
      expect((await store.read())!.islands, `${table}, ${when}`).toEqual(whole.islands);
      await lobby.db.use('spare', (c) => c.query(`drop trigger crash on ${table}`));
    }
    store.resume();
    await store.flushNow();
    expect(await held(lobby)).toEqual({ journal: { a: 1 }, checkpoints: ['a'] });
    expect((await store.read())!.islands.get('a')!.journal.map((r) => r.seq)).toEqual([3]);
  });

  it('A BACKUP NEVER HOLDS THE GAME UP: while a reader holds its lock on every table (what pg_dump holds for as long as it runs) a checkpoint, a close and a new flight are durable at once', async () => {
    const { lobby, store, faults } = await makeStore('reader');
    store.write({ seq: 1, upMs: 1, wallMs: 1001, writes: [ckpt('a', 0), step('a', 0), ckpt('b', 0)] });
    await store.flushNow();
    const dump = new pg.Client({ connectionString: stackState().postgres.url });
    await dump.connect();
    try {
      await dump.query('begin isolation level repeatable read read only');
      for (const t of (await dump.query<{ t: string }>('select tablename as t from pg_tables where schemaname = $1', [lobby.schema])).rows) await dump.query(`lock table ${lobby.schema}.${t.t} in access share mode`);
      const t0 = performance.now();
      store.write({ seq: 2, upMs: 2, wallMs: 1002, writes: [step('a', 1), ckpt('a', 2), ckpt('b', 0, null), ckpt('c', 0), step('c', 0)] });
      await Promise.race([store.flushNow(), sleep(3000)]);
      expect(store.durableSeq).toBe(2);
      expect(performance.now() - t0).toBeLessThan(1500);
      expect(faults).toEqual([]);
    } finally {
      await dump.end().catch(() => undefined);
    }
    expect(await held(lobby)).toEqual({ journal: { c: 1 }, checkpoints: ['a', 'c'] });
  });

  it('a row set aside is kept with the batch that removes its ship, and read back whole', async () => {
    const lobby = await scratchLobby('aside');
    lobbies.push(lobby);
    const store = new PgStore({ db: lobby.db, leaseName: 'directory', token: () => lobby.lease.token, intervalMs: 5, build: 'build-a', wallMs: () => Date.UTC(2031, 0, 1) });
    await store.open();
    store.write({ seq: 1, upMs: 1, wallMs: 1, writes: [{ kind: 'row', table: 'far', key: 'v', row: [1, 2, 3] }] });
    await store.flushNow();
    store.setAside({ table: 'far', key: 'v', error: 'cut short', vessels: ['v'], back: [], data: new Uint8Array([9, 8, 7]) });
    store.write({ seq: 2, upMs: 2, wallMs: 2, writes: [{ kind: 'row', table: 'far', key: 'v', row: null }] });
    await store.flushNow();
    expect((await store.read())!.rows.get('far')!.size).toBe(0);
    expect(await store.keptAside()).toBe(1);
    const row = await lobby.db.use('reader', async (c) => (await c.query<{ error: string; vessels: string[]; build: string; enc: number; data: Buffer }>('select error, vessels, build, enc, data from set_aside')).rows[0]!);
    expect(row).toMatchObject({ error: 'cut short', vessels: ['v'], build: 'build-a', enc: 0 });
    expect([...row.data]).toEqual([9, 8, 7]);
  });

  it('A JOURNAL TAIL OF ANOTHER BUILD IS NAMED (review 2 of server-persistence, finding 12; request -23 part 1): every chunk carries the build that wrote it; the tail after an island\'s newest checkpoint written by build A is another\'s to build B, with its rows, ticks and journal numbers, and nothing to A; a checkpoint that covers it ends it; and an island is read back with the flight version that wrote it', async () => {
    const lobby = await scratchLobby('tail');
    lobbies.push(lobby);
    const wall = { ms: Date.UTC(2031, 0, 1, 10, 0, 0) };
    const a = new PgStore({ db: lobby.db, leaseName: 'directory', token: () => lobby.lease.token, intervalMs: 5, build: 'build-a', flight: '1.2', wallMs: () => wall.ms });
    await a.open();
    // Island i: a checkpoint at journal 0, then a tail of rows 0 to 4; island j: a checkpoint and no tail past it.
    a.write({ seq: 1, upMs: 1, wallMs: wall.ms, writes: [ckpt('i', 0), step('j', 0), step('j', 1), step('j', 2), ckpt('j', 3)] });
    await a.flushNow();
    for (let s = 0; s < 5; s++) a.write({ seq: 2 + s, upMs: 2 + s, wallMs: wall.ms, writes: [step('i', s)] });
    await a.flushNow();
    expect(await a.foreignTails('build-a')).toEqual([]);
    const toB = await a.foreignTails('build-b');
    expect(toB).toEqual([{ islandId: 'i', builds: ['build-a'], rows: 5, seqFrom: 0, seqTo: 4, tickFrom: 0, tickTo: 4 }]);
    expect([...(await a.read())!.islands.values()].map((i) => i.flight)).toEqual(['1.2', '1.2']);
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

  it('a lobby is opened again as it is; one whose tables are older is brought up to date where there is a way and refused where there is none, and its accounts are still there', async () => {
    const { lobby } = await makeStore('schema');
    await lobby.db.use('writer', async (c) => {
      expect(await openSchema(c, lobby.schema)).toMatchObject({ schema: lobby.schema, tables: TABLES_VERSION, created: false });
      await c.query(`insert into account (id, callsign) values (gen_random_uuid(), 'Ann')`);
      const older = String(TABLES_VERSION - 1);
      await c.query(`update meta set value = $1 where key = 'tables'`, [older]);
      await expect(openSchema(c, lobby.schema)).rejects.toThrow(new RegExp(`has tables of version ${older} and this build reads version ${TABLES_VERSION}: wipe it`));
      // (A way of two steps, the second of which fails: the lobby is as it was.)
      await expect(openSchema(c, lobby.schema, { [TABLES_VERSION - 1]: ['alter table account add column seen int', 'select no_such_column from account'] })).rejects.toThrow(`could not be brought from tables ${older}`);
      expect((await c.query(`select value from meta where key = 'tables'`)).rows).toEqual([{ value: older }]);
      expect(await openSchema(c, lobby.schema, { [TABLES_VERSION - 1]: ['alter table account add column seen int not null default 3'] })).toMatchObject({ tables: TABLES_VERSION, created: false });
      expect((await c.query('select seen from account')).rows).toEqual([{ seen: 3 }]);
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

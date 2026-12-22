/**
 * THE DUMP AS FAR AS THE HOST GOES (server/db/dump.ts; brief `server-persistence`: "restore from the bucket dump
 * into an empty database reproduces every passive record"). `pg_dump` and `pg_restore` are the pinned image's
 * (the host stack's embedded bundle has neither), so here:
 *
 *   - THE PLAN of a lobby's dump to the letter: the marker's SQL and both tools' arguments, every name qualified
 *     with the lobby's schema, the two partitioned tables excluded WITH THEIR CHILDREN;
 *   - THE DUMP'S CONTENT, RESTORED: a store as a restored copy holds it (everything but the journal and the
 *     checkpoints, `restoredFromDump`) is read by the directory's own restore in the unit rig: it opens, EVERY
 *     PASSIVE RECORD IS BACK to the byte, and what became of the flight that was in progress is stated.
 *
 * The marker moving and standing (a heartbeat, the lease, `usage_hour` do not move it; a document does) is the
 * stack's store suite; `readMarker` against a lobby's schema is its case too.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { DUMP_COPIES, dumpPlan, readMarker, RESTORE_ORDER, restoredFromDump } from '../../../server/db/dump';
import type { Seed } from '../../../server/link/messages';
import { makeRig } from './rig';

const orbit = (nu: number): Extract<Seed, { form: 'vehicles' }>['orbit'] => ({ bodyId: 'earth', periapsisAltitude: 400_000, apoapsisAltitude: 400_000, inclinationDeg: 20, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg: nu });
const FERRY = { vehicleId: 'solstice-kestrel', stagesAlreadyFired: 4, ownerId: null };

describe('the dump of a lobby: the plan', () => {
  it('every name is the lobby\'s schema\'s; the journal and the checkpoints are left out WITH THEIR PARTITIONS, the cost accumulators as a plain table; nothing else is left out', () => {
    const plan = dumpPlan('lobby');
    expect(plan.markerExistsSql).toBe(`select to_regclass('lobby.meta') as t`);
    expect(plan.markerSql).toBe(`select value::text as value from lobby.meta where key = 'change_seq'`);
    expect(plan.pgDumpArgs('/tmp/copy.dump', 'postgres://h/db')).toEqual([
      '--format=custom',
      '--no-owner',
      '--no-privileges',
      '--schema=lobby',
      '--exclude-table-data-and-children=lobby.island_jrnl',
      '--exclude-table-data-and-children=lobby.island_ckpt',
      '--exclude-table-data=lobby.usage_hour',
      '--file=/tmp/copy.dump',
      'postgres://h/db',
    ]);
    expect(plan.pgRestoreArgs('/tmp/copy.dump', 'postgres://h/empty')).toEqual(['--single-transaction', '--exit-on-error', '--no-owner', '--no-privileges', '--dbname=postgres://h/empty', '/tmp/copy.dump']);
    expect(plan.excluded).toEqual({ dataAndChildren: ['lobby.island_jrnl', 'lobby.island_ckpt'], data: ['lobby.usage_hour'] });
    expect(plan.restoreOrder).toBe(RESTORE_ORDER);
    expect(RESTORE_ORDER[0]).toMatch(/EMPTY/);
    expect(DUMP_COPIES).toEqual({ hourly: 24, daily: 14, weekly: 8 });
    // A rehearsal's lobby has a schema of its own; a name that is no plain identifier is refused (it is written into SQL).
    expect(dumpPlan('t_rehearsal_7').markerSql).toContain('t_rehearsal_7.meta');
    for (const bad of ['', 'Lobby', 'lobby; drop schema lobby', 'a-b', '"lobby"', 'x'.repeat(64)]) expect(() => dumpPlan(bad), bad).toThrow(/not a lobby schema's name/);
  });

  it('THE MARKER is read in the lobby\'s schema, and a database before its first start has none', async () => {
    const asked: string[] = [];
    const db = (meta: boolean, value: string | null) => ({
      query: <R extends object>(text: string): Promise<{ rows: R[] }> => {
        asked.push(text);
        if (text.includes('to_regclass')) return Promise.resolve({ rows: [{ t: meta ? 'lobby.meta' : null } as unknown as R] });
        return Promise.resolve({ rows: value === null ? [] : [{ value } as unknown as R] });
      },
    });
    expect(await readMarker(db(false, null), 'lobby')).toBeNull();
    expect(await readMarker(db(true, '41'), 'lobby')).toBe('41');
    expect(await readMarker(db(true, null), 'lobby')).toBe('0');
    expect(asked.every((q) => q.includes('lobby.meta'))).toBe(true);
  });
});

describe('the dump of a lobby: its content, restored', () => {
  it('a store as a restored copy holds it (no journal, no checkpoint) OPENS; every passive record is back to the byte; the flight that was in progress has no island, and its vessel\'s row is what the directory makes of it', async () => {
    // Three ferries parked by value in orbit and a craft four seconds into its ascent, then a drain: what the hourly job finds.
    const a = await makeRig(null, { rules: 'default' });
    const made = await a.seed({ form: 'vehicles', orbit: orbit(0), crafts: [{ ...FERRY, name: 'One' }] }, { form: 'vehicles', orbit: orbit(60), crafts: [{ ...FERRY, name: 'Two' }] }, { form: 'vehicles', orbit: orbit(120), crafts: [{ ...FERRY, name: 'Three' }] });
    const ferries = made.made.map((m) => {
      if (!m.ok) throw new Error(m.error);
      return m.vesselId;
    });
    a.tell({ t: 'open', session: 1, accountId: 'acc-1', callsign: 'ANN', token: 'tok-1', resume: false });
    a.client(1, { type: 'spawn', reqId: 1, request: { vehicleId: 'meridian-lunar', site: 'ka-lae', pad: 'lc-1', slot: { kind: 'live' }, name: 'Flown' } });
    await a.run(0.5);
    const t0 = await a.liveTick();
    a.client(1, { type: 'input', samples: [{ seq: 1, applyTick: t0 + 12, sasHold: null, throttle: 255, pitch: 0, yaw: 0, roll: 0, tx: 0, ty: 0, tz: 0 }] }, { type: 'command', cmdId: 7, tick: t0 + 12, command: { kind: 'stage' } });
    await a.run(4);
    a.tell({ t: 'freeze', reason: 'drain' });
    await a.run(0.2);
    const frozen = a.last('frozen')!;
    expect(frozen.islands).toHaveLength(1);
    const flown = frozen.islands[0]!.members;
    expect(a.stored.islands.size).toBeGreaterThan(0);

    // THE COPY: the store's value less the journal and the checkpoints.
    const copy = restoredFromDump(structuredClone(a.stored));
    expect(copy.islands.size).toBe(0);
    expect(copy.vessels.size).toBe(a.stored.vessels.size);
    expect([...copy.dyn.keys()].sort()).toEqual([...a.stored.dyn.keys()].sort());

    // THE RESTORE: a process started on it, an hour later.
    const b = await makeRig(copy, { rules: 'default', startAtMs: a.now() + 1000, wallSkewMs: 3_600_000 });
    expect(b.last('setAside'), 'the decode sweep of a restored copy').toBeUndefined();
    const ready = b.last('ready')!;
    expect(ready.restored).toBe(true);
    expect(ready.islands).toEqual([]);
    expect(ready.sweep).toMatchObject({ refused: [], vessels: 3, checkpoints: 0 });
    // EVERY PASSIVE RECORD IS BACK: the three ferries, row and vessel, to the byte.
    const state = await b.state();
    for (const id of ferries) {
      const row = state.rows.find((r) => r.id === id);
      expect(row, `the row of ${id}`).toBeDefined();
      expect(row!.islandId).toBeNull();
      expect(Buffer.from(b.stored.dyn.get(id)!).equals(Buffer.from(a.stored.dyn.get(id)!)), `the vessel ${id} by value`).toBe(true);
      // The row is the copy's, but for its expiry dates: they moved by the time the lobby was down, as after any
      // restart (15.5: nothing lapses for an outage).
      const was = a.stored.vessels.get(id) as unknown as Record<string, unknown> & { expiresWallMs: number; expiryBaseWallMs: number };
      const is = b.stored.vessels.get(id) as unknown as Record<string, unknown> & { expiresWallMs: number; expiryBaseWallMs: number };
      expect({ ...is, expiresWallMs: 0, expiryBaseWallMs: 0 }).toEqual({ ...was, expiresWallMs: 0, expiryBaseWallMs: 0 });
      expect(is.expiryBaseWallMs - was.expiryBaseWallMs).toBeGreaterThan(3_600_000);
      expect(is.expiresWallMs - was.expiresWallMs).toBe(is.expiryBaseWallMs - was.expiryBaseWallMs);
    }
    // THE FLIGHT THAT WAS IN PROGRESS: its island is not in a copy. What the directory holds of its vessels now
    // is stated (the copy's row names an island that no longer exists): printed, and held to "no island is open".
    const left = flown.map((id) => state.rows.find((r) => r.id === id) ?? null);
    console.log(`the dump restored: the flight's vessels ${JSON.stringify(flown)} are ${JSON.stringify(left.map((r) => (r === null ? 'no row' : { status: r.status, islandId: r.islandId, pad: r.pad, clockId: r.clockId })))}`);
    expect(state.islands).toEqual([]);
    {
      // (Kept beside the run: dump-restored.json under the scratch directory of the tree the suite runs in.)
      const dir = process.env.SP_SCRATCH_DIR ?? path.join(process.cwd(), 'out', 'scratch', 'server-persistence');
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'dump-restored.json'), `${JSON.stringify({ flown, left: left.map((r) => (r === null ? null : { status: r.status, islandId: r.islandId, pad: r.pad, clockId: r.clockId, kind: r.kind })) }, null, 1)}\n`);
    }
    // And the restored lobby flies: a new pilot is seated and steps.
    b.tell({ t: 'open', session: 2, accountId: 'acc-2', callsign: 'BEA', token: 'tok-2', resume: false });
    b.client(2, { type: 'spawn', reqId: 1, request: { vehicleId: 'meridian-lunar', site: 'ka-lae', pad: 'lc-2', slot: { kind: 'live' }, name: 'After' } });
    await b.run(1);
    // (A launch is booked before its seat - request universe-directory-45 way (a) - and seated by the directory's effect in the session's frames.)
    expect(b.seat(2, 1)!.result, 'a launch on the restored lobby').toMatchObject({ ok: true });
  });
});

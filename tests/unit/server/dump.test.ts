/**
 * The dump of a lobby (server/db/dump.ts) as far as it goes without `pg_dump`: what it selects, its marker, and what a
 * process started on a copy makes of it. The marker moving and standing is the store suite's (tests/net/server).
 */
import { describe, expect, it } from 'vitest';
import { dumpPlan, readMarker } from '../../../server/db/dump';
import type { Seed } from '../../../server/link/messages';
import { makeRig } from './rig';

const orbit = (nu: number): Extract<Seed, { form: 'vehicles' }>['orbit'] => ({ bodyId: 'earth', periapsisAltitude: 400_000, apoapsisAltitude: 400_000, inclinationDeg: 20, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg: nu });
const FERRY = { vehicleId: 'solstice-kestrel', stagesAlreadyFired: 4, ownerId: null };

describe('the dump of a lobby: the plan', () => {
  it('a copy is the lobby\'s schema, whole: no table is left out, and nothing of another schema is in it', () => {
    const plan = dumpPlan('lobby');
    expect(plan.markerExistsSql).toBe(`select to_regclass('lobby.meta') as t`);
    expect(plan.markerSql).toBe(`select value::text as value from lobby.meta where key = 'change_seq'`);
    expect(plan.pgDumpArgs('/tmp/copy.dump', 'postgres://h/db')).toEqual(['--format=custom', '--no-owner', '--no-privileges', '--schema=lobby', '--file=/tmp/copy.dump', 'postgres://h/db']);
    expect(plan.pgRestoreArgs('/tmp/copy.dump', 'postgres://h/empty')).toEqual(['--single-transaction', '--exit-on-error', '--no-owner', '--no-privileges', '--dbname=postgres://h/empty', '/tmp/copy.dump']);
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

describe('the dump of a lobby: restored', () => {
  it('a copy put back an hour later: every parked ship is there to the byte, and the pilot who was in flight has her flight again where the copy had it', async () => {
    const a = await makeRig(null, { rules: 'default' });
    const made = await a.seed({ form: 'vehicles', orbit: orbit(0), crafts: [{ ...FERRY, name: 'One' }] }, { form: 'vehicles', orbit: orbit(60), crafts: [{ ...FERRY, name: 'Two' }] });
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
    // The hourly job reads in the middle of the flight, whatever the last checkpoint was.
    const copy = structuredClone(a.stored);
    const [flight] = await a.islands();

    const b = await makeRig(copy, { rules: 'default', startAtMs: a.now() + 1000, wallSkewMs: 3_600_000 });
    expect(b.last('setAside'), 'every row of the copy reads').toBeUndefined();
    for (const id of ferries) expect(Buffer.from(b.stored.dyn.get(id)!).equals(Buffer.from(a.stored.dyn.get(id)!)), `the ship ${id}`).toBe(true);
    const back = b.last('ready')!.islands;
    expect(back.map((i) => i.members)).toEqual([flight!.members]);
    // (The copy holds the flight to its last batch, a quarter of a second before at most.)
    expect(flight!.tick - back[0]!.tick).toBeLessThanOrEqual(30);
    b.tell({ t: 'open', session: 2, accountId: 'acc-1', callsign: 'ANN', token: 'tok-1', resume: true });
    await b.run(1);
    expect(b.last('opened')).toMatchObject({ ok: true });
    const { islands, pilots } = await b.state();
    expect(pilots).toEqual([expect.objectContaining({ accountId: 'acc-1', connected: true, vesselId: flight!.pilots[0] ? expect.any(String) : null })]);
    expect(islands[0]!.members).toContain(pilots[0]!.vesselId);
    expect(islands[0]!.tick, 'and it flies on').toBeGreaterThan(back[0]!.tick);
  });
});

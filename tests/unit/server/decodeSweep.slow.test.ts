/**
 * A server that starts on what its store holds (server/shard/decodeSweep.ts, setAside.ts), over a real `ShardCore`: what
 * this build reads opens, and a row it cannot read (another codec version, a changed part definition, bytes cut short or
 * damaged, a journal that does not replay) is set aside with its ships while the universe opens for everybody else.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { DefLibrary, PartDef } from '@/core/contracts/defs';
import { CODEC_VERSION, partFingerprint, readHeader } from '@/sim/vessel';
import { DEFAULT_UNIVERSE_RULES } from '@/core/contracts/net';
import type { StoredUniverse } from '@/core/contracts/universe';
import { createBodySystem } from '@/sim/bodies/bodySystem';
import { decodeIsland, ISLAND_CODEC_VERSION } from '@/sim/island';
import { copyStored, emptyStored } from '@/universe/stored';
import type { Seed } from '../../../server/link/messages';
import { unpack } from '../../../server/pack';
import { decodeSweep } from '../../../server/shard/decodeSweep';
import { flatTerrain, loadLibrary } from '../session/fixtures';
import { fixtureLibrary } from '../sim-island/fixtureDefs';
import { makeRig, type Rig, type ShardState } from './rig';

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'sim-island', 'fixtures');
const orbit = (nu: number): Extract<Seed, { form: 'vehicles' }>['orbit'] => ({ bodyId: 'earth', periapsisAltitude: 400_000, apoapsisAltitude: 400_000, inclinationDeg: 20, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg: nu });
const FERRY = { vehicleId: 'solstice-kestrel', stagesAlreadyFired: 4, ownerId: null };

/** A universe with three ferries parked by value and (unless `fly` is false) a craft in flight, drained: what a deploy finds in the store. */
async function parked(more: Seed[] = [], fly = true): Promise<{ a: Rig; ferries: [string, string, string]; others: string[]; island: string }> {
  const a = await makeRig(null, { rules: 'default' });
  const made = await a.seed({ form: 'vehicles', orbit: orbit(0), crafts: [{ ...FERRY, name: 'One' }] }, { form: 'vehicles', orbit: orbit(60), crafts: [{ ...FERRY, name: 'Two' }] }, { form: 'vehicles', orbit: orbit(120), crafts: [{ ...FERRY, name: 'Three' }] }, ...more);
  const ids = made.made.map((m) => {
    if (!m.ok) throw new Error(m.error);
    return m.vesselId;
  });
  if (fly) {
    a.tell({ t: 'open', session: 1, accountId: 'acc-1', callsign: 'ANN', token: 'tok-1', resume: false });
    a.client(1, { type: 'spawn', reqId: 1, request: { vehicleId: 'meridian-lunar', site: 'ka-lae', pad: 'lc-1', slot: { kind: 'live' }, name: 'Flown' } });
    await a.run(0.5);
    const t0 = await a.liveTick();
    a.client(1, { type: 'input', samples: [{ seq: 1, applyTick: t0 + 12, sasHold: null, throttle: 255, pitch: 0, yaw: 0, roll: 0, tx: 0, ty: 0, tz: 0 }] }, { type: 'command', cmdId: 7, tick: t0 + 12, command: { kind: 'stage' } });
    await a.run(4);
  } else await a.run(1.5);
  a.tell({ t: 'freeze', reason: 'drain' });
  await a.run(0.2);
  const island = a.last('frozen')!.islands[0]?.islandId ?? '';
  return { a, ferries: [ids[0]!, ids[1]!, ids[2]!], others: ids.slice(3), island };
}

/** What a start set aside: [table, key, the ships that went with it]. */
const asideOf = (r: Rig): { table: string; key: string; error: string; vessels: string[]; data: Uint8Array }[] => r.said.flatMap((m) => (m.t === 'setAside' ? [m.row] : []));

/** The rows that stand on no pad (the vehicles the sites keep standing do). */
const parkedRows = (st: ShardState): ShardState['rows'] => st.rows.filter((r) => r.pad === null);

describe('a start on what the store holds', () => {
  it('a store of this build opens; a vessel of another codec version is set aside, named with its version, and the others are there', async () => {
    const { a, ferries } = await parked([], false);
    for (const id of ferries) expect(readHeader(a.stored.dyn.get(id)!).version, `the store holds ${id} by value`).toBe(CODEC_VERSION);
    const old = copyStored(a.stored);
    const same = await a.restart(5);
    expect(same.last('ready')).toMatchObject({ restored: true, sweep: { vessels: 3, checkpoints: 0, refused: [] } });
    expect(asideOf(same)).toEqual([]);
    same.tell({ t: 'open', session: 1, accountId: 'acc-9', callsign: 'NEW', token: 'tok-9', resume: false });
    await same.run(0.3);
    expect(same.last('opened')).toMatchObject({ ok: true });
    expect(parkedRows(await same.state())).toHaveLength(3);

    const bytes = old.dyn.get(ferries[1])!.slice();
    bytes[4] = CODEC_VERSION - 1;
    old.dyn.set(ferries[1], bytes);
    const b = await makeRig(old, { rules: 'default', startAtMs: a.now(), wallSkewMs: 5000 });
    expect(b.last('ready')).toMatchObject({ restored: true, sweep: { vessels: 2 } });
    expect(asideOf(b).map((r) => [r.table, r.key, r.vessels])).toEqual([['vessel_dyn', ferries[1], [ferries[1]]]]);
    expect(asideOf(b)[0]!.error).toContain(`codec version ${CODEC_VERSION - 1} and this build reads version ${CODEC_VERSION} only`);
    expect(parkedRows(await b.state()).map((r) => r.id).sort()).toEqual([ferries[0], ferries[2]].sort());
  });

  it('a deploy that changed a part definition: the vessels with that part are set aside, each by its part, and the universe opens without them', async () => {
    const { a, ferries } = await parked([], false);
    const defs = await loadLibrary();
    const was = defs.parts['kestrel-capsule']!;
    const now: PartDef = { ...was, modules: [...was.modules, was.modules.find((m) => m.type === 'light')!] };
    expect(partFingerprint(now)).not.toBe(partFingerprint(was));
    const changed: DefLibrary = { ...defs, parts: { ...defs.parts, [now.id]: now } };
    const c = await a.restart(5, { defs: changed });
    expect(c.last('ready')!.sweep).toMatchObject({ vessels: 0, checkpoints: 0 });
    expect(asideOf(c).map((r) => [r.table, r.key, r.vessels])).toEqual([...ferries].sort().map((id) => ['vessel_dyn', id, [id]]));
    for (const r of asideOf(c)) expect(r.error).toMatch(/definition "kestrel-capsule" was [0-9a-f]{16} when this was written and is [0-9a-f]{16} now/);
    expect(parkedRows(await c.state())).toEqual([]);
  });

  it('a vessel cut short and a damaged island are set aside with everything the store held of them; the universe opens, the other ships are there, the pad is free, the owner is told why, and the next start finds nothing wrong', async () => {
    const { a, ferries, island } = await parked();
    const vessel = a.stored.dyn.get(ferries[0])!;
    const checkpoint = a.stored.islands.get(island)!.checkpoint!;
    const flown = (await a.state()).pilots.find((p) => p.accountId === 'acc-1')!.vesselId!;
    const cut = vessel.slice(0, Math.floor(vessel.length / 2));
    a.stored.dyn.set(ferries[0], cut);
    const damaged = checkpoint.bytes!.slice();
    for (let i = 8; i < 40; i++) damaged[i] = damaged[i]! ^ 0xff;
    a.stored.islands.get(island)!.checkpoint = { ...checkpoint, bytes: damaged };

    const b = await a.restart(5);
    expect(b.last('ready')).toMatchObject({ restored: true, islands: [] });
    const aside = b.said.flatMap((m) => (m.t === 'setAside' ? [m.row] : []));
    expect(aside.map((r) => [r.table, r.key, r.vessels])).toEqual([['vessel_dyn', ferries[0], [ferries[0]]], ['island_ckpt', island, expect.arrayContaining([flown])]]);
    // What was kept is what the store held: said before the batch that takes the ships out.
    expect(unpack(aside[0]!.data)).toMatchObject({ vessels: [{ vesselId: ferries[0] }], dyn: [{ id: ferries[0], bytes: cut }] });
    expect(unpack(aside[1]!.data)).toMatchObject({ island: { checkpoint: { islandId: island, bytes: damaged } } });
    expect(b.said.findIndex((m) => m.t === 'setAside')).toBeLessThan(b.said.findIndex((m) => m.t === 'batch'));

    b.tell({ t: 'open', session: 1, accountId: 'acc-1', callsign: 'ANN', token: 'tok-1', resume: true });
    await b.run(1);
    expect(b.last('opened')).toMatchObject({ ok: true, seat: { vesselId: null } });
    expect(b.messages.get(1)!.flatMap((m) => (m.type === 'ships' ? (m.removed ?? []).map((r) => [r.vesselId, r.reason]) : []))).toContainEqual([flown, 'unreadable']);
    b.client(1, { type: 'spawn', reqId: 2, request: { vehicleId: 'meridian-lunar', site: 'ka-lae', pad: 'lc-1', slot: { kind: 'live' }, name: 'Again' } });
    await b.run(1);
    expect(b.seat(1, 2)).toMatchObject({ result: { ok: true } });
    const rows = (await b.state()).rows.map((r) => r.id);
    expect(rows).toEqual(expect.arrayContaining([ferries[1], ferries[2]]));
    expect(rows).not.toContain(ferries[0]);

    const c = await b.restart(5);
    expect(c.said.filter((m) => m.t === 'setAside')).toEqual([]);
    expect(c.last('ready')!.islands).toHaveLength(1);
  });

  it('an island whose journal cannot be replayed is set aside, and one whose journal another build wrote is replayed all the same', async () => {
    const a = await makeRig(null, { rules: 'default' });
    a.tell({ t: 'open', session: 1, accountId: 'acc-1', callsign: 'ANN', token: 'tok-1', resume: false });
    a.client(1, { type: 'spawn', reqId: 1, request: { vehicleId: 'meridian-lunar', site: 'ka-lae', pad: 'lc-1', slot: { kind: 'live' }, name: 'Flown' } });
    await a.run(0.5);
    a.client(1, { type: 'input', samples: [{ seq: 1, applyTick: (await a.liveTick()) + 12, sasHold: null, throttle: 255, pitch: 0, yaw: 0, roll: 0, tx: 0, ty: 0, tz: 0 }] });
    await a.run(3);
    const [id, held] = [...a.stored.islands][0]!;
    expect(held.journal.length).toBeGreaterThan(1);

    const restarted = async (journal: typeof held.journal): Promise<Rig> => {
      const store = copyStored(a.stored);
      store.islands.set(id, { checkpoint: held.checkpoint, journal });
      return makeRig(store, { rules: 'default', startAtMs: a.now(), wallSkewMs: 5000, foreignTails: [id] });
    };
    const other = await restarted([...held.journal]);
    expect(other.said.filter((m) => m.t === 'setAside')).toEqual([]);
    expect(other.last('ready')!.islands.map((i) => i.islandId)).toEqual([id]);

    const last = held.journal.at(-1)!;
    const broken = await restarted([...held.journal, { ...last, seq: last.seq! + 1, kind: 'add', input: null }]);
    expect(broken.said.flatMap((m) => (m.t === 'setAside' ? [[m.row.table, m.row.key]] : []))).toEqual([['island_ckpt', id]]);
    expect(broken.last('ready')!.islands).toEqual([]);
  });

  it('a docked assembly parked by value opens after a restart with its three craft', async () => {
    const { a, others } = await parked([{ form: 'vehicles', orbit: orbit(200), crafts: [{ vehicleId: 'solstice-atoll', stagesAlreadyFired: 4, ownerId: null }, { ...FERRY }, { vehicleId: 'solstice-pelican', stagesAlreadyFired: 4, ownerId: null }] }]);
    const assembly = others[0]!;
    expect(a.stored.dyn.has(assembly)).toBe(true);
    const b = await a.restart(5);
    // Four vessels by value (the three ferries and the assembly of three craft) and the flight's checkpoint:
    // nothing refused, the restore exact.
    const ready = b.last('ready')!;
    expect(ready.sweep).toMatchObject({ refused: [], vessels: 4, checkpoints: 1 });
    expect(ready.restoredInexact).toEqual([]);
    const row = (await b.state()).rows.find((r) => r.id === assembly)!;
    expect(row.crafts).toHaveLength(3);
    // The vessel as the store holds it after the restart is the one that was parked, to the byte.
    expect(Buffer.from(b.stored.dyn.get(assembly)!).equals(Buffer.from(a.stored.dyn.get(assembly)!))).toBe(true);
  });

  it('a checkpoint written under another library decodes to the island that was written; one of another codec version or cut short is refused and named', async () => {
    // The recorded island (tests/unit/sim-island/fixtures) names its frozen vehicles, so the sweep runs on those.
    const defs = fixtureLibrary(await loadLibrary());
    const deps = { defs, system: createBodySystem(defs), terrain: flatTerrain(defs), rules: DEFAULT_UNIVERSE_RULES };
    const bytes = new Uint8Array(fs.readFileSync(path.join(fixtures, 'island-v11-inputs.bin')));
    const written = decodeIsland(deps, bytes);
    const sweepOf = (checkpoint: Uint8Array): ReturnType<typeof decodeSweep> => {
      const stored: StoredUniverse = emptyStored();
      stored.islands.set('i-1', { checkpoint: { islandId: 'i-1', epoch: 1, tick: written.tick, journalSeq: 0, bytes: checkpoint, host: null }, journal: [] });
      return decodeSweep(defs, 'another-library', stored, deps, () => 0);
    };
    expect(sweepOf(bytes)).toMatchObject({ checkpoints: 1, vessels: 0, refused: [], bytes: bytes.length });
    for (const version of [ISLAND_CODEC_VERSION - 1, ISLAND_CODEC_VERSION + 1]) {
      const other = bytes.slice();
      other[4] = version;
      const sweep = sweepOf(other);
      expect(sweep).toMatchObject({ checkpoints: 0 });
      expect(sweep.refused[0]).toMatchObject({ table: 'island_ckpt', key: 'i-1' });
      expect(sweep.refused[0]!.error).toContain(`codec version ${version} and this build reads version ${ISLAND_CODEC_VERSION} only`);
    }
    expect(sweepOf(bytes.slice(0, bytes.length - 9)).refused[0]).toMatchObject({ table: 'island_ckpt', key: 'i-1' });
  });
});

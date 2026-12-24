/**
 * A server that starts on what its store holds (server/shard/decodeSweep.ts, setAside.ts), over a real `ShardCore`: what
 * rests outlives every change of the build; a flight it cannot read (another flight version, damaged bytes, a journal that does
 * not replay) is set aside and its ships go back to where they last rested; only a ship whose own document cannot be read is
 * gone, and the universe opens for everybody else.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { DefLibrary, PartDef } from '@/core/contracts/defs';
import type { VesselDoc } from '@/core/contracts/versions';
import { DEFAULT_UNIVERSE_RULES } from '@/core/contracts/net';
import type { StoredUniverse } from '@/core/contracts/universe';
import { createBodySystem } from '@/sim/bodies/bodySystem';
import { decodeIsland, ISLAND_CODEC_VERSION } from '@/sim/island';
import type { FarRow } from '@/universe/host/documents';
import { copyStored, emptyStored } from '@/universe/stored';
import type { Seed } from '../../../server/link/messages';
import { unpack } from '../../../server/pack';
import { decodeSweep } from '../../../server/shard/decodeSweep';
import { flatTerrain, loadLibrary } from '../session/fixtures';
import { fixtureLibrary } from '../sim-island/fixtureDefs';
import { makeRig, type Rig, type ShardState } from './rig';

const fixtures = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'sim-island', 'fixtures');
const orbit = (nu: number, periapsisAltitude = 400_000, apoapsisAltitude = periapsisAltitude): Extract<Seed, { form: 'vehicles' }>['orbit'] => ({ bodyId: 'earth', periapsisAltitude, apoapsisAltitude, inclinationDeg: 20, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg: nu });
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

/** What a start set aside. */
const asideOf = (r: Rig): { table: string; key: string; error: string; vessels: string[]; back: string[]; data: Uint8Array }[] => r.said.flatMap((m) => (m.t === 'setAside' ? [m.row] : []));

/** The rows that stand on no pad (the vehicles the sites keep standing do). */
const parkedRows = (st: ShardState): ShardState['rows'] => st.rows.filter((r) => r.pad === null);

/** The document the store holds of a vessel. */
const docOf = (r: Rig, id: string): VesselDoc => JSON.parse(r.stored.parked.get(id)!) as VesselDoc;
/** What a vessel weighs, as its document says. */
const kgOf = (r: Rig, id: string): number => docOf(r, id).crafts.reduce((n, c) => n + c.last!.kg, 0);
/** A build with the library `defs` in which `change` was done. */
async function build(change: (defs: DefLibrary) => DefLibrary): Promise<DefLibrary> {
  return change(await loadLibrary());
}

/** A pilot takes the seat of her parked craft. */
async function board(r: Rig, craft: string, session = 1): Promise<void> {
  r.tell({ t: 'open', session, accountId: 'acc-1', callsign: 'ANN', token: `tok-${session}`, resume: false });
  r.client(session, { type: 'attach', reqId: 9, vesselId: craft, clockId: null });
  await r.run(1);
  expect(r.seat(session, 9)).toMatchObject({ result: { ok: true } });
}

/** Somebody's ship on `from`, its pilot in the seat. */
async function hers(from: Extract<Seed, { form: 'vehicles' }>['orbit'], vehicleId = FERRY.vehicleId, stagesAlreadyFired = FERRY.stagesAlreadyFired): Promise<{ a: Rig; id: string }> {
  const a = await makeRig(null, { rules: 'default' });
  const [made] = (await a.seed({ form: 'vehicles', orbit: from, crafts: [{ vehicleId, stagesAlreadyFired, ownerId: 'acc-1', name: 'Hers' }] })).made;
  if (!made!.ok) throw new Error(made!.error);
  await board(a, made!.vesselId);
  return { a, id: made!.vesselId };
}

/** The next start is of a build that flies otherwise. */
async function deployed(a: Rig): Promise<Rig> {
  a.tell({ t: 'freeze', reason: 'drain' });
  await a.run(0.2);
  expect(a.stored.islands.size).toBeGreaterThan(0);
  for (const island of a.stored.islands.values()) island.flight = '1.1';
  return a.restart(5);
}

/** Height above the ground of what a document has on a coast, km. */
const heightOf = (doc: VesselDoc): number => (Math.hypot(...(doc.at as { r: number[] }).r) - 6_371_000) / 1000;

describe('a start on what the store holds', () => {
  it('a store of this build opens; a ship whose document no build here reads is set aside, named with why, and the others are there', async () => {
    const { a, ferries } = await parked([], false);
    const old = copyStored(a.stored);
    const same = await a.restart(5);
    expect(same.last('ready')).toMatchObject({ restored: true, sweep: { vessels: 3, checkpoints: 0, flights: 0, dropped: 0, refused: [] } });
    expect(asideOf(same)).toEqual([]);
    same.tell({ t: 'open', session: 1, accountId: 'acc-9', callsign: 'NEW', token: 'tok-9', resume: false });
    await same.run(0.3);
    expect(same.last('opened')).toMatchObject({ ok: true });
    expect(parkedRows(await same.state())).toHaveLength(3);
    for (const id of ferries) expect(same.stored.parked.get(id)).toBe(old.parked.get(id)!);

    old.parked.set(ferries[1], JSON.stringify({ ...docOf(a, ferries[1]), format: 99 }));
    const b = await makeRig(old, { rules: 'default', startAtMs: a.now(), wallSkewMs: 5000 });
    expect(b.last('ready')).toMatchObject({ restored: true, sweep: { vessels: 2 } });
    expect(asideOf(b)).toMatchObject([{ table: 'parked', key: ferries[1], vessels: [ferries[1]], back: [] }]);
    expect(asideOf(b)[0]!.error).toContain('has format 99 and this build reads 1');
    expect(parkedRows(await b.state()).map((r) => r.id).sort()).toEqual([ferries[0], ferries[2]].sort());
  });

  it('a deploy that made a part heavier: every parked ship is there, heavier, and is flown', async () => {
    const { a, ferries } = await parked([], false);
    const heavier = await build((defs) => {
      const was: PartDef = defs.parts[defs.vehicles[FERRY.vehicleId]!.parts.find((p) => p.parent === null)!.def]!;
      return { ...defs, parts: { ...defs.parts, [was.id]: { ...was, dryMass: was.dryMass + 1000 } } };
    });
    const before = kgOf(a, ferries[0]);
    const c = await a.restart(5, { defs: heavier });
    expect(asideOf(c)).toEqual([]);
    expect(parkedRows(await c.state()).map((r) => r.id).sort()).toEqual([...ferries].sort());
    await board(c, ferries[0]);
    c.client(1, { type: 'input', samples: [{ seq: 1, applyTick: (await c.liveTick()) + 12, sasHold: null, throttle: 0, pitch: 0, yaw: 0, roll: 0, tx: 0, ty: 0, tz: 0 }] });
    await c.run(3);
    c.tell({ t: 'freeze', reason: 'drain' });
    await c.run(0.2);
    expect(c.last('frozen')!.islands).toHaveLength(1);
    expect(kgOf(c, ferries[0]) - before).toBeCloseTo(1000, 0);
    expect(docOf(c, ferries[0]).crafts[0]!.owner).toBe('acc-1');
  });

  it('a deploy without a vehicle: its ship is a ruin in the same place, and is whole again when the vehicle comes back', async () => {
    const { a, ferries } = await parked([], false);
    const was = docOf(a, ferries[0]);
    const without = await build((defs) => ({ ...defs, vehicles: Object.fromEntries(Object.entries(defs.vehicles).filter(([id]) => id !== FERRY.vehicleId)) }));
    const c = await a.restart(5, { defs: without });
    expect(asideOf(c)).toEqual([]);
    expect(parkedRows(await c.state()).map((r) => r.id).sort()).toEqual([...ferries].sort());
    await c.run(2);
    const d = await c.restart(5, { defs: await loadLibrary() });
    expect(asideOf(d)).toEqual([]);
    expect(docOf(d, ferries[0]).crafts).toEqual(was.crafts);
    await board(d, ferries[0]);
    expect(kgOf(d, ferries[0])).toBeCloseTo(was.crafts[0]!.last!.kg, 6);
  });

  it('a deploy of another flight version: every ship that rests is there, the one in flight is back where it last stood with its owner told, and the next start finds nothing wrong', async () => {
    const { a, ferries, island } = await parked();
    const flown = (await a.state()).pilots.find((p) => p.accountId === 'acc-1')!.vesselId!;
    const crafts = (await a.state()).rows.flatMap((r) => r.crafts.filter((c) => c.command).map((c) => c.craftId)).sort();
    a.stored.islands.get(island)!.flight = '1.1';

    const b = await a.restart(5);
    expect(b.last('ready')).toMatchObject({ restored: true, islands: [], sweep: { checkpoints: 0 } });
    expect(asideOf(b)).toMatchObject([{ table: 'island_ckpt', key: island, back: expect.arrayContaining([flown]) }]);
    expect(asideOf(b)[0]!.error).toContain('flight version 1.1');
    const state = await b.state();
    expect(state.rows.find((r) => r.id === flown)).toMatchObject({ status: 'passive', islandId: null });
    expect(state.rows.map((r) => r.id)).toEqual(expect.arrayContaining([...ferries]));
    expect(state.rows.flatMap((r) => r.crafts.filter((c) => c.command).map((c) => c.craftId)).sort()).toEqual(crafts);
    expect('hold' in docOf(b, flown).at, 'it stands').toBe(true);

    b.tell({ t: 'open', session: 1, accountId: 'acc-1', callsign: 'ANN', token: 'tok-1', resume: true });
    await b.run(1);
    expect(b.last('opened')).toMatchObject({ ok: true, seat: { vesselId: null } });
    expect(b.messages.get(1)!.flatMap((m) => (m.type === 'notice' ? [m.text] : []))).toContainEqual(expect.stringMatching(/After a restart of the server Flown is back where it last rested on Earth/));

    const c = await b.restart(5);
    expect(asideOf(c)).toEqual([]);
  });

  it('a ship someone sits in on her orbit is back on that orbit after a deploy of another flight version', async () => {
    const { a, others } = await parked([{ form: 'vehicles', orbit: orbit(200), crafts: [{ ...FERRY, ownerId: 'acc-1', name: 'Hers' }] }], false);
    const id = others[0]!;
    const x = await a.restart(1);
    await board(x, id);
    await x.run(5);
    const [island] = [...x.stored.islands.keys()];
    x.stored.islands.get(island!)!.flight = '1.1';
    const b = await x.restart(5);
    expect(asideOf(b)).toMatchObject([{ back: [id], vessels: [] }]);
    const doc = docOf(b, id).at as { r: number[] };
    await board(b, id, 2);
    await b.run(1);
    const again = docOf(b, id).at as { r: number[] };
    expect(Math.hypot(...again.r)).toBeCloseTo(Math.hypot(...doc.r), -3);
  });

  it.each([['stayed in her seat', false], ['stepped out on the way and took it again', true]])('a ship that burnt off her orbit while her pilot %s is back on that orbit after a deploy of another flight version', async (_, stepsOut) => {
    const { a, id } = await hers(orbit(0, 200_000), 'meridian-lunar', 3);
    const throttle = async (seq: number, to: number): Promise<void> => a.client(1, { type: 'input', samples: [{ seq, applyTick: (await a.liveTick()) + 12, sasHold: null, throttle: to, pitch: 0, yaw: 0, roll: 0, tx: 0, ty: 0, tz: 0 }] });
    await throttle(1, 255);
    await a.run(360);
    await throttle(2, 0);
    await a.run(5);
    if (stepsOut) {
      a.client(1, { type: 'detach', reqId: 2 });
      await a.run(5);
      expect(docOf(a, id).last, 'her coast is no place to go back to, and her document says where one is').toBeTruthy();
      await board(a, id);
    }
    const b = await deployed(a);
    expect(asideOf(b)).toMatchObject([{ vessels: [], back: expect.arrayContaining([id]) }]);
    expect(parkedRows(await b.state()).find((r) => r.id === id)).toMatchObject({ status: 'passive' });
    await b.run(1);
    expect(heightOf(docOf(b, id))).toBeGreaterThan(150);
    expect(heightOf(docOf(b, id))).toBeLessThan(250);
    expect(docOf(b, id).last).toBeUndefined();
    expect(asideOf(await b.restart(5))).toEqual([]);
  });

  it.each([['high above it', 170], ['about to meet it', 345], ['in it', 352]])('a ship that never had an orbit that keeps clear of the air, %s, is still there after a deploy of another flight version', async (_, nu) => {
    const { a, id } = await hers(orbit(nu, 60_000, 1_000_000));
    await a.run(5);
    const b = await deployed(a);
    expect(asideOf(b)).toMatchObject([{ vessels: [], back: expect.arrayContaining([id]) }]);
    await b.run(5);
    expect((await b.state()).rows.some((r) => r.crafts.some((c) => c.name.startsWith('Hers')))).toBe(true);
    await board(b, id, 2);
    const c = await b.restart(5);
    expect(asideOf(c)).toEqual([]);
    expect((await c.state()).rows.some((r) => r.crafts.some((x) => x.name.startsWith('Hers')))).toBe(true);
  });

  it('a ship left in the air with nobody there, whose flight no build here reads, is back where it last stood and is boarded there', async () => {
    const a = await makeRig(null, { rules: 'default', forcedRestS: 5, forcedRestAllS: 5 });
    a.tell({ t: 'open', session: 1, accountId: 'acc-1', callsign: 'ANN', token: 'tok-1', resume: false });
    a.client(1, { type: 'spawn', reqId: 1, request: { vehicleId: 'meridian-lunar', site: 'ka-lae', pad: 'lc-1', slot: { kind: 'live' }, name: 'Flown' } });
    await a.run(0.5);
    const t0 = await a.liveTick();
    a.client(1, { type: 'input', samples: [{ seq: 1, applyTick: t0 + 12, sasHold: null, throttle: 255, pitch: 0, yaw: 0, roll: 0, tx: 0, ty: 0, tz: 0 }] }, { type: 'command', cmdId: 7, tick: t0 + 12, command: { kind: 'stage' } });
    // (Until it is clear of its pad: one that is not goes back to the hangar with its pilot.)
    await a.run(65);
    const id = (await a.state()).pilots[0]!.vesselId!;
    a.client(1, { type: 'detach', reqId: 2 });
    await a.run(0.5);
    a.tell({ t: 'lost', session: 1, over: true });
    for (let k = 0; k < 60 && a.stored.vessels.get(id)!.status !== 'passive'; k++) await a.run(1);
    expect(a.stored.vessels.get(id)).toMatchObject({ status: 'passive', clockId: null, state: { kind: 'conic' } });

    a.tell({ t: 'freeze', reason: 'drain' });
    await a.run(0.2);
    // (The bytes of its flight are those of a build that wrote them otherwise.)
    const far = a.stored.rows.get('far')!;
    far.set(id, (far.get(id) as FarRow).map((x, i) => (i === 10 ? 'AAAA' : x)));
    const b = await a.restart(5);
    expect(asideOf(b)).toMatchObject([{ table: 'far', key: id, vessels: [], back: [id] }]);
    expect((await b.state()).rows.find((r) => r.id === id)).toMatchObject({ status: 'passive', islandId: null });
    expect('hold' in docOf(b, id).at, 'it stands').toBe(true);
    await board(b, id, 2);
    await b.run(5);
    expect((await b.state()).rows.find((r) => r.id === id)).toMatchObject({ status: 'attended' });
    expect(asideOf(await b.restart(5))).toEqual([]);
  });

  it('of a ship in flight whose document cannot be read either, the operator is told and the store keeps it; one whose flight goes on gets a new one', async () => {
    const { a, id } = await hers(orbit(0));
    await a.run(5);
    const doc = JSON.stringify({ ...docOf(a, id), format: 99 });
    a.stored.parked.set(id, doc);
    const same = await a.restart(5);
    expect(asideOf(same)).toEqual([]);
    expect(same.logged).toContainEqual(expect.objectContaining({ event: 'document-unread', vesselId: id }));
    await same.run(2);
    expect(docOf(same, id).format).toBe(1);

    same.tell({ t: 'freeze', reason: 'drain' });
    await same.run(0.2);
    same.stored.parked.set(id, doc);
    for (const island of same.stored.islands.values()) island.flight = '1.1';
    const b = await same.restart(5);
    expect(asideOf(b)).toMatchObject([{ table: 'island_ckpt', vessels: [id], back: [] }]);
    expect(unpack(asideOf(b)[0]!.data)).toMatchObject({ parked: [{ id, doc, error: expect.stringContaining('has format 99') }] });
  });

  it('a document cut short and a damaged island are set aside with everything the store held of them; the universe opens, the other ships are there, the flight stands where it last stood, and the next start finds nothing wrong', async () => {
    const { a, ferries, island } = await parked();
    const checkpoint = a.stored.islands.get(island)!.checkpoint!;
    const flown = (await a.state()).pilots.find((p) => p.accountId === 'acc-1')!.vesselId!;
    const cut = a.stored.parked.get(ferries[0])!.slice(0, 200);
    a.stored.parked.set(ferries[0], cut);
    const damaged = checkpoint.bytes!.slice();
    for (let i = 8; i < 40; i++) damaged[i] = damaged[i]! ^ 0xff;
    a.stored.islands.get(island)!.checkpoint = { ...checkpoint, bytes: damaged };

    const b = await a.restart(5);
    expect(b.last('ready')).toMatchObject({ restored: true, islands: [] });
    expect(asideOf(b)).toMatchObject([
      { table: 'parked', key: ferries[0], vessels: [ferries[0]], back: [] },
      { table: 'island_ckpt', key: island, back: expect.arrayContaining([flown]) },
    ]);
    // What was kept is what the store held: said before the batch that takes the ship out.
    expect(unpack(asideOf(b)[0]!.data)).toMatchObject({ vessels: [{ vesselId: ferries[0] }], parked: [{ id: ferries[0], doc: cut }] });
    expect(unpack(asideOf(b)[1]!.data)).toMatchObject({ island: { checkpoint: { islandId: island, bytes: damaged } } });
    expect(b.said.findIndex((m) => m.t === 'setAside')).toBeLessThan(b.said.findIndex((m) => m.t === 'batch'));

    await b.run(1);
    const rows = (await b.state()).rows.map((r) => r.id);
    expect(rows).toEqual(expect.arrayContaining([ferries[1], ferries[2], flown]));
    expect(rows).not.toContain(ferries[0]);

    b.tell({ t: 'open', session: 1, accountId: 'acc-2', callsign: 'BOB', token: 'tok-2', resume: false });
    b.client(1, { type: 'spawn', reqId: 2, request: { vehicleId: 'meridian-lunar', site: 'ka-lae', pad: 'lc-1', slot: { kind: 'live' }, name: 'Again' } });
    await b.run(90);
    expect(b.seat(1, 2), 'the pad it came back to is free again').toMatchObject({ result: { ok: true } });

    const c = await b.restart(5);
    expect(asideOf(c)).toEqual([]);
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
    expect((await broken.state()).rows.some((r) => r.crafts.some((c) => c.name === 'Flown')), 'the ship is not lost with it').toBe(true);
    expect(broken.last('ready')!.islands).toEqual([]);
  });

  it('a docked assembly at rest opens after a restart with its three craft', async () => {
    const { a, others } = await parked([{ form: 'vehicles', orbit: orbit(200), crafts: [{ vehicleId: 'solstice-atoll', stagesAlreadyFired: 4, ownerId: null }, { ...FERRY }, { vehicleId: 'solstice-pelican', stagesAlreadyFired: 4, ownerId: null }] }]);
    const assembly = others[0]!;
    const before = a.stored.parked.get(assembly)!;
    const b = await a.restart(5);
    // Four documents at rest (the three ferries and the assembly of three craft), that of the flight, and its checkpoint:
    // nothing refused, the restore exact.
    const ready = b.last('ready')!;
    expect(ready.sweep).toMatchObject({ refused: [], checkpoints: 1 });
    expect(ready.sweep!.vessels).toBeGreaterThanOrEqual(5);
    expect(ready.restoredInexact).toEqual([]);
    const row = (await b.state()).rows.find((r) => r.id === assembly)!;
    expect(row.crafts).toHaveLength(3);
    expect(docOf(b, assembly)).toMatchObject({ crafts: [{ parts: expect.anything() }, {}, {}], links: [{}, {}] });
    expect(b.stored.parked.get(assembly)).toBe(before);
  });

  it('a checkpoint written under another library decodes to the island that was written; one of another codec version or cut short is refused and named', async () => {
    // The recorded island (tests/unit/sim-island/fixtures) names its frozen vehicles, so the sweep runs on those.
    const defs = fixtureLibrary(await loadLibrary());
    const deps = { defs, system: createBodySystem(defs), terrain: flatTerrain(defs), rules: DEFAULT_UNIVERSE_RULES };
    const bytes = new Uint8Array(fs.readFileSync(path.join(fixtures, 'island-v13-inputs.bin')));
    const written = decodeIsland(deps, bytes);
    const sweepOf = (checkpoint: Uint8Array): ReturnType<typeof decodeSweep> => {
      const stored: StoredUniverse = emptyStored();
      stored.islands.set('i-1', { checkpoint: { islandId: 'i-1', epoch: 1, tick: written.tick, journalSeq: 0, bytes: checkpoint, host: null }, journal: [] });
      return decodeSweep(defs, stored, deps, () => 0);
    };
    expect(sweepOf(bytes)).toMatchObject({ checkpoints: 1, vessels: 0, refused: [] });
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

/**
 * THE DECODE SWEEP AT START (docs/ARCHITECTURE.md 7.2, 15.4; server/shard/decodeSweep.ts; the brief's row), on a
 * real `ShardCore` restarted from what its store held: a store with a vessel WRITTEN BY THE PREVIOUS CODEC
 * VERSION (a blob of the released corpus, tests/unit/sim-vessel/corpus) and read UNDER A CHANGED PART DEFINITION
 * (a deploy that gave a capsule a second light, with its entry in the migration registry) OPENS AFTER MIGRATION,
 * the sweep saying what it brought forward; the same store without the registry's entry, and a store with A
 * PLANTED UNDECODABLE ROW (a vessel's bytes cut short; an island checkpoint's bytes damaged), KEEP THE LOBBY
 * CLOSED AND THE ROWS ARE NAMED: no universe is made, nothing is written, a question is answered with the list.
 *
 * AND WHAT THE SWEEP FOUND ON ITS FIRST DAY (the last case; request contact-docking-1): a docked assembly
 * parked by value did not decode from the store. It does since contact-docking's 505f6c08, and the case holds
 * the opening (request server-persistence-7).
 *
 * In the unit rig (the store is the storage contract's reference rules); the same sweep runs in the isolate of
 * the game process on what Postgres held.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { DefLibrary, PartDef } from '@/core/contracts/defs';
import { CODEC_VERSION, insertModule, MigrationRegistry, partFingerprint, readHeader } from '@/sim/vessel';
import { DEFAULT_UNIVERSE_RULES } from '@/core/contracts/net';
import type { StoredUniverse } from '@/core/contracts/universe';
import { hashLibrary } from '@/core/defs/hash';
import { createBodySystem } from '@/sim/bodies/bodySystem';
import { decodeIsland, ISLAND_CODEC_VERSION, islandHash } from '@/sim/island';
import { emptyStored } from '@/universe/stored';
import type { Seed } from '../../../server/link/messages';
import { decodeSweep } from '../../../server/shard/decodeSweep';
import { flatTerrain, loadLibrary } from '../session/fixtures';
import { fixtureLibrary } from '../sim-island/fixtureDefs';
import { makeRig, type Rig } from './rig';

const corpus = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'sim-vessel', 'corpus');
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

describe('the decode sweep at start (ARCHITECTURE 7.2, 15.4)', () => {
  it('a store written by the previous codec version and read under a changed part definition OPENS AFTER MIGRATION; without the registry\'s entry the lobby stays closed and the vessels are named', async () => {
    // (No flight in this store: an island checkpoint is decoded through the RELEASED registry alone, `decodeIsland`
    // takes no other, and the flown vehicle carries the capsule this case changes; the next case has the checkpoint.)
    const { a, ferries } = await parked([], false);
    // What the store holds of them: each parked vessel by value.
    for (const id of ferries) expect(readHeader(a.stored.dyn.get(id)!).version, `the store holds ${id} by value`).toBe(CODEC_VERSION);

    // THE PREVIOUS CODEC VERSION: the second ferry's bytes are a blob the build before wrote (the released corpus).
    const old = new Uint8Array(fs.readFileSync(path.join(corpus, `coasting.v${CODEC_VERSION - 1}.bin`)));
    expect(readHeader(old).version).toBe(CODEC_VERSION - 1);
    a.stored.dyn.set(ferries[1], old);
    // THE SAME LIBRARY: the store opens, the sweep having decoded every vessel and the checkpoint.
    const same = await a.restart(5);
    expect(same.last('ready')).toMatchObject({ restored: true, sweep: { ok: true, vessels: 3, checkpoints: 0, refused: [], migrated: [] } });
    expect(same.last('ready')!.sweep!.versions).toEqual({ [String(CODEC_VERSION)]: 2, [String(CODEC_VERSION - 1)]: 1 });

    // A DEPLOY THAT CHANGED A PART DEFINITION: the ferry's capsule has a second light.
    const defs = await loadLibrary();
    const was = defs.parts['kestrel-capsule']!;
    const now: PartDef = { ...was, modules: [...was.modules, was.modules.find((m) => m.type === 'light')!] };
    expect(partFingerprint(now)).not.toBe(partFingerprint(was));
    const changed: DefLibrary = { ...defs, parts: { ...defs.parts, [now.id]: now } };
    const migrations = new MigrationRegistry([{ defId: now.id, from: partFingerprint(was), to: partFingerprint(now), describe: 'a second light added', migrate: (saved, def) => insertModule(saved, def, def.modules.length - 1) }]);
    // THE SWEEP'S VERDICT ON THAT STORE, with the entry in the registry: it opens, and what was brought forward is
    // said: every ferry, each capsule by its step. (The sweep itself is called here: a
    // restore decodes through the RELEASED registry alone, `UniverseHost` takes no other, so a universe under a
    // registry of a test's cannot be made; in a build the registry is one, the sweep's and the restore's.)
    const verdict = decodeSweep(changed, hashLibrary(changed), a.stored, { defs: changed, system: createBodySystem(changed), terrain: flatTerrain(changed), rules: DEFAULT_UNIVERSE_RULES }, () => 0, migrations);
    expect(verdict).toMatchObject({ ok: true, vessels: 3, checkpoints: 0, refused: [], refusedCount: 0, otherLibrary: 3 });
    // (All three: THE BLOB OF THE PREVIOUS CODEC VERSION carries that capsule too, and is read and brought forward in one decode.)
    expect(verdict.migrated.map((m) => m.key).sort()).toEqual([...ferries].sort());
    for (const m of verdict.migrated) expect(m.parts.map((p) => [p.defId, p.steps])).toEqual([['kestrel-capsule', ['a second light added']]]);

    // THE SAME DEPLOY WITHOUT THE ENTRY: the lobby stays closed, and the three vessels are named with their part.
    const c = await a.restart(5, { defs: changed });
    expect(c.last('ready')).toBeUndefined();
    const closed = c.last('closed')!;
    expect(closed.sweep).toMatchObject({ ok: false, refusedCount: 3, vessels: 0, checkpoints: 0 });
    expect(closed.sweep.refused.map((r) => [r.table, r.key]).sort()).toEqual(ferries.map((id) => ['vessel_dyn', id]).sort());
    for (const r of closed.sweep.refused) expect(r.error).toMatch(/definition "kestrel-capsule" was [0-9a-f]{16} when this was written and is [0-9a-f]{16} now/);

    // THE LOBBY OF THE SAME LIBRARY IS OPEN: a session is taken and a document answered.
    same.tell({ t: 'open', session: 1, accountId: 'acc-9', callsign: 'NEW', token: 'tok-9', resume: false });
    await same.run(0.3);
    expect(same.last('opened')).toMatchObject({ ok: true });
    expect((await same.ask<{ lobby: { passive: number } }>('status')).lobby.passive).toBe(3);
  });

  it('A PLANTED UNDECODABLE ROW KEEPS THE LOBBY CLOSED AND IS NAMED: a vessel\'s bytes cut short and an island checkpoint damaged; no universe is made, nothing is written, a question is answered with the list; the rows put right, the same store opens', async () => {
    const { a, ferries, island } = await parked();
    const vessel = a.stored.dyn.get(ferries[0])!;
    const checkpoint = a.stored.islands.get(island)!.checkpoint!;
    const whole = checkpoint.bytes!;
    a.stored.dyn.set(ferries[0], vessel.slice(0, Math.floor(vessel.length / 2)));
    const damaged = whole.slice();
    for (let i = 8; i < 40; i++) damaged[i] = damaged[i]! ^ 0xff;
    checkpoint.bytes = damaged;
    const seqBefore = a.stored.seq;

    const b = await a.restart(5);
    expect(b.last('ready')).toBeUndefined();
    const closed = b.last('closed')!;
    expect(closed.sweep.ok).toBe(false);
    expect(closed.sweep.refused.map((r) => [r.table, r.key])).toEqual([['vessel_dyn', ferries[0]], ['island_ckpt', island]]);
    for (const r of closed.sweep.refused) expect(r.error.length).toBeGreaterThan(10);
    expect(b.logged.map((l) => l.event)).toEqual(['decode-sweep-refused']);
    // NO UNIVERSE: a socket's session is not opened, a question is answered with the list, nothing is written.
    b.tell({ t: 'open', session: 1, accountId: 'acc-1', callsign: 'ANN', token: 'tok-1', resume: true });
    await b.run(0.3);
    expect(b.last('opened')).toBeUndefined();
    expect(await b.ask<{ closed: boolean; sweep: { refused: unknown[] } }>('state')).toMatchObject({ closed: true, sweep: { refused: closed.sweep.refused } });
    expect(b.said.filter((m) => m.t === 'batch')).toEqual([]);
    expect(a.stored.seq).toBe(seqBefore);

    // THE ROWS PUT RIGHT: the same store opens, the flight where the drain left it.
    a.stored.dyn.set(ferries[0], vessel);
    checkpoint.bytes = whole;
    const c = await a.restart(5);
    expect(c.last('ready')).toMatchObject({ restored: true, sweep: { ok: true, vessels: 3, checkpoints: 1 } });
    expect(c.last('ready')!.islands.map((i) => i.islandId)).toContain(island);
  });

  it('A DOCKED ASSEMBLY PARKED BY VALUE OPENS AFTER THE SWEEP (what the sweep found on its first day, request contact-docking-1, mended by contact-docking\'s 505f6c08; request server-persistence-7): the assembly is among the vessels the sweep decoded, nothing is refused, and its three craft are there', async () => {
    // (Until 505f6c08 the vessel codec refused a docked port's `peer`, and this case held the refusal: a lobby with
    // a parked assembly stayed closed. A docked port decodes now; the rollout row's parked assembly can be restarted.)
    const { a, others } = await parked([{ form: 'vehicles', orbit: orbit(200), crafts: [{ vehicleId: 'solstice-atoll', stagesAlreadyFired: 4, ownerId: null }, { ...FERRY }, { vehicleId: 'solstice-pelican', stagesAlreadyFired: 4, ownerId: null }] }]);
    const assembly = others[0]!;
    expect(a.stored.dyn.has(assembly)).toBe(true);
    const b = await a.restart(5);
    expect(b.last('closed'), 'the store with a docked assembly opens').toBeUndefined();
    // Four vessels by value (the three ferries and the assembly of three craft) and the flight's checkpoint:
    // nothing refused, nothing brought forward, the restore exact.
    const ready = b.last('ready')!;
    expect(ready.sweep).toMatchObject({ ok: true, refused: [], vessels: 4, checkpoints: 1 });
    expect(ready.restoredInexact).toEqual([]);
    const row = (await b.state()).rows.find((r) => r.id === assembly)!;
    expect(row.crafts).toHaveLength(3);
    // The vessel as the store holds it after the restart is the one that was parked, to the byte.
    expect(Buffer.from(b.stored.dyn.get(assembly)!).equals(Buffer.from(a.stored.dyn.get(assembly)!))).toBe(true);
  });

  /**
   * A ROLLOUT THAT MOVES BOTH THE ISLAND CODEC'S VERSION AND THE DEFINITIONS' HASH, AT THE SWEEP (the row "the
   * rollout case with the version-1 island fixture"; contact-docking's tests/unit/sim-island/fixtures: EVERY
   * VERSION'S BLOB - 2aabb258's of version 1, written under the library hash 57d396c1188fa094, 035df847's of version
   * 2 under 68b519d6c1dd68f9, and the blobs of versions 3, 4 and 5 each written by the export of the last commit of
   * its version (e3c6f58b, b4b5bd3a, 2ae6d958) under 9cb0e3f572d39847, 6a00d79bbad80f1f and 4332b4bf247c7dc1; this
   * build's library hash is none of them; island-v5b (13500671: a helm passed by rule, protections at the cap, retired
   * ids, a clearing pair, queued inputs of eleven kinds) beside v5; and island-v6, THIS build's version written under
   * the frozen definitions by d4ae7194's export, read as a ROUND TRIP: decoded and written again, it is the blob). THE
   * BUILD'S PARTS AND VEHICLES ARE THE FIXTURES' FROZEN ONES (`fixtureLibrary`: tests/unit/sim-island/fixtureDefs.ts,
   * the definitions the blobs name as the library of 2ae6d958 held them; the bodies and the rest live): a product
   * vehicle's change since (c9b6ff59's Kestrel LF) is not what this case is about. WHAT A STORE KEEPS
   * OF AN ISLAND CHECKPOINT IS ITS BYTES (`IslandCheckpoint`: no hash beside them; Postgres' `island_ckpt` writes
   * `codec_version` and `defs_hash` and nothing reads either: the blob's own header states both), and the sweep
   * decides by what decodes. So, OF EACH: THE OLD CHECKPOINT DECODES AND THE LOBBY IS NOT HELD CLOSED FOR ITS
   * VERSION NOR FOR ITS HASH; the island is the one that was written, and from here it hashes as this build's
   * body of it, WHICH NEED NOT BE THE HASH THE OLD BUILD SAID OF IT: a compare of an island across two builds is made
   * after decoding, never between the two builds' own words. (The words differ where the label differs - each
   * member's vessel blob in the body names its library - and where the codec step is about the island; an island
   * with no seat has version 8's body in version 9: builder 20, at the lead's word.) AND THE LOBBY STAYS CLOSED WITH THE CHECKPOINT NAMED
   * where the blob is of a version this build does not read, or does not decode whole.
   * (The sweep alone, on a store that holds nothing but the checkpoint: the fixture is an island of a scene of
   * its own, and no store exists around it: the hand-off says what a restore through a shard still needs.)
   */
  it('A ROLLOUT THAT MOVES BOTH THE ISLAND CODEC AND THE DEFINITIONS\' HASH: a checkpoint of every island codec version there is a fixture of (1 to this build\'s), each written under another library hash than the product\'s, is decoded by this build\'s sweep, nothing is refused, and each is the island that was written - COMPARED AFTER DECODING, never by the two builds\' words (this build\'s word differs from the old where the label of the library differs; a codec step alone need not change an island\'s body); a checkpoint of a version this build does not read, or cut short, keeps the lobby closed and is named', async () => {
    const dir = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'sim-island', 'fixtures');
    const live = await loadLibrary();
    const defs = fixtureLibrary(live);
    const deps = { defs, system: createBodySystem(defs), terrain: flatTerrain(defs), rules: DEFAULT_UNIVERSE_RULES };
    // EVERY FIXTURE THERE IS (island-v<N>[x].bin: versions 1 to 5 at least, island-v5b beside v5; a later one is read as
    // soon as its blob is in the directory). One of THIS build's version is a round trip (below), every older one a rollout.
    const fixtures = fs.readdirSync(dir).flatMap((f) => { const m = /^island-(v(\d+)[a-z]?)\.bin$/.exec(f); return m ? [{ name: m[1]!, version: Number(m[2]) }] : []; }).sort((a, b) => a.version - b.version || (a.name < b.name ? -1 : 1));
    const versions = [...new Set(fixtures.map((f) => f.version))];
    expect(versions.slice(0, 5)).toEqual([1, 2, 3, 4, 5]);
    expect(Math.max(...versions)).toBeLessThanOrEqual(ISLAND_CODEC_VERSION);
    console.log(`the rollout case reads ${fixtures.map((f) => f.name).join(', ')} (this build writes version ${ISLAND_CODEC_VERSION})`);
    for (const { name, version } of fixtures) {
      const bytes = new Uint8Array(fs.readFileSync(path.join(dir, `island-${name}.bin`)));
      const record = JSON.parse(fs.readFileSync(path.join(dir, `island-${name}.json`), 'utf8')) as { codecVersion: number; defsHash: string; at: { tick: number; members: { id: string }[] } } & Record<string, unknown>;
      const oldBodyHash = record[`hashOfVersion${version}Body`] as string;
      // WHAT MOVED: the blob's version is this build's or an older one (older: the version moved), and its library hash
      // is not the product's of today. (A blob of this build's version written under the frozen definitions themselves -
      // island-v6, d4ae7194's - is this build's island: written again, it is the blob.)
      expect([record.codecVersion, bytes[4], bytes[5]]).toEqual([version, version, 0]);
      expect(ISLAND_CODEC_VERSION).toBeGreaterThanOrEqual(record.codecVersion);
      expect(record.defsHash).not.toBe(hashLibrary(live));
      const thisBuilds = record.codecVersion === ISLAND_CODEC_VERSION && record.defsHash === hashLibrary(defs);
      const storeOf = (checkpoint: Uint8Array): StoredUniverse => {
        const stored = emptyStored();
        stored.islands.set('i-rollout', { checkpoint: { islandId: 'i-rollout', epoch: 1, tick: record.at.tick, journalSeq: 0, bytes: checkpoint, host: null }, journal: [] });
        return stored;
      };
      const sweep = decodeSweep(defs, hashLibrary(defs), storeOf(bytes), deps, () => 0);
      expect(sweep).toMatchObject({ ok: true, checkpoints: 1, vessels: 0, refusedCount: 0, refused: [], bytes: bytes.length });
      // IT IS THE ISLAND THAT WAS WRITTEN (its tick, its members), and its hash from here is this build's body's.
      const island = decodeIsland(deps, bytes);
      expect(island.tick).toBe(record.at.tick);
      expect(island.members.map((m) => m.vessel.id)).toEqual(record.at.members.map((m) => m.id));
      const anew = island.encode();
      expect([anew[4], anew[5]]).toEqual([ISLAND_CODEC_VERSION, 0]);
      expect(islandHash(bytes)).toBe(oldBodyHash);
      expect(island.hash()).toBe(islandHash(anew));
      // A COMPARE OF AN ISLAND ACROSS TWO BUILDS IS MADE AFTER DECODING, never between the two builds' own words: what this
      // build writes of the old island, read again by this build, is the island it read from the old blob - the same
      // bytes and the same word again - whatever the old build's word was.
      const again = decodeIsland(deps, anew);
      expect(again.hash()).toBe(island.hash());
      expect(Buffer.from(again.encode()).equals(Buffer.from(anew))).toBe(true);
      if (thisBuilds) expect(Buffer.from(anew).equals(Buffer.from(bytes))).toBe(true);
      // WHY THE TWO WORDS DIFFER, BY ITS CAUSE AND NOT BY THE VERSION's NUMBER: THE LABEL - every member's vessel blob inside
      // the body names the library it was written under (`encodeVessel`'s `defsHash`), so an island written under another
      // library is another body, and its word another word. A codec step alone need not change an old island's body: it
      // changes the bodies of the islands it is about (version 9 drops a seat's tick of an outage, 857877c1 - an island with
      // no seat has version 8's body to the byte), so no line here says a version's step changed this blob's body.
      // (Until builder 20 this line read "else the word differs", which held for island-v8 only by its label.)
      else if (record.defsHash !== hashLibrary(defs) && record.at.members.length > 0) expect(island.hash(), `${name}: written under the library ${record.defsHash}, its members' blobs name it`).not.toBe(oldBodyHash);
      // (And the checkpoint this build writes of it sweeps as every other.)
      expect(decodeSweep(defs, hashLibrary(defs), storeOf(anew), deps, () => 0)).toMatchObject({ ok: true, checkpoints: 1, refusedCount: 0 });
      // A VERSION THIS BUILD DOES NOT READ: the lobby stays closed, the checkpoint named with the codec's sentence.
      const later = bytes.slice();
      later[4] = ISLAND_CODEC_VERSION + 1;
      const unread = decodeSweep(defs, hashLibrary(defs), storeOf(later), deps, () => 0);
      expect(unread).toMatchObject({ ok: false, checkpoints: 0, refusedCount: 1 });
      expect(unread.refused[0]).toMatchObject({ table: 'island_ckpt', key: 'i-rollout' });
      expect(unread.refused[0]!.error).toMatch(new RegExp(`version ${ISLAND_CODEC_VERSION + 1} is not one this build reads`));
      // CUT SHORT (a row that was not written whole): closed and named.
      const cut = decodeSweep(defs, hashLibrary(defs), storeOf(bytes.slice(0, bytes.length - 9)), deps, () => 0);
      expect(cut).toMatchObject({ ok: false, checkpoints: 0, refusedCount: 1 });
      expect(cut.refused[0]).toMatchObject({ table: 'island_ckpt', key: 'i-rollout' });
    }
  });
});

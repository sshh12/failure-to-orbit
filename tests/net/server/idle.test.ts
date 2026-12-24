/**
 * THE IDLE STATE, THE WARM LEVEL (server/shard/ground.ts), on the host stack, combined
 * shape, one isolate, asserted from the game process's own metrics (`/ops.json`):
 *
 *   a busy server's Deploy (a second pilot on a site whose pads are held), then both pilots give their craft up
 *   and leave; when nothing has flown, nobody was connected and no vessel was on a clock for the interval the
 *   shard RESTS: no island, no session, no tick timer (its passes are the heartbeat's), the launch bodies'
 *   pyramids resident and nothing else of the terrain; the process's CPU and working set over the spell; and
 *   THE FIRST DEPLOY AFTER THE SPELL against the busy one.
 *
 * The interval is the game role's setting, shortened for the suite; the spell is `IDLE_SPELL_S` (60 s by default;
 * 600 for the one real ten-minute number):
 *
 *   STACK_NAME=fto-server-persistence NET=1 STACK_GAME_IDLE_LEVEL=warm STACK_GAME_IDLE_RELEASE_S=20 npm run stack -- --fresh -- npx vitest run tests/net/server/idle.test.ts
 *
 * AN EXPIRY THAT FELL DUE DURING THE SPELL IS APPLIED BEFORE THE FIRST DOCUMENT IS ANSWERED (the idle row's last
 * sentence), with `IDLE_EXPIRY=1` ON THE STAGING RULES (their retention table runs 1,440 times faster: 5 s for
 * debris): when the last pilot has left, THE SEEDING STEP (`POST /ops/seed`) parks a ship of nobody's, an assembly
 * of three craft of nobody's (both by value: anybody's to claim, whatever their age) and a piece of debris; the shard
 * rests with them; after the spell, in which nobody asked, all are still rows; the first census is answered with
 * the ships and WITHOUT the debris, the sweep having run first, gone with reason `expired`; the shard is still at rest:
 *
 *   STACK_NAME=fto-server-persistence NET=1 IDLE_EXPIRY=1 STACK_GAME_IDLE_LEVEL=warm STACK_GAME_IDLE_RELEASE_S=20 npm run stack -- --fresh --rules=staging -- npx vitest run tests/net/server/idle.test.ts
 *
 * NOT IN IT: the light level (no isolate: ./asleep.test.ts), a fate inside the spell, the
 * pinned image's cgroup number. The numbers: out/scratch/server-persistence/idle.json (idle-expiry.json with `IDLE_EXPIRY=1`).
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { decodeDocument } from '@/net';
import { loadLibrary, repoRoot } from '../../../tools/sim/realWorld';
import { WireClient } from './client';
import { lastLogged, ops, SCENARIO, seed, type Ops } from './script';
import { endpoints, servedCommit, sleep, until } from './stack';

const SPELL_S = Number(process.env.IDLE_SPELL_S ?? 60);
const RELEASE_S = Number(process.env.STACK_GAME_IDLE_RELEASE_S ?? 600);
/** The expiry part: seeded debris whose retention ends inside the spell (the staging rules), among ships that have none. */
const EXPIRY = process.env.IDLE_EXPIRY === '1';
const mb = (bytes: number): number => Math.round((bytes / 2 ** 20) * 10) / 10;

describe('the idle state at the warm level: combined shape, host stack', () => {
  it('the shard rests after the interval; no tick timer, the launch bodies\' pyramids alone; CPU and working set over the spell; the first Deploy after it', async () => {
    const report: Record<string, unknown> = { where: 'host stack (Windows host Node processes, embedded Postgres 18), combined shape, one isolate, idleLevel warm', commit: servedCommit(), idleReleaseS: RELEASE_S, spellS: SPELL_S };
    const file = path.join(repoRoot, 'out', 'scratch', 'server-persistence', EXPIRY ? 'idle-expiry.json' : SPELL_S >= 600 ? 'idle-600.json' : 'idle.json');
    const write = (): void => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify(report, null, 1)}\n`);
    };
    const defs = await loadLibrary();
    const scenario = defs.scenarios[SCENARIO]!;
    const site = defs.sites[scenario.site]!;
    const launchBodies = [...new Set(Object.values(defs.sites).map((s) => s.bodyId))].sort();
    const health = (await (await fetch(`${endpoints().api[0]}/healthz`)).json()) as { buildId: string };
    await until('the game process active', async () => (await ops()).state === 'active', 60_000, 200);
    const first = await ops();
    report.rules = first.rules;

    /** A new account connects and deploys on `pad`: how long the socket took to be online, and the Deploy from the request to the island in the client's hands. */
    const deploy = async (tag: string, pad: string): Promise<{ client: WireClient; vesselId: string; onlineMs: number; deployMs: number }> => {
      const client = await WireClient.create(`${tag}${Date.now() % 100000}`, health.buildId, first.defsHash);
      client.connect();
      const onlineMs = await client.untilOnline(15_000);
      const enters = client.counts.get('islandEnter') ?? 0;
      const t0 = performance.now();
      const seat = await client.spawn({ vehicleId: scenario.vehicle, site: site.id, pad, slot: { kind: 'live' }, name: tag });
      expect(seat, `${tag} on ${site.id}/${pad}`).toMatchObject({ ok: true });
      await until(`the island of ${tag} in its client's hands`, () => (client.counts.get('islandEnter') ?? 0) > enters, 10_000, 2);
      return { client, vesselId: (seat as { vesselId: string }).vesselId, onlineMs, deployMs: performance.now() - t0 };
    };
    /** The pilot gives its craft up (it stands on its pad) and its socket closes. */
    const leave = async (d: { client: WireClient; vesselId: string }): Promise<void> => {
      await until('the account\'s ships', () => d.client.of('ships').some((m) => m.ships.some((s) => s.vesselId === d.vesselId)), 15_000, 50);
      const craftId = d.client.of('ships').at(-1)!.ships.find((s) => s.vesselId === d.vesselId)!.craftId;
      const before = d.client.of('commandResult').length;
      d.client.scrap(craftId);
      await until('the answer to it', () => d.client.of('commandResult').length > before, 10_000, 20);
      d.client.stop();
    };

    // A BUSY SERVER'S DEPLOY: the first pilot's request brings the site's pads in; the second finds them held.
    const pads = [scenario.pad!, ...site.pads.map((p) => p.id).filter((id) => id !== scenario.pad)];
    const one = await deploy('IDLEA', pads[0]!);
    const two = await deploy('IDLEB', pads[1]!);
    // (The shard's metrics are a sample a second: the one that was made with both pilots seated.)
    let busy = await ops();
    await until('the metrics of the busy shard', async () => ((busy = await ops()), busy.shard!.sessions === 2 && busy.shard!.ground.sites.length > 0), 10_000, 300);
    expect(busy.shard!.ground).toMatchObject({ awake: true, sites: [site.id] });
    report.busy = { firstOnTheSite: { onlineMs: Math.round(one.onlineMs), deployMs: Math.round(one.deployMs) }, onAHeldSite: { onlineMs: Math.round(two.onlineMs), deployMs: Math.round(two.deployMs) }, rssMB: mb(busy.memory.rssBytes), terrainStoreMB: busy.shard!.terrain ? mb(busy.shard!.terrain.bytes) : null, terrainChargedMB: busy.shard!.terrain ? mb(busy.shard!.terrain.charged) : null, bodies: busy.shard!.terrain ? Object.keys(busy.shard!.terrain.bodies).sort() : null };
    write();

    // EVERYBODY LEAVES. Nothing flies, nobody is connected, and when no vessel is on a clock any more the interval runs.
    await leave(one);
    await leave(two);
    let last0: Ops = busy;
    // THE FIXTURES OF THE EXPIRY PART, seeded when the last socket has closed (no session is open from here on, so
    // nothing sweeps until a document is asked for): a ship and a three-craft assembly of nobody's, by value on an
    // orbit of the launch body, and a piece of debris.
    let seeded: { vesselId: string; craftIds: string[]; kind: string }[] = [];
    if (EXPIRY) {
      // (The universe sweeps after an island's step: the craft the pilots gave up are first off their pads.)
      await until('no island and no session', async () => ((last0 = await ops()), (last0.islands ?? []).length === 0 && last0.shard!.sessions === 0), 180_000, 1_000);
      expect(first.rules?.id, 'IDLE_EXPIRY=1 needs the staging rules (--rules=staging): their retention ends inside a spell').toBe('staging');
      const at = (nu: number): { bodyId: string; periapsisAltitude: number; apoapsisAltitude: number; inclinationDeg: number; lanDeg: number; argPeDeg: number; trueAnomalyDeg: number } => ({ bodyId: site.bodyId, periapsisAltitude: 400_000, apoapsisAltitude: 400_000, inclinationDeg: 20, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg: nu });
      seeded = await seed([
        { form: 'vehicles', orbit: at(0), crafts: [{ vehicleId: 'solstice-kestrel', stagesAlreadyFired: 4, ownerId: null, name: 'Parked' }] },
        { form: 'vehicles', orbit: at(60), crafts: [{ vehicleId: 'solstice-atoll', stagesAlreadyFired: 4, ownerId: null }, { vehicleId: 'solstice-kestrel', stagesAlreadyFired: 4, ownerId: null }, { vehicleId: 'solstice-pelican', stagesAlreadyFired: 4, ownerId: null }] },
        { form: 'row', kind: 'debris', crafts: [{ vehicleId: 'solstice-kestrel', ownerId: null, command: false, name: 'Stage' }], massKg: 800, radius: 2, at: { orbit: at(120) } },
      ]);
      expect(seeded.map((s) => s.kind)).toEqual(['ship', 'assembly', 'debris']);
      expect(seeded[1]!.craftIds).toHaveLength(3);
      report.seeded = seeded;
    }
    const tLeft = performance.now();
    let last: Ops = await ops();
    // (What is still due of the two launches first: a shard is up again a minute before its next timer.)
    await until('the shard at rest', async () => ((last = await ops()), last.universe?.resting === true && last.universe.nextDueUpMs === null), (RELEASE_S + 900) * 1000, 2_000);
    report.restAfterTheLastClientS = (performance.now() - tLeft) / 1000;
    // (The metrics of a resting shard are the heartbeat's: wait for one that was made at rest.)
    await until('a metrics sample of the resting shard', async () => ((last = await ops()), last.shard?.ground.awake === false), 120_000, 2_000);
    const rest = last;
    expect(rest.shard).toMatchObject({ idle: true, islands: 0, sessions: 0, ground: { awake: false, sites: [], waiting: 0 } });
    expect(rest.islands).toEqual([]);
    if (rest.shard!.terrain) {
      // ONLY THE LAUNCH BODIES' PYRAMIDS: no other body, no pad, no memo charged.
      expect(Object.keys(rest.shard!.terrain.bodies).sort()).toEqual(launchBodies);
      expect(rest.shard!.terrain.charged).toBe(0);
      expect(rest.shard!.terrain.bytes).toBe(launchBodies.reduce((n, id) => n + rest.shard!.terrain!.bodies[id]!.bytes, 0));
      expect(rest.shard!.terrain.bytes).toBeLessThan(busy.shard!.terrain!.bytes);
    }
    report.resting = { rssMB: mb(rest.memory.rssBytes), mainHeapMB: mb(rest.memory.heapUsedBytes), isolateHeapMB: mb(rest.shard!.heapUsedBytes), terrainStoreMB: rest.shard!.terrain ? mb(rest.shard!.terrain.bytes) : null, bodies: rest.shard!.terrain ? Object.keys(rest.shard!.terrain.bodies) : null, restMs: Math.round(rest.shard!.ground.lastRestMs), connections: rest.connections, nextDueUpMs: rest.universe?.nextDueUpMs ?? null };
    write();

    // THE SPELL: nobody asks anything. One reading before and one after (a reading wakes the isolate for its answer).
    await sleep(SPELL_S * 1000);
    const end = await ops();
    const seconds = (end.mainThread.totals.wallMs - rest.mainThread.totals.wallMs) / 1000;
    const passes = end.shard!.passes - rest.shard!.passes;
    const cpuS = (end.cpu.user + end.cpu.system - rest.cpu.user - rest.cpu.system) / 1e6;
    report.spell = { seconds, vCpu: cpuS / seconds, cpuSeconds: cpuS, mainThreadUtilisation: (end.mainThread.totals.activeMs - rest.mainThread.totals.activeMs) / (seconds * 1000), isolatePasses: passes, transactions: end.store.transactions - rest.store.transactions, rssMB: mb(end.memory.rssBytes), stillResting: end.universe?.resting, leaseRenewals: 'one UPDATE every 5 s (LEASE_RENEW_MS)' };
    write();
    expect(end.universe?.resting).toBe(true);
    // NO TICK TIMER: a control tick is 33 ms; the passes of the spell are the heartbeat's and the two readings'.
    expect(passes).toBeLessThanOrEqual(Math.ceil(seconds / 5) + 6);
    expect(cpuS / seconds, 'the game process at rest, vCPU').toBeLessThan(0.02);

    if (EXPIRY) {
      // AFTER THE SPELL, NOBODY HAVING ASKED: every seeded vessel is still a row, the debris past its date, and no sweep ran for a document.
      const ids = seeded.map((s) => s.vesselId).sort();
      const debris = seeded.find((s) => s.kind === 'debris')!.vesselId;
      const kept = ids.filter((id) => id !== debris);
      const rowsBefore = (end.universe!.rows ?? []).filter((r) => ids.includes(r.id));
      expect(rowsBefore.map((r) => r.id).sort()).toEqual(ids);
      for (const r of rowsBefore) {
        expect(r.crafts.every((c) => c.name.endsWith('(seeded)'))).toBe(true);
        if (r.id === debris) expect(r.expiry.atWallMs, `${r.id} is past its date`).toBeLessThan(Date.now());
        else expect(r.expiry.atWallMs, `${r.id} is kept`).toBeNull();
      }
      const docs0 = end.universe!.documents!;
      expect(docs0.sweeps, 'no document was asked for since the seeding, so none swept').toBe(rest.universe!.documents!.sweeps);
      // THE FIRST DOCUMENT, the census of the sphere they are in: answered with the ships and WITHOUT the debris.
      const tDoc = performance.now();
      const res = await fetch(`${endpoints().pub[0]}/census/${site.bodyId}`);
      expect(res.status).toBe(200);
      const census = decodeDocument(new Uint8Array(await res.arrayBuffer()));
      const docMs = performance.now() - tDoc;
      if (!census.ok || census.document.type !== 'censusSnapshot') throw new Error('the census of the launch body did not decode as a snapshot');
      expect(census.document.entries.map((e) => e.vesselId).filter((id) => ids.includes(id)).sort()).toEqual(kept);
      const swept = await ops();
      expect(swept.universe!.documents).toMatchObject({ asked: docs0.asked + 1, sweeps: docs0.sweeps + 1, swept: docs0.swept + 1 });
      expect((swept.universe!.rows ?? []).map((r) => r.id).filter((id) => ids.includes(id)).sort()).toEqual(kept);
      // With its reason, said by the shard and written: the batch left with the answer (the store's sequence moved).
      const said = lastLogged('sweep-before-document') as { removed: { vesselId: string; reason: string }[] };
      expect(said.removed.map((r) => `${r.vesselId}:${r.reason}`).sort()).toEqual([`${debris}:expired`]);
      // (The batch left with the answer; the writer makes it durable within its interval.)
      await until('the batch that holds the removal durable', async () => (await ops()).store.durableSeq > end.store.durableSeq, 5_000, 100);
      // The document did not wake the ground.
      expect(swept.universe!.resting).toBe(true);
      report.expiry = { rules: first.rules, removed: said.removed, firstDocumentMs: Math.round(docMs), rowsBeforeTheDocument: rowsBefore.map((r) => ({ id: r.id, kind: r.kind, rule: r.expiry.rule, pastItsDateByS: r.expiry.atWallMs === null ? null : Math.round((Date.now() - r.expiry.atWallMs) / 1000) })), stillResting: swept.universe!.resting };
      write();
    }

    // THE FIRST DEPLOY AFTER THE SPELL, on the pad the first pilot left.
    const after = await deploy('IDLEC', pads[2] ?? pads[0]!);
    let awake = await ops();
    await until('the metrics of the shard awake again', async () => ((awake = await ops()), awake.shard!.ground.awake && awake.shard!.sessions === 1 && awake.shard!.ground.sites.length > 0), 10_000, 300);
    expect(awake.shard!.ground.wakes).toBeGreaterThanOrEqual(2);
    report.afterTheSpell = { onlineMs: Math.round(after.onlineMs), deployMs: Math.round(after.deployMs), wakeMs: Math.round(awake.shard!.ground.lastWakeMs), siteMs: Math.round(awake.shard!.ground.lastSiteMs), laterThanABusyDeployMs: Math.round(after.deployMs - two.deployMs), laterToOnlineMs: Math.round(after.onlineMs - two.onlineMs) };
    write();
    console.log(JSON.stringify(report, null, 1));
    expect(after.deployMs - two.deployMs, 'the first Deploy after the spell against a busy server\'s, ms').toBeLessThan(3000);
    after.client.stop();
  }, (RELEASE_S + SPELL_S + 1200) * 1000);
});

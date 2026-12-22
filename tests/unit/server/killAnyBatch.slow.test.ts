/**
 * THE LEAD's QUESTION OF 2026-12-15 (review 4 of contact-docking, N2: "can the product's shard die between a report the
 * directory has absorbed and that report's journal write?"), ANSWERED BY THE SHARD'S OWN ORDER AND HELD HERE IN ONE
 * ISOLATE ACROSS A FLIGHT's BIRTHS (not a wreck: see THE SCENE).
 *
 * THE ORDER (each step a line of the product; docs/handoff/server-persistence.md, builder 20's STATE, has the reading):
 *   - a host's report is absorbed by the directory in the same call that steps its island (`UniverseHost` `absorb`), and
 *     every row of the island's journal goes into THE SAME PENDING BATCH as the directory's own writes, in the order made
 *     (`UniverseHost.row` -> `Universe.write`); the batch is cut at a control tick (`UniverseCore.flush`), and the cut
 *     first has the host write what it has not (`hostWrites.write()`: its step runs, its islands' documents with the
 *     tick each stood at, `stands`): A BATCH IS THE DIRECTORY AND ITS ISLANDS AT ONE MOMENT;
 *   - the batch is handed to the single writer, which makes batches durable IN ORDER, whole (`PgStore`), so whatever a
 *     kill leaves in the store is A PREFIX OF WHOLE BATCHES;
 *   - a restore makes the directory and the islands of that prefix, each island replayed through its journal to the
 *     tick it stood at when its last batch was written (`stands`, `replayTail`) - THE DIRECTORY's TICK OF THAT BATCH -
 *     before it reports.
 *   IN ONE ISOLATE (the product's default shape) the directory dies with its host: what it absorbed after the last
 *   batch is lost with the island's part of it, never one without the other. WITH THE ISLANDS IN A WORKER
 *   (`ISLAND_WORKERS=1`, off by default) the host can die while the directory lives, with reports absorbed after the
 *   last batch: the universe's rule for a host that is gone (src/universe/hostGone.ts) takes the dead host's unbatched
 *   writes out of the pending batch (`withdraw`), fences and holds its islands, reads the store once it holds every
 *   batch (`storeHoldsAll`), restores the islands from it in another worker, and THE DIRECTORY FOLLOWS THE ISLAND BACK
 *   (`setBack`, the rows born after the batch rolled back and told `rolledBack`). A store a pass behind a directory that
 *   was NOT told its host is gone - review 4's hand-made state - is not one the product makes.
 *
 * THE SCENE: Ann's ferry (its launch stage fired) seeded on a circular orbit of 400 km, seated, STAGING three times half
 * a second apart - each separation a piece born in her island and told the directory. NOT A WRECK: builder 20 tried two
 * first (two stacks seeded to cross: the seeds' relative motion was nil; a stack entered at the host by value closing at
 * 15 and 30 m/s: it passed through her ferry with no contact - not traced, a question for the island's owner), and
 * the worker shape cannot be given a scene by value (its host is behind the thread).
 *   ONE ISOLATE: THE STORE CUT AT EVERY BATCH, from five batches before the first piece is born to `WRECK_S` seconds
 *   after: every state a kill at any point of a pass can leave (the batches are durable in order and whole). From
 *   each, a shard is made, Ann resumes, and it flies two seconds: NO THROW, NO BIRTH REFUSED, nothing restored
 *   inexactly, every vessel of an island a row of the directory.
 *   THE ISLANDS IN A WORKER (the hostGone path) are not flown here: tests/unit/server/split.test.ts kills a worker
 *   with a pass under way in an ascent, and the universe's restore lane with shared hosts kills hosts in process.
 */
import { describe, expect, it } from 'vitest';
import type { UniverseHost } from '@/universe/host';
import { applyBatch, emptyStored } from '@/universe/stored';
import type { FromShard, Seed } from '../../../server/link/messages';
import type { SessionInput } from '../../../server/db/store';
import { makeRig, type Rig } from './rig';

const VEHICLE = 'solstice-kestrel';
const NODE_NU = 60;
/** The ferry's launch stage fired (its launch clamps hold a stack of none fired where it stands: a held craft). */
const STAGES_FIRED = 1;
const orbit = (inclinationDeg: number, trueAnomalyDeg: number): Extract<Seed, { form: 'vehicles' }>['orbit'] => ({ bodyId: 'earth', periapsisAltitude: 400_000, apoapsisAltitude: 400_000, inclinationDeg, lanDeg: 0, argPeDeg: 0, trueAnomalyDeg });
const WRECK_S = Number(process.env['KILL_WRECK_S'] ?? 3);
const AFTER_S = 2;
const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const pass = async (a: Rig): Promise<void> => {
  await a.run(1 / 30 - 0.001);
  await settled();
};

interface Flown {
  a: Rig;
  annShip: string;
  /** The batches the store was handed, in order, with the sessions' inputs each carried. */
  batches: Extract<FromShard, { t: 'batch' }>[];
  /** The index of the first batch after which the store holds more vessels than it was seeded with (a piece born). */
  firstBirth: number;
  vesselsSeeded: number;
}

/** Ann seated in her ferry (the vehicle with its launch stage fired, seeded in orbit), STAGING three times half a second apart (each separation a piece born, told the directory); flown until a piece is born and `WRECK_S` more. */
async function wreck(shape: 'one'): Promise<Flown & { passes: number }> {
  const a = await makeRig(null, { rules: 'default', shape });
  a.tell({ t: 'open', session: 1, accountId: 'acc-1', callsign: 'ANN', token: 'tok-1', resume: false });
  await pass(a);
  const seeded = await a.seed({ form: 'vehicles', orbit: orbit(20, NODE_NU), crafts: [{ vehicleId: VEHICLE, stagesAlreadyFired: STAGES_FIRED, ownerId: 'acc-1', name: 'Ann' }] });
  for (const m of seeded.made) if (!m.ok) throw new Error(`a seed was refused: ${m.error}`);
  const annShip = (seeded.made[0] as { vesselId: string }).vesselId;
  a.client(1, { type: 'attach', reqId: 1, vesselId: annShip, clockId: null });
  await pass(a);
  // (Her first lever sample: the craft she sat in is flown from here, its island integrated.)
  const t0 = await a.liveTick();
  a.client(1, { type: 'input', samples: [{ seq: 1, applyTick: t0 + 18, sasHold: null, throttle: 0, pitch: 0, yaw: 0, roll: 0, tx: 0, ty: 0, tz: 0 }] });
  const batches = (): Extract<FromShard, { t: 'batch' }>[] => a.said.filter((m): m is Extract<FromShard, { t: 'batch' }> => m.t === 'batch');
  const vesselsSeeded = (await a.state()).rows.length;
  let passes = 0;
  let bornAt = -1;
  for (; passes < 30 * 20; passes++) {
    // ANN STAGES three times, half a second apart: each separation is a piece born (the stage), told the directory.
    if (passes === 6 || passes === 21 || passes === 36) a.client(1, { type: 'command', cmdId: 100 + passes, tick: (await a.liveTick()) + 18, command: { kind: 'stage' } });
    await pass(a);
    if (process.env['KILL_PROBE'] === '1' && passes % 15 === 0) {
      const st = await a.state();
      const host = (a.core as unknown as { host?: UniverseHost }).host;
      const h = host ? [...host.islands.values()][0] : undefined;
      const rs = h ? h.island.members.map((m) => h.island.stateOf(m.vessel.id)!.r) : [];
      const gap = rs.length >= 2 ? Math.hypot(rs[0]!.x - rs[1]!.x, rs[0]!.y - rs[1]!.y, rs[0]!.z - rs[1]!.z) : NaN;
      console.log(`probe pass ${passes}: rows ${st.rows.length} (seeded ${vesselsSeeded}); gap ${gap.toFixed(2)} m; counters ${h ? JSON.stringify({ steps: h.island.counters.steps, rails: h.island.counters.railsAdvances, held: h.island.counters.heldSteps, tick: h.island.tick, held2: (h as unknown as { behind: boolean }).behind }) : '-'}; islands ${JSON.stringify(st.islands.map((i) => ({ id: i.islandId, tick: i.tick, members: i.members })))}`);
    }
    if (bornAt < 0 && passes % 3 === 0 && (await a.state()).rows.length > vesselsSeeded) bornAt = passes;
    if (bornAt >= 0 && passes - bornAt >= WRECK_S * 30) break;
  }
  if (bornAt < 0) throw new Error(`no piece was born in ${passes} passes: the two stacks did not break`);
  // (The first batch whose store holds a vessel more than was seeded.)
  const store = emptyStored();
  let firstBirth = -1;
  const list = batches();
  for (let k = 0; k < list.length && firstBirth < 0; k++) {
    applyBatch(store, list[k]!.batch);
    if (store.vessels.size > vesselsSeeded) firstBirth = k;
  }
  return { a, annShip, batches: list, firstBirth, vesselsSeeded, passes };
}

/** What a shard made from a store says of itself after Ann resumed and it flew `AFTER_S`: thrown, births refused, restored inexactly, island members without a row. */
async function flyOn(b: Rig): Promise<{ threw: string | null; refused: number; inexact: string[]; orphans: string[] }> {
  let threw: string | null = null;
  try {
    b.tell({ t: 'open', session: 1, accountId: 'acc-1', callsign: 'ANN', token: 'tok-1', resume: true });
    for (let k = 0; k < AFTER_S * 30; k++) await pass(b);
  } catch (e) {
    threw = (e as Error).message;
  }
  const refused = b.logged.filter((l) => JSON.stringify(l).includes('is not born')).length + ((b.core as unknown as { host?: UniverseHost }).host?.refusedBirths ?? 0);
  const ready = b.last('ready');
  let orphans: string[] = [];
  if (threw === null) {
    const st = await b.state();
    const rows = new Set(st.rows.map((r) => r.id));
    orphans = st.islands.flatMap((i) => i.members.filter((m) => !rows.has(m)));
  }
  return { threw, refused, inexact: ready?.restoredInexact ?? [], orphans };
}

// OPT-IN (a minute or two: a shard made and flown again from every batch of the window):
//   KILL_ANY_BATCH=1 node tools/dev/heavy.mjs --class=cpu -- npx vitest run tests/unit/server/killAnyBatch.test.ts --disable-console-intercept
describe.skipIf(process.env['KILL_ANY_BATCH'] !== '1')('a kill at any point of a pass across a flight\'s births, one isolate: nothing thrown, no birth refused', () => {
  it('ONE ISOLATE: THE STORE CUT AT EVERY BATCH around a flight\'s births (every state a kill can leave: whole batches, durable in order) - a shard made from each, Ann resumed, flown on: no throw, no birth refused, nothing restored inexactly, every island member a row', async () => {
    const f = await wreck('one');
    expect(f.firstBirth, 'a piece is born in the wreck').toBeGreaterThan(0);
    const from = Math.max(0, f.firstBirth - 5);
    const out: { k: number; seq: number; threw: string | null; refused: number; inexact: number; orphans: number }[] = [];
    const store = emptyStored();
    const inputs = new Map<string, SessionInput>();
    for (let k = 0; k < f.batches.length; k++) {
      const m = f.batches[k]!;
      applyBatch(store, m.batch);
      for (const i of m.inputs ?? []) inputs.set(i.accountId, i);
      if (k < from) continue;
      const b = await makeRig(structuredClone(store), { rules: 'default', shape: 'one', storedInputs: new Map(inputs), startAtMs: m.batch.upMs });
      const r = await flyOn(b);
      out.push({ k, seq: m.batch.seq, threw: r.threw, refused: r.refused, inexact: r.inexact.length, orphans: r.orphans.length });
    }
    const bad = out.filter((x) => x.threw !== null || x.refused > 0 || x.inexact > 0 || x.orphans > 0);
    console.log(`ONE ISOLATE: ${f.batches.length} batches in the flight, the first piece born in batch ${f.firstBirth}; ${out.length} kills at batches ${out[0]?.seq}..${out.at(-1)?.seq}: threw ${out.filter((x) => x.threw !== null).length}, births refused ${out.reduce((n, x) => n + x.refused, 0)}, restored inexactly ${out.filter((x) => x.inexact > 0).length}, members without a row ${out.reduce((n, x) => n + x.orphans, 0)}${bad.length > 0 ? `; FIRST BAD ${JSON.stringify(bad[0])}` : ''}`);
    expect(out.length).toBeGreaterThanOrEqual(WRECK_S * 30 * 0.5);
    expect(bad, 'kills that threw, refused a birth, restored inexactly or left a member without a row').toEqual([]);
  }, 1_800_000);
});

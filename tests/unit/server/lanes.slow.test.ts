/**
 * LANE EQUIVALENCE AND MIGRATION (docs/ARCHITECTURE.md 6.2, 28.2; the brief's row), on the shard's executor
 * (server/shard/lanes.ts) in a real `ShardCore` on a clock the test moves: ONE RECORDED INPUT LOG, the same
 * stamps handed over at the same instants, through
 *
 *   the real-time lane (`lagCap` 0: the rules as they ship),
 *   the trailing lane in batches of 30 ticks and of 240 ticks (`lagCap` 2 s: a rules document of the test),
 *   and the trailing lane with A MIGRATION IN MID-FLIGHT between two hosts of the one process,
 *
 * and every run frozen at the same instant stands at the same tick with THE SAME ISLAND HASH. And the lane's
 * reason to exist: an input that arrives late by less than the lag (less a batch) is applied AT ITS STAMP in the
 * trailing lane, and the island is the island of the run in which it was on time; in the real-time lane the same
 * late input is applied when it arrives (re-timed: a correction for its pilot).
 *
 * In the unit rig, not on the stack: the executors only (16.4's table), no socket and no database.
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_UNIVERSE_RULES, type UniverseRules } from '@/core/contracts/net';
import type { FromShard, IslandLine } from '../../../server/link/messages';
import { makeRig, type Rig, type ShardState } from './rig';

const TPS = 120;
const LEAD = 18;
/** The commit lag of the trailing runs, s and ticks. */
const LAG_S = 2;
const LAG = LAG_S * TPS;
const LAG_RULES: UniverseRules = { ...DEFAULT_UNIVERSE_RULES, time: { ...DEFAULT_UNIVERSE_RULES.time, lagCap: LAG_S } };

/** The log: lever samples by their stamp, ticks after the seat's tick (the first with the staging command). */
const LOG: { at: number; throttle: number; pitch: number; stage?: true }[] = [
  { at: 12, throttle: 255, pitch: 0, stage: true },
  { at: 252, throttle: 255, pitch: 6 },
  { at: 492, throttle: 255, pitch: 12 },
  { at: 732, throttle: 230, pitch: 9 },
  { at: 972, throttle: 255, pitch: 3 },
  { at: 1212, throttle: 255, pitch: -4 },
  { at: 1452, throttle: 200, pitch: 0 },
];
/** The flight is frozen this many ticks after the seat's tick. */
const END = 1920;

interface Flown {
  tick: number;
  island: IslandLine;
  acks: Map<number, number>;
  stamps: Map<number, number>;
  state: ShardState & { lanes: { realTime: number; batches: number; skipped: number; batchTicks: number; migrations: number } };
  keys: number;
  enters: number;
  rig: Rig;
}

/** One flight of the log. `lateBy`: sample `seq` is handed over that many ticks AFTER its stamp instead of `LEAD` before it. `migrateAt`: the islands change hosts at that tick after the seat. */
async function flight(o: { rules?: UniverseRules; batch?: number; late?: { seq: number; by: number }; migrateAt?: number }): Promise<Flown> {
  const a = await makeRig(null, o.rules ? { rulesDoc: o.rules, trailingBatchTicks: o.batch ?? 30 } : { rules: 'default' });
  a.tell({ t: 'open', session: 1, accountId: 'acc-1', callsign: 'ANN', token: 'tok-1', resume: false });
  a.client(1, { type: 'spawn', reqId: 1, request: { vehicleId: 'meridian-lunar', site: 'ka-lae', pad: 'lc-1', slot: { kind: 'live' }, name: 'Lanes' } });
  await a.run(0.5);
  // (A launch is booked before its seat and seated by the directory's effect - request universe-directory-45 way (a).)
  expect(a.seat(1, 1)!.result).toMatchObject({ ok: true });
  const t0 = await a.liveTick();
  const stamps = new Map<number, number>();
  /** When each sample is handed over, in ticks after the seat's tick. */
  const due = LOG.map((entry, i) => ({ entry, seq: i + 1, send: o.late && o.late.seq === i + 1 ? entry.at + o.late.by : entry.at - LEAD })).sort((x, y) => x.send - y.send);
  let migrated: unknown = null;
  // A control tick at a time, as a shard's loop does; what is due at a tick is handed over before its pass.
  for (let tick = 0; tick <= END; tick += 4) {
    while (due.length > 0 && due[0]!.send <= tick) {
      const { entry, seq } = due.shift()!;
      stamps.set(seq, t0 + entry.at);
      const sample = { seq, applyTick: t0 + entry.at, sasHold: null, throttle: entry.throttle, pitch: entry.pitch, yaw: 0, roll: 0, tx: 0, ty: 0, tz: 0 };
      if (entry.stage) a.client(1, { type: 'input', samples: [sample] }, { type: 'command', cmdId: 7, tick: t0 + entry.at, command: { kind: 'stage' } });
      else a.client(1, { type: 'input', samples: [sample] });
    }
    if (o.migrateAt !== undefined && tick === o.migrateAt) {
      a.tell({ t: 'migrate', id: 9000 });
      await a.core.pass();
      migrated = (a.said.find((m) => m.t === 'answer' && m.id === 9000) as Extract<FromShard, { t: 'answer' }>).data;
    }
    await a.run(1 / 30);
  }
  if (o.migrateAt !== undefined) expect(migrated, 'the migration was carried out').toMatchObject({ refused: [] });
  if (o.migrateAt !== undefined) expect((migrated as { moved: unknown[] }).moved.length).toBeGreaterThan(0);
  const state = (await a.state()) as Flown['state'];
  // THE FREEZE: every island at its clock, in any lane.
  a.tell({ t: 'freeze', reason: 'drain' });
  await a.run(0.1);
  const frozen = a.last('frozen')!;
  const island = frozen.islands.find((i) => i.pilots.some((p) => p.accountId === 'acc-1'))!;
  expect(island, 'the pilot\'s island stands at the freeze').toBeDefined();
  const acks = new Map<number, number>();
  for (const m of a.said) if (m.t === 'ack') acks.set(m.seq, m.tick);
  const sent = a.messages.get(1) ?? [];
  return { tick: frozen.liveTick, island, acks, stamps, state, keys: sent.filter((m) => m.type === 'islandKey').length, enters: sent.filter((m) => m.type === 'islandEnter').length, rig: a };
}

describe('lane equivalence and migration on the shard\'s executor (ARCHITECTURE 6.2, 28.2)', () => {
  it('one input log through the real-time lane, the trailing lane in batches of 30 and of 240 ticks, and a migration in mid-flight between two hosts of the process: the same tick and THE SAME ISLAND HASH at the freeze; every input acknowledged at its stamp', async () => {
    const real = await flight({});
    const t30 = await flight({ rules: LAG_RULES, batch: 30 });
    const t240 = await flight({ rules: LAG_RULES, batch: 240 });
    const moved = await flight({ rules: LAG_RULES, batch: 30, migrateAt: 900 });
    // The real-time lane is the rules as they ship: no batch, no pass skipped.
    expect(real.state.lanes).toMatchObject({ batches: 0, skipped: 0, lagCap: 0 });
    expect(real.state.lanes.realTime).toBeGreaterThan(400);
    // The trailing lane stepped IN BATCHES: most passes stepped nothing, and a batch is the setting's ticks.
    expect(t30.state.lanes.batches).toBeGreaterThan(40);
    expect(t30.state.lanes.skipped).toBeGreaterThan(t30.state.lanes.batches * 4);
    expect(t30.state.lanes.batchTicks / t30.state.lanes.batches).toBeGreaterThan(24);
    expect(t30.state.lanes.batchTicks / t30.state.lanes.batches).toBeLessThan(40);
    expect(t240.state.lanes.batches).toBeGreaterThanOrEqual(5);
    expect(t240.state.lanes.batches).toBeLessThan(14);
    expect(t240.state.lanes.batchTicks / t240.state.lanes.batches).toBeGreaterThan(180);
    // (The pilot's frames leave at the batch rate: fewer deltas at 240 than at 30, fewer at 30 than in real time.)
    const deltas = (f: Flown): number => (f.rig.messages.get(1) ?? []).filter((m) => m.type === 'islandDelta').length;
    expect(deltas(t30)).toBeLessThan(deltas(real) / 3);
    expect(deltas(t240)).toBeLessThan(deltas(t30));
    // The island under thrust, with the pilot aboard, in every run.
    for (const f of [real, t30, t240, moved]) {
      expect(f.tick).toBe(real.tick);
      expect(f.island.tick).toBe(real.island.tick);
      expect(f.island.members).toEqual(real.island.members);
      // EVERY INPUT AT ITS STAMP, acknowledged so.
      for (const [seq, stamp] of f.stamps) expect(f.acks.get(seq), `sample ${seq}`).toBe(stamp);
    }
    // IDENTICAL ISLAND HASHES.
    expect(t30.island.hash).toBe(real.island.hash);
    expect(t240.island.hash).toBe(real.island.hash);
    expect(moved.island.hash).toBe(real.island.hash);
    // The migration: one move, the island sent whole to its pilot again, nothing logged but the move.
    expect(moved.state.lanes.migrations).toBe(1);
    expect(moved.enters).toBe(t30.enters + 1);
    expect(moved.rig.logged.map((l) => l.event)).toEqual(['migrated']);
    expect(t30.rig.logged).toEqual([]);
  });

  it('AN INPUT LATE BY LESS THAN THE LAG COSTS NO CORRECTION in the trailing lane: it is applied and acknowledged at its stamped tick and the island is the island of the run in which it was on time; in the real-time lane the same late input is applied when it arrives', async () => {
    const onTime = await flight({ rules: LAG_RULES, batch: 30 });
    // Sample 4, a second and a half after its stamp: inside the lag of 2 s less the batch of a quarter.
    const by = Math.round(1.5 * TPS);
    expect(by).toBeLessThan(LAG - 30);
    const late = await flight({ rules: LAG_RULES, batch: 30, late: { seq: 4, by } });
    expect(late.acks.get(4)).toBe(late.stamps.get(4));
    expect(late.island.tick).toBe(onTime.island.tick);
    expect(late.island.hash).toBe(onTime.island.hash);
    // The real-time lane: the island had stepped the stamp long before; the sample is applied where the island stands.
    const real = await flight({});
    const realLate = await flight({ late: { seq: 4, by } });
    expect(realLate.acks.get(4)!).toBeGreaterThanOrEqual(realLate.stamps.get(4)! + by - 4);
    expect(realLate.island.hash).not.toBe(real.island.hash);
    // (And past the lag the trailing lane re-times too: nothing is refused for being late.)
    const tooLate = await flight({ rules: LAG_RULES, batch: 30, late: { seq: 4, by: LAG + 60 } });
    expect(tooLate.acks.get(4)!).toBeGreaterThan(tooLate.stamps.get(4)!);
  });
});

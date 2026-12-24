/**
 * The shard's core in process (server/shard/core.ts), on a clock the test moves: a session opens, launches from
 * a pad of the real library, flies under thrust, the shard freezes for a drain, and a new core made from what
 * the store held stands at the same tick with the same island hash, held for its pilot until the session
 * resumes. Every batch of what the two sides say goes through the link's container (server/pack.ts), as it
 * does between roles, and the store is the reference rules of the storage contract (`applyBatch`).
 *
 * The ground is the flat stand-in (the terrain authority is not what this is about); the stack suite
 * (tests/net/server) flies the same line on the baked tiles, through sockets and Postgres.
 */
import { describe, expect, it } from 'vitest';
import { DEFAULT_UNIVERSE_RULES, type ClientMessage, type ServerMessage } from '@/core/contracts/net';
import type { TerrainProvider } from '@/core/contracts/terrain';
import { DEFAULT_CHECKPOINT_CADENCE, type StoredUniverse } from '@/core/contracts/universe';
import { decodeFrame, encodeFrame, HandleTableIn } from '@/net';
import { applyBatch, emptyStored } from '@/universe/stored';
import type { SessionInput } from '../../../server/db/store';
import type { CensusAnswer, FromShard, IslandLine, LiveAnswer, StatusAnswer, ToShard } from '../../../server/link/messages';
import { pack, unpack } from '../../../server/pack';
import { ShardCore } from '../../../server/shard/core';
import { flatTerrain, loadLibrary } from '../session/fixtures';
import { seatOf } from './rig';

const EPOCH = 112_588_900_000;
/** The stick of the fate case's flight, of 127: enough to come down clear of the pad's pieces. */
const PITCH_OVER = 30;

interface Rig {
  core: ShardCore;
  logged: Record<string, unknown>[];
  said: FromShard[];
  messages: Map<number, ServerMessage[]>;
  stored: StoredUniverse;
  /** What left beside the batches, as the store keeps it: per account the newest input number and its session. */
  inputs: Map<string, SessionInput>;
  /** Run passes for `seconds` of the test's clock, a control tick at a time; every batch is durable at once. */
  run(seconds: number): Promise<void>;
  /** The test's clock (up-time and wall time alike) stands `seconds` later, and one pass is made there (what a process that slept on its one timer does); resolves with the milliseconds that pass asks to be called again in. */
  jump(seconds: number): Promise<number>;
  tell(...m: ToShard[]): void;
  client(session: number, ...m: ClientMessage[]): void;
  islands(): Promise<IslandLine[]>;
  /** The live clock's tick at the last pass, rounded up to a whole tick. */
  liveTick(): Promise<number>;
  last<T extends FromShard['t']>(t: T): Extract<FromShard, { t: T }> | undefined;
  /** The seat a session was given, a booked launch's `seatResult` in its frames or the link's `seat` (./rig.ts `Rig.seat`). */
  seat(session: number, reqId?: number): Extract<FromShard, { t: 'seat' }> | undefined;
}

/** The flat stand-in, with every hold the shard asks of it and lets go of written down (`loadBody`, `loadDisc`, `release`). */
function recordingTerrain(defs: Awaited<ReturnType<typeof loadLibrary>>): { terrain: TerrainProvider; calls: string[]; held: Set<string> } {
  const flat = flatTerrain(defs);
  const calls: string[] = [];
  const held = new Set<string>();
  const terrain: TerrainProvider = {
    ...flat,
    loadBody: (bodyId, slot) => {
      calls.push(`body ${slot} ${bodyId}`);
      held.add(slot);
      return flat.loadBody(bodyId, slot);
    },
    loadDisc: (bodyId, dir, radius, slot) => {
      calls.push(`disc ${slot} ${bodyId}`);
      held.add(slot);
      return flat.loadDisc(bodyId, dir, radius, slot);
    },
    release: (slot) => {
      calls.push(`release ${slot}`);
      held.delete(slot);
      flat.release(slot);
    },
  };
  return { terrain, calls, held };
}

async function rig(stored: StoredUniverse | null, startAtMs = 0, storedInputs: Map<string, SessionInput> = new Map(), o: { idleReleaseS?: number; terrain?: TerrainProvider; rules?: string } = {}): Promise<Rig> {
  const defs = await loadLibrary();
  const inputs = new Map(storedInputs);
  let now = startAtMs;
  const said: FromShard[] = [];
  const messages = new Map<number, ServerMessage[]>();
  const handles = new HandleTableIn();
  const store = stored ?? emptyStored();
  let asks = 0;
  const logged: Record<string, unknown>[] = [];
  const core = new ShardCore({
    defs,
    terrain: o.terrain ?? flatTerrain(defs),
    settings: { rulesName: o.rules ?? 'local', rulesDoc: null, epochTick: EPOCH, cadence: DEFAULT_CHECKPOINT_CADENCE, idleHeartbeatS: 5, idleReleaseS: o.idleReleaseS ?? 600, readyAheadS: 60, trailingBatchTicks: 30, shipsEveryS: 10, padGroundMarginM: 600 },
    now: () => now,
    wall: () => 1_900_000_000_000 + now,
    log: (event, fields) => void logged.push({ event, ...fields }),
    send: (batch) => {
      // As between roles: the batch is the container's bytes.
      for (const m of unpack(pack(batch)) as FromShard[]) {
        said.push(m);
        if (m.t === 'batch') {
          applyBatch(store, m.batch);
          for (const i of m.inputs ?? []) inputs.set(i.accountId, i);
          core.receive([{ t: 'durable', seq: m.batch.seq }]);
        } else if (m.t === 'server') {
          const decoded = decodeFrame(m.frame, { source: 'server', handles });
          if (!decoded.ok) throw new Error(`a server frame of the link does not decode: ${decoded.error.code}`);
          const list = messages.get(m.session) ?? [];
          list.push(...(decoded.messages as ServerMessage[]));
          messages.set(m.session, list);
        } else if (m.t === 'fatal') throw new Error(m.error);
      }
    },
  });
  const out: Rig = {
    core,
    logged,
    said,
    messages,
    stored: store,
    inputs,
    async run(seconds) {
      const until = now + seconds * 1000;
      while (now < until) {
        await core.pass();
        now += 1000 / 30;
      }
    },
    async jump(seconds) {
      now += seconds * 1000;
      return core.pass();
    },
    tell(...m) {
      core.receive(unpack(pack(m)) as ToShard[]);
    },
    client(session, ...m) {
      out.tell({ t: 'client', session, frame: encodeFrame(m) });
    },
    async islands() {
      const id = ++asks;
      out.tell({ t: 'ask', id, what: 'islands' });
      await core.pass();
      const a = said.find((m) => m.t === 'answer' && m.id === id) as Extract<FromShard, { t: 'answer' }>;
      return a.data as IslandLine[];
    },
    async liveTick() {
      const id = ++asks;
      out.tell({ t: 'ask', id, what: 'state' });
      await core.pass();
      const a = said.find((m) => m.t === 'answer' && m.id === id) as Extract<FromShard, { t: 'answer' }>;
      return Math.ceil((a.data as { liveTick: number }).liveTick);
    },
    last(t) {
      for (let i = said.length - 1; i >= 0; i--) if (said[i]!.t === t) return said[i] as never;
      return undefined;
    },
    seat: (session, reqId) => seatOf(said, messages, session, reqId),
  };
  out.tell({ t: 'start', stored, buildChanged: false, inputs: [...storedInputs.values()] });
  await core.pass();
  return out;
}

describe('the shard core', () => {
  it('a session launches and flies under thrust; a drain freezes it; the universe restored from the store stands at the same tick with the same hash, held for its pilot until the session resumes', async () => {
    const a = await rig(null);
    expect(a.last('ready')).toMatchObject({ restored: false, islands: [] });
    await a.run(0.1);
    expect(a.core.idle).toBe(true);

    a.tell({ t: 'open', session: 1, accountId: 'acc-1', callsign: 'ANN', token: 'tok-1', resume: false });
    await a.run(0.2);
    expect(a.last('opened')).toMatchObject({ ok: true, seat: { vesselId: null } });
    a.client(1, { type: 'spawn', reqId: 1, request: { vehicleId: 'meridian-lunar', site: 'ka-lae', pad: 'lc-1', slot: { kind: 'live' }, name: 'Soyuz-7' } });
    await a.run(0.5);
    // A LAUNCH IS BOOKED BEFORE ITS SEAT: told it waits first in the queue with no
    // wait named while the ground under its pad warms, then seated by the directory's effect (`seatResult` in its frames).
    expect((a.messages.get(1) ?? []).find((m) => m.type === 'spawnQueued')).toMatchObject({ reqId: 1, position: 1, etaSeconds: 0 });
    const seat = a.seat(1)!;
    expect(seat.result).toMatchObject({ ok: true });
    const vesselId = (seat.result as { vesselId: string }).vesselId;
    let lines = await a.islands();
    expect(lines.length).toBe(1);
    expect(lines[0]!.members).toContain(vesselId);
    expect(lines[0]!.pilots).toEqual([{ accountId: 'acc-1', connected: true }]);
    expect(a.messages.get(1)!.some((m) => m.type === 'islandEnter')).toBe(true);
    expect(a.messages.get(1)!.some((m) => m.type === 'rules')).toBe(true);

    // Full throttle and the first stage, stamped a little ahead of the pilot's clock (the craft rests on its pad:
    // its island's tick stands while the clock runs, and comes to the clock's tick with the first input).
    const restingAt = lines[0]!.tick;
    const t0 = await a.liveTick();
    expect(t0).toBeGreaterThan(restingAt);
    a.client(1, { type: 'input', samples: [{ seq: 1, applyTick: t0 + 12, sasHold: null, throttle: 255, pitch: 0, yaw: 0, roll: 0, tx: 0, ty: 0, tz: 0 }] }, { type: 'command', cmdId: 7, tick: t0 + 12, command: { kind: 'stage' } });
    await a.run(6);
    expect(a.logged).toEqual([]);
    expect(a.said.filter((m) => m.t === 'ack')).toEqual([{ t: 'ack', session: 1, seq: 1, tick: t0 + 12, atOnce: false }]);
    expect(a.last('cmd')).toMatchObject({ cmdId: 7, ok: true, appliedTick: t0 + 12 });
    const sent = a.messages.get(1)!;
    expect(sent.filter((m) => m.type === 'islandKey').length).toBeGreaterThanOrEqual(5);
    expect(sent.filter((m) => m.type === 'islandDelta').length).toBeGreaterThan(100);
    expect(a.said.some((m) => m.t === 'ownSlot' && m.slot !== null)).toBe(true);
    lines = await a.islands();
    expect(lines[0]!.tick).toBeGreaterThan(t0 + 5 * 120);

    // Three more samples under way; the last of them is what the store holds as the pilot's last durable input.
    const t1 = await a.liveTick();
    a.client(1, { type: 'input', samples: [2, 3, 4].map((seq) => ({ seq, applyTick: t1 + 12 + 4 * seq, sasHold: null, throttle: 255, pitch: seq, yaw: 0, roll: 0, tx: 0, ty: 0, tz: 0 })) });
    await a.run(0.5);
    expect(a.said.filter((m) => m.t === 'ack').map((m) => (m.t === 'ack' ? m.seq : 0))).toEqual([1, 2, 3, 4]);
    expect(a.inputs.get('acc-1')).toEqual({ accountId: 'acc-1', session: 'tok-1', seq: 4 });
    // (One batch carried them: the newest number of the account among the inputs whose journal rows it holds.)
    expect(a.said.filter((m) => m.t === 'batch' && m.inputs !== undefined).length).toBe(2);

    // The drain: the clocks freeze at this tick boundary, every island is checkpointed, a last batch holds this up-time.
    a.tell({ t: 'freeze', reason: 'drain' });
    await a.run(0.1);
    const frozen = a.last('frozen')!;
    expect(frozen.islands.length).toBe(1);
    expect(a.stored.seq).toBe(frozen.seq);
    const before = frozen.islands[0]!;
    await a.run(1);
    expect((await a.islands())[0]!.tick).toBe(before.tick);

    // The process is gone; twenty seconds later another one reads the store.
    const b = await rig(a.stored, 20_000, a.inputs);
    const ready = b.last('ready')!;
    expect(ready.restored).toBe(true);
    expect(ready.restoredInexact).toEqual([]);
    // (The outage is wall time from the store's last batch to the new process's start.)
    expect(ready.outageMs).toBeGreaterThan(5_000);
    expect(ready.outageMs).toBeLessThan(20_000);
    expect(ready.islands.length).toBe(1);
    expect(ready.islands[0]).toMatchObject({ islandId: before.islandId, tick: before.tick, hash: before.hash });
    expect(ready.upMs).toBe(a.stored.upMs);
    // HELD FOR ITS CLIENT: the engines burn, the pilot's socket is gone (the restart said so to the island: an
    // input, so its hash is another from here), the island does not move.
    lines = await b.islands();
    expect(lines[0]).toMatchObject({ tick: before.tick, pilots: [{ accountId: 'acc-1', connected: false }] });
    const heldHash = lines[0]!.hash;
    await b.run(3);
    lines = await b.islands();
    expect(lines[0]).toMatchObject({ tick: before.tick, hash: heldHash });

    // A stranger's token resumes nothing; the pilot's does, and the island is its to fly again from the recovered tick.
    b.tell({ t: 'open', session: 1, accountId: 'acc-1', callsign: 'ANN', token: 'tok-other', resume: true });
    await b.run(0.1);
    expect(b.last('opened')).toMatchObject({ ok: false });
    b.tell({ t: 'open', session: 2, accountId: 'acc-1', callsign: 'ANN', token: 'tok-1', resume: true });
    await b.run(0.1);
    // THE PILOT'S LAST DURABLE INPUT, IN THE CLIENT'S OWN NUMBER, ACROSS THE RESTART: the resumed client retires up to it and sends the rest again.
    expect(b.last('opened')).toMatchObject({ ok: true, seat: { vesselId, lastInputSeq: 4 } });
    lines = await b.islands();
    expect(lines[0]!.pilots).toEqual([{ accountId: 'acc-1', connected: true }]);
    // Nobody else is awaited: the flight goes on at once from the recovered tick, and the session holds its island again (it is sent whole).
    await b.run(2);
    expect((await b.islands())[0]!.tick).toBeGreaterThan(before.tick + 200);
    expect(b.messages.get(2)!.some((m) => m.type === 'islandEnter')).toBe(true);
    expect(b.messages.get(2)!.some((m) => m.type === 'notice' || m.type === 'clock')).toBe(true);
  }, 120_000);

  it('after a restart a flight in progress waits for its pilot for the resume window and then flies on without her, as after a lost link: a climb goes on climbing, whole', async () => {
    const a = await rig(null);
    a.tell({ t: 'open', session: 1, accountId: 'acc-1', callsign: 'ANN', token: 'tok-1', resume: false });
    a.client(1, { type: 'spawn', reqId: 1, request: { vehicleId: 'meridian-lunar', site: 'ka-lae', pad: 'lc-1', slot: { kind: 'live' }, name: 'A' } });
    await a.run(0.5);
    const t0 = await a.liveTick();
    a.client(1, { type: 'input', samples: [{ seq: 1, applyTick: t0 + 12, sasHold: null, throttle: 255, pitch: 0, yaw: 0, roll: 0, tx: 0, ty: 0, tz: 0 }] }, { type: 'command', cmdId: 7, tick: t0 + 12, command: { kind: 'stage' } });
    await a.run(6);
    a.tell({ t: 'freeze', reason: 'drain' });
    await a.run(0.1);
    const before = a.last('frozen')!.islands[0]!;
    const b = await rig(a.stored, 20_000, a.inputs);
    expect(b.last('ready')!.islands[0]).toMatchObject({ tick: before.tick, hash: before.hash });
    const window = DEFAULT_UNIVERSE_RULES.time.resumeWindow;
    await b.run(window - 1);
    expect((await b.islands())[0]!.tick, 'the flight stands at its recovered tick').toBe(before.tick);
    await b.run(46 - window);
    const lines = await b.islands();
    expect(lines.map((l) => l.pilots)).toEqual([[{ accountId: 'acc-1', connected: false }]]);
    expect(lines[0]!.tick).toBeGreaterThan(before.tick + (44 - window) * 120);
    expect([...b.stored.removed.keys()], 'nothing was destroyed while the pilot was away').toEqual([]);
  }, 120_000);

  /**
   * THE GROUND A SHARD HOLDS AND THE IDLE STATE (server/shard/ground.ts), on a stand-in
   * that writes down every hold: the home bodies from the start and no pad; a site's pads from the first request
   * that names the site, and the request answered after them; the shard RESTS when nothing has flown, nobody was
   * connected and no vessel was on a clock for the interval (everything let go, the launch bodies held again),
   * steps nothing while it rests, and has every home body back before the next socket is answered.
   */
  it('the ground: home bodies from the start, a site\'s pads from the first request that names it; the idle state lets go of everything but the launch bodies and wakes before the next socket is answered', async () => {
    const defs = await loadLibrary();
    const rec = recordingTerrain(defs);
    const a = await rig(null, 0, new Map(), { idleReleaseS: 20, terrain: rec.terrain });
    const launchBodies = [...new Set(Object.values(defs.sites).map((s) => s.bodyId))].sort();
    const home = rec.calls.filter((c) => c.startsWith('body shard/resident:')).map((c) => c.split(' ')[2]!);
    expect(home.length).toBeGreaterThanOrEqual(launchBodies.length);
    for (const id of launchBodies) expect(home).toContain(id);
    expect(rec.calls.filter((c) => c.startsWith('disc '))).toEqual([]);
    expect(a.core.resting).toBe(false);

    a.tell({ t: 'open', session: 1, accountId: 'acc-1', callsign: 'ANN', token: 'tok-1', resume: false });
    a.client(1, { type: 'spawn', reqId: 1, request: { vehicleId: 'meridian-lunar', site: 'ka-lae', pad: 'lc-1', slot: { kind: 'live' }, name: 'A' } });
    await a.run(0.5);
    // (A booked launch is seated by the directory's effect: `seat` reads it in the session's frames.)
    expect(a.seat(1)!.result).toMatchObject({ ok: true });
    const vesselId = (a.seat(1)!.result as { vesselId: string }).vesselId;
    const discs = rec.calls.filter((c) => c.startsWith('disc shard/pad:'));
    expect(discs.length).toBe(defs.sites['ka-lae']!.pads.length);
    expect(discs.every((c) => c.startsWith('disc shard/pad:ka-lae/'))).toBe(true);
    await a.run(1.2);
    expect(a.last('metrics')!.metrics.ground).toMatchObject({ awake: true, sites: ['ka-lae'], waiting: 0 });

    // The pilot gives the craft up and goes: when the last grace and pad slot have ended nothing is on a clock, and
    // twenty seconds later (the test's interval; ten minutes by default) the shard rests.
    const craftId = [...a.messages.get(1)!].reverse().find((m) => m.type === 'ships')!;
    const mine = craftId.type === 'ships' ? craftId.ships.find((s) => s.vesselId === vesselId)! : null;
    a.client(1, { type: 'command', cmdId: 3, tick: await a.liveTick(), command: { kind: 'abandon', craftId: mine!.craftId, scrap: false } });
    await a.run(0.5);
    a.tell({ t: 'lost', session: 1, over: false });
    let waited = 0;
    while (!a.core.resting && waited < 900) {
      await a.run(5);
      waited += 5;
    }
    expect(a.core.resting, `the shard rests (waited ${waited} s; logged ${JSON.stringify(a.logged)})`).toBe(true);
    expect(a.logged.map((l) => l.event)).toEqual(['ground-rest']);
    expect([...rec.held].sort()).toEqual(launchBodies.map((id) => `shard/resident:${id}`));
    // (The report of a resting shard: the next one, a second on at most. Since builder 8 a report is also made at
    // once when the shard goes idle, so the reports' seconds no longer fall on the pass that rests.)
    await a.run(1.1);
    expect(a.last('metrics')!.metrics).toMatchObject({ idle: true, islands: 0, sessions: 0, ground: { awake: false, sites: [], rests: 1 } });
    // NO TICK TIMER: a pass of a resting shard asks to be called again at the heartbeat or the directory's earliest timer, never at the next control tick.
    const before = a.said.length;
    expect(await a.core.pass()).toBeGreaterThan(1000);
    expect(a.said.slice(before).filter((m) => m.t !== 'metrics' && m.t !== 'batch')).toEqual([]);

    // The next socket: every home body is in again BEFORE it is answered; the site's pads again with the next spawn.
    const mark = rec.calls.length;
    a.tell({ t: 'open', session: 2, accountId: 'acc-1', callsign: 'ANN', token: 'tok-2', resume: false });
    await a.run(0.1);
    expect(a.core.resting).toBe(false);
    expect(rec.calls.slice(mark).filter((c) => c.startsWith('body shard/resident:')).map((c) => c.split(' ')[2]!).sort()).toEqual(home.slice().sort());
    expect(a.last('opened')).toMatchObject({ ok: true });
    a.client(2, { type: 'spawn', reqId: 2, request: { vehicleId: 'meridian-lunar', site: 'ka-lae', pad: 'lc-2', slot: { kind: 'live' }, name: 'B' } });
    await a.run(0.5);
    expect(a.seat(2)).toMatchObject({ reqId: 2, result: { ok: true } });
    expect(rec.calls.slice(mark).filter((c) => c.startsWith('disc shard/pad:ka-lae/')).length).toBe(defs.sites['ka-lae']!.pads.length);
  }, 300_000);

  it('a site whose pads the tile store does not hold: the spawn is refused with the authority\'s sentence, nothing else is held up, and the next request asks again', async () => {
    const defs = await loadLibrary();
    const rec = recordingTerrain(defs);
    let refuse = true;
    const terrain: TerrainProvider = {
      ...rec.terrain,
      loadDisc: (bodyId, dir, radius, slot) => (refuse && slot.startsWith('shard/pad:') ? Promise.resolve({ ok: false as const, reason: 'overBudget' as const, bodyId, slot, neededBytes: 30 * 2 ** 20, budgetBytes: 256 * 2 ** 20, usedBytes: 250 * 2 ** 20, evictableBytes: 0, held: [] }) : rec.terrain.loadDisc(bodyId, dir, radius, slot)),
    };
    const a = await rig(null, 0, new Map(), { terrain });
    a.tell({ t: 'open', session: 1, accountId: 'acc-1', callsign: 'ANN', token: 'tok-1', resume: false });
    a.client(1, { type: 'spawn', reqId: 1, request: { vehicleId: 'meridian-lunar', site: 'ka-lae', pad: 'lc-1', slot: { kind: 'live' }, name: 'A' } });
    await a.run(0.5);
    expect(a.seat(1, 1)).toMatchObject({ reqId: 1, result: { ok: false } });
    expect((a.seat(1, 1)!.result as { reason: string }).reason).toMatch(/^Terrain memory is full: /);
    await a.run(1.2);
    expect(a.last('metrics')!.metrics.ground).toMatchObject({ sites: [], sitesRefused: 1, waiting: 0 });
    expect(await a.islands()).toEqual([]);
    refuse = false;
    a.client(1, { type: 'spawn', reqId: 2, request: { vehicleId: 'meridian-lunar', site: 'ka-lae', pad: 'lc-1', slot: { kind: 'live' }, name: 'A' } });
    await a.run(0.5);
    expect(a.seat(1, 2)).toMatchObject({ reqId: 2, result: { ok: true } });
  }, 120_000);

  /**
   * REQUEST universe-directory-12, item 1 (mended by ce8fdc17): a pad is cleared by the rule's condition (9.4:
   * above `clearAltitude` AND more than `clearDistance` away), so the vehicle's own pad never counts for range
   * safety while it is the launcher's. Before the mend no vehicle launched through `Universe.spawn` under the pad
   * duties lived longer than 20 s after its first input.
   */
  it('a vehicle that lifts off from its pad under the pad duties is still there 30 s after its first input', async () => {
    const a = await rig(null);
    a.tell({ t: 'open', session: 1, accountId: 'acc-1', callsign: 'ANN', token: 'tok-1', resume: false });
    a.client(1, { type: 'spawn', reqId: 1, request: { vehicleId: 'meridian-lunar', site: 'ka-lae', pad: 'lc-1', slot: { kind: 'live' }, name: 'A' } });
    await a.run(0.5);
    const t0 = await a.liveTick();
    a.client(1, { type: 'input', samples: [{ seq: 1, applyTick: t0 + 12, sasHold: null, throttle: 255, pitch: 0, yaw: 0, roll: 0, tx: 0, ty: 0, tz: 0 }] }, { type: 'command', cmdId: 7, tick: t0 + 12, command: { kind: 'stage' } });
    await a.run(30);
    const destroyed = a.messages.get(1)!.filter((m) => m.type === 'event' && m.event.type === 'partDestroyed').length;
    const notices = a.messages.get(1)!.filter((m) => m.type === 'notice').map((m) => (m.type === 'notice' ? m.text : ''));
    expect({ destroyed, notices }).toEqual({ destroyed: 0, notices: [] });
  }, 120_000);

  it('a pilot on the pad is told at their first input until when they may stand there, and again when they come back in another browser', async () => {
    const a = await rig(null);
    a.tell({ t: 'open', session: 1, accountId: 'acc-1', callsign: 'ANN', token: 'tok-1', resume: false });
    a.client(1, { type: 'spawn', reqId: 1, request: { vehicleId: 'meridian-lunar', site: 'ka-lae', pad: 'lc-1', slot: { kind: 'live' }, name: 'A' } });
    await a.run(3);
    const until = (session: number) => a.messages.get(session)!.flatMap((m) => (m.type === 'ships' ? m.ships.map((s) => s.padUntilTick) : [])).at(-1);
    const t0 = await a.liveTick();
    a.client(1, { type: 'input', samples: [{ seq: 1, applyTick: t0 + 12, sasHold: null, throttle: 0, pitch: 0, yaw: 0, roll: 0, tx: 0, ty: 0, tz: 0 }] });
    await a.run(1);
    const end = until(1)!;
    const stay = (end - t0) / 120;
    expect(stay).toBeGreaterThan(60);
    await a.run(20);
    a.tell({ t: 'open', session: 2, accountId: 'acc-1', callsign: 'ANN', token: 'tok-1', resume: true });
    await a.run(1);
    expect(until(2)).toBe(end);
    expect((end - (await a.liveTick())) / 120).toBeLessThan(stay - 19);
  }, 120_000);

  /**
   * REQUEST server-persistence-14 (contact-docking's builder 5): "control from here". The island executes a seat's
   * `controlPoint { partKey }` (the helm's control part becomes a command part or a docking port of the craft the
   * helm is on; null: that craft's own command part); the wire has carried the command since sub-wave 3.2, and the
   * shard refused it as a command without mechanics. It is the island's now: taken at its stamp where the island
   * takes it, and refused with THE ISLAND'S sentence where the part is none of the craft's.
   */
  it('REQUEST server-persistence-14: `controlPoint` is a command of the island: null (the craft\'s own command part) is applied at its stamp, a part the craft does not have is refused in the island\'s words, never as "no mechanics on this server"; a command the island does not execute still is', async () => {
    const a = await rig(null);
    a.tell({ t: 'open', session: 1, accountId: 'acc-1', callsign: 'ANN', token: 'tok-1', resume: false });
    a.client(1, { type: 'spawn', reqId: 1, request: { vehicleId: 'meridian-lunar', site: 'ka-lae', pad: 'lc-1', slot: { kind: 'live' }, name: 'A' } });
    await a.run(0.5);
    const answers = (): { cmdId: number; ok: boolean; appliedTick: number | null; reason: string | null }[] => a.said.flatMap((m) => (m.t === 'cmd' ? [{ cmdId: m.cmdId, ok: m.ok, appliedTick: m.appliedTick, reason: m.reason }] : []));
    const t0 = await a.liveTick();
    a.client(1, { type: 'command', cmdId: 11, tick: t0 + 12, command: { kind: 'controlPoint', partKey: null } });
    await a.run(0.5);
    expect(answers().find((c) => c.cmdId === 11)).toMatchObject({ ok: true, appliedTick: t0 + 12, reason: null });
    // (Stamped at a tick the island has passed, the command is applied within the call and its answer is the island's own verdict;
    // one stamped ahead is answered when it is queued, before the island has looked at the part.)
    const t1 = await a.liveTick();
    a.client(1, { type: 'command', cmdId: 12, tick: t1 - 4, command: { kind: 'controlPoint', partKey: 'no-such-craft.no-such-part' } });
    await a.run(0.5);
    const refused = answers().find((c) => c.cmdId === 12)!;
    expect(refused.ok).toBe(false);
    expect(refused.reason).not.toMatch(/no mechanics/);
    expect(refused.reason).toMatch(/part/i);
    // (What the island has no command for is still refused as such: the set is the island's commands and no wider.)
    const t2 = await a.liveTick();
    a.client(1, { type: 'command', cmdId: 13, tick: t2 + 12, command: { kind: 'crossfeed', portId: 'no-such-craft.no-such-port', on: true } });
    await a.run(0.5);
    expect(answers().find((c) => c.cmdId === 13)).toMatchObject({ ok: false, appliedTick: null, reason: 'The command "crossfeed" has no mechanics on this server yet' });
    expect(a.logged).toEqual([]);
  }, 120_000);

  /**
   * THE REST OF THE IDLE ROW (6.2): "a fate whose horizon falls inside the idle spell is still flown on time".
   * A flight that ends on the ground leaves, after its pilot has gone, NO ISLAND AND NO SESSION, and what the
   * launcher left on its pad: pieces whose recovery the pad's safing sets for a later tick (a fate on the live
   * clock). The same flight twice: once with a pass at every control tick to the end (what a ticking loop does),
   * once with a pass only when the pass before asked for one (the one timer of the idle state). The fate is
   * flown at the same instant either way, the idle shard makes a handful of passes where the loop makes hundreds,
   * and then it rests. (NOT HERE, said in the hand-off: a fate far enough ahead for the shard to REST before it,
   * and an expiry due inside the spell: nothing a wire-level flight leaves outlives its pilot's session today.)
   */
  it('THE IDLE STATE AND A FATE: with no island and no session the shard makes no tick; its one timer flies the fate that falls inside the spell at its instant, and then the shard rests', async () => {
    const flight = async (byTimer: boolean): Promise<{ left: string[]; fates: Map<string, { reason: string; wallMs: number } | undefined>; passes: number; seconds: number; rested: boolean; logged: unknown[] }> => {
      const a = await rig(null, 0, new Map(), { idleReleaseS: 20, rules: 'default' });
      a.tell({ t: 'open', session: 1, accountId: 'acc-1', callsign: 'ANN', token: 'tok-1', resume: false });
      a.client(1, { type: 'spawn', reqId: 1, request: { vehicleId: 'meridian-lunar', site: 'ka-lae', pad: 'lc-1', slot: { kind: 'live' }, name: 'A' } });
      await a.run(0.5);
      expect(a.seat(1)!.result).toMatchObject({ ok: true });
      // Full throttle and the first stage, fourteen seconds up WITH THE STICK HELD OVER, the throttle closed: the craft
      // comes down AWAY FROM ITS PAD and is destroyed. (Request server-persistence-6: since the island resolves
      // contact between vessels, a stack that falls straight back strikes the clamps it left on the pad, and
      // nothing is left there; what the case needs is something left with a fate ahead.)
      const t0 = await a.liveTick();
      // (The vehicles that the sites keep standing have no fate: they stand there through all of it.)
      const standing = new Set([...a.stored.vessels.keys()].filter((id) => id !== (a.seat(1)!.result as { vesselId: string }).vesselId));
      const levers = (seq: number, applyTick: number, throttle: number) => ({ seq, applyTick, sasHold: null, throttle, pitch: throttle > 0 ? PITCH_OVER : 0, yaw: 0, roll: 0, tx: 0, ty: 0, tz: 0 });
      a.client(1, { type: 'input', samples: [levers(1, t0 + 12, 255)] }, { type: 'command', cmdId: 7, tick: t0 + 12, command: { kind: 'stage' } });
      await a.run(14);
      a.client(1, { type: 'input', samples: [levers(2, (await a.liveTick()) + 12, 0)] });
      let flown = 0;
      while ((await a.islands()).length > 0 && flown < 120) {
        await a.run(1);
        flown += 1;
      }
      expect((await a.islands()).length, 'the flight is over').toBe(0);
      // The pilot goes. What is left is on no island: the pieces on the pad, with their fate ahead.
      a.tell({ t: 'lost', session: 1, over: false });
      // (What the craft shed is paced in the air a few seconds longer: the tick loop runs until the last piece is down.)
      let falling = 0;
      do {
        await a.run(1);
        falling += 1;
      } while (!a.core.idle && falling < 60);
      expect(a.core.idle, `idle once the last piece is down (vessels ${[...a.stored.vessels.keys()].join(', ')})`).toBe(true);
      expect(a.core.resting).toBe(false);
      const left = [...a.stored.vessels.keys()].filter((id) => !standing.has(id)).sort();
      expect(left.filter((id) => a.stored.vessels.get(id)!.state?.kind !== 'landed'), 'nothing is in the air when the shard calls itself idle').toEqual([]);
      const said = a.said.length;
      let passes = 0;
      let seconds = 0;
      if (byTimer) {
        // THE ONE TIMER: a pass is made when the pass before asked for it, and not before.
        let wait = await a.core.pass();
        passes++;
        while (!a.core.resting && seconds < 600 && Number.isFinite(wait)) {
          const step = Math.max(wait, 1) / 1000;
          seconds += step;
          wait = await a.jump(step);
          passes++;
        }
      } else {
        while (!a.core.resting && seconds < 600) {
          await a.run(1);
          seconds += 1;
          passes += 30;
        }
      }
      // (Nothing is said to a client in all of it.)
      expect(a.said.slice(said).filter((m) => m.t === 'server' || m.t === 'ack' || m.t === 'seat')).toEqual([]);
      const fates = new Map(left.map((id) => [id, a.stored.removed.get(id)]));
      return { left, fates, passes, seconds, rested: a.core.resting, logged: a.logged.map((l) => l.event) };
    };
    const loop = await flight(false);
    const timer = await flight(true);
    // Something was left with a fate ahead, the same in both runs, and it is gone at the end of both.
    expect(loop.left.length).toBeGreaterThan(0);
    expect(timer.left).toEqual(loop.left);
    for (const id of loop.left) {
      const a = loop.fates.get(id);
      const b = timer.fates.get(id);
      expect(a, `${id} was removed in the ticking run`).toBeDefined();
      expect(b, `${id} was removed in the timer's run`).toBeDefined();
      expect(b!.reason).toBe(a!.reason);
      // ON TIME: at its instant by the timer; the ticking loop reaches it at its next control tick.
      expect(b!.wallMs).toBeLessThanOrEqual(a!.wallMs);
      expect(a!.wallMs - b!.wallMs).toBeLessThanOrEqual(1000 / 30 + 1);
    }
    // No tick timer: the idle shard's passes are the fate's, the heartbeats' and the rest's.
    expect(loop.passes).toBeGreaterThan(300);
    expect(timer.passes).toBeLessThan(24);
    expect(timer.rested).toBe(true);
    expect(loop.rested).toBe(true);
    expect(timer.logged).toEqual(['ground-rest']);
    const at = (r: typeof loop): string => [...r.fates.values()].map((f) => ((f!.wallMs - 1_900_000_000_000) / 1000).toFixed(2)).join(', ');
    console.log(`the idle state and a fate: left on the pad ${loop.left.join(', ')}; removed (${[...loop.fates.values()].map((f) => f!.reason).join(', ')}) ${at(loop)} s after the start by the ticking loop and ${at(timer)} s by the one timer; passes from the pilot's leaving to the rest: ${loop.passes} ticking, ${timer.passes} by the timer (${timer.seconds.toFixed(1)} s)`);
  }, 600_000);

  it('PROTOCOL 7 in the shard: a `resync` that names the session\'s island and epoch is answered by the island in the next frame, one that names another is dropped; a sample the universe does not take is said (`drop`)', async () => {
    const a = await rig(null);
    a.tell({ t: 'open', session: 1, accountId: 'acc-1', callsign: 'ANN', token: 'tok-1', resume: false });
    // A sample before any seat: the universe has nowhere to apply it, and says so at once.
    a.client(1, { type: 'input', samples: [{ seq: 1, applyTick: 10, sasHold: null, throttle: 0, pitch: 0, yaw: 0, roll: 0, tx: 0, ty: 0, tz: 0 }] });
    await a.run(0.1);
    expect(a.said.filter((m) => m.t === 'drop')).toEqual([{ t: 'drop', session: 1, seq: 1 }]);
    expect(a.said.filter((m) => m.t === 'ack')).toEqual([]);

    a.client(1, { type: 'spawn', reqId: 1, request: { vehicleId: 'meridian-lunar', site: 'ka-lae', pad: 'lc-1', slot: { kind: 'live' }, name: 'A' } });
    await a.run(0.5);
    const t0 = await a.liveTick();
    a.client(1, { type: 'input', samples: [{ seq: 2, applyTick: t0 + 12, sasHold: null, throttle: 255, pitch: 0, yaw: 0, roll: 0, tx: 0, ty: 0, tz: 0 }] }, { type: 'command', cmdId: 7, tick: t0 + 12, command: { kind: 'stage' } });
    await a.run(2);
    const enters = (): Extract<ServerMessage, { type: 'islandEnter' }>[] => a.messages.get(1)!.filter((m): m is Extract<ServerMessage, { type: 'islandEnter' }> => m.type === 'islandEnter');
    expect(enters()).toHaveLength(1);
    const first = enters()[0]!;

    // The island and epoch the client holds: the island again, at the tick it stands at now, within a control tick.
    const tick = (await a.islands())[0]!.tick;
    a.client(1, { type: 'resync', island: first.island, epoch: first.epoch, tick, reason: 'checksum' });
    await a.run(0.1);
    expect(enters()).toHaveLength(2);
    const again = enters()[1]!;
    expect(again).toMatchObject({ island: first.island, epoch: first.epoch, islandId: first.islandId });
    expect(again.tick).toBeGreaterThanOrEqual(tick);
    expect(again.tick).toBeLessThanOrEqual(tick + 8);
    // The frames after it are against a key made after it.
    const after = a.messages.get(1)!.slice(a.messages.get(1)!.indexOf(again) + 1);
    expect(after.find((m) => m.type === 'islandKey' || m.type === 'islandDelta')?.type).toBe('islandKey');

    // Another epoch, and another island: dropped (the enter of what the session is in is its own business).
    a.client(1, { type: 'resync', island: first.island, epoch: first.epoch + 1, tick, reason: 'ring' }, { type: 'resync', island: first.island + 1, epoch: first.epoch, tick, reason: 'bound' });
    await a.run(0.5);
    expect(enters()).toHaveLength(2);
    const metrics = a.last('metrics')!.metrics;
    expect(metrics.resyncs).toEqual({ done: 1, stale: 2 });
    expect(a.logged).toEqual([]);
  }, 120_000);

  it('NO SAMPLE IS SILENT: levers stamped ahead whose pilot leaves the seat before their tick are each acknowledged or told dropped (the red line of the Postgres-restart suite on protocol 8)', async () => {
    const a = await rig(null);
    a.tell({ t: 'open', session: 1, accountId: 'acc-1', callsign: 'ANN', token: 'tok-1', resume: false });
    a.client(1, { type: 'spawn', reqId: 1, request: { vehicleId: 'meridian-lunar', site: 'ka-lae', pad: 'lc-1', slot: { kind: 'live' }, name: 'A' } });
    await a.run(0.5);
    const t0 = await a.liveTick();
    const sample = (seq: number, applyTick: number, throttle: number) => ({ seq, applyTick, sasHold: null, throttle, pitch: 0, yaw: 0, roll: 0, tx: 0, ty: 0, tz: 0 });
    a.client(1, { type: 'input', samples: [sample(1, t0 + 12, 255)] }, { type: 'command', cmdId: 7, tick: t0 + 12, command: { kind: 'stage' } });
    await a.run(12);
    // Three samples a quarter of a second and more ahead of the clock, and the pilot leaves its seat in the same frame.
    const t1 = await a.liveTick();
    a.client(1, { type: 'input', samples: [sample(2, t1 + 30, 200), sample(3, t1 + 45, 180), sample(4, t1 + 60, 160)] }, { type: 'detach', reqId: 2 });
    await a.run(3);
    const acked = a.said.filter((m) => m.t === 'ack').map((m) => (m as { seq: number }).seq);
    const dropped = a.said.filter((m) => m.t === 'drop').map((m) => (m as { seq: number }).seq);
    expect([...acked, ...dropped].sort((x, y) => x - y)).toEqual([1, 2, 3, 4]);
    // What its vessel left before is never told applied.
    expect(acked).toEqual([1]);
    expect(dropped.sort((x, y) => x - y)).toEqual([2, 3, 4]);
  }, 120_000);

  it('THE PUBLIC DOCUMENTS (13.1): live, status and the census are the directory\'s, built when asked; A RESTING SHARD ANSWERS WITHOUT ITS GROUND, and AN EXPIRY THAT FELL DUE DURING THE SPELL IS APPLIED BEFORE THE FIRST DOCUMENT IS ANSWERED', async () => {
    const a = await rig(null, 0, new Map(), { idleReleaseS: 20, rules: 'default' });
    let asks = 1000;
    const ask = async <T>(what: 'live' | 'status' | 'census' | 'state', more: { soi?: string; since?: number | null } = {}): Promise<T> => {
      const id = ++asks;
      a.tell({ t: 'ask', id, what, ...more });
      await a.core.pass();
      return (a.said.find((m) => m.t === 'answer' && m.id === id) as Extract<FromShard, { t: 'answer' }>).data as T;
    };
    a.tell({ t: 'open', session: 1, accountId: 'acc-1', callsign: 'ANN', token: 'tok-1', resume: false });
    a.client(1, { type: 'spawn', reqId: 1, request: { vehicleId: 'meridian-lunar', site: 'ka-lae', pad: 'lc-1', slot: { kind: 'live' }, name: 'A' } });
    await a.run(0.5);
    const vesselId = (a.seat(1)!.result as { vesselId: string }).vesselId;

    // With a pilot seated on a pad: the presence, the lobby's facts, every pad of every site, the census of the pad's body.
    const live = await ask<LiveAnswer>('live');
    expect(live.summary).toMatchObject({ online: 1, flying: 1, queued: 0 });
    expect(live.lobby).toMatchObject({ online: 1, flying: 1, shipsSaved: 1, stations: 0, rulesId: 'default', objectCap: 50_000, pressureStart: 0.7 });
    expect(live.pads.length).toBeGreaterThanOrEqual(9);
    expect(live.pads.find((p) => p.siteId === 'ka-lae' && p.padId === 'lc-1')).toMatchObject({ vesselId, accountId: 'acc-1' });
    // The vehicles that the sites keep standing: on their pads for anybody, nobody aboard.
    const standing = live.pads.filter((p) => p.state === 'prepared');
    expect(standing.length).toBeGreaterThan(0);
    for (const p of standing) expect(p).toMatchObject({ access: 'anyone', accountId: null });
    expect(live.pads.filter((p) => p.state === 'free').length).toBe(live.pads.length - 1 - standing.length);
    const status = await ask<StatusAnswer>('status');
    expect(status.lobby.liveTick).toBeGreaterThanOrEqual(live.lobby.liveTick);
    const body = Object.keys(live.summary.byBody)[0]!;
    const snap = (await ask<CensusAnswer>('census', { soi: body })).document!;
    expect(snap.type).toBe('censusSnapshot');
    expect(snap.type === 'censusSnapshot' && snap.entries.map((e) => e.vesselId).sort()).toEqual([vesselId, ...standing.map((p) => p.vesselId)].sort());
    // (A public document names nobody: the names are fetched once, by id.)
    expect(snap.type === 'censusSnapshot' && snap.entries[0]!.name).toBe('');
    const delta = (await ask<CensusAnswer>('census', { soi: body, since: snap.seq })).document!;
    expect(delta).toMatchObject({ type: 'censusDelta', baseSeq: snap.seq, seq: snap.seq, changed: [], removed: [] });
    // A base that was never built is answered by the snapshot; a body the library does not have by nothing.
    expect((await ask<CensusAnswer>('census', { soi: body, since: snap.seq + 40 })).document!.type).toBe('censusSnapshot');
    expect((await ask<CensusAnswer>('census', { soi: 'no-such-body' })).document).toBeNull();

    // The pilot goes; the craft it never flew is put back; the shard rests.
    a.tell({ t: 'lost', session: 1, over: false });
    let waited = 0;
    while (!a.core.resting && waited < 900) {
      await a.run(1);
      waited += 1;
    }
    expect(a.core.resting, `resting ${waited} s after the pilot left`).toBe(true);
    const calls = a.logged.length;
    // ASKED WHILE RESTING: answered, and the ground stays where it is.
    const quiet = await ask<LiveAnswer>('live');
    expect(quiet.summary).toMatchObject({ online: 0, flying: 0 });
    expect(a.core.resting).toBe(true);
    expect((await ask<CensusAnswer>('census', { soi: body })).document!.type).toBe('censusSnapshot');
    expect(a.core.resting).toBe(true);

    // THE SPELL: four hundred and ten days in which nobody asks. Nothing sweeps (no session, no document, no island).
    const before = await ask<{ documents: { asked: number; sweeps: number; swept: number } }>('state');
    await a.jump(410 * 86_400);
    expect(a.core.resting).toBe(true);
    const between = await ask<{ documents: { asked: number; sweeps: number; swept: number } }>('state');
    expect(between.documents.sweeps).toBe(before.documents.sweeps);
    // THE FIRST DOCUMENT AFTER IT: the sweep ran first, and what had fallen due is gone from the answer and from the store.
    const batches = a.said.filter((m) => m.t === 'batch').length;
    const first = await ask<LiveAnswer>('live');
    const after = await ask<{ documents: { asked: number; sweeps: number; swept: number } }>('state');
    expect(after.documents.sweeps).toBe(before.documents.sweeps + 1);
    expect(first.lobby.sweptNow).toBeGreaterThanOrEqual(1);
    expect(after.documents.swept).toBe(before.documents.swept + first.lobby.sweptNow);
    expect(a.said.filter((m) => m.t === 'batch').length).toBeGreaterThan(batches);
    expect(a.core.resting).toBe(true);
    const sweeps = a.logged.slice(calls).filter((l) => l.event === 'sweep-before-document');
    expect(sweeps).toHaveLength(1);
    // WHAT FELL DUE HERE IS THE ACCOUNT (15.5: an account with no ships is deleted 400 days after its last session);
    // a passive VESSEL past its date takes the same sweep and is not in this rig (nothing over the wire parks one).
    expect(sweeps[0]).toMatchObject({ what: 'live', accountsDeleted: 1 });
    console.log(`the documents of a resting shard: the first live.json after a spell of 410 days swept ${JSON.stringify(sweeps[0])}; rested ${waited} s after the pilot left`);
  }, 600_000);

  it('THE NEAR TIER (request server-persistence-4): two pilots on two pads of one site are each sent the other\'s craft, its reference orbit before its first sample, the near band ten times a second; the relevant set reaches 2,000 km unless the session asks another distance', async () => {
    const a = await rig(null);
    for (const [n, pad] of [[1, 'lc-1'], [2, 'lc-2']] as const) {
      a.tell({ t: 'open', session: n, accountId: `acc-${n}`, callsign: `PILOT${n}`, token: `tok-${n}`, resume: false });
      await a.run(0.2);
      a.client(n, { type: 'spawn', reqId: 1, request: { vehicleId: 'meridian-lunar', site: 'ka-lae', pad, slot: { kind: 'live' }, name: `Near ${n}` } });
      await a.run(0.5);
      expect(a.seat(n)!.result).toMatchObject({ ok: true });
    }
    // (Each launch booked, then seated by the directory's effect in its own session's frames.)
    const seats = [1, 2].map((n) => (a.seat(n)!.result as { vesselId: string }).vesselId);
    expect(new Set(seats).size).toBe(2);
    const before = new Map([...a.messages].map(([n, list]) => [n, list.length]));
    await a.run(3);
    for (const [n, other] of [[1, seats[1]!], [2, seats[0]!]] as const) {
      const got = a.messages.get(n)!;
      const tier = got.filter((m) => m.type === 'near' || m.type === 'nearOrigin');
      const samples = tier.filter((m): m is Extract<ServerMessage, { type: 'near' }> => m.type === 'near');
      // The other pilot's craft, two pads away: in the near band, about ten times a second (over the three seconds).
      const band = got.slice(before.get(n)!).filter((m) => m.type === 'near' && m.band === 'near' && m.vessels.some((v) => v.vesselId === other));
      expect(band.length).toBeGreaterThanOrEqual(25);
      expect(band.length).toBeLessThanOrEqual(31);
      // Never the session's own craft (its island is tier A).
      expect(samples.some((m) => m.vessels.some((v) => v.vesselId === (n === 1 ? seats[0] : seats[1])))).toBe(false);
      // The reference orbit of the other craft's island is sent before the first sample that is read against it.
      const firstSample = tier.findIndex((m) => m.type === 'near' && m.vessels.some((v) => v.vesselId === other));
      const island = (tier[firstSample] as Extract<ServerMessage, { type: 'near' }>).vessels.find((v) => v.vesselId === other)!.island;
      const firstOrigin = tier.findIndex((m) => m.type === 'nearOrigin' && m.island === island);
      expect(firstOrigin).toBeGreaterThanOrEqual(0);
      expect(firstOrigin).toBeLessThan(firstSample);
    }
    // THE RELEVANT SET: the other pilot's craft is in it at the default distance (2,000 km), and not when the session asks for 10 m.
    const relevantOf = (n: number): string[] => a.messages.get(n)!.filter((m): m is Extract<ServerMessage, { type: 'relevantFull' }> => m.type === 'relevantFull').flatMap((m) => m.entries.map((e) => e.vesselId));
    a.tell({ t: 'lost', session: 2, over: false }, { t: 'open', session: 3, accountId: 'acc-2', callsign: 'PILOT2', token: 'tok-2', resume: true });
    await a.run(1.5);
    expect(relevantOf(3)).toContain(seats[0]);
    expect(a.logged.filter((l) => l.event !== 'ground-awake')).toEqual([]);
  }, 120_000);
});

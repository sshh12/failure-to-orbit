/**
 * THE KILL POINTS (the brief's row "SIGKILL of the game process during an ascent, a reservation, a claim commit
 * ... in 200 seeded kill points"), ON THE HOST STACK, ONE ISOLATE: the game process is killed WITHOUT A WORD at a
 * seeded instant and started again, and what must hold of the recovery holds. Resumable by seed range, a summary
 * file per range:
 *
 *   STACK_NAME=fto-server-persistence NET=1 STACK_GAME_ACCOUNTS_PER_ADDRESS_HOUR=1000 KILL_FROM=0 KILL_TO=18 \
 *     npm run stack -- --fresh --rules=default -- npx vitest run tests/net/server/kill.test.ts
 *
 * (about 42 s a point: the resume window holds the live clock 30 s after every restart; 18 points are 13 minutes;
 * the summary is out/scratch/server-persistence/kill-<from>-<to>.json; `KILL_AWAY_S` is how long the first point of
 * a range keeps its clients away after the restart, 45 by default: past the resume window.)
 *
 * A POINT, by its seed s (everything below is a function of s):
 *  - WHAT IS IN FLIGHT: a pilot under thrust, on the script of the generic ascent pilot (tests/net/server/script.ts),
 *    killed a seeded 4 to 12 s further into its flight than the point before (a flight hosts points until T+45 s,
 *    then a new account launches from the next pad; the craft left behind falls with its throttle closed and its
 *    island is one more to restore);
 *  - s mod 3 = 1, A RESERVATION: a new account sends a spawn (the pad's interval, the vessel's row, the seat, the
 *    island: the directory's transition between the hangar and the pad) a seeded 0 to 500 ms before the kill;
 *    s mod 3 = 2, A CLAIM COMMIT: the pilot of the ascending craft, past its pad's clearing (a vehicle on its pad
 *    does not stay there without its pilot: it is rolled back, 9.4), left its seat and sends the attach (the
 *    seat's claim on a craft in flight) a seeded 0 to 350 ms before the kill; s mod 3 = 0: the ascent alone;
 *  - HOW IT DIES: the launcher's kill (taskkill of the process tree: no word) for an even floor(s / 3), the
 *    operator's exit command (`POST /ops/fault/exit`: the process exits without draining) for an odd one.
 *
 * WHAT MUST HOLD after the start that follows, each checked and each failure kept with its seed:
 *  1. the restore is exact (`restoredInexact` empty) and EVERY island is back (the store's open islands are the
 *     process's islands, each at the tick and hash the restore states), standing there while its pilot is away;
 *     AND EACH ISLAND'S STATE IS THE STORE'S (review 1, finding 8): while the process is down the store is read and
 *     replayed in the suite's own process (./replay.ts), and the new process's islands are held to that replay by
 *     tick and hash; no vessel is in two islands' checkpoints, or in a checkpoint and by value outside every island;
 *     1c. AND THE ISLAND IS THE ONE THAT WAS KILLED (builder 18, the lead's item 2: the universe found that a restored
 *     island of a shared host can differ from the island that was lost; check 1b holds a restore to a restore - the
 *     replay outside runs the same restore - and cannot see that): from half a second before the point's target to the
 *     kill the suite reads the flight's island as the process that is about to die states it (`/ops.json`, every
 *     `TWIN_EVERY_MS`: its tick, its journal's place and its hash between two passes), and where a read fell on the
 *     restore's tick AT THE RESTORE's PLACE IN THE JOURNAL (`IslandLine.seq`: the next row's number) the restored
 *     island's hash must be that one. AN ISLAND AT A TICK IS NOT ONE STATE (builder 20, on seed 5 of d4545ae2: a claim
 *     point's attach gives the island its seat input BETWEEN two passes, at the tick it stands at; the store's last
 *     durable row was that input, so the restore stood at that tick WITH it, and the read at that tick before it was
 *     another state of the same tick - until builder 20 the check keyed its reads by the tick alone and called that a
 *     restore that is not the island). A read at the restore's tick at another place in the journal is kept beside the
 *     point (`twin.tickOnly`), not judged. (A twin a second of flight LATER is not to be had here: the island that was
 *     killed does not fly on, and what flies on is a restore; the universe's restore lane flies one in process.)
 *  2. AT MOST 250 ms ARE RE-RUN: the restored tick of the ascending island is no more than 250 ms (and the commit
 *     that was under way) behind the last frame its client was sent, and never before a tick the client was
 *     told is durable;
 *  3. NO ACKNOWLEDGED INPUT IS LOST: the resumed session's `lastInputSeq` is at least the newest number the client
 *     had seen acknowledged;
 *  4. A TRANSITION IS WHOLE OR ABSENT, and whole if its answer had been released: of the reservation either the
 *     craft, its vessel on its pad and the pad's interval, or none of the three; of the claim the one craft, once,
 *     its owner's, with its pilot seated or not and the island's own account of its pilots saying the same; every craft's vessel exists, every pad interval names a vessel that exists
 *     or was removed, every vessel in an island has that island open;
 *  5. THE FLIGHT IS HELD FOR ITS CLIENT: the island stands at its restored tick with its pilot away, also PAST THE
 *     RESUME WINDOW (the first point of a range stays away `KILL_AWAY_S`), the client resumes its session with
 *     its seat, and the island steps again.
 *
 * NOT HERE (said in the hand-off): a dock (the server has no docking mechanics over the wire), a claim between
 * two islands (it needs two craft near each other), the pinned image, a second isolate.
 */
import fs from 'node:fs';
import path from 'node:path';
import pg from 'pg';
import { describe, expect, it } from 'vitest';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import { hashLibrary } from '@/core/defs/hash';
import { loadLibrary, repoRoot } from '../../../tools/sim/realWorld';
import { docFromText } from '../../../server/doc';
import { WireClient } from './client';
import { replayStore } from './replay';
import { ops, recordScript, SCENARIO, ScriptPlayer, type Ops } from './script';
import { control, endpoints, servedCommit, sleep, stackState, until } from './stack';

const FROM = Number(process.env.KILL_FROM ?? 0);
const TO = Number(process.env.KILL_TO ?? FROM + 3);
/** `KILL_SEEDS=0,17`: these seeds instead of a range (a point flown again; the summary is kill-seeds-<list>.json). */
const SEEDS = process.env.KILL_SEEDS ? process.env.KILL_SEEDS.split(',').map(Number) : Array.from({ length: TO - FROM }, (_, i) => FROM + i);
/** The game role's batch interval when the run states one (`STACK_GAME_BATCH_MS`): it is in the summary and in its file's name. */
const BATCH_MS = process.env.STACK_GAME_BATCH_MS ?? null;
const LABEL = `${process.env.KILL_SEEDS ? `seeds-${SEEDS.join('-')}` : `${FROM}-${TO}`}${BATCH_MS ? `-b${BATCH_MS}` : ''}`;
const AWAY_S = Number(process.env.KILL_AWAY_S ?? 45);
/** The script is recorded for this long; a flight hosts kill points until `LIMIT_S`. */
const SCRIPT_S = 70;
const LIMIT_S = 45;
/** A claim point is flown at least this far: the vehicle has cleared its pad by then (31 s after its seat at full throttle; universe-directory hand-off, the pad). */
const CLEAR_S = 34;
/** The store is replayed outside the process at every point (`KILL_REPLAY=0`: not; the points flown before builder 8 had none). */
const REPLAY = process.env.KILL_REPLAY !== '0';
/** Where the summary is written (`SP_SCRATCH_DIR`: a run through the at-head tool writes into the repository's scratch, not the export's). */
const SCRATCH = process.env.SP_SCRATCH_DIR ?? path.join(repoRoot, 'out', 'scratch', 'server-persistence');
/** THE ROW'S BOUND: at most 250 ms re-run, ticks. (Until review 1 the harness added 50 ms for a commit under way and a frame in flight, and was green at 300.) */
const BATCH_TICKS = 0.25 * TICKS_PER_SECOND;

/** A seeded generator (mulberry32): the same seed, the same point. */
function seeded(seed: number): () => number {
  let a = (seed * 0x9e3779b1 + 0x6d2b79f5) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** How often the never-killed twin reads the process's island, ms (a pass is a control tick, 33 ms: most passes' ends are read). */
const TWIN_EVERY_MS = 20;

/** THE NEVER-KILLED TWIN (check 1c): the flight's island as the process that is about to die states it, by tick. */
interface Twin {
  /** The island's hash at each pass end read (`/ops.json`: the island between two passes), by its tick and its journal's place: `<tick>#<seq>`. */
  at: Map<string, string>;
  /** The journal places read at each tick (a tick read at more than one place: rows written while the island stood there). */
  seqs: Map<number, Set<number>>;
  reads: number;
  /** A read in flight when the process died (it fails with the process). */
  cut: number;
  /** A read that failed while the process was alive (the reads end there). */
  error: string | null;
  stop(): void;
}

function startTwin(vesselId: string): Twin {
  let on = true;
  const t: Twin = {
    at: new Map(),
    seqs: new Map(),
    reads: 0,
    cut: 0,
    error: null,
    stop: () => {
      on = false;
    },
  };
  void (async () => {
    while (on) {
      try {
        const o = await ops();
        const i = o.islands?.find((x) => x.members.includes(vesselId));
        if (i) {
          t.at.set(`${i.tick}#${i.seq}`, i.hash);
          const s = t.seqs.get(i.tick) ?? new Set<number>();
          s.add(i.seq);
          t.seqs.set(i.tick, s);
        }
        t.reads++;
      } catch (e) {
        // (After `stop`, the read the kill cut; before it, a fault of the read, which the point fails on.)
        if (on) t.error = (e as Error).message;
        else t.cut++;
        return;
      }
      await sleep(TWIN_EVERY_MS);
    }
  })();
  return t;
}

interface StoreView {
  vessels: { id: string; state: number; pad: string | null; island_id: string | null }[];
  crafts: { id: string; vessel_id: string; owner_account: string | null }[];
  pads: { site_id: string; pad_id: string; vessel_id: string; account_id: string | null; state: number; tick_to: number | null }[];
  removed: string[];
  openIslands: string[];
  /**
   * THE PADS BOOKED BEFORE THEIR SEAT (the shard's side since dbb12ed3): an interval of
   * a pad's timetable in phase 'warming', the account's, no vessel - a launch held first in the queue while the ground warms.
   * Kept in the directory's `interval` documents (no `pad_slot` row is written before the seat).
   */
  bookings: { key: string; accountId: string | null }[];
}

/** What the store holds, read beside the game process (the tables of 15.2 that are derived copies for SQL, and the checkpoints). */
async function storeView(): Promise<StoreView> {
  const c = new pg.Client({ connectionString: stackState().postgres.url });
  await c.connect();
  try {
    const q = async <T>(text: string): Promise<T[]> => (await c.query(text)).rows as T[];
    const vessels = await q<StoreView['vessels'][number]>('select id, state, pad, island_id from lobby.vessel');
    const crafts = await q<StoreView['crafts'][number]>('select id, vessel_id, owner_account from lobby.craft');
    const pads = await q<StoreView['pads'][number]>('select site_id, pad_id, vessel_id, account_id, state, tick_to from lobby.pad_slot');
    const removed = (await q<{ vessel_id: string }>('select vessel_id from lobby.vessel_removed')).map((r) => r.vessel_id);
    const open = await q<{ island_id: string; open: boolean }>('select distinct on (island_id) island_id, (state is not null) as open from lobby.island_ckpt order by island_id, ord desc');
    const bookings = (await q<{ key: string; body: string }>(`select key, body from lobby.directory_doc where tbl = 'interval'`))
      .map((r) => ({ key: r.key, doc: docFromText(r.body) as { phase?: string; accountId?: string | null } | null }))
      .filter((r) => r.doc?.phase === 'warming')
      .map((r) => ({ key: r.key, accountId: r.doc!.accountId ?? null }));
    return { vessels, crafts, pads, removed, openIslands: open.filter((r) => r.open).map((r) => r.island_id).sort(), bookings };
  } finally {
    await c.end();
  }
}

interface Flight {
  client: WireClient;
  player: ScriptPlayer;
  vesselId: string;
  pad: string;
  /** How far into the script the last kill point was, ticks. */
  at: number;
  /**
   * The script is being played (false from the moment the pilot leaves its seat: a pilot without a seat reads the
   * LIVE clock, and where its island had fallen behind it, held past a resume window by the point before, the
   * whole rest of the script was due at once: some three hundred frames in one turn, which the gateway's upstream
   * bucket answers by closing the socket, again at every resume while the storm lasts. That, and not a request
   * the server lost, was "the claim that was never answered" of seed 17 after seed 0).
   */
  playing: boolean;
}

describe('the kill points: combined shape, host stack, one isolate', () => {
  it(`seeds ${LABEL}: the game process killed without a word during an ascent, a reservation and a claim commit, and started again`, async () => {
    const commit = servedCommit();
    const file = path.join(SCRATCH, `kill-${LABEL}.json`);
    const points: Record<string, unknown>[] = [];
    const failures: string[] = [];
    const summary: Record<string, unknown> = { where: 'host stack (Windows host Node processes, embedded Postgres 18), combined shape, ONE isolate; never a pinned-image number', commit, batchMs: BATCH_MS ?? '250 (the role\'s default)', from: FROM, to: TO, awayS: AWAY_S, points, failures };
    const write = (): void => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, `${JSON.stringify(summary, null, 1)}\n`);
    };
    const defs = await loadLibrary();
    const scenario = defs.scenarios[SCENARIO]!;
    const health = (await (await fetch(`${endpoints().api[0]}/healthz`)).json()) as { buildId: string };
    await until('the game process active', async () => (await ops()).state === 'active', 60_000, 200);
    const first = await ops();
    summary.rules = first.rules;
    expect(first.rules?.id, 'the kill points are flown on the default rules: start the stack with --rules=default').toBe('default');
    expect(first.defsHash).toBe(hashLibrary(defs));

    // The pads this vehicle may stand on: the scenario's own first, then its site's, then the other sites of the body.
    const rank = { light: 0, medium: 1, heavy: 2 } as const;
    const own = defs.sites[scenario.site]!;
    const need = rank[own.pads.find((p) => p.id === scenario.pad)!.class];
    const sites = [own, ...Object.values(defs.sites).filter((s) => s.id !== own.id && s.bodyId === own.bodyId).sort((a, b) => (a.id < b.id ? -1 : 1))];
    const padQueue = sites.flatMap((s) => [...s.pads].sort((a, b) => (a.id === scenario.pad ? -1 : b.id === scenario.pad ? 1 : 0)).filter((p) => rank[p.class] >= need).map((p) => ({ site: s.id, pad: p.id })));
    const used = new Set<string>();
    const nextPad = (): { site: string; pad: string } => {
      const p = padQueue.find((c) => !used.has(`${c.site}/${c.pad}`));
      if (!p) throw new Error(`the range needs more pads than the library has for this vehicle (${padQueue.length}): shorten it`);
      used.add(`${p.site}/${p.pad}`);
      return p;
    };
    let made = 0;
    const account = async (tag: string): Promise<WireClient> => {
      const c = await WireClient.create(`K${tag}${(Date.now() % 1_000_000).toString(36).toUpperCase()}${made++}`.slice(0, 14), health.buildId, first.defsHash);
      c.connect();
      await c.untilOnline(20_000);
      return c;
    };
    /** Spawn on the next pad that takes the vehicle. */
    const seat = async (c: WireClient, name: string): Promise<{ vesselId: string; pad: string }> => {
      for (;;) {
        const p = nextPad();
        const r = await c.spawn({ vehicleId: scenario.vehicle, site: p.site, pad: p.pad, slot: { kind: 'live' }, name });
        if (r.ok) return { vesselId: r.vesselId, pad: `${p.site}/${p.pad}` };
      }
    };

    // The script, recorded once; every flight plays it from its own start.
    const probe = await account('P');
    const startOne = Math.ceil((probe.tickNow()! + 40 * TICKS_PER_SECOND) / 4) * 4;
    const reference = await recordScript(startOne, SCRIPT_S);
    summary.reference = { inputs: reference.script.length, cpuSeconds: reference.cpuSeconds };
    probe.stop();

    let flight: Flight | null = null;
    const pump = setInterval(() => {
      if (flight?.playing) flight.player.play(SCRIPT_S * TICKS_PER_SECOND);
    }, 5);
    const launch = async (seed: number): Promise<Flight> => {
      const client = await account(`A${seed}`);
      const s = await seat(client, `Kill ${seed}`);
      const player = new ScriptPlayer(client, reference.script, Math.ceil((client.tickNow()! + 2 * TICKS_PER_SECOND) / 4) * 4);
      return { client, player, vesselId: s.vesselId, pad: s.pad, at: 0, playing: true };
    };
    const islandOf = (o: Ops, vesselId: string): NonNullable<Ops['islands']>[number] | undefined => o.islands?.find((i) => i.members.includes(vesselId));
    const token = stackState().control!.token;

    try {
      for (const seed of SEEDS) {
        const rnd = seeded(seed);
        const kind = (['ascent', 'reservation', 'claim'] as const)[seed % 3]!;
        const method = Math.floor(seed / 3) % 2 === 0 ? 'kill' : 'exit';
        const awayS = seed === SEEDS[0] ? AWAY_S : 0;
        const point: Record<string, unknown> = { seed, kind, method };
        let twin: Twin | null = null;
        const fail = (what: string): void => {
          failures.push(`seed ${seed} (${kind}, ${method}): ${what}`);
        };
        points.push(point);
        try {
          // ---- what is in flight: the ascent, a seeded stretch further than the point before.
          const flying = flight ? islandOf(await ops(), flight.vesselId) : undefined;
          if (!flight || !flying || flight.at >= LIMIT_S * TICKS_PER_SECOND || flight.client.of('event').some((m) => m.event.type === 'partDestroyed')) {
            flight?.client.stop();
            flight = await launch(seed);
          }
          const f: Flight = flight;
          // (A claim is of a craft that has left its pad: the point is flown past the pad's clearing first.)
          const target = Math.max(kind === 'claim' ? CLEAR_S * TICKS_PER_SECOND : 0, Math.round(f.at + (f.at === 0 ? 6 + 6 * rnd() : 4 + 8 * rnd()) * TICKS_PER_SECOND));
          // THE NEVER-KILLED TWIN (check 1c): from half a second before the target to the kill, the island of the flight
          // as the process that is about to die states it (its tick and hash at a pass's end), every `TWIN_EVERY_MS`.
          await until(`seed ${seed}: the flight at T+${(Math.max(0, target - TICKS_PER_SECOND / 2) / TICKS_PER_SECOND).toFixed(1)} s`, () => f.player.at(Math.max(0, target - TICKS_PER_SECOND / 2)), 120_000, 5);
          const tw = startTwin(f.vesselId);
          twin = tw;
          await until(`seed ${seed}: the flight at T+${(target / TICKS_PER_SECOND).toFixed(1)} s`, () => f.player.at(target), 120_000, 5);
          f.at = target;
          point.flightAtS = target / TICKS_PER_SECOND;

          // ---- the transition that is under way when the process dies.
          let actor: WireClient | null = null;
          let reqId = -1;
          let actorPad: { site: string; pad: string } | null = null;
          const delayMs = kind === 'reservation' ? Math.round(500 * rnd()) : kind === 'claim' ? Math.round(350 * rnd()) : 0;
          if (kind === 'reservation') {
            actor = await account(`R${seed}`);
            actorPad = nextPad();
          } else if (kind === 'claim') {
            // The pilot leaves its seat in flight (the craft flies on, unattended) and claims it again.
            await until(`seed ${seed}: the craft off its pad's record`, async () => (await storeView()).vessels.find((v) => v.id === f.vesselId)?.pad === null, 40_000, 500);
            // (`KILL_PLAY_ON=1` keeps the script playing, as the harness did until builder 5: the reproduction of the storm.)
            f.playing = process.env.KILL_PLAY_ON === '1';
            const left = await f.client.detach();
            if (!left.ok) fail(`the pilot could not leave its seat: ${left.reason}`);
            await sleep(300);
            actor = f.client;
          }
          point.delayMs = delayMs;
          const seatedAtKill = kind !== 'claim';

          // What the writer did since this process started (the cost of a batch interval: `STACK_GAME_BATCH_MS`).
          {
            const o = (await ops()) as Ops & { uptimeS?: number };
            point.writer = { uptimeS: o.uptimeS, transactions: o.store.transactions, batches: o.store.batches, rows: o.store.rows, commitP50: o.store.commitP50, commitP99: o.store.commitP99, oldestUnwrittenMs: (o.store as { oldestUnwrittenMs?: number | null }).oldestUnwrittenMs ?? null, lagP99Ms: (o.store as { lagP99?: number | null }).lagP99 ?? null, lagMax: (o.store as { lagMax?: unknown }).lagMax ?? null, passMaxMs: o.shard?.passMax ?? null, passP99Ms: o.shard?.passP99 ?? null, lastSiteLoadMs: o.shard?.ground.lastSiteMs ?? null, sitesHeld: o.shard?.ground.sites ?? null };
          }
          // ---- THE KILL. Every client's network is down from here: none resumes before it is let.
          const clients = [f.client, ...(actor && actor !== f.client ? [actor] : [])];
          for (const c of clients) c.blocked = true;
          if (kind === 'reservation') reqId = actor!.sendSpawn({ vehicleId: scenario.vehicle, site: actorPad!.site, pad: actorPad!.pad, slot: { kind: 'live' }, name: `Res ${seed}` });
          if (kind === 'claim') reqId = actor!.sendAttach(f.vesselId);
          if (delayMs > 0) await sleep(delayMs);
          // (The twin's reads end here; one in flight fails with the process: counted as `cut`.)
          tw.stop();
          const tKill = performance.now();
          if (method === 'kill') await control('kill', 'game');
          else {
            const res = await fetch(`${endpoints().api[0]}/ops/fault/exit`, { method: 'POST', headers: { 'x-ops-token': token } });
            if (res.status !== 202) fail(`the operator's exit command answered ${res.status}`);
            await until('the game process gone', async () => !((await control('status')).processes as { name: string; running: boolean }[]).find((p) => p.name === 'game')!.running, 15_000, 20);
          }
          point.killMs = performance.now() - tKill;
          // What the clients had been told when the process died (a moment for what was on the wire).
          await sleep(150);
          const seen = { frameTick: f.client.frameTick, durableTick: f.client.durableTick, lastAckedSeq: f.client.lastAckedSeq, sentInputs: f.player.sentInputs, answered: actor && reqId >= 0 ? actor.answerTo(reqId) : null };
          point.seen = { ...seen, answered: seen.answered ? seen.answered.ok : null };

          // ---- THE STORE REPLAYED OUTSIDE THE PROCESS (review 1, finding 8), while nothing writes: every open island
          // from its last durable checkpoint with its journal, restored in this process (./replay.ts). What the new
          // process says it restored is held to it below, island by island, to the tick and the hash.
          const replayed = REPLAY ? await replayStore(defs) : null;
          if (replayed) {
            point.replay = { ms: Math.round(replayed.ms), seq: replayed.seq, islands: replayed.islands.length };
            if (replayed.restoredInexact.length > 0) fail(`the replay outside the process restored inexactly: ${replayed.restoredInexact.join(', ')}`);
            if (replayed.inTwoIslands.length > 0) fail(`a vessel is a member of two islands in the store's checkpoints: ${replayed.inTwoIslands.join(', ')}`);
            if (replayed.inAnIslandAndByValue.length > 0) fail(`a vessel is in an island's checkpoint AND stored by value outside every island (vessel_dyn): ${replayed.inAnIslandAndByValue.join(', ')}`);
          }

          // THE STORE THE NEW PROCESS WILL RESTORE FROM, read here while nothing writes (as the replay is): the open
          // islands of check 1 are this read's. (Read after the new process is active, as until builder 16, it raced
          // that process: kill seed 39 found its restored i1, i3, i4 "not the store's open islands i1, i4" where the
          // replay of the store before the start had restored the same three, tick for tick and hash for hash - the
          // new process had closed i3 by the time the store was read.)
          const atKill = await storeView();
          // ---- THE START, and what the new process restored.
          const started = await control('start', 'game');
          await until('the new game process active', async () => (await ops()).state === 'active', 60_000, 100);
          point.downMs = performance.now() - tKill;
          point.startMs = started.ms;
          const after = await ops();
          const store = await storeView();
          point.restoreMs = after.ready?.restoreMs;
          point.islands = after.ready?.islands.length;
          if (!after.ready?.restored) fail('the new process did not restore');
          if ((after.ready?.restoredInexact.length ?? 0) > 0) fail(`restored inexactly: ${after.ready!.restoredInexact.join(', ')}`);
          // 1. Every island is back: the open islands of the store it restored from are the process's. (What the new
          // process opened or closed before the store was read again is kept beside the point, not judged.)
          const restored = (after.ready?.islands ?? []).map((i) => i.islandId).sort();
          point.openAtKill = atKill.openIslands;
          if (JSON.stringify(store.openIslands) !== JSON.stringify(atKill.openIslands)) point.openOnceActive = store.openIslands;
          if (JSON.stringify(restored) !== JSON.stringify(atKill.openIslands)) fail(`the islands restored (${restored.join(', ')}) are not the store's open islands (${atKill.openIslands.join(', ')})`);
          // 1b. THE ISLAND'S STATE: each island the new process restored stands at the tick AND THE HASH of the store's
          // last durable checkpoint replayed through its journal outside the process.
          if (replayed) {
            // (By tick, journal's place and hash: the two restores replayed the same rows.)
            const theirs = (after.ready?.islands ?? []).map((i) => `${i.islandId}@${i.tick}/${i.seq}#${i.hash}`).sort();
            const ours = replayed.islands.map((i) => `${i.islandId}@${i.tick}/${i.seq}#${i.hash}`).sort();
            point.replayAgrees = JSON.stringify(theirs) === JSON.stringify(ours);
            if (!point.replayAgrees) fail(`the new process restored ${theirs.join(', ')}; the store replayed outside it gives ${ours.join(', ')}`);
          }
          const mine = after.ready?.islands.find((i) => islandOf(after, f.vesselId)?.islandId === i.islandId);
          // 1c. THE NEVER-KILLED TWIN: the restored island at the restore's tick against the island the process that
          // died stated at that tick (a pass's end it was read at, check 1c above), by hash. Where no read fell on the
          // restore's tick the point has no twin, said in its line.
          if (mine) {
            const live = tw.at.get(`${mine.tick}#${mine.seq}`);
            // (Reads at the restore's tick at ANOTHER place in the journal: another state of that tick, kept and not judged.)
            const tickOnly = [...(tw.seqs.get(mine.tick) ?? [])].filter((s) => s !== mine.seq).map((s) => ({ seq: s, hash: tw.at.get(`${mine.tick}#${s}`)!, sameHash: tw.at.get(`${mine.tick}#${s}`) === mine.hash }));
            const ticks = [...tw.seqs.keys()];
            point.twin = { reads: tw.reads, ticksRead: tw.seqs.size, cut: tw.cut, error: tw.error, readFrom: ticks.length ? Math.min(...ticks) : null, readTo: ticks.length ? Math.max(...ticks) : null, restoredSeq: mine.seq, atRestoreTick: live !== undefined, same: live === undefined ? null : live === mine.hash, tickOnly };
            if (tw.error !== null) fail(`the twin's read of /ops.json failed while the process was alive: ${tw.error}`);
            if (live !== undefined && live !== mine.hash) fail(`THE RESTORE IS NOT THE ISLAND THAT WAS KILLED: at the restore's tick ${mine.tick} and its journal's place ${mine.seq} the process that died stated the island's hash ${live}, the restored island's is ${mine.hash}`);
          }
          if (!mine) fail('the ascending island was not restored');
          else if (!seatedAtKill) {
            point.restoredTick = mine.tick;
            if (mine.tick < seen.durableTick) fail(`restored at ${mine.tick}, before the tick ${seen.durableTick} the client was told is durable`);
          } else {
            // 2. At most 250 ms are re-run, and never from before a tick that was told durable.
            const lost = seen.frameTick - mine.tick;
            point.lostTicks = lost;
            point.lostMs = (lost / TICKS_PER_SECOND) * 1000;
            point.restoredTick = mine.tick;
            // THE ROW'S NUMBER, NOT A LOOSER ONE (review 1, finding 8: the suite said clean at 300 ms): 250 ms, and a point
            // past it names what the writer and the isolate were doing when the process died.
            if (lost > BATCH_TICKS) fail(`${point.lostMs} ms between the last frame the client was sent (tick ${seen.frameTick}) and the restored tick ${mine.tick}: the row says at most 250 (a ${kind} point; before the kill: ${JSON.stringify(point.writer)})`);
            if (mine.tick < seen.durableTick) fail(`restored at ${mine.tick}, before the tick ${seen.durableTick} the client was told is durable`);
          }
          // 4. Transitions whole or absent (the structure of every restored store).
          const vesselIds = new Set(store.vessels.map((v) => v.id));
          for (const c of store.crafts) if (!vesselIds.has(c.vessel_id)) fail(`craft ${c.id} names the vessel ${c.vessel_id}, which has no row`);
          for (const p of store.pads) if (!vesselIds.has(p.vessel_id) && !store.removed.includes(p.vessel_id)) fail(`the interval of ${p.site_id}/${p.pad_id} names ${p.vessel_id}, which has no row and was not removed`);
          for (const v of store.vessels) if (v.island_id !== null && !store.openIslands.includes(v.island_id)) fail(`vessel ${v.id} is in ${v.island_id}, which is not open`);
          if (kind === 'reservation') {
            const crafts = store.crafts.filter((c) => c.owner_account === actor!.accountId);
            const intervals = store.pads.filter((p) => p.account_id === actor!.accountId);
            const onPad = crafts.length === 1 ? store.vessels.find((v) => v.id === crafts[0]!.vessel_id)?.pad ?? null : null;
            const whole = crafts.length === 1 && intervals.length === 1 && onPad === `${actorPad!.site}/${actorPad!.pad}` && intervals[0]!.vessel_id === crafts[0]!.vessel_id;
            // BOOKED (since dbb12ed3): the launch's pad booked and its ground warming when the
            // process died - no craft and no seat yet, the account's 'warming' interval in the store. A transition of its
            // own, whole: the restored directory tells its host the pad again and seats the launch at the host's word.
            const booked = crafts.length === 0 && intervals.length === 0 && store.bookings.filter((b) => b.accountId === actor!.accountId).length === 1;
            const absent = crafts.length === 0 && intervals.length === 0 && !booked;
            point.outcome = whole ? 'whole' : booked ? 'booked' : absent ? 'absent' : 'HALF';
            if (!whole && !absent && !booked) fail(`the reservation is neither whole, booked nor absent: ${crafts.length} craft, ${intervals.length} pad interval(s), on ${onPad}, ${store.bookings.length} booking(s)`);
            if (seen.answered?.ok && !whole) fail('the reservation was answered before the kill and is not there after it');
          }
          /** The claim as the restored universe holds it, before any client is back: the pilot is aboard the island, or is not. */
          let claimed = false;
          if (kind === 'claim') {
            const crafts = store.crafts.filter((c) => c.vessel_id === f.vesselId);
            if (crafts.length !== 1 || crafts[0]!.owner_account !== f.client.accountId) fail(`the claimed craft is there ${crafts.length} times after the kill (owner ${crafts[0]?.owner_account ?? 'none'})`);
            const aboard = islandOf(after, f.vesselId)?.pilots ?? [];
            claimed = aboard.some((p) => p.accountId === f.client.accountId);
            if (aboard.some((p) => p.connected)) fail(`a pilot is connected after the restart while every client is away: ${JSON.stringify(aboard)}`);
            point.outcome = claimed ? 'seated' : 'not seated';
            if (seen.answered?.ok && !claimed) fail('the claim was answered before the kill and the seat is not the pilot\'s after it');
          }

          // 5. Held for its client: the island stands at its restored tick, its pilot away (the restart tells the
          // island that the socket is gone: an input, so its hash is another than the restore's and stands from
          // there); past the resume window for the first point of a range.
          if (seatedAtKill && mine) {
            await sleep(1200);
            const held = islandOf(await ops(), f.vesselId);
            // (`sameHash`: inside the resume window nothing is done to the island. At the window's end the universe puts
            // an island that is still held on a private clock of its own, which the island is told: its hash is
            // another from there, its tick the same. Seed 0 of the first range showed it.)
            const stands = async (when: string, sameHash: boolean): Promise<void> => {
              const i = islandOf(await ops(), f.vesselId);
              if (!i || !held) return fail(`${when}: the island is not there`);
              if (i.tick !== mine.tick || (sameHash && i.hash !== held.hash)) fail(`${when}: the island moved while its pilot was away (tick ${i.tick} hash ${i.hash}; restored at ${mine.tick}, standing with ${held.hash})`);
              if (i.pilots.length !== 1 || i.pilots[0]!.connected) fail(`${when}: the island's pilots are ${JSON.stringify(i.pilots)} while every client is away`);
            };
            await sleep(1000);
            await stands('2.2 s after the restart', true);
            if (awayS > 0) {
              await sleep(awayS * 1000 - 2200);
              await stands(`${awayS} s after the restart, past the resume window`, false);
              const o = await ops();
              const i = islandOf(o, f.vesselId);
              point.heldPastWindow = { awayS, held: i?.held, behind: i?.behind, sameHashAsInTheWindow: i?.hash === held?.hash, liveTick: Math.floor(o.universe?.liveTick ?? 0) };
            }
          }

          // ---- the clients' network is back: each resumes its session.
          const tBack = performance.now();
          for (const c of clients) c.blocked = false;
          for (const c of clients) await c.untilOnline(40_000);
          point.resumeMs = performance.now() - tBack;
          const welcome = f.client.of('welcome').at(-1)!;
          point.lastInputSeq = welcome.resumed?.lastInputSeq;
          if (seatedAtKill && welcome.resumed?.vesselId !== f.vesselId) fail(`the pilot resumed with the seat ${welcome.resumed?.vesselId ?? 'none'}, not ${f.vesselId}`);
          // 3. No acknowledged input is lost.
          if ((welcome.resumed?.lastInputSeq ?? 0) < seen.lastAckedSeq) fail(`input ${seen.lastAckedSeq} was acknowledged before the kill; the resumed session holds up to ${welcome.resumed?.lastInputSeq}`);
          if ((welcome.resumed?.lastInputSeq ?? 0) > seen.sentInputs) fail(`the resumed session holds input ${welcome.resumed?.lastInputSeq}, more than the ${seen.sentInputs} sent`);
          if (kind === 'reservation') {
            const w = actor!.of('welcome').at(-1)!;
            const seatedNow = w.resumed?.vesselId ?? null;
            // (Whole: seated at the kill and after it. Booked: seated once the restored host has warmed the pad's ground again,
            // before the session is back or after. Absent: no seat.)
            if (point.outcome !== 'booked' && (point.outcome === 'whole') !== (seatedNow !== null)) fail(`the reservation is ${String(point.outcome)} in the store and the resumed session's seat is ${seatedNow ?? 'none'}`);
            // (A spawn that was not answered is sent again by the session layer after the resume: answered once, then.)
            const answered = await until('the answer to the reservation', () => actor!.answerTo(reqId) !== null, 12_000, 50).then(() => true, () => false);
            if (!answered) fail('the reservation was never answered: not before the kill and not when the session sent it again');
            const answer = actor!.answerTo(reqId);
            point.answer = answer ? (answer.ok ? 'ok' : answer.reason) : null;
            if (point.outcome === 'booked' && seatedNow === null && answer?.ok !== true) fail(`the booked launch was not carried out: ${String(point.answer)}`);
            if (answer?.ok) {
              const crafts = (await storeView()).crafts.filter((c) => c.owner_account === actor!.accountId);
              if (crafts.length !== 1) fail(`the reservation is answered and the account has ${crafts.length} craft (one request, sent twice across the kill)`);
            }
            actor!.stop();
          }
          let seated = seatedAtKill;
          if (kind === 'claim') {
            // The resumed session is told the seat the restored universe holds. (A claim that was not answered is SENT
            // AGAIN by the session layer after the resume, as every request without an answer is: the pilot may be
            // seated a moment later by that, which is the request carried out once, not a half. Seed 17 of the first
            // range showed it.)
            const seatedNow = welcome.resumed?.vesselId ?? null;
            if (seatedNow !== (claimed ? f.vesselId : null)) fail(`the restored universe holds the claim as ${claimed ? 'made' : 'not made'} and the resumed session's seat is ${seatedNow ?? 'none'}`);
            const answered = await until('the answer to the claim', () => f.client.answerTo(reqId) !== null, 8_000, 50).then(() => true, () => false);
            if (!answered) {
              fail('the claim was never answered: not before the kill and not when the session sent it again');
              const o = await ops();
              point.diagnosis = { reqId, pending: f.client.session.pendingRequests, heard: f.client.kept.slice(-14).map((m) => `${m.type}${'reqId' in m ? `#${m.reqId}` : 'cmdId' in m ? `#${m.cmdId}` : m.type === 'rateLimited' ? `:${m.what}` : m.type === 'welcome' ? `:${m.resumed ? 'resumed' : 'new'}` : ''}`), refusals: f.client.refusals, closes: f.client.closes.slice(-8), connects: f.client.connects, sentInputs: f.player.sentInputs, scriptNext: f.player.next, scriptLength: f.player.script.length, phase: f.client.session.phase, gateway: o.gateway, shardInputs: o.shard?.inputs, pilots: o.islands?.map((i) => i.pilots), universe: o.universe, store: o.store };
            }
            const answer = f.client.answerTo(reqId);
            point.answer = answer ? (answer.ok ? 'ok' : answer.reason) : null;
            await sleep(300);
            const pilots = islandOf(await ops(), f.vesselId)?.pilots ?? [];
            seated = pilots.some((p) => p.accountId === f.client.accountId);
            point.seatedAfterResume = seated;
            if (answer?.ok && !seated) fail('the claim is answered and the pilot is not aboard');
            // (A flight whose pilot left its seat is no flight of the script any more: the next point launches.)
            f.at = Infinity;
          }
          if (seated) {
            // The levers are where the pilot left them: stated again, as a seat does when its link is back.
            await until('the pilot connected again in the universe', async () => islandOf(await ops(), f.vesselId)?.pilots.some((p) => p.connected) ?? false, 10_000, 100);
            if (f.player.lastControls) f.player.send(f.player.lastControls, f.client.tickNow()!);
          }
          // The island steps again (the resume window holds the live clock until it ends).
          const tStep = performance.now();
          await until('the island stepping again', async () => (islandOf(await ops(), f.vesselId)?.tick ?? -1) > (mine?.tick ?? Infinity), 90_000, 200);
          point.steppingAfterMs = performance.now() - tStep;
          point.destroyed = f.client.of('event').filter((m) => m.event.type === 'partDestroyed').length;
        } catch (e) {
          twin?.stop();
          fail(`the point did not finish: ${(e as Error).message}`);
          // A point that broke leaves the process in an unknown state: bring it up for the next one.
          const status = (await control('status')).processes as { name: string; running: boolean }[];
          if (!status.find((p) => p.name === 'game')!.running) await control('start', 'game');
          await until('the game process active', async () => (await ops()).state === 'active', 60_000, 200);
          flight?.client.stop();
          flight = null;
        }
        point.failures = failures.filter((x) => x.startsWith(`seed ${seed} `)).length;
        write();
        console.log(`kill point ${JSON.stringify(point)}`);
      }
    } finally {
      clearInterval(pump);
      flight?.client.stop();
    }
    const lost = points.map((p) => p.lostMs as number | undefined).filter((x): x is number => x !== undefined).sort((a, b) => a - b);
    summary.flown = points.length;
    summary.failed = new Set(failures.map((x) => x.slice(0, x.indexOf(' (')))).size;
    summary.lostMs = lost.length ? { min: lost[0], median: lost[Math.floor(lost.length / 2)], max: lost[lost.length - 1] } : null;
    // The whole distribution, and the writer's cost at this batch interval (transactions a second of process life, the commit's median and 99th percentile over the points).
    summary.lostMsAll = lost.map((x) => Math.round(x));
    {
      const w = points.map((p) => p.writer as { uptimeS?: number; transactions: number; commitP50: number | null; commitP99: number | null } | undefined).filter((x): x is NonNullable<typeof x> => x !== undefined && (x.uptimeS ?? 0) > 5);
      const med = (v: number[]): number | null => (v.length ? [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)]! : null);
      summary.writer = { transactionsPerS: med(w.map((x) => x.transactions / x.uptimeS!)), commitP50Ms: med(w.map((x) => x.commitP50 ?? 0)), commitP99Ms: med(w.map((x) => x.commitP99 ?? 0)), points: w.length };
    }
    // THE NEVER-KILLED TWIN (check 1c): the points whose restore's tick was read before the kill, and how many of those differ.
    {
      const t = points.map((p) => p.twin as { atRestoreTick: boolean; same: boolean | null; tickOnly: { sameHash: boolean }[] } | undefined).filter((x): x is NonNullable<typeof x> => x !== undefined);
      // (`tickOnly`: points with a read at the restore's tick at another place in the journal - another state of that
      // tick - and of those reads, how many stated the restored hash all the same.)
      const other = t.flatMap((x) => x.tickOnly);
      summary.twin = { points: t.length, atRestoreTick: t.filter((x) => x.atRestoreTick).length, same: t.filter((x) => x.same === true).length, differ: t.filter((x) => x.same === false).length, tickOnly: { points: t.filter((x) => x.tickOnly.length > 0).length, reads: other.length, sameHash: other.filter((x) => x.sameHash).length } };
    }
    summary.outcomes = points.reduce<Record<string, number>>((acc, p) => {
      const k = `${String(p.kind)}:${String(p.outcome ?? '-')}`;
      acc[k] = (acc[k] ?? 0) + 1;
      return acc;
    }, {});
    write();
    console.log(JSON.stringify({ ...summary, points: undefined }, null, 1));
    expect(failures, `kill points ${LABEL}`).toEqual([]);
  }, 3_000_000);
});

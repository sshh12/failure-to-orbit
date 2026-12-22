/**
 * A HAND-OVER UNDER THE CANONICAL CUT CANNOT BE TOLD (F21, item 1: the law of a migration - the universe cannot
 * tell how many hosts flew it). two-hosts.test.ts flew Bob's island to a second host before anything was handed to
 * a session; under `HOST_RIG_SHARED=1` it was red - Bob's input applied at ..079 on two hosts and at ..072 in one
 * isolate - because the case made its second host NOT shared: the island it was handed rested on another grid (the
 * cut's last landing ..072 under its clock's ..079, against the clock's tick itself), and the rouse of an input lands
 * it where the grid of its host says (F21's trace: the first differing row of Bob's journal is the rouse's `advance`,
 * row 5). Every host of a shard is shared (server/shard/core.ts, seam.ts); a host refuses an island handed to it by a
 * host of the other kind (`MigratingIsland.cut`, switch `migrate.cut`).
 *
 * THIS SWEEP holds the law where the cut makes it hard: SEEDED hand-overs of Bob's island between two shared hosts
 * (from the first to the second and back: both directions), with a pass AT EVERY UP-TIME TICK of a window round each
 * hand-over and an input of Bob's given at every one of them (stamped now, or ahead of the island: queued in it
 * across the hand-over), one given just before or just after the hand-over itself (in some seeds a STAGE), on clocks
 * of the rates the cut strides differently (1 to the physics warp), resting or under thrust, and under a work bound
 * tight enough that the island waits for its bucket. THE SAME FLIGHT ON ONE HOST: at every pass end where the island
 * stands, its hash, whether it is behind and its clock's tick; every answer to an input (its number, its fate, its
 * applied tick); everything the host that holds the island tells of it (operations, events, acknowledgements, a
 * queued input's application or drop); BOB'S JOURNAL ROW FOR ROW in every row that carries a decision (an input, a
 * vessel added or removed, a settle, the margins ...: kind, tick, epoch and content, in order; the two hosts' rows
 * joined in the order they were written, their seqs following on); and both journals replayed from the island as it
 * left its host the first time are the island at the end.
 *
 * WHAT IS NOT ROW FOR ROW, AND WHY (F21's finding): THE DIVISION OF THE `step` ROWS - how far a run of single steps had
 * reached when a row was cut for it. A run is cut where a batch of its host writes it (`writeAhead`, `batchDue`), where
 * a checkpoint is written, and at the hand-over (`emigrate` writes the open run; the arriving bytes are the receiver's
 * checkpoint); two hosts make their batches at moments of their own (one's batch does not write the other's islands).
 * It is the host's bookkeeping, not the island: under the cut a replay derives every step the island's state forces
 * (`fillByRule`) and a step it did not force is written (`unforced`), so the replays agree (asserted), and the restore
 * lane replays journals cut wherever a kill falls (F20: 0 of 39,628 operations differ). Every seed's raw rows differ so.
 * THE TWO FAULTS THIS SWEEP FOUND ARE CURED WITH IT: the bucket of the work bound and whether the island is behind (with
 * its ground's wait or hold and its catching up) travel with the island (`MigratingIsland.kept`, switch `migrate.kept`;
 * seeds 14 and 23 of the first 24 - the receiving host gave its own bucket, the island did not fall behind).
 */
import { describe, expect, it } from 'vitest';
import { WARP_LEVELS } from '@/core/contracts/defs';
import type { JournalRow } from '@/core/contracts/universe';
import type { IslandDeps } from '@/sim/island';
import { replayJournal, UniverseHost, type MigratingIsland, type RunOptions, type SeatInput } from '@/universe/host';
import { IslandStream } from '@/universe/messages';
import { TPS } from './fixtures';
import { FERRY, hostRig } from './hostRig';
import { rule } from './mutation';
import { messagesOver, mirrorEnds, mirrorPort } from './portRig';
import { wireExact } from './replica';

const SEEDS = Number(process.env.HANDOVER_SEEDS ?? 24);
const FROM = Number(process.env.HANDOVER_FROM ?? 1);

function rng(seed: number): () => number {
  let s = (seed * 2654435761) >>> 0;
  return () => {
    s = (Math.imul(s ^ (s >>> 15), 2246822507) + 0x9e3779b9) >>> 0;
    s = Math.imul(s ^ (s >>> 13), 3266489909) >>> 0;
    return ((s ^= s >>> 16) >>> 0) / 4294967296;
  };
}

/** One seed's flight: everything is drawn before it is flown, so both arms fly the same script. */
interface Script {
  seed: number;
  /** Bob's clock's rate (a rate of his own forks him off the live clock; 1: he stays on it). */
  rate: number;
  /** His throttle before the first window: 0 - the island rests between his inputs. */
  throttle: number;
  /** Passes of a control tick before the first window, between the two and after the second. */
  lead: number;
  between: number;
  trail: number;
  /** Up-time ticks each side of a hand-over in which a pass is made at every tick and Bob gives an input at each. */
  half: number;
  /** Per window pass: the throttle given and how far ahead of the island it is stamped (0: now). */
  inputs: [throttle: number, ahead: number][][];
  /** At each hand-over: an input given to the sending host just before, or to the receiving host just after. */
  beside: ('before' | 'after')[];
  /** The work bound of every pass (`RunOptions.workPerTick`), or none: the rules' (a shared host). */
  workPerTick: number | null;
  /** The hand-over (0 or 1) beside which Bob's input is a STAGE (a piece is born of what the input does), or none. */
  stage: number | null;
}

function script(seed: number): Script {
  const next = rng(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(next() * xs.length)]!;
  const half = 3 + Math.floor(next() * 10);
  const inputs = [0, 1].map(() => Array.from({ length: 2 * half + 1 }, (): [number, number] => [Math.round(next() * 20) / 20, next() < 0.4 ? 1 + Math.floor(next() * 16) : 0]));
  return {
    seed,
    rate: pick([1, 2, 3, 4]),
    throttle: pick([0, 0, 0.5, 1]),
    lead: 4 + Math.floor(next() * 20),
    between: 2 + Math.floor(next() * 20),
    trail: 10 + Math.floor(next() * 10),
    half,
    inputs,
    beside: [pick(['before', 'after'] as const), pick(['before', 'after'] as const)],
    workPerTick: next() < 0.35 ? pick([0.6, 1.2, 2.5]) : null,
    stage: next() < 0.3 ? Math.floor(next() * 2) : null,
  };
}

interface Flown {
  rows: JournalRow[];
  answers: string[];
  passes: string[];
  /** What the host that held the island told of it, in order (`HostListener`: ops, events, acknowledgements). */
  told: string[];
  handed: number;
  /** The island as it left its host the first time (the two-host flight), and the seq of its next row. */
  start: { bytes: Uint8Array; seq: number; deps: IslandDeps } | null;
  /** Its hash at the end. */
  end: string;
}

const bytesText = (m: unknown): string => JSON.stringify(m, (_k, v: unknown) => (v instanceof Uint8Array ? `bytes:${Buffer.from(v).toString('base64')}` : v));
const rowText = (r: JournalRow): string => `${r.epoch} ${r.kind} ${r.tick} ${bytesText(r.input)}${r.bytes ? ` ${bytesText(r.bytes)}` : ''}`;

/** The rows that carry a decision: every row but a run of single steps (`step`), in order, as they are. */
const decided = (rows: readonly JournalRow[]): string[] => rows.filter((r) => r.kind !== 'step').map(rowText);

async function fly(s: Script, hosts: 1 | 2): Promise<Flown> {
  const rg = await hostRig(undefined, { recordOps: true, padDuties: false, port: hosts === 1 ? 'direct' : 'mirror-split', shared: true });
  const feed = messagesOver(rg.host, rg.u);
  rg.ship('alpha', 'ann', { x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, FERRY);
  rg.ship('beta', 'bob', { x: 0, y: 500_000, z: 0 }, { x: 0, y: 0, z: 0 }, FERRY);
  rg.seat('ann', 'alpha');
  rg.seat('bob', 'beta');
  if (s.rate !== 1) {
    const clock = rg.u.clocks.get(rg.u.pilots.get('bob')!.clockId!)!;
    expect(rg.u.timeRequest('bob', Math.floor(rg.u.tickOf(clock)), { kind: 'setRate', warpIndex: WARP_LEVELS.indexOf(s.rate as (typeof WARP_LEVELS)[number]) })).toMatchObject({ ok: true });
    rg.host.settle();
  }
  const bob = rg.u.vessels.get('beta')!.islandId!;
  const first = rg.host;
  let second: UniverseHost | null = null;
  if (hosts === 2) {
    second = new UniverseHost({ universe: mirrorPort(rg.u, { alone: true }), terrain: first.terrain, recordOps: true, padDuties: false, shared: rg.shared });
    const ends = mirrorEnds(second.u)!;
    ends.endpoint.listen((effect, at) => feed.documents.effect(effect, at));
    new IslandStream(second, { told: (effect, at) => ends.port.told(effect, at) });
  }
  const all = second ? [first, second] : [first];
  const holder = (): UniverseHost => all.find((h) => h.islands.has(bob))!;
  const out: Flown = { rows: [], answers: [], passes: [], told: [], handed: 0, start: null, end: '' };
  // WHAT THE HOST THAT HOLDS BOB'S ISLAND TELLS OF IT: the operations a replica is handed, the events, every
  // acknowledgement of his inputs (a queued one's application or its drop included).
  for (const host of all) {
    host.taps.push({
      ops: (islandId, ops) => void (islandId === bob && out.told.push(`ops ${bytesText(ops)}`)),
      events: (source, events) => void (source.islandId === bob && out.told.push(`events ${source.tick} ${bytesText(events)}`)),
      inputApplied: (accountId, islandId, seq, stampTick, appliedTick, fate) => void (accountId === 'bob' && out.told.push(`ack ${islandId === bob} ${seq} ${stampTick} ${appliedTick} ${fate}`)),
    });
  }
  const options: RunOptions = s.workPerTick !== null ? { workPerTick: s.workPerTick } : {};
  const give = (throttle: number, ahead: number, stage = false): void => {
    const host = holder();
    const stand = host.islands.get(bob)!.island.tick;
    const what: SeatInput = stage ? { kind: 'command', vesselId: 'beta', command: { kind: 'stage' } } : { kind: 'controls', vesselId: 'beta', controls: wireExact({ throttle }), sasHold: null };
    const a = host.input('bob', what, ahead > 0 ? stand + ahead : undefined);
    out.answers.push(`${a.seq} ${a.acceptance.accepted ? 'ok' : a.acceptance.reason} ${a.fate} ${a.receipt?.appliedTick ?? '-'}`);
  };
  const pass = async (toUpMs: number): Promise<void> => {
    rg.time.advance(toUpMs - rg.time.upMs());
    for (const host of all) await host.runAwaited({ upMs: rg.time.upMs() }, options);
    const h = holder().islands.get(bob)!;
    const clock = rg.u.clocks.get(rg.u.islands.get(bob)!.clockId)!;
    out.passes.push(`${rg.time.upMs()} island ${h.island.tick} ${h.island.hash()} behind ${h.behind} clock ${clock.id} ${Math.floor(rg.u.tickOf(clock))}`);
  };
  const control = async (n: number): Promise<void> => {
    for (let k = 0; k < n; k++) await pass(rg.time.upMs() + (k % 3 === 2 ? 34 : 33));
  };
  /** The hand-over in the two-host flight: the island leaves the host that holds it for the other, by value. */
  const handOver = (): void => {
    out.handed++;
    if (!second) return;
    const from = holder();
    const to = from === first ? second : first;
    out.rows.push(...from.journalOf(bob));
    const moving: MigratingIsland | null = from.emigrate(bob);
    expect(moving, `seed ${s.seed}: the island may leave its host`).not.toBeNull();
    // (The island as it left the first time: both flights' journals are replayed from it.)
    out.start ??= { bytes: moving!.bytes.slice(), seq: moving!.seq, deps: from.islandDeps };
    to.immigrate(moving!);
  };
  if (s.throttle > 0) give(s.throttle, 0);
  await control(s.lead);
  for (let w = 0; w < 2; w++) {
    // A PASS AT EVERY UP-TIME TICK of the window, and Bob's input before each; the hand-over at its middle tick.
    const now = Math.floor((rg.time.upMs() * TPS) / 1000);
    for (let i = 0; i < 2 * s.half + 1; i++) {
      const [throttle, ahead] = s.inputs[w]![i]!;
      if (i === s.half) {
        if (s.beside[w] === 'before') give(1 - throttle, 0, s.stage === w);
        handOver();
        if (s.beside[w] === 'after') give(1 - throttle, 0, s.stage === w);
      }
      give(throttle, ahead);
      await pass(Math.ceil(((now + 1 + i) * 1000) / TPS));
    }
    await control(w === 0 ? s.between : s.trail);
  }
  out.rows.push(...holder().journalOf(bob));
  out.end = holder().islands.get(bob)!.island.hash();
  for (const host of all) host.dispose();
  return out;
}

const describeScript = (s: Script): string => `seed ${s.seed} (rate ${s.rate}, throttle ${s.throttle}, a stage beside hand-over ${s.stage ?? 'none'},${s.lead}+${s.between}+${s.trail} control ticks, window of ${2 * s.half + 1} ticks, inputs beside the hand-overs ${s.beside.join('/')}, work bound ${s.workPerTick ?? 'the rules\''})`;

function firstDifference(a: readonly string[], b: readonly string[]): string | null {
  const at = a.findIndex((x, i) => x !== b[i]);
  if (at < 0 && a.length === b.length) return null;
  const i = at < 0 ? Math.min(a.length, b.length) : at;
  return `[${i}] one host: ${a[i] ?? '(none)'}\n      two hosts: ${b[i] ?? '(none)'}`;
}

describe('a hand-over under the canonical cut cannot be told (F21, item 1)', () => {
  rule('migrate.kept', `${SEEDS} seeded hand-overs of an island between two shared hosts and back, a pass and an input at every up-time tick of a window round each: every pass end, every answer to an input, everything told of the island and every row of Bob's journal that carries a decision the flight on one host's, and both journals replay to the island at the end`, async () => {
    const found: string[] = [];
    let rows = 0;
    let decisions = 0;
    let told = 0;
    let passes = 0;
    let answers = 0;
    let divided = 0;
    let bound = 0;
    for (let seed = FROM; seed < FROM + SEEDS; seed++) {
      const s = script(seed);
      const one = await fly(s, 1);
      const two = await fly(s, 2);
      expect(two.handed).toBe(2);
      rows += one.rows.length;
      decisions += one.rows.filter((r) => r.kind !== 'step').length;
      told += one.told.length;
      passes += one.passes.length;
      answers += one.answers.length;
      if (s.workPerTick !== null) bound++;
      // (Every row of the joined journal is the next of its island: `(island, seq)` names a row once, whichever host wrote it.)
      expect(two.rows.map((r) => r.seq), `seed ${seed}: the rows of the two hosts follow on`).toEqual(two.rows.map((_r, i) => i));
      // BOTH JOURNALS, REPLAYED FROM THE ISLAND AS IT LEFT ITS HOST THE FIRST TIME, ARE THE ISLAND AT THE END (the
      // replay of a shared host's journal is on the cut: `replayJournal`).
      // (The rows after the island as it left: in the two hosts' journal from its next seq; in the one host's after as
      // many rows that carry a decision as stood before it - its seqs are not the two hosts' where a run was cut.)
      const start = two.start!;
      const before = two.rows.filter((r) => r.seq! < start.seq && r.kind !== 'step').length;
      const after = (f: Flown): JournalRow[] => {
        if (f === two) return f.rows.filter((r) => r.seq! >= start.seq);
        let seen = 0;
        return f.rows.filter((r) => (seen >= before ? true : (r.kind !== 'step' && seen++, false)));
      };
      const replayed = (f: Flown): string => replayJournal(start.deps, start.bytes, after(f), { canonicalCut: true }).hash();
      for (const [what, a, b] of [
        ['passes', one.passes, two.passes],
        ['answers', one.answers, two.answers],
        ['told', one.told, two.told],
        ['rows that carry a decision', decided(one.rows), decided(two.rows)],
        ['the end', [one.end, replayed(one)], [two.end, replayed(two)]],
      ] as const) {
        const d = firstDifference(a, b);
        if (d !== null) {
          found.push(`${describeScript(s)}: ${what} ${d}`);
          break;
        }
      }
      if (replayed(one) !== one.end) found.push(`${describeScript(s)}: the journal of one host replayed is ${replayed(one)}, the island at the end ${one.end}`);
      if (firstDifference(one.rows.map(rowText), two.rows.map(rowText)) !== null) divided++;
    }
    expect(found.join('\n')).toBe('');
    console.log(`hand-overs under the cut: ${SEEDS} seeds from ${FROM} (${bound} under a tight work bound), ${2 * SEEDS} hand-overs; ${passes} pass ends, ${answers} answers to inputs, ${told} things told of the island (operations, events, acknowledgements) and ${decisions} rows that carry a decision (of ${rows} rows) compared, 0 differ, and both journals replay to the island at the end; the runs of steps divided otherwise in ${divided} seeds (where the hosts' batches and the hand-over cut a run)`);
  }, 600_000);

  rule('migrate.cut', 'an island is handed only between hosts of one kind: a host that is not shared refuses an island a shared host lets go (it would land it on another grid), and the island can be handed on to a host of its kind', async () => {
    const rg = await hostRig(undefined, { recordOps: true, padDuties: false, port: 'mirror-split', shared: true });
    rg.ship('beta', 'bob', { x: 0, y: 500_000, z: 0 }, { x: 0, y: 0, z: 0 }, FERRY);
    rg.seat('bob', 'beta');
    rg.run(1);
    const bob = rg.u.vessels.get('beta')!.islandId!;
    const moving = rg.host.emigrate(bob)!;
    expect(moving.cut).toBe(true);
    const other = new UniverseHost({ universe: mirrorPort(rg.u, { alone: true }), terrain: rg.host.terrain, recordOps: true, padDuties: false, shared: false });
    let refused: string | null = null;
    try {
      other.immigrate(moving);
    } catch (e) {
      refused = e instanceof Error ? e.message : String(e);
    }
    expect(refused ?? '(taken)', 'a host that is not shared takes an island off the canonical cut').toMatch(/canonical cut/);
    expect(other.islands.has(bob)).toBe(false);
    const kin = new UniverseHost({ universe: mirrorPort(rg.u, { alone: true }), terrain: rg.host.terrain, recordOps: true, padDuties: false, shared: true });
    expect(kin.immigrate(moving).island.tick).toBe(moving.tick);
    for (const host of [rg.host, other, kin]) host.dispose();
  });
});

/**
 * THE CLOCK'S PENDING CHANGE AT THE REPLICA (protocol 11, `ClockState.pending`; request lead-20 and the lead's answer of
 * 2026-12-08: "in a shared universe a change of a clock's rate takes effect a stated lead after it is decided"). The server
 * decides a change of rate at or below the physics warp, states it in the clock's word as PENDING `rules.time.rateChangeLead`
 * ahead (0.4 s, 48 ticks at 1x, since the lead's contract line of 2026-12-15 in universe-directory's 87f85248; 0.25 s and 30
 * ticks when builder 17 wrote this case - the counts of 30 below are of then), and queues the island's `rate` input at the
 * decision, stamped at the change's tick and carried when it is queued (`ahead` the lead). The client's session tells the replica the word with its pending change
 * (`PredictingReplica.clockWord`): the announcement of the input stamped there - the replica takes the change AT THAT TICK.
 *
 * THE SCENE: a capsule on its orbit under the canonical cut (unframed.test's: the server is the island itself, its stream
 * handed to the replica a way of 9 real ticks late, the replica drawing 18 ticks ahead of the server - a session's lead at
 * 150 ms; the word and the input reach it 26 ticks after the decision, before it stands at the change). A second in, the
 * server decides 1x -> 4x (the physics warp's top):
 *   'pending'     the word with the change pending 30 ticks ahead, the input queued there and carried;
 *   'superseded'  the same, then before it takes effect a second decision REPLACES it (the universe's planner's rule):
 * the second word names a change to 2x 30 ticks after the second decision and no
 *                 longer the first; the island's input for the first is superseded by one of the same stamp restating 1x,
 *                 and the second's is queued at its own stamp - both carried;
 *   'no lead'     THE TWIN, protocol 10's form: the change at once - the word anchored at the decision at 4x, the input
 *                 applied in the call there - which reaches a replica that has passed it (it can fail: a replay at the change).
 * HELD in 'pending': THE REPLICA IS THE SERVER'S ISLAND AT EVERY SETTLED CONTROL TICK (the ticks at which the input waits in
 * the server's queue among them), the change taken at its tick - the replica's island at 1x before it and at the new rate from
 * it -, NO REPLAY AT THE CHANGE (no replay of cause 'rate'), the ring within its bound (cutRing.test's: the grid's rails states
 * over its span of real time and four), the word held against the carried input (agreed, none contradicted or unmatched),
 * nothing asked. (The queued input's own placement - into the island's queue where the server's island stood, the decision's
 * tick, which the replica stood past when it came - is one replay of cause 'input' from there: unframed.test.) In
 * 'superseded' the same but for the replay: the second decision reaches a replica that has drawn past the first change (a
 * pass after the decision, the way and the lead are 27 ticks against the change's 30), which it replays away (cause 'rate').
 * MEASURED, NOT HELD: 'pending' on the client's lines at 300 ms - the word comes 26 ticks after the decision and the replica
 * draws 18 ahead: 44 past the decision, 14 past the change; the lead of request lead-20 (a trip, a pass, a flush) does not
 * cover the replica's own lead, so the change is replayed there (the hand-off says so).
 * Every flight is a counted number of real ticks; a ring over its bound stops the flight at that count.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_UNIVERSE_RULES, type IslandOpMessage } from '@/core/contracts/net';
import { PredictingReplica } from '@/client/net/replica';
import { CONTROL_TICKS } from '@/sim/clock';
import { cutStride, decodeIsland, encodeIslandInput, type AdvanceReport, type IslandDeps, type IslandInput } from '@/sim/island';
import { HOST, input, loadLibrary, orbiter, PILOT, setup, type Setup } from '../sim-island/helpers';
import { EARTH_MU, islandOf, LEO, type SharedScene } from '../docking/wreckScenes';

let s: Setup;
beforeAll(async () => {
  s = setup(await loadLibrary());
});

const REAL = 120;
const PASS = 4;
const FRAME_PERIOD = 2;
const TAIL_S = 6;
/**
 * The way and the lead, ticks of real time: unframed.test's and cutRing.test's (the stream 9 late, the replica 18 ahead), and
 * THE CLIENT'S LINES AT 300 ms (a one-way trip of 18, at most a pass of the host and a flush of the session layer: 26 - the
 * sum request lead-20 made its lead of; the replica 18 ahead, a session's lead at 150 ms).
 */
const NEAR = { way: 9, lead: 18 };
const LINES = { way: 26, lead: 18 };
/** The decision (1 s in), the rate change's lead in ticks at 1x (the rules' `time.rateChangeLead`), and the second decision of 'superseded' (10 ticks of real time later). */
const DECIDE_AT = REAL;
const CHANGE_LEAD = Math.round(DEFAULT_UNIVERSE_RULES.time.rateChangeLead * REAL);
const SECOND_AT = DECIDE_AT + 3 * PASS;
/** The ring's bound (cutRing.test's): the grid's 30 rails states a second of real time over its span, and four. */
const RING_BOUND = TAIL_S * 30 + 4;

type Variant = 'pending' | 'superseded' | 'no lead';

interface Flown {
  /** The decision's tick, and the tick the rate changes at on the server (the second decision's change in 'superseded'). */
  decided: number;
  change: number;
  finalRate: number;
  compared: number;
  inQueue: number;
  differ: string[];
  asked: string[];
  /** The rate of the replica's island at each tick it was drawn at (the app's frames), as `tick:rate` changes. */
  drawn: string[];
  ringMost: number;
  replica: PredictingReplica;
}

class Bound extends Error {}

const capsule = (): SharedScene => {
  const v = orbiter(s.defs, 'alpha', 7, EARTH_MU, LEO);
  v.w = { x: 0.03, y: 0, z: 0 };
  return { members: [{ vessel: v, pilot: PILOT }], rules: DEFAULT_UNIVERSE_RULES, ticks: 0 };
};

function fly(variant: Variant, link: { way: number; lead: number } = NEAR): Flown {
  const WAY = link.way;
  const LEAD = link.lead;
  const deps: IslandDeps = { ...s.deps, rules: DEFAULT_UNIVERSE_RULES };
  const server = islandOf(deps, capsule());
  server.recordOps = true;
  server.compactOutcomes = true;
  server.canonicalCut = true;
  const replica = new PredictingReplica(deps, PILOT, { ringTicks: REAL, tailTicks: TAIL_S * REAL, followSchedule: true, canonicalCut: true });
  replica.enter({ island: 1, islandId: server.id, epoch: 1, tick: server.tick }, server.encode());
  const tick0 = server.tick;
  let seq = 0;
  let inputSeq = 0;
  const queue: { at: number; fn: () => void }[] = [];
  const send = (k: number, m: Omit<IslandOpMessage, 'type' | 'island' | 'epoch' | 'seq'>): void => {
    const message: IslandOpMessage = { type: 'islandOp', island: 1, epoch: 1, seq: ++seq, ...m };
    queue.push({ at: k + WAY, fn: () => replica.op(message) });
  };
  const report = (k: number, r: AdvanceReport): void => {
    for (const op of r.ops) send(k, { tick: op.tick, vesselId: op.vesselId, body: op.body as IslandOpMessage['body'], checksum: op.checksum });
    if (r.stepped) send(k, { tick: r.stepped.first + r.stepped.count, vesselId: '', body: { op: 'stepped', first: r.stepped.first, count: r.stepped.count }, checksum: null });
  };
  /** The host's `rate` input stamped `at`, given to the server's island where it stands and carried with its route. */
  const rate = (k: number, at: number, to: number): void => {
    const x: IslandInput = { ...input(at, { kind: 'rate', rate: to }, HOST), seq: ++inputSeq };
    const took = server.tick;
    const receipt = server.applyInput(x);
    expect(receipt.accepted, `the rate ${to} at ${at}`).toBe(true);
    send(k, { tick: at, vesselId: '', body: { op: 'input', input: encodeIslandInput(x), ahead: at - took }, checksum: null });
    if (receipt.report) report(k, receipt.report);
  };
  /** The clock's word as the session tells it (`NetSession.tellRate`), a way late as the stream. */
  const word = (k: number, anchor: number, r: number, pending: { tick: number; rate: number } | null): void => {
    queue.push({ at: k + WAY, fn: () => replica.clockWord(anchor, r, pending) });
  };
  const out: Flown = { decided: NaN, change: NaN, finalRate: NaN, compared: 0, inQueue: 0, differ: [], asked: [], drawn: [], ringMost: 0, replica };
  const serverAt = new Map<number, string>();
  serverAt.set(server.tick, server.replicatedHash());
  // (The word the session holds from the start: rate 1, nothing pending.)
  replica.clockWord(tick0, 1, null);
  /** Spans at which an input waits in the server island's queue: from the tick it was taken at to its stamp. */
  const queuedSpans: [number, number][] = [];
  let heard = -Infinity;
  const compared = new Set<number>();
  const realTicks = 4 * REAL;
  let due = server.tick;
  let lastRate = NaN;
  for (let k = 1; k <= realTicks; k++) {
    if (k % PASS === 0) {
      // (The server's own pace: a pass of real time is PASS ticks of real time at its island's rate, which changes at the stamp.)
      const goal = due + PASS * server.rate;
      for (let n = 0; server.tick < goal; n++) {
        if (n > PASS * 8) throw new Bound(`the server made ${n} advances in one pass and stands at ${server.tick}, short of ${goal}`);
        const before = server.tick;
        const r = server.mustIntegrate() ? server.step() : server.advanceTo(goal);
        report(k, r);
        if (server.tick === before || r.held) break;
        serverAt.set(server.tick, server.replicatedHash());
      }
      due = goal;
      if (k === DECIDE_AT) {
        out.decided = server.tick;
        if (variant === 'no lead') {
          // PROTOCOL 10'S FORM: anchored at the decision at the new rate, the input applied in the call where the island stands.
          out.change = server.tick;
          rate(k, server.tick, 4);
          word(k, server.tick, 4, null);
        } else {
          const T = server.tick + CHANGE_LEAD;
          out.change = T;
          rate(k, T, 4);
          queuedSpans.push([server.tick, T]);
          word(k, tick0, 1, { tick: T, rate: 4 });
        }
      }
      if (variant === 'superseded' && k === SECOND_AT) {
        // A SECOND DECISION BEFORE THE FIRST TAKES EFFECT REPLACES IT: the first's input superseded by one of its stamp restating
        // 1x (applied after it in the canonical order: the same account, a later sequence), the second's queued at its own stamp.
        const first = out.change;
        expect(server.tick, 'the second decision before the first change').toBeLessThan(first);
        const T2 = server.tick + CHANGE_LEAD;
        rate(k, first, 1);
        rate(k, T2, 2);
        queuedSpans.push([server.tick, T2]);
        out.change = T2;
        word(k, tick0, 1, { tick: T2, rate: 2 });
      }
      const tick = server.tick;
      queue.push({ at: k + WAY, fn: () => {
        replica.frame(tick);
        heard = Math.max(heard, tick);
      } });
    }
    for (let n = 0; n < queue.length; ) {
      if (queue[n]!.at <= k) queue.splice(n, 1)[0]!.fn();
      else n++;
    }
    if (k % FRAME_PERIOD !== 0) continue;
    // THE FRAME: the server's tick of real time k plus the lead at its rate (the session's goal by the clock's schedule), off the grid.
    let target = due + LEAD * server.rate;
    if (target % cutStride(replica.island!.rate) === 0) target++;
    if (target <= replica.tick) target = replica.tick + 1;
    replica.advance(target, (k * 1000) / REAL);
    if (replica.needsResync) {
      out.asked.push(replica.needsResync);
      replica.needsResync = null;
    }
    if (replica.island!.rate !== lastRate) {
      lastRate = replica.island!.rate;
      out.drawn.push(`${replica.tick}:${lastRate}`);
    }
    const ring = replica.held().ring;
    out.ringMost = Math.max(out.ringMost, ring);
    if (ring > RING_BOUND) throw new Bound(`${variant}: the ring holds ${ring} states at ${(k / REAL).toFixed(3)} s of real time (bound ${RING_BOUND})`);
    for (const [t, theirs] of serverAt) {
      if (t > heard - LEAD * server.rate || compared.has(t) || t % CONTROL_TICKS !== 0) continue;
      const bytes = replica.bytesAt(t);
      if (bytes === null) continue;
      compared.add(t);
      const mine = decodeIsland(deps, bytes, { mode: 'predict' });
      const ours = mine.replicatedHash();
      mine.dispose();
      out.compared++;
      if (queuedSpans.some(([a, b]) => t > a && t < b)) out.inQueue++;
      if (ours !== theirs) out.differ.push(String(t));
    }
  }
  out.finalRate = server.rate;
  return out;
}

const lineOf = (v: Variant, f: Flown): string =>
  `${v}: decided at ${f.decided}, the change at ${f.change} (the server ends at ${f.finalRate}x); ${f.compared} settled control ticks compared (${f.inQueue} with an input in the server's queue), differing ${f.differ.length} (first ${f.differ.slice(0, 3).join(', ') || '-'}); the replica's rate drawn ${f.drawn.join(' > ')}; ring at most ${f.ringMost} (bound ${RING_BOUND}); replays ${f.replica.stats.rollbacks} ${JSON.stringify(f.replica.stats.rollbackCauses)}; the words ${JSON.stringify(f.replica.stats.rateWords)}; inputs ${JSON.stringify({ ...f.replica.stats.inputs, refusals: f.replica.stats.inputs.refusals.length })}; asked ${f.asked.length} ${JSON.stringify(f.asked.slice(0, 1))}`;

/**
 * Replays AT THE CHANGE: of cause 'rate' (a word's prediction made or withdrawn at a tick the replica had passed) or 'op' (the
 * change's input taken in the call, held as an operation of its tick). The queued input's placement where the server's island
 * stood is cause 'input' (unframed.test), no replay at the change.
 */
const atTheChange = (f: Flown): number => (f.replica.stats.rollbackCauses['rate'] ?? 0) + (f.replica.stats.rollbackCauses['op'] ?? 0);

/** The tick the replica's drawn rate first became `rate`, by `drawn`. */
const drawnAt = (f: Flown, rate: number): number => {
  const hit = f.drawn.find((x) => x.endsWith(`:${rate}`));
  return hit ? Number(hit.split(':')[0]) : NaN;
};

describe('the clock\'s pending change: the replica takes the change at its tick, no replay at the change (protocol 11)', () => {
  it('pending a quarter of a second ahead, its `rate` input queued at the same stamp and carried: the server\'s island at every settled control tick, the change at its tick, no replay at the change, the ring within its bound, the word agreed', () => {
    const f = fly('pending');
    const line = lineOf('pending', f);
    console.log(line);
    // (The rules' lead: 30 ticks until the lead's contract line of 2026-12-15 made it 0.4 s, 48 ticks - universe-directory's 87f85248.)
    expect(f.change - f.decided, line).toBe(CHANGE_LEAD);
    expect(f.finalRate, line).toBe(4);
    expect(f.compared, line).toBeGreaterThan(80);
    expect(f.inQueue, line).toBeGreaterThan(0);
    expect(f.differ, line).toEqual([]);
    expect(f.asked, line).toEqual([]);
    expect(atTheChange(f), line).toBe(0);
    expect(f.replica.island!.rate, line).toBe(4);
    // (Drawn at 1x up to the change and at 4x from it: the first frame at 4x stands past the change, none before it.)
    expect(drawnAt(f, 4), line).toBeGreaterThan(f.change);
    expect(f.ringMost, line).toBeLessThanOrEqual(RING_BOUND);
    expect(f.replica.stats.rateWords.agreed, line).toBeGreaterThanOrEqual(1);
    expect([f.replica.stats.rateWords.unmatched, f.replica.stats.rateWords.contradicted], line).toEqual([0, 0]);
    expect(f.replica.stats.inputs.queued, line).toBe(1);
  });

  it('superseded: a second decision replaces the pending change before the server reaches it - the first is withdrawn (its prediction replayed away where the replica had drawn past it, never held against its input), the second taken at its tick: the server\'s island at every settled control tick, nothing asked', () => {
    const f = fly('superseded');
    const line = lineOf('superseded', f);
    console.log(line);
    expect(f.finalRate, line).toBe(2);
    expect(f.compared, line).toBeGreaterThan(80);
    expect(f.differ, line).toEqual([]);
    expect(f.asked, line).toEqual([]);
    expect(f.replica.island!.rate, line).toBe(2);
    expect(drawnAt(f, 2), line).toBeGreaterThan(f.change);
    expect(f.ringMost, line).toBeLessThanOrEqual(RING_BOUND);
    expect([f.replica.stats.rateWords.unmatched, f.replica.stats.rateWords.contradicted], line).toEqual([0, 0]);
    expect(f.replica.stats.inputs.queued, line).toBe(3);
  });

  it('pending on the client\'s lines at 300 ms (the word and the input 26 ticks late, the replica 18 ahead): MEASURED - the replica has drawn past the change when they come, and replays from it; the server\'s island at every settled control tick, nothing asked', () => {
    const f = fly('pending', LINES);
    const line = lineOf('pending', f);
    console.log(`AT THE LINES: ${line}`);
    expect(f.finalRate, line).toBe(4);
    expect(f.differ, line).toEqual([]);
    expect(f.asked, line).toEqual([]);
    expect(f.replica.island!.rate, line).toBe(4);
  });

  it('no lead (the twin, protocol 10\'s form): the change at once reaches a replica that has passed it - a replay at the change (its input in the call, held as an operation of its tick until the stream came past it)', () => {
    const f = fly('no lead');
    const line = lineOf('no lead', f);
    console.log(line);
    expect(f.finalRate, line).toBe(4);
    expect(atTheChange(f), line).toBeGreaterThan(0);
  });
});

/**
 * A CLOCK'S JUMP AT THE CLIENT'S REPLICA (the lead's decision of 2026-12-08: A JUMP IS ONE LANDING,
 * TOLD AS AN ISLAND INPUT; island codec version 7, contact-docking's 66b3bf75). The host gives the island `{ kind: 'jump';
 * toTick }` at the jump's stamp S, where the island stands, naming the tick T the directory holds it at, and makes ONE rails
 * advance to T (`Island.jumpTo`; the island's own form of this case is tests/unit/docking/jump.test.ts). The stream carries the
 * input like every other (protocol 10's `input` operation, stamped S, before the operations of its call). THE REPLICA READS
 * WHERE ITS ISLAND LANDS NEXT FROM THE ISLAND (`Island.nextCutTick`) and puts its landings to its server's by
 * `landingsBetween` with the carried jumps (src/client/net/replica.ts `nextCut`, `checkSchedule`): it derives no grid of its
 * own. Before builder 15 it read `nextGridTick` of the island's rate itself and WALKED THE GRID WHERE ITS SERVER JUMPED.
 *
 * THE SERVER here is a host of a shared universe at the island's level (as tests/unit/client/cutRing.test.ts): its island under
 * `Island.canonicalCut`, flown in passes of real time, its stream handed to the replica a way late in the stream's order; at
 * the jump the host gives the island the input where it stands and makes its one advance (U8 `jumpToTick`: the directory then
 * holds the island at T), and the pilot's clock - which the session hears with the jump's operation - anchors again at T at
 * the rate it ran at (`clockRate`: a word that changes no rate, `rateWords.restated`).
 *
 * WHAT IS HELD, for jumps of 60 s, 1 hour and 30 days at rates 1 and 1,000:
 *  - the replica, fed only the wire, lands at T with its server: its island and the server's are one replicated hash (each
 *    member no contact follows) at T and at every settled control tick before and after it; no grid tick inside the span is
 *    a landing of the replica (its ring holds none: it went from S to T in one rails advance); nothing asked for;
 *  - THE SERVER'S ADVANCES FROM S TO T: exactly one (the island's side, as the host makes it);
 *  - EVERY FLIGHT IS BOUNDED BY A COUNT: the server's and the replica's rails landings a second of real time (the grid's 30,
 *    the records' and the jump's few) and the states the ring holds (cutRing's bound) - a replica that walked the grid fails
 *    at that count, before time or memory could (a 30-day jump is 7.8e7 landings at rate 1);
 *  - A JUMP WITH AN INPUT QUEUED INSIDE ITS SPAN (a `timer` of the pilot's craft, carried when it is queued, stamped at its
 *    tick): the island lands there, steps for it, and goes on to T with the jump still in force - server and replica alike;
 *  - A PREDICTION AHEAD ACROSS THE JUMP: at rate 1 the replica draws 18 ticks ahead of the server - past S on the grid before
 *    it hears the jump (replayed from S when it does), and past T on the new grid after (a frame off the cut beyond T).
 * No wall clock: real time is the flight's own count of real ticks.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_UNIVERSE_RULES, type IslandOpMessage } from '@/core/contracts/net';
import { PredictingReplica } from '@/client/net/replica';
import { CONTROL_TICKS } from '@/sim/clock';
import { cutStride, decodeIsland, encodeIslandInput, nextGridTick, type AdvanceReport, type Island, type IslandDeps, type IslandInput } from '@/sim/island';
import { hashBytes } from '@/sim/vessel';
import { HOST, input, loadLibrary, orbiter, PILOT, setup, type Setup } from '../sim-island/helpers';
import { EARTH_MU, islandOf, LEO, type SharedScene } from '../docking/wreckScenes';

let s: Setup;
beforeAll(async () => {
  s = setup(await loadLibrary());
});

/** Real ticks a second (the island's ticks a second of real time at rate 1). */
const REAL = 120;
const MINUTE = 60 * REAL;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
/** The grid's landings a second of real time at a whole rate. */
const GRID_PER_REAL_SECOND = REAL / CONTROL_TICKS;
/** The ring's span of real time, s (the session's tail: `tailTicks` 720 at 120 ticks a second). */
const SPAN_SECONDS = 6;
/** The ring's bound (tests/unit/client/cutRing.test.ts): the grid's rails states over its span, the horizon's, a step's and the first. */
const RING_BOUND = SPAN_SECONDS * GRID_PER_REAL_SECOND + 4;
/** Landings beyond the grid's a flight may make (the rate input's, the jump's stamp and tick, the queued input's tick and its step's end, a frame's way back): more is a walk. */
const LANDINGS_OVER = 12;
/** The grid ticks inside the jump's span looked at in the replica's ring (the first ones after S: a walk lands there first). */
const GRID_LOOKED = 32;
/** The real tick the host jumps at (a pass: 2 s into the flight), the flight's length, its passes, the stream's way, the frames. */
const JUMP_AT = 2 * REAL;
const SECONDS = 5;
const PASS = 5;
const WAY = 9;
const FRAME_PERIOD = 2;

/** The flight went past a stated bound: stopped there (the count is the red, never memory or a clock). */
class Bound extends Error {}

/** Each member no contact follows and no outcome is pending of, by its replicated blob (the island codec's replicated form). */
function heldMembers(island: Island): Map<string, string> {
  const out = new Map<string, string>();
  for (const m of island.members) {
    const id = m.vessel.id;
    if (island.contactTolerance(id) !== null || island.outcomePending(id)) continue;
    out.set(id, hashBytes(island.replicatedMember(id)!));
  }
  return out;
}

const capsule = (): SharedScene => {
  const v = orbiter(s.defs, 'alpha', 7, EARTH_MU, LEO);
  v.w = { x: 0.03, y: 0, z: 0 };
  return { members: [{ vessel: v, pilot: PILOT }], rules: DEFAULT_UNIVERSE_RULES, ticks: 0 };
};

interface Options {
  rate: number;
  /** The jump, ticks of the island. */
  span: number;
  /** An input of the pilot's craft queued for a tick inside the span (given with the jump). */
  queued: boolean;
  /** How far ahead of the server's tick the replica draws (a session's lead; 0 above 1x, as cutRing). */
  lead: number;
}

interface Flown {
  S: number;
  T: number;
  M: number | null;
  /** The server's advances and steps from S to T, and where its island stood after each. */
  serverMoves: number[];
  /** Settled control ticks (and T) compared, member-ticks held, the ticks that differ; T compared. */
  compared: number;
  held: number;
  differ: string[];
  comparedT: boolean;
  asked: string[];
  /** Grid ticks inside (S, T) the replica's ring held a state of when it first stood at T or past (of the first `GRID_LOOKED`). */
  walked: number[];
  ringMost: number;
  serverRails: number;
  replica: PredictingReplica;
}

function fly(o: Options): Flown {
  const deps: IslandDeps = { ...s.deps, rules: DEFAULT_UNIVERSE_RULES };
  const server = islandOf(deps, capsule());
  server.recordOps = true;
  server.compactOutcomes = true;
  server.canonicalCut = true;
  const replica = new PredictingReplica(deps, PILOT, { ringTicks: REAL, tailTicks: SPAN_SECONDS * REAL, followSchedule: true, canonicalCut: true });
  replica.enter({ island: 1, islandId: server.id, epoch: 1, tick: server.tick }, server.encode());
  const start = server.tick;
  let seq = 0;
  let inputSeq = 0;
  const queue: { at: number; fn: () => void }[] = [];
  const send = (k: number, m: Omit<IslandOpMessage, 'type' | 'island' | 'epoch' | 'seq'>): void => {
    const message: IslandOpMessage = { type: 'islandOp', island: 1, epoch: 1, seq: ++seq, ...m };
    queue.push({ at: k + WAY, fn: () => replica.op(message) });
  };
  // (`takenAt`: the tick the server's island stood at when it took the input - protocol 11's `ahead` is the stamp less it.)
  const carry = (k: number, x: IslandInput, takenAt: number): void => send(k, { tick: x.tick, vesselId: 'vesselId' in x && typeof x.vesselId === 'string' ? x.vesselId : '', body: { op: 'input', input: encodeIslandInput(x), ahead: x.tick - takenAt }, checksum: null });
  const report = (k: number, r: AdvanceReport): void => {
    for (const op of r.ops) send(k, { tick: op.tick, vesselId: op.vesselId, body: op.body as IslandOpMessage['body'], checksum: op.checksum });
    if (r.stepped) send(k, { tick: r.stepped.first + r.stepped.count, vesselId: '', body: { op: 'stepped', first: r.stepped.first, count: r.stepped.count }, checksum: null });
  };
  // THE HOST'S RATE (at 1,000): an input for the next tick of the grid, carried when the island applies it; the clock's word first.
  let rateInput: IslandInput | null = null;
  if (o.rate !== 1) {
    rateInput = { ...input(start + CONTROL_TICKS, { kind: 'rate', rate: o.rate }, HOST), seq: ++inputSeq };
    expect(server.applyInput(rateInput).accepted).toBe(true);
    replica.clockRate(rateInput.tick, o.rate);
  }
  /** The server's tick at real tick k on the clock before any jump. */
  const base = (k: number): number => start + (o.rate === 1 ? k : CONTROL_TICKS + Math.max(0, k - CONTROL_TICKS) * o.rate);
  const out: Flown = { S: NaN, T: NaN, M: null, serverMoves: [], compared: 0, held: 0, differ: [], comparedT: false, asked: [], walked: [], ringMost: 0, serverRails: 0, replica };
  /** The jump, once made: the server's clock and (from the real tick it hears it) the client's run `span` ticks on. */
  let jumped = 0;
  let heardJumpAt = Infinity;
  let lookedAtWalk = false;
  const serverAt = new Map<number, Map<string, string>>();
  serverAt.set(server.tick, heldMembers(server));
  let heard = -Infinity;
  const compared = new Set<number>();
  const landingsBound = (k: number): number => Math.ceil((k / REAL) * GRID_PER_REAL_SECOND) + LANDINGS_OVER;
  const realTicks = SECONDS * REAL;
  for (let k = 1; k <= realTicks; k++) {
    if (k % PASS === 0) {
      const due = base(k) + jumped;
      while (server.tick < due) {
        const before = server.tick;
        if (rateInput !== null && before >= rateInput.tick) {
          // (Queued where the island stood when the flight began.)
          carry(k, rateInput, start);
          rateInput = null;
        }
        const stepping = server.mustIntegrate();
        const r = stepping ? server.step() : server.advanceTo(due);
        report(k, r);
        if (server.tick === before || r.held) break;
        if (!stepping && ++out.serverRails > landingsBound(k)) throw new Bound(`the server landed on rails ${out.serverRails} times in ${(k / REAL).toFixed(3)} s of real time`);
        serverAt.set(server.tick, heldMembers(server));
      }
      if (k === JUMP_AT) {
        // THE HOST'S JUMP (U8 `jumpToTick`): the directory holds the island at T; the island is given the jump where it stands
        // (stamped S, applied in the call, carried before anything the call made) and makes ONE rails advance to T.
        const S = server.tick;
        const T = due + o.span;
        out.S = S;
        out.T = T;
        const jump: IslandInput = { ...input(S, { kind: 'jump', toTick: T }, HOST), seq: ++inputSeq };
        const receipt = server.applyInput(jump);
        expect(receipt.accepted, 'the jump').toBe(true);
        carry(k, jump, S);
        if (receipt.report) report(k, receipt.report);
        if (o.queued) {
          // AN INPUT QUEUED INSIDE THE SPAN, off the grid: carried when it is queued, stamped at its tick.
          // (A quarter in: its step's end more than a stride before T at every span, so the ring keeps T, `railsKept`.)
          const M = S + Math.floor(o.span / 4) + 3;
          out.M = M;
          const timer: IslandInput = { ...input(M, { kind: 'timer', timer: 'enginesOff', vesselId: 'alpha' }, PILOT), seq: ++inputSeq };
          expect(server.applyInput(timer).accepted, 'the queued timer').toBe(true);
          carry(k, timer, S);
        }
        jumped = o.span;
        // (A counted bound: the advance to T, and with a queued input its landing, its step and the advance on.)
        for (let moves = 0; server.tick < T; moves++) {
          if (moves >= 8) throw new Bound(`the server made ${moves} advances from ${S} and stands at ${server.tick}, short of the jump's ${T}`);
          const stepping = server.mustIntegrate();
          const r = stepping ? server.step() : server.advanceTo(T);
          report(k, r);
          if (r.held) throw new Bound(`the server's advance to ${T} was held at ${server.tick}`);
          out.serverMoves.push(server.tick);
          if (!stepping) out.serverRails++;
          serverAt.set(server.tick, heldMembers(server));
        }
      }
      const tick = server.tick;
      const jumpNow = k === JUMP_AT;
      queue.push({ at: k + WAY, fn: () => {
        replica.frame(tick);
        heard = Math.max(heard, tick);
        if (jumpNow) {
          // (The pilot's clock anchored again at the directory's tick of the island, the rate it ran at: as the session tells it.)
          heardJumpAt = k + WAY;
          replica.clockRate(out.T, o.rate);
        }
      } });
    }
    for (;;) {
      const i = queue.findIndex((x) => x.at <= k);
      if (i < 0) break;
      queue.splice(i, 1)[0]!.fn();
    }
    if (k % FRAME_PERIOD !== 0) continue;
    // THE FRAME: the server's tick of real time k on the clock the client has heard, plus the lead, never a tick of the grid.
    let target = base(k) + (k >= heardJumpAt ? o.span : 0) + o.lead;
    if (target % cutStride(replica.island!.rate) === 0) target++;
    if (target <= replica.tick) target = replica.tick + 1;
    replica.advance(target, (k * 1000) / REAL);
    if (replica.needsResync) {
      out.asked.push(replica.needsResync);
      replica.needsResync = null;
    }
    const ring = replica.held().ring;
    out.ringMost = Math.max(out.ringMost, ring);
    if (ring > RING_BOUND) throw new Bound(`the ring holds ${ring} states at ${(k / REAL).toFixed(3)} s of real time (bound ${RING_BOUND})`);
    const landings = replica.stats.schedule.landings;
    if (landings.rails > landingsBound(k) + landings.left) throw new Bound(`the replica landed on rails ${landings.rails} times in ${(k / REAL).toFixed(3)} s of real time (bound ${landingsBound(k)} and ${landings.left} ways back)`);
    // WHERE THE REPLICA FIRST STANDS AT T OR PAST IT, HAVING HEARD THE JUMP: no grid tick inside the span is a landing it holds
    // (it jumped, as its server; what it drew on the old clock before it heard the jump - at 1,000x past T - it went back from).
    if (!lookedAtWalk && k >= heardJumpAt && replica.tick >= out.T) {
      lookedAtWalk = true;
      let g = out.S;
      for (let n = 0; n < GRID_LOOKED; n++) {
        g = nextGridTick(g, o.rate);
        if (g >= out.T) break;
        if (out.M !== null && (g === out.M || g === out.M + 1)) continue;
        if (replica.bytesAt(g) !== null) out.walked.push(g);
      }
    }
    // THE SETTLED TICKS: every landing of the server at a control tick (and T) through the newest frame heard, once, from the ring.
    for (const [t, theirs] of serverAt) {
      if (t > heard || compared.has(t) || (t % CONTROL_TICKS !== 0 && t !== out.T)) continue;
      const bytes = replica.bytesAt(t);
      if (bytes === null) continue;
      compared.add(t);
      if (t === out.T) out.comparedT = true;
      const mine = decodeIsland(deps, bytes, { mode: 'predict' });
      const ours = heldMembers(mine);
      mine.dispose();
      out.compared++;
      const differ: string[] = [];
      for (const [id, h] of theirs) {
        out.held++;
        if (ours.get(id) !== h) differ.push(id);
      }
      if (differ.length > 0) out.differ.push(`${t}: ${differ.join(', ')}`);
    }
    for (const t of [...serverAt.keys()]) if (t < heard - SPAN_SECONDS * REAL * o.rate) serverAt.delete(t);
  }
  return out;
}

const lineOf = (f: Flown): string =>
  `S ${f.S}, T ${f.T} (+${f.T - f.S})${f.M !== null ? `, queued at ${f.M}` : ''}; the server from S: ${JSON.stringify(f.serverMoves)}; ${f.compared} settled ticks compared (T ${f.comparedT}), ${f.held} member-ticks, differing ${f.differ.length} (first ${f.differ.slice(0, 3).join(' | ') || '-'}); asked ${f.asked.length} ${JSON.stringify(f.asked.slice(0, 2))}; grid ticks of the span landed at ${JSON.stringify(f.walked.slice(0, 4))}; ring at most ${f.ringMost} (bound ${RING_BOUND}); rails landings server ${f.serverRails}, replica ${JSON.stringify(f.replica.stats.schedule.landings)}; words ${JSON.stringify(f.replica.stats.rateWords)}; inputs ${JSON.stringify({ ...f.replica.stats.inputs, refusals: f.replica.stats.inputs.refusals.length })}; rollbacks ${f.replica.stats.rollbacks} ${JSON.stringify(f.replica.stats.rollbackCauses)}`;

function flown(o: Options): Flown {
  try {
    return fly(o);
  } catch (e) {
    if (e instanceof Bound) expect.fail(`rate ${o.rate}, a jump of ${o.span} ticks: ${e.message}`);
    throw e;
  }
}

describe('A CLOCK\'S JUMP IS ONE LANDING AT THE REPLICA: fed only the wire, it lands at the jump\'s tick in one rails advance with its server', () => {
  const spans: [string, number][] = [['60 s', MINUTE], ['1 hour', HOUR], ['30 days', 30 * DAY]];
  for (const rate of [1, 1000]) {
    for (const [name, span] of spans) {
      for (const queued of [false, true]) {
        const what = queued ? ', a timer of the craft queued inside the span' : '';
        it(`rate ${rate.toLocaleString('en')}, a jump of ${name}${what}: the server and the replica one hash at T and at every settled control tick; no grid tick of the span landed at; landings and ring counted`, () => {
          const f = flown({ rate, span, queued, lead: rate === 1 ? 18 : 0 });
          console.log(`[jump] rate ${rate}, ${name}${what}: ${lineOf(f)}`);
          // THE SERVER: one rails advance from S to T (with the queued input: to its tick, its step, and on to T).
          expect(f.serverMoves, lineOf(f)).toEqual(queued ? [f.M, f.M! + 1, f.T] : [f.T]);
          // THE REPLICA: at T with its server, every settled tick the server's, nothing asked for, no grid tick of the span stood at.
          expect(f.comparedT, lineOf(f)).toBe(true);
          expect(f.differ, lineOf(f)).toEqual([]);
          expect(f.asked, lineOf(f)).toEqual([]);
          expect(f.walked, lineOf(f)).toEqual([]);
          expect(f.compared, lineOf(f)).toBeGreaterThan(rate === 1 ? 80 : 60);
          expect(f.replica.stats.schedule.landings.guarded, lineOf(f)).toBe(0);
          expect(f.ringMost, lineOf(f)).toBeLessThanOrEqual(RING_BOUND);
          // (The jump's input applied, none refused; the clock's word of the jump changes no rate and asks nothing - at 1,000x,
          // above the physics warp, the word is the only one, `above`.)
          expect(f.replica.stats.inputs.refused, lineOf(f)).toBe(0);
          expect([f.replica.stats.rateWords.unmatched, f.replica.stats.rateWords.contradicted], lineOf(f)).toEqual([0, 0]);
          expect(f.replica.stats.rateWords.restated, lineOf(f)).toBe(rate <= DEFAULT_UNIVERSE_RULES.time.physicsWarpMax ? 1 : 0);
          // A PREDICTION AHEAD ACROSS THE JUMP: the replica had drawn past S on the old clock before it heard the jump (18 ticks
          // ahead at 1x; at 1,000x a second of the old clock), and went back to S for its operation.
          expect(f.replica.stats.rollbackCauses.op ?? 0, lineOf(f)).toBeGreaterThan(0);
        }, 300_000);
      }
    }
  }
});

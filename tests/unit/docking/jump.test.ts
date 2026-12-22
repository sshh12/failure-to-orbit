/**
 * A CLOCK'S JUMP IS ONE LANDING, TOLD AS AN ISLAND INPUT (the lead's decision of 2026-12-08; island
 * codec version 7: the `jump` input, `Island.jumpTo`, `Island.nextCutTick`, schedule.ts `landingsBetween` / `followSchedule`).
 * Under the canonical cut an island on rails never passed the next tick of its grid, so a host walked a clock's jump at the
 * grid: an hour at rate 1 was 108,000 landings, 30 days 77.8 million (F18's probe: 1,741 landings in the first pass of a 60 s
 * jump, 65,536 - the host's bound - of an hour). Now the host gives the island a `jump` input at the jump's stamp, and from
 * there its next landing is the tick the jump names, in one rails advance; from that tick the grid goes on.
 *
 * THE CASES: on a bare island under the cut, jumps of 60 s, 1 hour and 30 days at rates 1 and 1,000 are ONE landing each (a
 * pass bounded at one landing: the fault cured would fail it at once), no step, and the grid goes on from the jump's tick; an
 * authoritative island and a replica fed only the input's bytes - at its stamp, or when queued - are one replicated hash at
 * the jump's tick and at every landing after it to the third tick of the grid past a rate change queued after it, at rates 1
 * and 1,000, the replica too in one rails advance, and `landingsBetween` names exactly those landings; a journal with a
 * queued jump, an input queued inside its span and a jump given at once, replayed on its checkpoint, is the live island byte
 * for byte; THE GUARDS STAY (a craft whose conic meets the air inside the span lands at the air's edge, server and replica
 * alike, as the host's two-landing jump did without the cut; the jump stays in force while the island must integrate); the
 * refusals change nothing and land nowhere; an island NOT under the cut given a jump lands where it lands without it, every
 * member to the bit; and what one advance of an hour costs in truth against the grid's 108 landings.
 * Every flight is bounded by a count of its landings that fails it before time or memory can grow.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { CONTROL_TICKS, TICKS_PER_SECOND } from '@/sim/clock';
import { v3 } from '@/core/math/vec3';
import { createIsland, cutStride, decodeIsland, decodeIslandInput, encodeIslandInput, followSchedule, joinRuns, landingsBetween, nextGridTick, type AppliedOp, type Island, type IslandInput, type SteppedRun } from '@/sim/island';
import { stateHash } from '@/sim/vessel';
import { HOST, input, loadLibrary, orbiter, PILOT, setup, TICK0, type Setup } from '../sim-island/helpers';
import { EARTH_MU, LEO } from './wreckScenes';

let s: Setup;
beforeAll(async () => {
  s = setup(await loadLibrary());
});

const MINUTE = 60 * TICKS_PER_SECOND;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const SPANS: readonly [string, number][] = [
  ['60 s', MINUTE],
  ['1 hour', HOUR],
  ['30 days', 30 * DAY],
];

interface Log {
  ops: AppliedOp[];
  runs: SteppedRun[];
}
const emptyLog = (): Log => ({ ops: [], runs: [] });

/** The capsule "alpha" (seven stages gone) flown by PILOT on a circular orbit, turning at `spin` rad/s with its SAS off, settled on rails; the island under the cut at `rate`. `dv`: off the circular speed. */
function capsule(rate: number, spin = 0.03, dv = v3.zero()): Island {
  const island = createIsland(s.deps, { id: 'i-1', tick: TICK0, bodyId: 'earth' });
  const v = orbiter(s.defs, 'alpha', 7, EARTH_MU, LEO, v3.zero(), dv);
  v.w = { x: spin, y: 0, z: 0 };
  island.add(v, { pilot: PILOT, attended: true });
  island.settle('alpha');
  island.recordOps = true;
  island.canonicalCut = true;
  if (rate !== 1) expect(island.applyInput(input(island.tick, { kind: 'rate', rate }, HOST)).accepted).toBe(true);
  return island;
}

/** One calls' row of a journal: an input (its bytes, given where the island stood), a rails advance asked for `to`, a step. */
type Row = { kind: 'input'; at: number; bytes: Uint8Array } | { kind: 'advance'; to: number } | { kind: 'step' };

/**
 * A host's pass by the canonical cut to `end`: a step where the island must integrate, else a rails advance to `end`; it ends
 * where the island will not move (a target off the cut). AT MOST `bound` LANDINGS: one more fails the case (the fault cured
 * is a landing a stride - 78 million for 30 days). Returns the ticks it landed at; the calls go into `rows` when given.
 */
function pass(island: Island, end: number, log: Log, bound: number, rows?: Row[]): number[] {
  const at: number[] = [];
  while (island.tick < end) {
    if (at.length >= bound) throw new Error(`more than ${bound} landings from tick ${at[0]} toward ${end} (at ${island.tick})`);
    const before = island.tick;
    const stepping = island.mustIntegrate();
    const r = stepping ? island.step() : island.advanceTo(end);
    rows?.push(stepping ? { kind: 'step' } : { kind: 'advance', to: end });
    for (const op of r.ops) log.ops.push(op);
    if (r.stepped) log.runs.push(r.stepped);
    if (island.tick === before || r.held) break;
    at.push(island.tick);
  }
  return at;
}

/** The jump of the host: `toTick`, stamped where the island stands (applied at once). */
const jump = (island: Island, toTick: number, tick = island.tick): IslandInput => input(tick, { kind: 'jump', toTick }, HOST);

describe('A JUMP IS ONE LANDING on a bare island under the cut', () => {
  for (const rate of [1, 1000]) {
    for (const [name, span] of SPANS) {
      it(`a jump of ${name} at rate ${rate.toLocaleString('en')}: one rails advance to its tick, no step; the grid goes on from there (without the jump the cut lands one stride on: ${Math.ceil(span / cutStride(rate)).toLocaleString('en')} landings for the span)`, () => {
        const island = capsule(rate);
        const S = island.tick;
        const T = S + span;
        expect(island.applyInput(jump(island, T))).toMatchObject({ accepted: true, appliedTick: S });
        expect([island.jumpTo, island.nextCutTick()]).toEqual([T, T]);
        const before = { ...island.counters };
        expect(pass(island, T, emptyLog(), 1)).toEqual([T]);
        expect([island.counters.railsAdvances - before.railsAdvances, island.counters.steps - before.steps]).toEqual([1, 0]);
        // Let go at its tick; the grid of the rate in force goes on.
        expect([island.jumpTo, island.nextCutTick()]).toEqual([null, nextGridTick(T, rate)]);
        expect(pass(island, nextGridTick(T, rate) + cutStride(rate), emptyLog(), 2)).toEqual([nextGridTick(T, rate), nextGridTick(T, rate) + cutStride(rate)]);
        // THE FAULT, WITHOUT THE JUMP: the advance asked for T lands one stride on.
        const plain = capsule(rate);
        plain.advanceTo(T);
        expect(plain.tick).toBe(nextGridTick(S, rate));
      });
    }
  }
});

describe('THE SERVER AND A REPLICA FED ONLY THE INPUT\'S BYTES ARE ONE ISLAND AT THE JUMP\'S TICK AND AFTER', () => {
  for (const rate of [1, 1000]) {
    for (const delivery of ['at its stamp', 'when queued'] as const) {
      it(`rate ${rate.toLocaleString('en')}, the jump's bytes given ${delivery}, a rate change queued after the jump's tick: one replicated hash at the jump's tick and at every landing to the third tick of the new grid; the replica in one rails advance too; landingsBetween names those landings`, () => {
        const server = capsule(rate);
        const replica = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
        replica.canonicalCut = true;
        const S0 = server.tick;
        const log = emptyLog();
        // The server lands once on its grid (S); there the host jumps an hour (T off the grid) and queues a rate change after T.
        const S = nextGridTick(S0, rate);
        expect(pass(server, S, log, 1)).toEqual([S]);
        const T = S + HOUR + 7;
        const R = T + cutStride(rate) + 1;
        const r2 = rate === 1 ? 1000 : 1;
        const given = [jump(server, T), input(R, { kind: 'rate', rate: r2 }, HOST)];
        for (const x of given) expect(server.applyInput(x).accepted).toBe(true);
        const bytes = given.map((x) => encodeIslandInput(x));
        const end = nextGridTick(R + 1, r2) + 2 * cutStride(r2);
        const landed = pass(server, end, log, 16);
        expect(landed[0]).toBe(T);
        expect(landed).toContain(R);
        // The replica: given the bytes when queued (it stands at S0), or at the stamp (it has followed the log to S).
        const rlog = { ops: log.ops.slice(), runs: joinRuns(log.runs) };
        if (delivery === 'at its stamp') {
          followSchedule(replica, rlog, S, { cut: 'canonical' });
          expect(replica.tick).toBe(S);
        }
        for (const b of bytes) expect(replica.applyInput(decodeIslandInput(b)).accepted).toBe(true);
        if (delivery === 'when queued') {
          followSchedule(replica, rlog, S, { cut: 'canonical' });
          expect(replica.tick).toBe(S);
        }
        const rails0 = replica.counters.railsAdvances;
        const at = new Map<number, string>();
        for (const t of landed) {
          followSchedule(replica, rlog, t, { cut: 'canonical' });
          expect(replica.tick).toBe(t);
          if (t === T) expect(replica.counters.railsAdvances - rails0, 'the replica to the jump: one rails advance').toBe(1);
          at.set(t, replica.replicatedHash());
        }
        // (Server's hashes: flown again, landing by landing, from the same start.)
        const again = capsule(rate);
        pass(again, S, emptyLog(), 1);
        for (const x of given) again.applyInput(x);
        for (const t of landed) {
          pass(again, t, emptyLog(), 2);
          expect(again.tick).toBe(t);
          expect(at.get(t), `the replica at the server's landing ${t}`).toBe(again.replicatedHash());
        }
        expect(again.encode()).toEqual(server.encode());
        // THE ONE RULE: the landings after S by the log's records (the jump in force at S), and from S0 with the jump as a record.
        expect(landingsBetween(S, end, { ops: log.ops, runs: log.runs, rates: [{ tick: R, rate: r2 }] }, rate, T)).toEqual(landed);
        expect(landingsBetween(S0, end, { ops: log.ops, runs: log.runs, rates: [{ tick: R, rate: r2 }], jumps: [{ tick: S, toTick: T }] }, rate)).toEqual([S, ...landed]);
      });
    }
  }

  it('a replica NOT given the jump is not the server at its tick: the jump is state (`jumpTo`, in the bytes and the replicated hash)', () => {
    const server = capsule(1);
    const replica = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
    replica.canonicalCut = true;
    const T = server.tick + HOUR;
    server.applyInput(jump(server, T));
    expect(server.replicatedHash()).not.toBe(replica.replicatedHash());
    const log = emptyLog();
    expect(pass(server, T, log, 1)).toEqual([T]);
    // Without it the replica walks the grid (followed one landing: the server never stood there).
    const first = nextGridTick(TICK0, 1);
    followSchedule(replica, { ops: log.ops.slice(), runs: log.runs.slice() }, first, { cut: 'canonical' });
    expect([replica.tick, replica.nextCutTick()]).toEqual([first, first + CONTROL_TICKS]);
  });
});

describe('A JOURNAL WITH A JUMP, REPLAYED ON ITS CHECKPOINT, IS THE LIVE ISLAND BYTE FOR BYTE', () => {
  it('a jump queued for a later stamp, an input queued inside its span (the island lands and steps there, and goes on), a jump given at once; at rate 1,000', () => {
    const live = capsule(1000);
    const checkpoint = live.encode();
    const rows: Row[] = [];
    const give = (x: IslandInput): void => {
      rows.push({ kind: 'input', at: live.tick, bytes: encodeIslandInput(x) });
      expect(live.applyInput(x).accepted, `${x.kind} at ${x.tick}`).toBe(true);
    };
    const log = emptyLog();
    const S1 = live.tick + 4001;
    const T1 = S1 + HOUR;
    const M = S1 + 20 * MINUTE + 3;
    give(jump(live, T1, S1));
    give(input(M, { kind: 'timer', timer: 'socketLost', vesselId: 'alpha' }, PILOT));
    // To the jump's stamp (a grid tick, then S1: the queued input's tick), then ONE ADVANCE to M (inside the span: a step there), then ONE to T1.
    const first = pass(live, T1, log, 8, rows);
    expect(first.filter((t) => t > S1)).toEqual([M, M + 1, T1]);
    expect(log.runs.map((r) => r.first)).toEqual([M]);
    // A second jump, given at once where the island stands (30 days), and on past its tick.
    const T2 = live.tick + 30 * DAY;
    give(jump(live, T2));
    const second = pass(live, nextGridTick(T2, 1000) + 4000, log, 3, rows);
    expect(second).toEqual([T2, nextGridTick(T2, 1000), nextGridTick(T2, 1000) + 4000]);
    // THE REPLAY: the checkpoint, the rows in order (each input from its own bytes, where the live island stood).
    const replay = decodeIsland(s.deps, checkpoint);
    replay.recordOps = true;
    replay.canonicalCut = true;
    for (const r of rows) {
      if (r.kind === 'input') {
        expect(replay.tick).toBe(r.at);
        expect(replay.applyInput(decodeIslandInput(r.bytes)).accepted).toBe(true);
      } else if (r.kind === 'advance') replay.advanceTo(r.to);
      else replay.step();
    }
    expect(replay.tick).toBe(live.tick);
    expect(replay.encode()).toEqual(live.encode());
    // And the state copy holds the jump in force: saved in the span, put back, the island is the one saved.
    const mid = capsule(1000);
    mid.applyInput(jump(mid, mid.tick + HOUR));
    const saved = mid.saveState();
    const bytes = mid.encode();
    pass(mid, mid.tick + HOUR, emptyLog(), 1);
    expect(mid.jumpTo).toBeNull();
    mid.restoreState(saved);
    expect([mid.jumpTo, mid.encode()]).toEqual([TICK0 + HOUR, bytes]);
  });
});

describe('THE GUARDS STAY: A JUMP DOES NOT FLY A CRAFT THROUGH A PLANET', () => {
  it("a capsule whose conic meets the air within the hour lands at the air's edge - the server, a replica fed the jump's bytes, and the host's two-landing jump without the cut alike - with the ground below it; the jump stays in force while the island must integrate there", () => {
    const server = capsule(1, 0, { x: 0, y: -150, z: 0 });
    const replica = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
    replica.canonicalCut = true;
    const uncut = decodeIsland(s.deps, server.encode());
    const S = server.tick;
    const T = S + HOUR;
    const edge = server.nextEvent();
    expect(edge).toMatchObject({ kind: 'atmosphere' });
    expect(edge!.tick).toBeLessThan(T);
    const given = jump(server, T);
    server.applyInput(given);
    replica.applyInput(decodeIslandInput(encodeIslandInput(given)));
    const log = emptyLog();
    // ONE advance asked for T (what the host asks at a jump): it ends at the air's edge.
    expect(server.mustIntegrate()).toBe(false);
    const r = server.advanceTo(T);
    for (const op of r.ops) log.ops.push(op);
    expect(server.tick).toBe(edge!.tick);
    followSchedule(replica, { ops: log.ops.slice(), runs: log.runs.slice() }, edge!.tick, { cut: 'canonical' });
    expect(replica.tick).toBe(edge!.tick);
    expect(replica.replicatedHash()).toBe(server.replicatedHash());
    // BEFORE THE CUT (the host's `rails` advance to the directory's tick): the same landing.
    uncut.advanceTo(T);
    expect(uncut.tick).toBe(edge!.tick);
    const alt = v3.len(server.member('alpha')!.vessel.r) - s.system.body('earth').radius;
    expect(alt).toBeGreaterThan(100_000);
    // In the air the island integrates; the jump holds (bounded: three steps).
    expect(server.jumpTo).toBe(T);
    expect(server.mustIntegrate()).toBe(true);
    for (let i = 0; i < 3; i++) server.step();
    expect([server.tick, server.jumpTo]).toEqual([edge!.tick + 3, T]);
  });
});

describe('THE REFUSALS change nothing and land nowhere; a jump makes no step', () => {
  it("into the past or nowhere (a toTick not after its stamp, not whole), refused when given, not queued; a toTick the island stands past, refused where it stands; a refused jump lands nowhere; a due jump alone is no reason to step; a later jump replaces the first", () => {
    const fresh = capsule(1);
    const S = fresh.tick;
    const fbytes = fresh.encode();
    // Refused when given (not queued): to its own stamp, into its past, to its stamp for a later tick, not whole. Refused where
    // the island stands: stamped in the island's past and naming a tick after the stamp but not after the island's.
    for (const x of [jump(fresh, S), jump(fresh, S - 400), jump(fresh, S + 40, S + 40), jump(fresh, S + 0.5), jump(fresh, S - 10, S - 100)]) {
      expect(fresh.applyInput(x)).toMatchObject({ accepted: false, reason: 'Invalid jump' });
    }
    expect(fresh.encode()).toEqual(fbytes);
    // Nothing of it lands: the next landing is the grid's.
    expect(pass(fresh, nextGridTick(S, 1), emptyLog(), 1)).toEqual([nextGridTick(S, 1)]);
    // Stamped in the island's past and naming a tick ahead of it: taken where the island stands.
    const late = capsule(1);
    expect(late.applyInput(jump(late, S + 10, S - 100))).toMatchObject({ accepted: true, appliedTick: S });
    expect(late.jumpTo).toBe(S + 10);
    // A queued jump: no step at its stamp, a landing there; mustIntegrate is false with it due.
    const q = capsule(1);
    const S1 = S + 41;
    expect(q.applyInput(jump(q, S1 + HOUR, S1)).accepted).toBe(true);
    const log = emptyLog();
    const landed = pass(q, S1 + HOUR, log, 14);
    expect(landed.slice(-2)).toEqual([S1, S1 + HOUR]);
    expect(log.runs).toEqual([]);
    // A later jump replaces the first.
    const two = capsule(1);
    two.applyInput(jump(two, S + HOUR));
    two.applyInput(input(S, { kind: 'jump', toTick: S + 2 * HOUR }, 'directory'));
    expect(two.jumpTo).toBe(S + 2 * HOUR);
    expect(pass(two, S + 2 * HOUR, emptyLog(), 1)).toEqual([S + 2 * HOUR]);
  });
});

describe('AN ISLAND NOT UNDER THE CUT: a jump changes no landing', () => {
  it('given a jump it lands where it lands without it, every member to the bit; past the jump\'s tick the two islands are one, byte for byte', () => {
    const plain = capsule(1000);
    plain.canonicalCut = false;
    const given = decodeIsland(s.deps, plain.encode());
    const S = plain.tick;
    expect(given.applyInput(jump(given, S + HOUR)).accepted).toBe(true);
    for (const to of [S + 1000, S + 20 * MINUTE + 3, S + HOUR - 1, S + HOUR + 4001]) {
      plain.advanceTo(to);
      given.advanceTo(to);
      expect(given.tick).toBe(plain.tick);
      expect(stateHash(given.member('alpha')!.vessel)).toBe(stateHash(plain.member('alpha')!.vessel));
    }
    expect(given.jumpTo).toBeNull();
    expect(given.encode()).toEqual(plain.encode());
  });
});

describe('THE STATE AT THE JUMP\'S TICK, AND WHAT ONE ADVANCE COSTS IN TRUTH', () => {
  it('a capsule turning at 0.03 rad/s, an hour at rate 1,000: one advance against the grid\'s 108 landings - the place, the attitude', () => {
    const one = capsule(1000);
    const S = nextGridTick(one.tick, 1000);
    pass(one, S, emptyLog(), 1);
    const walk = decodeIsland(s.deps, one.encode());
    walk.canonicalCut = true;
    one.applyInput(jump(one, S + HOUR));
    expect(pass(one, S + HOUR, emptyLog(), 1)).toEqual([S + HOUR]);
    expect(pass(walk, S + HOUR, emptyLog(), 120)).toHaveLength(HOUR / cutStride(1000));
    const a = one.member('alpha')!.vessel;
    const b = walk.member('alpha')!.vessel;
    const place = v3.len(v3.sub(a.r, b.r));
    // (The angle between the two attitudes by the chord of the quaternions, sign-aligned: an arc cosine of their dot product
    // cannot tell an angle under 3e-8 rad from none.)
    const sgn = a.q.x * b.q.x + a.q.y * b.q.y + a.q.z * b.q.z + a.q.w * b.q.w >= 0 ? 1 : -1;
    const angle = 4 * Math.asin(Math.hypot(a.q.x - sgn * b.q.x, a.q.y - sgn * b.q.y, a.q.z - sgn * b.q.z, a.q.w - sgn * b.q.w) / 2);
    console.log(`an hour at rate 1,000, turning at 0.03 rad/s (${(0.03 * 3600).toFixed(0)} rad): one advance against 108 landings - place ${place.toExponential(3)} m, attitude ${angle.toExponential(3)} rad, body rate the same: ${v3.len(v3.sub(a.w, b.w)) === 0}`);
    expect(place).toBeLessThan(1e-3);
    expect(angle).toBeLessThan(1e-9);
    expect(a.w).toEqual(b.w);
    expect(CONTROL_TICKS).toBe(4);
  });
});

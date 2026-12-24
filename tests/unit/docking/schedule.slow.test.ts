/**
 * REQUEST contact-docking-6 (the lead's decision of 2026-12-07): WHERE AN AUTHORITATIVE ISLAND INTEGRATES IS PART OF WHAT
 * ITS REPLICAS ARE TOLD (src/sim/island/schedule.ts has the rule).
 *
 * THE SERVER is flown as a host flies an island, in passes of 100 ms (`mustIntegrate() ? step() : advanceTo(pass end)`,
 * a step where a rails advance does not move), `recordOps` and `compactOutcomes` on; ITS LOG is its operations in order
 * and the runs of its steps (`AdvanceReport.stepped`, `joinRuns`). A REPLICA (predict mode, decoded from the server's
 * bytes) is fed the log to each tick the server lands at (`followSchedule`). THE PROPERTY: at every control tick, every
 * member that NO CONTACT FOLLOWS (`contactTolerance` null) and that has NO OUTCOME PENDING is the server's TO THE BIT -
 * its whole blob in the island codec (`encodeMember`: the vessel with its thermal state and step count, and the island's
 * items about it); and a copy of the server decoded IN FLIGHT and advanced by the log is the server, to the island's
 * hash (authoritative) or member for member (predict).
 *
 * THE FLIGHTS: the two shared scenes (tests/unit/docking/wreckScenes.ts: the wreck of tens of outcomes, the pile the weld
 * rule takes) and A FLIGHT WITH A REFUSED INPUT: a seat aboard the capsule and not at its helm sends the navball's
 * reference every 150 ms, as `PilotSeat.sendReference` did (src/sim/view/seat.ts), on the quiet scene (the wreck of tens
 * before its first meeting). A REFUSED INPUT FORCES NO STEP: the server with those inputs is the server without them, to
 * the island's hash, at every control tick, and steps no more often. RED BEFORE: on the island of 5c6094c0 the server
 * with the references stepped at each one (`mustIntegrate()` true for a due input, refused or not), and its hash left
 * the other's at the first.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { hashBytes, type Vessel } from '@/sim/vessel';
import { decodeIsland, followSchedule, joinRuns, type AppliedOp, type Island, type IslandDeps, type IslandInput, type ScheduleLog, type SteppedRun } from '@/sim/island';
import { encodeMember } from '@/sim/island/codec';
import type { IslandImpl } from '@/sim/island/island';
import { CONTROL_TICKS } from '@/sim/clock';
import { DEFAULT_UNIVERSE_RULES } from '@/core/contracts/net';
import { input, loadLibrary, orbiter, PILOT, setup, TICK0, type Setup } from '../sim-island/helpers';
import { EARTH_MU, islandOf, LEO, pileTheWeldRuleTakes, shedPieces, wreckOfTens, type SharedScene } from './wreckScenes';

let s: Setup;
let pieces: Vessel[];
beforeAll(async () => {
  s = setup(await loadLibrary());
  pieces = shedPieces(s);
});

const PASS = 12;

/** One pass of a host: a step where the island must integrate (or a rails advance does not move), else a rails advance to the pass's end. */
function hostPass(island: Island, until: number, log: { ops: AppliedOp[]; runs: SteppedRun[] }): void {
  const before = island.tick;
  let r = island.mustIntegrate() ? island.step() : island.advanceTo(Math.min(until, before + PASS));
  if (island.tick === before && !r.held) r = island.step();
  for (const op of r.ops) log.ops.push(op);
  if (r.stepped) log.runs.push(r.stepped);
}

/** Each member's whole blob in the island codec, hashed. */
function memberHashes(island: Island): Map<string, string> {
  const impl = island as IslandImpl;
  return new Map(impl.recs.filter((r) => !r.removed).map((r) => [r.vessel.id, hashBytes(encodeMember(impl, r))]));
}

/** The members no contact follows and with no outcome pending on the server, where the replica differs from it; and how many were held. */
function differing(server: Island, replica: Island): { differ: string[]; held: number } {
  const a = memberHashes(server);
  const b = memberHashes(replica);
  const differ: string[] = [];
  let held = 0;
  for (const [id, h] of a) {
    if (server.contactTolerance(id) !== null || server.outcomePending(id)) continue;
    held++;
    if (b.get(id) !== h) differ.push(id);
  }
  return { differ, held };
}

interface Flight {
  server: Island;
  /** Control ticks at which a member no contact follows differed, with the members. */
  differ: string[];
  held: number;
  steps: number;
  runs: SteppedRun[];
  decodedInFlight: { authoritative: string[]; predict: string[] };
}

/** Fly a scene as a host and a replica fed its log; at `inFlightAt` ticks in, a copy of the server is decoded in both modes and advanced by the log from there. `inputs` gives the server's inputs at a tick, before it advances. */
function fly(scene: SharedScene, ticks: number, inFlightAt: number, inputs: (server: Island) => IslandInput[] = () => []): Flight {
  const deps: IslandDeps = { ...s.deps, rules: scene.rules };
  const server = islandOf(deps, scene);
  server.recordOps = true;
  server.compactOutcomes = true;
  const replica = decodeIsland(deps, server.encode(), { mode: 'predict' });
  const log: ScheduleLog = { ops: [], runs: [] };
  const all: SteppedRun[] = [];
  let auth: { island: Island; log: ScheduleLog } | null = null;
  let pred: { island: Island; log: ScheduleLog } | null = null;
  const out: Flight = { server, differ: [], held: 0, steps: 0, runs: [], decodedInFlight: { authoritative: [], predict: [] } };
  const end = server.tick + ticks;
  while (server.tick < end) {
    if (auth === null && server.tick >= end - ticks + inFlightAt) {
      const bytes = server.encode();
      auth = { island: decodeIsland(deps, bytes), log: { ops: [], runs: [] } };
      pred = { island: decodeIsland(deps, bytes, { mode: 'predict' }), log: { ops: [], runs: [] } };
    }
    // (The server's inputs; the authoritative copy decoded in flight is given them as a host's journal gives them to a
    // restored island. A replica is given a seat as the wire gives it one; what the others did reaches it in the log.)
    for (const i of inputs(server)) {
      expect(server.applyInput(i).accepted).toBe(true);
      if (i.kind === 'station') expect(replica.applyInput(i).accepted).toBe(true);
      if (auth) expect(auth.island.applyInput(i).accepted).toBe(true);
    }
    const step: { ops: AppliedOp[]; runs: SteppedRun[] } = { ops: [], runs: [] };
    const nextControl = Math.ceil((server.tick + 1) / CONTROL_TICKS) * CONTROL_TICKS;
    hostPass(server, Math.min(end, nextControl), step);
    out.steps += step.runs.length;
    all.push(...step.runs);
    log.ops.push(...step.ops);
    log.runs = joinRuns([...log.runs, ...step.runs]);
    followSchedule(replica, log, server.tick);
    if (auth && pred) {
      auth.log.runs = joinRuns([...auth.log.runs, ...step.runs]);
      followSchedule(auth.island, auth.log, server.tick);
      pred.log.ops.push(...step.ops);
      pred.log.runs = joinRuns([...pred.log.runs, ...step.runs]);
      followSchedule(pred.island, pred.log, server.tick);
    }
    if (server.tick % CONTROL_TICKS !== 0) continue;
    expect(replica.tick).toBe(server.tick);
    const d = differing(server, replica);
    out.held += d.held;
    if (d.differ.length > 0) out.differ.push(`${server.tick}: ${d.differ.join(', ')}`);
    if (auth && pred) {
      if (auth.island.hash() !== server.hash()) out.decodedInFlight.authoritative.push(`${server.tick}`);
      const p = differing(server, pred.island);
      if (p.differ.length > 0) out.decodedInFlight.predict.push(`${server.tick}: ${p.differ.join(', ')}`);
    }
  }
  out.runs = joinRuns(all);
  return out;
}

describe('request contact-docking-6: a replica fed its server\'s log holds every member no contact follows to the bit', () => {
  it('THE WRECK OF TENS OF OUTCOMES (15 s): at every control tick; a copy decoded 4 s in and advanced by the log is the server', () => {
    const scene = wreckOfTens(s, pieces);
    const f = fly(scene, scene.ticks, 4 * 120);
    console.log(`wreck of tens: ${f.steps} steps in ${f.runs.length} runs; ${f.held} member-control-ticks held; first differing ${f.differ.slice(0, 3).join(' | ') || 'none'}; decoded in flight: authoritative ${f.decodedInFlight.authoritative.length}, predict ${f.decodedInFlight.predict.length}`);
    expect(f.held).toBeGreaterThan(1000);
    expect(f.differ).toEqual([]);
    expect(f.decodedInFlight).toEqual({ authoritative: [], predict: [] });
  });

  it('THE PILE THE WELD RULE TAKES (6 s): the same, through the weld and the break', () => {
    const scene = pileTheWeldRuleTakes(s, pieces);
    const f = fly(scene, scene.ticks, 2 * 120);
    console.log(`pile: ${f.steps} steps in ${f.runs.length} runs; ${f.held} member-control-ticks held; first differing ${f.differ.slice(0, 3).join(' | ') || 'none'}; decoded in flight: authoritative ${f.decodedInFlight.authoritative.length}, predict ${f.decodedInFlight.predict.length}`);
    expect(f.held).toBeGreaterThan(100);
    expect(f.differ).toEqual([]);
    expect(f.decodedInFlight).toEqual({ authoritative: [], predict: [] });
  });

  it('A REFUSED INPUT FORCES NO STEP: a seat aboard the capsule, not at its helm, sends the reference every 150 ms - refused each time; the server is the server without them, to the hash, steps no more, and the replica holds every member', () => {
    // The capsule alone, its pilot at the helm; a second account seated aboard at the start (in both flights).
    const lone = (): SharedScene => ({ members: [{ vessel: orbiter(s.defs, 'alpha', 7, EARTH_MU, LEO), pilot: PILOT }], rules: DEFAULT_UNIVERSE_RULES, ticks: 6 * 120 });
    // (Seated in the helm's craft by naming none, as the directory seats an account that owns no craft of the vessel: naming
    // 'alpha', the craft the pilot sits in, is refused since request contact-docking-16 - a craft another account sits in is hers.)
    const aboard = (server: Island): IslandInput[] => (server.seatOf('pilot-b') === null ? [input(server.tick, { kind: 'seat', vesselId: 'alpha', aboard: true }, 'pilot-b')] : []);
    const plain = fly(lone(), 6 * 120, 3 * 120, aboard);
    const references: number[] = [];
    const f = fly(lone(), 6 * 120, 3 * 120, (server) => {
      const given = aboard(server);
      // (Queued ahead, as a seat's input arrives: stamped at the next multiple of 18 ticks at least 5 ticks on; none for a
      // tick after the flight's end: a queued input is in the island's bytes.)
      const at = Math.ceil((server.tick + 5) / 18) * 18;
      if (!references.includes(at) && at < TICK0 - 5 + 6 * 120) {
        references.push(at);
        given.push(input(at, { kind: 'reference', vesselId: 'alpha', reference: 'orbit' }, 'pilot-b'));
      }
      return given;
    });
    const railsFrom = plain.runs.length === 0 ? 0 : plain.runs[plain.runs.length - 1]!.first + plain.runs[plain.runs.length - 1]!.count;
    const onRails = references.filter((t) => t >= railsFrom && t < f.server.tick);
    expect(onRails.length, JSON.stringify({ railsFrom, plain: plain.runs, runs: f.runs, references })).toBeGreaterThanOrEqual(5);
    expect(f.server.seatOf('pilot-b')).toMatchObject({ vesselId: 'alpha', reference: 'surface' });
    expect(f.server.member('alpha')!.pilot).toBe(PILOT);
    console.log(`refused references at ${references.join(', ')} (${onRails.length} while the capsule is on rails, from ${railsFrom}): ${f.steps} steps (${plain.steps} without them); runs ${JSON.stringify(f.runs)}`);
    expect(f.steps).toBe(plain.steps);
    expect(f.runs).toEqual(plain.runs);
    expect(f.server.hash()).toBe(plain.server.hash());
    expect(f.differ).toEqual([]);
    expect(f.decodedInFlight).toEqual({ authoritative: [], predict: [] });
  });
});

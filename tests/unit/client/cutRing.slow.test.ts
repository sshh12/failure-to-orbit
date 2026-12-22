/**
 * THE CANONICAL CUT AT THE CLIENT'S REPLICA (request netcode-client-9; the lead's decision of 2026-12-08 on contact-docking's
 * review 2, finding 5, and its correction of the same day: contact-docking's 0563925c and 27d08111). In a shared universe an
 * island on rails lands only at the grid of its rate (`cutStride(rate)`: the control interval times the rate), every tick it
 * steps, every tick a record of its log names and every tick its rate changes - `landingsBetween`, the one rule the host and
 * every replica read. The client's `PredictingReplica` lands by it (`ReplicaOptions.canonicalCut`, default true; the header
 * of src/client/net/replica.ts: a frame off the cut is not carried, the pilot's input is no landing, the schedule is checked
 * in landings as in steps, the ring keeps one rails state a landing on the grid).
 *
 * THE SERVER here is a host of a shared universe at the island's level: its island under `Island.canonicalCut`, flown in
 * passes of real time (k real ticks at rate r are k x r ticks of the island: canonicalCut.test.ts's `hostPass`), its stream -
 * the operations, the runs of its steps as `stepped` records stamped first + count, a frame of the tick each pass ends at -
 * handed to the replica a way late in the stream's order, the host's `rate` input as the stream carries it (protocol 10: an
 * `input` operation stamped at its tick, sent when the island applies it, before the operations of the advance from there),
 * and ahead of it the clock's word as the session hears it (`clockRate`: the input it foretells).
 *
 * 1. THE PREDICTION AHEAD OF WHAT IT HAS BEEN TOLD (the lead's item 3): the reviewer's scenes - a capsule coasting on rails
 *    and turning at 0.03 rad/s with its SAS off (T1), and with it a piece 2 km off tumbling at 0.22 rad/s in the Armed tier
 *    (T1b) - the replica predicting 18 ticks ahead AT FRAMES THAT DO NOT FALL ON LANDINGS: EVERY SETTLED CONTROL TICK IS THE
 *    SERVER'S TO THE BIT for every member no contact follows and no outcome is pending of (each member's replicated blob).
 *    What the prediction does: it lands where the frame it draws is (`offCut`), and goes on from the last landing the ring
 *    holds at the next frame, so nothing it carries is off the cut. THE TWIN: the same flight with the replica on the stamps'
 *    cut (as before this request) differs at settled ticks - the case can fail.
 * 2. THE RING KEEPS RAILS STATES SPARSELY, ITS MEMORY BOUNDED AT ANY RATE (the lead's item 2): a coasting capsule at rates 1,
 *    1,000 and 10,000,000, the replica at frames of 60 Hz of real time: COUNTED - the states the ring holds (at most, over the
 *    flight: a case that would hold more than the stated bound fails at that count, before it could exhaust memory) and the
 *    landings made a second of real time (the grid's 30, besides the records). No wall clock: real time is the flight's own
 *    count of real ticks.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { DEFAULT_UNIVERSE_RULES, type IslandOpMessage } from '@/core/contracts/net';
import { PredictingReplica } from '@/client/net/replica';
import { CONTROL_TICKS } from '@/sim/clock';
import { cutStride, decodeIsland, encodeIslandInput, type AdvanceReport, type Island, type IslandDeps, type IslandInput } from '@/sim/island';
import { hashBytes, type Vessel } from '@/sim/vessel';
import { HOST, input, loadLibrary, orbiter, PILOT, setup, type Setup } from '../sim-island/helpers';
import { debrisOf, EARTH_MU, islandOf, LEO, shedPieces, type SharedScene } from '../docking/wreckScenes';

let s: Setup;
let pieces: Vessel[];
beforeAll(async () => {
  s = setup(await loadLibrary());
  pieces = shedPieces(s);
});

/** Real ticks a second (the island's ticks a second of real time at rate 1). */
const REAL = 120;
/** The grid's landings a second of real time at a whole rate. */
const GRID_PER_REAL_SECOND = REAL / CONTROL_TICKS;
/** The ring's span of real time, s (the session's tail: `tailTicks` 720 at 120 ticks a second). */
const SPAN_SECONDS = 6;
/**
 * THE BOUND ON THE RING (item 2): the grid's rails states over its span of real time (both of its ends), the state its
 * horizon keeps (the way back to every tick after it: `trim`), a stepped state (the step the rate input makes) and the
 * island's first.
 */
const RING_BOUND = SPAN_SECONDS * GRID_PER_REAL_SECOND + 4;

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

interface Options {
  scene: SharedScene;
  /** The clock's rate (the host's `rate` input at the first landing of the grid after the island's tick, when not 1). */
  rate: number;
  /** Real time flown, s. */
  seconds: number;
  /** The host's pass, real ticks; the way of the stream, real ticks; a frame every `framePeriod` real ticks. */
  pass: number;
  way: number;
  framePeriod: number;
  /** How far ahead of the server's tick the replica draws, ticks of the island (a session's lead; 0 above the physics warp). */
  lead: number;
  /** The replica's cut (`ReplicaOptions.canonicalCut`). */
  cut: boolean;
  /** Every frame off the grid (moved a tick on where it would fall on it; default true). False: the frames as they come. */
  offGrid?: boolean;
}

interface Flown {
  /** Settled ticks of the server compared with the replica's ring (its landings at control ticks), member-ticks held, and the ticks that differ. */
  compared: number;
  held: number;
  differ: string[];
  asked: string[];
  /** The frames, and of them those drawn at a tick that is no landing of the grid. */
  frames: number;
  framesOffGrid: number;
  /** The most states the ring held at once, and the server's and the replica's rails landings a second of real time. */
  ringMost: number;
  serverRailsPerSecond: number;
  replicaRailsPerSecond: number;
  replica: PredictingReplica;
  realSeconds: number;
}

/**
 * The server flown by a host of a shared universe in passes of `pass` real ticks under the canonical cut, the replica fed
 * its stream `way` real ticks late and advanced at a frame every `framePeriod` real ticks to the server's tick plus `lead`,
 * moved one tick on where that tick is a tick of the grid (so that no frame falls on a landing of the grid). Every settled
 * landing of the server at a control tick is compared with the replica's ring as soon as the frame of a later tick has been
 * heard and the replica has advanced since.
 */
function fly(o: Options): Flown {
  const deps: IslandDeps = { ...s.deps, rules: o.scene.rules };
  const server = islandOf(deps, o.scene);
  server.recordOps = true;
  server.compactOutcomes = true;
  server.canonicalCut = true;
  const replica = new PredictingReplica(deps, PILOT, { ringTicks: REAL, tailTicks: SPAN_SECONDS * REAL, followSchedule: true, canonicalCut: o.cut });
  replica.enter({ island: 1, islandId: server.id, epoch: 1, tick: server.tick }, server.encode());
  const start = server.tick;
  // THE HOST'S RATE: an input for the next tick of the grid (a landing; the island steps there for it), carried to the replica
  // as the stream carries it (when the island applies it: the head of the advance from its tick).
  let rateInput: IslandInput | null = null;
  if (o.rate !== 1) {
    rateInput = { ...input(start + CONTROL_TICKS, { kind: 'rate', rate: o.rate }, HOST), seq: 1 };
    expect(server.applyInput(rateInput).accepted).toBe(true);
    // (The clock's word comes first, as the session hears it: the input it foretells until the carried one arrives.)
    replica.clockRate(rateInput.tick, o.rate);
  }
  let seq = 0;
  const queue: { at: number; fn: () => void }[] = [];
  const send = (k: number, m: IslandOpMessage): void => {
    queue.push({ at: k + o.way, fn: () => replica.op(m) });
  };
  const serverAt = new Map<number, Map<string, string>>();
  serverAt.set(server.tick, heldMembers(server));
  let serverRails = 0;
  let heard = -Infinity;
  const compared = new Set<number>();
  const out: Flown = { compared: 0, held: 0, differ: [], asked: [], frames: 0, framesOffGrid: 0, ringMost: 0, serverRailsPerSecond: 0, replicaRailsPerSecond: 0, replica, realSeconds: o.seconds };
  const realTicks = Math.round(o.seconds * REAL);
  for (let k = 1; k <= realTicks; k++) {
    // The host's pass to the due tick of real tick k (its rate from the input's tick on).
    if (k % o.pass === 0) {
      const due = start + (o.rate === 1 ? k : CONTROL_TICKS + (k - CONTROL_TICKS) * o.rate);
      while (server.tick < due) {
        const before = server.tick;
        if (rateInput !== null && before >= rateInput.tick) {
          // (Protocol 11's `ahead`: queued where the island stood when the flight began.)
          send(k, { type: 'islandOp', island: 1, epoch: 1, tick: rateInput.tick, seq: ++seq, vesselId: '', body: { op: 'input', input: encodeIslandInput(rateInput), ahead: rateInput.tick - start }, checksum: null });
          rateInput = null;
        }
        const stepping = server.mustIntegrate();
        const r: AdvanceReport = stepping ? server.step() : server.advanceTo(due);
        for (const op of r.ops) send(k, { type: 'islandOp', island: 1, epoch: 1, tick: op.tick, seq: ++seq, vesselId: op.vesselId, body: op.body as IslandOpMessage['body'], checksum: op.checksum });
        if (r.stepped) send(k, { type: 'islandOp', island: 1, epoch: 1, tick: r.stepped.first + r.stepped.count, seq: ++seq, vesselId: '', body: { op: 'stepped', first: r.stepped.first, count: r.stepped.count }, checksum: null });
        if (server.tick === before || r.held) break;
        if (!stepping && ++serverRails > Math.ceil((k / REAL) * GRID_PER_REAL_SECOND) + 4) throw new Bound(`the server landed on rails ${serverRails} times in ${(k / REAL).toFixed(3)} s of real time`);
        serverAt.set(server.tick, heldMembers(server));
      }
      const tick = server.tick;
      queue.push({ at: k + o.way, fn: () => {
        replica.frame(tick);
        heard = Math.max(heard, tick);
      } });
    }
    for (;;) {
      const i = queue.findIndex((x) => x.at <= k);
      if (i < 0) break;
      queue.splice(i, 1)[0]!.fn();
    }
    if (k % o.framePeriod !== 0) continue;
    // THE FRAME: the server's tick of real time k plus the lead, never a tick of the grid.
    const serverNow = start + (o.rate === 1 ? k : CONTROL_TICKS + Math.max(0, k - CONTROL_TICKS) * o.rate);
    let target = serverNow + o.lead;
    if ((o.offGrid ?? true) && target % cutStride(replica.island!.rate) === 0) target++;
    if (target <= replica.tick) target = replica.tick + 1;
    out.frames++;
    if (target % cutStride(replica.island!.rate) !== 0) out.framesOffGrid++;
    replica.advance(target, (k * 1000) / REAL);
    if (replica.needsResync) {
      out.asked.push(replica.needsResync);
      replica.needsResync = null;
    }
    const ring = replica.held().ring;
    out.ringMost = Math.max(out.ringMost, ring);
    if (ring > RING_BOUND) throw new Bound(`the ring holds ${ring} states at ${(k / REAL).toFixed(3)} s of real time (bound ${RING_BOUND})`);
    if (replica.stats.schedule.landings.rails > Math.ceil((k / REAL) * GRID_PER_REAL_SECOND) + 4 + replica.stats.schedule.landings.left) throw new Bound(`the replica landed on rails ${replica.stats.schedule.landings.rails} times in ${(k / REAL).toFixed(3)} s of real time`);
    // THE SETTLED TICKS: every landing of the server at a control tick through the newest frame heard, once, from the ring.
    for (const [t, theirs] of serverAt) {
      if (t > heard || compared.has(t) || t % CONTROL_TICKS !== 0) continue;
      const bytes = replica.bytesAt(t);
      if (bytes === null) continue;
      compared.add(t);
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
  out.serverRailsPerSecond = serverRails / o.seconds;
  out.replicaRailsPerSecond = replica.stats.schedule.landings.rails / o.seconds;
  return out;
}

const lineOf = (f: Flown): string =>
  `${f.compared} settled control ticks compared, ${f.held} member-ticks held, differing ${f.differ.length} (first ${f.differ.slice(0, 3).join(' | ') || '-'}); asked ${f.asked.length} ${JSON.stringify(f.asked.slice(0, 2))}; frames ${f.frames} (${f.framesOffGrid} off the grid); ring at most ${f.ringMost} states (bound ${RING_BOUND}); rails landings a second of real time: server ${f.serverRailsPerSecond.toFixed(1)}, replica ${f.replicaRailsPerSecond.toFixed(1)}; landings ${JSON.stringify(f.replica.stats.schedule.landings)}; schedule replays ${f.replica.stats.schedule.replays}, rollbacks ${f.replica.stats.rollbacks} ${JSON.stringify(f.replica.stats.rollbackCauses)}`;

const capsule = (spin: number): SharedScene => {
  const v = orbiter(s.defs, 'alpha', 7, EARTH_MU, LEO);
  v.w = { x: spin, y: 0, z: 0 };
  return { members: [{ vessel: v, pilot: PILOT }], rules: DEFAULT_UNIVERSE_RULES, ticks: 0 };
};
const withPiece = (spin: number): SharedScene => {
  const sc = capsule(spin);
  sc.members.push({ vessel: debrisOf(pieces[0]!, 'wreck-x', { x: 2000, y: 0, z: 0 }, { x: 0, y: 0, z: 0 }, { x: 0.2, y: 0.1, z: 0 }) });
  return sc;
};

describe('THE CANONICAL CUT AT THE REPLICA: the prediction ahead, at frames off the landings - every settled control tick the server\'s to the bit', () => {
  const scenes: [string, () => SharedScene][] = [
    ['T1 a capsule on rails turning at 0.03 rad/s, SAS off', () => capsule(0.03)],
    ['T1b the turning capsule and a piece 2 km off tumbling at 0.22 rad/s (the Armed tier)', () => withPiece(0.03)],
  ];
  for (const [name, scene] of scenes) {
    it(`${name}: predicting 18 ticks ahead, frames of 60 Hz off the grid, the stream 9 real ticks late, passes of 5`, () => {
      const f = fly({ scene: scene(), rate: 1, seconds: 8, pass: 5, way: 9, framePeriod: 2, lead: 18, cut: true });
      console.log(`[cutRing] ${name}, the canonical cut: ${lineOf(f)}`);
      expect(f.framesOffGrid, lineOf(f)).toBe(f.frames);
      expect(f.compared, lineOf(f)).toBeGreaterThan(200);
      expect(f.differ, lineOf(f)).toEqual([]);
      expect(f.asked, lineOf(f)).toEqual([]);
      // (The frames stood off the cut, and nothing was carried from there: each was left for the ring's last landing.)
      expect(f.replica.stats.schedule.landings.offCut, lineOf(f)).toBeGreaterThan(300);
      expect(f.replica.stats.schedule.landings.left, lineOf(f)).toBeGreaterThan(300);
      // THE TWINS, the replica on the stamps' cut (as before this request). With every frame off the grid it stands at no
      // landing of the server's: no settled tick of it can be compared at all. With the frames as they come (every other
      // one on a control tick) it stands at the control ticks, and what it carried from the frames between them is not the
      // server's there: the reviewer's finding, at the client.
      const twin = fly({ scene: scene(), rate: 1, seconds: 8, pass: 5, way: 9, framePeriod: 2, lead: 18, cut: false });
      console.log(`[cutRing] ${name}, THE TWIN on the stamps' cut, frames off the grid: ${lineOf(twin)}`);
      expect(twin.compared, lineOf(twin)).toBeLessThan(5);
      const asThey = fly({ scene: scene(), rate: 1, seconds: 8, pass: 5, way: 9, framePeriod: 2, lead: 18, cut: false, offGrid: false });
      console.log(`[cutRing] ${name}, THE TWIN on the stamps' cut, the frames as they come: ${lineOf(asThey)}`);
      expect(asThey.compared, lineOf(asThey)).toBeGreaterThan(100);
      expect(asThey.differ.length, lineOf(asThey)).toBeGreaterThan(asThey.compared / 2);
      // (And by the cut, the frames as they come: as the frames off the grid, every settled tick the server's.)
      const cutAsThey = fly({ scene: scene(), rate: 1, seconds: 8, pass: 5, way: 9, framePeriod: 2, lead: 18, cut: true, offGrid: false });
      console.log(`[cutRing] ${name}, the canonical cut, the frames as they come: ${lineOf(cutAsThey)}`);
      expect(cutAsThey.compared, lineOf(cutAsThey)).toBeGreaterThan(200);
      expect(cutAsThey.differ, lineOf(cutAsThey)).toEqual([]);
    }, 300_000);
  }
});

describe('THE RING KEEPS RAILS STATES SPARSELY: at rates 1, 1,000 and 10,000,000 the states it holds and the landings a second of real time are bounded', () => {
  for (const rate of [1, 1000, 10_000_000]) {
    it(`a capsule coasting at rate ${rate}, frames of 60 Hz for 10 s of real time`, () => {
      let f: Flown;
      try {
        f = fly({ scene: capsule(0.03), rate, seconds: 10, pass: 5, way: 9, framePeriod: 2, lead: rate === 1 ? 18 : 0, cut: true });
      } catch (e) {
        if (e instanceof Bound) expect.fail(`rate ${rate}: ${e.message}`);
        throw e;
      }
      console.log(`[cutRing] rate ${rate}: ${lineOf(f)}`);
      expect(f.ringMost, lineOf(f)).toBeLessThanOrEqual(RING_BOUND);
      // (A span of real time holds the grid's landings of that span: at a rate above 1 the dense second of ticks is a moment.)
      if (rate > 1) expect(f.ringMost, lineOf(f)).toBeGreaterThanOrEqual(SPAN_SECONDS * GRID_PER_REAL_SECOND - 2);
      expect(f.serverRailsPerSecond, lineOf(f)).toBeLessThanOrEqual(GRID_PER_REAL_SECOND + 0.5);
      expect(f.replicaRailsPerSecond, lineOf(f)).toBeLessThanOrEqual(GRID_PER_REAL_SECOND + 0.5);
      expect(f.differ, lineOf(f)).toEqual([]);
      expect(f.asked, lineOf(f)).toEqual([]);
      expect(f.compared, lineOf(f)).toBeGreaterThan(100);
    }, 300_000);
  }
});

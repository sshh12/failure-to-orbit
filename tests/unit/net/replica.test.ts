/**
 * Request island-core-7, end to end: a predicting replica that is given NOTHING but what the wire carries
 * (the `islandEnter` and every `islandOp`, encoded to frames and decoded again) is the server at every
 * control tick of a real break-up. It finds the member of an operation by the message's `vesselId`, never by
 * a slot of the body, and applies each operation when it stands at the message's `tick` (THE STAMP):
 * after its own step from tick - 1, before the step of this tick.
 *
 * The flights are the island's own (tests/unit/sim-island/replica.test.ts, finding N2 of its second review):
 * the capsule and the stack of 42 parts thrown at the air, where a destroy removes a whole member in the same
 * step as another member's split, so the slots of the two islands differ.
 *
 * And the lead's decision 1 (a) of 2026-12-01, end to end: the same break-up through the REAL gateway session
 * under a budget that makes its outcomes wait. What the session releases, in the order and at the times it
 * releases it, is given to `RollbackReplica`, which is what a predicting client does with a late operation.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { IslandEnterMessage } from '@/core/contracts/net';
import type { IslandOpMessage } from '@/core/contracts/wire';
import { DEFAULT_UNIVERSE_RULES, wireLimits } from '@/core/contracts/net';
import { assembleFrame, decodeFrame, encodeFrame, encodeMessage } from '@/net/codec/framing';
import { budgetOptionsOf } from '@/net/session/server';
import { decodeIsland, opOfWire, sameOperation, type AppliedOp, type Island, type IslandDeps } from '@/sim/island';
import { loadLibrary, replicaAgrees, setup, TOLERANCE, type Setup } from '../sim-island/helpers';
import { flyBreakup, startBreakup } from './helpers/breakup';
import { TestGateway } from './helpers/gateway';
import { bodyOf, opOnWire } from './helpers/onWire';
import { HandleTableIn, HandleTableOut } from '@/net/codec/handles';

/** Through the wire: the messages a client holds after decoding the frame a server encoded. */
function overTheWire<T extends IslandEnterMessage | IslandOpMessage>(messages: readonly T[]): T[] {
  const names = new HandleTableOut();
  const records = messages.map((m) => encodeMessage(m, names));
  const pending = names.takePending();
  const handles = new HandleTableIn();
  if (pending) decodeFrame(encodeFrame([pending]), { source: 'server', handles });
  const res = decodeFrame(assembleFrame(records), { source: 'server', handles, maxBytes: 64 * 1024 * 1024 });
  if (!res.ok) throw new Error(JSON.stringify(res.error));
  return res.messages as T[];
}

/**
 * What a predicting client does with the operations it receives (wire-protocol
 * 0.9): it runs ahead of them, keeps the bytes of its island at every tick it has stood at (after its own step
 * to the tick, before any operation of that stamp), and when an operation arrives it ROLLS BACK to the stamp,
 * APPLIES the operations of that stamp in the order of their `seq`, and REPLAYS to where it stood, applying
 * again at their stamps the operations it had. The order of ARRIVAL is no order of application: an outcome may
 * arrive after operations of other vessels that were journaled after it.
 */
class RollbackReplica {
  private island: Island;
  /** The island's bytes at each tick, before the operations stamped with it. */
  private readonly before = new Map<number, Uint8Array>();
  /** Every operation received, by stamp and `seq`. */
  private readonly log: IslandOpMessage[] = [];
  rollbacks = 0;
  /** The deepest rollback, ticks. */
  deepest = 0;

  constructor(
    private readonly deps: IslandDeps,
    enter: IslandEnterMessage,
  ) {
    this.island = decodeIsland(deps, enter.state.bytes, { mode: 'predict' });
    this.before.set(this.island.tick, enter.state.bytes);
  }

  get tick(): number {
    return this.island.tick;
  }

  private applyStamped(island: Island): void {
    for (const m of this.log) if (m.tick === island.tick) island.applyReported({ tick: m.tick, vesselId: m.vesselId, body: opOfWire(bodyOf(m), m.tick)!, checksum: m.checksum });
  }

  private step(): void {
    this.island.step();
    this.before.set(this.island.tick, this.island.encode());
    this.applyStamped(this.island);
  }

  /** Predict ahead to `tick`. */
  advanceTo(tick: number): void {
    while (this.island.tick < tick) this.step();
  }

  /** An operation arrives, late as every operation does. */
  receive(m: IslandOpMessage): void {
    const at = this.log.findIndex((x) => x.tick > m.tick || (x.tick === m.tick && x.seq > m.seq));
    this.log.splice(at < 0 ? this.log.length : at, 0, m);
    const present = this.island.tick;
    const kept = this.before.get(m.tick);
    if (!kept) throw new Error(`operation #${m.seq} is stamped ${m.tick}: the replica kept no state of that tick`);
    this.island = decodeIsland(this.deps, kept, { mode: 'predict' });
    this.applyStamped(this.island);
    this.rollbacks++;
    this.deepest = Math.max(this.deepest, present - m.tick);
    while (this.island.tick < present) this.step();
  }

  /** The island's hash at a tick it has stood at, with the operations of that stamp applied. */
  hashAt(tick: number): string {
    const island = decodeIsland(this.deps, this.before.get(tick)!, { mode: 'predict' });
    this.applyStamped(island);
    return island.hash();
  }
}

describe('a replica fed from the wire alone (request island-core-7)', () => {
  let s: Setup;
  beforeAll(async () => {
    s = setup(await loadLibrary());
  });

  /**
   * RESTATED AT contact-docking's 4565507d (the grinding pair: a piece of DEBRIS in a lasting contact is told when
   * it has left the debris tolerances against what a replica predicts of it, not at every control tick). The case
   * said "the server's hash at every control tick" and was red on the 42-part stack, seed 3, from +403: two pieces
   * of debris in contact with each other, each inside what a replica's copy of it is held to
   * (`Island.contactTolerance`), every other member to the bit, the pilot's craft among them; the hash is the
   * server's again from the tick the two were put right. BOTH HALVES ARE ASSERTED, on the server's island flown
   * beside the replica (the flights of `flyBreakup` by construction, `startBreakup`):
   *   (a) AT EVERY CONTROL TICK the replica agrees with the server by the island's law (`replicaAgrees`: a debris
   *       member in contact within its tolerance, everything else to the bit);
   *   (b) AT EVERY CONTROL TICK AT WHICH THE SERVER FOLLOWS NO PIECE OF DEBRIS through a contact the replica IS
   *       the server's hash; by count, every such tick of the scene, counted from the server's island
   *       ("never fewer than three in four" was a number of the seeds - of 240 control ticks
   *       222, 194, 221 and 211 for the stack's seeds 16, 3, 5 and 9 at e7328e88 - and seed 3 made 165 under
   *       contact-docking's crash law of 9fbf205a, where more pieces of its break-up survive to grind on the ground).
   */
  it("agrees with the server at every control tick of a break-up (a piece of debris in contact within its tolerance, everything else to the bit), and holds the server's hash at every control tick at which no debris is followed through a contact: operations by vessel id, at their stamp", () => {
    const lines: string[] = [];
    let otherSlot = 0;
    let withDebrisFollowed = 0;
    for (const [name, stages, seeds] of [
      ['the 42-part stack', 4, [16, 3, 5, 9]],
      ['the capsule', 7, [3, 9]],
    ] as const) {
      for (const seed of seeds) {
        const { island: server, enter: entered, inputs } = startBreakup(s, stages, seed, 1, { pilot: true });
        const enter = overTheWire([entered])[0]!;
        const replica = decodeIsland(s.deps, enter.state.bytes, { mode: 'predict' });
        expect(replica.tick).toBe(enter.tick);
        expect(replica.members.map((m) => m.vessel.id)).toEqual(enter.members);
        let applied = 0;
        let offered = 0;
        let controlTicks = 0;
        let exact = 0;
        let followed = 0;
        let followedOff = 0;
        let shifted = 0;
        let seq = 0;
        while (server.tick < enter.tick + 8 * 120 && server.members.length > 0) {
          // The server's tick, as `flyBreakup` flies it: the pilot's inputs of the tick, its step; what it reports, through the wire.
          for (const given of inputs) if (given.atTick === server.tick) server.applyInput(given.input);
          const reportedNow = server.step().ops.map((op) => opOnWire({ type: 'islandOp', island: 1, epoch: 1, tick: op.tick, seq: ++seq, vesselId: op.vesselId, body: op.body, checksum: op.checksum }));
          offered += reportedNow.length;
          const ops = reportedNow.length > 0 ? overTheWire(reportedNow) : [];
          // The pilot's own inputs of this tick (a predicting client applies them itself), then its own step.
          for (const given of inputs) if (given.atTick === replica.tick) replica.applyInput(given.input);
          const own = replica.step();
          for (const m of ops) {
            if (m.tick !== replica.tick) continue;
            const body = opOfWire(bodyOf(m), m.tick);
            expect(body).not.toBeNull();
            const reported: AppliedOp = { tick: m.tick, vesselId: m.vesselId, body: body!, checksum: m.checksum };
            // The replica's own step made this separation too, and counted its members differently: the two bodies
            // state different slots for one vessel. By the id of the message it is known for one operation.
            const mine = own.ops.find((x) => sameOperation(x, reported));
            if (mine && 'slot' in mine.body && 'slot' in reported.body && mine.body.slot !== reported.body.slot) shifted++;
            replica.applyReported(reported);
            applied++;
          }
          if (server.tick % 4 !== 0) continue;
          controlTicks++;
          const at = `${name}, seed ${seed}, tick +${replica.tick - enter.tick}`;
          // (a) BY THE ISLAND'S LAW, at every control tick.
          const wrong = replicaAgrees(server, replica);
          if (wrong !== null) throw new Error(`${at}: the replica does not agree with the server: ${wrong}`);
          // (b) THE SERVER'S HASH wherever no piece of debris is followed through a contact (a member held to more than the reconciliation tolerances).
          const debrisFollowed = server.members.some((m) => (server.contactTolerance(m.vessel.id)?.position ?? 0) > TOLERANCE.position);
          if (debrisFollowed) {
            followed++;
            if (replica.replicatedHash() !== server.replicatedHash()) followedOff++;
            continue;
          }
          if (replica.replicatedHash() !== server.replicatedHash()) throw new Error(`${at}: the replica is not the server, and the server follows no piece of debris through a contact`);
          exact++;
        }
        expect(applied).toBe(offered);
        expect(controlTicks).toBeGreaterThan(100);
        // THE SHARE AT THE SERVER'S HASH, FROM THE RULE (builder 19; it was "three in
        // four", the seeds' number under the crash law before contact-docking's 9fbf205a, and seed 3 made 165 of 240
        // under the new one): the replica is held to the server's hash AT EVERY CONTROL TICK AT WHICH THE SERVER FOLLOWS
        // NO PIECE OF DEBRIS THROUGH A CONTACT (b), and at the others to the island's law alone (a) - a piece of debris
        // in a lasting contact is told only when it leaves the debris tolerances (`UniverseRules.contact.
        // debrisOutcomePositionTolerance` and `debrisOutcomeVelocityTolerance`; `Island.contactTolerance`). So the
        // ticks at the server's hash required are THE SCENE'S OWN: its control ticks less those at which the server's
        // island itself follows debris through a contact, counted here tick by tick - every one of them, no share.
        expect(exact, `${name}, seed ${seed}: the control ticks at which the replica is the server's hash, of ${controlTicks} (${followed} with debris followed through a contact)`).toBe(controlTicks - followed);
        otherSlot += shifted;
        withDebrisFollowed += followed;
        lines.push(`${name}, seed ${seed}: ${applied} operations applied from the wire, ${shifted} of them the replica's own separation reported at another slot; the replica agrees with the server at ${controlTicks} control ticks and is its hash at ${exact} of them; at the other ${followed} the server follows a piece of debris through a contact (the replica's hash another at ${followedOff} of them, within the debris tolerances)`);
      }
    }
    console.log(lines.join('\n'));
    // The flights hold the case the vessel id is for, and the case the tolerance is for.
    expect(otherSlot).toBeGreaterThan(0);
    expect(withDebrisFollowed).toBeGreaterThan(0);
  }, 300_000);

  it('with every outcome dropped that a later one of its member replaced, the replica takes every other operation and is the server again from the last outcome on', () => {
    // The most a gateway short of budget ever drops (`supersedeKey`): of every member only its LAST outcome arrives.
    const lines: string[] = [];
    for (const [name, stages, seed] of [
      ['the 42-part stack', 4, 16],
      ['the 42-part stack', 4, 3],
      ['the 42-part stack', 4, 9],
      ['the capsule', 7, 3],
    ] as const) {
      const flight = flyBreakup(s, stages, seed, 16, 1, { pilot: true, hashes: true });
      const all = flight.steps.flatMap((st) => st.ops.map(opOnWire));
      const lastOutcome = new Map<string, number>();
      for (const m of all) if (m.body.op === 'outcome') lastOutcome.set(m.vesselId, m.seq);
      const arrives = (m: IslandOpMessage): boolean => m.body.op !== 'outcome' || lastOutcome.get(m.vesselId) === m.seq;
      const dropped = all.filter((m) => !arrives(m)).length;
      const settled = Math.max(...all.filter((m) => m.body.op === 'outcome' && arrives(m)).map((m) => m.tick));
      const enter = overTheWire([flight.enter])[0]!;
      const replica = decodeIsland(s.deps, enter.state.bytes, { mode: 'predict' });
      let differing = 0;
      let before = 0;
      let after = 0;
      let lastSeq = 0;
      for (const step of flight.steps) {
        const ops = overTheWire(step.ops.map(opOnWire).filter(arrives));
        const hashes = new Map(step.hashes.map((h) => [h.tick, h.hash]));
        while (replica.tick < step.tick) {
          for (const given of flight.inputs) if (given.atTick === replica.tick) replica.applyInput(given.input);
          replica.step();
          for (const m of ops) {
            if (m.tick !== replica.tick) continue;
            // What arrives is in the order of its sequence numbers, with gaps where an outcome was replaced.
            expect(m.seq).toBeGreaterThan(lastSeq);
            lastSeq = m.seq;
            replica.applyReported({ tick: m.tick, vesselId: m.vesselId, body: opOfWire(bodyOf(m), m.tick)!, checksum: m.checksum });
          }
          const expected = hashes.get(replica.tick);
          if (expected === undefined) continue;
          if (replica.tick >= settled) {
            if (replica.hash() !== expected) throw new Error(`${name}, seed ${seed}, tick +${replica.tick - enter.tick}: every member's last outcome has arrived (+${settled - enter.tick}) and the replica is not the server`);
            after++;
          } else {
            before++;
            if (replica.hash() !== expected) differing++;
          }
        }
      }
      expect(dropped).toBeGreaterThan(0);
      expect(after).toBeGreaterThan(0);
      lines.push(`${name}, seed ${seed}: ${dropped} of ${all.filter((m) => m.body.op === 'outcome').length} outcomes dropped, the other ${all.length - dropped} operations applied; the hashes differ at ${differing} of ${before} control ticks before the last outcome (+${((settled - enter.tick) / 120).toFixed(1)} s) and at none of the ${after} from it on`);
    }
    console.log(lines.join('\n'));
  }, 300_000);

  it("lead decision 1 (a): outcome, operation, outcome of one member through the gateway under a budget that makes outcomes wait: the earlier outcome leaves before the operation, and a replica fed the gateway's output holds the server's hash from the last outcome on", () => {
    const flight = flyBreakup(s, 4, 3, 16, 1, { hashes: true });
    const all = flight.steps.flatMap((st) => st.ops.map(opOnWire));
    const inbox: IslandOpMessage[] = [];
    // A quarter of the sustained budget and no burst: the outcomes of the break-up queue up behind their share.
    const gw = new TestGateway({ ...budgetOptionsOf(wireLimits(DEFAULT_UNIVERSE_RULES)), bytesPerSecond: 1500, burstSeconds: 0 }, (sent) => {
      if (sent.type === 'islandOp') inbox.push(decodeFrame(assembleFrame([sent.record]), { source: 'server' }).messages[0] as IslandOpMessage);
    });
    const replica = new RollbackReplica(s.deps, overTheWire([flight.enter])[0]!);
    const arrived: IslandOpMessage[] = [];
    for (let k = 0; k < flight.steps.length + 120 * 60; k++) {
      gw.at((k * 1000) / 60);
      const st = flight.steps[k];
      if (st) {
        for (const op of st.ops) gw.push(opOnWire(op));
        // The client predicts as far as the server stands; what the gateway lets through arrives behind it.
        replica.advanceTo(st.tick);
      }
      for (const m of inbox.splice(0)) {
        arrived.push(m);
        replica.receive(m);
      }
      if (!st && gw.session.budget.waitingCount === 0) break;
    }
    expect(gw.session.budget.waitingCount).toBe(0);
    const names = (op: IslandOpMessage, vesselId: string): boolean => op.vesselId === vesselId || (op.body.op === 'split' && op.body.newVesselIds.includes(vesselId));
    const stats = gw.session.budget.stats;
    const outcomes = arrived.filter((m) => m.body.op === 'outcome');
    // Every operation that is no outcome arrived, in its order; some outcomes were pinned, the others had their turn
    // or were replaced by a later one of their member.
    expect(arrived.filter((m) => m.body.op !== 'outcome').map((m) => m.seq)).toEqual(all.filter((m) => m.body.op !== 'outcome').map((m) => m.seq));
    expect(stats.pinned).toBeGreaterThan(0);
    expect(outcomes.length + stats.superseded[1]).toBe(all.filter((m) => m.body.op === 'outcome').length);
    // (a) THE CASE: an outcome of a member that left right before an operation naming that member (it was waiting,
    // and was pinned), with a later outcome of the same member after the operation.
    const cases = arrived.flatMap((op, i) => {
      const before = arrived[i - 1];
      if (op.body.op === 'outcome' || !before || before.body.op !== 'outcome' || !names(op, before.vesselId) || before.seq > op.seq) return [];
      const later = arrived.slice(i + 1).find((x) => x.body.op === 'outcome' && x.vesselId === before.vesselId && x.seq > op.seq);
      return later ? [`outcome #${before.seq}, ${op.body.op} #${op.seq}, outcome #${later.seq} of ${before.vesselId}`] : [];
    });
    expect(cases.length).toBeGreaterThan(0);
    // No outcome ever arrives after a later operation that names its member; what arrives out of the order of
    // `seq` is always an outcome (it waited its turn while operations of other vessels went ahead).
    let highest = 0;
    let behind = 0;
    arrived.forEach((op, i) => {
      if (op.seq < highest) {
        expect(op.body.op).toBe('outcome');
        behind++;
        for (const earlier of arrived.slice(0, i)) if (earlier.seq > op.seq && earlier.body.op !== 'outcome') expect(names(earlier, op.vesselId), `outcome #${op.seq} after ${earlier.body.op} #${earlier.seq}`).toBe(false);
      }
      highest = Math.max(highest, op.seq);
    });
    // The replica: the server's hash at every control tick from the stamp of the last outcome on.
    const settled = Math.max(...outcomes.map((m) => m.tick));
    let compared = 0;
    for (const step of flight.steps) {
      for (const h of step.hashes) {
        if (h.tick < settled) continue;
        if (replica.hashAt(h.tick) !== h.hash) throw new Error(`tick +${h.tick - flight.enter.tick}: every operation has arrived and the replica is not the server`);
        compared++;
      }
    }
    expect(compared).toBeGreaterThan(10);
    console.log(
      `through the gateway at 1.5 kB/s: ${arrived.length} of ${all.length} operations arrived (${outcomes.length} outcomes, ${stats.pinned} of them pinned before an operation that names their member, ${stats.superseded[1]} replaced); ${cases.length} case(s) of decision 1 (a), the first: ${cases[0]}; ${behind} outcomes arrived behind operations of other vessels with a higher seq; the replica rolled back ${replica.rollbacks} times, at most ${replica.deepest} ticks (${(replica.deepest / 120).toFixed(1)} s), and has the server's hash at ${compared} control ticks from the last outcome on`,
    );
  }, 300_000);

  it('an operation whose stamp is not the tick the replica stands at is refused by the island with that tick (a predicting client rolls back to it)', () => {
    const flight = flyBreakup(s, 4, 3, 16, 1);
    const enter = overTheWire([flight.enter])[0]!;
    const replica = decodeIsland(s.deps, enter.state.bytes, { mode: 'predict' });
    const first = overTheWire(flight.steps.flatMap((st) => st.ops.map(opOnWire)))[0]!;
    // The replica is ahead of the stamp, as a predicting client always is.
    while (replica.tick <= first.tick) replica.step();
    const before = replica.hash();
    let refusal: { problem?: string; tick?: number } = {};
    try {
      replica.applyReported({ tick: first.tick, vesselId: first.vesselId, body: opOfWire(bodyOf(first), first.tick)!, checksum: first.checksum });
    } catch (e) {
      refusal = (e as { info: { problem: string; tick: number } }).info;
    }
    expect(refusal).toMatchObject({ problem: 'tick', tick: first.tick });
    expect(replica.hash()).toBe(before);
  }, 120_000);
});

/**
 * A replica that follows THE RULE of hand-off 1.4 is the server (second review, N1 to N3). The rule: an
 * operation is stamped with the tick the island stood at when it was complete, and a replica applies the
 * operations stamped k when it stands at k, in order, through `applyReported` (the member by id, its own copy
 * of an operation skipped, any other tick refused). Every test here applies the server's operations by that
 * rule and by nothing else (`applyStamped`, `stepBoth` of ./helpers.ts).
 *
 *  - N1: about the star, at 1 AU and at 30 AU, with a burn end inside: the reference orbit of a `rebase` has
 *    its epoch in the operation; the first frame of a member set is no operation.
 *  - N2: 20 capsules and 20 stacks of 42 parts thrown at the air, with timed separations of the replica's own
 *    and threshold destroys that remove a whole member in the same step (the slots shift).
 *  - N3: an `outcome` that arrives late is refused; at its own tick it holds.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { Prng } from '@/core/math/hash';
import { v3 } from '@/core/math/vec3';
import { checksumsAgree, decodeIsland, IslandOpError, isStateOutcome, opOfWire, sameOperation, type AppliedOp, type Island } from '@/sim/island';
import { stagingOnALoss, startBreakup, type BreakupOptions } from '../net/helpers/breakup';
import { applyStamped, controls, input, islandAt, loadLibrary, loadLibraryOver, orbiter, PILOT, replicaAgrees, setup, stepBoth, TICK0, type Setup } from './helpers';

const AU = 149_597_870_700;
const EARTH_MU = 3.986004418e14;

describe('N1: a replica about the star follows the rule through a burn end', () => {
  let s: Setup;
  let mu: number;
  let star: string;
  beforeAll(async () => {
    s = setup(await loadLibraryOver());
    star = s.system.starId;
    mu = s.system.body(star).mu;
  });

  const three = (dist: number): Island => {
    const island = islandAt(s, star);
    island.add(orbiter(s.defs, 'alpha', 7, mu, dist));
    // The attended one is the anchor.
    island.add(orbiter(s.defs, 'bravo', 7, mu, dist, { x: 0, y: 150, z: 0 }), { pilot: PILOT, attended: true });
    island.add(orbiter(s.defs, 'charlie', 7, mu, dist, { x: 0, y: -400, z: 40 }));
    island.refreshMargins();
    island.recordOps = true;
    return island;
  };

  /** 1,000 steps with a thruster burn of the anchor from step 0 to step 480; the replica made by `enter` after `enterAfter` server steps. */
  const fly = (dist: number, enterAfter: number, ownRebase: boolean): { rebases: AppliedOp[]; skipped: number } => {
    const server = three(dist);
    const burn = (i: Island, on: boolean): void => {
      if (on) i.applyInput(input(i.tick, { kind: 'command', vesselId: 'bravo', command: { kind: 'rcs', on: true } }));
      i.applyInput(input(i.tick, { kind: 'controls', vesselId: 'bravo', controls: controls(on ? { translate: { x: 0, y: 1, z: 0 } } : {}), sasHold: null }));
    };
    burn(server, true);
    const pending: AppliedOp[] = [];
    const rebases: AppliedOp[] = [];
    let skipped = 0;
    let replica: Island | null = null;
    for (let k = 0; k < 1000; k++) {
      if (k === enterAfter) {
        // The enter bytes: the island as it stands (before the first step it has no reference orbit yet; its replica
        // makes the same one at its own first step).
        replica = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
        expect(replica.reference === null).toBe(k === 0);
        if (!ownRebase) (replica as unknown as { checkReference: () => void }).checkReference = () => undefined;
        pending.length = 0;
      }
      if (k === 480) for (const i of [server, replica!]) burn(i, false);
      if (!replica) {
        server.step();
        continue;
      }
      const began = server.tick;
      const both = stepBoth(server, replica, pending);
      for (const op of both.server.ops) {
        if (op.body.op !== 'rebase') continue;
        rebases.push(op);
        // The stamp is the tick the step ended at; it is the epoch of the reference orbit, in the operation and on the island.
        expect(op.tick).toBe(began + 1);
        expect(op.body.tick).toBe(op.tick);
        expect(server.reference!.tick).toBe(op.tick);
        expect(op.vesselId).toBe('bravo');
        if (both.own.ops.some((x) => sameOperation(x, op))) skipped++;
      }
      expect(pending.length).toBe(0);
      if (replica.tick % 4 !== 0) continue;
      if (replica.hash() !== server.hash()) throw new Error(`step +${k}: the replica is not the server`);
      // About the star, to the bit.
      for (const id of ['alpha', 'bravo', 'charlie']) {
        expect(v3.dist(replica.stateOf(id)!.r, server.stateOf(id)!.r), `${id} at +${k}`).toBe(0);
        expect(v3.dist(replica.stateOf(id)!.v, server.stateOf(id)!.v)).toBe(0);
      }
    }
    expect(replica!.reference).toEqual(server.reference);
    return { rebases, skipped };
  };

  for (const [name, dist] of [
    ['1 AU', AU],
    ['30 AU', 30 * AU],
  ] as const) {
    it(`at ${name} the replica has the server's hash at every control tick and every position about the star to the bit; the first frame is no operation, the burn-end rebase is one, stamped with its epoch`, () => {
      // The replica entered before the first step: neither side reports the first frame, both make it.
      const a = fly(dist, 0, true);
      expect(a.rebases.length).toBe(1);
      expect(a.rebases[0]!.tick - TICK0).toBeGreaterThan(480);
      expect(a.rebases[0]!.tick - TICK0).toBeLessThanOrEqual(484);
      // The replica rebased by the same rule in its own step: the server's copy is known for one and not executed again.
      expect(a.skipped).toBe(1);
      // Entered after the first step (the bytes hold the reference orbit), and in the middle of the burn.
      expect(fly(dist, 1, true).rebases.length).toBe(1);
      expect(fly(dist, 200, true).rebases.length).toBe(1);
    }, 120_000);

    it(`at ${name} a replica that did not rebase by itself takes the server's rebase at its stamp: still the server, to the bit`, () => {
      // (The replica's own rule is switched off, to stand for one whose state is a hair off the settle limit.)
      const b = fly(dist, 0, false);
      expect(b.rebases.length).toBe(1);
      expect(b.skipped).toBe(0);
    }, 120_000);
  }

  it('a rebase of another tick than the island stands at is refused with its tick, unless the island holds that very orbit; the wire form of today gives the operation back with the message stamp as its epoch', () => {
    const server = three(AU);
    const replica = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
    (replica as unknown as { checkReference: () => void }).checkReference = () => undefined;
    for (const i of [server, replica]) {
      i.applyInput(input(i.tick, { kind: 'command', vesselId: 'bravo', command: { kind: 'rcs', on: true } }));
      i.applyInput(input(i.tick, { kind: 'controls', vesselId: 'bravo', controls: controls({ translate: { x: 0, y: 1, z: 0 } }), sasHold: null }));
    }
    let op: AppliedOp | null = null;
    for (let k = 0; k < 600 && op === null; k++) {
      if (k === 120) for (const i of [server, replica]) i.applyInput(input(i.tick, { kind: 'controls', vesselId: 'bravo', controls: controls(), sasHold: null }));
      op = server.step().ops.find((o) => o.body.op === 'rebase') ?? null;
      replica.step();
    }
    expect(op).not.toBeNull();
    // One tick late: by the stamp, and by the operation's own epoch when it is given without its stamp.
    replica.step();
    const before = replica.hash();
    const late = (fn: () => unknown): IslandOpError => {
      try {
        fn();
      } catch (e) {
        if (e instanceof IslandOpError) return e;
        throw e;
      }
      throw new Error('accepted');
    };
    expect(late(() => replica.applyReported(op!)).info).toMatchObject({ problem: 'tick', tick: op!.tick });
    expect(late(() => replica.applyOp(op!.body)).info).toMatchObject({ problem: 'tick', tick: op!.tick });
    expect(replica.hash()).toBe(before);
    // The server itself holds that orbit: its own operation given back to it moves nothing, at any tick.
    server.step();
    const held = server.hash();
    expect(checksumsAgree(server.applyOp(op!.body), op!.checksum)).toBe(true);
    expect(server.hash()).toBe(held);
    // The wire's body is the island's own (protocol 4): a rebase carries its epoch, which is the
    // message's stamp, and one whose message is stamped otherwise is refused at the island's door too.
    expect(opOfWire(op!.body, op!.tick)).toBe(op!.body);
    expect(late(() => opOfWire(op!.body, op!.tick + 1)).info).toMatchObject({ problem: 'tick', tick: op!.tick + 1 });
  });
});

describe('N2, N3: operations by vessel, at their tick', () => {
  let s: Setup;
  beforeAll(async () => {
    s = setup(await loadLibrary());
  });

  /** The capsule (`stages` 7) or the stack of 42 parts (4) thrown at the atmosphere too steep and too fast; the replica has NOT been told to record. */
  const entry = (stages: number, seed: number): { server: Island; replica: Island } => {
    const rng = new Prng(seed);
    const server = islandAt(s, 'earth', 'authoritative');
    server.recordOps = true;
    server.add(orbiter(s.defs, 'alpha', stages, EARTH_MU, 6_371_000 + 35_000 + 25_000 * rng.next(), v3.zero(), { x: -2500 - 3500 * rng.next(), y: -4000 * rng.next(), z: 0 }), { pilot: PILOT, attended: true });
    const replica = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
    expect(replica.recordOps).toBe(false);
    return { server, replica };
  };

  it('40 seeded entries, 20 capsules and 20 stacks of 42 parts, with stage commands at seeded ticks, and a capsule that stages as a stack beside it loses a piece: the replica has the server\'s hash at every control tick, through steps in which a destroy removes a whole member before another member\'s own split', () => {
    let holds = 0;
    let ownCopies = 0;
    let shifted = 0;
    let wholeMember = 0;
    let followed = 0;
    let stateOnly = 0;
    const failures: string[] = [];
    const scenes: { stages: number; seed: number; options: BreakupOptions }[] = [7, 4].flatMap((stages) => Array.from({ length: 20 }, (_, i) => ({ stages, seed: i + 1, options: { pilot: true } })));
    // The rare case of the finding, built: the two islands count their members differently when they report the same split.
    scenes.push({ stages: 7, seed: 3, options: { pilot: true, beside: 6, stageAt: stagingOnALoss(s, 7, 3, 6) } });
    for (const { stages, seed, options } of scenes) {
      const { island: server, inputs } = startBreakup(s, stages, seed, 1, options);
      const replica = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
      expect(replica.recordOps).toBe(false);
      // Every second seed with the state-only form of a contact's outcome (`Island.compactOutcomes`): the replica
      // holds the server's state by the same measure whichever form it was sent.
      server.compactOutcomes = seed % 2 === 0;
      const pending: AppliedOp[] = [];
      let bad: string | null = null;
      for (let k = 0; k < 900 && server.members.length > 0 && bad === null; k++) {
        for (const given of inputs) if (given.atTick === server.tick) for (const i of [server, replica]) i.applyInput(given.input);
        try {
          const both = stepBoth(server, replica, pending);
          let gone = false;
          for (const op of both.server.ops) {
            expect(op.tick).toBe(server.tick);
            if (op.body.op === 'outcome' && isStateOutcome(op.body.member)) stateOnly++;
            if (op.body.op === 'destroy' && op.checksum === null) {
              wholeMember++;
              gone = true;
            }
            const mine = both.own.ops.find((x) => sameOperation(x, op));
            if (!mine) continue;
            ownCopies++;
            if (mine.body.op === 'split' && op.body.op === 'split' && mine.body.slot !== op.body.slot && gone) shifted++;
          }
        } catch (e) {
          bad = `stages ${stages} seed ${seed} step ${k}: ${e instanceof Error ? e.message : String(e)}`;
        }
        // (ONE HASH at every control tick but for pieces of a break-up that lie against each other: a member the
        // server follows through a contact is told whole when it has left the reconciliation tolerances, and is
        // within them meanwhile: `replicaAgrees`, the law of a contact's outcomes.)
        if (bad === null && server.tick % 4 === 0) {
          if (replica.hash() !== server.hash()) followed++;
          const wrong = replicaAgrees(server, replica);
          if (wrong !== null) bad = `stages ${stages} seed ${seed} step ${k}: ${wrong}`;
        }
      }
      if (bad === null) holds++;
      else failures.push(bad);
    }
    expect(failures).toEqual([]);
    expect(holds).toBe(scenes.length);
    // The runs hold what the finding is about: the replica's own splits, whole members destroyed, and both in one step.
    expect(ownCopies).toBeGreaterThan(20);
    expect(wholeMember).toBeGreaterThan(20);
    expect(shifted).toBeGreaterThan(0);
    console.log(`40 seeded entries: ${followed} control ticks at which the hashes differ by members in contact that are within the tolerances (the rest: one hash); ${stateOnly} state-only outcomes in the 20 runs that write them`);
  }, 600_000);

  it('an outcome held back for seconds, across two splits, is refused with its tick and changes nothing; on the replica rolled back to that tick it holds', () => {
    // The stack falls into the air and breaks up; no inputs. (How soon it breaks again hangs on where it breaks first.)
    const seconds = (seed: number): boolean => {
      const { server } = entry(4, seed);
      let first: number | null = null;
      let splits = 0;
      for (let k = 0; k < 900 && server.members.length > 0; k++) {
        for (const op of server.step().ops) {
          if (op.body.op === 'outcome' && op.vesselId === 'alpha') first ??= op.tick;
          else if (first !== null && op.body.op === 'split' && ++splits === 2) return op.tick - first > 240;
        }
      }
      return false;
    };
    const slow = Array.from({ length: 48 }, (_, i) => i + 1).find(seconds);
    if (slow === undefined) throw new Error('in none of 48 entries is an outcome followed by two splits over seconds');
    const { server, replica } = entry(4, slow);
    const pending: AppliedOp[] = [];
    let held: AppliedOp | null = null;
    /** The replica as it stood when the held operation was due: after its own step, before the operations of that stamp. */
    let rollback: Uint8Array | null = null;
    let earlier: AppliedOp[] = [];
    let splitsAfter = 0;
    let done = false;
    for (let k = 0; k < 900 && server.members.length > 0 && !done; k++) {
      for (const op of server.step().ops) pending.push(op);
      replica.step();
      const at = replica.encode();
      const stamped: AppliedOp[] = [];
      while (pending.length > 0 && pending[0]!.tick <= replica.tick) stamped.push(pending.shift()!);
      for (const op of stamped) {
        if (op.body.op === 'outcome' && op.vesselId === 'alpha') {
          // The first is held back; the later ones of that member are dropped, as a sender short of budget may.
          if (held === null) {
            held = op;
            rollback = at;
            earlier = stamped.slice(0, stamped.indexOf(op));
          }
          continue;
        }
        replica.applyReported(op);
        if (held !== null && op.body.op === 'split') splitsAfter++;
      }
      if (held === null || splitsAfter < 2) continue;
      done = true;
      expect(replica.tick - held.tick).toBeGreaterThan(240);
      const parts = replica.member('alpha')!.vessel.parts.length;
      const before = replica.hash();
      const refused = (fn: () => unknown): IslandOpError => {
        try {
          fn();
        } catch (e) {
          if (e instanceof IslandOpError) return e;
          throw e;
        }
        throw new Error('the late outcome was accepted');
      };
      // By its stamp, and (given without one) by the tick its member blob is of: the tick to roll back to.
      expect(refused(() => replica.applyReported(held!)).info).toMatchObject({ problem: 'tick', tick: held.tick });
      expect(refused(() => replica.applyOp(held!.body)).info).toMatchObject({ problem: 'tick', tick: held.tick });
      expect(replica.member('alpha')!.vessel.parts.length).toBe(parts);
      expect(replica.hash()).toBe(before);
      // What a client does with it: back to the tick of the stamp, the operations of that stamp in order, and on.
      const back = decodeIsland(s.deps, rollback!, { mode: 'predict' });
      expect(back.tick).toBe(held.tick);
      for (const op of earlier) back.applyReported(op);
      expect(checksumsAgree(back.applyReported(held), held.checksum)).toBe(true);
    }
    expect(done).toBe(true);
  }, 120_000);

  it('a replica restored from its bytes (a client that rolled back) knows the server\'s copy of its own split by the vessels it made', () => {
    // A stack with stage commands: the replica's own step makes timed separations.
    let checked = 0;
    for (const seed of [16, 5, 9]) {
      const { server, replica: first } = entry(4, seed);
      let replica = first;
      const rng = new Prng(seed * 7919);
      const one = 5 + Math.floor(60 * rng.next());
      const two = one + 5 + Math.floor(60 * rng.next());
      const pending: AppliedOp[] = [];
      for (let k = 0; k < 400 && server.members.length > 0; k++) {
        if (k === one || k === two) for (const i of [server, replica]) i.applyInput({ ...input(i.tick, { kind: 'command', vesselId: 'alpha', command: { kind: 'stage' } }), seq: k });
        for (const op of server.step().ops) pending.push(op);
        const own = replica.step();
        if (own.ops.some((o) => o.body.op === 'split')) {
          // Rolled back to this very tick: the island no longer remembers the step that brought it here.
          replica = decodeIsland(s.deps, replica.encode(), { mode: 'predict' });
          checked++;
        }
        applyStamped(replica, pending);
        if (server.tick % 4 === 0) expect(replica.replicatedHash(), `seed ${seed}, step ${k}`).toBe(server.replicatedHash());
      }
    }
    expect(checked).toBeGreaterThan(2);
  }, 120_000);
});

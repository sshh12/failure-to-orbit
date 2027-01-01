/**
 * Threshold outcomes as operations (lead decision of the fix round, finding 7). A
 * predicting replica never produces a threshold outcome: it holds the part at its limit. The authoritative
 * island journals each outcome as an operation (`destroy` and `split` for what leaves or parts, `outcome`
 * for what a member is afterwards), and a replica that applies the operations stamped k when it stands at k
 * (the rule of hand-off 1.4: `stepBoth` of ./helpers.ts) IS the authoritative island again, to the bit, at
 * every control tick. And the pose-only correction: one member's position, velocity, attitude and rates at a
 * tick, inside stated bounds. (About the star, and with stacks whose slots shift inside a step: replica.test.ts.)
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { Prng } from '@/core/math/hash';
import { v3 } from '@/core/math/vec3';
import { decodeIsland, IslandOpError, isStateOutcome, POSE_CORRECTION_MAX_DISTANCE, type AppliedOp, type Island } from '@/sim/island';
import { controls, input, islandAt, loadLibrary, orbiter, PILOT, replicaAgrees, setup, stepBoth, type Setup } from './helpers';

const EARTH_MU = 3.986004418e14;
const EARTH_SPIN = 7.2921e-5;

describe('threshold outcomes and pose corrections as operations', () => {
  let s: Setup;
  beforeAll(async () => {
    s = setup(await loadLibrary());
  });

  it('a replica that applies the server\'s operations by the rule has the server\'s hash at every control tick, through heat, loads, canopies, touchdowns and sleep; a member has at most one outcome operation per control tick', () => {
    let withOutcome = 0;
    let folded = 0;
    /** Control ticks at which the replica had the server's hash of all that both keep, and at which it was the server by the outcome law alone. */
    let same = 0;
    let within = 0;
    /** Runs that ended with a member said lost and told whole: one held on the body, one in free flight. */
    let heldLost = 0;
    let freeLost = 0;
    const kinds = new Set<string>();
    for (let seed = 1; seed <= 41; seed++) {
      // The capsule thrown at the atmosphere too steep and too fast, its chutes commanded out at seeded ticks (the
      // scenario of the predict-mode test in island.test.ts).
      const rng = new Prng(seed);
      const server = islandAt(s, 'earth', 'authoritative');
      server.recordOps = true;
      const height = 35_000 + 25_000 * rng.next();
      const thrown = { x: -2500 - 3500 * rng.next(), y: -4000 * rng.next(), z: 0 };
      // The last one falls on the ground instead: parts, the crew and the touchdown in one control tick.
      const radius = 6_371_000 + (seed <= 40 ? height : 30);
      const dv = seed <= 40 ? thrown : { x: -60, y: EARTH_SPIN * radius - Math.sqrt(EARTH_MU / radius), z: 0 };
      server.add(orbiter(s.defs, 'alpha', 7, EARTH_MU, radius, v3.zero(), dv), { pilot: PILOT, attended: true });
      const first = 5 + Math.floor(60 * rng.next());
      const second = first + 5 + Math.floor(60 * rng.next());
      const pitch = controls({ pitch: 2 * rng.next() - 1 });
      // (A predicting island journals its own splits without being told to.)
      const replica: Island = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
      for (const i of [server, replica]) i.applyInput(input(i.tick, { kind: 'controls', vesselId: 'alpha', controls: pitch, sasHold: null }));
      const pending: AppliedOp[] = [];
      let outcomes = 0;
      for (let k = 0; k < 900 && server.members.length > 0; k++) {
        if (k === first || k === second) for (const i of [server, replica]) i.applyInput({ ...input(i.tick, { kind: 'command', vesselId: 'alpha', command: { kind: 'stage' } }), seq: k });
        const fromServer = stepBoth(server, replica, pending).server;
        // The bound of the journal: outcome operations only with the step that ends a control tick, one per member (the
        // outcomes of the steps since the last are folded into it), each for a member that is there, by its id - BUT FOR A
        // THRESHOLD TOLD AT ITS TICK (request contact-docking-23 C; the sleep and the wake since contact-docking-21): the
        // member whose step decided a canopy failed, a crew lost, a splashdown, a sleep or a wake is written at the end of
        // that step, whatever its tick (this scene's canopies, flown outside their envelope), with every kind it had since.
        const written = fromServer.ops.filter((o) => o.body.op === 'outcome');
        if (written.length > 0) {
          const atItsTick = written.every((o) => o.body.op === 'outcome' && o.body.outcomes.some((x) => x === 'chuteFailed' || x === 'crewLost' || x === 'splashed' || x === 'asleep' || x === 'awake'));
          if (!atItsTick) expect(server.tick % 4, `seed ${seed}, tick +${k}`).toBe(0);
          const ids = written.map((o) => o.vesselId);
          expect(new Set(ids).size).toBe(ids.length);
          for (const o of written) {
            expect(o.tick).toBe(server.tick);
            expect(server.member(o.vesselId)).not.toBeNull();
            if (o.body.op === 'outcome') expect(server.members[o.body.slot]!.vessel.id).toBe(o.vesselId);
          }
          if (written.some((o) => o.body.op === 'outcome' && o.body.outcomes.length > 1)) folded++;
        }
        for (const op of written) {
          outcomes++;
          if (op.body.op === 'outcome') for (const o of op.body.outcomes) kinds.add(o);
        }
        // THE SERVER'S HASH, or the law of a contact's outcomes: a piece the capsule shed that still touches it is DEBRIS
        // IN A CONTACT, held within the debris tolerances and not told at every control tick (contact-docking, the
        // grinding pair); every other member, the capsule among them, is the server's to the bit (`replicaAgrees`).
        if (server.tick % 4 === 0) {
          if (replica.replicatedHash() === server.replicatedHash()) same++;
          else {
            const wrong = replicaAgrees(server, replica);
            if (wrong !== null) throw new Error(`seed ${seed}, tick +${k}: the replica is not the server after its operations [${fromServer.ops.map((o) => o.body.op).join(', ')}]: ${wrong}`);
            within++;
          }
          // (No hash holds it: whether a client may show what is about to break hangs on it.)
          if (server.members.every((m) => server.contactTolerance(m.vessel.id) === null))
            for (const m of server.members) expect(replica.member(m.vessel.id)?.thresholdWatch, `seed ${seed}, tick +${k}: "${m.vessel.id}" near a limit`).toBe(m.thresholdWatch);
        }
      }
      // (And at one hash again when the run ends, of all that both sides keep.)
      if (server.members.length > 0) expect(replica.replicatedHash(), `seed ${seed}, at the end`).toBe(server.replicatedHash());
      // A MEMBER THAT A SENDER SAYS LOST WHEN NOTHING IS DUE OF IT (`Island.outcomeLost`: its last word did not arrive;
      // the island follows no member here): it is due a whole outcome at once, and has it by the next control tick -
      // a member held on the body too, where the run ends with one (held members are told nothing for a contact).
      if (server.members.length > 0) {
        const m = server.members.find((x) => x.vessel.hold !== null) ?? server.members[0]!;
        const id = m.vessel.id;
        const hold = m.vessel.hold;
        // (A session that was sent the island whole holds it to the bit: of that, `replicaLost`, nothing is due.)
        server.replicaLost(id);
        expect(server.outcomePending(id), `seed ${seed}`).toBe(false);
        server.outcomeLost(id);
        expect(server.outcomePending(id), `seed ${seed}`).toBe(true);
        const written: AppliedOp[] = [];
        do for (const op of stepBoth(server, replica, pending).server.ops) written.push(op);
        while (server.tick % 4 !== 0);
        expect(written.some((o) => o.vesselId === id && o.body.op === 'outcome' && !isStateOutcome(o.body.member)), `seed ${seed}: "${id}" (${hold ?? 'free'}) told whole`).toBe(true);
        expect(replica.replicatedHash(), `seed ${seed}, after the lost word`).toBe(server.replicatedHash());
        if (hold !== null) heldLost++;
        else freeLost++;
      }
      expect(replica.members.length, `seed ${seed}`).toBe(server.members.length);
      if (outcomes > 0) withOutcome++;
    }
    // Outcomes in (nearly) every run, of several kinds.
    expect(withOutcome).toBeGreaterThan(30);
    expect(kinds.size).toBeGreaterThanOrEqual(3);
    expect(folded).toBeGreaterThan(0);
    // One hash at all but a handful of control ticks (a shed piece that scrapes the capsule on its way off).
    console.log(`threshold outcomes, 41 runs: the replica at the server's hash at ${same} control ticks, the server by the law of a contact's outcomes at ${within} more`);
    expect(within).toBeLessThan(same / 50);
    console.log(`threshold outcomes, 41 runs: a member said lost at the end of a run and told whole by the next control tick: ${freeLost} in free flight, ${heldLost} held on the body`);
    expect(freeLost + heldLost).toBeGreaterThan(30);
  }, 300_000);

  it('a pose-only correction sets one member\'s position, velocity, attitude and rates; beyond its bounds it is refused', () => {
    const leo = 6_371_000 + 300_000;
    const server = islandAt(s, 'earth');
    server.add(orbiter(s.defs, 'alpha', 7, EARTH_MU, leo), { pilot: PILOT, attended: true });
    server.add(orbiter(s.defs, 'bravo', 7, EARTH_MU, leo, { x: 0, y: 60, z: 0 }));
    // alpha is pushing with its thrusters: an integrated member (one on a conic has its position from the conic).
    server.applyInput(input(server.tick, { kind: 'command', vesselId: 'alpha', command: { kind: 'rcs', on: true } }));
    server.applyInput(input(server.tick, { kind: 'controls', vesselId: 'alpha', controls: controls({ pitch: 0.3, translate: { x: 0, y: 1, z: 0 } }), sasHold: null }));
    for (let k = 0; k < 240; k++) server.step();
    expect(server.member('alpha')!.mode).toBe('integrated');
    const replica = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
    // The replica has drifted: 3 m and 2 cm/s off, turned a little.
    const m = replica.member('alpha')!.vessel;
    const drifted = { op: 'pose' as const, slot: replica.member('alpha')!.slot, r: v3.add(m.r, { x: 3, y: 0, z: 0 }), v: v3.add(m.v, { x: 0, y: 0.02, z: 0 }), q: { ...m.q }, w: v3.add(m.w, { x: 0.01, y: 0, z: 0 }) };
    replica.applyOp(drifted);
    expect(replica.hash()).not.toBe(server.hash());
    // The server's pose of that member at this tick puts it right, to the bit.
    const truth = server.member('alpha')!.vessel;
    const checksum = replica.applyOp({ op: 'pose', slot: server.member('alpha')!.slot, r: { ...truth.r }, v: { ...truth.v }, q: { ...truth.q }, w: { ...truth.w } });
    expect(checksum).toEqual(server.checksumOf('alpha'));
    expect(replica.hash()).toBe(server.hash());
    for (let k = 0; k < 120; k++) {
      server.step();
      replica.step();
    }
    expect(replica.hash()).toBe(server.hash());
    // Farther than the bound is no correction: the whole vessel is sent then (`replace`).
    const far = { op: 'pose' as const, slot: 0, r: v3.add(server.member('alpha')!.vessel.r, { x: POSE_CORRECTION_MAX_DISTANCE + 1, y: 0, z: 0 }), v: { ...truth.v }, q: { ...truth.q }, w: { ...truth.w } };
    expect(() => replica.applyOp(far)).toThrow(IslandOpError);
    expect(() => replica.applyOp({ ...far, r: { x: Number.NaN, y: 0, z: 0 } })).toThrow(IslandOpError);
  });
});

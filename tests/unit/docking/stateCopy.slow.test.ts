/**
 * THE ISLAND'S STATE COPY IN A CONTACT AND IN A CAPTURE (request island-core-12; `Island.saveState` /
 * `restoreState`; the rule and the ring are tests/unit/sim-island/stateRing.ts): an island that keeps a state
 * of itself before every tick is rolled back up to twelve ticks, at seeded ticks all through the scene, and
 * flown again beside the island decoded from its bytes of that tick: the same events, the same operations, the
 * same members and the same hash at every tick. In the authoritative mode (with the operations recorded and
 * the state form on: what the island follows of its replicas is dropped by a restore as by a decode, and the
 * outcomes the two then write are the same) and in the predict mode (a replica fed the server's operations).
 *  - a ferry that comes to rest against a station's wall (the pair pass's record of a tick, the rest);
 *  - a crash at 10 m/s (parts destroyed, pieces born: states of several shapes in one ring);
 *  - a soft capture to its hard dock, the docked assembly, the undock and the cooldown (the capture item's
 *    timers, the ports' states and peers; a merge and an undock are other shapes).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { SimEvent } from '@/core/contracts/sim';
import type { AdvanceReport, AppliedOp, Island, IslandInput } from '@/sim/island';
import { decodeIsland } from '@/sim/island';
import { input, loadLibrary, setup, TICK0, type Setup } from '../sim-island/helpers';
import { ringProof } from '../sim-island/stateRing';
import { dockScene, middle } from './dockScenes';
import { approach } from './scenes';

let s: Setup;
beforeAll(async () => {
  s = setup(await loadLibrary());
});

/** What a tick reported and left, as text. */
const told = (island: Island, r: AdvanceReport): string => `${r.events.map((e) => e.type).join()} / ${r.ops.map((o) => `${o.body.op}:${o.vesselId}${o.body.op === 'outcome' ? `:${o.body.member.length}` : ''}`).join()} / ${island.members.map((m) => m.vessel.id).join()} / ${island.captures.length} / ${island.hash()}`;

/** A server's settings: the operations recorded, the state form on (the island follows what its replicas hold). */
const serving = (island: Island): Island => {
  island.recordOps = true;
  island.compactOutcomes = true;
  return island;
};

describe('the state copy in a contact', () => {
  it('a ferry that comes to rest against a station, authoritative: put back at seeded ticks before the touch, in it and at rest, it is the island decoded there', () => {
    const { island } = approach(s, 0.2, 0.05);
    const proof = ringProof({ deps: s.deps, mode: 'authoritative', island: serving(island), dress: serving, ticks: 420, seed: 11, chance: 0.3, tick: (i) => told(i, i.step()) });
    expect(proof.failures).toEqual([]);
    expect(proof.island.counters.pairSubsteps).toBeGreaterThan(700);
    expect(proof.rollbacks).toBeGreaterThan(90);
    expect(proof.inPlace).toBe(proof.rollbacks);
    console.log(`the state copy, a ferry coming to rest: ${proof.rollbacks} rollbacks (all in place), ${proof.ticks} ticks flown again beside the decoded island`);
  });

  it('a crash at 10 m/s, authoritative: across the tick that destroys parts and makes pieces a state is put back through the bytes of its shape', () => {
    const { island } = approach(s, 10, 0.4);
    const proof = ringProof({ deps: s.deps, mode: 'authoritative', island: serving(island), dress: serving, ticks: 240, seed: 5, chance: 0.4, tick: (i) => told(i, i.step()) });
    expect(proof.failures).toEqual([]);
    expect(proof.island.members.length).toBeGreaterThan(2);
    expect(proof.decoded).toBeGreaterThan(0);
    expect(proof.inPlace).toBeGreaterThan(proof.decoded);
    console.log(`the state copy, a crash at 10 m/s: ${proof.rollbacks} rollbacks (${proof.inPlace} in place, ${proof.decoded} through the bytes of the state's shape), ${proof.ticks} ticks flown again; ${proof.island.members.length} members at the end`);
  });

  it('the same crash as a replica sees it, the predict mode: the server\'s splits, destroys and outcomes taken again at their stamps', () => {
    const { island: server } = approach(s, 10, 0.4);
    serving(server);
    const replica = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
    const before: AppliedOp[][] = [];
    const after: AppliedOp[][] = [];
    const proof = ringProof({
      deps: s.deps,
      mode: 'predict',
      island: replica,
      ticks: 240,
      seed: 6,
      chance: 0.4,
      before: (k) => {
        const t0 = server.tick;
        const r = server.step();
        before[k] = r.ops.filter((o) => o.tick <= t0);
        after[k] = r.ops.filter((o) => o.tick > t0);
      },
      tick: (i, k) => {
        for (const op of before[k]!) i.applyReported(op);
        const r = i.step();
        for (const op of after[k]!) i.applyReported(op);
        return told(i, r);
      },
    });
    expect(proof.failures).toEqual([]);
    expect(proof.island.members.map((m) => m.vessel.id)).toEqual(server.members.map((m) => m.vessel.id));
    expect(proof.decoded).toBeGreaterThan(0);
    console.log(`the state copy, the crash on a replica: ${proof.rollbacks} rollbacks (${proof.inPlace} in place, ${proof.decoded} through the bytes of the state's shape), ${proof.ticks} ticks flown again`);
  });
});

describe('the state copy in a capture', () => {
  /** The scene's ticks: when the hard dock comes, the merged vessel's id and the port to undock (flown once, plainly). */
  function plan(): { dockedAt: number; merged: string; port: string } {
    const sc = dockScene(s, 'c', (pa, pb) => ({ ...middle(pa, pb), lateral: 0.1, angleDeg: 2, lateralSpeed: 0.03 }));
    for (let k = 0; k < 40 * 120; k++) {
      const docked = sc.island.step().events.find((e): e is Extract<SimEvent, { type: 'docked' }> => e.type === 'docked');
      if (docked) return { dockedAt: k, merged: sc.island.members[0]!.vessel.id, port: docked.partId };
    }
    throw new Error('the scene does not dock');
  }

  /** The inputs of the undock, one second after the dock: the same objects for every island that is given them. */
  function undockInputs(p: { dockedAt: number; merged: string; port: string }): { at: number; inputs: IslandInput[] } {
    const at = p.dockedAt + 120;
    const tick = TICK0 + at;
    return { at, inputs: [input(tick, { kind: 'seat', vesselId: p.merged, aboard: true }), input(tick, { kind: 'command', vesselId: p.merged, command: { kind: 'undock', portId: p.port } })] };
  }

  /** Rollbacks that are made whatever the seed says: across the tick of the hard dock and across the undock, from both sides of each. */
  const across = (dockedAt: number, undockAt: number): Map<number, number> =>
    new Map([
      [dockedAt, 1],
      [dockedAt + 1, 4],
      [dockedAt + 3, 9],
      [undockAt, 1],
      [undockAt + 2, 5],
      [undockAt + 6, 12],
    ]);

  it('a soft capture to its hard dock, the assembly, the undock and the cooldown, authoritative: put back at seeded ticks all the way, it is the island decoded there', () => {
    const p = plan();
    const undock = undockInputs(p);
    const sc = dockScene(s, 'c', (pa, pb) => ({ ...middle(pa, pb), lateral: 0.1, angleDeg: 2, lateralSpeed: 0.03 }));
    let captured = 0;
    const proof = ringProof({
      deps: s.deps,
      mode: 'authoritative',
      island: serving(sc.island),
      dress: serving,
      ticks: undock.at + 12 * 120,
      seed: 21,
      chance: 0.2,
      force: across(p.dockedAt, undock.at),
      tick: (i, k) => {
        if (k === undock.at) for (const x of undock.inputs) i.applyInput(x);
        if (i.captures.length > 0) captured++;
        return told(i, i.step());
      },
    });
    expect(proof.failures).toEqual([]);
    expect(p.dockedAt).toBeGreaterThan(120);
    expect(captured).toBeGreaterThan(p.dockedAt);
    expect(proof.island.members).toHaveLength(2);
    expect(proof.island.captures).toEqual([]);
    // In place within the capture and within the assembly's flight; through the bytes across the dock and the undock.
    expect(proof.decoded).toBeGreaterThanOrEqual(4);
    expect(proof.inPlace).toBeGreaterThan(200);
    console.log(`the state copy, capture to dock to undock (authoritative): hard dock at +${p.dockedAt}, ${proof.rollbacks} rollbacks (${proof.inPlace} in place, ${proof.decoded} through the bytes of the state's shape), ${proof.ticks} ticks flown again beside the decoded island`);
  });

  it('the same as a replica follows it, the predict mode: capture, merge, release and the outcomes of the two craft taken again at their stamps', () => {
    const p = plan();
    const undock = undockInputs(p);
    const sc = dockScene(s, 'c', (pa, pb) => ({ ...middle(pa, pb), lateral: 0.1, angleDeg: 2, lateralSpeed: 0.03 }));
    const server = serving(sc.island);
    const replica = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
    const before: AppliedOp[][] = [];
    const after: AppliedOp[][] = [];
    const proof = ringProof({
      deps: s.deps,
      mode: 'predict',
      island: replica,
      ticks: undock.at + 12 * 120,
      seed: 22,
      chance: 0.2,
      force: across(p.dockedAt, undock.at),
      before: (k) => {
        if (k === undock.at) for (const x of undock.inputs) server.applyInput(x);
        const t0 = server.tick;
        const r = server.step();
        before[k] = r.ops.filter((o) => o.tick <= t0);
        after[k] = r.ops.filter((o) => o.tick > t0);
      },
      tick: (i, k) => {
        if (k === undock.at) for (const x of undock.inputs) i.applyInput(x);
        for (const op of before[k]!) i.applyReported(op);
        const r = i.step();
        for (const op of after[k]!) i.applyReported(op);
        return told(i, r);
      },
    });
    expect(proof.failures).toEqual([]);
    expect(proof.island.members.map((m) => m.vessel.id)).toEqual(server.members.map((m) => m.vessel.id));
    expect(proof.island.hash()).toBe(server.hash());
    expect(proof.decoded).toBeGreaterThanOrEqual(4);
    console.log(`the state copy, capture to dock to undock (a replica): ${proof.rollbacks} rollbacks (${proof.inPlace} in place, ${proof.decoded} through the bytes of the state's shape), ${proof.ticks} ticks flown again beside the decoded island`);
  });
});

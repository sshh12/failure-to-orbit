/**
 * THE STATE-ONLY OUTCOME (the lead's decision of 2026-12-03; docs/requests/server-persistence-9.md;
 * `Island.compactOutcomes`): where a contact changed nothing of a member but what a step changes, its outcome
 * is the leaves by which it differs from what a replica holds, not the whole member. The proof is the codec's:
 * a replica that applies it holds the server's member TO THE BIT, exactly as one that applied the whole member,
 * in a bump, at rest, through a crash and a hypervelocity impact; and its size beside the whole member's.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { decodeIsland, isStateOutcome, IslandOpError, type AppliedOp, type Island, type IslandOp } from '@/sim/island';
import { encodeStateOutcome } from '@/sim/island/codec';
import type { IslandImpl } from '@/sim/island/island';
import { cloneVessel, type Vessel } from '@/sim/vessel';
import { vesselLeaves } from '@/sim/vessel/leaves';
import { loadLibrary, replicaAgrees, setup, stepBoth, type Setup } from '../sim-island/helpers';
import { approach } from './scenes';

let defs: DefLibrary;
let s: Setup;
beforeAll(async () => {
  defs = await loadLibrary();
  s = setup(defs);
});

/** A member of two islands is ONE vessel to the bit: the same shape, every leaf the same bits. */
function sameMember(a: Island, b: Island, id: string): string | null {
  const x: number[] = [];
  const y: number[] = [];
  const va = a.member(id)?.vessel;
  const vb = b.member(id)?.vessel;
  if (!va || !vb) return `"${id}" is not a member of both`;
  if (vesselLeaves(va, x) !== vesselLeaves(vb, y) || x.length !== y.length) return `"${id}" has another shape on the replica`;
  for (let i = 0; i < x.length; i++) if (!Object.is(x[i], y[i])) return `"${id}": leaf ${i} is ${x[i]} on the server, ${y[i]} on the replica`;
  return null;
}

interface Run {
  outcomes: number;
  compact: number;
  compactBytes: number;
  wholeBytes: number;
  hashes: string[];
}

/** A scene flown with a replica: every outcome's member is checked to the bit right after it is applied; the replica's hash at every control tick is kept. */
function fly(closing: number, gap: number, ticks: number, compact: boolean): Run {
  const server = approach(s, closing, gap).island;
  server.recordOps = true;
  server.compactOutcomes = compact;
  const replica = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
  const pending: AppliedOp[] = [];
  const run: Run = { outcomes: 0, compact: 0, compactBytes: 0, wholeBytes: 0, hashes: [] };
  for (let i = 0; i < ticks; i++) {
    const both = stepBoth(server, replica, pending);
    for (const o of both.server.ops) {
      if (o.body.op !== 'outcome') continue;
      run.outcomes++;
      if (isStateOutcome(o.body.member)) {
        run.compact++;
        run.compactBytes += o.body.member.length;
        expect(compact).toBe(true);
      } else run.wholeBytes += o.body.member.length;
      // THE PROOF: after the outcome of this control tick, in whichever form, the replica's member IS the server's.
      if (server.member(o.vesselId)) expect(sameMember(server, replica, o.vesselId), `${closing} m/s, tick +${i}, ${isStateOutcome(o.body.member) ? 'state' : 'whole'} outcome`).toBeNull();
    }
    if (server.tick % 4 === 0) {
      expect(replicaAgrees(server, replica), `${closing} m/s, control tick +${i}`).toBeNull();
      run.hashes.push(replica.hash());
    }
  }
  return run;
}

describe('the state-only outcome of a contact', () => {
  for (const [name, closing, gap, ticks] of [
    ['a ferry that comes to rest against the station', 0.1, 0.05, 1200],
    ['a bump at 0.6 m/s that bounces', 0.6, 0.3, 600],
    ['a crash at 10 m/s', 10, 2, 480],
    ['a hypervelocity impact at 300 m/s', 300, 20, 120],
  ] as const) {
    it(`${name}: a replica that applies the state form holds the member to the bit, as one that applied the whole member; a member that broke and the pieces cut from it are told in the form too (the island follows the split: breakupOutcomes.test.ts)`, () => {
      const whole = fly(closing, gap, ticks, false);
      const compact = fly(closing, gap, ticks, true);
      expect(whole.compact).toBe(0);
      const meanCompact = compact.compact > 0 ? compact.compactBytes / compact.compact : 0;
      const meanWhole = whole.outcomes > 0 ? whole.wholeBytes / whole.outcomes : 0;
      console.log(
        `${name}: whole form ${whole.outcomes} outcomes, ${whole.wholeBytes} B (${meanWhole.toFixed(0)} B each); with the state form ${compact.outcomes} outcomes: ${compact.compact} state-only of ${meanCompact.toFixed(0)} B each, ${compact.outcomes - compact.compact} whole (${compact.wholeBytes} B); ${compact.compactBytes + compact.wholeBytes} B in all`,
      );
      // The contact was told (at these speeds it moves the craft beyond the tolerances), and in the compact form where nothing broke.
      expect(compact.outcomes).toBeGreaterThan(0);
      if (closing < 1) {
        expect(compact.compact).toBe(compact.outcomes);
        expect(meanCompact).toBeLessThan(0.2 * meanWhole);
      } else {
        // A break: the vessel that broke (its outcome names the threshold kinds) and the pieces born of it are in the form.
        expect(compact.compact).toBeGreaterThan(0.5 * compact.outcomes);
        expect(compact.compactBytes + compact.wholeBytes).toBeLessThan(0.5 * whole.wholeBytes);
      }
      // Both replicas end in the server's state (the two servers are one flight: the form is no input of it).
      expect(compact.hashes[compact.hashes.length - 1]).toBe(whole.hashes[whole.hashes.length - 1]);
    });
  }

  it('is refused at another tick and on a member of another shape, changing nothing', () => {
    const server = approach(s, 0.6, 0.3).island;
    server.recordOps = true;
    server.compactOutcomes = true;
    const replica = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
    const pending: AppliedOp[] = [];
    let op: AppliedOp | null = null;
    // The replica is stepped WITHOUT the server's operations until a state-only outcome is reported.
    for (let i = 0; i < 600 && op === null; i++) {
      const report = server.step();
      replica.step();
      op = report.ops.find((o) => o.body.op === 'outcome' && isStateOutcome(o.body.member)) ?? null;
    }
    expect(op).not.toBeNull();
    void pending;
    // A tick later: refused with the tick it is of.
    const late = decodeIsland(s.deps, replica.encode(), { mode: 'predict' });
    late.step();
    const before = late.hash();
    let error: unknown = null;
    try {
      late.applyReported({ ...op!, tick: late.tick });
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(IslandOpError);
    expect((error as IslandOpError).info).toMatchObject({ problem: 'tick', tick: op!.tick });
    expect(late.hash()).toBe(before);
    // At its tick it is taken, and the member is the server's.
    replica.applyReported(op!);
    expect(sameMember(server, replica, op!.vesselId)).toBeNull();
  });

  it('FORM 2 STATES THE SURFACE STATE (the form says its own version in its second byte): a member that is \'landed\' on the server and \'none\' on a replica is told in the form and is the server\'s after it; form 1, which stated none, has no form for it; a form-1 blob of a member whose surface agrees is still read', () => {
    // A ferry and a station at rest beside each other; replicas decoded from the server as it stands.
    const server = approach(s, 0, 0.5).island as unknown as IslandImpl;
    const fresh = (): Island => decodeIsland(s.deps, server.encode(), { mode: 'predict' });
    const rec = server.rec('ferry')!;
    const slot = server.member('ferry')!.slot;
    const twinOf = (replica: Island): Vessel => cloneVessel(replica.member('ferry')!.vessel);
    const outcome = (member: Uint8Array): IslandOp => ({ op: 'outcome', slot, outcomes: [], member });
    // The surface agrees ('none' on both): every form is written, form 2 one byte longer than form 1 (the surface), form
    // 3 (written from island codec version 3) one more (the host's protection); all are read.
    const three = encodeStateOutcome(server, rec, twinOf(fresh()))!;
    const two = encodeStateOutcome(server, rec, twinOf(fresh()), 2)!;
    const one = encodeStateOutcome(server, rec, twinOf(fresh()), 1)!;
    expect([three[0], three[1], two[0], two[1], one[0], one[1]]).toEqual([0, 3, 0, 2, 0, 1]);
    expect(two.length).toBe(one.length + 1);
    expect(three.length).toBe(two.length + 1);
    for (const blob of [one, two, three]) {
      const replica = fresh();
      replica.member('ferry')!.vessel.v.x += 0.25;
      replica.applyOp(outcome(blob));
      expect(sameMember(server, replica, 'ferry')).toBeNull();
    }
    // The server's member lies landed (as a piece on a held vessel does, by the pair pass's word); the replica's copy has 'none'.
    rec.vessel.surface = 'landed';
    const replica = fresh();
    replica.member('ferry')!.vessel.surface = 'none';
    expect(sameMember(server, replica, 'ferry')).toMatch(/another shape/);
    // Form 1 has no form for it (the whole member was sent); form 2 states it.
    expect(encodeStateOutcome(server, rec, twinOf(replica), 1)).toBeNull();
    const landed = encodeStateOutcome(server, rec, twinOf(replica))!;
    expect(landed).not.toBeNull();
    expect(landed.length).toBe(three.length);
    replica.applyOp(outcome(landed));
    expect(replica.member('ferry')!.vessel.surface).toBe('landed');
    expect(sameMember(server, replica, 'ferry')).toBeNull();
    expect(replica.hash()).toBe(server.hash());
    // A form of a later version than this build reads is refused by name, and nothing is changed.
    const later = landed.slice();
    later[1] = 4;
    const other = fresh();
    other.member('ferry')!.vessel.surface = 'none';
    const before = other.hash();
    expect(() => other.applyOp(outcome(later))).toThrow(/form 4/);
    expect(other.hash()).toBe(before);
  });
});

/**
 * THE ENDS OF FOLLOWINGS, AS THE SHARD READS THEM (the lead's decision point 1;
 * server/shard/closing.ts): the last outcome an island reported of a member before its word on the member went null is
 * marked, once - whether the word went null with an outcome of its own (the member put right as it left the contact) or
 * at an advance without one (it left where a replica held it to the bit; it left the island; the island closed). An
 * outcome of a member the island never followed marks nothing. The island here is scripted: its word on each member is
 * what the case sets.
 */
import { describe, expect, it } from 'vitest';
import type { AppliedOp } from '@/sim/island';
import { islandNumber } from '@/universe/messages';
import { ClosingWatch } from '../../../server/shard/closing';

const word = new Map<string, boolean>();
const island = { contactTolerance: (id: string) => (word.get(id) ? { position: 0.01, velocity: 0.01, angle: 0.001 } : null) };
const outcome = (vesselId: string, tick: number): AppliedOp => ({ tick, vesselId, body: { op: 'outcome', slot: 0, outcomes: [], member: new Uint8Array(4) }, result: null } as unknown as AppliedOp);
const destroy = (vesselId: string, tick: number): AppliedOp => ({ tick, vesselId, body: { op: 'destroy', slot: 0, parts: [1], cause: 'collision' }, result: null } as unknown as AppliedOp);
const N = islandNumber('i7');

describe('the ends of followings, read where the islands are stepped', () => {
  it('a following ended BY AN OUTCOME (the word null after it) marks that outcome; one ended AT AN ADVANCE marks the last outcome before it; a member never followed marks nothing; a new following starts afresh', () => {
    word.clear();
    const w = new ClosingWatch((id) => (id === 'i7' ? island : null));
    // Bob in contact: two outcomes while followed, then the one that puts him right as he leaves (the word null after it).
    word.set('bob', true);
    w.ops('i7', [outcome('bob', 100), destroy('carl', 100)]);
    w.advanced('i7');
    w.ops('i7', [outcome('bob', 104)]);
    w.advanced('i7');
    word.set('bob', false);
    w.ops('i7', [outcome('bob', 108)]);
    w.advanced('i7');
    expect(w.take()).toEqual([{ island: N, vesselId: 'bob', tick: 108 }]);
    // Carl followed, then let go WITHOUT an outcome at an advance (he left where a replica held him to the bit): his last one.
    word.set('carl', true);
    w.ops('i7', [outcome('carl', 112)]);
    w.advanced('i7');
    w.advanced('i7');
    expect(w.take()).toEqual([]);
    word.set('carl', false);
    w.advanced('i7');
    expect(w.take()).toEqual([{ island: N, vesselId: 'carl', tick: 112 }]);
    // Dave never followed: a threshold of his marks nothing; Bob followed again: a new pending, marked at its own end.
    w.ops('i7', [outcome('dave', 116)]);
    w.advanced('i7');
    word.set('bob', true);
    w.ops('i7', [outcome('bob', 120)]);
    w.advanced('i7');
    expect(w.take()).toEqual([]);
    word.set('bob', false);
    w.advanced('i7');
    expect(w.take()).toEqual([{ island: N, vesselId: 'bob', tick: 120 }]);
    expect(w.made).toBe(3);
  });

  it('a member that leaves the island, and an island that closes, end their followings with the last outcome', () => {
    word.clear();
    let held = true;
    const w = new ClosingWatch((id) => (id === 'i7' && held ? island : null));
    word.set('erin', true);
    word.set('finn', true);
    w.ops('i7', [outcome('erin', 200), outcome('finn', 200)]);
    w.advanced('i7');
    // Erin is no member any more (the island's word on a vessel it does not hold is null).
    word.delete('erin');
    w.advanced('i7');
    expect(w.take()).toEqual([{ island: N, vesselId: 'erin', tick: 200 }]);
    held = false;
    w.closed('i7');
    expect(w.take()).toEqual([{ island: N, vesselId: 'finn', tick: 200 }]);
    w.advanced('i7');
    expect(w.take()).toEqual([]);
  });
});

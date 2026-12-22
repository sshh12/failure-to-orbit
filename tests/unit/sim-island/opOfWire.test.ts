/**
 * `opOfWire` AND PROTOCOL 10's `input` OPERATION: an `input` body carries an island input, no
 * operation of the island (as `stepped` is none) - it is taken out as null, and every operation of today is returned as it
 * was, the same object. The `input` body is built by value here so that the case holds before and after the variant is in
 * `IslandOpBody`.
 */
import { describe, expect, it } from 'vitest';
import type { IslandOpBody } from '@/core/contracts/net';
import { opOfWire } from '@/sim/island';

const STAMP = 112_588_900_005;

describe("opOfWire: an `input` operation is no operation of the island", () => {
  it('every operation of today is the body itself; `stepped` and `input` are null; a rebase of another tick is refused', () => {
    const blob = { encoding: 'raw' as const, rawLength: 1, bytes: new Uint8Array([7]) };
    const bodies: IslandOpBody[] = [
      { op: 'split', slot: 0, cutJoints: [3], newVesselIds: ['a~b'] },
      { op: 'merge', base: 0, other: 1, basePort: 0, otherPort: 0, rollStep: 2 },
      { op: 'destroy', slot: 1, parts: [4, 5], cause: 'impact' },
      { op: 'capture', a: 0, aPort: 0, b: 1, bPort: 0, state: new Uint8Array([1, 2]) },
      { op: 'release', a: 0, aPort: 0, b: 1, bPort: 0 },
      { op: 'add', vesselId: 'v', vessel: blob },
      { op: 'remove', slot: 2, reason: 'left' },
      { op: 'replace', slot: 0, vessel: blob },
      { op: 'outcome', slot: 0, outcomes: [], member: new Uint8Array([9]) },
      { op: 'rebase', anchor: 0, bodyId: 'moon', r: { x: 1, y: 2, z: 3 }, v: { x: 0, y: 0, z: 0 }, tick: STAMP },
    ];
    for (const b of bodies) expect(opOfWire(b, STAMP), b.op).toBe(b);
    const stepped = { op: 'stepped', runs: [] } as unknown as IslandOpBody;
    expect(opOfWire(stepped, STAMP)).toBeNull();
    const input = { op: 'input', input: new Uint8Array([1, 2, 3]) } as unknown as IslandOpBody;
    expect(opOfWire(input, STAMP)).toBeNull();
    expect(() => opOfWire(bodies[bodies.length - 1]!, STAMP + 1)).toThrow();
  });
});

/** What a pilot sees of a correction by the server: nothing jumps, and the picture is right a moment later. */
import { describe, expect, it } from 'vitest';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { FADE_MS, JUMP_ANGLE, JUMP_SIZE, Offsets, turnBetween } from '@/client/net/offsets';

const SHIP = 'ship';
const FRAME_MS = 1000 / 60;

/** Where the ship is drawn at `nowMs`, being at the origin with its nose along y. */
function drawn(offsets: Offsets, nowMs: number): { r: Vec3; q: Quat } {
  const thing = { id: SHIP, rRoot: v3.zero(), q: quat.identity() };
  offsets.draw([thing], nowMs);
  return { r: thing.rRoot, q: thing.q };
}
const angle = (a: Quat, b: Quat): number => v3.len(turnBetween(a, b));

describe('a correction', () => {
  const was = { r: { x: 1, y: -2, z: 0.5 }, q: quat.fromRotVec({ x: 0.1, y: 0.05, z: -0.2 }) };

  it('starts where the ship was drawn, in place and in attitude, and ends where it is, without a step in between', () => {
    const offsets = new Offsets();
    expect(offsets.add(SHIP, { move: was.r, turn: turnBetween(quat.identity(), was.q) }, 1000)).toBe(true);
    const first = drawn(offsets, 1000);
    expect(v3.dist(first.r, was.r)).toBeLessThan(1e-9);
    expect(angle(first.q, was.q)).toBeLessThan(1e-9);
    let last = first;
    for (let t = 1000; t < 1000 + FADE_MS; t += FRAME_MS) {
      const now = drawn(offsets, t);
      expect(v3.dist(now.r, last.r)).toBeLessThan(0.2 * v3.len(was.r));
      expect(angle(now.q, last.q)).toBeLessThan(0.2 * angle(was.q, quat.identity()));
      last = now;
    }
    const end = drawn(offsets, 1000 + FADE_MS);
    expect(v3.len(end.r)).toBe(0);
    expect(angle(end.q, quat.identity())).toBe(0);
  });

  it('that comes while the last one fades goes on from what is drawn', () => {
    const offsets = new Offsets();
    offsets.add(SHIP, { move: was.r, turn: turnBetween(quat.identity(), was.q) }, 1000);
    const before = drawn(offsets, 1060);
    // The server puts the ship half a metre further up: what is drawn stays where it was, half a metre off the new place.
    offsets.add(SHIP, { move: { x: 0, y: -0.5, z: 0 }, turn: v3.zero() }, 1060);
    const after = drawn(offsets, 1060);
    expect(v3.dist(v3.add(after.r, { x: 0, y: 0.5, z: 0 }), before.r)).toBeLessThan(1e-9);
    expect(angle(after.q, before.q)).toBeLessThan(1e-9);
  });

  it('of a craft that somebody else was shot off in, heard of late, lets it gather its pace in the picture too', () => {
    const offsets = new Offsets();
    const HEARD_MS = 125;
    /** Where it is along its track: from a stand at 1000 ms on. */
    const way = (t: number): number => 15 * ((t - 1000) / 1000) ** 2;
    const shown: number[] = [];
    for (let t = 1000; t < 1000 + HEARD_MS; t += FRAME_MS) shown.push(0);
    const heard = 1000 + shown.length * FRAME_MS;
    offsets.add(SHIP, { move: { x: -way(heard), y: 0, z: 0 }, turn: v3.zero(), pace: { x: (-30 * (heard - 1000)) / 1000, y: 0, z: 0 } }, heard);
    for (let t = heard; t < heard + 800; t += FRAME_MS) shown.push(way(t) + drawn(offsets, t).r.x);
    // (Of the 2 cm the shot itself takes 0.8.)
    for (let i = 2; i < shown.length; i++) expect(Math.abs(shown[i]! - 2 * shown[i - 1]! + shown[i - 2]!)).toBeLessThan(0.02);
    expect(drawn(offsets, heard + 600).r).toEqual(v3.zero());
  });

  it('too large to hide is not drawn as a slide: the ship is where it is at once', () => {
    for (const offset of [
      { move: { x: JUMP_SIZE * 1.01, y: 0, z: 0 }, turn: v3.zero() },
      { move: v3.zero(), turn: { x: 0, y: JUMP_ANGLE * 1.01, z: 0 } },
    ]) {
      const offsets = new Offsets();
      expect(offsets.add(SHIP, offset, 1000)).toBe(false);
      expect(drawn(offsets, 1000)).toEqual({ r: v3.zero(), q: quat.identity() });
    }
  });
});

/** What feet and wheels are told about the surface under them. */
import { describe, expect, it } from 'vitest';
import type { FrameRef } from '@/core/contracts/frames';
import type { SupportHit } from '@/core/contracts/support';
import { fakeFrames } from '@/core/fakes/frames';
import { fakeSupport, still } from '@/core/fakes/support';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import type { GroundHit, NearPiece, SupportWorld } from '@/sim/support/types';
import { newClosest, newPiece, pieceDistance } from '@/sim/vessel/collide/convex';

const quay: FrameRef = { kind: 'body', body: 'rock' };
const deck: FrameRef = { kind: 'part', craft: 'ship', part: 'hull' };
const newHit = (): SupportHit => ({ frame: quay, gap: 0, at: v3.zero(), n: v3.zero(), v: v3.zero(), surface: 0, wet: false, carrier: -1 });
const down = (x: number, y: number, z: number, self = -1) => ({ probe: 'foot' as const, from: v3.new(x, y, z), dir: v3.new(0, 0, -1), reach: 5, sub: 0, baseline: 0.1, self });

/** A deck 2 m over the ground that sails east at 3 m/s and turns at 0.1 rad/s. */
const frames = fakeFrames([still(quay), { ref: deck, at: (t) => ({ p: v3.new(3 * t, 0, 1), q: quat.fromAxisAngle(v3.unitZ(), 0.1 * t) }) }]);
const world: SupportWorld = fakeSupport(frames, [{ frame: deck, at: v3.zero(), half: v3.new(10, 5, 1), surface: 4 }], { body: 'rock', surface: 1 });

describe('a place to stand', () => {
  it('is the deck over the deck and the ground beside it', () => {
    const hit = newHit();
    expect(world.cast(down(0, 4, 3), hit)).toBe(true);
    expect(hit).toMatchObject({ frame: deck, surface: 4, carrier: 0 });
    expect(hit.gap).toBeCloseTo(1, 9);
    expect(hit.n.z).toBeCloseTo(1, 12);
    expect(world.cast(down(0, 7, 3), hit)).toBe(true);
    expect(hit).toMatchObject({ frame: quay, surface: 1, carrier: -1 });
    expect(hit.gap).toBeCloseTo(3, 9);
  });

  it('carries whoever stands on it along, turning included', () => {
    const hit = newHit();
    world.cast(down(0, 4, 3), hit);
    expect(hit.v.x).toBeCloseTo(3 - 0.4, 6);
    expect(hit.v.y).toBeCloseTo(0, 6);
  });

  it('does not hold up the ship itself, and says how deep a foot is in it', () => {
    const hit = newHit();
    world.cast(down(0, 0, 3, 0), hit);
    expect(hit.frame).toEqual(quay);
    world.cast(down(0, 0, 1.9), hit);
    expect(hit.gap).toBeCloseTo(-0.1, 9);
  });

  it('is the same solid to whoever walks into it, seen from the quay and from the deck', () => {
    const near: NearPiece[] = [];
    const man = { ...newPiece(), cz: 1, cx: 0, cy: 6, margin: 0.3 };
    expect(world.gather(quay, v3.new(0, 6, 1), v3.new(1, 2, 1), 0, near)).toBe(1);
    expect(pieceDistance(man, near[0]!.piece, newClosest())).toBeCloseTo(0.7, 6);
    expect(near[0]!.v.x).toBeCloseTo(3, 6);
    expect(near[0]!.w.z).toBeCloseTo(0.1, 6);
    expect(world.gather(deck, v3.zero(), v3.new(1, 1, 1), 0, near)).toBe(1);
    expect(near[0]!.v).toEqual(v3.zero());
    expect(world.gather(quay, v3.new(0, 20, 1), v3.new(1, 1, 1), 0, near)).toBe(0);
  });

  it('has the ground under a moving deck at the depth it is', () => {
    const g: GroundHit = { z: 0, n: v3.zero(), surface: 0, water: 0 };
    expect(world.ground(deck, v3.new(1, 1, 1), 0, g)).toBe(true);
    expect(g.z).toBeCloseTo(-1, 9);
    expect(g.surface).toBe(1);
  });
});

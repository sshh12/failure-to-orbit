/**
 * The pose of a part's item written into kept objects (src/render/vehicle/instancePose.ts) is, TO THE BIT, what
 * the vessel feature composed with v3.add, quat.rotate and quat.mul (the garbage
 * goes, the picture does not move).
 */
import { describe, expect, it } from 'vitest';
import { quat, v3, type Quat, type Vec3 } from '@/core/math';
import { composeItem, newItemPose, type PosePair } from '@/render/vehicle/instancePose';

/** A small generator with a seed (no Math.random: the cases are the same every run). */
function rng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** The composition as the vessel feature wrote it before, with the core's functions. */
function reference(parent: PosePair, localPos: Vec3, localRot: Quat, pos: readonly [number, number, number] | null, rot: readonly [number, number, number, number] | null): PosePair {
  const identityRot = localRot.w === 1 || localRot.w === -1;
  let p: Vec3 = localPos;
  if (pos) {
    const t = { x: pos[0], y: pos[1], z: pos[2] };
    p = identityRot ? v3.add(localPos, t) : v3.add(localPos, quat.rotate(localRot, t));
  }
  let q: Quat | null = identityRot ? null : localRot;
  if (rot) {
    const r: Quat = { x: rot[0], y: rot[1], z: rot[2], w: rot[3] };
    q = q ? quat.mul(q, r) : r;
  }
  return {
    originRelCam: v3.add(parent.originRelCam, quat.rotate(parent.q, p)),
    q: q ? quat.mul(parent.q, q) : parent.q,
    prevOriginRelCam: v3.add(parent.prevOriginRelCam, quat.rotate(parent.prevQ, p)),
    prevQ: q ? quat.mul(parent.prevQ, q) : parent.prevQ,
  };
}

const same = (a: PosePair, b: PosePair): boolean =>
  (['originRelCam', 'prevOriginRelCam'] as const).every((k) => Object.is(a[k].x, b[k].x) && Object.is(a[k].y, b[k].y) && Object.is(a[k].z, b[k].z)) &&
  (['q', 'prevQ'] as const).every((k) => Object.is(a[k].x, b[k].x) && Object.is(a[k].y, b[k].y) && Object.is(a[k].z, b[k].z) && Object.is(a[k].w, b[k].w));

describe('the pose of an item, composed without garbage', () => {
  it('is the same to the bit as the composition with v3.add, quat.rotate and quat.mul, in every case of the four', () => {
    const r = rng(20261203);
    const unit = (): Quat => quat.normalize({ x: r() - 0.5, y: r() - 0.5, z: r() - 0.5, w: r() - 0.5 });
    const far = (scale: number): Vec3 => ({ x: (r() - 0.5) * scale, y: (r() - 0.5) * scale, z: (r() - 0.5) * scale });
    const out = newItemPose();
    const counts = { partTurnedItemTurned: 0, partTurned: 0, itemTurned: 0, neither: 0 };
    for (let i = 0; i < 20_000; i++) {
      // A vessel a few metres to a few thousand kilometres from the camera, a part a few tens of metres up the stack.
      const parent: PosePair = { originRelCam: far(10 ** (1 + 6 * r())), q: unit(), prevOriginRelCam: far(10 ** (1 + 6 * r())), prevQ: unit() };
      const localPos = far(120);
      const partTurned = r() < 0.5;
      const localRot: Quat = partTurned ? unit() : r() < 0.5 ? { x: 0, y: 0, z: 0, w: 1 } : { x: 0, y: 0, z: 0, w: -1 };
      const pos: [number, number, number] | null = r() < 0.7 ? [r() * 8 - 4, r() * 8 - 4, r() * 8 - 4] : null;
      const u = unit();
      const rot: [number, number, number, number] | null = r() < 0.5 ? [u.x, u.y, u.z, u.w] : null;
      composeItem(out, parent, localPos, localRot, pos, rot);
      expect(same(out, reference(parent, localPos, localRot, pos, rot)), `case ${i}`).toBe(true);
      counts[partTurned ? (rot ? 'partTurnedItemTurned' : 'partTurned') : rot ? 'itemTurned' : 'neither']++;
    }
    // Every branch was taken thousands of times.
    for (const n of Object.values(counts)) expect(n).toBeGreaterThan(3000);
  });

  it('writes into the object it is given and keeps none of its arguments', () => {
    const out = newItemPose();
    const parent: PosePair = { originRelCam: { x: 1, y: 2, z: 3 }, q: { x: 0, y: 0, z: 0, w: 1 }, prevOriginRelCam: { x: 4, y: 5, z: 6 }, prevQ: { x: 0, y: 0, z: 0, w: 1 } };
    const origin = out.originRelCam;
    const q = out.q;
    composeItem(out, parent, { x: 10, y: 0, z: 0 }, { x: 0, y: 0, z: 0, w: 1 }, null, null);
    expect(out.originRelCam).toBe(origin);
    expect(out.q).toBe(q);
    expect(out.q).not.toBe(parent.q);
    expect([out.originRelCam, out.prevOriginRelCam, out.q]).toEqual([{ x: 11, y: 2, z: 3 }, { x: 14, y: 5, z: 6 }, { x: 0, y: 0, z: 0, w: 1 }]);
  });
});

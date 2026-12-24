import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { mat3 } from '@/core/math/mat';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { ADVANCE_SLACK, advance, newImpact, newMotion, relPoseAt, type Motion } from '@/sim/contact/advance';
import { closestPair, collidersOf, newNear, newPairHit, newRelPose, type ColliderSet } from '@/sim/vessel/collide/colliders';
import { loadLibrary, setup } from '../sim-island/helpers';
import { shedPieces } from './wreckScenes';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});

/**
 * NOTHING PASSES THROUGH ANYTHING, whatever it spins at: pieces of a wreck thrown past each other for a tick, some a hair apart
 * and turning together. The sweep names a touch where the two do come within the tolerance and at no other time, against the
 * distance measured at many instants of the same motion; and it takes a handful of looks to say so.
 */
describe('the sweep of two tumbling pieces over a tick', () => {
  it('finds the first touch, and no other, in a few looks', () => {
    const pieces = shedPieces(setup(defs)).map((v) => collidersOf(v)).filter((c) => c.pieces.length > 0);
    let seed = 20260;
    const random = (): number => (seed = (seed * 48271) % 2147483647) / 2147483647;
    const within = (a: number, b: number): number => a + (b - a) * random();
    const axis = () => v3.normalize({ x: within(-1, 1), y: within(-1, 1), z: within(-1, 1) });
    const T = 1 / 120;
    const tol = 0.002;
    const pose = newRelPose();
    const hit = newPairHit();
    const impact = newImpact(newPairHit(), newRelPose());
    const motion = (c: ColliderSet, w: number, v: number): Motion => {
      const m = newMotion();
      m.m.set(mat3.fromQuat(quat.fromAxisAngle(axis(), within(0, 6))));
      const a = axis();
      const b = axis();
      return Object.assign(m, { vx: a.x * v, vy: a.y * v, vz: a.z * v, wx: b.x * w, wy: b.y * w, wz: b.z * w, cx: 0.3 * c.radius * within(-1, 1), cy: 0.3 * c.radius * within(-1, 1), cz: 0 });
    };
    let touches = 0;
    let misses = 0;
    let looks = 0;
    for (let n = 0; n < 1500; n++) {
      const A = pieces[Math.floor(random() * pieces.length)]!;
      const B = pieces[Math.floor(random() * pieces.length)]!;
      const w = random() < 0.5 ? within(0, 1) : within(0, 6);
      const v = random() < 0.5 ? within(0, 1) : within(0, 60);
      const a = motion(A, w, 0);
      const b = motion(B, w, v);
      // The second is put a chosen gap away from the first at some instant of the tick.
      const at = within(0, T);
      const d = axis();
      const gap = random() < 0.7 ? within(0, 0.006) : within(0, 0.3);
      let far = A.radius + B.radius + 10;
      const put = (s: number): number => {
        b.px = a.px + d.x * s - b.vx * at;
        b.py = a.py + d.y * s - b.vy * at;
        b.pz = a.pz + d.z * s - b.vz * at;
        relPoseAt(a, b, at, pose);
        return closestPair(A, B, pose, Infinity, hit) ? hit.dist : Infinity;
      };
      let near = 0;
      for (let k = 0; k < 40; k++) {
        const s = (near + far) / 2;
        if (put(s) > gap) far = s;
        else near = s;
      }
      put(far);
      const found = advance(A, B, a, b, T, tol, impact, newNear());
      looks += impact.advances;
      const until = found ? impact.t : T;
      for (let k = 0; k <= 60; k++) {
        const t = (until * k) / 60;
        relPoseAt(a, b, t, pose);
        closestPair(A, B, pose, Infinity, hit);
        if (found && k === 60) expect(hit.dist).toBeLessThanOrEqual(tol + ADVANCE_SLACK + 1e-9);
        else if (t < until) expect(hit.dist, `case ${n} at ${t} of ${until}`).toBeGreaterThan(tol - 1e-9);
      }
      if (found) touches++;
      else misses++;
    }
    expect(touches).toBeGreaterThan(300);
    expect(misses).toBeGreaterThan(300);
    // (Told in a handful of looks: they are what a wreck costs.)
    expect(looks / 1500).toBeLessThan(8);
  }, 240_000);
});

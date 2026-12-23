/**
 * Which vessels stand still on their body. A resting craft is a body-fixed shadow caster like a structure: the
 * cascades that are captured in turn may hold it, and none is captured every frame for its sake.
 */
import type { SimSnapshot } from '@/core/contracts/sim';
import { quat, v3, type Quat, type Vec3 } from '@/core/math';

/** A craft whose outermost point has moved further than this since it was noted is moving, m. */
const REST_SLACK = 0.005;
/** Frames a pose must have held before the craft counts as resting: a contact that settles is still moving. */
const REST_FRAMES = 4;

interface Held {
  bodyId: string;
  r: Vec3;
  q: Quat;
  frames: number;
}

export class RestTracker {
  private held = new Map<string, Held>();

  /** Once a frame: the ids of the vessels of the snapshot that rest. */
  update(snapshot: SimSnapshot): ReadonlySet<string> {
    const resting = new Set<string>();
    const next = new Map<string, Held>();
    for (const v of snapshot.vessels) {
      if (v.translationMode !== 'landed') continue;
      const body = snapshot.bodies.find((b) => b.id === v.bodyId);
      if (!body) continue;
      const r = quat.rotateInv(body.qFixedToRoot, v3.sub(v.rRoot, body.rRoot));
      const q = quat.mul(quat.conj(body.qFixedToRoot), v.q);
      const was = this.held.get(v.id);
      const turned = was ? 2 * Math.sqrt(Math.max(0, 1 - (was.q.x * q.x + was.q.y * q.y + was.q.z * q.z + was.q.w * q.w) ** 2)) : 0;
      const still = was !== undefined && was.bodyId === v.bodyId && v3.dist(was.r, r) + turned * v.boundingRadius <= REST_SLACK;
      const held = still ? was : { bodyId: v.bodyId, r, q, frames: 0 };
      held.frames++;
      next.set(v.id, held);
      if (held.frames >= REST_FRAMES) resting.add(v.id);
    }
    this.held = next;
    return resting;
  }
}

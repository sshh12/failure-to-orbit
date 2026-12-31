/**
 * Which vessels, and which of the things that stand about, are still on their body. A resting craft is a body-fixed shadow
 * caster like a structure: the cascades that are captured in turn may hold it, and none is captured every frame for its sake.
 */
import type { SimSnapshot } from '@/core/contracts/sim';
import { quat, v3, type Quat, type Vec3 } from '@/core/math';

/** A craft whose outermost point has moved further than this since it was noted is moving, m. */
const REST_SLACK = 0.005;
/** Frames a pose must have held before the craft counts as resting: a contact that settles is still moving. */
const REST_FRAMES = 4;

/** A pose in the axes that turn with a body. */
export interface OnBody {
  bodyId: string;
  r: Vec3;
  q: Quat;
}

interface Held extends OnBody {
  frames: number;
  /** Where it is now, and where it was at the update before. */
  now: OnBody;
  before: OnBody | null;
  /** How far any point of it comes over its body in a frame, m: the mean of the last few, and what is said of it (`moved`). */
  mean: number;
  moved: number;
}

/** Frames the mean is taken over, about as many as a map that is captured in turn stands for. */
const MEAN_OVER = 8;

/** How far apart two poses have any point of a thing of this radius, m. */
function apart(a: OnBody, b: OnBody, radius: number): number {
  if (a.bodyId !== b.bodyId) return Infinity;
  const turned = 2 * Math.sqrt(Math.max(0, 1 - (a.q.x * b.q.x + a.q.y * b.q.y + a.q.z * b.q.z + a.q.w * b.q.w) ** 2));
  return v3.dist(a.r, b.r) + turned * radius;
}

export class RestTracker {
  private held = new Map<string, Held>();

  /** Once a frame: the ids of the vessels, and the craft of the standing things, that rest. */
  update(snapshot: SimSnapshot): ReadonlySet<string> {
    const resting = new Set<string>();
    const next = new Map<string, Held>();
    const look = (id: string, bodyId: string, rRoot: Vec3, qRoot: Quat, radius: number): void => {
      const body = snapshot.bodies.find((b) => b.id === bodyId);
      if (!body) return;
      const r = quat.rotateInv(body.qFixedToRoot, v3.sub(rRoot, body.rRoot));
      const q = quat.mul(quat.conj(body.qFixedToRoot), qRoot);
      const was = this.held.get(id);
      const now = { bodyId, r, q };
      const still = was !== undefined && apart(was, now, radius) <= REST_SLACK;
      const held = still ? was : { ...now, frames: 0, now, before: null, mean: was?.mean ?? Infinity, moved: was?.moved ?? Infinity };
      held.before = was?.now ?? null;
      const step = held.before ? apart(held.before, now, radius) : Infinity;
      held.mean = Number.isFinite(held.mean) ? held.mean + (step - held.mean) / MEAN_OVER : step;
      // (No frame takes as long as the next. A number that went with each would have a shadow map taken in turn in one and not in another.)
      if (held.mean > held.moved || held.mean < held.moved / 2) held.moved = held.mean * 1.25;
      held.now = now;
      held.frames++;
      next.set(id, held);
      if (held.frames >= REST_FRAMES) resting.add(id);
    };
    for (const v of snapshot.vessels) if (v.translationMode === 'landed') look(v.id, v.bodyId, v.rRoot, v.q, v.boundingRadius);
    for (const t of snapshot.standing ?? []) if (t.body !== null) look(t.craft, t.body, t.poseRoot.p, t.poseRoot.q, t.radius);
    this.held = next;
    return resting;
  }

  /** How far a thing comes over its body in a frame at most, m, one number for as long as it goes on as it does; Infinity: it was not there. */
  moved(id: string): number {
    return this.held.get(id)?.moved ?? Infinity;
  }

  /** Where a thing was at the update before; null: it was not there. */
  before(id: string): Readonly<OnBody> | null {
    return this.held.get(id)?.before ?? null;
  }
}

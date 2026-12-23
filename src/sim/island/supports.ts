/**
 * WHAT RESTS ON WHAT, among the members held on the body. A sleeper is fixed to the body: when what carries it wakes,
 * breaks or is gone it has to wake too, or it hangs in the air (or holds down what woke under it).
 *
 * Held members do not move against each other, so who carries whom is found once, when the second of two is held, from
 * their places on the body (`Vessel.anchor`): the same whatever tick either is at, and for an island read from bytes. Not
 * state. `changes` then looks for one thing, a member that is no longer held as it was, whoever changed it: its own step, a
 * command, a contact, a dock, a break.
 */
import { v3, type Vec3 } from '@/core/math/vec3';
import type { Vessel } from '../vessel';
import { collidersOf } from '../vessel/collide/colliders';
import { eachTouch } from '../vessel/collide/vessels';

/** A sleeper this near a held member is carried by it, m, unless it only stands under it. */
const SUPPORT_GAP = 0.03;
/** Two members of which neither carries the other: the vertical share of what is between them is less than this. */
export const SUPPORT_LEAN = 0.1;

interface Member {
  readonly vessel: Vessel;
  readonly removed: boolean;
}

interface Held {
  vessel: Vessel;
  parts: number;
  /** The members that rest on it or lean on it. */
  carries: Set<Member>;
}

export class Supports<M extends Member> {
  private readonly held = new Map<M, Held>();

  /** A member that is held where it is known to be (one without an anchor is taken when it has one). */
  enter(m: M): void {
    const v = m.vessel;
    if (v.hold === null || v.anchor === null || v.parts.length === 0 || this.held.has(m)) return;
    const own: Held = { vessel: v, parts: v.parts.length, carries: new Set() };
    const up = v3.normalize(v.anchor.rFixed);
    const place = { r: v.anchor.rFixed, q: v.anchor.qFixed };
    const radius = collidersOf(v).radius;
    for (const [other, o] of this.held) {
      const at = o.vessel.anchor;
      if (at === null) continue;
      const reach = radius + SUPPORT_GAP + collidersOf(o.vessel).radius;
      if (v3.dist(place.r, at.rFixed) > reach) continue;
      eachTouch(o.vessel, v, { r: at.rFixed, q: at.qFixed }, place, SUPPORT_GAP, (normal: Vec3) => {
        const lift = v3.dot(normal, up);
        if (lift >= -SUPPORT_LEAN) o.carries.add(m);
        if (lift <= SUPPORT_LEAN) own.carries.add(other);
      });
    }
    this.held.set(m, own);
  }

  /** A member is out of the island. Gone from the world, what it carried is let go; handed to another holder, it still stands under it. */
  leave(m: M, gone: boolean, letGo: Set<M>): void {
    const h = this.held.get(m);
    if (h === undefined) return;
    if (gone) this.release(h, letGo);
    this.held.delete(m);
    for (const o of this.held.values()) o.carries.delete(m);
  }

  /** The sleepers to be woken now, for what carried them is not held as it was; and the members newly held are taken in. */
  changes(members: readonly M[], letGo: Set<M>): void {
    let changed: M[] | null = null;
    for (const [m, h] of this.held) if (m.removed || m.vessel !== h.vessel || h.vessel.hold === null || h.vessel.parts.length !== h.parts) (changed ??= []).push(m);
    if (changed !== null) for (const m of changed) this.leave(m, true, letGo);
    for (const m of letGo) this.leave(m, true, letGo);
    for (const m of members) if (m.vessel.hold !== null && !letGo.has(m)) this.enter(m);
  }

  clear(): void {
    this.held.clear();
  }

  private release(h: Held, letGo: Set<M>): void {
    for (const s of h.carries as Set<M>) if (!s.removed && s.vessel.hold === 'asleep') letGo.add(s);
  }
}

/**
 * WHAT RESTS ON WHAT, among the members held on the body. A sleeper is fixed to the body: when what carries it wakes,
 * breaks or is gone it has to wake too, or it hangs in the air (or holds down what woke under it).
 *
 * Held members do not move against each other, so who carries whom is found once, when the second of two is held, from
 * their places on the body (`Vessel.hold`): the same whatever tick either is at, and for an island read from bytes. Not
 * state. `changes` then looks for one thing, a member that is no longer held as it was, whoever changed it: its own step, a
 * command, a contact, a dock, a break.
 *
 * What only touches another from the side, or leans on it, is told apart from what bears its weight: either may be what keeps
 * it up, so a sleeper wakes when one of them goes; but only what bears it takes it along.
 */
import { v3, type Vec3 } from '@/core/math/vec3';
import type { Vessel } from '../vessel';
import { collidersOf } from '../vessel/collide/colliders';
import { eachTouch } from '../vessel/collide/vessels';
import { landed, standsAt } from '../support/hold';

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
  /** The members that rest on it (true: it bears their weight) or lean on it. */
  carries: Map<Member, boolean>;
}

/**
 * Where two vessels held on one body touch: which carries the other. `visit` is told, of each touch, whether `a` bears `b` and
 * whether `b` bears `a` (both, where one leans on the other).
 */
function eachBearing(a: Vessel, b: Vessel, visit: (aBears: boolean, bBears: boolean) => void): void {
  const [at, over] = [standsAt(a), standsAt(b)];
  if (at === null || over === null || v3.dist(over.p, at.p) > collidersOf(a).radius + SUPPORT_GAP + collidersOf(b).radius) return;
  const up = v3.normalize(over.p);
  eachTouch(a, b, { r: at.p, q: at.q }, { r: over.p, q: over.q }, SUPPORT_GAP, (normal: Vec3) => {
    const lift = v3.dot(normal, up);
    visit(lift >= -SUPPORT_LEAN, lift <= SUPPORT_LEAN);
  });
}

/** How `carrier` carries `vessel`, both held on one body: it bears its weight, or is leant on; null: not at all. */
export function bears(carrier: Vessel, vessel: Vessel): 'weight' | 'lean' | null {
  let how: 'weight' | 'lean' | null = null;
  eachBearing(carrier, vessel, (does, back) => {
    if (does) how = !back || how === 'weight' ? 'weight' : 'lean';
  });
  return how;
}

const taken = (carries: Map<Member, boolean>, m: Member, weight: boolean): void => {
  carries.set(m, weight || carries.get(m) === true);
};

export class Supports<M extends Member> {
  private readonly held = new Map<M, Held>();

  /** A member that is held where it is known to be (one whose place is not known yet is taken when it is). */
  enter(m: M): void {
    const v = m.vessel;
    if (standsAt(v) === null || v.parts.length === 0 || this.held.has(m)) return;
    const own: Held = { vessel: v, parts: v.parts.length, carries: new Map() };
    for (const [other, o] of this.held)
      eachBearing(o.vessel, v, (carriesIt, carried) => {
        if (carriesIt) taken(o.carries, m, !carried);
        if (carried) taken(own.carries, other, !carriesIt);
      });
    this.held.set(m, own);
  }

  /** The members that bear the weight of `m`, and those it only touches from the side. */
  carriersOf(m: M): { on: M[]; by: M[] } {
    const out: { on: M[]; by: M[] } = { on: [], by: [] };
    for (const [other, o] of this.held) {
      const weight = o.carries.get(m);
      if (weight !== undefined) (weight ? out.on : out.by).push(other);
    }
    return out;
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
    for (const [m, h] of this.held) if (m.removed || m.vessel !== h.vessel || !landed(h.vessel) || h.vessel.parts.length !== h.parts) (changed ??= []).push(m);
    if (changed !== null) for (const m of changed) this.leave(m, true, letGo);
    for (const m of letGo) this.leave(m, true, letGo);
    for (const m of members) if (landed(m.vessel) && !letGo.has(m)) this.enter(m);
  }

  clear(): void {
    this.held.clear();
  }

  private release(h: Held, letGo: Set<M>): void {
    for (const s of h.carries.keys() as Iterable<M>) if (!s.removed && s.vessel.hold?.kind === 'asleep') letGo.add(s);
  }
}

/**
 * WHAT RESTS ON WHAT, among the members held on one thing: the body, or a craft under way. A sleeper is fixed to it: when what
 * carries it wakes, breaks or is gone it has to wake too, or it hangs in the air (or holds down what woke under it).
 *
 * Those held on one thing do not move against each other, so who carries whom is found once, when the second of two is held, from
 * their places on it: the same whatever tick either is at, and for an island read from bytes. Not state. `changes` then
 * looks for one thing, a member that is no longer held as it was, whoever changed it: its own step, a command, a contact, a dock,
 * a break.
 *
 * What only touches another from the side, or leans on it, is told apart from what bears its weight: either may be what keeps
 * it up, so a sleeper wakes when one of them goes; but only what bears it takes it along.
 */
import type { Pose } from '@/core/contracts/frames';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { Vessel } from '../vessel';
import { collidersOf } from '../vessel/collide/colliders';
import { eachTouch } from '../vessel/collide/vessels';
import { standsAt } from '../support/hold';

/** A sleeper this near a held member is carried by it, m, unless it only stands under it. */
export const SUPPORT_GAP = 0.03;
/** Two members of which neither carries the other: the vertical share of what is between them is less than this. */
export const SUPPORT_LEAN = 0.1;

interface Member {
  readonly vessel: Vessel;
  readonly removed: boolean;
}

/** What a member is held on: the same for all who do not move against each other. Null: it is not held, or it is not known where. */
export type Ground = object | string | null;

export interface Grounds<M> {
  of(m: M): Ground;
  /** A member that others slept on is under way: `m` goes on sleeping, on it. False: it wakes. */
  stays(on: M, m: M): boolean;
}

interface Held {
  ground: Ground;
  vessel: Vessel;
  parts: number;
  /** The members that rest on it (true: it bears their weight) or lean on it. */
  carries: Map<Member, boolean>;
}

/**
 * Where two vessels held on one thing touch, `a` at `at` and `b` at `over`: which carries the other. `visit` is told, of each
 * touch, whether `a` bears `b` and whether `b` bears `a` (both, where one leans on the other).
 */
function eachBearing(a: Vessel, b: Vessel, at: Pose, over: Pose, visit: (aBears: boolean, bBears: boolean) => void): void {
  if (v3.dist(over.p, at.p) > collidersOf(a).radius + SUPPORT_GAP + collidersOf(b).radius) return;
  const up = v3.normalize(over.p);
  eachTouch(a, b, { r: at.p, q: at.q }, { r: over.p, q: over.q }, SUPPORT_GAP, (normal: Vec3) => {
    const lift = v3.dot(normal, up);
    visit(lift >= -SUPPORT_LEAN, lift <= SUPPORT_LEAN);
  });
}

/** How `carrier` carries `vessel`, both held on one body: it bears its weight, or is leant on; null: not at all. */
export function bears(carrier: Vessel, vessel: Vessel): 'weight' | 'lean' | null {
  let how: 'weight' | 'lean' | null = null;
  const [at, over] = [standsAt(carrier), standsAt(vessel)];
  if (at === null || over === null) return null;
  eachBearing(carrier, vessel, at, over, (does, back) => {
    if (does) how = !back || how === 'weight' ? 'weight' : 'lean';
  });
  return how;
}

const taken = (carries: Map<Member, boolean>, m: Member, weight: boolean): void => {
  carries.set(m, weight || carries.get(m) === true);
};

/** Where two vessels held on one thing are at one instant. (Those on the body by their places on it: a member taken in alone may be at another tick.) */
const poseOf = (v: Vessel): Pose => standsAt(v) ?? { p: v.r, q: v.q };

export class Supports<M extends Member> {
  private readonly held = new Map<M, Held>();

  constructor(private readonly grounds: Grounds<M>) {}

  /** A member that is held where it is known to be (one whose place is not known yet is taken when it is). */
  enter(m: M): void {
    const v = m.vessel;
    if (v.hold === null || v.parts.length === 0 || this.held.has(m)) return;
    const ground = this.grounds.of(m);
    if (ground === null) return;
    const own: Held = { ground, vessel: v, parts: v.parts.length, carries: new Map() };
    for (const [other, o] of this.held) {
      if (o.ground !== ground) continue;
      eachBearing(o.vessel, v, poseOf(o.vessel), poseOf(v), (carriesIt, carried) => {
        if (carriesIt) taken(o.carries, m, !carried);
        if (carried) taken(own.carries, other, !carriesIt);
      });
    }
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
    for (const [m, h] of this.held) if (m.removed || m.vessel !== h.vessel || h.vessel.hold === null || h.vessel.parts.length !== h.parts) (changed ??= []).push(m);
    if (changed !== null) {
      for (const m of changed) this.setOut(m);
      for (const m of changed) this.leave(m, true, letGo);
    }
    this.regrounded(letGo);
    for (const m of letGo) this.leave(m, true, letGo);
    for (const m of members) if (m.vessel.hold !== null && !letGo.has(m)) this.enter(m);
  }

  clear(): void {
    this.held.clear();
  }

  /** `m` is under way: whoever stands on it alone, or on others who do, may go with it. Those are no longer carried by it. */
  private setOut(m: M): void {
    const h = this.held.get(m)!;
    if (m.removed || m.vessel !== h.vessel || h.vessel.hold !== null || h.carries.size === 0) return;
    const on = new Set<M>();
    const add = (x: Held): void => {
      for (const s of x.carries.keys() as Iterable<M>) {
        if (s === m || on.has(s) || !this.held.has(s)) continue;
        on.add(s);
        add(this.held.get(s)!);
      }
    };
    add(h);
    for (let fewer = true; fewer; ) {
      fewer = false;
      for (const s of on) {
        const { on: under, by } = this.carriersOf(s);
        if ([...under, ...by].some((x) => x !== m && !on.has(x))) fewer = on.delete(s);
      }
    }
    for (const s of on) if (this.grounds.stays(m, s)) h.carries.delete(s);
  }

  /** What stands on another thing than it did, and those it carries that did not come along. */
  private regrounded(letGo: Set<M>): void {
    let moved: Held[] | null = null;
    for (const [m, h] of this.held) {
      const ground = this.grounds.of(m);
      if (ground === h.ground) continue;
      h.ground = ground;
      (moved ??= []).push(h);
    }
    for (const h of moved ?? []) for (const s of h.carries.keys() as Iterable<M>) if (s.vessel.hold?.kind === 'asleep' && this.held.get(s)?.ground !== h.ground) letGo.add(s);
  }

  private release(h: Held, letGo: Set<M>): void {
    for (const s of h.carries.keys() as Iterable<M>) if (!s.removed && s.vessel.hold?.kind === 'asleep') letGo.add(s);
  }
}

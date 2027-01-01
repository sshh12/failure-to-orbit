/**
 * WHERE THE FRAMES OF ONE ISLAND ARE, at every sub-step of the tick under way: its body, a part of a member or of a settlement, and
 * the moving pieces of either. A ship tied down on another goes where that one goes, however many there are between it and the
 * ground.
 */
import { PHYSICS_DT } from '@/core/contracts/defs';
import type { FrameRef, FrameSource, FrameState, Motion, Pose } from '@/core/contracts/frames';
import type { CraftId } from '@/core/contracts/ids';
import type { Hold } from '@/core/contracts/support';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { carried } from './ref';
import { CONTACT_SUBSTEPS, type Track } from './track';

type PartRef = Extract<FrameRef, { kind: 'part' }>;

/** Whoever carries others: a member of an island. */
export interface Mover {
  vessel: { hold: Hold | null; crafts: readonly { craftId: CraftId }[]; parts: readonly { instanceId: string; craft: number }[] };
  /** It is here no more. */
  removed: boolean;
  /** Of the tick under way; null: nobody is near it. */
  track: Track | null;
}

type PartOf<M extends Mover> = M['vessel']['parts'][number];

/** What the frames are taken from in a tick. */
export interface FrameHost<M extends Mover> {
  bodyId: string;
  /** The start of the tick: the attitude of the body and its spin, island axes. */
  now: { readonly tick: number; readonly q: Quat; readonly spin: Vec3 };
  movers: readonly M[];
  /** Where a part, or a joint of it, is in the axes of its vessel at a sub-step; one that is under way in them says how. */
  place(part: PartOf<M>, joint: string | undefined, sub: number): Placed;
  /** What says where a joint is beside the time, into `out`; false: more than can be named, as of what goes along with a craft. */
  placedBy(part: PartOf<M>, joint: string, out: unknown[]): boolean;
  /** A part of something that was built on the body; null: there is none. */
  built(ref: PartRef, sub: number): FrameState | null;
}

/** Ships on ships on ships. */
const DEEPEST = 8;
const SUB = PHYSICS_DT / CONTACT_SUBSTEPS;
const NOWHERE = v3.zero();
const by: unknown[] = [];

function same(a: readonly unknown[], b: readonly unknown[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}
const STARS: FrameState = { o: NOWHERE, r: quat.identity(), v: NOWHERE, w: NOWHERE };

/** Where something is on another, and how it moves there; without a motion it stands still on it. */
export type Placed = Pose & Partial<Pick<Motion, 'v' | 'w'>>;

/** The frame of what is placed on another. */
const placedOn = (f: FrameState, at: Placed): FrameState => (at.v === undefined ? onto(f, at) : carried(f, { p: at.p, q: at.q, v: at.v, w: at.w ?? NOWHERE }));

/** The frame of what stands still on another. */
export function onto(f: FrameState, { p, q }: Pose): FrameState {
  // (Most ships are carried by the part they are measured from.)
  if (p.x === 0 && p.y === 0 && p.z === 0 && q.x === 0 && q.y === 0 && q.z === 0) return f;
  const d = quat.rotate(f.r, p);
  return { o: v3.add(f.o, d), r: quat.normalize(quat.mul(f.r, q)), v: v3.add(f.v, v3.cross(quat.rotate(f.r, f.w), d)), w: quat.rotateInv(q, f.w) };
}

/** How a body that spins is turned `dt` seconds after it was at `q`: the exact turn. */
export function turnedBy(q: Quat, { x, y, z }: Vec3, dt: number): Quat {
  return dt === 0 ? q : quat.mul(quat.fromRotVec({ x: x * dt, y: y * dt, z: z * dt }), q);
}

export class Carriers<M extends Mover> implements FrameSource {
  /** Which member has the part a frame names, and where in it. */
  private readonly found = new WeakMap<PartRef, { mover: M; part: PartOf<M>; index: number }>();
  private readonly states = new WeakMap<PartRef, { from: FrameState; at: FrameState }>();
  /** Of what goes by the clock alone: where it was at each sub-step of the tick, and what said so. */
  private readonly known = new WeakMap<PartRef, { from: FrameState; by: readonly unknown[]; at: FrameState }[]>();

  constructor(private readonly host: FrameHost<M>) {}

  /** The member a part belongs to; null: neither the craft nor the part is here any more. */
  moverOf(ref: PartRef): { mover: M; part: PartOf<M> } | null {
    const { movers } = this.host;
    const had = this.found.get(ref);
    if (had !== undefined && !had.mover.removed && had.mover.vessel.parts[had.index] === had.part && had.mover.vessel.crafts[had.part.craft]?.craftId === ref.craft) return had;
    for (const mover of movers) {
      const { crafts, parts } = mover.vessel;
      const craft = crafts.findIndex((c) => c.craftId === ref.craft);
      if (craft < 0) continue;
      const index = parts.findIndex((p) => p.craft === craft && p.instanceId === ref.part);
      if (index < 0) continue;
      const is = { mover, part: parts[index]!, index };
      this.found.set(ref, is);
      return is;
    }
    return null;
  }

  at(ref: FrameRef, sub: number): FrameState | null {
    if (ref.kind === 'orbit') return ref.body === this.host.bodyId ? STARS : null;
    if (ref.kind === 'body') return ref.body === this.host.bodyId ? this.body(sub) : null;
    const is = this.moverOf(ref);
    if (is === null) return this.host.built(ref, sub);
    const from = this.of(is.mover, sub);
    if (from === null) return null;
    // (Each who rides a deck goes through the whole tick by themselves, and asks for the same again.)
    if (sub >= 0 && ref.joint !== undefined && this.host.placedBy(is.part, ref.joint, by)) {
      let all = this.known.get(ref);
      if (all === undefined) this.known.set(ref, (all = []));
      const had = all[sub];
      if (had !== undefined && had.from === from && same(had.by, by)) return had.at;
      const at = placedOn(from, this.host.place(is.part, ref.joint, sub));
      all[sub] = { from, by: by.slice(), at };
      return at;
    }
    // (Everybody who rides one deck asks for it at the same instant.)
    const had = this.states.get(ref);
    if (had !== undefined && had.from === from) return had.at;
    const at = placedOn(from, this.host.place(is.part, ref.joint, sub));
    this.states.set(ref, { from, at });
    return at;
  }

  /** Where a member itself is: as it was stepped, or where what it is held on takes it. */
  of(mover: M, sub: number, deep = 0): FrameState | null {
    const { hold } = mover.vessel;
    if (hold !== null && hold.frame.kind === 'part') {
      if (deep > DEEPEST) return null;
      const on = this.moverOf(hold.frame);
      const under = on === null ? this.host.built(hold.frame, sub) : this.of(on.mover, sub, deep + 1);
      if (under === null) return null;
      const f = on === null ? under : placedOn(under, this.host.place(on.part, hold.frame.joint, sub));
      return onto(f, hold);
    }
    // (What lies moored is moved by the sea: it is followed as if it were under way.)
    if (hold !== null && hold.frame.kind === 'body' && hold.frame.body !== '' && hold.kind !== 'moored') return onto(this.body(sub), hold);
    const { track } = mover;
    return track !== null && track.tick === this.host.now.tick ? track.at(sub) : null;
  }

  private body(sub: number): FrameState {
    const { q, spin } = this.host.now;
    const r = turnedBy(q, spin, sub * SUB);
    return { o: NOWHERE, r, v: NOWHERE, w: quat.rotateInv(r, spin) };
  }
}

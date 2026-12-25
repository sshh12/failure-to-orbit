/** THE FRAME TABLE OF THE SESSION: the small numbers that poses are stated in, and what each stands for; and where each frame is drawn. */
import type { FrameRef, FrameSource, FrameState, Motion } from '@/core/contracts/frames';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { FramesMessage } from '@/core/contracts/wire';
import { jointPose } from '@/core/form/pose';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { utOfTick } from '@/sim/clock';
import type { BodyFrames } from '@/sim/island';
import { channelsOf } from '@/sim/modules';
import type { PartRuntime, Vessel } from '@/sim/vessel';
import type { Handlers } from './handlers';
import { carried, placed } from './tracks';

export class FrameTable {
  private readonly held = new Map<number, FramesMessage['entries'][number]>();

  /** Null: a number that was not told. 0 is the orbit frame of whatever body the thing is about, and is no entry. */
  ref(index: number): FrameRef | null {
    return this.held.get(index)?.ref ?? null;
  }

  /** The place in the frame that small coordinates count from. */
  anchor(index: number): Vec3 | null {
    return this.held.get(index)?.anchor ?? null;
  }

  /** Another session has numbers of its own. */
  clear(): void {
    this.held.clear();
  }

  readonly handlers: Handlers = {
    // (A number that is told again stands for something else from here on: whatever used it comes after.)
    frames: (m) => m.entries.forEach((e) => this.held.set(e.index, e)),
  };
}

type PartRef = Extract<FrameRef, { kind: 'part' }>;

/** A frame about a body, in the axes of that body that do not turn. */
export interface Drawn {
  bodyId: string;
  state: FrameState;
}
/** Where a part is drawn at the viewer's tick; null: it is no craft this one draws. */
export type PartDrawn = (ref: PartRef) => Drawn | null;

export const partOf = (vessel: Vessel, ref: PartRef): PartRuntime | undefined => vessel.parts.find((p) => p.instanceId === ref.part && vessel.crafts[p.craft]!.craftId === ref.craft);

/** The frame of a part of a vessel that moves as `m` says, or of a piece of the part that moves by itself; null: the vessel has no such part. */
export function partFrame(vessel: Vessel, ref: PartRef, m: Motion): FrameState | null {
  const part = partOf(vessel, ref);
  if (part === undefined) return null;
  let own = { p: part.pos, q: part.rot };
  const form = part.def.form;
  if (ref.joint !== undefined && form?.joints.some((j) => j.id === ref.joint)) {
    const inner = jointPose(form, ref.joint, channelsOf(part), { p: v3.zero(), q: quat.identity() });
    own = { p: v3.add(own.p, quat.rotate(own.q, inner.p)), q: quat.mul(own.q, inner.q) };
  }
  const at = placed({ o: m.p, r: m.q, v: m.v, w: m.w }, { ...own, v: v3.zero(), w: v3.zero() });
  return { o: at.p, r: at.q, v: at.v, w: at.w };
}

/**
 * WHERE EVERY FRAME IS DRAWN: the body turned to the viewer's tick, a part where whoever draws its craft has it. What moves on a frame
 * is put on this, so whatever error the frame is drawn with, the thing has the same.
 */
export class DrawnFrames implements FrameSource {
  constructor(
    private readonly bodies: BodyFrames,
    private readonly owners: readonly PartDrawn[],
    /** The tick everything is drawn at now. */
    public tick = 0,
  ) {}

  /** The turning body at a tick. */
  bodyAt(bodyId: string, tick: number): FrameState {
    const r = this.bodies.orientAt(bodyId, utOfTick(tick));
    return { o: v3.zero(), r, v: v3.zero(), w: quat.rotateInv(r, this.bodies.info(bodyId).spin) };
  }

  drawn(ref: FrameRef): Drawn | null {
    if (ref.kind === 'body') return { bodyId: ref.body, state: this.bodyAt(ref.body, this.tick) };
    if (ref.kind === 'orbit') return { bodyId: ref.body, state: { o: v3.zero(), r: quat.identity(), v: v3.zero(), w: v3.zero() } };
    for (const owner of this.owners) {
      const d = owner(ref);
      if (d !== null) return d;
    }
    return null;
  }

  /** The frame at another tick than the one it is drawn at: a part went over its body as it does now. */
  near(ref: FrameRef, tick: number): FrameState | null {
    if (ref.kind === 'body') return this.bodyAt(ref.body, tick);
    const d = this.drawn(ref);
    if (d === null || ref.kind === 'orbit' || tick === this.tick) return d?.state ?? null;
    return carried(d.state, this.bodyAt(d.bodyId, this.tick), this.bodyAt(d.bodyId, tick), (tick - this.tick) / TICKS_PER_SECOND);
  }

  at(ref: FrameRef, sub: number): FrameState | null {
    return this.near(ref, this.tick + sub / 4);
  }
}

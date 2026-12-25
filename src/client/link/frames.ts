/** THE FRAME TABLE OF THE SESSION: the small numbers that poses are stated in, and what each stands for. */
import type { FrameRef } from '@/core/contracts/frames';
import type { FramesMessage } from '@/core/contracts/wire';
import type { Vec3 } from '@/core/math/vec3';
import type { Handlers } from './handlers';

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

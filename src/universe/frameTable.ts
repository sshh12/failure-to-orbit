/**
 * THE FRAME TABLE OF ONE SESSION: the small numbers that set-points, members, people and near things state their frames by. A number is
 * told (`FramesMessage`) before anything uses it; 0 is the orbit frame of the session's body and is never told.
 */
import type { FrameRef } from '@/core/contracts/frames';
import { FRAME_NUMBERS, type FramesMessage } from '@/core/contracts/wire';

const nameOf = (ref: FrameRef): string => (ref.kind === 'part' ? `${ref.craft}/${ref.part}/${ref.joint ?? ''}` : `${ref.kind}:${ref.body}`);

export class FrameTable {
  /** By name: the number, the one used longest ago first. */
  private readonly held = new Map<string, number>();
  private fresh: FramesMessage['entries'] = [];

  /** The number of a frame; one that has none yet gets the next, or that of the frame used longest ago. */
  numberOf(ref: FrameRef): number {
    if (ref.kind === 'orbit') return 0;
    const name = nameOf(ref);
    let n = this.held.get(name);
    if (n !== undefined) this.held.delete(name);
    else {
      n = this.held.size + 1;
      if (n >= FRAME_NUMBERS) {
        const [oldest, freed] = this.held.entries().next().value!;
        this.held.delete(oldest);
        n = freed;
      }
      this.fresh.push({ index: n, ref, anchor: null });
    }
    this.held.set(name, n);
    return n;
  }

  /** The numbers given since the last call, to be sent before what uses them; null when there are none. */
  take(): FramesMessage | null {
    if (this.fresh.length === 0) return null;
    const entries = this.fresh;
    this.fresh = [];
    return { type: 'frames', entries };
  }

  /** The client begins anew and knows no number. */
  clear(): void {
    this.held.clear();
    this.fresh = [];
  }
}

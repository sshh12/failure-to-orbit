/**
 * THE MOVING PIECES OF SOMETHING NEAR, drawn at the time the thing is drawn at: what is said of them (src/sim/modules/told.ts) is kept with
 * its tick, and between two of them a door is on its way. What is said of a structure that is not here yet waits for it.
 */
import { hearPieces, piecesBetween, showPieces } from '@/sim/modules/told';
import type { Vessel } from '@/sim/vessel';

/** Kept of each thing. */
const KEPT = 32;
/** What is said to have moved did so within this many ticks. */
const MOVED_IN = 12;

export class Pieces {
  /** What nobody could read yet, as it came. */
  private unread: { tick: number; said: Uint8Array }[] = [];
  private stood: { tick: number; at: Float64Array }[] = [];
  private of: Vessel | null = null;

  /** `said`: bytes of the link, which are its own again when this returns. `vessel`: the structure they are of; null: it is not here yet. */
  hear(vessel: Vessel | null, said: Uint8Array, tick: number): void {
    this.unread.push({ tick, said: said.slice() });
    if (this.unread.length > KEPT) this.unread.shift();
    if (vessel !== null) this.read(vessel);
  }

  /** The structure is here, or it is another from now on: on one of the same parts they stand as they stood. */
  read(vessel: Vessel): void {
    const { of } = this;
    if (of !== null && (of.parts.length !== vessel.parts.length || of.parts.some((p, i) => p.def !== vessel.parts[i]!.def))) this.stood = [];
    this.of = vessel;
    for (const { tick, said } of this.unread) {
      const last = this.stood[this.stood.length - 1];
      const at = hearPieces(vessel, said, last?.at ?? null);
      if (at === null || (last !== undefined && tick <= last.tick)) continue;
      if (last !== undefined && last.tick < tick - MOVED_IN) this.stood.push({ tick: tick - MOVED_IN, at: last.at });
      this.stood.push({ tick, at });
    }
    this.unread = [];
    if (this.stood.length > KEPT) this.stood.splice(0, this.stood.length - KEPT);
  }

  /** They are shown where they stood at a tick, which may lie inside one. */
  show(tick: number): void {
    const { of, stood } = this;
    if (of === null || stood.length === 0) return;
    let i = stood.length - 1;
    while (i > 0 && stood[i]!.tick > tick) i--;
    const [a, b] = [stood[i]!, stood[i + 1]];
    showPieces(of, b === undefined || tick <= a.tick ? a.at : piecesBetween(of, a.at, b.at, (tick - a.tick) / (b.tick - a.tick)));
  }
}

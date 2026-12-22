/**
 * THE ENDS OF FOLLOWINGS, WATCHED WHERE THE ISLANDS ARE STEPPED (the lead's decision of
 * 2026-12-15, point 1: "the last outcome of a member before the island's word on it goes null (the end of a following)
 * ... is reliable and in order").
 *
 * THE ISLAND's WORD ON A MEMBER is `Island.contactTolerance(vesselId)`: non-null while the island follows the member
 * through a contact (it judges the member against what a replica holds of it, within the outcome tolerances), null when
 * it does not - and after a following ends a replica that was sent the member's last outcome holds the member to the bit
 * (the island puts right once, exactly, a member that leaves a contact otherwise, src/sim/island `contactOutcomes`). So
 * THAT LAST OUTCOME ENDS WHAT THE MEMBER WAS for a replica, and a session's budget sends it as a RECORD
 * (src/net/session/budget.ts, "RECORDS AND POSITIONS"), never replaced by a later one and never held for seconds.
 *
 * THE RULE, read at every advance of an island (the host's taps, `HostListener.ops` and `advanced`), in the island's own
 * state after the step:
 *   - an `outcome` operation of a member WHILE THE WORD ON IT IS NON-NULL: the following goes on; the outcome is the last
 *     of it so far (kept: `pending`);
 *   - an `outcome` operation of a member whose word is NULL and that had a pending one: THIS ONE ENDS THE FOLLOWING (the
 *     island told the member once more as it left the contact) - a mark;
 *   - at the end of an advance, a member with a pending outcome whose word is NULL (it left the contact where a replica
 *     held it to the bit, with no outcome of its own; it left the island, or the island closed): ITS PENDING OUTCOME ENDS
 *     THE FOLLOWING - a mark, made after the outcome was reported (the session promotes it where it still waits:
 *     `DownstreamBudget.promote`).
 * An outcome of a member the island never followed (a threshold of a member in no contact) ends nothing: it is a record
 * or a position by what it is (the session's rule, src/net/session/server.ts `RECORD_KINDS`).
 *
 * The marks of a pass are told to EVERY session of the shard before its frame (`ShardCore.partOf`, link message
 * `closing`): a session that never had the outcome ignores the mark. A handful a flight; one pass's at most.
 */
import type { AppliedOp } from '@/sim/island';
import { islandNumber } from '@/universe/messages';

/** An outcome that ends a following: the island's number on the wire (`islandNumber`), the member, the outcome's stamp. */
export interface ClosingMark {
  island: number;
  vesselId: string;
  tick: number;
}

/** What the watch reads of an island: its word on a member (null: not followed, or not a member). */
export interface FollowedIsland {
  contactTolerance(vesselId: string): unknown;
}

export class ClosingWatch {
  /** By island: each member's last outcome while the island's word on it was non-null, by its stamp. */
  private readonly pending = new Map<string, Map<string, number>>();
  private marks: ClosingMark[] = [];
  /** Marks made in all (a count for the shard's metrics and the cases). */
  made = 0;

  constructor(private readonly islandOf: (islandId: string) => FollowedIsland | null) {}

  /** The host's `ops` tap: the operations of one advance of `islandId`, in order. */
  ops(islandId: string, ops: readonly AppliedOp[]): void {
    let island: FollowedIsland | null | undefined;
    for (const o of ops) {
      if (o.body.op !== 'outcome') continue;
      island ??= this.islandOf(islandId);
      const followed = island !== null && island.contactTolerance(o.vesselId) !== null;
      let p = this.pending.get(islandId);
      if (followed) {
        if (!p) this.pending.set(islandId, (p = new Map()));
        p.set(o.vesselId, o.tick);
      } else if (p?.delete(o.vesselId)) this.mark(islandId, o.vesselId, o.tick);
    }
  }

  /** The host's `advanced` tap: the end of one advance of `islandId` (its word read on every member that has a pending outcome). */
  advanced(islandId: string): void {
    const p = this.pending.get(islandId);
    if (!p || p.size === 0) return;
    const island = this.islandOf(islandId);
    for (const [vesselId, tick] of p) {
      if (island !== null && island.contactTolerance(vesselId) !== null) continue;
      p.delete(vesselId);
      this.mark(islandId, vesselId, tick);
    }
  }

  /** The island was dropped (the host's `islandClosed`): every pending outcome of it ends its following. */
  closed(islandId: string): void {
    const p = this.pending.get(islandId);
    this.pending.delete(islandId);
    if (p) for (const [vesselId, tick] of p) this.mark(islandId, vesselId, tick);
  }

  /** The marks made since the last call. */
  take(): ClosingMark[] {
    const out = this.marks;
    this.marks = [];
    return out;
  }

  private mark(islandId: string, vesselId: string, tick: number): void {
    this.marks.push({ island: islandNumber(islandId), vesselId, tick });
    this.made++;
  }
}

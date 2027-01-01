/**
 * ONE RULE FOR LEAVING A CRAFT, WHEREVER IT IS LEFT FROM (the lead's word of 2026-12-08 on B33 of
 * docs/qa/v2/trailer-platform-feedback.md: the pad board kept "Taken · by a briefing" after a craft that never flew
 * was left).
 *
 * The camera rises back to the menu from two places: from the flight (the flight menu's Leave, the shell's `leave`
 * intent) and from a transit turned round (the shell's `riseBack`: its "Back to the menu" after the hold, a place in
 * the queue, a refusal, an end the universe said). Until this rule only the first left the seat: a transit turned
 * round after its seat had landed glided back and kept it, so the pad stayed reserved for a craft nobody was flying
 * to until the hold ran out or the next launch rolled it back. Now, wherever the camera rises from, a seat the
 * session holds there is LEFT BY THE ONE COMMAND THE LEAVE TAKES (`UniverseCommands.detach`), and what then happens to
 * the craft is the universe's (src/universe/sessions.ts `leaveSeat`): one its pilot never reached is rolled back to the
 * hangar and its pad is free at once, one that stands on its pad stays there ready, one that flew stays where it is.
 */
import type { UniverseCommands } from '@/core/contracts/session';
import type { SimSnapshot } from '@/core/contracts/sim';

/** Where the camera rises back from: the flight (the flight menu's Leave) or a transit (the shell's `riseBack`, with its reason; 'skip' only hurries the transit on). */
export type RiseFrom = { kind: 'leave' } | { kind: 'riseBack'; reason: string | null };

/**
 * The seat to leave as the camera rises back, or null for none. `activeVesselId`: the seat the session holds now
 * (the frame's snapshot); `transitSeat`: the seat the transit was flying to, once the shell acknowledged it (null
 * before, and outside a transit).
 *
 * - The flight menu's Leave leaves the seat the session holds.
 * - A transit turned round leaves the seat it was flying to, when the session still holds it: that craft was never
 *   flown (the hand-over is the first moment the player has it). A transit turned round before its seat landed (a
 *   place in the queue, a refusal) has none to leave; the session's request is the shell's to withdraw.
 * - 'skip' turns nothing round.
 */
export function seatToLeave(from: RiseFrom, activeVesselId: string | null, transitSeat: string | null): string | null {
  if (activeVesselId === null) return null;
  if (from.kind === 'leave') return activeVesselId;
  if (from.reason === 'skip') return null;
  return transitSeat !== null && transitSeat === activeVesselId ? activeVesselId : null;
}

/** The player is in the world: in a craft's seat, or on their own feet beside it, which a Leave takes them out of as well. */
export const isThere = (s: SimSnapshot): boolean => s.activeVesselId !== null || s.viewer?.person != null;

/** Leave the session's seat (the Leave's own command); a refusal or a failure is reported in words, never thrown. Resolves when the universe has answered. */
export function leaveSeat(universe: Pick<UniverseCommands, 'detach'>, report: (message: string) => void): Promise<void> {
  return universe.detach().then(
    (r) => {
      if (!r.ok) report(`the seat could not be left: ${r.reason ?? 'no reason given'}`);
    },
    (e: unknown) => report(`the seat could not be left: ${e instanceof Error ? e.message : String(e)}`),
  );
}

/** What a player reads while their session is on its way. `watches`: they only look on. */
export const joiningWords = (vesselId: string | null, watches = false): string => (watches ? 'Opening the view' : vesselId === null ? 'Waiting for the ground to stand on' : 'Joining your ship');

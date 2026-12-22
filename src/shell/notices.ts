/**
 * What the universe states as a KIND, in the player's words. The server sends no sentence for these (lead
 * decision F12 of 2026-12-01; the wire's `LaunchDelay`, `RemovedShip` and the directory's `ExpiryView`): why a
 * launch-queue estimate grew, what was removed while the owner had no session, and how a ship is kept while its
 * owner is online. Every number in a sentence is a field of the rules document in force.
 */
import type { ExpiryView, LaunchDelay, RemovedShip, ShipDamage, UniverseRules } from '@/core/contracts/net';
import type { NumberFormat } from './format';
import { formatReach, formatSpan, isNever } from './rulesView';

type Fmt = Pick<NumberFormat, 'number'>;
/** A no-break space: a number and its unit stay on one line (as rulesView.ts writes them). */
const NBSP = ' ';
const spans = (fmt: Fmt) => (seconds: number): string => formatSpan(seconds, (x, d = 0) => fmt.number(x, d));

const DELAY_CAUSE: Record<LaunchDelay['kind'], string> = {
  padOccupied: 'The craft on the pad is still there',
  stayExtended: 'The craft on the pad has extended its stay',
  padWithdrawn: 'A pad of this size was taken out of use',
};

/**
 * Why the launch queue's estimate is longer than the plan ("The craft on the pad is still there: up to 2 min
 * more."), or null while the estimate is the planned one. The seconds are what the reason ADDS, an upper bound:
 * "up to", never a promise. A reason that adds under a second states the cause alone.
 */
export function delayWords(reason: LaunchDelay | null | undefined, fmt: Fmt): string | null {
  if (!reason) return null;
  const cause = DELAY_CAUSE[reason.kind];
  // A kind this build does not know is a newer layout of the wire: the menu was told THAT the wait grew, not why.
  if (cause === undefined) return 'The wait has grown.';
  if (!Number.isFinite(reason.seconds) || reason.seconds < 1) return `${cause}.`;
  // An upper bound is rounded UP: whole seconds under two minutes, whole minutes from there ("up to 3 min" for 140 s).
  const bound = reason.seconds < 120 ? Math.ceil(reason.seconds) : Math.ceil(reason.seconds / 60) * 60;
  return `${cause}: up to ${spans(fmt)(bound)} more.`;
}

/** A length of a minute or more in whole units of the kind `formatSpan` words it in (minutes, hours, days, years), rounded down. */
function wholeSpan(s: number, fmt: Fmt): string {
  const unit = s < 2 * 3600 ? 60 : s < 2 * 86400 ? 3600 : s < 2 * 365.25 * 86400 ? 86400 : 365.25 * 86400;
  return spans(fmt)(Math.max(1, Math.floor(s / unit)) * unit);
}

/** How long ago, coarse and in whole units, rounded down: "just now", "a minute ago", "40 min ago", "3 days ago" (for three days and five hours). */
export function agoWords(wallMs: number, nowWallMs: number, fmt: Fmt): string {
  const s = Math.max(0, (nowWallMs - wallMs) / 1000);
  if (s < 60) return 'just now';
  if (s < 120) return 'a minute ago';
  return `${wholeSpan(s, fmt)} ago`;
}

/** One removed craft as My Ships states it: when, and why in one sentence with the rule's own numbers. */
export interface RemovedWords {
  /** "3 days ago". */
  ago: string;
  /** The reason as a short label for the row ("Not visited in time"). */
  label: string;
  /** The reason as a sentence. */
  why: string;
}

/** What was removed while the owner was away: when and why (a removal is shown as such, with its reason). */
export function removedWords(r: Pick<RemovedShip, 'reason' | 'removedWallMs'>, nowWallMs: number, rules: UniverseRules, fmt: Fmt): RemovedWords {
  const span = spans(fmt);
  const e = rules.expiry;
  const p = rules.pads;
  const reach = (m: number): string => formatReach(m, (x, d = 0) => fmt.number(x, d));
  const ago = agoWords(r.removedWallMs, nowWallMs, fmt);
  switch (r.reason) {
    case 'expired': {
      // (It stopped being the player's then; it is removed later, and may still be seen in its orbit until it is.)
      if (isNever(e.craftRetention)) return { ago, label: 'Not visited in time', why: 'Its time in this universe ran out.' };
      const left = e.unownedCraftRetention - (nowWallMs - r.removedWallMs) / 1000;
      const since = isNever(e.unownedCraftRetention) ? 'It stays where it was.' : left > 0 ? `It is removed in ${wholeSpan(left, fmt)}, or later if it is docked to a ship somebody owns.` : `It was removed ${span(e.unownedCraftRetention)} after that, unless it is docked to a ship somebody owns.`;
      return { ago, label: 'Not visited in time', why: `You had not visited for ${span(e.craftRetention)}, and from then on it was no longer yours. ${since}` };
    }
    case 'pressure':
      return { ago, label: 'Removed for space', why: `The universe was nearly full. Above ${fmt.number(e.pressureStart * 100)}${NBSP}% of its ${fmt.number(e.lobbyObjectCap)} stored objects, the ships of pilots who have been away longest go first.` };
    case 'limit':
      return { ago, label: 'Over a storage limit', why: `It was over a limit on stored objects (${fmt.number(e.debrisPerAccount)} pieces of debris a pilot, ${fmt.number(e.unownedPerSoi)} unowned objects around one body): the oldest go first.` };
    case 'rolledBack':
      // The wire states THAT it was rolled back, not which of the pad's clocks ran out (the longest stay, the hold
      // of a seat nobody flew to, the grace of a lost connection): the sentence states the rule, and guesses none (review 2, N9).
      return { ago, label: 'Rolled back from its pad', why: `It was rolled back from its pad to the hangar, and the pad went to the next launch. A pad is a pilot's for ${span(p.maxStay)} at most, and a craft nobody is flying is not kept on one.` };
    case 'recovered':
      return { ago, label: 'Recovered by the range', why: `It lay at rest inside a pad's safety zone for ${span(p.restRecoveryTime)}, and the range recovered it to open the pad.` };
    case 'lost':
      return { ago, label: 'Lost in deep space', why: `It flew more than ${reach(e.lostDistance)} from the centre of the system and was lost.` };
    case 'burnedUp':
      return { ago, label: 'Burned up', why: 'It came down into the atmosphere while you were not aboard, and the heat destroyed it.' };
    case 'impact':
      return { ago, label: 'Destroyed on impact', why: 'It crashed into the surface while you were not aboard. Nothing that is left of it can be flown.' };
    case 'collision':
      return { ago, label: 'Destroyed in a collision', why: 'It collided with another craft, or a piece of one, while you were not aboard. Nothing that is left of it can be flown.' };
    case 'crewLost':
      return { ago, label: 'Lost its crew', why: 'Its crew did not survive while you were not aboard, and it cannot be flown without one.' };
    case 'destroyed':
      return { ago, label: 'Broke up', why: 'It broke up while you were not aboard. Nothing that is left of it can be flown.' };
    case 'unreadable':
      return { ago, label: 'Could not be read back', why: 'After a restart the server could not read this ship as it was saved. What was saved is kept for the operator, but the ship is no longer in the universe.' };
    default:
      // A reason of a newer wire than this page knows (review 2, N8: without this the row's text threw on every tick).
      return { ago, label: 'Removed', why: 'The universe removed it. This version of the game does not know the reason it gave.' };
  }
}

/** What broke parts off a ship that can still be flown, while its owner was not aboard. */
export function damageWords(d: ShipDamage, nowWallMs: number, fmt: Fmt): string {
  const ago = agoWords(d.wallMs, nowWallMs, fmt);
  switch (d.cause) {
    case 'burnedUp':
      return `Parts of it burned away in the atmosphere ${ago}.`;
    case 'collision':
      return `It lost parts ${ago}: it collided with another craft, or a piece of one.`;
    case 'impact':
      return `It lost parts ${ago}: it came down hard on the surface.`;
    case 'destroyed':
      return `Parts of it broke off ${ago}.`;
  }
}

/** The removed craft newest first (the wire states them oldest first; a list handed over in any order reads the same). */
export function newestFirst<T extends Pick<RemovedShip, 'removedWallMs'>>(removed: readonly T[]): T[] {
  return removed.map((r, i) => ({ r, i })).sort((a, b) => b.r.removedWallMs - a.r.removedWallMs || a.i - b.i).map((x) => x.r);
}

/** How a ship is kept, as the right-hand value of its row: the time left, or why no date counts now. */
export interface KeptWords {
  value: string;
  caption: string;
  /** The last day: the value takes the warning colour. */
  soon: boolean;
}

/**
 * The store's expiry view of one of the player's ships, in short. A date is a time left ("13 days · kept for";
 * in its last day "22 h · left · expires soon"). No date: the store says why none counts, by its rule: in flight
 * ('attended'), on a pad ('pads'), or, for a ship kept by its owner's visits, that the owner is ONLINE (the
 * directory states no date while a session of the owner exists; it counts from the session's end). Under rules
 * that never remove a ship there is no end date at all.
 */
export function keptWords(expiry: ExpiryView, nowWallMs: number, rules: UniverseRules, fmt: Fmt): KeptWords {
  if (expiry.atWallMs !== null) {
    const left = Math.max(0, (expiry.atWallMs - nowWallMs) / 1000);
    const soon = left < 86400;
    return { value: spans(fmt)(left), caption: soon ? 'left · expires soon' : 'kept for', soon };
  }
  if (expiry.rule === 'attended') return { value: 'Kept', caption: 'while it is flown', soon: false };
  if (expiry.rule === 'pads') return { value: 'Kept', caption: 'while on its pad', soon: false };
  if ((expiry.rule === 'craftRetention' || expiry.rule === 'pressureFloor') && !isNever(rules.expiry.craftRetention)) {
    // A single craft is kept by its own owner, who is the player reading this; an assembly names whose visits keep it.
    return { value: 'Kept', caption: expiry.protectedBy !== null ? 'while an owner is online' : 'while you are online', soon: false };
  }
  return { value: 'Kept', caption: 'no end date', soon: false };
}

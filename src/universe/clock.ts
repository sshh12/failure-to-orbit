/**
 * Clocks: the closed-form schedule on directory up-time, the four kinds, and the
 * small operations every rule is built from. A clock decides only WHICH TICK its members are at; nothing
 * here knows what a vessel does at that tick.
 *
 *   tick(up)      = min(untilTick, tick0 + floor(rate x 120 x (up - anchorUpMs) / 1000))      (`clockTickAt`)
 *   committed(up) = the tick nothing can be taken back from: the schedule itself at or below the physics
 *                   warp; above it, on a private clock, the schedule `stopWindow` of up-time ago, never
 *                   below the anchor tick (U7: a stop stamped T lands at max(T, committed)).
 *
 * A change of rate or of `untilTick` RE-ANCHORS the schedule at a tick and an up-time, so the schedule never
 * depends on when a timer was processed.
 */
import type { AccountId, PrincipalId } from '@/core/contracts/ids';
import type { ClockKind, ClockState, TimeLimit, UniverseRules } from '@/core/contracts/net';
import { clockTickAt, clockUpMsAt } from '@/core/contracts/universe';
import { byPrincipal, msOf, type ClockRec, type MemberRec, type ProposalRec } from './records';

export function newClock(id: string, kind: ClockKind, tick0: number, anchorUpMs: number, rate: number, host: PrincipalId | null): ClockRec {
  return {
    id,
    kind,
    tick0,
    anchorUpMs,
    rate,
    untilTick: null,
    limitedBy: null,
    host,
    leadTicks: 0,
    requestedRate: rate,
    members: new Map(),
    vessels: new Set(),
    proposals: [],
    acceptedBy: new Set(),
    clearedTo: null,
    stopAtTick: null,
    behind: false,
    behindOf: null,
    behindRate: null,
    untilWhy: null,
    unpaced: false,
    revision: 0,
  };
}

/** The schedule of a clock: what its closed form reads (a pending change of rate included). */
export type ClockSchedule = Readonly<Pick<ClockRec, 'kind' | 'tick0' | 'anchorUpMs' | 'rate' | 'untilTick' | 'pending'>>;

/** Where the schedule stands at `upMs`. */
export const scheduleTick = (c: ClockSchedule, upMs: number): number => clockTickAt(c, upMs);

/** The committed tick of U7 (see the module comment). */
export function committedTick(c: ClockSchedule, upMs: number, rules: UniverseRules): number {
  if (c.kind !== 'private' || c.rate <= rules.time.physicsWarpMax) return clockTickAt(c, upMs);
  return clockTickAt(c, upMs - msOf(rules.time.stopWindow));
}

/** The up-time at which the schedule reads `tick`; null when it never does. */
export const upMsAtTick = (c: ClockSchedule, tick: number): number | null => clockUpMsAt(c, tick);

/**
 * Re-anchor the schedule: from `upMs` on it runs from `tick` at `rate` up to `untilTick`. A change of rate that was
 * pending is gone with the schedule it was a change of (the planner states one again where it keeps it: `planClock`).
 */
export function reanchor(c: ClockRec, upMs: number, tick: number, rate: number, untilTick: number | null, limitedBy: TimeLimit | null): void {
  c.tick0 = tick;
  c.anchorUpMs = upMs;
  c.rate = rate;
  delete c.pending;
  c.untilTick = untilTick !== null && untilTick < tick ? tick : untilTick;
  c.limitedBy = limitedBy;
  c.revision++;
}

/** The members a proposal is put to, its author among them. */
export const askedBy = (c: ClockRec, p: ProposalRec): MemberRec[] => [...c.members.values()].filter((m) => (p.company ? p.company.includes(m.principal) : p.ofVesselId !== null ? m.vesselId === p.ofVesselId : m.bound));

/** The clock as it travels (`ClockState` of net.ts): a member for everybody who acts, so an owner beside a goal of theirs is there twice, with a ship each. Callsigns and idleness are filled by the caller. */
export function clockState(c: ClockRec, callsignOf: (accountId: AccountId) => string, idleOf: (who: PrincipalId) => boolean): ClockState {
  const members = [...c.members.values()]
    .sort(byPrincipal)
    .map((m) => ({ accountId: m.accountId, callsign: callsignOf(m.accountId), vesselId: m.vesselId, bound: m.bound, requestedRate: m.requestedRate, accepted: m.accepted, idle: idleOf(m.principal) }));
  return {
    id: c.id,
    kind: c.kind,
    tick0: c.tick0,
    anchorUpMs: c.anchorUpMs,
    rate: c.rate,
    untilTick: c.untilTick,
    limitedBy: c.limitedBy,
    members,
    // (What two pilots in one ship ask each other concerns nobody else on the live clock: they have it as a prompt.)
    proposals: c.proposals.filter((p) => p.ofVesselId === null).map((p) => ({ id: p.id, kind: p.kind, fromAccountId: p.fromAccountId, fromCallsign: p.fromCallsign, rate: p.rate, toTick: p.toTick, expiresUpMs: p.expiresUpMs })),
    // (Protocol 11: the change of rate the planner decided and that is not yet in effect - its tick, its up-time, its rate - or
    // null; request universe-directory-49 B, `ClockRec.pending`.)
    pending: c.pending ? { ...c.pending } : null,
  };
}

/** A limit with its sentence. */
export const limit = (kind: TimeLimit['kind'], text: string, vesselIds: string[] = [], accountIds: string[] = []): TimeLimit => ({ kind, text, vesselIds, accountIds });

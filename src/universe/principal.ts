/**
 * WHO ACTS. A pilot of the directory is a principal: an account's own session, or one goal flown for the account. Each has
 * its own seat, clock and inputs, so everything that is done is keyed by the principal's id; whose rights, ships, friends and
 * notices count is answered by its account. Nobody reads which of the two it is out of an id: `kind` says it.
 */
import type { AccountId, GoalId, PersonId, PrincipalId } from '@/core/contracts/ids';
import type { UniverseCore } from './core';
import type { AccountRec, PilotRec } from './records';

export interface Principal {
  /** Of a session the id of its account, of a goal the id of the goal. */
  readonly principal: PrincipalId;
  /** Whose rights, quotas, friends and notices count. */
  readonly accountId: AccountId;
  readonly kind: 'session' | 'goal';
  /** The person who acts; a goal has none. */
  readonly person: PersonId | null;
}

/** The id an account's own session acts under. */
export const sessionId = (accountId: AccountId): PrincipalId => accountId as string;

/** Who acts under this id. An unknown one is a fault of the caller, never a stranger. */
export function principalOf(u: UniverseCore, id: PrincipalId): Principal {
  const p = u.pilots.get(id);
  if (!p) throw new Error(`universe: nobody acts as "${id}"`);
  return p;
}

/** The account's own session, connected or inside its grace. */
export function sessionOf(u: UniverseCore, accountId: AccountId): PilotRec | undefined {
  const p = u.pilots.get(sessionId(accountId));
  // (An account named in a message is a wish: the id of a goal is nobody's account.)
  return p?.kind === 'session' ? p : undefined;
}

/** Everybody who acts for an account now, by id. */
export function principalsOf(u: UniverseCore, accountId: AccountId): PilotRec[] {
  return [...u.pilots.values()].filter((p) => p.accountId === accountId).sort((a, b) => (a.principal < b.principal ? -1 : a.principal > b.principal ? 1 : 0));
}

/** A new pilot, seated nowhere. `connection`: the session's token; a goal is its own. */
export function newPilot(u: UniverseCore, who: Principal, connection: string): PilotRec {
  return { ...who, sessionId: connection, connected: true, lostUpMs: null, vesselId: null, station: 0, clockId: null, holding: false, lastInputUpMs: u.up, lastStampedTick: 0, flown: false, target: null, removedTold: 0 };
}

/**
 * A goal begins to act for its account. It is there until `endSeat` closes it: it has no link that could be lost, so no grace
 * of a restart or of a socket ends it. The account need not be online.
 */
export function openGoal(u: UniverseCore, goal: GoalId, accountId: AccountId): PilotRec {
  const there = u.pilots.get(goal);
  if (there?.kind === 'goal' && there.accountId === accountId) return there;
  if (there || u.accounts.has(goal)) throw new Error(`universe: the id "${goal}" is somebody else's`);
  if (!u.accounts.has(accountId)) throw new Error(`universe: no account "${accountId}"`);
  const pilot = newPilot(u, { principal: goal, accountId, kind: 'goal', person: null }, goal);
  pilot.asked = { timeMessageUpMs: [], cpuSpent: [], lastProposalUpMs: null };
  u.pilots.set(goal, pilot);
  return pilot;
}

/** The accounts of whoever acts under these ids. */
export const accountsOf = (u: UniverseCore, ids: Iterable<PrincipalId>): Set<AccountId> => new Set([...ids].flatMap((id) => u.pilots.get(id)?.accountId ?? []));

/**
 * What a pilot has asked of time lately. An owner's session and each of their goals ask for a ship of their own, so each has
 * the allowance of one pilot: a goal that climbs does not leave its owner without the warp keys.
 */
export const askedOf = (u: UniverseCore, pilot: PilotRec): Pick<AccountRec, 'timeMessageUpMs' | 'cpuSpent' | 'timeClimb' | 'lastProposalUpMs'> => pilot.asked ?? u.account(pilot.accountId);

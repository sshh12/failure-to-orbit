/**
 * WHOSE A CRAFT IS AND WHAT MAY BE DONE WITH IT, as the directory judges it. The question itself is `mayUse` (@/core/rights);
 * here is what it is asked about - the access of a craft now, who is in a party, which deed asks for which act - and the one
 * way an owner changes what is theirs. No other module of the directory compares an owner with somebody who acts.
 */
import type { Access, Owned, Use } from '@/core/contracts/assembly';
import { WORLD_OWNER, type AccountId, type CraftId, type OwnerId } from '@/core/contracts/ids';
import type { LendPolicy } from '@/core/contracts/net';
import { DEFAULT_ACCESS, WORLD_ACCESS, type Keep } from '@/core/contracts/things';
import { mayUse } from '@/core/rights';
import type { UniverseCore } from './core';
import { keepOfVessel } from './keep';
import { isCraft } from './kinds';
import type { Craft, VesselRec } from './records';

/**
 * Two accounts that are one party on one clock, by the word of both: each may be where the other is in time. (It says nothing
 * of what either may do with the other's things: that is `mayUse`, where the other is anybody.)
 */
export const linked = (u: UniverseCore, a: AccountId, b: AccountId): boolean => a === b || (u.accounts.get(a)?.links.has(b) === true && u.accounts.get(b)?.links.has(a) === true);

/** An account and everybody linked with it. */
export function partyOf(u: UniverseCore, accountId: AccountId | null): Set<AccountId> {
  const out = new Set<AccountId>();
  if (accountId === null) return out;
  out.add(accountId);
  for (const other of u.accounts.get(accountId)?.links ?? []) if (linked(u, accountId, other)) out.add(other);
  return out;
}

/** The accounts whose being seen keeps a thing, and who are told of it. */
export const ownersBehind = (owner: OwnerId): readonly AccountId[] => (owner === WORLD_OWNER ? [] : [owner]);

/** Why a vessel stays on the live clock whoever sits in it; null: it does not. The world's things are there for everybody, and everybody is in the present. */
export function staysInThePresent(rec: Readonly<Pick<VesselRec, 'crafts'>>): string | null {
  const thing = rec.crafts.find((c) => c.ownerId === WORLD_OWNER);
  if (!thing) return null;
  return `${thing.name} is the world's and stays in the present${rec.crafts.every((c) => c.ownerId === WORLD_OWNER) ? '' : ': let go of it first'}`;
}

/** The owner of a craft is one of these accounts, or there is nobody to ask: it is nobody's. (Nobody speaks for the world.) */
export const spokenFor = (owner: OwnerId | null, accounts: ReadonlySet<AccountId>): boolean => owner === null || accounts.has(owner);

/** The thing as it is judged now: past its date it is ownerless, `use` and `take` for anyone, until its owner is seen again. */
export function effectiveAccess(thing: Owned, keep: Pick<Keep, 'claimableAtWallMs'>, wallMs: number): Owned {
  const lapsed = thing.owner !== WORLD_OWNER && keep.claimableAtWallMs !== null && keep.claimableAtWallMs <= wallMs;
  if (thing.owner !== null && !lapsed) return thing;
  return { owner: null, access: { use: 'anyone', take: 'anyone', edit: thing.access.edit } };
}

/** What the owner lets others do with a craft: their own word, else its vehicle's, else what is usual. */
export function accessOf(u: Pick<UniverseCore, 'defs'>, craft: Readonly<Pick<Craft, 'ownerId' | 'access' | 'vehicleId'>>): Access {
  if (craft.ownerId === WORLD_OWNER) return WORLD_ACCESS;
  return craft.access ?? u.defs.vehicles[craft.vehicleId]?.access ?? DEFAULT_ACCESS;
}

export function thingOf(u: UniverseCore, rec: VesselRec, craft: Craft): Owned {
  return effectiveAccess({ owner: craft.ownerId, access: accessOf(u, craft) }, keepOfVessel(u, rec), u.wall);
}

/** What is done with a craft, and the right each deed asks for. */
const ASKS = {
  /** Walk on it and in it, open its doors, sit where nothing moves, sleep, take a suit. */
  board: 'use',
  dock: 'use',
  /** A station that moves it: drive, sail, fly, hoist. */
  drive: 'take',
  tow: 'take',
  latch: 'take',
  /** Lift it, take it out of what it lies in, dispose of it. */
  lift: 'take',
  bringHome: 'take',
  engageGoal: 'take',
  pumpOut: 'take',
  /** Part something that is not one's own ship from it. */
  part: 'take',
  rename: 'edit',
  changeAccess: 'edit',
  scrap: 'edit',
  build: 'edit',
} as const satisfies Record<string, Use>;
export type Deed = keyof typeof ASKS;
export const DEEDS = Object.keys(ASKS) as Deed[];

export const may = (u: UniverseCore, accountId: AccountId, deed: Deed, rec: VesselRec, craft: Craft): boolean => mayUse(accountId, thingOf(u, rec, craft), ASKS[deed]);

/** The craft of a vessel an account flies from: its own first, then one it may take; null when there is none. */
export function craftToFly(u: UniverseCore, rec: VesselRec, accountId: AccountId): Craft | null {
  const flown = rec.crafts.filter((c) => c.command);
  return flown.find((c) => c.ownerId === accountId) ?? flown.find((c) => may(u, accountId, 'drive', rec, c)) ?? null;
}

/** What a craft lends to an assembly it is docked in, as its view states it. */
export function lentBy(u: UniverseCore, craft: Craft): LendPolicy {
  const { take } = accessOf(u, craft);
  return { lendAttitude: true, lendEngines: false, lendPropellant: take === 'anyone', helm: 'aboard' };
}

/** The row a craft is in, and the craft. */
export function findCraft(u: UniverseCore, craftId: CraftId): { rec: VesselRec; craft: Craft } | null {
  const at = u.carriers.of(craftId);
  const rec = at?.kind === 'vessel' ? u.vessels.get(at.vesselId) : undefined;
  const craft = rec?.crafts.find((c) => c.craftId === craftId);
  return rec && craft ? { rec, craft } : null;
}

export type Edited = { ok: true } | { ok: false; reason: string };
const NAME_MAX = 32;

/** An owner changes the name of a craft, or what others may do with it. All of it is done or nothing. */
export function editCraft(u: UniverseCore, accountId: AccountId, craftId: CraftId, change: { name?: string; access?: Access }): Edited {
  const refuse = (reason: string): Edited => ({ ok: false, reason });
  const found = findCraft(u, craftId);
  if (!found || !isCraft(u, found.craft)) return refuse('No such craft');
  const { rec, craft } = found;
  if (thingOf(u, rec, craft).owner === null) return refuse('It is nobody\'s: take it first');
  if (!may(u, accountId, 'rename', rec, craft)) return refuse('It is not yours to change');
  const name = change.name?.trim();
  if (name === '') return refuse('Give it a name');
  if (name !== undefined && name.length > NAME_MAX) return refuse('This name is too long');
  if (change.access) craft.access = { ...change.access };
  if (name !== undefined) craft.name = name;
  u.writeRow(rec);
  u.effect({ kind: 'owner', vesselId: rec.id });
  return { ok: true };
}

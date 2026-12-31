/**
 * WHOSE A CRAFT IS AND WHAT MAY BE DONE WITH IT, as the directory judges it. The question itself is `mayUse` (@/core/rights);
 * here is what it is asked about - the access of a craft now, who is in a party, which deed asks for which act - and the one
 * way an owner changes what is theirs. No other module of the directory compares an owner with somebody who acts.
 */
import type { Access, AccessLevel, Owned, Use } from '@/core/contracts/assembly';
import { WORLD_OWNER, type AccountId, type CraftId, type OwnerId } from '@/core/contracts/ids';
import type { LendPolicy } from '@/core/contracts/net';
import { DEFAULT_ACCESS, WORLD_ACCESS, type Crew, type CrewView, type Keep } from '@/core/contracts/things';
import { crewView, mayUse, ownerAsked } from '@/core/rights';
import type { UniverseCore } from './core';
import { giveTo, keepOfVessel, slotRefusal } from './keep';
import { isCraft, kindOf } from './kinds';
import type { Craft, VesselRec } from './records';

/** The crews as the directory asks about them. */
export interface Crews extends CrewView {
  has(id: OwnerId): boolean;
  members(crew: OwnerId): readonly AccountId[];
  /** Everybody who is in a crew with an account, without the account. */
  mates(account: AccountId): readonly AccountId[];
}

export function crewsOf(crews: Iterable<Crew>): Crews {
  const all = [...crews];
  const byId = new Map(all.map((c) => [c.id, Object.keys(c.members).sort()]));
  return {
    ...crewView(all),
    has: (id) => byId.has(id),
    members: (crew) => byId.get(crew) ?? [],
    mates: (account) => [...new Set([...byId.values()].filter((m) => m.includes(account)).flat())].filter((m) => m !== account).sort(),
  };
}

/**
 * Two accounts whose clocks, launches and prepared vehicles are open to each other: friends by a link of both, or two of one
 * crew. (It says nothing of what either may do with the other's things: that is `mayUse`, where a friend is a stranger.)
 */
export function linked(u: UniverseCore, a: AccountId, b: AccountId): boolean {
  if (a === b) return true;
  return (u.accounts.get(a)?.links.has(b) === true && u.accounts.get(b)?.links.has(a) === true) || u.crews.share(a, b);
}

/** An account and everybody linked with it. */
export function partyOf(u: UniverseCore, accountId: AccountId | null): Set<AccountId> {
  const out = new Set<AccountId>();
  if (accountId === null) return out;
  out.add(accountId);
  for (const other of u.accounts.get(accountId)?.links ?? []) if (linked(u, accountId, other)) out.add(other);
  for (const mate of u.crews.mates(accountId)) out.add(mate);
  return out;
}

/** The accounts whose being seen keeps a thing, and who are told of it. */
export const ownersBehind = (u: UniverseCore, owner: OwnerId): readonly AccountId[] => (owner === WORLD_OWNER ? [] : u.crews.has(owner) ? u.crews.members(owner) : [owner]);

/** Why a vessel stays on the live clock whoever sits in it; null: it does not. The world's things are there for everybody, and everybody is in the present. */
export function staysInThePresent(rec: Readonly<Pick<VesselRec, 'crafts'>>): string | null {
  const thing = rec.crafts.find((c) => c.ownerId === WORLD_OWNER);
  if (!thing) return null;
  return `${thing.name} is the world's and stays in the present${rec.crafts.every((c) => c.ownerId === WORLD_OWNER) ? '' : ': let go of it first'}`;
}

/** One of these accounts speaks for the owner of a craft, or there is nobody to ask: it is nobody's. (Nobody speaks for the world.) */
export function spokenFor(u: UniverseCore, owner: OwnerId | null, accounts: ReadonlySet<AccountId>): boolean {
  if (owner === WORLD_OWNER) return false;
  const behind = owner === null ? [] : ownersBehind(u, owner);
  return behind.length === 0 || behind.some((a) => accounts.has(a));
}

/** The thing as it is judged now: past its date it is ownerless, `use` and `take` for anyone, until its owner is seen again. */
export function effectiveAccess(thing: Owned, keep: Pick<Keep, 'claimableAtWallMs'>, wallMs: number): Owned {
  const lapsed = thing.owner !== WORLD_OWNER && keep.claimableAtWallMs !== null && keep.claimableAtWallMs <= wallMs;
  if (thing.owner !== null && !lapsed) return thing;
  return { owner: null, access: { use: 'anyone', take: 'anyone', edit: thing.access.edit } };
}

/** What the owner lets others do with a craft: their own word, else its vehicle's, else what is usual for its kind. */
export function accessOf(u: Pick<UniverseCore, 'defs'>, craft: Readonly<Pick<Craft, 'ownerId' | 'access' | 'vehicleId'>>): Access {
  if (craft.ownerId === WORLD_OWNER) return WORLD_ACCESS;
  return craft.access ?? u.defs.vehicles[craft.vehicleId]?.access ?? DEFAULT_ACCESS[kindOf(u, craft.vehicleId) ?? 'spacecraft'];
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
  changeOwner: 'edit',
  scrap: 'edit',
  build: 'edit',
} as const satisfies Record<string, Use>;
export type Deed = keyof typeof ASKS;
export const DEEDS = Object.keys(ASKS) as Deed[];

export const may = (u: UniverseCore, accountId: AccountId, deed: Deed, rec: VesselRec, craft: Craft): boolean => mayUse(accountId, thingOf(u, rec, craft), ASKS[deed], u.crews);

/** The craft of a vessel an account flies from: its own first, then one it may take; null when there is none. */
export function craftToFly(u: UniverseCore, rec: VesselRec, accountId: AccountId): Craft | null {
  const flown = rec.crafts.filter((c) => c.command);
  return flown.find((c) => c.ownerId === accountId) ?? flown.find((c) => may(u, accountId, 'drive', rec, c)) ?? null;
}

/** What a craft lends to an assembly it is docked in, as its view states it. */
export function lentBy(u: UniverseCore, craft: Craft): LendPolicy {
  const { take } = accessOf(u, craft);
  return { lendAttitude: true, lendEngines: false, lendPropellant: take === 'anyone', helm: take === 'owner' ? 'owner' : 'crew' };
}

/** The row a craft is in, and the craft. */
export function findCraft(u: UniverseCore, craftId: CraftId): { rec: VesselRec; craft: Craft } | null {
  const at = u.carriers.of(craftId);
  const rec = at?.kind === 'vessel' ? u.vessels.get(at.vesselId) : undefined;
  const craft = rec?.crafts.find((c) => c.craftId === craftId);
  return rec && craft ? { rec, craft } : null;
}

/** On whose quota a craft is: its owner's, and a crew's craft on that of whoever placed it. One nobody is known to have placed goes to `otherwise`, the account that deals with it now. */
export const countsFor = (u: UniverseCore, craft: Craft, otherwise: AccountId): AccountId => craft.placedBy ?? (craft.ownerId === null || u.crews.has(craft.ownerId) ? otherwise : craft.ownerId);

export type Edited = { ok: true } | { ok: false; reason: string };
const NAME_MAX = 32;

/**
 * An owner changes the name, the access or the owner of a craft. An owner in a message is a wish (`ownerAsked`): one can keep
 * a craft or give it to a crew one is in, and nothing else, whatever the message says. All of it is done or nothing.
 */
export function editCraft(u: UniverseCore, accountId: AccountId, craftId: CraftId, change: { name?: string; access?: Access; owner?: OwnerId }): Edited {
  const refuse = (reason: string): Edited => ({ ok: false, reason });
  const found = findCraft(u, craftId);
  if (!found || !isCraft(u, found.craft)) return refuse('No such craft');
  const { rec, craft } = found;
  if (thingOf(u, rec, craft).owner === null) return refuse('It is nobody\'s: take it first');
  if (!may(u, accountId, 'rename', rec, craft)) return refuse('It is not yours to change');
  const name = change.name?.trim();
  if (name === '') return refuse('Give it a name');
  if (name !== undefined && name.length > NAME_MAX) return refuse('This name is too long');
  if (change.owner !== undefined) {
    const owner = ownerAsked(accountId, change.owner, u.crews);
    if (owner === null) return refuse('It can be yours or belong to a crew you are in');
    if (owner !== craft.ownerId) {
      // (Given to a crew it goes on counting for whoever it counted for: a crew is no way round a quota.)
      const counts = owner === accountId ? accountId : countsFor(u, craft, accountId);
      const full = counts === accountId && (craft.placedBy ?? craft.ownerId) !== accountId ? slotRefusal(u, accountId, craft.vehicleId) : null;
      if (full !== null) return refuse(full);
      giveTo(u, rec, craft, owner);
      if (owner !== accountId) {
        u.unindexOwners(rec);
        craft.placedBy = counts;
        u.indexOwners(rec);
        // (What was its owner's alone is not the lead's alone now: it was given to all of them.)
        const all = (level: AccessLevel): AccessLevel => (level === 'owner' ? 'crew' : level);
        if (craft.access) craft.access = { ...craft.access, use: all(craft.access.use), take: all(craft.access.take) };
      }
    }
  }
  if (change.access) craft.access = { ...change.access };
  if (name !== undefined) craft.name = name;
  u.writeRow(rec);
  u.effect({ kind: 'owner', vesselId: rec.id });
  return { ok: true };
}

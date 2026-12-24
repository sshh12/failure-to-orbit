/**
 * WHO MAY DO WHAT with a thing somebody owns. The session, the desk, the retention sweep and the HUD ask the same function,
 * so a button that is lit is a deed the server allows. Nobody else compares owner ids.
 */
import type { Access, AccessLevel } from './contracts/assembly';
import type { AccountId, CrewId, OwnerId } from './contracts/ids';
import type { Crew, CrewView, MayUse } from './contracts/things';

export const mayUse: MayUse = (account, thing, act, crews) => {
  const level = thing.access[act];
  // What nobody owns is taken first and changed then.
  if (thing.owner === null) return act !== 'edit' && level === 'anyone';
  if (level === 'anyone' || thing.owner === account) return true;
  const role = crews.role(thing.owner, account);
  if (role !== null) return level === 'crew' || role === 'lead';
  return level === 'crew' && crews.share(thing.owner, account);
};

const LEVELS: readonly AccessLevel[] = ['owner', 'crew', 'anyone'];

/** Who may use, take and edit a thing, in two bits each, `use` lowest. */
export const accessBits = (a: Access): number => LEVELS.indexOf(a.use) + 4 * LEVELS.indexOf(a.take) + 16 * LEVELS.indexOf(a.edit);

/** Null: bits that say nothing. */
export function accessOf(bits: number): Access | null {
  const use = LEVELS[bits & 3];
  const take = LEVELS[(bits >> 2) & 3];
  const edit = LEVELS[bits >> 4];
  return use && take && edit ? { use, take, edit } : null;
}

/** The owner somebody asks for, or null when it is not theirs to give: an account may own for itself and for a crew it is in, never for another player or for the world. */
export function ownerAsked(account: AccountId, wish: OwnerId | undefined, crews: CrewView): OwnerId | null {
  if (wish === undefined || wish === account) return account;
  return crews.role(wish, account) === null ? null : wish;
}

/** Answers about crews from their records: a server passes all of them, a client the ones it was sent, which are its own and enough for every question about itself. */
export function crewView(crews: Iterable<Crew>): CrewView {
  const byId = new Map<CrewId, Crew>();
  const of = new Map<AccountId, Set<CrewId>>();
  for (const c of crews) {
    byId.set(c.id, c);
    for (const member of Object.keys(c.members)) {
      const mine = of.get(member);
      if (mine) mine.add(c.id);
      else of.set(member, new Set([c.id]));
    }
  }
  return {
    role: (owner, account) => {
      const members = byId.get(owner)?.members;
      return members && Object.hasOwn(members, account) ? members[account]! : null;
    },
    share: (a, b) => {
      const theirs = of.get(b);
      for (const id of of.get(a) ?? []) if (theirs?.has(id)) return true;
      return false;
    },
  };
}

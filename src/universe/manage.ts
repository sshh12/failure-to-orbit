/** WHAT AN ACCOUNT ASKS OF THE DIRECTORY about whose a thing is: its name, who may use it, whose it is, what is nobody's, and the crews. Everything is judged here again, whatever a page showed. */
import { WORLD_OWNER, type AccountId } from '@/core/contracts/ids';
import type { ManageMessage } from '@/core/contracts/wire';
import { editCraft, findCraft, thingOf, type Edited } from './access';
import type { UniverseCore } from './core';
import { askCrew } from './crews';
import { giveTo, isClaimable, slotRefusal, takeOver } from './keep';
import { isCraft } from './kinds';
import { mayHave } from './prepared';

/** (A town, a scrapping and a vehicle made ready on a pad need more than the directory: whoever has it answers those.) */
export type OwnerAsk = Extract<ManageMessage['ask'], { kind: 'thing' | 'crew' | 'claim' }>;

export function manage(u: UniverseCore, account: AccountId, ask: OwnerAsk): Edited {
  switch (ask.kind) {
    case 'thing':
      return editCraft(u, account, ask.craft, ask);
    case 'crew':
      return askCrew(u, account, ask);
    case 'claim':
      return claimCraft(u, account, ask.craft);
  }
}

/** What nobody owns, or whose owners have not been seen for too long, is whoever's asks for it first. */
function claimCraft(u: UniverseCore, account: AccountId, craftId: string): Edited {
  const refuse = (reason: string): Edited => ({ ok: false, reason });
  const found = findCraft(u, craftId);
  if (!found || !isCraft(u, found.craft)) return refuse('No such craft');
  const { rec, craft } = found;
  if (craft.ownerId === account) return refuse('It is yours already');
  if (mayHave(u, account, rec)?.ok && rec.pad !== null) return refuse('It stands ready on its pad: it is yours when you take its seat');
  if (craft.ownerId === WORLD_OWNER) return refuse('It is the world\'s: anybody may use it, and nobody can own it');
  if (thingOf(u, rec, craft).owner !== null) return refuse('It belongs to somebody');
  if (u.pilotsAboard(rec.id, true).some((p) => p.accountId !== account)) return refuse('Somebody sits in it');
  if (isClaimable(u, rec)) {
    const taken = takeOver(u, rec, account);
    if (!taken.ok) return taken;
    taken.told();
    return { ok: true };
  }
  // (One that somebody gave up while it was docked: what it is docked to stays whose it is.)
  const full = slotRefusal(u, account, craft.vehicleId);
  if (full !== null) return refuse(full);
  giveTo(u, rec, craft, account);
  return { ok: true };
}

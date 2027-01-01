/**
 * WHO MAY DO WHAT with a thing somebody owns. The session, the desk, the retention sweep and the HUD ask the same function,
 * so a button that is lit is a deed the server allows. Nobody else compares owner ids.
 */
import type { Access, AccessLevel } from './contracts/assembly';
import type { MayUse } from './contracts/things';

export const mayUse: MayUse = (account, thing, act) => {
  const anyone = thing.access[act] === 'anyone';
  // What nobody owns is taken first and changed then.
  if (thing.owner === null) return act !== 'edit' && anyone;
  return anyone || thing.owner === account;
};

const LEVELS: readonly AccessLevel[] = ['owner', 'anyone'];

/** Who may use, take and edit a thing, in two bits each, `use` lowest. */
export const accessBits = (a: Access): number => LEVELS.indexOf(a.use) + 4 * LEVELS.indexOf(a.take) + 16 * LEVELS.indexOf(a.edit);

/** Null: bits that say nothing. */
export function accessOf(bits: number): Access | null {
  const use = LEVELS[bits & 3];
  const take = LEVELS[(bits >> 2) & 3];
  const edit = LEVELS[bits >> 4];
  return use && take && edit ? { use, take, edit } : null;
}

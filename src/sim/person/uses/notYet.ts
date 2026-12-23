import type { UseVerb } from '@/core/contracts/person';
import type { UseKind } from './registry';

/** A verb nobody can do yet: never offered, and refused with a sentence when a message asks for it. */
export function notYet(verb: UseVerb): UseKind {
  return { ...verb, offers: () => {}, check: () => `"${verb.say}" is not possible yet.`, run: () => {} };
}

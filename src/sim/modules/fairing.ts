/** A payload fairing: closed, it keeps the air off the parts of its craft that it names. */
import { fast, type KindOf, SAVED } from './kind';

export const fairing: KindOf<'fairing'> = {
  type: 'fairing',
  create: () => ({ type: 'fairing', jettisoned: false }),
  fields: () => [fast('jettisoned', 'bool', SAVED)],
  shields: (def, state, target) => !state.jettisoned && (def.shields.includes(target.instanceId) || def.shields.includes(target.def.id)),
};

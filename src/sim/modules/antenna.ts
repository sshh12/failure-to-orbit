/** An antenna: it unfolds by itself once its part is out in the open, not inside a closed fairing nor on the pad's clamps. */
import { fast, type KindOf } from './kind';

export const antenna: KindOf<'antenna'> = {
  type: 'antenna',
  create: () => ({ type: 'antenna', deployed: false }),
  fields: () => [fast('deployed', 'bool')],
  set: {
    settle(vessel) {
      for (const p of vessel.parts) for (const m of p.modules) if (m.type === 'antenna') m.deployed = !p.shielded && vessel.hold?.kind !== 'clamps';
    },
  },
};

/** A powered joint. */
import { fast, type KindOf, SAVED } from './kind';

export const drive: KindOf<'drive'> = {
  type: 'drive',
  create: () => ({ type: 'drive', from: 0, to: 0, rate: 0, since: 0, blocked: false, waiting: false }),
  fields: () => [
    fast('from', 'f64', { quantum: 1e-3, save: true }),
    fast('to', 'f64', { quantum: 1e-3, save: true }),
    fast('rate', 'f64', { quantum: 1e-3, save: true }),
    fast('since', 'f64', { dated: true, save: true }),
    fast('blocked', 'bool', SAVED),
    fast('waiting', 'bool', SAVED),
  ],
};

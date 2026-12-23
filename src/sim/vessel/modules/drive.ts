/** A powered joint. */
import { flat } from './flat';
import type { ModuleKind } from './kind';

export const drive: ModuleKind<'drive'> = {
  ...flat('drive', () => ({ type: 'drive', from: 0, to: 0, rate: 0, since: 0, blocked: false, waiting: false })),
};

/** A jet or a shaft engine: it breathes, or runs on charge. */
import { flat } from './flat';
import type { ModuleKind } from './kind';

export const airEngine: ModuleKind<'airEngine'> = {
  ...flat('airEngine', () => ({ type: 'airEngine', n1: 0, lit: false })),
};

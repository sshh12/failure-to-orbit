/** An arresting wire: numbers for the hook that takes it. */
import { flat } from './flat';
import type { ModuleKind } from './kind';

export const wire: ModuleKind<'wire'> = {
  ...flat('wire', () => ({ type: 'wire' })),
};

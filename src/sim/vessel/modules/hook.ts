/** An arresting hook. The wire it holds is known by it alone. */
import { flat } from './flat';
import type { ModuleKind } from './kind';

export const hook: ModuleKind<'hook'> = {
  ...flat('hook', () => ({ type: 'hook', down: false, swing: 0, engaged: null, wire: -1, force: 0, since: 0, run: 0, resetUntil: 0 })),
};

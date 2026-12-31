/** An arresting hook. The wire it holds is known by it alone. */
import { fast, inner, type KindOf, SAVED, slow } from './kind';

export const hook: KindOf<'hook'> = {
  type: 'hook',
  create: () => ({ type: 'hook', down: false, swing: 0, engaged: null, wire: -1, force: 0, since: 0, run: 0, resetUntil: 0 }),
  fields: () => [
    fast('down', 'bool', SAVED),
    fast('swing', 'f32', { quantum: 1 / 255, save: true }),
    inner('engaged', 'text', { none: true }),
    inner('wire', 'i32'),
    slow('force', 'f32', { quantum: 100 }),
    inner('since', 'f64', { dated: true }),
    fast('run', 'f32', { quantum: 0.01 }),
    inner('resetUntil', 'f64', { dated: true }),
  ],
};

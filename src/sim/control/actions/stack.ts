/** What the craft's own stack does: the next stage, or the abort sequence. Whether it can is known when it is tried. */
import type { ActionHandler } from './types';

export const stage: ActionHandler = { does: 'stage', check: () => null, run: (ctx) => ctx.stage() };
export const abort: ActionHandler = { does: 'abort', check: () => null, run: (ctx) => ctx.abort() };

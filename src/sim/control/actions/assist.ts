import { setMachineLevel } from '../machine';
import type { ActionHandler } from './types';

/** How much the law does for the hands: the level by its place in the profile's list. */
export const assist: ActionHandler = {
  does: 'assist',
  check(ctx, _def, arg) {
    const levels = ctx.profile.def.assist?.levels ?? [];
    const level = arg.kind === 'number' ? levels[arg.value] : undefined;
    return level === undefined ? 'No such level' : ctx.cannot(level);
  },
  run(ctx, _def, arg) {
    const law = ctx.profile.def.assist!;
    const level = law.levels[arg.kind === 'number' ? arg.value : 0]!;
    const why = setMachineLevel(ctx.vessel, law, level);
    if (why === null) ctx.station.level = level;
    return why;
  },
};

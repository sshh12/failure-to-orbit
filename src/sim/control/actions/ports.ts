import { armPort as arm } from '../../modules/dockingPortState';
import { dockFace } from '../../vessel/dock';
import type { Vessel } from '../../vessel/types';
import { type ActionHandler, partOf } from './types';

const NO_PORT = 'No such docking port';

/** Two crafts of one vessel that are the same owner's: what one carries it can bring onto a port. */
const alike = ({ crafts }: Vessel, a: number, b: number): boolean => a === b || (crafts[a]!.ownerId !== null && crafts[a]!.ownerId === crafts[b]!.ownerId);

/**
 * A port is its own craft's: whoever steers a ship with somebody's station docked to it neither arms the station's ports nor lets go of
 * another's craft.
 */
export const armPort: ActionHandler = {
  does: 'armPort',
  check(ctx, _def, arg) {
    const i = partOf(ctx, arg);
    if (typeof i === 'string' || dockFace(ctx.vessel.parts[i]!) === null) return NO_PORT;
    return alike(ctx.vessel, ctx.vessel.parts[i]!.craft, ctx.craft) ? null : 'Not a port of your craft';
  },
  run: (ctx, _def, arg) => (arm(ctx.vessel, partOf(ctx, arg) as number, arg.kind === 'partNumber' && arg.value !== 0) ? null : NO_PORT),
};

export const undock: ActionHandler = {
  does: 'undock',
  check(ctx, _def, arg) {
    const i = partOf(ctx, arg);
    if (typeof i === 'string') return NO_PORT;
    const { links, parts } = ctx.vessel;
    const link = links.find((l) => l.join !== 'latch' && (l.a === i || l.b === i));
    return link && parts[link.a]!.craft !== ctx.craft && parts[link.b]!.craft !== ctx.craft ? 'Neither side of this link is your craft' : null;
  },
  run: (ctx, _def, arg) => ctx.undock(partOf(ctx, arg) as number),
};

/** "Control from here": a command part or a docking port of the craft; naming none, the part it is flown from by itself. */
export const controlPoint: ActionHandler = {
  does: 'controlPoint',
  check(ctx, _def, arg) {
    if (arg.kind === 'none') return null;
    const i = partOf(ctx, arg);
    const part = typeof i === 'string' ? undefined : ctx.vessel.parts[i];
    if (part === undefined || part.craft !== ctx.craft) return 'No such part on this craft';
    return part.command === null && dockFace(part) === null ? 'Not a part to control from' : null;
  },
  run: (ctx, _def, arg) => ctx.controlPoint(arg.kind === 'none' ? null : (partOf(ctx, arg) as number)),
};

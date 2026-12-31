import type { SetPoint } from '@/core/contracts/control';
import type { StationRuntime } from '../../vessel/types';
import type { Profile } from '../stations';
import type { ActionHandler } from './types';

/** Puts a set-point in place of the one of its name (null: takes that away), and gives the assist what no hand is on. */
export function put(station: StationRuntime, profile: Profile, id: string, point: SetPoint | null): void {
  const others = station.setPoints.filter((p) => p.id !== id);
  station.setPoints = point === null ? others : [...others, point].sort((a, b) => (a.id < b.id ? -1 : 1));
  if (point === null) return;
  profile.groups.forEach((_, g) => {
    const held = profile.def.channels.some((c, i) => profile.groupOf[i] === g && c.rest === 'spring' && c.by === undefined && station.hand[i] !== 0);
    if (station.drivers[g] === 'plan' || held) return;
    station.drivers[g] = 'assist';
    // (A lever moved a moment before is no hand on it: it would take back at once what was just asked for.)
    station.touch[g] = 0;
    profile.def.channels.forEach((c, i) => {
      if (profile.groupOf[i] === g && c.rest === 'latched') station.still[i] = station.hand[i]!;
    });
  });
}

/** What the assist shall keep: a heading, a height, a speed. No number: nothing any more. */
export const setPoint: ActionHandler = {
  does: 'setPoint',
  check: (_ctx, def, arg) => (arg.kind === 'number' && typeof def.params?.['set'] === 'string' && Math.abs(arg.value) !== Infinity ? null : 'Not a number to keep'),
  run(ctx, def, arg) {
    const id = String(def.params!['set']);
    const value = arg.kind === 'number' ? arg.value : NaN;
    put(ctx.station, ctx.profile, id, Number.isNaN(value) ? null : { kind: 'value', id, value });
    return null;
  },
};

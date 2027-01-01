import type { ActionArg, SetPoint } from '@/core/contracts/control';
import type { StationRuntime } from '../../vessel/types';
import { lawOf } from '../laws';
import type { Profile } from '../stations';
import type { ActionHandler } from './types';

/** Puts a set-point in place of the one of its name and of those it goes against (null: takes it away), and gives the assist what no hand is on. */
export function put(station: StationRuntime, profile: Profile, id: string, point: SetPoint | null): void {
  const { assist } = profile.def;
  const against = point === null || assist === null ? [] : (lawOf(assist.law).either ?? []).filter((pair) => pair.includes(id)).flat();
  const others = station.setPoints.filter((p) => p.id !== id && !against.includes(p.id));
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

const MOST_POINTS = 8;

const isWay = ({ points, speeds }: Extract<ActionArg, { kind: 'path' }>): boolean =>
  points.length >= 2 && points.length <= MOST_POINTS && speeds.length === points.length && speeds.every(Number.isFinite) && points.every((p) => p.length === 3 && p.every(Number.isFinite));

/** A way to follow, in whatever frame it is stated: a road, a glide path, a berth. None: nothing any more. */
export const setPath: ActionHandler = {
  does: 'setPath',
  check: (_ctx, def, arg) => (typeof def.params?.['set'] === 'string' && (arg.kind === 'none' || (arg.kind === 'path' && isWay(arg))) ? null : 'Not a way to follow'),
  run(ctx, def, arg) {
    const id = String(def.params!['set']);
    put(ctx.station, ctx.profile, id, arg.kind === 'path' ? { kind: 'path', id, frame: { ...arg.frame }, points: arg.points.map(([x, y, z]) => [x, y, z]), speeds: arg.speeds.slice() } : null);
    return null;
  },
};

/** What the assist shall keep: a heading, a height, a speed. Without a number: nothing any more. */
export const setPoint: ActionHandler = {
  does: 'setPoint',
  check: (_ctx, def, arg) => (typeof def.params?.['set'] === 'string' && (arg.kind === 'none' || (arg.kind === 'number' && Number.isFinite(arg.value))) ? null : 'Not a number to keep'),
  run(ctx, def, arg) {
    const id = String(def.params!['set']);
    put(ctx.station, ctx.profile, id, arg.kind === 'number' ? { kind: 'value', id, value: arg.value } : null);
    return null;
  },
};

/** Out of the seat they hold. */
import { pressureIn } from '@/core/form/air';
import { v3 } from '@/core/math/vec3';
import { samePart } from '../../vessel/ids';
import { stationOf } from '../hold';
import { nearOf, outOf, roomAt, THIN } from '../zones';
import type { NearForm, UseContext, UseKind } from './registry';

/** Faster than this over the ground nobody steps out by a slip of the finger, m/s, */
const FAST = 3;
/** but only by holding on for so long, s. */
const SURE = 0.6;

/** Outside there is nothing to breathe, or the ground goes by. */
function risky(c: UseContext, n: NearForm, item: string): boolean {
  const begins = stationOf(n.form, item)?.paths.find((x) => x.points.length > 0)?.points[0];
  if (begins === undefined) return false;
  const room = roomAt(c, v3.addScaled(outOf(n.pose, v3.fromTuple(begins)), c.person.up, 1));
  return room === null ? c.outside < THIN || c.speed > FAST : pressureIn(room.near, room.zone.id, c.outside) < THIN;
}

export const leave: UseKind = {
  verb: 'leave',
  priority: 0,
  hold: 0,
  say: 'Leave',
  icon: 'leave',
  predict: 'none',
  offers(c, out) {
    const { mode, hold } = c.person;
    const n = mode === 'station' && hold !== null ? nearOf(c, hold.key) : null;
    if (n !== null) out.add(leave, n, hold!.item, n.name, c.eye, risky(c, n, hold!.item) ? { hold: SURE } : {});
  },
  check(c, key, item) {
    const { mode, hold } = c.person;
    if (mode !== 'station' || hold === null || hold.item !== item || !samePart(hold.key, key)) return 'They hold no station';
    if (!stationOf(nearOf(c, key)?.form ?? null, item)?.paths.some((x) => x.points.length > 0)) return 'There is no way out of here';
    return c.way.out();
  },
  run: (c) => c.do.leave(),
};

/** A rail, for whoever floats or is thrown about; and off it again. */
import { samePart } from '../../vessel/ids';
import { nearestOn } from '../hold';
import { axesOf, chestOf, into, nearOf, outOf } from '../zones';
import { NOT_THEIRS, type UseContext, type UseKind } from './registry';

const holds = ({ person: { mode, hold } }: UseContext, key: Parameters<UseKind['check']>[1], item: string): boolean => mode === 'ladder' && hold !== null && hold.item === item && samePart(hold.key, key);

export const grab: UseKind = {
  verb: 'grab',
  priority: 0.2,
  hold: 0,
  say: 'Grab',
  icon: 'grab',
  predict: 'now',
  touch: true,
  offers(c, out) {
    const { mode, k } = c.person;
    if (mode === 'station') return;
    const unsteady = mode === 'float' || mode === 'air' || k > c.rules.sway.lean;
    for (const n of c.near) {
      for (const rail of n.form.rails) {
        if (rail.points.length === 0) continue;
        const has = holds(c, n.key, rail.id);
        if (!has && !unsteady) continue;
        const axes = axesOf(n, rail.on);
        const { at } = nearestOn(rail, into(axes, chestOf(c)));
        out.add(grab, n, rail.id, 'Rail', outOf(axes, at), { reach: c.rules.sway.rail + c.rules.size.r + c.rules.size.eye / 2, ...(has ? { say: 'Let go' } : {}) });
      }
    }
  },
  check(c, key, item) {
    const n = nearOf(c, key);
    if (n === null || !n.form.rails.some((r) => r.id === item)) return 'No such rail';
    return holds(c, key, item) || c.mayUse(n.craft, 'use') ? null : NOT_THEIRS;
  },
  run(c, key, item) {
    if (holds(c, key, item)) return c.do.letGo();
    const n = nearOf(c, key)!;
    const rail = n.form.rails.find((r) => r.id === item)!;
    c.do.hold(key, item, nearestOn(rail, into(axesOf(n, rail.on), chestOf(c))).s, rail.on);
  },
};

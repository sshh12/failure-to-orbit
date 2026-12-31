/** A rail, for whoever floats or is thrown about; and off it again. */
import type { RailDef } from '@/core/contracts/form';
import { v3, type Vec3 } from '@/core/math/vec3';
import { samePart } from '../../vessel/ids';
import { axesOf, chestOf, into, nearOf, outOf } from '../zones';
import { NOT_THEIRS, type UseContext, type UseKind } from './registry';

/** The place of a rail nearest to one in its axes, and how far along it that is. */
function nearest(rail: RailDef, p: Vec3): { at: Vec3; s: number } {
  const points = rail.points.map(v3.fromTuple);
  let best = { at: points[0]!, s: 0 };
  let s = 0;
  for (let i = 1; i < points.length; i++) {
    const [a, b] = [points[i - 1]!, points[i]!];
    const l = v3.dist(a, b);
    const k = l === 0 ? 0 : Math.min(1, Math.max(0, v3.dot(v3.sub(p, a), v3.sub(b, a)) / (l * l)));
    const at = v3.lerp(a, b, k);
    if (v3.dist(at, p) < v3.dist(best.at, p)) best = { at, s: s + k * l };
    s += l;
  }
  return best;
}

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
        const { at } = nearest(rail, into(axes, chestOf(c)));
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
    c.do.hold(key, item, nearest(rail, into(axesOf(n, rail.on), chestOf(c))).s, rail.on);
  },
};

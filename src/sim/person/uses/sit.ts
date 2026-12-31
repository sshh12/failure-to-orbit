/** Into a seat, a bunk or up to a wheel, by the way that begins nearest. */
import { v3 } from '@/core/math/vec3';
import { stationOf } from '../hold';
import { nearOf, outOf } from '../zones';
import { NOT_THEIRS, type UseKind } from './registry';

/** How high over the beginning of a way one looks at it, m. */
const HIGH = 1.5;

export const sit: UseKind = {
  verb: 'sit',
  priority: 0.3,
  hold: 0,
  say: 'Sit',
  icon: 'sit',
  predict: 'none',
  offers(c, out) {
    if (c.person.mode === 'station') return;
    for (const n of c.near) {
      for (const s of n.form.stations) {
        // (A seat out of reach is looked for where its way begins.)
        const seat = outOf(n.pose, v3.fromTuple(s.at));
        const begins = s.paths.flatMap((x) => (x.points.length === 0 ? [] : [v3.addScaled(outOf(n.pose, v3.fromTuple(x.points[0]!)), c.person.up, HIGH)]));
        const at = v3.dist(seat, c.eye) <= c.rules.reach.hand ? seat : begins.reduce((a, b) => (v3.dist(b, c.eye) < v3.dist(a, c.eye) ? b : a), seat);
        const say = s.profile === null ? undefined : c.rules.sit[s.profile];
        out.add(sit, n, s.id, n.name, at, say === undefined ? {} : { say });
      }
    }
  },
  check(c, key, item) {
    const n = nearOf(c, key);
    const s = stationOf(n?.form ?? null, item);
    if (n === null || s === null) return 'No such seat';
    // What moves the craft is for those who may take it; a passenger only uses it.
    if (!c.mayUse(n.craft, s.profile === null ? 'use' : 'take')) return NOT_THEIRS;
    return c.taken(key, item) === null ? c.way.into(key, item) : 'Somebody sits there';
  },
  run: (c, key, item) => c.do.sit(key, item),
  by: (c, key, item) => c.taken(key, item),
};

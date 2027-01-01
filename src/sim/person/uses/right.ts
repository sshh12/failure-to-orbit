/** A vehicle that lies on its side or its roof, by whoever stands beside it. */
import { clamp } from '@/core/math/scalar';
import { into, nearOf, outOf } from '../zones';
import { NOT_THEIRS, type UseKind } from './registry';

export const right: UseKind = {
  verb: 'right',
  priority: 0.3,
  hold: 0.6,
  say: 'Upright',
  icon: 'right',
  predict: 'none',
  offers(c, out) {
    if (c.upset === null || c.person.mode !== 'stand') return;
    for (const n of c.near) {
      if (!c.upset.is(n.key)) continue;
      // (Any place of it will do for a hand: the one nearest to the eye.)
      const { min, max } = n.form.envelope;
      const eye = into(n.pose, c.eye);
      out.add(right, n, '', n.name, outOf(n.pose, { x: clamp(eye.x, min[0], max[0]), y: clamp(eye.y, min[1], max[1]), z: clamp(eye.z, min[2], max[2]) }));
    }
  },
  check(c, key) {
    const n = nearOf(c, key);
    if (n === null || c.upset === null || !c.upset.is(key)) return 'It stands upright';
    return c.mayUse(n.craft, 'use') ? c.upset.why(key) : NOT_THEIRS;
  },
  run: (c, key) => c.upset!.right(key),
};

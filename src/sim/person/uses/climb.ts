/** Onto a ladder: by its nearer end, or straight onto a rung for whoever has no floor or stands beside the middle of it. */
import type { LadderDef } from '@/core/contracts/form';
import { clamp } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { samePart } from '../../vessel/ids';
import { ladderOf, lengthOfLadder, placeOn, wayOnto } from '../hold';
import { axesOf, into, nearOf, outOf } from '../zones';
import { NOT_THEIRS, type NearForm, type UseContext, type UseKind } from './registry';

/** Some part of a body is this near to the line of a ladder, or it stands this near to where one gets off, m. */
const BESIDE = 0.9;
/** Farther than this from an end one takes hold where one is, m. */
const AT_AN_END = 1.6;
/** Between the places of a body that are looked at. */
const SHARES = [0, 0.25, 0.5, 0.75, 1];

const upOf = (l: LadderDef): Vec3 => v3.normalize(v3.sub(v3.fromTuple(l.to), v3.fromTuple(l.from)));

/** Metres up the ladder of what of it is nearest to a place in its axes. */
function upTo(l: LadderDef, p: Vec3): number {
  return clamp(v3.dot(v3.sub(p, v3.fromTuple(l.from)), upOf(l)), 0, lengthOfLadder(l));
}
const rung = (l: LadderDef, s: number): Vec3 => v3.lerp(v3.fromTuple(l.from), v3.fromTuple(l.to), s / lengthOfLadder(l));

/** The body in the axes of the ladder, from the soles to the eye, when it is beside it. */
function beside(c: UseContext, n: NearForm, l: LadderDef): { soles: Vec3; eye: Vec3 } | null {
  const axes = axesOf(n, l.on);
  const soles = into(axes, c.person.p);
  const eye = into(axes, c.eye);
  const near = SHARES.some((k) => {
    const x = v3.lerp(soles, eye, k);
    return v3.dist(x, rung(l, upTo(l, x))) <= BESIDE;
  });
  return near || [l.foot, l.head].some((e) => e !== null && v3.dist(v3.fromTuple(e), soles) <= BESIDE) ? { soles, eye } : null;
}

export const climb: UseKind = {
  verb: 'climb',
  priority: 0.25,
  hold: 0,
  say: 'Climb',
  icon: 'climb',
  predict: 'now',
  touch: true,
  offers(c, out) {
    const { mode, hold } = c.person;
    if (mode === 'station') return;
    for (const n of c.near) {
      for (const l of n.form.ladders) {
        if (mode === 'ladder' && hold !== null && hold.item === l.id && samePart(hold.key, n.key)) continue;
        const body = beside(c, n, l);
        if (body === null) continue;
        // (Hands take hold of what stands over the last rung.)
        const at = rung(l, upTo(l, body.eye));
        const over = v3.dot(v3.sub(body.eye, at), upOf(l));
        out.add(climb, n, l.id, 'Ladder', outOf(axesOf(n, l.on), v3.addScaled(at, upOf(l), clamp(over, 0, 1))));
      }
    }
  },
  check(c, key, item) {
    const n = nearOf(c, key);
    if (n === null || ladderOf(n.form, item) === null) return 'No such ladder';
    return c.mayUse(n.craft, 'use') ? null : NOT_THEIRS;
  },
  run(c, key, item) {
    const n = nearOf(c, key)!;
    const l = ladderOf(n.form, item)!;
    const soles = into(axesOf(n, l.on), c.person.p);
    const end = Math.min(v3.dist(soles, placeOn(l, 0, c.rules)), v3.dist(soles, placeOn(l, lengthOfLadder(l), c.rules)));
    if (c.person.mode === 'stand' && end <= AT_AN_END) c.do.path(wayOnto(l, key, soles, c.rules), l.on);
    else c.do.hold(key, item, upTo(l, soles), l.on);
  },
};

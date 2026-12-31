/** A lever, a call button, a crank: what the thing states is set, and the next press sets it back where it states how. */
import type { UseDef } from '@/core/contracts/form';
import { v3 } from '@/core/math/vec3';
import { axesOf, nearOf, outOf, waitsFor } from '../zones';
import { NOT_THEIRS, type NearForm, type UseContext, type UseKind } from './registry';

type Orders = NonNullable<UseDef['set']>;

/** All of it was ordered already. */
const isSet = (c: UseContext, n: NearForm, set: Orders): boolean =>
  set.every(({ joint, to }) => {
    const d = c.drive(n.key, joint);
    return d !== null && Math.abs(d.to - (typeof to === 'number' ? to : (d.def.presets?.[to] ?? NaN))) < 1e-6;
  });

/** What the next press does; null = nothing is left to do. */
function next(c: UseContext, n: NearForm, u: UseDef): { label: string; set: Orders } | null {
  if (u.set === undefined || u.set.length === 0) return null;
  if (!isSet(c, n, u.set)) return { label: u.label, set: u.set };
  return u.back ?? null;
}

export const work: UseKind = {
  verb: 'work',
  priority: 0.2,
  hold: 0,
  say: 'Use',
  icon: 'work',
  predict: 'none',
  touch: true,
  offers(c, out) {
    for (const n of c.near) {
      for (const u of n.form.uses) {
        const does = u.verb === 'work' ? next(c, n, u) : null;
        if (does !== null) out.add(work, n, u.id, does.label, outOf(axesOf(n, u.on), v3.fromTuple(u.at)), { ...(u.hold === undefined ? {} : { hold: u.hold }), ...(u.reach === undefined ? {} : { reach: u.reach }) });
      }
    }
  },
  check(c, key, item) {
    const n = nearOf(c, key);
    const u = n?.form.uses.find((x) => x.id === item && x.verb === 'work');
    if (n === null || u === undefined) return 'No such lever';
    if (!c.mayUse(n.craft, 'use')) return NOT_THEIRS;
    if (u.needs !== undefined && c.person.body.tool !== u.needs) return 'That takes a tool in the hand';
    for (const { joint } of next(c, n, u)?.set ?? []) {
      const d = c.drive(key, joint);
      if (d === null) return 'Nothing moves that';
      const why = waitsFor(c, n, d);
      if (why !== null) return why;
    }
    return null;
  },
  run(c, key, item) {
    const n = nearOf(c, key)!;
    for (const { joint, to } of next(c, n, n.form.uses.find((x) => x.id === item && x.verb === 'work')!)?.set ?? []) c.do.joint(key, joint, to);
  },
};

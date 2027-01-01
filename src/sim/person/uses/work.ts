/** A lever, a call button, a crank: what the thing states is set, and the next press sets it back where it states how. */
import type { UseDef } from '@/core/contracts/form';
import { v3 } from '@/core/math/vec3';
import { axesOf, nearOf, outOf, waitsFor } from '../zones';
import { type Driven, NOT_THEIRS, type NearForm, type UseContext, type UseKind } from './registry';

type Orders = NonNullable<UseDef['set']>;

/** It was ordered already. */
const isSent = (d: Driven | null, to: Orders[number]['to']): boolean => d !== null && Math.abs(d.to - (typeof to === 'number' ? to : (d.def.presets?.[to] ?? NaN))) < 1e-6;

/** What the next press does; null = nothing is left to do. */
function next(c: UseContext, n: NearForm, u: UseDef): { label: string; set: Orders } | null {
  if (u.set === undefined || u.set.length === 0) return null;
  if (!u.set.every(({ joint, to }) => isSent(c.drive(n.key, joint), to))) return { label: u.label, set: u.set };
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
    const orders = (next(c, n, u)?.set ?? []).map(({ joint, to }) => ({ d: c.drive(key, joint), to }));
    if (orders.some(({ d }) => d === null)) return 'Nothing moves that';
    // (The orders of one press follow each other: what a later one waits for is what those before it bring about.)
    const first = orders.find(({ d, to }) => !isSent(d, to))?.d ?? null;
    return first === null ? null : waitsFor(c, n, first);
  },
  run(c, key, item) {
    const n = nearOf(c, key)!;
    for (const { joint, to } of next(c, n, n.form.uses.find((x) => x.id === item && x.verb === 'work')!)?.set ?? []) {
      const why = c.do.joint(key, joint, to);
      if (why !== null) return why;
    }
    return null;
  },
};

/** A door by hand, where no lever of it is in reach. */
import type { DoorDef } from '@/core/contracts/form';
import { clamp } from '@/core/math/scalar';
import { v3 } from '@/core/math/vec3';
import { behind, into, nearOf, outOf, sentOpen, THIN, waitsFor } from '../zones';
import { type Driven, NOT_THEIRS, type NearForm, type UseContext, type UseKind } from './registry';

/** Seconds to hold on before a door opens to where nobody can breathe. */
const SURE = 0.6;
/** A hand is on a door before the eye, this far from its sill and its lintel, m. */
const EDGE = 0.2;

const driveOf = (c: UseContext, n: NearForm, door: DoorDef): Driven | null => (door.joint === null ? null : c.drive(n.key, door.joint));

export const open: UseKind = {
  verb: 'open',
  priority: 0.2,
  hold: 0,
  say: 'Open',
  icon: 'open',
  predict: 'none',
  touch: true,
  offers(c, out) {
    for (const n of c.near) {
      for (const door of n.form.doors) {
        const d = driveOf(c, n, door);
        // (What has a lever is worked by the lever.)
        if (d === null || n.form.uses.some((u) => u.verb === 'work' && u.set?.some((s) => s.joint === door.joint))) continue;
        const sill = v3.fromTuple(door.at);
        const up = v3.fromTuple(door.up);
        const at = outOf(n.pose, v3.addScaled(sill, up, clamp(v3.dot(v3.sub(into(n.pose, c.eye), sill), up), EDGE, Math.max(EDGE, door.height - EDGE))));
        out.add(open, n, door.id, 'Door', at, sentOpen(d) ? { say: 'Shut' } : behind(c, n, door).there < THIN ? { hold: SURE } : {});
      }
    }
  },
  check(c, key, item) {
    const n = nearOf(c, key);
    const door = n?.form.doors.find((d) => d.id === item);
    const d = n === null || door === undefined ? null : driveOf(c, n, door);
    if (n === null || d === null) return 'No such door';
    return c.mayUse(n.craft, 'use') ? waitsFor(c, n, d) : NOT_THEIRS;
  },
  run(c, key, item) {
    const n = nearOf(c, key)!;
    const d = driveOf(c, n, n.form.doors.find((x) => x.id === item)!)!;
    return c.do.joint(key, d.def.joint, sentOpen(d) ? d.shut : d.open);
  },
};

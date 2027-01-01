/**
 * A VEHICLE THAT LIES ON ITS SIDE OR ITS ROOF, and whoever stands beside it and sets it upright. The authoritative island judges it and
 * says that it is done (the `upright` input); how it comes over is the wheels' own force (../modules/wheels.ts), the same everywhere.
 */
import type { PartKey } from '@/core/contracts/ids';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { drives, OVER_AT, turnOver, type WheelsRef } from '../modules/wheels';
import { structureOf } from '../vessel';
import type { IslandImpl } from './island';
import type { Rec } from './members';
import { around } from './persons';
import { wakeNow } from './rest';

/** Leaning by more than this from upright it goes over two of its edges: the cosine. */
const ON_ITS_ROOF = -0.7;
/** Of the lesser half of its cross-section: what may be about it is no nearer to its middle than this while it turns. */
const ROOM = 0.8;

export interface Upset {
  is(key: PartKey): boolean;
  why(key: PartKey): string | null;
  right(key: PartKey): void;
}

interface Fallen {
  rec: Rec;
  wheels: WheelsRef;
  /** Its own up, and the way up from the body, in the island's axes. */
  up: Vec3;
  above: Vec3;
}

function fallen(island: IslandImpl, key: PartKey): Fallen | null {
  const rec = around(island).find(key)?.rec ?? null;
  if (rec === null || rec.vessel.destroyed) return null;
  const { r, q } = rec.vessel;
  const wheels = structureOf(rec.vessel).fitted.wheels.find(drives);
  const [up, above] = [quat.rotate(q, { x: 0, y: 0, z: 1 }), v3.normalize(r)];
  return wheels === undefined || v3.dot(up, above) > OVER_AT ? null : { rec, wheels, up, above };
}

/** Nothing built and no other craft is where it comes over: a rod along its length goes the way of its middle, over the edge and down again. */
function hasRoom(island: IslandImpl, { rec: { vessel }, wheels: { p }, up, above }: Fallen): boolean {
  const { form } = p.def;
  if (!form) return true;
  const { min, max } = form.envelope;
  const half = (i: 0 | 1 | 2): number => (max[i] - min[i]) / 2;
  const [wide, high, long] = [half(0), half(2), 2 * half(1)];
  const body = { kind: 'body', body: island.bodyId } as const;
  const at = around(island);
  const ground = at.now(body);
  if (ground === null) return true;
  const own = new Set(vessel.crafts.map((c) => c.craftId));
  const here = (d: Vec3): Vec3 => quat.rotateInv(ground.r, d);
  const middle = v3.scale(v3.add(v3.fromTuple(min), v3.fromTuple(max)), 0.5);
  const nose = quat.rotate(vessel.q, quat.rotate(p.rot, { x: 0, y: 1, z: 0 }));
  const starboard = v3.cross(nose, up);
  // (As the wheels turn it: to the side that is lower, with the nose for its axis.)
  const over = v3.normalize(v3.reject(v3.scale(v3.cross(nose, above), v3.dot(starboard, above) < 0 ? -1 : 1), above));
  let from = v3.sub(v3.add(vessel.r, quat.rotate(vessel.q, v3.add(p.pos, quat.rotate(p.rot, middle)))), v3.addScaled(ground.o, nose, long / 2));
  at.people = [{ id: '', frame: body, p: here(from) }];
  at.begin();
  const size = { r: ROOM * Math.min(wide, high), h: long, step: 0 };
  const clear = (to: Vec3): boolean => {
    const met = at.walk(body, here(from), here(to), here(nose), size, (f) => f.kind === 'part' && own.has(f.craft));
    from = to;
    return met !== 'blocked';
  };
  const onRoof = v3.dot(up, above) < ON_ITS_ROOF;
  for (const [now, then] of onRoof ? [[high, wide], [wide, high]] : [[wide, high]]) {
    const top = v3.addScaled(v3.addScaled(from, above, Math.hypot(wide, high) - now!), over, (wide + high) / 2);
    const down = v3.addScaled(v3.addScaled(from, above, then! - now!), over, wide + high);
    if (!clear(top) || !clear(down)) return false;
  }
  return true;
}

/** The `upright` input: from now on it is turned over. False: it has no wheels that drive. */
export function setUpright(island: IslandImpl, rec: Rec): boolean {
  // (What is followed of a replica's copy comes over with it: the replica applies this too.)
  const twin = island.shadows.get(rec)?.rec.vessel;
  const wheels = [rec.vessel, ...(twin === undefined ? [] : [twin])].flatMap((v) => structureOf(v).fitted.wheels.find(drives) ?? []);
  if (wheels.length === 0) return false;
  wheels.forEach(turnOver);
  wakeNow(island, rec);
  return true;
}

/** As somebody of `account` finds it. */
export const upsetOf = (island: IslandImpl, account: string): Upset => ({
  is: (key) => fallen(island, key) !== null,
  why(key) {
    const f = fallen(island, key);
    if (f === null) return 'It stands upright';
    const { vessel } = f.rec;
    if (vessel.links.length > 0) return 'It is coupled to something';
    if (vessel.hold === null) return 'It is still moving';
    if (vessel.hold.kind !== 'asleep') return 'It is held fast';
    return hasRoom(island, f) ? null : 'Something is in the way';
  },
  right(key) {
    const f = fallen(island, key);
    if (f === null || island.mode !== 'authoritative' || !setUpright(island, f.rec)) return;
    (island.report.deeds ??= []).push({ kind: 'upright', tick: island.tick, accountId: account, seq: 0, key });
  },
});

/** IN A SEAT, STRAPPED IN A BUNK, AT A WHEEL: the part carries them, and what their hands ask goes to it. */
import type { StationDef } from '@/core/contracts/form';
import type { PartKey } from '@/core/contracts/ids';
import type { Person } from '@/core/contracts/person';
import { v3 } from '@/core/math/vec3';
import { faceAlong, setUp } from '../heading';
import { letGo, partFrame, stationOf } from '../hold';
import type { Carried } from '../stride';

/** Down into it, looking where it looks. A part that states no places for its crew has them where it is. */
export function seatIn(c: Carried, key: PartKey, item: string): void {
  const { p } = c;
  const def = stationOf(c.world.thing(key)?.form ?? null, item);
  p.mode = 'station';
  p.hold = { key, item, s: 0 };
  p.frame = partFrame(key);
  p.v = v3.zero();
  p.q = null;
  p.p = def === null ? v3.zero() : v3.fromTuple(def.at);
  p.pitch = 0;
  if (def === null) return;
  setUp(p, v3.normalize(v3.fromTuple(def.up)));
  faceAlong(p, v3.fromTuple(def.look));
}

export function station(c: Carried): void {
  const { p, world } = c;
  const thing = p.hold === null ? null : world.thing(p.hold.key);
  if (p.hold === null || thing === null) return letGo(p);
  sit(p, stationOf(thing.form, p.hold.item));
}

/** Still, where the seat has them. */
export function sit(p: Person, seat: StationDef | null): void {
  p.v = v3.zero();
  if (seat !== null) p.p = v3.fromTuple(seat.at);
}

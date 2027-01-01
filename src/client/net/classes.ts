/**
 * WHAT EACH CRAFT OF THE ISLAND IS TO THE PLAYER, and against what it is judged and drawn. A car on a deck is where it is ON THE
 * DECK: a ship put right by a metre takes it along, and nobody at its wheel sees anything but the sea move. One pure function of the
 * island and the account; nothing of it is state.
 */
import type { FrameState, Motion } from '@/core/contracts/frames';
import type { SupportRules } from '@/core/contracts/support';
import type { Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { ALOFT, type Island, type IslandMember } from '@/sim/island';
import { structureOf } from '@/sim/vessel';
import { placed, within } from './tracks';

/**
 * own: the craft the player holds a station of. carrier: what bears it, or the player themself. free: goes its own way. rider: another's
 * that stands or lies on something under way.
 */
export type Class = 'own' | 'carrier' | 'free' | 'rider';

export interface Row {
  cls: Class;
  /** The member in whose axes it is judged; null: the island's. */
  frame: string | null;
  /** It is borne by that member, and goes where that goes. (Else it only comes to it.) */
  borne: boolean;
  /** It stands or rolls on something, were it the ground: what its driver did late the server takes back to when they did it. */
  stands: boolean;
}

/** m, m/s, rad. */
export interface Tolerance {
  position: number;
  velocity: number;
  angle: number;
}
/** What two machines agree on of a craft that touches nothing. */
export const TOLERANCE: Tolerance = { position: 2e-4, velocity: 2e-4, angle: 2e-5 };
/** And of one on its wheels or legs, or about to be, in the axes of what is under it: the rules' (`support.tolerance`). */
export const onASupport = ({ tolerance: t }: SupportRules): Tolerance => ({ position: t.pos, velocity: t.vel, angle: t.att });

/** A craft that comes to a carrier is judged against it from here on, m from her hull. */
const NEAR_A_CARRIER = 250;

/** `heavy`: so many times its mass bears a craft and does not feel it (the rules' `support.heavyRatio`). */
export function classesOf(island: Island, account: string, heavy: number): ReadonlyMap<string, Row> {
  const rows = new Map<string, Row>();
  const own = island.seatOf(account)?.vesselId ?? null;
  const stoodOn = island.person(account)?.person.frame;
  const { members } = island;
  for (const m of members) {
    const { id } = m.vessel;
    const under = island.ridesOn(id);
    const to = under ?? comesTo(members, m, heavy);
    rows.set(id, { cls: id === own ? 'own' : under === null ? 'free' : 'rider', frame: to, borne: under !== null, stands: under !== null || m.vessel.hold !== null || m.vessel.airborneTime <= ALOFT });
  }
  let under = own !== null ? (rows.get(own)?.borne === true ? rows.get(own)!.frame : null) : stoodOn?.kind === 'part' ? (members.find((m) => m.vessel.crafts.some((c) => c.craftId === stoodOn.craft))?.vessel.id ?? null) : null;
  for (; under !== null; under = rows.get(under)!.borne ? rows.get(under)!.frame : null) rows.get(under)!.cls = 'carrier';
  return rows;
}

/** The nearest member that would bear it, when it comes nearer to that. */
function comesTo(members: readonly IslandMember[], { vessel }: IslandMember, heavy: number): string | null {
  if (vessel.hold !== null) return null;
  let found: string | null = null;
  let least = NEAR_A_CARRIER;
  for (const { vessel: other } of members) {
    if (other === vessel || other.mp.mass < heavy * vessel.mp.mass) continue;
    const way = v3.sub(other.r, vessel.r);
    const far = v3.len(way) - structureOf(other).boundingRadius;
    if (far > least || v3.dot(way, v3.sub(other.v, vessel.v)) >= 0) continue;
    least = far;
    found = other.id;
  }
  return found;
}

/** Where a craft is and how it goes, `w` in its own axes; or the same as somebody sees it who stands on another. */
export interface Going {
  r: Vec3;
  v: Vec3;
  q: Quat;
  w: Vec3;
}

const asFrame = ({ r, v, q, w }: Going): FrameState => ({ o: r, r: q, v, w });
const asGoing = ({ p, v, q, w }: Motion): Going => ({ r: p, v, q, w });
const asMotion = ({ r, v, q, w }: Going): Motion => ({ p: r, v, q, w });
/** `a` as it is on `b`. */
export const on = (b: Going, a: Going): Going => asGoing(within(asFrame(b), asMotion(a)));
/** What is so on `b`, as it is beside `b`. */
export const off = (b: Going, a: Going): Going => asGoing(placed(asFrame(b), asMotion(a)));

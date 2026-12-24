/** A parked vessel comes back to the live clock. */
import { quat } from '@/core/math/quat';
import { setFromCom } from '@/sim/island';
import type { HostImpl } from '../host';
import { TPS } from '../records';
import { farObject, farSetOf, holdVessel, loadRow } from './world';

/**
 * A parked vessel is held at the live clock's tick again, `fromTick - tick` earlier than it stood. One held on its body goes
 * where the ground was; one on an orbit is set on its row's state, the same conic earlier. What it counts in its own time
 * (its age, the ticks its craft joined at) stays what it was. One that waited BEHIND that tick is set on its row's state
 * likewise (`turned`: with its body, attitude and all), and the time of its wait has passed for it.
 */
export function bringHome(host: HostImpl, vesselId: string, fromTick: number, tick: number, turned: boolean): void {
  const rec = host.u.vessels.get(vesselId);
  const held = farObject(host, vesselId);
  const at = held ?? (rec ? loadRow(host, rec) : null);
  if (!rec || !at) return;
  const o = at.object;
  const { vessel, bodyId } = o;
  for (const c of vessel.crafts) c.joinedTick = rec.crafts.find((x) => x.craftId === c.craftId)?.joinedTick ?? c.joinedTick;
  if (turned) vessel.q = quat.normalize(quat.mul(quat.mul(host.frames.orientAt(bodyId, tick / TPS), quat.conj(host.frames.orientAt(bodyId, fromTick / TPS))), vessel.q));
  if (vessel.hold === null) setFromCom(vessel, { x: rec.x, y: rec.y, z: rec.z }, { x: rec.vx, y: rec.vy, z: rec.vz });
  // (One the host held nowhere was made at its row's head, which is the live tick already: `loadRow`.)
  const bornTick = held && fromTick > tick ? o.bornTick - (fromTick - tick) : o.bornTick;
  // (Held here before it is let go there: the ground of an away body is not given back in between.)
  const now = holdVessel(host, vessel, bodyId, tick, host.u.live.id, { bornTick, revision: o.revision + 1 });
  at.far.discard(o);
  at.far.withdraw(o);
  vessel.age = (tick - bornTick) / TPS;
  farSetOf(host, host.u.live.id).sync(now, tick);
}

/** Parked vessels come back to the live clock. */
import type { HomeEffect } from '@/core/contracts/time';
import { quat } from '@/core/math/quat';
import { setFromCom } from '@/sim/island';
import { redateModules } from '@/sim/modules';
import type { HostImpl } from '../host';
import { TPS } from '../records';
import { farObject, farSetOf, holdVessel, loadRow } from './world';

/**
 * The vessels of a company are held at the live clock's tick again, `from - to` earlier than they stood. One held on its body goes
 * where the ground was; one on an orbit is set on its row's state, the same conic earlier. What each counts in its own time
 * (its age, the ticks its craft joined at, how far a ramp has run) stays what it was. One that waited BEHIND that tick is set on
 * its row's state likewise (`turned`: with its body, attitude and all), and the time of its wait has passed for it.
 */
export function bringHome(host: HostImpl, { vesselIds, from, to: tick, turned = false }: HomeEffect & { turned?: boolean }): void {
  for (const vesselId of vesselIds) {
    const rec = host.u.vessels.get(vesselId);
    const held = farObject(host, vesselId);
    const at = held ?? (rec ? loadRow(host, rec) : null);
    if (!rec || !at) continue;
    const o = at.object;
    const { vessel, bodyId } = o;
    for (const c of vessel.crafts) c.joinedTick = rec.crafts.find((x) => x.craftId === c.craftId)?.joinedTick ?? c.joinedTick;
    if (turned) vessel.q = quat.normalize(quat.mul(quat.mul(host.frames.orientAt(bodyId, tick / TPS), quat.conj(host.frames.orientAt(bodyId, from / TPS))), vessel.q));
    if (vessel.hold === null) setFromCom(vessel, { x: rec.x, y: rec.y, z: rec.z }, { x: rec.vx, y: rec.vy, z: rec.vz });
    // (One the host held nowhere was made at its row's head, which is the live tick already: `loadRow`.)
    const back = held && from > tick ? from - tick : 0;
    const bornTick = o.bornTick - back;
    if (back > 0) redateModules(vessel, -back);
    // (Held here before it is let go there: the ground of an away body is not given back in between.)
    const now = holdVessel(host, vessel, bodyId, tick, host.u.live.id, { bornTick, revision: o.revision + 1 });
    at.far.discard(o);
    at.far.withdraw(o);
    vessel.age = (tick - bornTick) / TPS;
    farSetOf(host, host.u.live.id).sync(now, tick);
  }
}

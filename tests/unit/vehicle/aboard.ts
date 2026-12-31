import type { DefLibrary } from '@/core/contracts/defs';
import { composeLaunch } from '@/core/defs/loads';
import { fittingFaces } from '@/core/defs/sockets';
import { quat } from '@/core/math/quat';
import { invalidateStructure, settleStored, structureOf, type Vessel } from '@/sim/vessel';
import { buildVehicle, linkRoll, takeAboard } from '@/sim/vessel/assemble';

const numberOf = (v: Vessel, instanceId: string, from = 0): number => v.parts.findIndex((p, i) => i >= from && p.instanceId === instanceId);

/** The load in the first bay of the vessel's first craft, posed and joined as a launch poses and joins it. Its craft is called `load`. */
export function putAboard(defs: DefLibrary, v: Vessel, vehicle: string): void {
  const carrier = v.crafts[0]!;
  const launch = composeLaunch(carrier.vehicle, [{ bay: carrier.vehicle.bays![0]!.id, vehicle }], defs);
  if (typeof launch === 'string') throw new Error(launch);
  const load = launch.crafts[1]!;
  const link = launch.links[0]!;
  const from = takeAboard(v, buildVehicle(defs, load.vehicle, { craftId: 'load', ownerId: carrier.ownerId }), load.pose);
  const a = numberOf(v, link.a.part);
  const b = numberOf(v, link.b.part, from);
  const face = fittingFaces(v.parts[a]!.def, v.parts[b]!.def)!.a.out;
  v.links.push({ a, b, roll: linkRoll(v.parts[a]!, v.parts[b]!, quat.rotate(v.parts[a]!.rot, face)), join: link.join, gap: 0 });
  invalidateStructure(v);
  settleStored(v);
  structureOf(v);
}

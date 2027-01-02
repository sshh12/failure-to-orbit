/**
 * A STEP THAT CAME TO NUMBERS NO SHIP CAN HAVE IS NOT TAKEN. One such number spoils whatever it is added to, and whoever works out a
 * path from it throws: one craft would stop the server for all. The craft's last good state is the one the step began from: it goes
 * over the step from there on its conic, pulled by its body and by nothing else, and flies on. A replica comes to the same by the
 * same step; what it could not know, a contact's doing, it is told.
 */
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { computeMassProps } from '../vessel/massProps';
import { mendLeaves } from '../vessel/leaves';
import { invalidateStructure } from '../vessel/structure';
import type { IslandImpl } from './island';
import type { Rec } from './members';
import { orbitOf, railsStateAt } from './rails';
import { comBci, placeCom } from './reference';

export function flyOver(island: IslandImpl, rec: Rec, ut0: number, utNew: number): void {
  const v = rec.vessel;
  const what = mendLeaves(v);
  v.r = v3.clone(rec.prevR);
  v.v = v3.clone(rec.prevV);
  v.q = quat.clone(rec.prevQ);
  v.w = v3.clone(rec.prevW);
  invalidateStructure(v);
  computeMassProps(v);
  if (v.hold === null) placeCom(island, rec, railsStateAt(rec.orbit ?? orbitOf(island.frames, island.bodyId, comBci(island, rec, ut0), ut0), utNew), utNew);
  if (island.recordOps && island.mode === 'authoritative' && !island.outcomes.has(rec)) island.outcomes.set(rec, []);
  (island.report.broken ??= []).push({ vesselId: v.id, tick: island.tick, what });
}

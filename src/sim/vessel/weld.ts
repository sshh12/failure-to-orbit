/**
 * THE WELD OF FREE DEBRIS (the lead's note of 2026-12-01, fragment merging under the island's vessel budget):
 * two pieces of wreckage in free flight become ONE rigid debris object, where they are, with the pair's mass,
 * linear momentum and angular momentum about the common centre of mass.
 *
 * This is neither a dock (`dockMerge` of ./dock.ts: two craft that keep their trees, joined by a link between
 * ports) nor the weld of the released launch clamps (`mergeVessels` of ./split.ts: siblings of one craft, held
 * on the ground, no momentum). The parts of the absorbed piece become parts of the BASE's craft: its root
 * hangs on the base's root, every other part keeps its parent, and the absorbed craft ends there (the caller
 * records the lineage). An instance id of the absorbed piece that the base's craft already has - or that is the
 * name of the base craft's root, also when that part is gone (contact-docking-14, S6: only a craft's root part
 * ever bears its root's name, so "the piece that holds the craft's root" is that part's) - is given the suffix
 * `+2`, `+3`, ... (the first that is free): an instance id is unique within its craft.
 *
 * A WELD CHANGES NO PART'S ORIGIN AND NO COUNT (./ident.ts): the absorbed parts carry theirs into the base's craft,
 * stated where their new place says otherwise. So a part of another wreck cut off the welded body again is named by
 * its own origin and its next count - never by the base's lineage and the name it happened to have there.
 *
 * Only debris is welded: one craft each, no docked link, nothing held (the caller's rule says what debris is).
 */
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { combinedMomentum, momentumOf } from './dock';
import { canonIdent, pinIdent } from './ident';
import { computeMassProps } from './massProps';
import { crewAliveOf, gDoseOf } from './split';
import { invalidateStructure, settleStored } from './structure';
import type { Vessel } from './types';

/** I w for the symmetric tensor [xx, yy, zz, xy, xz, yz]. */
const applyTensor = (i: readonly number[], w: Vec3): Vec3 => ({
  x: i[0]! * w.x + i[3]! * w.y + i[4]! * w.z,
  y: i[3]! * w.x + i[1]! * w.y + i[5]! * w.z,
  z: i[4]! * w.x + i[5]! * w.y + i[2]! * w.z,
});

/** What a weld did to the absorbed piece: the craft that ended, and the instance ids that were changed (old, new). */
export interface WeldRecord {
  craftId: string;
  parent: string | null;
  renamed: [from: string, to: string][];
}

/**
 * Weld `other` into `base` in the relative pose they have now. `base` becomes the merged object; `other` is
 * emptied and must be discarded by the caller. Mass, the centre of mass, the linear momentum and the angular
 * momentum about the common centre of mass are those of the pair before.
 */
export function weldDebris(base: Vessel, other: Vessel): WeldRecord {
  if (base === other) throw new Error('weldDebris: a vessel is not welded to itself');
  if (base.crafts.length !== 1 || other.crafts.length !== 1 || base.links.length > 0 || other.links.length > 0) throw new Error(`weldDebris welds two pieces of one craft each (got "${base.id}" with ${base.crafts.length} craft and ${base.links.length} links, "${other.id}" with ${other.crafts.length} and ${other.links.length})`);
  if (base.hold !== null || other.hold !== null) throw new Error(`weldDebris welds free debris ("${base.id}" is ${base.hold?.kind ?? 'free'}, "${other.id}" is ${other.hold?.kind ?? 'free'})`);
  if (base.parts.length === 0 || other.parts.length === 0) throw new Error('weldDebris: a vessel without parts');
  computeMassProps(base);
  computeMassProps(other);
  const total = combinedMomentum([momentumOf(base), momentumOf(other)]);
  const ended = other.crafts[0]!;
  const record: WeldRecord = { craftId: ended.craftId, parent: ended.parent, renamed: [] };

  // Geometry: other's frame in the base's frame, as the two stand.
  const rel = quat.rotateInv(base.q, v3.sub(other.r, base.r));
  const qRel = quat.normalize(quat.mul(quat.conj(base.q), other.q));
  const offset = base.parts.length;
  const used = new Set<string>([base.crafts[0]!.root]);
  for (const p of base.parts) used.add(p.instanceId);
  // Each absorbed part's origin and count as its own craft says them, before it changes craft and name.
  for (const p of other.parts) pinIdent(other, p);
  for (const p of other.parts) {
    p.pos = v3.add(rel, quat.rotate(qRel, p.pos));
    p.rot = quat.normalize(quat.mul(qRel, p.rot));
    p.parent = p.parent < 0 ? 0 : p.parent + offset;
    p.craft = 0;
    if (used.has(p.instanceId)) {
      let k = 2;
      while (used.has(`${p.instanceId}+${k}`)) k++;
      record.renamed.push([p.instanceId, `${p.instanceId}+${k}`]);
      p.instanceId = `${p.instanceId}+${k}`;
    }
    used.add(p.instanceId);
    base.parts.push(p);
  }
  base.crewAlive = crewAliveOf(base.parts);
  base.gDose = gDoseOf(base.parts);
  // What the absorbed parts' new place says of them is not held (./ident.ts).
  canonIdent(base);

  // Momentum: the welded body moves with the common centre of mass and turns with w = I^-1 L.
  invalidateStructure(base);
  computeMassProps(base);
  const mp = base.mp;
  const w = applyTensor(mp.inv, quat.rotateInv(base.q, total.angular));
  base.w = w;
  base.v = v3.sub(total.comVelocity, quat.rotate(base.q, v3.cross(w, mp.com)));

  other.parts = [];
  other.crafts = [];
  other.links = [];
  invalidateStructure(other);
  // What the welded part set says of itself (shielding, ports, antennas), made true here (`settleStored`).
  settleStored(base);
  return record;
}

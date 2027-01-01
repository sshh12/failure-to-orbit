/**
 * A MEMBER DIVIDED AND TWO MEMBERS JOINED: the ids of the pieces and the guard over them, and what a dock and an undock touch of
 * the island's own lists.
 */
import type { SimEvent } from '@/core/contracts/sim';
import type { Vessel } from '../vessel';
import { originOf as partOriginOf, parseSoloId, rootedOf, setRooted, soloIdFor } from '../vessel/ident';
import { craftIdOfPiece, singleCraftVesselId } from '../vessel/ids';
import type { CraftRuntime, PartRuntime, StructuralRecord } from '../vessel/types';
import type { NascentOrigin } from './api';
import type { IslandImpl } from './island';
import { adopt, afterStructureChange, detach, type Rec, renamed, wake } from './members';
import { anchor, rebase } from './reference';
import { reseat } from './seats';

/** A craft's solo id set to `id` (held only where it is not the old rule's: src/sim/vessel/ident.ts). */
function setSolo(c: CraftRuntime, id: string): void {
  if (id === singleCraftVesselId(c)) delete c.solo;
  else c.solo = id;
}

/** The root part of the one craft of `v` (the part that bears its craft's root name), when it is aboard and the craft is a piece whose solo id is its root's (origin, count). */
function soloRoot(v: Vessel): PartRuntime | null {
  if (v.crafts.length !== 1) return null;
  const c = v.crafts[0]!;
  const root = v.parts.find((p) => p.craft === 0 && p.instanceId === c.root);
  if (c.parent === null || root === undefined) return null;
  const o = partOriginOf(v, root);
  return v.id === soloIdFor(o.craft, o.name, rootedOf(v, root)) ? root : null;
}

/**
 * THE GUARD'S NAME (`issue`) for a vessel of a division whose id another bears, the first
 * `free` accepts within `bound` tries (enough: fewer vessels bear ids than that): a vessel of one craft whose solo id is its
 * root part's (origin, count) - the root's count raised to the next generation, the craft's solo id following, and where the
 * division made the craft (`made`) its craft id too (S4 of the new solo id); any other vessel of one craft `<id>~<n>`, its craft's solo id following; an assembly's
 * piece `<id>~<n>`. True when the vessel is of one craft (the guard is counted).
 */
function guardName(v: Vessel, free: (id: string) => boolean, bound: number, made: boolean): boolean {
  const root = soloRoot(v);
  if (root !== null) {
    const o = partOriginOf(v, root);
    for (let g = rootedOf(v, root) + 1, n = 0; n < bound; g++, n++) {
      const id = soloIdFor(o.craft, o.name, g);
      if (!free(id)) continue;
      const c = v.crafts[0]!;
      if (made) c.craftId = craftIdOfPiece(c.parent!, c.root, id);
      setRooted(c, root, g);
      setSolo(c, id);
      v.id = id;
      return true;
    }
  } else {
    const base = v.id;
    for (let n = 2; n < bound + 2; n++) {
      const id = `${base}~${n}`;
      if (!free(id)) continue;
      v.id = id;
      if (v.crafts.length === 1) setSolo(v.crafts[0]!, id);
      return v.crafts.length === 1;
    }
  }
  throw new Error(`island: no free id for "${v.id}" within ${bound} tries`);
}

/**
 * The vessels a division made take the ids the server's island gave them (a shadow following its server: `followOps`).
 * The ids are the vessel package's; a stated id that is not is THE GUARD'S (`guardName`): of a vessel of one craft its root
 * part's origin at a higher count, or `<id>~<n>`; of an assembly's piece `<id>~<n>`. False, nothing changed, when the two
 * lists are not of one division.
 */
export function takeIssuedIds(created: readonly Vessel[], stated: readonly string[]): boolean {
  if (created.length !== stated.length) return false;
  const take: (() => void)[] = [];
  for (let i = 0; i < created.length; i++) {
    const v = created[i]!;
    const id = stated[i]!;
    if (id === v.id) continue;
    const root = soloRoot(v);
    const s = parseSoloId(id);
    if (root !== null && s !== null) {
      const o = partOriginOf(v, root);
      if (s.craft !== o.craft || s.name !== o.name || s.count <= rootedOf(v, root)) return false;
      take.push(() => {
        const c = v.crafts[0]!;
        c.craftId = craftIdOfPiece(c.parent!, c.root, id);
        setRooted(c, root, s.count);
        setSolo(c, id);
        v.id = id;
      });
    } else if (root === null && id.startsWith(`${v.id}~`) && /^[1-9][0-9]*$/.test(id.slice(v.id.length + 1))) {
      take.push(() => {
        v.id = id;
        if (v.crafts.length === 1) setSolo(v.crafts[0]!, id);
      });
    } else return false;
  }
  for (const t of take) t();
  return true;
}

/**
 * How a vessel a member brought into being was born (`NascentOrigin`), from the events of what made it: of an undock
 * when an `undocked` event names it among the vessels it created (the ids as the island issued them: `issue` writes
 * them into the events), of a separation by the craft's hardware otherwise. Exact: an undock is the one
 * thing that tells `undocked`, and it names every vessel it made. (Of what breaks nobody asks: its pieces are as of an undock.)
 */
export function originOf(vessel: Vessel, events: readonly SimEvent[]): NascentOrigin {
  for (const e of events) if (e.type === 'undocked' && e.newVesselIds.includes(vessel.id)) return 'undock';
  return 'separation';
}

/**
 * A DIVISION OF A MEMBER HAS BEEN MADE by the vessel package (a staging or a break in its step, a destroyed part, a cut,
 * an undock): ITS IDS ARE FINAL - the vessel package named every piece by its root part's origin and count
 * (src/sim/vessel/ident.ts) - AND THE ISLAND ISSUES NOTHING. WHAT IS LEFT HERE IS A GUARD THAT NEVER THROWS,
 * before anything of the division is reported or held against an operation: a vessel of the division
 * (the member's own when the division derived it anew - a piece of an assembly that is one craft now - and every vessel
 * it brought into being) whose id another member, or another vessel of the division, bears, is named anew (`guardName`):
 * a vessel of one craft by its root part's count raised to the first generation nobody bears (COUNTED, `idGuard`: the
 * construction excludes it), an assembly's
 * piece `<id>~<n>` as always (an assembly id rests on a tick). A function of the island's members: every holder names
 * alike. What the division wrote of a vessel named anew is put right (the events that name it, the structural records an
 * operation is made of), and a member whose id changed is filed under the new one (`renamed`).
 */
export function issue(island: IslandImpl, rec: Rec, idBefore: string, created: readonly Vessel[], events: readonly SimEvent[], records: readonly StructuralRecord[] | undefined): void {
  const v = rec.vessel;
  /** Whether another than `self` bears `id`: a member (the divided one under its old id too, but for itself), the divided member, a vessel of the division. */
  const taken = (id: string, self: Vessel): boolean => {
    if (self !== v && id === v.id) return true;
    for (const c of created) if (c !== self && c.id === id) return true;
    const m = island.byVesselId.get(id);
    return m !== undefined && !(m === rec && self === v);
  };
  const bound = island.recs.length + created.length + 2;
  if (v.id !== idBefore) {
    if (taken(v.id, v) && guardName(v, (id) => !taken(id, v), bound, false)) island.idGuard++;
    if (v.id !== idBefore) renamed(island, rec, idBefore);
  }
  let changed: Map<string, string> | null = null;
  for (const piece of created) {
    if (!taken(piece.id, piece)) continue;
    const was = piece.id;
    if (guardName(piece, (id) => !taken(id, piece), bound, true)) island.idGuard++;
    (changed ??= new Map()).set(was, piece.id);
  }
  if (changed === null) return;
  const put = (ids: string[]): void => {
    for (let k = 0; k < ids.length; k++) ids[k] = changed!.get(ids[k]!) ?? ids[k]!;
  };
  for (const e of events) if (e.type === 'decoupled' || e.type === 'fairingJettisoned' || e.type === 'undocked') put(e.newVesselIds);
  if (records) for (const r of records) put(r.newVesselIds);
}

/**
 * A hard dock made `base`'s vessel of the two: the absorbed member is gone (no departure: nothing left the
 * island), every seat that was in it is a seat in the merged vessel, a vacant helm of the base goes to the
 * absorbed vessel's pilot (a vacant helm is granted at once to a pilot aboard; whom the
 * helm policy admits is the host's to say with a `helm` input), and the merged vessel is sent whole at the
 * control tick (a replica made it of two vessels it held within the tolerances).
 */
export function absorbed(island: IslandImpl, base: Rec, other: Rec, idBefore: string, absorbedId: string): void {
  wake(island, base);
  const wasAnchor = island.reference !== null && anchor(island) === other;
  for (const seat of island.seats.values()) if (seat.vesselId === absorbedId) seat.vesselId = idBefore;
  if (base.pilot === null && other.pilot !== null) base.pilot = other.pilot;
  base.attended = base.attended || other.attended;
  detach(island, other, true);
  if (base.vessel.id !== idBefore) renamed(island, base, idBefore);
  afterStructureChange(island, base);
  island.report.replan.push(base.vessel.id);
  if (wasAnchor && island.reference !== null && island.recs.length > 0) rebase(island, island.ut, 'anchor');
  if (island.recordOps && island.mode === 'authoritative' && !island.outcomes.has(base)) island.outcomes.set(base, []);
}

/**
 * An undock divided a member: the pieces are members born at this tick and nascent pairs of it and of each other.
 * A PILOT STAYS WITH HER CRAFT: the member's vessel
 * object goes with the piece that holds the assembly's first part, the HELM with the piece that holds the part
 * it is flown from (`controlKey`: the control part before the division; `separateVessel`), and EVERY SEAT with
 * the piece that holds the craft she sits in (`reseat`): the pilot at the helm flies on in the craft she sat
 * in, a pilot who was aboard another's vessel leaves at the helm of her own craft, and the piece they left (a
 * station a ferry was docked to) is attended only by whoever else is seated in it.
 */
export function divided(island: IslandImpl, rec: Rec, idBefore: string, spawned: readonly Vessel[], events: readonly SimEvent[], controlKey: string | null): void {
  // (The ids first: the member's own, when it is one craft now, and the pieces'; `issue`.)
  issue(island, rec, idBefore, spawned, events, undefined);
  const pieces = spawned.map((s) => adopt(island, s, rec, originOf(s, events)));
  if (pieces.length > 0 && island.seats.size > 0) reseat(island, rec, pieces, controlKey);
  afterStructureChange(island, rec);
  island.report.replan.push(rec.vessel.id);
}

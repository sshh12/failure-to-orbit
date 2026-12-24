/**
 * Runtime ids ("Ids"; the piece ids of contact-docking-14, ./ident.ts).
 *
 *   craft that was launched                 craftId, issued by an injected CraftIdSource; never changes
 *   craft that left another as a piece      <parent craft id>.<instance id of its root part>   when its solo id is
 *                                           <launched craft of the parent>~<that instance id> (every piece of a
 *                                           world without welds); else <launched craft of the parent>.<its solo id
 *                                           with '@' for '~'>   (craftIdOfPiece)
 *   part, outside its vessel                craftId/instanceId (the PART KEY; instanceId is unique within the craft)
 *   vessel of one craft                     the craft's SOLO id: the craft id of a launched craft; of a piece
 *                                           <origin craft>~<origin name>[~<count>] of its root part (./ident.ts)
 *   vessel of two or more craft             a~<lowest vessel id of the two that first docked>~<tick>
 *
 * CRAFT IDS ARE UNIQUE. A craft has one part tree with one root. At a separation the piece that holds a
 * craft's root part keeps the craft (its id and its live stage stack); every other piece that takes parts
 * of it away is a NEW craft whose `parent` records the lineage and whose id is made of its root part's
 * origin and count (./ident.ts): a part takes each value of its count once, so no piece craft id is made twice.
 * Two former pieces of one craft are therefore two craft, and docking them again is ordinary docking.
 * A vehicle whose file mates two trees by docking ports assembles into as many craft as it has trees.
 *
 * Alphabet. An id issued by a source and a part's instance id contain neither '/' (the part key's
 * separator), nor '~' (the separator of derived vessel ids), nor '.' (the separator of a piece craft's
 * lineage), nor '@' (the '~' of a solo id inside a craft id); a launch name holds no '#' (a petal's name); so
 * every composed form parses without a table, and a derived craft id cannot collide with an issued one. (That an
 * issued craft id is never the one string 'a' - an assembly's prefix - is the issuer's: src/core/defs and the
 * universe's source: the request to the lead of docs/handoff/contact-docking.md 27; tests of other packages name craft 'a'.)
 *
 * Every id is a deterministic function of the vessel's own state: a replay, a rollback and a re-run of a split
 * issue the same ones (a piece craft's id does not come from the counter of a source, nor from what an island
 * remembers).
 */
import type { PartKey } from '@/core/contracts/ids';
import { ID_SEPARATORS } from '@/core/defs/loader';
import type { CraftRuntime, PartRuntime, Vessel } from './types';

/** Issues the ids of launched craft. The universe injects one; ids are unique within it and never reused. */
export interface CraftIdSource {
  /** The id of a new craft built from vehicle `vehicleId`. It contains none of the separators (assertIssuedId). */
  next(vehicleId: string): string;
}

/** The characters that compose ids (one list, with the definitions loader): none of them may be inside an issued craft id or an instance id. */
export { ID_SEPARATORS };

/** The character that stands for '~' of a solo id inside a piece craft id (`craftIdOfPiece`): no issued id holds it. */
export const SOLO_IN_CRAFT = '@';

/** Throws unless `id` is usable as an issued craft id or an instance id: not empty, none of the separators inside, no '@'. */
export function assertIssuedId(id: string, what: string): void {
  if (typeof id !== 'string' || id === '') throw new Error(`${what}: an id must be a non-empty string`);
  for (const sep of [...ID_SEPARATORS, SOLO_IN_CRAFT]) {
    if (id.includes(sep)) throw new Error(`${what}: "${id}" contains '${sep}', which composes runtime ids ('/' the part key, '~' derived vessel ids, '.' the lineage of a piece craft, '@' a solo id inside a craft id)`);
  }
}

/** The id of the craft that leaves craft `parentCraftId` as the piece whose root part is `rootInstanceId`, by the old rule (a solo id of the old rule's). */
export const pieceCraftId = (parentCraftId: string, rootInstanceId: string): string => `${parentCraftId}.${rootInstanceId}`;

/**
 * THE CRAFT ID OF A PIECE (contact-docking-14, S4): P the craft it leaves, m its root part's name in P, `solo` its solo id.
 * `P.m` when the solo id is `<launched craft of P>~m` - the root is a part launched with this lineage under this name, rooting
 * a piece for the first time (every piece craft of a world without welds). Otherwise `<launched craft of P>.<solo with '@'
 * for '~'>`: it hangs on the lineage's top, not on P's path, so a craft id is bounded by its lineage's launch (one segment a
 * part launched with it), not by history. Made once: the first form only for a part's first piece, the second an injective
 * image of a solo id (no first-form segment holds '@').
 */
export function craftIdOfPiece(parentCraftId: string, rootInstanceId: string, solo: string): string {
  const top = launchedCraftId(parentCraftId);
  return solo === `${top}~${rootInstanceId}` ? pieceCraftId(parentCraftId, rootInstanceId) : `${top}.${solo.split('~').join(SOLO_IN_CRAFT)}`;
}

/** The launched craft at the top of a craft's lineage (the craft itself when it was launched). */
export function launchedCraftId(craftId: string): string {
  const dot = craftId.indexOf('.');
  return dot < 0 ? craftId : craftId.slice(0, dot);
}

/**
 * The local universe's source: a seeded counter per vehicle, so tests and replays are reproducible. The
 * first craft of a vehicle is `<seed><vehicleId>`, the n-th `<seed><vehicleId>-<n>`.
 */
export function seededCraftIds(seed = ''): CraftIdSource {
  const issued = new Map<string, number>();
  return {
    next(vehicleId: string): string {
      const n = (issued.get(vehicleId) ?? 0) + 1;
      issued.set(vehicleId, n);
      const id = n === 1 ? `${seed}${vehicleId}` : `${seed}${vehicleId}-${n}`;
      assertIssuedId(id, 'seededCraftIds');
      return id;
    },
  };
}

export const ASSEMBLY_ID_PREFIX = 'a~';

/** The id of a vessel of two or more craft that is formed at `tick` by the vessels `idA` and `idB`. */
export function assemblyId(idA: string, idB: string, tick: number): string {
  return `${ASSEMBLY_ID_PREFIX}${idA < idB ? idA : idB}~${tick}`;
}

export const isAssemblyId = (vesselId: string): boolean => vesselId.startsWith(ASSEMBLY_ID_PREFIX);

/** The part key of a part: how it is addressed outside its vessel. */
export const partKey = (craftId: string, instanceId: string): string => `${craftId}/${instanceId}`;

export function partKeyOf(vessel: Vessel, index: number): string {
  const p = vessel.parts[index]!;
  return partKey(vessel.crafts[p.craft]!.craftId, p.instanceId);
}

/**
 * Index of the part a PART KEY names, -1 when it is not on this vessel. A key is `craftId/instanceId`: a
 * string without a '/' is not a key and names nothing (an instance id alone is ambiguous outside its craft;
 * inside one, use findCraftPart).
 */
export function findPartByKey(vessel: Vessel, key: string): number {
  const slash = key.indexOf('/');
  if (slash < 0) return -1;
  const craftId = key.slice(0, slash);
  const instanceId = key.slice(slash + 1);
  for (let i = 0; i < vessel.parts.length; i++) {
    const p = vessel.parts[i]!;
    if (p.instanceId === instanceId && vessel.crafts[p.craft]!.craftId === craftId) return i;
  }
  return -1;
}

/** The same name in two fields, as a station, an act and a person say it. */
export function nameOfPart(vessel: Vessel, index: number): PartKey {
  const p = vessel.parts[index]!;
  return { craft: vessel.crafts[p.craft]!.craftId, part: p.instanceId };
}

export const samePart = (a: PartKey | null, b: PartKey | null): boolean => a === b || (a !== null && b !== null && a.part === b.part && a.craft === b.craft);

/** Index of the part so named, -1 when it is not on this vessel. */
export function findPart(vessel: Vessel, key: PartKey): number {
  for (let i = 0; i < vessel.parts.length; i++) {
    const p = vessel.parts[i]!;
    if (p.instanceId === key.part && vessel.crafts[p.craft]!.craftId === key.craft) return i;
  }
  return -1;
}

/**
 * Index of the part that WAS `craftId/instanceId` BEFORE ONE DIVISION of its vessel, on `vessel` as it is after
 * it; -1 when it is not on this vessel. A part's key does not survive a cut: the piece that takes it away from
 * its craft's root is a new craft (`craftIdOfPiece`), and the part's key there is of that craft. What does not
 * move is the part's instance id and the craft it left: the part is the one with this instance id whose craft is
 * `craftId` itself or a craft whose `parent` is `craftId` (contact-docking-14, S5: a piece's craft id need not begin
 * with its parent's). Unique: an instance id is unique within a craft, and a piece takes its parts away.
 */
export function findPartOfLineage(vessel: Vessel, craftId: string, instanceId: string): number {
  for (let i = 0; i < vessel.parts.length; i++) {
    const p = vessel.parts[i]!;
    if (p.instanceId !== instanceId) continue;
    const c = vessel.crafts[p.craft]!;
    if (c.craftId === craftId || c.parent === craftId) return i;
  }
  return -1;
}

/** Index of the part `instanceId` of craft `craft` (an index into `vessel.crafts`), -1 when it is not aboard. */
export function findCraftPart(vessel: Vessel, craft: number, instanceId: string): number {
  const parts = vessel.parts;
  for (let i = 0; i < parts.length; i++) {
    const p = parts[i]!;
    if (p.craft === craft && p.instanceId === instanceId) return i;
  }
  return -1;
}

/** Instance id of petal `k` of the fairing part `fairingInstanceId` (the one part of a vessel of its own). */
export const panelInstanceId = (fairingInstanceId: string, k: number): string => `${fairingInstanceId}#panel${k}`;

/**
 * The instance id of the fairing a petal part came from: the inverse of `panelInstanceId` for the petal's
 * own index. The simulation states it in the snapshot (`PartSnapshot.panel.of`), so that no consumer takes
 * the petal's id apart. null for a part that is not such a petal.
 */
export function fairingOfPanel(part: PartRuntime): string | null {
  if (!part.panel) return null;
  const suffix = `#panel${part.panel.index}`;
  return part.instanceId.endsWith(suffix) ? part.instanceId.slice(0, -suffix.length) : null;
}

/**
 * The `partId` an event names a part with: its part key `craftId/instanceId`, in every event and for a vessel
 * of one craft too (one form since the tighten step after sub-wave 3.2; until then a vessel of one craft
 * named the part by its instance id). A consumer compares it with the key of a part.
 */
export function eventPartId(vessel: Vessel, part: PartRuntime): string {
  return partKey(vessel.crafts[part.craft]!.craftId, part.instanceId);
}

/** Instance id of the root part of a craft (the part the craft's identity goes with). */
export function craftRootInstanceId(craft: CraftRuntime): string {
  return craft.root;
}

/**
 * The record of the craft that leaves `from` at `tick` as the piece whose root part is `rootInstanceId` and whose SOLO id is
 * `solo` (./ident.ts): a copy of the stage state under its own id (`craftIdOfPiece`), with the lineage. The solo id is stated
 * on the record only where it is not the old rule's (`singleCraftVesselId`).
 */
export function pieceCraft(from: CraftRuntime, rootInstanceId: string, tick: number, solo: string): CraftRuntime {
  const c: CraftRuntime = {
    ...from,
    craftId: craftIdOfPiece(from.craftId, rootInstanceId, solo),
    parent: from.craftId,
    root: rootInstanceId,
    joinedTick: tick,
    pending: [],
    policy: { ...from.policy, helm: typeof from.policy.helm === 'string' ? from.policy.helm : from.policy.helm.slice() },
  };
  // (The parent's own solo id is not the piece's.)
  delete c.solo;
  if (solo !== singleCraftVesselId(c)) c.solo = solo;
  return c;
}

/**
 * THE OLD RULE of the id of a vessel of ONE craft: the craft id for a craft that was launched; for a piece craft
 * `<launched craft of its lineage>~<instance id of its root part>`. A craft's solo id is this unless it states another
 * (`CraftRuntime.solo`; `soloIdOf` of ./ident.ts is the id a vessel of the craft bears).
 */
export function singleCraftVesselId(craft: CraftRuntime): string {
  return craft.parent === null ? craft.craftId : `${launchedCraftId(craft.craftId)}~${craft.root}`;
}

/** Throws unless `id` is usable as a launch name (a part's instance id in a vehicle): `assertIssuedId`, and no '#' (a petal's name, `<fairing>#panel<k>`). */
export function assertLaunchName(id: string, what: string): void {
  assertIssuedId(id, what);
  if (id.includes('#')) throw new Error(`${what}: "${id}" contains '#', which composes a fairing petal's name (\`<fairing>#panel<k>\`)`);
}

/**
 * Vessel and craft ids unique by construction.
 *
 * THE STATE. Every part has an ORIGIN - the craft it was launched in and its name there, which no other part of the
 * universe shares - and a COUNT of the piece craft it has rooted (`PartRuntime.originCraft`, `.originName`, `.rooted`).
 * Every craft has a SOLO id (`CraftRuntime.solo`): the id a vessel of that craft alone bears. All of it is the vessel's own
 * state, in its bytes, and goes wherever its part or craft goes. EACH IS HELD ONLY WHERE IT IS NOT WHAT ITS PLACE SAYS
 * (the canonical form, `canonIdent`): the origin (the launched craft of the part's craft's id, its instance id); the count
 * 1 for the root part of a piece craft, 0 for any other part; the solo id the old rule's (`singleCraftVesselId`). So a
 * vessel none of whose parts ever passed through a weld holds none of it - in memory (its leaves and its shape's mark are
 * what they were) and in its bytes.
 *
 * THE RULES:
 *  S1 a part's origin is set where it comes into being - `buildVehicle` (the craft of its tree, its instance id), a
 *     fairing's petal (`petalOrigin`: the fairing's origin craft, `<the fairing's origin name>#panel<k>`) - and is never
 *     written again; S2 its count is raised by one each time a division makes a new craft with it as root (`rootPiece`); a
 *     petal is made with 1;
 *  S3 the solo id of that craft is `<origin craft>~<origin name>` at count 1, `<origin craft>~<origin name>~<count>` after
 *     (`soloIdFor`), and THE CRAFT KEEPS IT: a vessel of one craft bears its craft's solo id (`soloIdOf`) - a new piece, a
 *     craft alone again after an undock, also when its root part is gone;
 *  S4 the craft id of the piece: ./ids.ts `craftIdOfPiece`;
 *  S6 a weld changes no origin and no count (`pinIdent` before the parts change craft, `canonIdent` after); the name of the
 *     base craft's root is taken (./weld.ts), so only a craft's root part ever bears its root's name;
 *  S7 the launch clamps' weld (./split.ts `mergeVessels`, inside the stage action that cut them) TAKES BACK the count each
 *     sibling's root took in that cut: no clamp of any flight states a count;
 *  S8 the island issues nothing: the ids are final here (src/sim/island/island.ts `issue` is a guard, counted).
 *
 * WHY NOTHING IS ISSUED TWICE : no two parts share an origin (a launched craft's id is the universe's
 * and unique, a vehicle names a part once, a petal's name holds '#', which no launch name does); a part takes each value of
 * its count once (it only rises, and a part is in one vessel of the universe at a time); and a solo id reads back as its
 * (origin, count) (no '~' in an origin craft or name). So a solo id is made of one (part, count) and is made once - whatever
 * became of its first bearer: destroyed, in another island, stored, welded away (its root part carries its count on).
 */
import { launchedCraftId, singleCraftVesselId } from './ids';
import type { CraftRuntime, PartRuntime, Vessel } from './types';

/** A part's origin: the craft it was launched in and its name there. */
export interface PartOrigin {
  craft: string;
  name: string;
}

/** The count a part's place says: 1 for the root part of a piece craft (it rooted that piece), 0 for any other part. */
export const defaultRooted = (craft: CraftRuntime, p: PartRuntime): number => (craft.parent !== null && p.instanceId === craft.root ? 1 : 0);

/** The origin of part `p` of `v`. */
export function originOf(v: Vessel, p: PartRuntime): PartOrigin {
  return { craft: p.originCraft ?? launchedCraftId(v.crafts[p.craft]!.craftId), name: p.originName ?? p.instanceId };
}

/** The count of part `p` of `v`. */
export function rootedOf(v: Vessel, p: PartRuntime): number {
  return p.rooted ?? defaultRooted(v.crafts[p.craft]!, p);
}

/** The solo id of a piece rooted at a part of origin (`craft`, `name`) whose count is `count` (1 or more). */
export const soloIdFor = (craft: string, name: string, count: number): string => (count <= 1 ? `${craft}~${name}` : `${craft}~${name}~${count}`);

/** The id a vessel of craft `c` alone bears. */
export const soloIdOf = (c: CraftRuntime): string => c.solo ?? singleCraftVesselId(c);

/** A solo id read back: its origin and count (the inverse of `soloIdFor`); null for an id of another form. */
export function parseSoloId(id: string): { craft: string; name: string; count: number } | null {
  const s = id.split('~');
  if (s.length === 2 && s[0] !== '' && s[1] !== '' && s[0] !== 'a') return { craft: s[0]!, name: s[1]!, count: 1 };
  if (s.length === 3 && s[0] !== '' && s[1] !== '' && s[0] !== 'a' && /^[1-9][0-9]*$/.test(s[2]!) && Number(s[2]) >= 2) return { craft: s[0]!, name: s[1]!, count: Number(s[2]) };
  return null;
}

/** The part's origin and count stated on it whatever its place says (before a change of its craft or its name). */
export function pinIdent(v: Vessel, p: PartRuntime): void {
  const o = originOf(v, p);
  const g = rootedOf(v, p);
  p.originCraft = o.craft;
  p.originName = o.name;
  p.rooted = g;
}

/** The canonical form of a part (where it is now): what its place says is not held. */
function canonPart(v: Vessel, p: PartRuntime): void {
  const craft = v.crafts[p.craft]!;
  if (p.originCraft !== undefined || p.originName !== undefined) {
    if ((p.originCraft ?? launchedCraftId(craft.craftId)) === launchedCraftId(craft.craftId) && (p.originName ?? p.instanceId) === p.instanceId) {
      delete p.originCraft;
      delete p.originName;
    } else {
      p.originCraft ??= launchedCraftId(craft.craftId);
      p.originName ??= p.instanceId;
    }
  }
  if (p.rooted !== undefined && p.rooted === defaultRooted(craft, p)) delete p.rooted;
}

/** The canonical form of a vessel's identity: of every part and every craft, only what its place does not say. */
export function canonIdent(v: Vessel): void {
  for (const p of v.parts) canonPart(v, p);
  for (const c of v.crafts) if (c.solo !== undefined && c.solo === singleCraftVesselId(c)) delete c.solo;
}

/** The count of part `p` (of craft `craft` now) set to `g`, held only where its place does not say it. */
export function setRooted(craft: CraftRuntime, p: PartRuntime, g: number): void {
  if (g === defaultRooted(craft, p)) delete p.rooted;
  else p.rooted = g;
}

/**
 * S2, S3: part `p`, of the craft `from` before a division, roots a new piece craft. Its count after the rise and the solo
 * id of the piece (the caller makes the craft with it and sets the count on the part where it is then: `setRooted`).
 */
export function rootPiece(from: CraftRuntime, p: PartRuntime): { solo: string; rooted: number } {
  const g = (p.rooted ?? defaultRooted(from, p)) + 1;
  return { solo: soloIdFor(p.originCraft ?? launchedCraftId(from.craftId), p.originName ?? p.instanceId, g), rooted: g };
}

/** S1: the origin of petal `k` of the fairing part `fairing` of `v` (the fairing's origin craft, its origin name `#panel<k>`). */
export function petalOrigin(v: Vessel, fairing: PartRuntime, k: number): PartOrigin {
  const o = originOf(v, fairing);
  return { craft: o.craft, name: `${o.name}#panel${k}` };
}

/** Whether a vessel states anything of its identity (an origin, a count, a solo id): what the codec's IDENT block holds. */
export function identStated(v: Vessel): boolean {
  return v.parts.some((p) => p.originCraft !== undefined || p.rooted !== undefined) || v.crafts.some((c) => c.solo !== undefined);
}

/** What a vessel states of its identity as one string ('' when nothing: almost every vessel): part of a state copy's shape (./state.ts). */
export function identKey(v: Vessel): string {
  if (!identStated(v)) return '';
  let s = '';
  v.crafts.forEach((c, i) => {
    if (c.solo !== undefined) s += `c${i}=${c.solo};`;
  });
  v.parts.forEach((p, i) => {
    if (p.originCraft !== undefined || p.rooted !== undefined) s += `p${i}=${p.originCraft ?? ''}~${p.originName ?? ''}~${p.rooted ?? ''};`;
  });
  return s;
}

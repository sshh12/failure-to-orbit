/**
 * A VESSEL AS ITS CRAFT AND THE JOINTS BETWEEN THEM: what a document says a vessel is built of, whoever reads it and wherever the
 * vessel is. What is put away and what is seen of somebody else's ship are built here, so they are the same ship.
 */
import type { AssemblyLink } from '@/core/contracts/assembly';
import type { DefLibrary } from '@/core/contracts/defs';
import type { PartKey } from '@/core/contracts/ids';
import type { CraftDoc, LinkDoc, PartDoc } from '@/core/contracts/settlement';
import { DEFAULT_ACCESS } from '@/core/contracts/things';
import { hashText } from '@/core/defs/hash';
import { quat, type Quat, type QuatTuple } from '@/core/math/quat';
import { v3, type Vec3, type Vec3Tuple } from '@/core/math/vec3';
import { shownBlocks } from '../modules/document';
import { computeMassProps, crewAliveOf, defaultControlPart, dockFace, structureOf, type PartRuntime, type Vessel } from '../vessel';
import { emptyVessel } from '../vessel/assemble';
import { settleStored } from '../vessel/structure';
import { buildCraft, craftDocOf } from './craft';

/** What a vessel is built of. `place`: where the first part of each craft after the first stands, in the axes of the vessel. */
export interface StructureDoc {
  crafts: CraftDoc[];
  links: LinkDoc[];
  place: { p: Vec3Tuple; q: QuatTuple }[];
}

const isStraight = (q: Quat): boolean => q.x === 0 && q.y === 0 && q.z === 0;
const plain = (v: Vec3): Vec3Tuple => [v.x + 0, v.y + 0, v.z + 0];
const plainTurn = (q: Quat): QuatTuple => [q.x + 0, q.y + 0, q.z + 0, q.w + 0];

/** The craft of a document put together as one vessel, which is nowhere yet and whose stores are not worked out. `dropped`: what the document names and these definitions do not have. */
export function joined(id: string, name: string, doc: StructureDoc, defs: DefLibrary): { vessel: Vessel; dropped: string[] } {
  const dropped: string[] = [];
  const built = doc.crafts.map((c) => {
    const b = buildCraft(defs, c, doc.links.filter((l) => l.a.craft === c.craft || l.b.craft === c.craft));
    dropped.push(...b.dropped);
    return b;
  });
  const v = emptyVessel(id, name, built[0]!.craft);
  v.crafts = built.map((b) => b.craft);
  built.forEach(({ parts }, craft) => {
    const first = parts[0]!;
    const place = craft === 0 ? null : doc.place[craft - 1]!;
    const to = { pos: place ? v3.fromTuple(place.p) : v3.zero(), rot: place ? quat.fromTuple(place.q) : quat.identity() };
    const offset = v.parts.length;
    // (Everything goes with the craft's first part, which is put exactly where the document has it.)
    const turn = isStraight(first.rot) ? to.rot : quat.normalize(quat.mul(to.rot, quat.conj(first.rot)));
    parts.forEach((p, i) => {
      v.parts.push({ ...p, craft, parent: p.parent < 0 ? -1 : p.parent + offset, ...(i === 0 ? to : { pos: v3.add(to.pos, quat.rotate(turn, v3.sub(p.pos, first.pos))), rot: isStraight(turn) ? p.rot : quat.normalize(quat.mul(turn, p.rot)) }) });
    });
  });
  for (const l of doc.links) {
    const link = linkOf(v, l);
    if (link === null) dropped.push(`${l.a.craft}/${l.a.part} - ${l.b.craft}/${l.b.part}`);
    else v.links.push(link);
  }
  return { vessel: v, dropped };
}

export function partAt(v: Vessel, key: PartKey): number {
  const craft = v.crafts.findIndex((c) => c.craftId === key.craft);
  return craft < 0 ? -1 : v.parts.findIndex((p) => p.craft === craft && p.instanceId === key.part);
}

/** A joint by what is there to hold it: where a port is gone with its vehicle, the craft hangs by its first part. Null when a craft is not aboard. */
function linkOf(v: Vessel, l: LinkDoc): AssemblyLink | null {
  const end = (key: PartKey): number => {
    const part = partAt(v, key);
    return part >= 0 ? part : v.parts.findIndex((p) => v.crafts[p.craft]!.craftId === key.craft);
  };
  const [a, b] = [end(l.a), end(l.b)];
  if (a < 0 || b < 0) return null;
  const { roll, join, gap } = l;
  // (A load's joint says by its order who holds and who is held.)
  if (join === 'latch' || join === 'stowed') return { a, b, roll, join, gap };
  // (A joint is opened along the axis of its first port.)
  const opens = (p: PartRuntime): boolean => dockFace(p) !== null;
  return !opens(v.parts[a]!) && opens(v.parts[b]!) ? { a: b, b: a, roll: -roll, join, gap } : { a, b, roll, join, gap };
}

// ------------------------------------------------------------------------------------------- as others see it

/** What anybody may see of a craft: its name, how it is built and set, and nothing of what it holds, how worn or warm it is, whose it was, or what its owner allows. `built`: the vessel it is of. */
function seenCraft(c: CraftDoc, built: Vessel): CraftDoc {
  const parts: Record<string, PartDoc> = {};
  for (const [id, { res: _res, temp: _temp, dose: _dose, damage: _damage, state, ...rest }] of Object.entries(c.parts)) {
    const part = state === undefined ? undefined : built.parts[partAt(built, { craft: c.craft, part: id })];
    const shown = part === undefined ? {} : shownBlocks(part.def, state!);
    const doc: PartDoc = Object.keys(shown).length > 0 ? { ...rest, state: shown } : rest;
    if (Object.keys(doc).length > 0) parts[id] = doc;
  }
  const { lends: _lends, joined: _joined, last: _last, ...rest } = c;
  return { ...rest, owner: null, access: DEFAULT_ACCESS.structure, placedBy: null, parts };
}

/** What anybody may see of a vessel that flies. */
export function seenOf(v: Vessel, defs: DefLibrary): StructureDoc {
  const key = (part: number): PartKey => ({ craft: v.crafts[v.parts[part]!.craft]!.craftId, part: v.parts[part]!.instanceId });
  return {
    crafts: v.crafts.map((_, i) => seenCraft(craftDocOf(defs, v, i), v)),
    links: v.links.map((l) => ({ a: key(l.a), b: key(l.b), roll: l.roll + 0, join: l.join, gap: l.gap })),
    place: v.crafts.slice(1).map((_, i) => {
      const first = v.parts.find((p) => p.craft === i + 1)!;
      return { p: plain(first.pos), q: plainTurn(first.rot) };
    }),
  };
}

/** What anybody may see of a vessel that is put away as `doc`: the same as of the one that flew. */
export function seenIn(id: string, doc: StructureDoc, defs: DefLibrary): StructureDoc {
  const { vessel } = joined(id, '', doc, defs);
  return { crafts: doc.crafts.map((c) => seenCraft(c, vessel)), links: doc.links, place: doc.place };
}

/**
 * THE REVISION OF A VESSEL IS A HASH OF WHAT IS SEEN OF HOW IT IS BUILT, never 0. That says nothing that changes by itself all the time, so
 * it is the same number whenever somebody looks, after a restart, on another host and on a page that held the vessel itself, and
 * nobody has to keep a count.
 */
export const revisionOf = (doc: StructureDoc): number => parseInt(hashText(JSON.stringify(doc)).slice(0, 8), 16) || 1;

/** The vessel a document describes, for the picture: whole, and nowhere. */
export function builtOf(id: string, doc: StructureDoc, defs: DefLibrary): Vessel {
  const { vessel: v } = joined(id, doc.crafts[0]!.name, doc, defs);
  v.crewAlive = crewAliveOf(v.parts);
  v.helm = { craft: 0, controlPart: defaultControlPart(v, 0) };
  settleStored(v);
  computeMassProps(v);
  structureOf(v);
  return v;
}

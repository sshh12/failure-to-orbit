/**
 * WHAT HAS HAPPENED TO A SETTLEMENT, PUT INTO ITS DOCUMENT. One function for the store, the journal, the wire and the page: whoever
 * holds revision n and is told change n + 1 holds what everybody else holds. Nothing is judged here (./ops.ts).
 */
import type { CraftId } from '@/core/contracts/ids';
import type { LinkDoc, PartDoc, SettlementChange, SettlementDoc, SettlementModule } from '@/core/contracts/settlement';

type Setting = NonNullable<SettlementChange['set']>[number];

/** Whether `change` is the next one for `doc`. When it is not, the whole document must be asked for. */
export const follows = (doc: SettlementDoc, change: SettlementChange): boolean => change.settlement === doc.id && change.revision === doc.revision + 1;

/**
 * The document after `change`. What the change does not name keeps its very objects, so whatever was made from a module (its parts,
 * its solid shape) is still that module's. Throws on a change that is not the next one or that names what is not there.
 */
export function applyChange(doc: SettlementDoc, change: SettlementChange): SettlementDoc {
  if (!follows(doc, change)) throw new Error(`change ${change.revision} of "${change.settlement}" does not follow revision ${doc.revision} of "${doc.id}"`);
  let { modules, links } = doc;
  const missing = (craft: CraftId): never => {
    throw new Error(`change ${change.revision} of "${doc.id}" names "${craft}", which does not stand there`);
  };

  if (change.remove !== undefined) {
    const gone = new Set(change.remove);
    for (const craft of gone) if (!modules.some((m) => m.craft === craft)) missing(craft);
    modules = modules.filter((m) => !gone.has(m.craft));
    links = links.filter((l) => !gone.has(l.a.craft) && !gone.has(l.b.craft));
  }
  if (change.cut !== undefined) {
    const cut = change.cut;
    links = links.filter((l) => !cut.some(([a, b]) => joins(l, a, b)));
  }
  if (change.set !== undefined) {
    for (const s of change.set) if (!modules.some((m) => m.craft === s.craft)) missing(s.craft);
    const set = change.set;
    modules = modules.map((m) => set.filter((s) => s.craft === m.craft).reduce(setModule, m));
  }
  if (change.add !== undefined) {
    for (const m of change.add) if (modules.some((x) => x.craft === m.craft)) throw new Error(`"${m.craft}" stands in "${doc.id}" already`);
    modules = [...modules, ...change.add].sort((a, b) => (a.craft < b.craft ? -1 : 1));
  }
  if (change.link !== undefined) links = [...links, ...change.link];

  return {
    ...doc,
    ...change.doc,
    revision: change.revision,
    modules,
    links,
    claims: change.claims ?? doc.claims,
    ...(change.filled !== undefined ? { filled: change.filled } : {}),
  };
}

type End = LinkDoc['a'];
const samePart = (a: End, b: End): boolean => a.craft === b.craft && a.part === b.part;
/** Whether the link is the one between these two ports, whichever is named first. */
export const joins = (l: LinkDoc, a: End, b: End): boolean => (samePart(l.a, a) && samePart(l.b, b)) || (samePart(l.a, b) && samePart(l.b, a));

function setModule(m: SettlementModule, s: Setting): SettlementModule {
  const next = { ...m };
  if (s.name !== undefined) next.name = s.name;
  if (s.access !== undefined) next.access = s.access;
  if (s.owner !== undefined) next.owner = s.owner;
  if (s.part !== undefined) {
    const part = setPart(m.parts[s.part] ?? {}, s);
    const { [s.part]: _was, ...others } = m.parts;
    next.parts = Object.keys(part).length > 0 ? { ...others, [s.part]: part } : others;
  }
  return next;
}

/** Only what differs from a new part is written. */
function setPart(was: PartDoc, s: Setting): PartDoc {
  // (Nothing else is worth saying of a part that is gone.)
  if (s.gone) return { gone: true };
  if (s.damage === undefined) return was;
  const { damage: _damage, zones: had, ...rest } = was;
  const damage = s.zone === undefined ? s.damage : was.damage;
  const zones = { ...had };
  if (s.zone !== undefined) {
    if (s.damage > 0) zones[s.zone] = s.damage;
    else delete zones[s.zone];
  } else if (s.damage === 0) for (const z of Object.keys(zones)) delete zones[z];
  const next: PartDoc = rest;
  // A part mended whole has no dents either.
  if (s.zone === undefined && s.damage === 0) delete next.dents;
  if (damage !== undefined && damage > 0) next.damage = damage;
  if (Object.keys(zones).length > 0) next.zones = zones;
  return next;
}

/**
 * Which modules can be TOUCHED otherwise in `after` than in `before`: come, gone, moved, changed in shape or damage, or with a
 * tunnel at one of their ports that came or went. A new name or owner wakes nobody. In the order of their ids.
 */
export function diffKeys(before: SettlementDoc | null, after: SettlementDoc | null): CraftId[] {
  const out = new Set<CraftId>();
  const was = new Map((before?.modules ?? []).map((m) => [m.craft, m]));
  for (const m of after?.modules ?? []) {
    const old = was.get(m.craft);
    was.delete(m.craft);
    if (old === undefined || !same(old.p, m.p) || !same(old.q, m.q) || !same(old.parts, m.parts) || old.vehicle !== m.vehicle || !same(old.design, m.design)) out.add(m.craft);
  }
  for (const craft of was.keys()) out.add(craft);
  const had = before?.links ?? [];
  const has = after?.links ?? [];
  const ends = (l: LinkDoc): void => void out.add(l.a.craft).add(l.b.craft);
  for (const l of had) if (!has.some((x) => sameLink(x, l))) ends(l);
  for (const l of has) if (!had.some((x) => sameLink(x, l))) ends(l);
  return [...out].sort();
}

/** Documents are plain JSON, and what did not change is mostly the same object. */
const same = (a: unknown, b: unknown): boolean => a === b || JSON.stringify(a) === JSON.stringify(b);
const sameLink = (a: LinkDoc, b: LinkDoc): boolean => a === b || (joins(a, b.a, b.b) && a.join === b.join && a.gap === b.gap);

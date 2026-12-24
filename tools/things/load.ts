/** The things of data/defs/things, as the pictures and the check want them. */
import type { DefLibrary, PaintDef, TyreDef } from '../../src/core/contracts/defs';
import { fsDefSource } from '../../src/core/defs/fsSource';
import { loadDefs, resolveRefs, type DefSource } from '../../src/core/defs/loader';
import { expandForm } from '../../src/core/defs/things';
import type { FormSource, KitDef, LookPiece } from '../../src/core/contracts/form';
import { DEG } from '../../src/core/math/scalar';
import type { Person, Thing, World } from '../../src/render/vehicle/kit/check';

export interface Loaded extends Thing {
  id: string;
  /** The pieces its kits bring, which a thing without a look is still drawn with. */
  pieces: LookPiece[];
  /** Colours an owner may choose, by name. */
  paints: Readonly<Record<string, PaintDef>>;
}

/** Under less than this nothing is held down enough to drive, m/s^2. */
const DRIVEN = 1;

function worldOf({ rules, gear = {}, bodies, sections = {} }: DefLibrary): World {
  const person = ({ r, h, step, slope }: { r: number; h: number; step: number; slope: number }): Person => ({ r, h, step, walkable: Math.cos(slope * DEG) });
  const people = Object.values(rules ?? {}).find((r) => r.person)?.person;
  const suits = Object.values(gear).flatMap((g) => (g.kind === 'suit' ? [g] : [])).sort((a, b) => b.r - a.r);
  if (!people || !suits[0]) throw new Error('nobody can try these things: data/defs has no rules/persons.json or no suit');
  return {
    suited: person(suits[0]),
    clothed: person(people.size),
    tyres: Object.fromEntries(Object.entries(sections).flatMap(([file, def]) => (file.startsWith('tyres/') ? [[(def as TyreDef).id, def as TyreDef]] : []))),
    gravities: Object.values(bodies).flatMap((b) => (b.terrain && b.surface !== 'none' && b.mu / b.radius ** 2 > DRIVEN ? [b.mu / b.radius ** 2] : [])),
  };
}

/** Every thing there is, or the ones named. A definition that does not load is told by the loader, with its file. */
export async function loadThings(source: DefSource = fsDefSource(), only?: readonly string[]): Promise<Loaded[]> {
  const defs = await loadDefs(source);
  const files = await source.list();
  const read = async <T>(file: string): Promise<T> => (await resolveRefs(await source.read(file), file, source)) as T;
  const all = files.flatMap((f) => /^things\/([^/]+)\/form\.json$/.exec(f)?.[1] ?? []);
  const missing = only?.filter((id) => !all.includes(id)) ?? [];
  if (missing.length > 0) throw new Error(`there is no thing "${missing.join('", "')}" (${all.join(', ')})`);
  const kits: Record<string, KitDef> = {};
  for (const f of files) {
    const id = /^kits\/([^/]+)\.json$/.exec(f)?.[1];
    if (id) kits[id] = await read<KitDef>(f);
  }
  const vehicles = Object.values(defs.vehicles);
  const world = worldOf(defs);
  return Promise.all(
    all.filter((id) => !only || only.length === 0 || only.includes(id)).map(async (id): Promise<Loaded> => {
      const { walls, pieces } = expandForm(await read<FormSource>(`things/${id}/form.json`), kits);
      // What no vehicle is made of stands somewhere: a house, a pallet.
      const kind = vehicles.find((v) => v.parts.some((p) => p.def === id))?.kind ?? 'structure';
      return { id, part: defs.parts[id]!, walls, pieces: pieces.map((p) => p.piece), kind, world, paints: defs.materials?.paints ?? {} };
    }),
  );
}

/**
 * WHAT THINGS ARE DRAWN WITH: `data/defs/render/materials/<set>.json` are lists of materials, paints.json beside them the
 * colours an owner may choose. Looks name both by id. Nothing here is drawn; the renderers read the library.
 */
import type { MaterialDef, MaterialLibrary, PaintDef } from '../contracts/defs';
import { MATERIAL_ID } from '../contracts/render';
import { is, isObject, listOf, number, optional, positive, record, share, text } from './formFields';
import { ThingError } from './things';

export const MATERIALS_DIR = 'render/materials/';
const PAINTS = `${MATERIALS_DIR}paints.json`;

const colour = is((x) => Array.isArray(x) && x.length === 3 && x.every((c) => typeof c === 'number' && c >= 0), 'a linear colour: three numbers from 0');
const layer = (x: unknown): boolean => Number.isInteger(x) && (x as number) >= -1;

const MATERIAL = record({
  id: text,
  color: colour,
  metallic: share,
  roughness: share,
  tile: optional(is((x) => Array.isArray(x) && x.length === 2 && x.every((c) => typeof c === 'number' && c >= 0), 'two lengths from 0')),
  tex: optional(record({ a: optional(text), n: optional(text), o: optional(text), e: optional(text) })),
  clearcoat: optional(share),
  clearcoatRoughness: optional(share),
  anisotropy: optional(number),
  emissive: optional(colour),
  doubleSided: optional(is((x) => typeof x === 'boolean', 'true or false')),
  shading: optional(is((x) => typeof x === 'string' && Object.hasOwn(MATERIAL_ID, x), `one of ${Object.keys(MATERIAL_ID).join(', ')}`)),
  alphaCutoff: optional(positive),
  lite: is((x) => Array.isArray(x) && x.length === 2 && x.every(layer), 'the layers of its colour map and its normal map, -1 = none'),
});
const PAINT = record({ id: text, name: text, color: colour });

function byId<T extends { id: string }>(files: readonly { file: string; content: unknown }[], check: typeof MATERIAL, what: string): Record<string, T> {
  const out: Record<string, T> = {};
  for (const { file, content } of files) {
    const wrong = listOf(is(isObject, 'an object'))(content, what);
    if (wrong !== null) throw new ThingError(file, wrong);
    (content as T[]).forEach((m, i) => {
      const place = typeof m.id === 'string' ? `${what} "${m.id}"` : `${what}[${i}]`;
      const bad = check(m, '');
      if (bad !== null) throw new ThingError(file, `${place}: ${bad}`);
      if (Object.hasOwn(out, m.id)) throw new ThingError(file, `${place}: there are two of this name`);
      out[m.id] = m;
    });
  }
  return out;
}

/** The materials and paints of these files of the folder; undefined when there are none. */
export function materialLibrary(files: readonly { file: string; content: unknown }[]): MaterialLibrary | undefined {
  if (files.length === 0) return undefined;
  return {
    materials: byId<MaterialDef>(files.filter((f) => f.file !== PAINTS), MATERIAL, 'materials'),
    paints: byId<PaintDef>(files.filter((f) => f.file === PAINTS), PAINT, 'paints'),
  };
}

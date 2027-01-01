/**
 * THE OUTFITS OF PEOPLE as models: every piece of somebody at every level, of the middle build. An instance has one tint and may have
 * faces that are not of its colour, so a piece is a model for its skin, one for its cloth and one for what keeps the colour of its material.
 */
import type { MeshData } from '@/core/contracts/render';
import type { Vec3Tuple } from '@/core/math/vec3';
import { PIECES, type Piece } from '../shared/human';
import { WARDROBE, type Outfit } from '../shared/outfits';
import { MeshBuilder, unifyMaterials, type BuiltMesh } from './geom/builder';
import { argsOf, PIECES as KIT, type PieceContext } from './kit';
import { isPane } from './materials';
import { facesOf } from './parts/kit';
import type { PartModel } from './parts/types';

/** What is dyed of a model: in the wearer's skin (with the hair on it), in the colour of their cloth, or nothing. */
export type Dye = 'skin' | 'cloth' | 'plain';
const DYES: readonly Dye[] = ['skin', 'cloth', 'plain'];

export interface PersonModel extends PartModel {
  /** By LOD: the level it was made for. One of which nothing is seen from there has no LOD. */
  levels: readonly number[];
  person: { piece: Piece; dye: Dye; /** Something of its outline is its own: what lies close on the rest of its piece has no shadow. */ casts: boolean };
}

const LEVELS = [0, 1, 2, 3] as const;
/** What stands out this little from the rest of its piece shows in no shadow, m. */
const CLOSE = 0.03;

function outfitOfId(id: string): Outfit {
  const { clothes, suits, other } = WARDROBE;
  const found = [clothes, other, ...suits.values()].find((o) => o.id === id);
  if (!found) throw new Error(`people: there is no outfit "${id}"`);
  return found;
}

const contains = (a: MeshData['bounds'], b: MeshData['bounds']): boolean => [0, 1, 2].every((i) => b.min[i]! >= a.min[i]! - CLOSE && b.max[i]! <= a.max[i]! + CLOSE);
const sizeOf = ({ min, max }: MeshData['bounds']): number => (max as Vec3Tuple).reduce((s, c, i) => s + c - min[i]!, 0);

/** The models of an outfit; with `open` those of its head alone, the visor up. */
export function outfitModels(id: string, open: boolean): Record<string, PersonModel> {
  const { wear, faces } = outfitOfId(id);
  const kit = KIT.get('person-part')!;
  const materialOf = (face: string): string => {
    const material = faces[face];
    if (material === undefined) throw new Error(`people: outfit "${id}" names no material for the face "${face}"`);
    return material;
  };
  const dyeOf = (material: string): Dye => (material === faces.skin || material === faces.hair ? 'skin' : material === faces.cloth ? 'cloth' : 'plain');
  const make = (piece: Piece, level: PieceContext['level']): BuiltMesh => {
    const errors: string[] = [];
    const args = argsOf(kit, { part: piece, wear, open }, `outfit "${id}"`, errors);
    if (errors.length > 0) throw new Error(errors.join('\n'));
    const b = new MeshBuilder(level);
    kit.make(args, { level, mirrored: false, face: (face) => void b.mat(materialOf(face)).masks(0, 1, 0, 0) }, b);
    return b.build();
  };
  const out: Record<string, PersonModel> = {};
  for (const piece of open ? (['head'] as const) : PIECES) {
    const made = LEVELS.map((level) => {
      const whole = make(piece, level);
      // (Somebody is seen through a clear visor as long as they have a face: a pane would be a dark mirror before it.)
      const behindGlass = whole.materialIds.includes(faces.skin!);
      return DYES.map((dye) => facesOf(whole, (m) => dyeOf(m) === dye && !(behindGlass && isPane(m))));
    });
    DYES.forEach((dye, k) => {
      const levels = LEVELS.filter((level) => made[level]![k] !== null);
      if (levels.length === 0) return;
      const { lods, materials } = unifyMaterials(levels.map((level) => made[level]![k]!));
      const others = made[levels[0]!]!.filter((m, i): m is BuiltMesh => m !== null && i !== k).map((m) => m.bounds);
      const name = `${piece}|${dye}`;
      out[name] = { name: `${id}.${name}`, lods, materials, levels, person: { piece, dye, casts: !others.some((o) => contains(o, lods[0]!.bounds) && sizeOf(o) > sizeOf(lods[0]!.bounds)) } };
    });
  }
  return out;
}

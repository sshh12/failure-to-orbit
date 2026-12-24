/** The pieces a look is made of, as the bakers hold them, and the materials they name. */
import type { QuatTuple } from '../../src/core/math/quat';
import type { Vec3Tuple } from '../../src/core/math/vec3';
import type { BuiltMesh } from '../../src/render/vehicle/geom/builder';
import { decalMatKind, isMatId, materialDef } from '../../src/render/vehicle/materials';
import type { Shape } from './shape';

export interface Place {
  p: Vec3Tuple;
  q: QuatTuple;
}
export const HERE: Place = { p: [0, 0, 0], q: [0, 0, 0, 1] };

/** What moves together, in the axes of its joint. */
export interface Piece {
  joint: string | null;
  zone: string | null;
  glass: boolean;
  /** Where it stands in the thing at rest; none = it shows only in some states. */
  rest: Place[];
  /** Materials are numbers in `Look.materials`; texture coordinates are repeats of their maps. */
  shape: Shape;
}

// ----------------------------------------------------------------------------------------------- materials

/** A slot for the owner's paint is drawn with this material times their colour. */
export const PAINTED = 'paint';
/** A material whose maps are their means: what a far level is drawn with. */
export const MEAN = '.mean';

/** The library's name of what a mesh calls '@slot', 'x' or 'x.mean'. */
export function libraryMaterial(id: string): Parameters<typeof materialDef>[0] {
  const name = id.startsWith('@') ? PAINTED : id.endsWith(MEAN) ? id.slice(0, -MEAN.length) : id;
  if (!isMatId(name)) throw new Error(`there is no material "${name}"`);
  return name;
}
export const isMarking = (id: string): boolean => decalMatKind(libraryMaterial(id)) !== null;
/** Drawn with holes: what is behind it is seen. */
export const isCut = (id: string): boolean => (materialDef(libraryMaterial(id)).alphaCutoff ?? 0) > 0;
export const isTwoSided = (id: string): boolean => materialDef(libraryMaterial(id)).doubleSided === true;

/** The numbers of materials, given out as they come. */
export class Numbering {
  readonly list: string[] = [];
  of(id: string): number {
    const i = this.list.indexOf(id);
    return i >= 0 ? i : this.list.push(id) - 1;
  }
}

/** A generated mesh. `labels`: a name of its own for each triangle, where the look gave it one. */
export function shapeOf(mesh: BuiltMesh, numbers: Numbering, labels?: (material: string, nth: number) => string): Shape {
  const n = mesh.positions.length / 3;
  const { indices, groups } = mesh;
  const material = new Uint16Array(indices.length / 3);
  const uv = new Float32Array(n * 2);
  for (const g of groups) {
    const id = mesh.materialIds[g.material]!;
    const [su, sv] = materialDef(id).uvScale ?? [1, 1];
    for (let i = g.start; i < g.start + g.count; i++) {
      const v = indices[i]!;
      if (i % 3 === 0) material[i / 3] = numbers.of(labels ? labels(id, (i - g.start) / 3) : id);
      uv[v * 2] = mesh.uvs[v * 2]! * su;
      uv[v * 2 + 1] = mesh.uvs[v * 2 + 1]! * sv;
    }
  }
  const mask = new Float32Array(n * 3).fill(1);
  for (let i = 0; i < n * 3 && mesh.masks; i++) mask[i] = mesh.masks[((i / 3) | 0) * 4 + 1 + (i % 3)]! / 255;
  return { p: Float64Array.from(mesh.positions), n: mesh.normals, uv, mask, index: Uint32Array.from(indices), material };
}

/**
 * A look's pieces made into meshes: one per joint and room, so that each moves and is left out by itself. Whoever draws a
 * mesh puts it where its joint stands. No GPU, no DOM.
 */
import type { LookPiece } from '@/core/contracts/form';
import { MeshBuilder, xf, type BuiltMesh, type Xf } from '../geom/builder';
import { laid } from '../../shared/paint';
import { argsOf, PIECES, type PieceContext } from './index';

export interface LookMesh {
  /** Joint of the form it moves with; null = the thing itself. */
  joint: string | null;
  /** Room it is the inside of; null = outside. */
  zone: string | null;
  /** `materialIds` may hold `@slot`: a face in the owner's colour. */
  mesh: BuiltMesh;
}

function placeOf({ at, turn: [x, y, z, w] }: LookPiece): Xf {
  return new Float64Array([
    1 - 2 * (y * y + z * z), 2 * (x * y - z * w), 2 * (x * z + y * w), at[0],
    2 * (x * y + z * w), 1 - 2 * (x * x + z * z), 2 * (y * z - x * w), at[1],
    2 * (x * z - y * w), 2 * (y * z + x * w), 1 - 2 * (x * x + y * y), at[2],
  ]);
}

/** Add a mesh; `mirrored`: as it looks in a mirror that swaps left and right (x). */
function add(b: MeshBuilder, m: BuiltMesh, mirrored: boolean): void {
  const { positions: P, normals: N, tangents: T, uvs, masks, indices, groups, meta } = m;
  const first = b.vertexCount;
  const x = mirrored ? -1 : 1;
  for (let i = 0; i < P.length / 3; i++) {
    b.v(x * P[i * 3]!, P[i * 3 + 1]!, P[i * 3 + 2]!, x * N[i * 3]!, N[i * 3 + 1]!, N[i * 3 + 2]!, x * T[i * 4]!, T[i * 4 + 1]!, T[i * 4 + 2]!, uvs[i * 2]!, uvs[i * 2 + 1]!, x * T[i * 4 + 3]!);
    b.setMask(first + i, masks![i * 4]! / 255, masks![i * 4 + 1]! / 255, masks![i * 4 + 2]! / 255, masks![i * 4 + 3]! / 255);
  }
  const of: { id: string; tri: number }[][] = Array.from({ length: meta.closed.length }, () => []);
  for (const g of groups) for (let t = g.start / 3; t < (g.start + g.count) / 3; t++) of[meta.triComponent[t]!]!.push({ id: m.materialIds[g.material]!, tri: t });
  of.forEach((tris, c) => {
    b.begin(meta.closed[c] === 1, meta.tags[c]);
    for (const { id, tri } of tris) {
      const [p, q, r] = [first + indices[tri * 3]!, first + indices[tri * 3 + 1]!, first + indices[tri * 3 + 2]!];
      b.mat(id);
      if (mirrored) b.tri(p, r, q);
      else b.tri(p, q, r);
    }
  });
}

function put(b: MeshBuilder, piece: LookPiece, level: PieceContext['level'], where: string, over: boolean): void {
  const def = PIECES.get(piece.piece);
  if (!def) throw new Error(`${where}: there is no piece "${piece.piece}"`);
  const wall = piece.piece === 'wall' ? (piece.args as unknown as NonNullable<PieceContext['wall']>) : undefined;
  const errors: string[] = [];
  const args = argsOf(def, wall ? {} : piece.args, where, errors);
  for (const face of Object.keys(piece.materials)) if (face !== '*' && !def.faces.includes(face)) errors.push(`${where}: piece "${def.id}" has no face "${face}" (${def.faces.join(', ')})`);
  if (errors.length > 0) throw new Error(errors.join('\n'));
  const materialOf = (group: string): string => {
    const id = piece.materials[group] ?? piece.materials['*'];
    if (id === undefined) throw new Error(`${where}: the look names no material for the face "${group}" of piece "${def.id}"`);
    return id;
  };
  const ctx: PieceContext = {
    level,
    mirrored: piece.mirrored,
    ...(wall ? { wall } : {}),
    face: (group) => void b.mat(materialOf(group)).masks(0, 1, 0, 0),
    ...(over ? { lay: (group: string) => void b.mat(laid(materialOf(group))).masks(0, 1, 0, 0) } : {}),
  };
  try {
    def.make(args, ctx, b);
  } catch (e) {
    const what = e instanceof Error ? e.message : String(e);
    throw what.startsWith(where) ? e : new Error(`${where}: piece "${def.id}": ${what}`, { cause: e });
  }
}

/** A piece whose second longest side is under this share of the whole thing is a pixel or two wherever the level is drawn: it is left out. */
const SEEN = [0, 0.003, 0.006, 0.06] as const;

interface Made {
  piece: LookPiece;
  place: Xf;
  mesh: BuiltMesh;
  /** The box round it where it stands. */
  middle: readonly number[];
  half: readonly number[];
  /** Its longest side and the next, m. */
  sides: readonly [number, number];
}

/** What a level makes of every piece of which it makes anything. */
function piecesAt(kit: readonly LookPiece[], level: PieceContext['level'], name: string, over: boolean): Made[] {
  const made = kit.map((piece, i): Made => {
    const b = new MeshBuilder(level);
    put(b, piece, level, `${name}, piece ${i + 1}`, over);
    const mesh = b.build();
    const { min, max } = mesh.bounds;
    // The box of the turned box is near enough.
    const place = placeOf(piece);
    const middle = xf.apply(place, [((min[0] + max[0]) / 2) * (piece.mirrored ? -1 : 1), (min[1] + max[1]) / 2, (min[2] + max[2]) / 2]);
    const half = [0, 1, 2].map((r) => [0, 1, 2].reduce((s, c) => s + (Math.abs(place[r * 4 + c]!) * (max[c]! - min[c]!)) / 2, 0));
    const [long, side] = [0, 1, 2].map((c) => max[c]! - min[c]!).sort((p, q) => q - p) as [number, number];
    return { piece, place, mesh, middle, half, sides: [long, side] };
  });
  return made.filter((m) => m.mesh.indices.length > 0);
}

/** The pieces that are large enough to be seen at the level. */
function seenAt(level: PieceContext['level'], drawn: readonly Made[]): Made[] {
  const whole = Math.max(...[0, 1, 2].map((r) => Math.max(...drawn.map((m) => m.middle[r]! + m.half[r]!)) - Math.min(...drawn.map((m) => m.middle[r]! - m.half[r]!))));
  return drawn.filter((m) => m.sides[1] >= SEEN[level] * whole);
}

/** What makes out a thing that is slender all over: its largest pieces, as the coarsest level that has any makes them. */
function largestOf(kit: readonly LookPiece[], level: PieceContext['level'], name: string, over: boolean): Made[] {
  for (const l of ([3, 2, 1, 0] as const).filter((x) => x <= level)) {
    const drawn = piecesAt(kit, l, name, over);
    const area = (m: Made): number => m.sides[0] * m.sides[1];
    const most = Math.max(...drawn.map(area));
    if (drawn.length > 0) return drawn.filter((m) => area(m) >= most / 2);
  }
  return [];
}

/**
 * The meshes of a level of a look. `name` is what an error says first. A joint all of whose pieces are too fine for the level has
 * none; the look as a whole always has one, or a mast would vanish from afar. `over`: with its marks laid over the faces they are painted
 * on (PieceContext.lay).
 */
export function makeLook(kit: readonly LookPiece[], level: PieceContext['level'], name: string, over = false): LookMesh[] {
  const seen = seenAt(level, piecesAt(kit, level, name, over));
  const of = new Map<string, { joint: string | null; zone: string | null; b: MeshBuilder }>();
  for (const { piece, place, mesh } of seen.length > 0 ? seen : largestOf(kit, level, name, over)) {
    const [joint, zone] = [piece.on ?? null, piece.zone];
    const key = JSON.stringify([joint, zone]);
    let to = of.get(key);
    if (!to) of.set(key, (to = { joint, zone, b: new MeshBuilder(level) }));
    const { b } = to;
    b.at(place, () => add(b, mesh, piece.mirrored));
  }
  return [...of.values()].map(({ joint, zone, b }) => ({ joint, zone, mesh: b.build() }));
}

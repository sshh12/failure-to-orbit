import type { LookPiece, LookPieceSource } from '@/core/contracts/form';
import type { QuatTuple } from '@/core/math/quat';
import type { Vec3Tuple } from '@/core/math/vec3';

/** The pieces of a look file as the loader hands them on: turned, and the second of a pair at the other side. */
export function piecesOf(kit: readonly LookPieceSource[]): LookPiece[] {
  return kit.flatMap((p) => {
    const at = (p.at ?? [0, 0, 0]) as Vec3Tuple;
    const [x, y, z] = ((p.rotDeg ?? [0, 0, 0]) as Vec3Tuple).map((d) => (d * Math.PI) / 360) as Vec3Tuple;
    const [a, b, c, d, e, f] = [Math.sin(x), Math.cos(x), Math.sin(y), Math.cos(y), Math.sin(z), Math.cos(z)];
    const turn: QuatTuple = [a * d * f - b * c * e, b * c * f + a * d * e, b * d * e - a * c * f, b * d * f + a * c * e];
    const one: LookPiece = { piece: p.piece, ...(p.on === undefined ? {} : { on: p.on }), zone: p.zone ?? null, at, turn, mirrored: false, materials: { ...(p.material === undefined ? {} : { '*': p.material }), ...p.materials }, args: p.args };
    return p.mirror ? [one, { ...one, at: [-at[0], at[1], at[2]], turn: [turn[0], -turn[1], -turn[2], turn[3]], mirrored: true }] : [one];
  });
}

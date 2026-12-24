/** Boxes round their middle, and solids of an outline [x, y] from z = 0 up to `height`. `chamfer`: how wide the edges are broken. The top looks to +z. */
import type { MeshBuilder } from '../geom/builder';
import type { PieceContext, PieceDef } from './schema';
import { byLevel, plainer, slab, tooFine, type P2 } from './shapes';

function solid(b: MeshBuilder, { level, face }: PieceContext, outline: readonly P2[], z: [number, number], chamfer: number, tag: string): void {
  slab(b, { outline, z, chamfer: tooFine(level, chamfer) ? 0 : chamfer, face: { side: () => face('side'), top: () => face('top'), under: () => face('side') } }, tag);
}

/** An outline as a level needs it; nothing when the whole is too fine. */
function outlined(args: Readonly<Record<string, unknown>>, ctx: PieceContext, b: MeshBuilder, tag: string): void {
  const outline = args['outline'] as P2[];
  const height = args['height'] as number;
  if (outline.length < 3) throw new Error('"outline" needs three points');
  const [w, h] = [0, 1].map((k) => Math.max(...outline.map((p) => p[k]!)) - Math.min(...outline.map((p) => p[k]!))) as [number, number];
  if (tooFine(ctx.level, [w, h, height].sort((a, c) => a - c)[1]!)) return;
  const chamfer = Math.min((args['chamfer'] as number | undefined) ?? 0, height * 0.45);
  solid(b, ctx, plainer(outline, Math.min(w, h) * byLevel(ctx.level, 0, 0.005, 0.02, 0.06)), [0, height], chamfer, tag);
}

export const boxPieces: readonly PieceDef[] = [
  {
    id: 'box',
    faces: ['side', 'top'],
    args: { size: { is: 'numbers', size: 3 }, chamfer: { is: 'number', or: 0 } },
    make(args, ctx, b) {
      const size = args['size'] as [number, number, number];
      const [thin, middle] = [...size].sort((a, c) => a - c) as [number, number];
      if (thin <= 0) throw new Error('"size" must be three lengths over 0');
      if (tooFine(ctx.level, middle)) return;
      const [x, y, z] = [size[0] / 2, size[1] / 2, size[2] / 2];
      solid(b, ctx, [[-x, -y], [x, -y], [x, y], [-x, y]], [-z, z], Math.min(args['chamfer'] as number, thin * 0.45), 'box');
    },
  },
  { id: 'plate', faces: ['side', 'top'], args: { outline: { is: 'rows', size: 2 }, height: { is: 'number', over: 0 } }, make: (args, ctx, b) => outlined(args, ctx, b, 'plate') },
  { id: 'prism', faces: ['side', 'top'], args: { outline: { is: 'rows', size: 2 }, height: { is: 'number', over: 0 }, chamfer: { is: 'number', or: 0 } }, make: (args, ctx, b) => outlined(args, ctx, b, 'prism') },
];

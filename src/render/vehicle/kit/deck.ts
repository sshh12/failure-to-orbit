/**
 * A deck: an outline [x, y] with its top at z = 0 and `thick` under it, `holes` through it, `marks` painted on it. Marks lie inside
 * the outline and touch no hole and no other mark. They are let INTO the top, so nothing flickers however far away one stands; a
 * renderer that can draw them a pixel wide and fainter where they are finer than that has them laid over it (PieceContext.lay).
 */
import type { PieceDef } from './schema';
import { byLevel, holds, plainer, slab, type P2 } from './shapes';

/** Side of a piece of the top, m: a long deck is drawn and lit in parts. */
const TILE = 24;

const sizeOf = (o: readonly P2[]): [number, number] => [0, 1].map((k) => Math.max(...o.map((p) => p[k]!)) - Math.min(...o.map((p) => p[k]!))) as [number, number];
/** Mean width of a line: twice its area over its length round. */
const widthOf = (o: readonly P2[]): number => {
  let [area, round] = [0, 0];
  o.forEach((a, i) => {
    const b = o[(i + 1) % o.length]!;
    area += a[0] * b[1] - a[1] * b[0];
    round += Math.hypot(b[0] - a[0], b[1] - a[1]);
  });
  return Math.abs(area) / round;
};

export const deckPieces: readonly PieceDef[] = [
  {
    id: 'deck',
    faces: ['top', 'side', 'under', 'mark'],
    args: { outline: { is: 'rows', size: 2 }, holes: { is: 'outlines', or: [] }, thick: { is: 'number', over: 0 }, marks: { is: 'outlines', or: [] } },
    make(args, { level, face, lay }, b) {
      const outline = args['outline'] as P2[];
      if (outline.length < 3) throw new Error('"outline" needs three points');
      const size = Math.min(...sizeOf(outline));
      const least = byLevel(level, 0, lay ? 0 : 0.1, lay ? 0 : 0.25, Infinity);
      const holes = (args['holes'] as P2[][]).filter((h) => Math.min(...sizeOf(h)) >= size * byLevel(level, 0, 0, 0.02, 0.15));
      // Marks and holes were drawn against the whole outline: it is made plainer only where no mark is left and every hole still fits.
      const plain = level === 3 ? plainer(outline, size * 0.02) : outline;
      slab(
        b,
        {
          outline: holes.every((h) => holds(plain, h)) ? plain : outline,
          holes,
          marks: (args['marks'] as P2[][]).filter((m) => widthOf(m) >= least),
          z: [-(args['thick'] as number), 0],
          ...(level < 2 ? { tile: TILE } : {}),
          face: { top: () => face('top'), side: () => face('side'), under: () => face('under'), mark: () => (lay ?? face)('mark') },
          over: lay !== undefined,
        },
        'deck',
      );
    },
  },
];

/**
 * THE PIECES a look is put together from, by id. No GPU and no DOM: the pack's baker and the contact sheet make them in Node. A new piece
 * is one entry in a file here; a new file is one line below.
 */
import { boxPieces } from './box';
import { deckPieces } from './deck';
import { doorPieces } from './door';
import { fittingsPieces } from './fittings';
import { furniturePieces } from './furniture';
import { glassPieces } from './glass';
import { hullPieces } from './hull';
import { loftPieces } from './loft';
import { nozzlePieces } from './nozzle';
import { personPieces } from './person';
import { plantsPieces } from './plants';
import { ringPieces } from './ring';
import { sheetPieces } from './sheet';
import { stairsPieces } from './stairs';
import { strutPieces } from './strut';
import { tankPieces } from './tank';
import { textPieces } from './text';
import { trussPieces } from './truss';
import { tubePieces } from './tube';
import { wallPieces } from './wall';
import { wheelPieces } from './wheel';
import { wingPieces } from './wing';
import type { PieceDef } from './schema';

export const PIECES: ReadonlyMap<string, PieceDef> = new Map(
  [...loftPieces, ...hullPieces, ...wingPieces, ...wheelPieces, ...strutPieces, ...tubePieces, ...boxPieces, ...deckPieces, ...glassPieces, ...tankPieces, ...trussPieces, ...sheetPieces, ...nozzlePieces, ...textPieces, ...wallPieces, ...ringPieces, ...doorPieces, ...stairsPieces, ...furniturePieces, ...fittingsPieces, ...plantsPieces, ...personPieces].map((p) => [p.id, p]),
);
export { argsOf } from './schema';
export type { ArgDef, MakePiece, PieceContext, PieceDef } from './schema';

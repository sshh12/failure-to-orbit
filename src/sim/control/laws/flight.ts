/** Wings: bank and path angle held, speed kept over the stall. */
import { direct } from './direct';

export const flight = direct('flight', ['heading', 'path', 'altitude', 'climb', 'speed', 'bank', 'final']);

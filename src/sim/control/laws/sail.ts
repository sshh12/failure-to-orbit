/** A ship: helm and screws to a heading, a speed, a berth, along a way. */
import { direct } from './direct';

export const sail = direct('sail', ['heading', 'speed', 'berth', 'path']);

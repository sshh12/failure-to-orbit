/** Holds and turns a craft by its thrusters, wheels and engines; stops an engine at a mass. */
import { direct } from './direct';

export const attitude = direct('attitude', ['near', 'cutAtKg']);

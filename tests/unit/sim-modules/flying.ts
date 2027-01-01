/** An aircraft in the air or on its wheels, over flat ground. */
import type { DefLibrary } from '@/core/contracts/defs';
import { flatTerrain } from '../session/fixtures';
import { Flight, type Start } from '../../../tools/plan/flying';

export const flight = (defs: DefLibrary, vehicle: string, start: Start): Flight => new Flight(defs, vehicle, start, flatTerrain);

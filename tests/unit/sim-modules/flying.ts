/** An aircraft in the air or on its wheels, over flat ground or on a field. */
import type { DefLibrary } from '@/core/contracts/defs';
import { flatTerrain } from '../session/fixtures';
import { Flight, type Start } from '../../../tools/plan/flying';
import { countryOf, standsAt } from '../../../tools/plan/ground';

export const flight = (defs: DefLibrary, vehicle: string, start: Start): Flight => new Flight(defs, vehicle, start, flatTerrain);

/** On its wheels in a field: waves from `rough` m below the middle to as much above it, no two wheels on the same. Its engine runs, half its flaps are out. */
export function inAField(defs: DefLibrary, vehicle: string, rough: number): Flight {
  const height = (east: number, north: number): number => (rough / 2) * (Math.sin((2 * Math.PI * (north + 0.2 * east)) / 11) + Math.sin((2 * Math.PI * (0.8 * north - 0.6 * east)) / 5));
  const { terrain } = countryOf(defs, 'earth', { height });
  const start = terrain.heightAt('earth', { x: 1, y: 0, z: 0.4 }) + standsAt(defs, vehicle);
  return new Flight(defs, vehicle, { height: start, speed: 0, levers: { engine: 1, flaps: 0.5 } }, () => terrain);
}

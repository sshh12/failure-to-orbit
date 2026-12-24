/** Flights at the headless page that several tests start from. */
import { expect } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { fliesFromPad } from '@/universe/kinds';
import { Page } from './page';

export const defs: DefLibrary = await loadDefs(fsDefSource('data/defs'));
export const vehicles = Object.values(defs.vehicles).filter((v) => fliesFromPad(v.kind));
export const crewed = vehicles.filter((v) => v.crew.length > 0).map((v) => v.id);
const onPad = (vehicle: string): string => Object.values(defs.scenarios).find((s) => s.vehicle === vehicle && s.start.kind === 'pad')!.id;
const FRAME = 1 / 30;
export const pad = (vehicle: string): Promise<Page> => Page.open(defs, onPad(vehicle), { frame: FRAME });

export const over = (p: Page): boolean => p.loss.loss !== null || (p.t > 60 && ['landed', 'splashed'].includes(p.ship?.situation ?? 'landed'));
export const inOrbit = (p: Page): boolean => (p.assist.card?.goals.length ?? 0) > 0;
/** A flight by the card, from the pad to an orbit. */
export async function launched(vehicle: string, o: { twice?: boolean } = {}): Promise<Page> {
  const page = await pad(vehicle);
  page.follow(1500, { ...o, stop: (p) => over(p) || inOrbit(p) });
  expect(page.assist.card?.title).toBe('You are in orbit');
  expect(page.damage).toEqual([]);
  return page;
}
/** Home, whole and alive, and the card says so. */
export function expectDown(page: Page): void {
  page.run(1);
  expect(page.loss.loss).toBeNull();
  expect(page.snapshot.mission.crewAlive).toBe(true);
  expect(page.ship?.situation).toBe('splashed');
  expect(page.assist.card?.title).toBe('You are down');
}

/**
 * What the menu knows of the definitions: names, places, the texts of its screens and what every ship can do. It is
 * a small file of its own in a build (./facts.ts), so the menu stands before the definitions and the program are here.
 */
import { presentableVehicleIds } from '@/core/access/presentable';
import type { BodyDef, DefLibrary, LaunchSiteDef, VehicleDef } from '@/core/contracts/defs';
import type { UniverseRules } from '@/core/contracts/net';
import { SITE_MAPS_SECTION } from './siteMap';

export type MenuVehicle = Pick<VehicleDef, 'id' | 'name' | 'cockpit' | 'crew'>;

export interface MenuLibrary {
  vehicles: Readonly<Record<string, MenuVehicle>>;
  /** Those that can be drawn, in the library's order: only they are offered. */
  shown: readonly string[];
  /** Without what is built there: the menu needs to know where a pad is and what it takes. */
  sites: Readonly<Record<string, LaunchSiteDef>>;
  /** `<site>/<pad>` of every pad with nothing built on it: there is only its place to show. */
  bare: readonly string[];
  /** The places anyone may come in at: id -> what players call it. */
  places: Readonly<Record<string, string>>;
  bodies: Readonly<Record<string, Pick<BodyDef, 'id' | 'name' | 'radius'>>>;
  /** The texts and maps of the menu's own screens. */
  sections: Readonly<Record<string, unknown>>;
  rules: Readonly<Record<string, UniverseRules>>;
}

export const VEHICLE_WORDS = 'visuals/vehicles/';
export const CREDITS_SECTION = 'visuals/credits';

const mapValues = <T, U>(of: Readonly<Record<string, T>>, to: (x: T) => U): Record<string, U> => Object.fromEntries(Object.entries(of).map(([k, x]) => [k, to(x)]));

export function menuLibraryOf(defs: DefLibrary): MenuLibrary {
  return {
    vehicles: mapValues(defs.vehicles, ({ id, name, cockpit, crew }) => ({ id, name, crew, cockpit: cockpit ?? null })),
    shown: presentableVehicleIds(defs),
    places: Object.fromEntries(Object.values(defs.world?.places ?? {}).filter((p) => p.for === 'anyone').map((p) => [p.id, p.name])),
    sites: mapValues(defs.sites, ({ id, name, bodyId, location, pads }) => ({
      id,
      name,
      bodyId,
      location,
      recoveryZones: [],
      pads: pads.map(({ shape: _shape, earthworks: _earthworks, ...pad }) => ({ ...pad, structures: [] })),
    })),
    bare: Object.values(defs.sites).flatMap((site) => site.pads.filter((pad) => pad.structures.length === 0).map((pad) => `${site.id}/${pad.id}`)),
    bodies: mapValues(defs.bodies, ({ id, name, radius }) => ({ id, name, radius })),
    sections: Object.fromEntries(Object.entries(defs.sections).filter(([id]) => id.startsWith(VEHICLE_WORDS) || id === SITE_MAPS_SECTION || id === CREDITS_SECTION)),
    rules: defs.rules ?? {},
  };
}

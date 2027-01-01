/** Somewhere for people to stand, and something for them to climb into. */
import type { DefLibrary, LaunchSiteDef } from '@/core/contracts/defs';
import { worldDefs, type WorldFiles } from '@/core/defs/world';

/** The ground there, m. */
export const LEVEL = 12;

/** A yard on a coast of nobody's with three cars in a row, a quay beside them, a meadow in sight of it, and a field a long way off. */
export function yard(lib: DefLibrary): DefLibrary {
  const like = Object.values(lib.sites)[0]!;
  const site = { ...like, id: 'yard', name: 'Yard', location: { ...like.location, latDeg: -31.4, lonDeg: 17.2, pads: {} }, pads: [], standing: undefined, recoveryZones: [], earthworks: [] } as unknown as LaunchSiteDef;
  const place = (id: string, east: number, north: number, count: number, spacing: number): WorldFiles['places'][string] => ({ id, name: id, frame: { site: 'yard', east, north }, spots: { origin: [0, 0, 0], count, spacing }, headingDeg: 0, for: 'anyone', fallback: null, camera: null, picture: false });
  const files: WorldFiles = {
    routes: {},
    rosters: { yard: { id: 'yard', entries: [{ id: 'cars', name: 'Car', vehicle: 'jeep', home: { at: 'stands', count: 3 }, idle: 60, sight: 300, out: 2 }] } },
    places: { stands: place('stands', 0, 0, 3, 4), quay: place('quay', -3.5, 0, 6, 1.2), meadow: place('meadow', 1200, 0, 6, 1.2), field: place('field', 5000, 0, 6, 1.2) },
  };
  const out = { ...lib, sites: { ...lib.sites, yard: site } };
  const own = worldDefs(files, out, (file, what) => {
    throw new Error(`${file}: ${what}`);
  });
  out.world = { ...own, waiting: lib.world!.waiting };
  return out;
}

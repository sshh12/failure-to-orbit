/** WHERE THERE IS GROUND TO STAND ON BEFORE THE TILES ARE HERE: one pack of heights each ('ground:<id>'). */
import type { DefLibrary } from '../contracts/defs';
import type { PlaceDef } from '../contracts/things';
import { padLocationOf, padsOf } from '../defs/sites';
import { latLonToDir } from '../geo/cubeSphere';
import { DEG } from '../math/scalar';
import { v3, type Vec3 } from '../math/vec3';
import { placeAxes } from './rings';

export interface FirmSpot {
  id: string;
  body: string;
  /** Body-fixed direction of the middle. */
  dir: Vec3;
}

/** A place this near to another has the ground of that one, m: what is firm of it may reach little further than people stand. */
const SHARED = 5;
/** What the heights of a place may be off from the ground where they are stood on, m: whoever stands there is moved by no more when the tiles come. */
export const FIRM_WITHIN = 0.05;

export const groundPackOf = (spot: FirmSpot): string => `ground:${spot.id}`;
const away = (defs: DefLibrary, spot: FirmSpot, dir: Vec3): number => v3.angle(spot.dir, dir) * defs.bodies[spot.body]!.radius;

/** The middle of the places people stand at there; on something under way, the middle of its route. */
function middleOf(defs: DefLibrary, place: PlaceDef): Omit<FirmSpot, 'id'> | null {
  const at = (lat: number, lon: number): Vec3 => latLonToDir(lat * DEG, lon * DEG);
  const { frame, spots, headingDeg } = place;
  if ('body' in frame) {
    const up = at(frame.lat, frame.lon);
    const { east, north } = placeAxes(up);
    const right = spots.origin[0] + ((spots.count - 1) / 2) * spots.spacing;
    const [s, c] = [Math.sin(headingDeg * DEG), Math.cos(headingDeg * DEG)];
    const [e, n] = [right * c + spots.origin[1] * s, spots.origin[1] * c - right * s];
    return { body: frame.body, dir: v3.normalize(v3.addScaled(v3.addScaled(v3.scale(up, defs.bodies[frame.body]!.radius), east, e), north, n)) };
  }
  if (!('roster' in frame)) return null;
  const home = defs.world?.roster[frame.roster]?.home;
  const route = home && 'route' in home ? defs.world!.routes[home.route] : undefined;
  return route ? { body: route.body, dir: v3.normalize(route.points.map((p) => at(p.lat, p.lon)).reduce(v3.add)) } : null;
}

/** Every pad, and every place people come in at. */
export function firmSpots(defs: DefLibrary): FirmSpot[] {
  const out = Object.values(defs.sites).flatMap((site) =>
    padsOf(site).map((pad): FirmSpot => {
      const { latDeg, lonDeg } = padLocationOf(site, pad.id);
      return { id: `${site.id}/${pad.id}`, body: site.bodyId, dir: latLonToDir(latDeg * DEG, lonDeg * DEG) };
    }),
  );
  for (const place of Object.values(defs.world?.places ?? {}).sort((a, b) => (a.id < b.id ? -1 : 1))) {
    const middle = middleOf(defs, place);
    if (middle && !out.some((s) => s.body === middle.body && away(defs, s, middle.dir) < SHARED)) out.push({ id: place.id, ...middle });
  }
  return out;
}

/** The one a direction belongs to, if one is within `reach` metres. */
export function firmSpotNear(defs: DefLibrary, body: string, dir: Vec3, reach: number): FirmSpot | null {
  let best: FirmSpot | null = null;
  let least = reach;
  for (const s of firmSpots(defs)) {
    if (s.body !== body) continue;
    const m = away(defs, s, dir);
    if (m < least) [best, least] = [s, m];
  }
  return best;
}

/** The ground of a place people come in at. */
export function firmSpotOf(defs: DefLibrary, place: string): FirmSpot | null {
  const def = defs.world?.places[place];
  const middle = def ? middleOf(defs, def) : null;
  return middle && firmSpotNear(defs, middle.body, middle.dir, SHARED);
}

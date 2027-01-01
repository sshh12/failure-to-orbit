/**
 * The wall map of a launch site (lead decision of the fourth round): while a site's sun is down the globe behind
 * the pad screen is dark, and the menu draws what a mission-control wall map would: the coastline around the site
 * as thin lines in the palette, under the pads' markers and names. The lines are DATA
 * (`visuals/menu/siteMaps`: the sea-level contour of the game's own terrain, traced by
 * tests/unit/shell/siteMaps.test.ts); this module reads them and turns them into an SVG path through the host's
 * projection, so the drawing lies on the live globe to the pixel and moves with the camera.
 */

/** The section of the library that holds the site maps (data/defs/visuals/menu/siteMaps.json). */
export const SITE_MAPS_SECTION = 'visuals/menu/siteMaps';

export interface SiteMap {
  /** How far the map reaches from the site's first pad, km. */
  spanKm: number;
  /** The coastline: lines of [latitude, longitude], deg. */
  coast: [number, number][][];
  /**
   * The coast NEAR THE PADS, traced again on fine cells (review 2, N12: from close, on the dive, the wall map's
   * coast was eight to ten straight segments): `coast` holds the fine lines inside a square of `halfKm` about the
   * site's first pad, `rest` the map's own lines outside that square. Drawn in place of the map's lines once the
   * camera is close enough for the difference to show (`coastFor`). Absent in a map traced before it existed.
   */
  near?: { halfKm: number; coast: [number, number][][]; rest: [number, number][][] };
}

/** From this many pixels a kilometre the coast is drawn with its fine part near the pads (the map's lines are right to about a pixel below it). */
export const NEAR_COAST_FROM_PX_PER_KM = 5;

/** The lines of the coast to draw at this scale: the map's own from far away, the fine ones near the pads from close. */
export function coastFor(map: SiteMap, pxPerKm: number): [number, number][][] {
  return map.near && pxPerKm >= NEAR_COAST_FROM_PX_PER_KM ? [...map.near.rest, ...map.near.coast] : map.coast;
}

export interface SiteMapsFile {
  $comment?: string;
  sites: Record<string, SiteMap>;
}

/** The map of a site, or null when the library has none for it. */
export function siteMapOf(sections: Readonly<Record<string, unknown>>, siteId: string): SiteMap | null {
  const file = sections[SITE_MAPS_SECTION] as SiteMapsFile | undefined;
  const map = file?.sites?.[siteId];
  return map && Array.isArray(map.coast) ? map : null;
}

/**
 * The SVG path of the map's lines, each point through `project` (screen px, or null when the point is not in
 * view: the line breaks there), relative to `origin`. Coordinates are rounded to a tenth of a pixel.
 */
export function mapPath(map: SiteMap, project: (latDeg: number, lonDeg: number) => { x: number; y: number } | null, origin: { x: number; y: number }): string {
  const out: string[] = [];
  const n = (v: number): string => (Math.round(v * 10) / 10).toString();
  for (const line of map.coast) {
    let pen = false;
    for (const [lat, lon] of line) {
      const p = project(lat, lon);
      if (!p) {
        pen = false;
        continue;
      }
      out.push(`${pen ? 'L' : 'M'}${n(p.x - origin.x)} ${n(p.y - origin.y)}`);
      pen = true;
    }
  }
  return out.join('');
}

/** The graticule of a wall map: the lines to draw, and where two of them cross (each crossing is named on the map). */
export interface Graticule {
  /** Parallels and meridians as lines of [latitude, longitude], deg. */
  lines: [number, number][][];
  crossings: { latDeg: number; lonDeg: number; label: string }[];
}

/** A place in a map's words: "19° N 156° W" (whole or decimal degrees as given; the equator and the prime meridian carry no letter). */
export function degreeLabel(latDeg: number, lonDeg: number): string {
  const part = (v: number, pos: string, neg: string): string => `${Math.abs(Number(v.toFixed(2)))}°${v === 0 ? '' : ` ${v > 0 ? pos : neg}`}`;
  return `${part(latDeg, 'N', 'S')} ${part(lonDeg, 'E', 'W')}`;
}

/**
 * The parallels and meridians at every `stepDeg` that frame a map's coast (from the step below its southern and
 * western ends to the step above its northern and eastern ones), sampled every `sampleDeg` so that a projection
 * may bend them; and their crossings. A map without a coast has none.
 */
export function graticuleOf(map: SiteMap, stepDeg = 1, sampleDeg = 0.25): Graticule {
  let south = Infinity;
  let north = -Infinity;
  let west = Infinity;
  let east = -Infinity;
  for (const line of map.coast) {
    for (const [lat, lon] of line) {
      south = Math.min(south, lat);
      north = Math.max(north, lat);
      west = Math.min(west, lon);
      east = Math.max(east, lon);
    }
  }
  if (!(south <= north) || !(west <= east) || !(stepDeg > 0) || !(sampleDeg > 0)) return { lines: [], crossings: [] };
  const lat0 = Math.floor(south / stepDeg) * stepDeg;
  const lat1 = Math.ceil(north / stepDeg) * stepDeg;
  const lon0 = Math.floor(west / stepDeg) * stepDeg;
  const lon1 = Math.ceil(east / stepDeg) * stepDeg;
  const steps = (a: number, b: number, by: number): number[] => Array.from({ length: Math.round((b - a) / by) + 1 }, (_, i) => Number((a + i * by).toFixed(6)));
  const lats = steps(lat0, lat1, stepDeg);
  const lons = steps(lon0, lon1, stepDeg);
  const lines: [number, number][][] = [];
  for (const lat of lats) lines.push(steps(lon0, lon1, sampleDeg).map((lon): [number, number] => [lat, lon]));
  for (const lon of lons) lines.push(steps(lat0, lat1, sampleDeg).map((lat): [number, number] => [lat, lon]));
  const crossings = lats.flatMap((latDeg) => lons.map((lonDeg) => ({ latDeg, lonDeg, label: degreeLabel(latDeg, lonDeg) })));
  return { lines, crossings };
}

/**
 * A scale bar for a map on which a kilometre spans `pxPerKm` pixels: the longest round length (1, 2 or 5 times a
 * power of ten, from 100 m up) that is no longer than `maxPx`, its length in pixels and its words ("50 km",
 * "500 m"). Null when the map has no scale or no round length fits.
 */
export function scaleBar(pxPerKm: number, maxPx: number, num: (x: number) => string = String): { km: number; px: number; label: string } | null {
  if (!(pxPerKm > 0) || !Number.isFinite(pxPerKm) || !(maxPx > 0)) return null;
  let best: number | null = null;
  for (let exp = -1; exp <= 4; exp++) {
    for (const m of [1, 2, 5]) {
      const km = m * 10 ** exp;
      if (km * pxPerKm <= maxPx) best = km;
    }
  }
  if (best === null) return null;
  const km = Number(best.toPrecision(1));
  // A no-break space between the number and its unit, as everywhere in the menu.
  return { km, px: km * pxPerKm, label: km >= 1 ? `${num(km)} km` : `${num(Math.round(km * 1000))} m` };
}

/**
 * How much of the wall map shows, 0..1, by the sun's elevation at the site: nothing by day (the globe shows its
 * own coast), all of it once the sun is `fullBelowDeg` under the horizon.
 */
export function mapWeight(sunElevationDeg: number, fromDeg = -1, fullBelowDeg = -8): number {
  const t = (fromDeg - sunElevationDeg) / (fromDeg - fullBelowDeg);
  return Math.min(1, Math.max(0, t));
}

/**
 * By day the site's COAST ALONE lies on the live globe at this weight (review 2: from above by day the island was
 * a dark shape half under cloud and read as a place only by its markers): a thin line that gives the land its
 * shape through haze and cloud, without the wall map's graticule, names and scale. A step of the opacity's
 * fiftieths, so the picture has exactly this value.
 */
export const MAP_DAY_WEIGHT = 0.5;

/**
 * How a site's map lies on the globe at this sun: the whole wall map by night, weighted by `mapWeight`; by day,
 * and in the twilight until the wall map outweighs it, the coast alone at `MAP_DAY_WEIGHT`.
 */
export function mapLook(sunElevationDeg: number): { weight: number; coastOnly: boolean } {
  const night = mapWeight(sunElevationDeg);
  return night > MAP_DAY_WEIGHT ? { weight: night, coastOnly: false } : { weight: MAP_DAY_WEIGHT, coastOnly: true };
}

/**
 * The map as a small picture of its own (a site card): the lines in a box of `width` x `height` px, north
 * up, `spanKm` from the centre to the nearer edge, about the site's first pad at (`latDeg`, `lonDeg`) on a body of
 * `radius` m; and where a pad of the site is in that box.
 */
export function miniMap(map: SiteMap, centre: { latDeg: number; lonDeg: number }, radius: number, width: number, height: number): { path: string; place(latDeg: number, lonDeg: number): { x: number; y: number } } {
  const DEG = Math.PI / 180;
  const scale = Math.min(width, height) / 2 / (map.spanKm * 1000);
  const place = (latDeg: number, lonDeg: number): { x: number; y: number } => ({
    x: width / 2 + (lonDeg - centre.lonDeg) * DEG * radius * Math.cos(centre.latDeg * DEG) * scale,
    y: height / 2 - (latDeg - centre.latDeg) * DEG * radius * scale,
  });
  return { path: mapPath(map, (lat, lon) => place(lat, lon), { x: 0, y: 0 }), place };
}

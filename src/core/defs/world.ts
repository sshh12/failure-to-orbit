/**
 * THE WORLD'S OWN THINGS FROM THEIR FILES: `routes/<id>.json` (a closed line on a sea), `rosters/<id>.json` (things that are always
 * somewhere: a ship on a route, a jet on her deck, a jeep on its stand) and `places/<id>.json` (where people begin, wait or are sent).
 *
 * A layout moves to another coast with the site it belongs to: a corner of a route and the frame of a place may be given in metres
 * from a site's reference point, as its earthworks are; the library holds latitude and longitude.
 *
 * A roster may name a vehicle that no file states yet. What stands on it or begins on it waits with it (`WorldDefs.waiting`), and all
 * of it is in the world as soon as the vehicle is. Anything else that is wrong refuses the file.
 */
import type { AccessLevel } from '../contracts/assembly';
import type { DefLibrary, LaunchSiteDef, PartDef, VehicleDef } from '../contracts/defs';
import type { DriveDef } from '../contracts/form';
import type { PlaceDef, RosterEntry, RouteDef, WorldDefs } from '../contracts/things';
import { dirToLatLon, latLonToDir } from '../geo/cubeSphere';
import { overPlane, tangentFrame, type TangentFrame } from '../geo/tangentPlane';
import { DEG } from '../math/scalar';
import { v3 } from '../math/vec3';
import { INSTANCE_ID } from './vehicleStructure';

/** A point of a body's ground: degrees, or metres east and north of a site's reference point. */
export type GroundPoint = { lat: number; lon: number } | { site: string; east: number; north: number };

export type RouteSource = Omit<RouteDef, 'points'> & { points: GroundPoint[] };
export interface RosterSource {
  id: string;
  entries: RosterEntry[];
}
export type PlaceSource = Omit<PlaceDef, 'frame'> & { frame: PlaceDef['frame'] | Extract<GroundPoint, { site: string }> };

export interface WorldFiles {
  routes: Record<string, RouteSource>;
  rosters: Record<string, RosterSource>;
  places: Record<string, PlaceSource>;
}

type Known = Pick<DefLibrary, 'bodies' | 'sites' | 'vehicles' | 'parts'>;
type Refuse = (file: string, what: string) => never;
type Bad = (what: string) => never;

/** Things on things on things: a jeep on a lift on a ship; and places that stand in for each other. */
const HOMES_DEEP = 3;
const FALLBACKS_DEEP = 4;
/** Nobody is put closer than this to somebody else, m. */
export const ELBOW_ROOM = 0.8;
/** The sharpest turn of a route, rad: a line that goes back on itself has no arc. */
const SHARPEST = 170 * DEG;
const LEVELS: readonly AccessLevel[] = ['owner', 'crew', 'anyone'];

const isObject = (x: unknown): x is Record<string, unknown> => typeof x === 'object' && x !== null && !Array.isArray(x);
const isNumber = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const isName = (x: unknown): x is string => typeof x === 'string' && x.trim() !== '';
const isCount = (x: unknown): x is number => Number.isInteger(x) && (x as number) >= 1;
const from0 = (x: unknown): x is number => isNumber(x) && x >= 0;

/** A misspelt field would be a silent default. */
function only(x: unknown, fields: readonly string[], at: string, bad: Bad): asserts x is Record<string, unknown> {
  if (!isObject(x)) bad(`${at} must be an object with ${fields.join(', ')}`);
  for (const k of Object.keys(x)) if (!fields.includes(k)) bad(`${at} has no field "${k}" (${fields.join(', ')})`);
}

/** The plane a site's works are laid out in. */
const siteFrame = (site: LaunchSiteDef): TangentFrame => tangentFrame(latLonToDir(site.location.latDeg * DEG, site.location.lonDeg * DEG));

/** The library is hashed on the server and on every page, and the last digit of a sine is not the same in all browsers: millimetres are kept. */
const finest = (deg: number): number => Math.round(deg * 1e8) / 1e8;

function groundPoint(p: unknown, known: Known, at: string, bad: Bad): { body: string | null; lat: number; lon: number } {
  if (isObject(p) && p['site'] !== undefined) {
    only(p, ['site', 'east', 'north'], at, bad);
    const site = known.sites[String(p['site'])];
    if (!site) return bad(`${at} names the unknown site ${JSON.stringify(p['site'])}`);
    const { east, north } = p;
    if (!isNumber(east) || !isNumber(north) || Math.hypot(east, north) > 100_000) return bad(`${at} needs "east" and "north", metres from the site, at most 100 km`);
    const d = dirToLatLon(overPlane(siteFrame(site), known.bodies[site.bodyId]!.radius, east, north));
    return { body: site.bodyId, lat: finest(d.lat / DEG), lon: finest(d.lon / DEG) };
  }
  if (!isObject(p) || !isNumber(p['lat']) || Math.abs(p['lat']) > 90 || !isNumber(p['lon']) || Math.abs(p['lon']) > 180) return bad(`${at} needs "lat" and "lon" in degrees, or "site", "east" and "north" in metres`);
  return { body: null, lat: p['lat'], lon: p['lon'] };
}

function routeOf(r: RouteSource, known: Known, bad: Bad): RouteDef {
  only(r, ['id', 'body', 'points', 'turnRadius'], 'a route', bad);
  const body = known.bodies[r.body];
  if (!body) return bad(`unknown body ${JSON.stringify(r.body)}`);
  if (!body.ocean) return bad(`"${r.body}" has no sea`);
  if (!Array.isArray(r.points) || r.points.length < 3) return bad('"points" needs three corners or more: the line is closed');
  const points = r.points.map((p, i) => {
    const at = groundPoint(p, known, `points[${i}]`, bad);
    if (at.body !== null && at.body !== r.body) bad(`points[${i}] is given from a site on "${at.body}"`);
    return { lat: at.lat, lon: at.lon };
  });
  const { turnRadius } = r;
  if (!(isNumber(turnRadius) && turnRadius > 0)) bad('"turnRadius" must be a positive number of metres');
  // Every turn takes a piece of the two straights that meet there; what is left between two turns must not be less than nothing.
  const R = body.radius + body.ocean.seaLevel;
  const corners = points.map((p) => latLonToDir(p.lat * DEG, p.lon * DEG));
  const n = corners.length;
  const legs = corners.map((a, i) => v3.angle(a, corners[(i + 1) % n]!));
  if (legs.some((l) => l * R < 1 || l > Math.PI / 2)) bad('two corners that follow each other must be a metre apart at least and a quarter of the way round the body at most');
  const poles = corners.map((a, i) => v3.normalize(v3.cross(a, corners[(i + 1) % n]!)));
  const taken = corners.map((_, i) => {
    const turn = v3.angle(poles[(i + n - 1) % n]!, poles[i]!);
    if (turn > SHARPEST) bad(`the line goes back on itself at points[${i}]`);
    return Math.asin(Math.min(1, Math.tan(turnRadius / R) * Math.tan(turn / 2)));
  });
  legs.forEach((l, i) => {
    const j = (i + 1) % n;
    if (taken[i]! + taken[j]! > l) bad(`the turns at points[${i}] and points[${j}] need ${Math.ceil((taken[i]! + taken[j]!) * R)} m and the corners are ${Math.floor(l * R)} m apart`);
  });
  return { id: r.id, body: r.body, points, turnRadius };
}

/** The part of a vehicle that has the stand `id`, and the stand. Null: no such stand. */
export function standOf(vehicle: VehicleDef, parts: Record<string, PartDef>, id: string): { part: string; stand: DriveDef } | null {
  for (const p of vehicle.parts) {
    const stand = parts[p.def]?.form?.drive.find((d) => d.id === id && d.role === 'parking');
    if (stand) return { part: p.id, stand };
  }
  return null;
}

/** An entry without what it stands on: that is looked up when all of them are known. */
function checkEntry(e: RosterEntry, bad: Bad): void {
  only(e, ['id', 'name', 'vehicle', 'home', 'idle', 'sight', 'out'], 'an entry', bad);
  if (e.name !== undefined && !isName(e.name)) bad('"name" must be a non-empty string when present');
  if (!isName(e.vehicle)) bad('"vehicle" must name a vehicle');
  if (!from0(e.idle) || !from0(e.sight)) bad('"idle" (s) and "sight" (m) must be numbers from 0');
  if (!isCount(e.out)) bad('"out" must be a whole number from 1');
  const home: unknown = e.home;
  if (isObject(home) && 'route' in home) {
    only(home, ['route', 'speed', 'phase'], '"home"', bad);
    if (!(isNumber(home['speed']) && home['speed'] > 0)) bad('"home.speed" must be a positive number of m/s');
    if (home['phase'] !== undefined && !(from0(home['phase']) && home['phase'] < 1)) bad('"home.phase" must be a share of the lap, from 0 to under 1');
  } else if (isObject(home) && 'on' in home) {
    only(home, ['on', 'spots'], '"home"', bad);
    const spots = home['spots'];
    if (!Array.isArray(spots) || spots.length === 0 || !spots.every(isName) || new Set(spots).size !== spots.length) bad('"home.spots" must be a list of different stands');
  } else if (isObject(home) && 'at' in home) {
    only(home, ['at', 'count'], '"home"', bad);
    if (!isCount(home['count'])) bad('"home.count" must be a whole number from 1');
  } else bad('"home" is a "route" with "speed", or "on" an entry with "spots", or "at" a place with "count"');
}

function placeOf(p: PlaceSource, known: Known, bad: Bad): PlaceDef {
  only(p, ['id', 'name', 'frame', 'spots', 'headingDeg', 'for', 'fallback', 'camera', 'picture'], 'a place', bad);
  if (!isName(p.name)) bad('"name" must be a non-empty string');
  if (!isNumber(p.headingDeg)) bad('"headingDeg" must be a number of degrees');
  if (!LEVELS.includes(p.for)) bad(`"for" must be one of ${LEVELS.join(', ')}`);
  if (p.fallback !== null && !isName(p.fallback)) bad('"fallback" must name a place, or be null');
  if (typeof p.picture !== 'boolean') bad('"picture" must be true or false');
  const s: unknown = p.spots;
  only(s, ['origin', 'count', 'spacing'], '"spots"', bad);
  if (!Array.isArray(s['origin']) || s['origin'].length !== 3 || !s['origin'].every(isNumber)) bad('"spots.origin" must be three numbers of metres');
  if (!isCount(s['count'])) bad('"spots.count" must be a whole number from 1');
  if (!(isNumber(s['spacing']) && s['spacing'] >= ELBOW_ROOM)) bad(`"spots.spacing" must be ${ELBOW_ROOM} m or more`);
  const c: unknown = p.camera;
  if (c !== null) {
    only(c, ['back', 'up', 'pitchDeg', 'fovDeg'], '"camera"', bad);
    if (!isNumber(c['back']) || !isNumber(c['up']) || !isNumber(c['pitchDeg']) || !(isNumber(c['fovDeg']) && c['fovDeg'] > 0 && c['fovDeg'] < 180)) bad('"camera" must be null, or "back" and "up" in metres, "pitchDeg" and "fovDeg"');
  }
  const f: unknown = p.frame;
  if (isObject(f) && ('roster' in f || 'settlement' in f)) {
    only(f, ['roster' in f ? 'roster' : 'settlement'], '"frame"', bad);
    if (!isName(f['roster'] ?? f['settlement'])) bad('"frame" must name an entry of a roster or a settlement');
    return p as PlaceDef;
  }
  if (isObject(f) && 'body' in f) only(f, ['body', 'lat', 'lon'], '"frame"', bad);
  const at = groundPoint(f, known, '"frame"', bad);
  const body = at.body ?? (f as { body?: unknown }).body;
  if (typeof body !== 'string' || !known.bodies[body]) bad(`"frame" is on the unknown body ${JSON.stringify(body)}`);
  return { ...(p as PlaceDef), frame: { body: body as string, lat: at.lat, lon: at.lon } };
}

/** The world of a library whose bodies, sites, parts and vehicles are in order. */
export function worldDefs(files: WorldFiles, known: Known, refuse: Refuse): WorldDefs {
  const routes: Record<string, RouteDef> = {};
  for (const [id, r] of Object.entries(files.routes)) routes[id] = routeOf(r, known, (what) => refuse(`routes/${id}.json`, what));

  const entries: Record<string, RosterEntry> = {};
  const badEntry: Record<string, Bad> = {};
  for (const [id, r] of Object.entries(files.rosters)) {
    const file = `rosters/${id}.json`;
    only(r, ['id', 'entries'], 'a roster', (what) => refuse(file, what));
    if (!Array.isArray(r.entries)) refuse(file, '"entries" must be a list');
    r.entries.forEach((e: RosterEntry, i) => {
      if (!isObject(e) || typeof e.id !== 'string' || !INSTANCE_ID.test(e.id)) refuse(file, `entries[${i}] needs an "id" of small letters, digits and single dashes: craft are named after it`);
      const bad: Bad = (what) => refuse(file, `"${e.id}": ${what}`);
      if (entries[e.id]) bad('another entry has this id');
      checkEntry(e, bad);
      entries[e.id] = e;
      badEntry[e.id] = bad;
    });
  }
  const places: Record<string, PlaceDef> = {};
  for (const [id, p] of Object.entries(files.places)) places[id] = placeOf(p, known, (what) => refuse(`places/${id}.json`, what));

  const waiting = whatWaits(entries, places, routes, known, (id) => badEntry[id]!, (id) => (what) => refuse(`places/${id}.json`, what));
  oneThingAStand(entries, (id) => badEntry[id]!);
  for (const id of Object.keys(waiting)) {
    delete entries[id];
    delete places[id];
  }
  for (const id of Object.keys(files.places)) {
    let at = files.places[id]!.fallback;
    for (let deep = 1; at !== null; at = files.places[at]!.fallback, deep++) if (at === id || deep > FALLBACKS_DEEP) refuse(`places/${id}.json`, `its fallbacks must come to an end after ${FALLBACKS_DEEP} at most`);
  }
  for (const id of Object.keys(places)) {
    // A place that waits is passed by.
    let next = files.places[id]!.fallback;
    while (next !== null && waiting[next] !== undefined) next = files.places[next]!.fallback;
    places[id] = { ...places[id]!, fallback: next };
  }
  return { routes, roster: entries, places, waiting };
}

/** Everything that something stands on, down to the ground or the sea: found, not a circle, and not waiting. */
function whatWaits(entries: Record<string, RosterEntry>, places: Record<string, PlaceDef>, routes: Record<string, RouteDef>, known: Known, badEntry: (id: string) => Bad, badPlace: (id: string) => Bad): Record<string, string> {
  const waiting: Record<string, string> = {};
  const done = new Map<string, number>();
  for (const id of Object.keys(entries)) if (places[id]) badEntry(id)('a place has this id too');

  /** How many things are under it, itself among them. `by`: what asked. */
  const entry = (id: string, by: readonly string[], bad: Bad): number => {
    const e = entries[id];
    if (!e) return bad(`no roster has an entry "${id}"`);
    if (by.includes(id)) return bad(`"${id}" would stand on itself`);
    const before = done.get(id);
    if (before !== undefined) return before;
    const own = badEntry(id);
    const vehicle = known.vehicles[e.vehicle];
    if (!vehicle) waiting[id] = `the vehicle "${e.vehicle}"`;
    let deep = 1;
    const h = e.home;
    if ('route' in h) {
      if (!routes[h.route]) own(`unknown route "${h.route}"`);
      if (vehicle && vehicle.kind !== 'sea') own(`a "${vehicle.kind}" cannot keep a route at sea`);
    } else if ('on' in h) {
      deep += entry(h.on, [...by, id], own);
      const carrier = entries[h.on]!;
      if (thingsOf(carrier) !== 1) own(`"${h.on}" is several things: it can stand on one only`);
      if (waiting[h.on] !== undefined) waiting[id] ??= `"${h.on}"`;
      else {
        for (const s of h.spots) {
          const stand = standOf(known.vehicles[carrier.vehicle]!, known.parts, s)?.stand;
          if (!stand) return own(`"${carrier.vehicle}" has no stand "${s}" (a "drive" of its form with the role "parking")`);
          if ((stand.axis?.length ?? 0) < 2) own(`the stand "${s}" of "${carrier.vehicle}" has no "axis": which way does a thing stand on it?`);
          if (vehicle && stand.accepts && !stand.accepts.includes(vehicle.kind)) own(`the stand "${s}" of "${carrier.vehicle}" is for ${stand.accepts.join(', ')} and not for a "${vehicle.kind}"`);
          if (stand.on !== undefined || stand.when) own(`the stand "${s}" of "${carrier.vehicle}" moves or folds away: nothing can be at home on it`);
        }
      }
    } else {
      deep += place(h.at, [...by, id], own);
      if (h.count > places[h.at]!.spots.count) own(`"${h.at}" has ${places[h.at]!.spots.count} spots and not ${h.count}`);
      if (waiting[h.at] !== undefined) waiting[id] ??= `"${h.at}"`;
    }
    if (deep > HOMES_DEEP) own(`${deep} things stand on each other, and ${HOMES_DEEP} is the most`);
    done.set(id, deep);
    return deep;
  };
  const place = (id: string, by: readonly string[], bad: Bad): number => {
    const p = places[id];
    if (!p) return bad(`unknown place "${id}"`);
    if (!('roster' in p.frame)) return 0;
    const deep = entry(p.frame.roster, by, badPlace(id));
    if (thingsOf(entries[p.frame.roster]!) !== 1) badPlace(id)(`"${p.frame.roster}" is several things: a place is on one`);
    if (waiting[p.frame.roster] !== undefined) waiting[id] = `"${p.frame.roster}"`;
    return deep;
  };
  for (const id of Object.keys(entries)) entry(id, [], badEntry(id));
  for (const id of Object.keys(places)) {
    place(id, [], badPlace(id));
    const next = places[id]!.fallback;
    if (next !== null && !places[next]) badPlace(id)(`unknown place "${next}" as its fallback`);
  }
  return waiting;
}

/** How many things an entry keeps in the world. */
export function thingsOf(e: RosterEntry): number {
  return 'spots' in e.home ? e.home.spots.length : 'count' in e.home ? e.home.count : 1;
}

function oneThingAStand(entries: Record<string, RosterEntry>, badEntry: (id: string) => Bad): void {
  const taken = new Map<string, string>();
  for (const e of Object.values(entries)) {
    const stands = 'on' in e.home ? e.home.spots.map((s) => `${(e.home as { on: string }).on}/${s}`) : 'at' in e.home ? [e.home.at] : [];
    for (const s of stands) {
      if (taken.has(s)) badEntry(e.id)(`"${taken.get(s)}" stands at "${s}" already`);
      taken.set(s, e.id);
    }
  }
}

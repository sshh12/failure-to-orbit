/**
 * WHERE A WAY IS WORKED OUT: by whoever asks for it. To look for one over rough ground takes the time of many passes, and whoever steps a
 * universe has none of them to spare. So it is asked only for what it alone knows, each answer a small part of a pass: what is built
 * between two places, what stands about there now, and how the ground is at so many points of a grid.
 */
import type { BodyDef, LaunchSiteDef } from '@/core/contracts/defs';
import type { CraftId } from '@/core/contracts/ids';
import type { PlanWorld } from '@/core/contracts/plan';
import type { Vec3 } from '@/core/math/vec3';
import type { Wall } from '@/sim/world/walls';
import { type Built, type Country, countryOf, onPlane, type Use, Walls } from './country';
import { type Felt, type Lie, lieOf } from './lie';
import { pitchFor } from './open';
import { wayOver, widthOf } from './way';

type Between = readonly [use: Use, body: string, from: Vec3, to: Vec3];

/** What lies between two places now. */
export interface Scene {
  /** A point near them, unit: the plane the way is worked out on touches the body there. */
  middle: Vec3;
  /** The names of all that is built there, and of the ground alone; null: nothing is, and there is nothing to keep. */
  key: { country: string; ground: string } | null;
  /** Craft and things that only stand there. */
  things: Wall[];
}

/** Whoever knows the ground, as plain numbers: the answers may go to another thread. */
export interface Grounds {
  scene(...at: [...Between, but: CraftId | null]): Scene | { why: string };
  built(...at: Between): { sites: LaunchSiteDef[]; built: Built };
  feel(body: string, middle: Vec3, pitch: number, what: Felt, at: readonly number[]): ArrayLike<number>;
}

/** What is kept from way to way: the countries, and their ground as it was felt. */
export interface Atlas {
  country(key: string, make: () => Country): Country;
  lie(key: string, make: () => Lie): Lie;
}

/** Countries that are kept: of the places somebody drives about now. */
const KEPT = 8;

/** What a map keeps under a key, made where it is not there; what was asked for longest ago goes. */
export function keptIn<T>(known: Map<string, T>, key: string, make: () => T): T {
  const it = known.get(key) ?? make();
  known.delete(key);
  known.set(key, it);
  if (known.size > KEPT) known.delete(known.keys().next().value!);
  return it;
}

export function newAtlas(): Atlas {
  const [countries, lies] = [new Map<string, Country>(), new Map<string, Lie>()];
  return { country: (key, make) => keptIn(countries, key, make), lie: (key, make) => keptIn(lies, key, make) };
}

/** The country of a scene, as it is kept. */
function countryIn(grounds: Grounds, body: BodyDef, atlas: Atlas, { middle, key }: Scene, ...[use, ...between]: Between): Country {
  if (key === null) return countryOf(body, middle, [], { lanes: [], walls: [] }, use);
  return atlas.country(key.country, () => {
    const { sites, built } = grounds.built(use, ...between);
    return countryOf(body, middle, sites, built, use);
  });
}

/** Ways over what somebody else knows. `together`: as in `lieOf`. */
export function routesOver(grounds: Grounds, bodyOf: (id: string) => BodyDef | undefined, atlas: Atlas, together: number): PlanWorld['route'] {
  return (use, id, from, to, caps, as) => {
    const body = bodyOf(id);
    const scene = body === undefined ? null : grounds.scene(use, id, from, to, as?.craft ?? null);
    if (body === undefined || scene === null) return { why: 'There is no ground there.' };
    if ('why' in scene) return scene;
    const { middle, key, things } = scene;
    const pitch = pitchFor(use, widthOf(use, caps));
    const country = countryIn(grounds, body, atlas, scene, use, id, from, to);
    const felt = (): Lie => lieOf((what, at) => grounds.feel(id, middle, pitch, what, at), pitch, country.worked, together);
    // (Without a site or a town there is nothing to keep: open ground is asked about each time.)
    const lie = key === null ? felt() : atlas.lie(`${key.ground} ${pitch}`, felt);
    const c = things.length === 0 ? country : { ...country, walls: new Walls(things, (p) => onPlane(country.plane, body.radius, p), country.walls, true) };
    return wayOver(c, lie, use, from, to, caps, as);
  };
}

/** The room there is beside what is built, by the same countries. */
export function roomsOver(grounds: Grounds, bodyOf: (id: string) => BodyDef | undefined, atlas: Atlas): PlanWorld['room'] {
  return (use, id, places, most) => {
    const body = bodyOf(id);
    if (body === undefined || places.length === 0) return places.map(() => most);
    const ends = [places[0]!, places[places.length - 1]!] as const;
    const scene = grounds.scene(use, id, ...ends, null);
    if ('why' in scene) return places.map(() => most);
    const { plane, walls } = countryIn(grounds, body, atlas, scene, use, id, ...ends);
    return places.map((p) => Math.max(0, Math.min(most, ...walls.around(onPlane(plane, body.radius, p), most).values())));
  };
}

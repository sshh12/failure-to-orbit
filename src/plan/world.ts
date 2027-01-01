/**
 * THE UNIVERSE A PLAN IS MADE IN, from where it is and from afar. A plan takes the time of many frames, so whoever steps a universe has
 * it made elsewhere; and it needs to know so little of the universe, and so little of that beforehand, that it asks for each thing when
 * it comes to it instead of being handed a copy of everything.
 */
import type { BodyId, DefLibrary } from '@/core/contracts/defs';
import type { PlanWorld } from '@/core/contracts/plan';
import type { TerrainProvider } from '@/core/contracts/terrain';
import type { Vec3 } from '@/core/math/vec3';
import type { BodySystem } from '@/sim/bodies';
import { dirFromLatLon } from '@/sim/frames/bodyFrames';
import { hasGround } from './body';
import { type Atlas, type Grounds, routesOver } from './routes';

/** m to each side at which the lie of the ground is felt. */
const FEET = 20;

/**
 * The ground of a plan: as it is where all of it has been loaded, which is where a craft comes down, and elsewhere as the coarse map has
 * it that is there for the whole body. That one knows no slopes and is off by a hundred metres in mountains.
 */
export const groundOf =
  (defs: DefLibrary, terrain: TerrainProvider): PlanWorld['ground'] =>
  (body, lat, lon) => {
    const def = defs.bodies[body];
    if (!def || !hasGround(def) || !terrain.bodyLoaded(body)) return null;
    const here = dirFromLatLon(lat, lon);
    const { complete } = terrain.residency(body, here);
    const heightAt = (dir: Vec3): number => (complete ? terrain.heightAt(body, dir, FEET) : terrain.stableHeightAt(body, dir, 0));
    const angle = FEET / def.radius;
    const across = angle / Math.max(0.01, Math.cos(lat));
    const height = heightAt(here);
    const [n, s] = [heightAt(dirFromLatLon(lat + angle, lon)), heightAt(dirFromLatLon(lat - angle, lon))];
    const [e, w] = [heightAt(dirFromLatLon(lat, lon + across)), heightAt(dirFromLatLon(lat, lon - across))];
    return { height, slope: Math.atan(Math.hypot(n - s, e - w) / (2 * FEET)), rough: Math.max(Math.abs((n + s) / 2 - height), Math.abs((e + w) / 2 - height)) };
  };

type Ground = ReturnType<PlanWorld['ground']>;
type Place = { lat: number; lon: number };
type Asked = 'resolve' | 'near' | 'around' | 'craft' | 'empty' | 'free' | 'record' | 'route' | 'room';

type AskedOfWays = { [K in keyof Grounds]: readonly [K, ...Parameters<Grounds[K]>] }[keyof Grounds];
/** Something a plan has to know of a universe that is elsewhere. Plain data, and so is the answer. */
export type WorldQuestion = { [K in Asked]: readonly [K, ...Parameters<PlanWorld[K]>] }[Asked] | readonly ['ground', BodyId, readonly Place[]] | AskedOfWays;

const isOfWays = (question: WorldQuestion): question is AskedOfWays => question[0] === 'scene' || question[0] === 'built' || question[0] === 'feel';

/** What a universe answers, where it is. */
export function answerTo(w: PlanWorld & { ways?: Grounds }, question: WorldQuestion): unknown {
  if (question[0] === 'ground') return question[2].map(({ lat, lon }) => w.ground(question[1], lat, lon));
  if (isOfWays(question)) {
    const [what, ...at] = question;
    if (w.ways === undefined) throw new Error('nobody knows the ground there');
    return Reflect.apply(w.ways[what], w.ways, at);
  }
  const [what, ...about] = question;
  return Reflect.apply(w[what], w, about);
}

/** Corners of the ground that are fetched together, along a side of a square of them. */
const TOGETHER = 16;

/**
 * The universe as it is at `liveTick`, for a plan that is made far from it: `ask` waits for each answer, and nothing is asked for twice.
 * A way on wheels is looked for here, and only the ground asked about; `atlas` keeps that from plan to plan.
 */
export function worldFrom(liveTick: number, system: BodySystem, ask: (question: WorldQuestion) => unknown, atlas: Atlas): PlanWorld {
  const known = new Map<string, unknown>();
  const once = <T>(...question: WorldQuestion): T => {
    const key = JSON.stringify(question);
    if (!known.has(key)) known.set(key, ask(question));
    return known.get(key) as T;
  };
  const ground = new Map<string, Ground>();
  const keyOf = (body: BodyId, { lat, lon }: Place): string => `${body} ${lat} ${lon}`;
  const look = (body: BodyId, places: readonly Place[]): void => {
    const unknown = places.filter((at) => !ground.has(keyOf(body, at)));
    if (unknown.length === 0) return;
    (ask(['ground', body, unknown]) as Ground[]).forEach((at, i) => ground.set(keyOf(body, unknown[i]!), at));
  };
  const far = <K extends keyof Grounds>(what: K): Grounds[K] => ((...at: Parameters<Grounds[K]>) => ask([what, ...at] as unknown as WorldQuestion)) as unknown as Grounds[K];
  const over = routesOver({ scene: far('scene'), built: far('built'), feel: far('feel') }, (id) => system.defs.bodies[id], atlas, TOGETHER);
  const ways = new Map<string, ReturnType<PlanWorld['route']>>();
  return {
    liveTick,
    system,
    ground: (body, lat, lon) => {
      look(body, [{ lat, lon }]);
      return ground.get(keyOf(body, { lat, lon }))!;
    },
    expect: look,
    resolve: (...at) => once('resolve', ...at),
    near: (...at) => once('near', ...at),
    around: (...at) => once('around', ...at),
    craft: (...at) => once('craft', ...at),
    empty: (...at) => once('empty', ...at),
    free: (...at) => once('free', ...at),
    record: (...of) => once('record', ...of),
    route: (...way) => {
      if (way[5] === undefined) return once('route', ...way);
      const key = JSON.stringify(way);
      if (!ways.has(key)) ways.set(key, over(...way));
      return ways.get(key)!;
    },
    room: (...at) => once('room', ...at),
  };
}

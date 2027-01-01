/** A plan names a road, a strip, a berth, a place or a deck: it gets a way that can be driven, and the spot where the thing is. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { PlaceRef, PlanWorld, Resolved } from '@/core/contracts/plan';
import type { SettlementDoc, SettlementModule } from '@/core/contracts/settlement';
import { padsOf } from '@/core/defs/sites';
import { latLonToDir } from '@/core/geo/cubeSphere';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { CraftAt } from '@/plan/universe';
import { createBodySystem } from '@/sim/bodies';
import { holdOn } from '@/sim/support/hold';
import { assembleVessel } from '@/sim/vessel';
import { stripsOfSite } from '@/sim/world/strips';
import { wallsOfSite } from '@/sim/world/walls';
import { fleetTerrain } from '../fleet/flights';
import { islandAt, orbiter, setup, TICK0 } from '../sim-island/helpers';
import { countryDefs, DECK, DEG, FERRY, JEEP, landOf, placeOf, SHORE, SITE, worldIn, type Place } from './country';
import { Player } from './player';

type Way = Extract<ReturnType<PlanWorld['route']>, { points: Vec3[] }>;
type Xy = [number, number];

let defs: DefLibrary;
let world: PlanWorld;
let port: Place;

beforeAll(async () => {
  defs = await countryDefs();
  world = worldIn(defs);
  port = placeOf(defs);
});

const jeepFrom = (from: Vec3, to: Vec3, w = world): ReturnType<PlanWorld['route']> => w.route('road', 'earth', from, to, JEEP);
const wayFrom = (from: Vec3, to: Vec3): Way => {
  const way = jeepFrom(from, to);
  if ('why' in way) throw new Error(way.why);
  return way;
};

const roadsOf = (): { half: number; xy: Xy[] }[] => stripsOfSite(defs.bodies['earth']!, defs.sites[SITE]!).filter((s) => s.way === 'road').map((s) => ({ half: s.width / 2, xy: s.axis.map(port.flat) }));
/** m to the nearest edge of a road; below 0: on it. */
const offRoad = (p: Xy, roads = roadsOf()): number => Math.min(...roads.map(({ half, xy }) => Math.min(...xy.slice(1).map((q, k) => offLine(p, xy[k]!, q))) - half));
const offLine = (p: Xy, a: Xy, b: Xy): number => {
  const [dx, dy] = [b[0] - a[0], b[1] - a[1]];
  const t = Math.max(0, Math.min(1, ((p[0] - a[0]) * dx + (p[1] - a[1]) * dy) / (dx * dx + dy * dy || 1)));
  return Math.hypot(a[0] + dx * t - p[0], a[1] + dy * t - p[1]);
};
const cross = (a: Xy, b: Xy, c: Xy, d: Xy): boolean => {
  const side = (p: Xy, q: Xy, r: Xy): number => Math.sign((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0]));
  return side(a, b, c) * side(a, b, d) < 0 && side(c, d, a) * side(c, d, b) < 0;
};

/** Metres of a way on ground nobody has paved; and it keeps to the paving elsewhere, to dry land, and out of every wall. */
function driven(way: Way): number {
  const [body, site] = [defs.bodies['earth']!, defs.sites[SITE]!];
  const roads = roadsOf();
  const slabs = padsOf(site).flatMap((pad) => (pad.earthworks ?? []).map((w) => (w.kind === 'area' ? { ...w, east: w.east + pad.offsetEnu[0], north: w.north + pad.offsetEnu[1] } : w)));
  const yards = [...(site.earthworks ?? []), ...slabs].filter((w) => w.kind === 'area');
  const inYard = ([e, n]: Xy): boolean =>
    yards.some((w) => {
      const [x, y, h] = [e - w.east, n - w.north, w.headingDeg * DEG];
      return Math.abs(x * Math.sin(h) + y * Math.cos(h)) <= w.length / 2 && Math.abs(x * Math.cos(h) - y * Math.sin(h)) <= w.width / 2;
    });
  const walls = wallsOfSite(body, site).map((w) => ({ ...w, xy: w.line.map(port.flat) }));
  let bare = 0;
  for (let i = 0; i + 1 < way.points.length; i++) {
    const [a, b] = [port.flat(way.points[i]!), port.flat(way.points[i + 1]!)];
    const onRoad = way.widths[i]! > 0 && way.widths[i + 1]! > 0;
    const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
    for (let s = 0; s <= l; s += 1) {
      const p: Xy = [a[0] + ((b[0] - a[0]) * s) / l, a[1] + ((b[1] - a[1]) * s) / l];
      expect(p[0]).toBeLessThan(SHORE);
      if (inYard(p)) continue;
      if (onRoad) expect(offRoad(p, roads), `${p.map(Math.round).join(', ')} is beside the road`).toBeLessThan(0);
      else bare++;
    }
    for (const { bridged, solid, xy } of walls) {
      if (bridged && onRoad) continue;
      const ends = solid ? [...xy, xy[0]!] : xy;
      for (let k = 0; k + 1 < ends.length; k++) expect(cross(a, b, ends[k]!, ends[k + 1]!), `a wall at ${ends[k]!.map(Math.round).join(', ')}`).toBe(false);
    }
  }
  return bare;
}
const lengthOf = (points: readonly Vec3[]): number => points.slice(1).reduce((sum, p, i) => sum + v3.dist(p, points[i]!), 0);

/** On the road beside the first pad; the apron of the airfield; the yard of the pier. */
const PAD: Xy = [-90, -46];
const FIELD: Xy = [472, -947];
const PIER: Xy = [958, 0];
/** Nothing but grass. */
const BARE: Xy = [-650, 295];

describe('the way of a jeep', () => {
  it.each([['the airfield', FIELD, 2000], ['the pier', PIER, 3000]] as const)('leads from a pad to %s by the roads', (_, to, most) => {
    const [from, there] = [port.at(...PAD), port.at(...to)];
    const way = wayFrom(from, there);
    expect(way.points[0]).toEqual(from);
    expect(way.points.at(-1)).toEqual(there);
    expect(lengthOf(way.points)).toBeLessThan(most);
    expect(driven(way)).toBeLessThan(10);
  });

  it.each([['the airfield', FIELD], ['the pier', PIER]] as const)('leads from bare ground 300 m off the road to %s', (_, to) => {
    expect(offRoad(BARE)).toBeCloseTo(300, -1);
    const way = wayFrom(port.at(...BARE), port.at(...to));
    const bare = driven(way);
    expect(way.widths[0]).toBe(0);
    expect(bare).toBeGreaterThan(200);
    expect(bare).toBeLessThan(450);
  });

  it('is refused in words where a wall closes it, where there is only water, and where no road is near', () => {
    expect(jeepFrom(port.at(-600, 300), port.at(-300, 160))).toEqual({ why: 'A wall closes the way there.' });
    expect(jeepFrom(port.at(...PAD), port.at(SHORE + 500, 0))).toMatchObject({ why: expect.stringMatching(/water/) });
    expect(jeepFrom(port.at(...PAD), port.at(-900, 90_000))).toMatchObject({ why: expect.stringMatching(/^There is no road there/) });
  });

  it('leads what is wider than the road over open ground, and where that is too far the road is what is said to be too narrow', () => {
    const wide = (to: Vec3): ReturnType<PlanWorld['route']> => world.route('road', 'earth', port.at(...PAD), to, { ...JEEP, ground: { ...JEEP.ground!, width: 14 } });
    const way = wide(port.at(...FIELD));
    expect('widths' in way && way.widths.every((w) => w === 0 || w >= 14)).toBe(true);
    const west = stripsOfSite(defs.bodies['earth']!, defs.sites[SITE]!).filter((s) => s.way === 'road').flatMap((s) => s.axis).sort((a, b) => port.flat(a)[0] - port.flat(b)[0])[0]!;
    expect('points' in jeepFrom(port.at(...PAD), west)).toBe(true);
    expect(wide(west)).toMatchObject({ why: expect.stringMatching(/too narrow|too close/) });
  });

  it('is found in less than 5 ms, and is the same to the last bit for whoever asks', () => {
    const ends = [port.at(...BARE), port.at(...PIER)] as const;
    const first = wayFrom(...ends);
    let least = Infinity;
    for (let i = 0; i < 20; i++) {
      const t = performance.now();
      wayFrom(...ends);
      least = Math.min(least, performance.now() - t);
    }
    expect(least).toBeLessThan(5);
    expect(jeepFrom(...ends, worldIn(structuredClone(defs)))).toEqual(first);
  });
});

/** Level ground at a height that depends on the place, m east and north of the site, in as fine as it gets or not. */
const groundOf = (height: (east: number, north: number) => number, whole = true): PlanWorld => {
  const at = (_body: string, dir: Vec3): number => height(...port.flat(dir));
  const terrain = landOf(defs);
  return worldIn(defs, { terrain: { ...terrain, heightAt: at, stableHeightAt: at, residency: (body, dir) => ({ ...terrain.residency(body, dir), complete: whole, residentLevel: 16 }) } });
};

describe('the way over open ground', () => {
  it('leaves a road by a turn as short as the jeep can make it, and calls nothing paved that is not', () => {
    for (const [from, to] of [[[922, -75], [-233, 334]], [[-820, -386], [-100, 263]], [[-233, 334], [922, -75]]] as [Xy, Xy][]) {
      const way = wayFrom(port.at(...from), port.at(...to));
      driven(way);
      const xy = way.points.map(port.flat);
      for (let i = 1; i + 1 < xy.length; i++) {
        const [a, b, c] = [xy[i - 1]!, xy[i]!, xy[i + 1]!];
        const turn = Math.atan2((b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]), (b[0] - a[0]) * (c[0] - b[0]) + (b[1] - a[1]) * (c[1] - b[1]));
        expect(Math.abs(turn) / DEG, `a corner at ${b.map(Math.round).join(', ')}`).toBeLessThan(15);
      }
    }
  });

  it.each([[2500, 6], [4500, 15], [4500, 60]])('is refused where a ditch full of water crosses %i m of country, however narrow: %i m', (length, width) => {
    for (let i = 0; i < 6; i++) {
      const ditch = -60_000 + length * (0.1 + 0.15 * i) + 0.7 * i;
      const w = groundOf((e) => (e > ditch && e < ditch + width ? -20 : 10));
      expect(jeepFrom(port.at(-60_000, 0), port.at(-60_000 + length, 0), w)).toMatchObject({ why: expect.stringMatching(/^There is water in the way there/) });
    }
  });

  it('says how much of it nobody has seen closely yet, and is refused where the coarse map alone is too steep', () => {
    const [a, b] = [port.at(-60_000, 0), port.at(-59_700, 0)];
    expect(jeepFrom(a, b, groundOf(() => 10))).toMatchObject({ unseen: 0 });
    const far = jeepFrom(a, b, groundOf(() => 10, false));
    expect('unseen' in far && far.unseen).toBeCloseTo(300, 0);
    // (A ridge across the country, as steep as a roof.)
    for (const whole of [true, false]) expect(jeepFrom(a, b, groundOf((e) => 10 + Math.max(0, 60 - Math.abs(e + 59_850)), whole))).toMatchObject({ why: expect.stringMatching(/too steep/) });
  });
});

describe('the way of a ship', () => {
  const sail = (w: PlanWorld, from: Xy, to: Xy): Way => {
    const way = w.route('sea', 'earth', port.at(from[0], from[1], 0), port.at(to[0], to[1], 0), FERRY);
    if ('why' in way) throw new Error(way.why);
    return way;
  };
  /** Every metre of it, and how it points there. */
  const each = (way: Way, look: (p: Xy, ahead: Xy) => void): void => {
    const xy = way.points.map(port.flat);
    for (let i = 1; i < xy.length; i++) {
      const [a, b] = [xy[i - 1]!, xy[i]!];
      const l = Math.hypot(b[0] - a[0], b[1] - a[1]);
      for (let s = 0; s <= l; s++) look([a[0] + ((b[0] - a[0]) * s) / l, a[1] + ((b[1] - a[1]) * s) / l], [(b[0] - a[0]) / l, (b[1] - a[1]) / l]);
    }
  };

  it.each([[10_000, 20], [30_000, 60], [90_000, 200]])('leads round an island on a course of %i m, even one of %i m', (length, radius) => {
    for (let i = 0; i < 5; i++) {
      const isle = 5000 + length * (0.2 + 0.13 * i) + 7.3 * i;
      const way = sail(groundOf((e, n) => (Math.hypot(e - isle, n) < radius ? 20 : -100)), [5000, 0], [5000 + length, 0]);
      expect(lengthOf(way.points)).toBeLessThan(1.05 * length);
      each(way, (p) => expect(Math.hypot(p[0] - isle, p[1])).toBeGreaterThan(radius));
    }
  });

  it('turns round the head of a pier on its own circle, and keeps its whole beam off the land', () => {
    const pier = (e: number, n: number): boolean => e > 6000 && e < 6060 && n < 1000;
    const quay = (e: number, n: number): boolean => e > 6000 && e < 7000 && n > 3;
    for (const [land, to] of [[pier, [7060, 0]], [quay, [8000, 0]]] as const) {
      const way = sail(groundOf((e, n) => (land(e, n) ? 5 : -100)), [5000, 0], [...to]);
      each(way, ([e, n], [x, y]) => {
        for (const side of [-FERRY.sea!.beam / 2, 0, FERRY.sea!.beam / 2]) expect(land(e - y * side, n + x * side), `land at ${Math.round(e)}, ${Math.round(n)}`).toBe(false);
      });
    }
  });

  it('goes over water that is deep enough, and nowhere else', () => {
    const [a, b] = [port.at(SHORE + 400, 0, 0), port.at(SHORE + 3000, 2000, 0)];
    expect(world.route('sea', 'earth', a, b, FERRY)).toMatchObject({ points: expect.any(Array) });
    expect(world.route('sea', 'earth', a, port.at(0, 0, 0), FERRY)).toMatchObject({ why: expect.stringMatching(/shallow/) });
  });
});

// ------------------------------------------------------------------------------------------------ where things are

const CM = 0.01;
const LATER = 30 * TICKS_PER_SECOND;
const find = (at: PlaceRef, tick = 0, w = world): Resolved => {
  const there = w.resolve(at, tick);
  if (there === null || 'wait' in there) throw new Error('nowhere');
  return there;
};
const near = (a: Vec3, b: Vec3): void => expect(v3.dist(a, b)).toBeLessThan(CM);

/** The ferry under way at a place of the sea, `course` by the compass, as whoever has the universe knows it at one tick. */
function sailing(system: ReturnType<typeof createBodySystem>, p: Vec3, course: number, speed: number, tick: number): CraftAt {
  const vessel = assembleVessel(defs, 'ferry', { craft: { craftId: 'the-ferry', joinedTick: tick, ids: { next: () => 'x' } as never } });
  const { up, ahead, right } = compass(p, course);
  const turned = system.orientation('earth', tick / TICKS_PER_SECOND);
  const r = quat.rotate(turned, p);
  vessel.surface = 'splashed';
  vessel.hold = null;
  vessel.w = quat.rotateInv(quat.fromBasis(right, ahead, up), system.body('earth').spin);
  return { vessel, craft: 0, body: 'earth', r, v: v3.add(quat.rotate(turned, v3.scale(ahead, speed)), v3.cross(system.body('earth').spin, r)), q: quat.normalize(quat.mul(turned, quat.fromBasis(right, ahead, up))), tick };
}
function compass(p: Vec3, course: number): { up: Vec3; ahead: Vec3; right: Vec3 } {
  const up = v3.normalize(p);
  const east = v3.normalize(v3.cross(v3.unitZ(), up));
  const north = v3.cross(up, east);
  const ahead = v3.add(v3.scale(east, Math.sin(course)), v3.scale(north, Math.cos(course)));
  return { up, ahead, right: v3.cross(ahead, up) };
}

describe('a thing that is named', () => {
  it('is a runway from either end, along its own line', () => {
    const { id, axis } = stripsOfSite(defs.bodies['earth']!, defs.sites[SITE]!).find((s) => s.way === 'runway')!;
    const [one, other] = (['start', 'end'] as const).map((from) => find({ kind: 'strip', site: SITE, id, from }));
    const along = v3.normalize(v3.sub(axis.at(-1)!, axis[0]!));
    for (const [strip, end, way] of [[one!, axis[0]!, 1], [other!, axis.at(-1)!, -1]] as const) {
      expect(strip.frame).toEqual({ kind: 'body', body: 'earth' });
      near(strip.strip!.axis[0]!, end);
      near(strip.p, v3.addScaled(end, along, way * strip.strip!.aim));
      expect(strip.moving).toBe(false);
    }
    expect(Math.abs(Math.cos(one!.heading! - other!.heading!) + 1)).toBeLessThan(1e-6);
  });

  it('is a place on the ground', () => {
    const ashore = Object.values(defs.world!.places).filter((p) => 'body' in p.frame);
    expect(ashore.length).toBeGreaterThan(0);
    for (const place of ashore) {
      const spot = find({ kind: 'place', id: place.id });
      const { body, lat, lon } = place.frame as { body: string; lat: number; lon: number };
      const { radius } = defs.bodies[body]!;
      const dir = latLonToDir(lat * DEG, lon * DEG);
      const ground = radius + landOf(defs).heightAt(body, v3.normalize(spot.p));
      expect(Math.abs(v3.len(spot.p) - ground)).toBeLessThan(CM);
      expect(v3.dist(spot.p, v3.scale(dir, ground))).toBeLessThan(v3.len(v3.fromTuple(place.spots.origin)) + CM);
      expect(v3.dot(spot.up, v3.normalize(spot.p))).toBeGreaterThan(0.99);
    }
    expect(world.resolve({ kind: 'place', id: 'nowhere' }, 0)).toBeNull();
  });

  it('is the deck and the berth of a ship under way, now and half a minute on, while the body turns', () => {
    const system = createBodySystem(defs);
    const [start, course, speed] = [port.at(9000, 1000, 0), 60 * DEG, 12];
    const at = sailing(system, start, course, speed, TICK0);
    const w = worldIn(defs, { system, craftAt: (id) => (id === 'the-ferry' ? at : null) });
    for (const tick of [TICK0, TICK0 + LATER]) {
      // The ship by hand: straight ahead round the body.
      const { up, ahead, right } = compass(start, course);
      const turn = (speed * (tick - TICK0)) / TICKS_PER_SECOND / v3.len(start);
      const [upThen, aheadThen] = [v3.add(v3.scale(up, Math.cos(turn)), v3.scale(ahead, Math.sin(turn))), v3.sub(v3.scale(ahead, Math.cos(turn)), v3.scale(up, Math.sin(turn)))];
      const point = (x: number, y: number, z: number): Vec3 => v3.addScaled(v3.addScaled(v3.addScaled(v3.scale(upThen, v3.len(start)), right, x), aheadThen, y), upThen, z);
      const deck = find({ kind: 'craft', craft: 'the-ferry', drive: 'wires' }, tick, w);
      const { aim, axis, role } = deck.strip!;
      expect(role).toBe('landing');
      const l = v3.dist(axis[0]!, axis[1]!);
      near(deck.p, point(-4 - (7 * aim) / l, -88 + (148 * aim) / l, DECK));
      expect(v3.dist(deck.v, v3.scale(aheadThen, speed))).toBeLessThan(0.01);
      expect(deck.moving).toBe(true);
      expect(deck.deck!.part).toEqual({ craft: 'the-ferry', part: 'hull' });
      near(v3.add(deck.deck!.at.p, quat.rotate(deck.deck!.at.q, axis[0]!)), point(-4, -88, DECK));
      const berth = find({ kind: 'craft', craft: 'the-ferry', drive: 'side' }, tick, w);
      near(berth.p, point(-30, 0, 2));
      expect(v3.dot(berth.berth!.out, right)).toBeLessThan(-0.99);
      const beside = find({ kind: 'craft', craft: 'the-ferry', offset: [5, 50, 20] }, tick, w);
      near(beside.p, point(5, 50, 20));
    }
  });

  it('is a berth in calm water, or on the open sea', () => {
    const system = createBodySystem(defs);
    const { location } = defs.sites[SITE]!;
    const calm = placeOf(defs).at((0.05 * DEG) * port.radius * Math.cos(location.latDeg * DEG), 0, 0);
    const moored = (p: Vec3): Resolved => find({ kind: 'craft', craft: 'the-ferry', drive: 'side' }, TICK0, worldIn(defs, { system, craftAt: () => sailing(system, p, 0, 0, TICK0) }));
    expect(moored(calm).berth!.calm).toMatchObject({ inner: 400, outer: 900, factor: 0.2 });
    expect(moored(calm).moving).toBe(true);
    expect(moored(port.at(60_000, 0, 0)).berth!.calm).toBeNull();
  });

  it('is a craft that stands and one that falls, where the simulation has them half a minute on', () => {
    const s = setup(defs);
    const { mu, radius } = defs.bodies['earth']!;
    const island = islandAt(s, 'earth');
    island.add(orbiter(defs, 'flier', 4, mu, radius + 400e3));
    const before = ((): CraftAt => {
      const vessel = structuredClone(island.member('flier')!.vessel);
      const { r, v } = island.stateOf('flier')!;
      return { vessel, craft: 0, body: 'earth', r: v3.clone(r), v: v3.clone(v), q: { ...vessel.q }, tick: island.tick };
    })();
    const w = worldIn(defs, { system: s.system, craftAt: () => before });
    for (let i = 0; i < LATER; i++) island.step();
    const then = island.member('flier')!.vessel;
    const root = then.parts.find((p) => p.parent < 0)!;
    const target = find({ kind: 'craft', craft: 'flier', offset: [0, 40, 0] }, island.tick, w);
    expect(target.frame).toEqual({ kind: 'orbit', body: 'earth' });
    near(target.p, v3.add(island.stateOf('flier')!.r, quat.rotate(then.q, v3.add(root.pos, quat.rotate(root.rot, { x: 0, y: 40, z: 0 })))));

    // The same ship, held where it stands: in the axes of its body it is where it was, whatever that has turned.
    const p = port.at(100, 100);
    const held = { ...before, vessel: { ...before.vessel, hold: holdOn('fixed', { kind: 'body', body: 'earth' }, p, quat.identity()) }, r: quat.rotate(s.system.orientation('earth', before.tick / TICKS_PER_SECOND), p) };
    held.v = v3.cross(s.system.body('earth').spin, held.r);
    const stands = find({ kind: 'craft', craft: 'flier' }, before.tick + LATER, worldIn(defs, { system: s.system, craftAt: () => held }));
    const turned = s.system.orientation('earth', before.tick / TICKS_PER_SECOND);
    near(stands.p, v3.add(p, quat.rotateInv(turned, quat.rotate(before.q, root.pos))));
    expect(stands).toMatchObject({ frame: { kind: 'body', body: 'earth' }, moving: false });
    expect(v3.len(stands.v)).toBeLessThan(1e-3);
    // Tied down on a ship under way it does not stand, however slowly that drifts.
    const rides = { ...held, vessel: { ...held.vessel, hold: holdOn('asleep', { kind: 'part', craft: 'ship', part: 'deck' }, v3.zero(), quat.identity()) } };
    expect(find({ kind: 'craft', craft: 'flier' }, before.tick + LATER, worldIn(defs, { system: s.system, craftAt: () => rides }))?.moving).toBe(true);
  });
});

describe('a town', () => {
  it('is driven round and not through, its houses are no place to drive to, and a stand in it is where the house stands', () => {
    const p = port.at(-650, 100);
    const { up, ahead, right } = compass(p, 30 * DEG);
    const q = quat.fromBasis(right, ahead, up);
    const house = { craft: 'house-1', vehicle: 'hut', name: 'A house', parent: null, root: 'house', nextStage: 0, parts: {}, p: v3.toTuple(p), q: quat.toTuple(q), slot: null } as unknown as SettlementModule;
    const doc = { format: 1, id: 'town-1', name: 'Town', body: 'earth', revision: 1, plan: null, site: { id: null, lat: defs.sites[SITE]!.location.latDeg * DEG, lon: defs.sites[SITE]!.location.lonDeg * DEG, heading: 0 }, modules: [house], links: [], claims: [] } as unknown as SettlementDoc;
    const w = worldIn(defs, { town: (id) => (id === doc.id ? doc : null), towns: () => [doc] });
    const [a, b] = [-60, 60].map((y) => v3.addScaled(p, ahead, y));
    const through = jeepFrom(a!, b!);
    const round = jeepFrom(a!, b!, w);
    if ('why' in through || 'why' in round) throw new Error('no way');
    expect(lengthOf(through.points)).toBeLessThan(121);
    expect(lengthOf(round.points)).toBeGreaterThan(125);
    expect(lengthOf(round.points)).toBeLessThan(200);
    for (let i = 0; i + 1 < round.points.length; i++) {
      for (let t = 0; t <= 1; t += 0.05) {
        const d = v3.sub(v3.lerp(round.points[i]!, round.points[i + 1]!, t), p);
        expect(Math.abs(v3.dot(d, right)) < 30 && Math.abs(v3.dot(d, ahead)) < 10).toBe(false);
      }
    }
    expect(jeepFrom(a!, v3.addScaled(p, right, 20), w)).toEqual({ why: 'A wall closes the way there.' });
    expect(jeepFrom(a!, v3.addScaled(p, ahead, 4), w), 'its stand').toMatchObject({ points: expect.any(Array) });
    const stand = find({ kind: 'craft', craft: 'house-1', drive: 'bow-stand' }, LATER, w);
    near(stand.p, v3.addScaled(p, ahead, 4));
    expect(stand.moving).toBe(false);
    expect(stand.heading).toBeCloseTo(30 * DEG, 5);
  });

  it('lets in whoever is bound for a place that is kept for somebody, and leads all others round it', () => {
    const { latDeg, lonDeg } = defs.sites[SITE]!.location;
    const town = (claims: unknown[]): PlanWorld => {
      const site = { id: null, lat: latDeg * DEG, lon: (lonDeg - 0.05) * DEG, heading: 0 };
      const doc = { format: 1, id: 'town-1', name: 'Town', body: 'earth', revision: 1, plan: 'first-town', site, modules: [], links: [], claims } as unknown as SettlementDoc;
      return worldIn(defs, { town: () => doc, towns: () => [doc] });
    };
    const kept = town([{ slot: 'pad-1', by: 'me', untilUpMs: 1e9 }]);
    const pad = find({ kind: 'slot', settlement: 'town-1', slot: 'pad-1' }, 0, kept).p;
    const { ahead } = compass(pad, 0);
    const [a, b] = [-150, 150].map((y) => v3.addScaled(pad, ahead, y));
    for (const w of [town([]), kept]) expect(jeepFrom(a!, pad, w)).toMatchObject({ points: expect.any(Array) });
    const [through, round] = [town([]), kept].map((w) => jeepFrom(a!, b!, w));
    if (!through || !round || 'why' in through || 'why' in round) throw new Error('no way');
    const off = (way: Way): number => Math.min(...way.points.slice(1).map((q, i) => offLine(port.flat(pad), port.flat(way.points[i]!), port.flat(q))));
    expect(off(through)).toBeLessThan(1);
    expect(off(round)).toBeGreaterThan(10);
  });
});

describe('practice', () => {
  it('gives a plan the same roads, strips and places as the server, to the last bit, and its own ship where it stands', async () => {
    let given: PlanWorld | null = null;
    const p = await Player.onPad(defs, undefined, (_state, _caps, w) => {
      given = w;
      return { ok: false, reason: 'No.', missing: [], instead: null };
    });
    p.goals.ask({ kind: 'preview', id: null, enter: null, tasks: [{ craft: 'mine', goal: { kind: 'hold', seconds: 1 } }], after: [], coast: 'soon' } as never);
    const practice = given as PlanWorld | null;
    if (practice === null) throw new Error('nobody asked for a plan');
    const server = worldIn(defs, { terrain: fleetTerrain(defs) });
    const runway = stripsOfSite(defs.bodies['earth']!, defs.sites[SITE]!).find((s) => s.way === 'runway')!;
    const place = Object.keys(defs.world!.places).find((id) => 'body' in defs.world!.places[id]!.frame)!;
    for (const at of [{ kind: 'strip', site: SITE, id: runway.id, from: 'end' }, { kind: 'place', id: place }] as const) expect(practice.resolve(at, 0)).toEqual(server.resolve(at, 0));
    const ends = [port.at(...PAD, 0), port.at(...FIELD, 0)] as const;
    expect('points' in practice.route('road', 'earth', ...ends, JEEP)).toBe(true);
    expect(practice.route('road', 'earth', ...ends, JEEP)).toEqual(server.route('road', 'earth', ...ends, JEEP));

    const mine = p.session.active!;
    const craft = mine.crafts[mine.helm.craft]!.craftId;
    const [now, then] = [0, LATER].map((dt) => find({ kind: 'craft', craft }, p.session.tick + dt, practice));
    expect(now).toMatchObject({ frame: { kind: 'body', body: 'earth' }, moving: false });
    near(now!.p, then!.p);
    p.session.dispose();
  });
});

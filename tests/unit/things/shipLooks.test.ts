/** The ships as they are drawn: what one sees from the wheel, stands on, and climbs out of the water by. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { Vec3Tuple as V } from '@/core/math/vec3';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { add, placeAt, sub, Skin, unit } from '@/render/vehicle/kit/bodies';
import { makeLook } from '@/render/vehicle/kit/make';
import { loadThings, type Loaded } from '../../../tools/things/load';

const SHIPS = ['fleet-carrier', 'harbour-tug', 'rescue-boat'] as const;
const things = await loadThings(undefined, ['carrier-hull', 'carrier-island', 'harbour-tug', 'rescue-boat']);
const thing = (id: string): Loaded => things.find((t) => t.part.id === id)!;

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadDefs(fsDefSource());
});

/** The parts of a vehicle and where they stand in it. */
const partsOf = (ship: string): { thing: Loaded; at: V }[] =>
  defs.vehicles[ship]!.parts.map((p) => ({ thing: thing(p.def), at: (p.position ?? [0, 0, 0]) as V }));

const made = new Map<string, ReturnType<typeof makeLook>>();
function meshesOf(t: Loaded): ReturnType<typeof makeLook> {
  const { model } = t.part.look!;
  if (!('kit' in model)) throw new Error(`${t.part.id} is not made of pieces`);
  if (!made.has(t.part.id)) made.set(t.part.id, makeLook(model.kit, 0, t.id));
  return made.get(t.part.id)!;
}

/** Everything a vehicle draws at rest, without the panes one sees through when `clear`. */
function drawn(ship: string, clear = false, joint?: string): Skin {
  const meshes = partsOf(ship).flatMap(({ thing: t, at }) =>
    meshesOf(t).filter((m) => joint === undefined || m.joint === joint).map((m) => {
      const place = Float64Array.from(placeAt(t.part.form!, m.joint, t.part.form!.rest));
      for (const k of [0, 1, 2]) place[k * 4 + 3]! += at[k]!;
      const { positions, indices, groups, materialIds } = m.mesh;
      const seen = clear ? groups.filter((g) => !/^glass-/.test(materialIds[g.material]!)).flatMap((g) => [...indices.subarray(g.start, g.start + g.count)]) : indices;
      return { positions, indices: Uint32Array.from(seen), at: place, of: 0 };
    }),
  );
  return new Skin(meshes);
}
/** Metres from `a` towards `b` until something is met, or Infinity when `b` is in view. */
function met(all: Skin, a: V, b: V): number {
  const way = sub(b, a);
  const far = Math.hypot(...way);
  return all.hits(a, unit(way), far - 0.05)[0]?.at ?? Infinity;
}
/** How high the drawn floor is under a place, looking down from `over` it. */
const floorUnder = (all: Skin, p: V, over = 1): number => p[2] + over - (all.hits([p[0], p[1], p[2] + over], [0, 0, -1])[0]?.at ?? Infinity);

describe('the carrier', () => {
  it('shows whoever has the wheel her bow and both forward catapults from end to end', () => {
    const all = drawn('fleet-carrier', true);
    const { thing: island, at } = partsOf('fleet-carrier').find((p) => p.thing.part.form!.stations.some((s) => s.helm))!;
    const eye = add(at, island.part.form!.stations.find((s) => s.helm)!.eye as V);
    const hull = thing('carrier-hull').part.form!;
    const tracks = hull.joints.filter((j) => /^c[12]-shuttle$/.test(j.id));
    expect(tracks).toHaveLength(2);
    // Of what runs along the deck enough is in view when no mullion hides more than one place in ten.
    for (const track of tracks) {
      const [from, to] = track.range!;
      const places = Array.from({ length: 21 }, (_, i): V => {
        const place = placeAt(hull, track.id, { ...hull.rest, [track.channel]: from + ((to - from) * i) / 20 });
        return [place[3]!, place[7]!, 19.6];
      });
      expect(places.filter((p) => met(all, eye, p) < Infinity).length, `hidden places of ${track.id}`).toBeLessThanOrEqual(2);
      expect(met(all, eye, places[0]!), `the near end of ${track.id}`).toBe(Infinity);
      expect(met(all, eye, places[20]!), `the far end of ${track.id}`).toBe(Infinity);
    }
    const bow = Math.max(...hull.solids.flatMap((s) => (s.kind === 'hull' ? s.points.map((p) => p[1]) : [])));
    for (const x of [-9, 0, 9]) expect(met(all, eye, [x, bow - 1, 19.6]), `the bow at ${x}`).toBe(Infinity);
  });

  it('has no gap wider than 5 cm between a lift that is up and the deck', () => {
    const all = drawn('fleet-carrier');
    const hull = thing('carrier-hull').part.form!;
    const lifts = hull.joints.filter((j) => /^lift-\d$/.test(j.id));
    expect(lifts).toHaveLength(4);
    for (const lift of lifts) {
      const platform = drawn('fleet-carrier', false, lift.id);
      const at = placeAt(hull, lift.id, hull.rest);
      const deck = (x: number, y: number): boolean => Math.abs(floorUnder(all, [x, y, 19.5]) - 19.5) < 0.03;
      const lies = (x: number, y: number): boolean => Number.isFinite(floorUnder(platform, [x, y, 19.5]));
      let joins = 0;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
        for (const aside of [-4, 0.3, 4]) {
          const [x, y] = [at[3]! + aside * Math.abs(dy), at[7]! + aside * Math.abs(dx)];
          let edge = 0;
          while (edge < 20 && lies(x + dx * edge, y + dy * edge)) edge += 0.01;
          expect(edge, `${lift.id} is a platform`).toBeGreaterThan(4);
          let gap = 0;
          while (gap < 0.5 && !deck(x + dx * (edge + gap), y + dy * (edge + gap))) gap += 0.01;
          // At the ship's side there is the sea.
          if (gap >= 0.5) continue;
          joins++;
          expect(gap, `${lift.id} towards ${dx} ${dy}`).toBeLessThanOrEqual(0.051);
        }
      }
      expect(joins, `${lift.id} is let into the deck`).toBeGreaterThanOrEqual(6);
    }
  });

  it('is light enough to be drawn whole: under 80 000 triangles with her island', () => {
    const count = partsOf('fleet-carrier').flatMap((p) => meshesOf(p.thing)).reduce((n, m) => n + m.mesh.indices.length / 3, 0);
    expect(count).toBeLessThan(80_000);
  });
});

describe('the rescue boat', () => {
  it('shows whoever steers her from the open bridge her bow and the water before it', () => {
    const all = drawn('rescue-boat', true);
    const form = thing('rescue-boat').part.form!;
    const eye = form.stations.find((s) => s.id === 'bridge')!.eye as V;
    const bow = Math.max(...form.solids.flatMap((s) => (s.kind === 'hull' ? s.points.map((p) => p[1]) : [])));
    expect(met(all, eye, [0, bow - 0.5, 2.4])).toBe(Infinity);
    for (const x of [-10, 0, 10]) expect(met(all, eye, [x, bow + 25, 0]), `the water at ${x}`).toBe(Infinity);
  });
});

describe('a swimmer', () => {
  it.each(SHIPS)('gets aboard a %s: rungs from under the water up to a deck, and nothing in the way', (ship) => {
    const all = drawn(ship);
    const ladders = partsOf(ship).flatMap(({ thing: t, at }) => t.part.form!.ladders.map((l) => ({ ...l, from: add(at, l.from as V), to: add(at, l.to as V), head: l.head && add(at, l.head as V) })));
    const wet = ladders.filter((l) => l.from[2] < 0);
    expect(wet.length).toBeGreaterThan(0);
    for (const l of wet) {
      expect(l.from[2], `${l.id} reaches under the water`).toBeLessThanOrEqual(-0.5);
      const rungs: number[] = [];
      for (let z = l.from[2]; z < l.to[2]; z += 0.01) {
        const outside = add([l.from[0], l.from[1], z], l.out as V, 0.6);
        const first = all.hits(outside, l.out.map((x) => -x) as V, 0.8)[0]?.at ?? Infinity;
        expect(first, `${l.id} at ${z.toFixed(2)} has room for who climbs it`).toBeGreaterThan(0.5);
        if (first < 0.64) rungs.push(z);
      }
      const holds = [l.from[2], ...rungs, l.to[2]];
      expect(Math.max(...holds.slice(1).map((z, i) => z - holds[i]!)), `${l.id}: the longest reach from rung to rung`).toBeLessThan(0.36);
      expect(Math.abs(floorUnder(all, l.head!) - l.head![2]), `${l.id}: the deck at its head`).toBeLessThan(0.05);
    }
  });
});

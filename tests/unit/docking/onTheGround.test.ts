/**
 * WHAT STANDS ON THE GROUND IS WHERE THE GROUND CARRIES IT, AND CARRIES NOTHING BY ITS LINKS. Flown on bare islands on flat
 * ground: a deck held on a fast-turning body and what is put at its edges; bases of docked modules at rest; the same links
 * in flight. And what slides on it is worn, not broken by its speed along it.
 */
import { holdHere } from '@/sim/support/hold';
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary, PartDef, VehicleDef } from '@/core/contracts/defs';
import type { SimEvent } from '@/core/contracts/sim';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import type { Island } from '@/sim/island';
import { assembleVessel, computeMassProps, encodeVessel, seededCraftIds, structureOf, type Vessel } from '@/sim/vessel';
import { lighterSides } from '@/sim/vessel/bridges';
import { addLink, dockMerge, snapPose } from '@/sim/vessel/dock';
import { partMass } from '@/sim/vessel/massProps';
import { islandAt, loadLibraryOver, setup, TICK0, type Setup } from '../sim-island/helpers';
import { craft, lowOrbit, STATION } from './scenes';

const DECK = { size: 18, thick: 0.6 };
const CRATE = 2;
const SLED: [number, number, number] = [6, 6, 0.6];
/** A flight deck of plates side by side, and at its far end a kerb. */
const RUNWAY = { size: [40, 300, 4] as [number, number, number], plate: 15, kerb: 0.5 };
/** What comes down on it: 0.4 m high, and 2.5. */
const HEIGHTS = { 'test-slab': 0.4, 'test-box': 2.5 };

/** The library with a deck, a crate and two sleds, one that stands 6 m/s and one that stands 1: one box each. */
function withBoxes(base: DefLibrary): DefLibrary {
  const like = base.parts['atoll-core']!;
  const box = (id: string, dryMass: number, size: [number, number, number], crashTolerance = 6): PartDef => {
    const [x, y, z] = size.map((e) => e / 2) as [number, number, number];
    const feet = [-1, 1].flatMap((a) => [-1, 1].map((b) => ({ pos: [a * (x - 0.1), b * (y - 0.1), 0.1 - z] as [number, number, number], radius: 0.1, crashTolerance })));
    return {
      ...like, id, name: id, category: 'structural', dryMass, comOffset: [0, 0, 0], attachNodes: [], resources: [], aero: [], buoyancy: [], modules: [],
      inertiaShape: { kind: 'box', size }, bounds: { radius: Math.max(x, z), yMin: -y, yMax: y }, contactPoints: feet, collision: [{ kind: 'box', centre: [0, 0, 0], size }],
    } as unknown as PartDef;
  };
  const vehicle = (id: string): VehicleDef =>
    ({ ...base.vehicles['solstice-kestrel']!, id, name: id, parts: [{ id: 'box', def: id, parent: null, stageGroup: 'g' }], stageGroups: [{ id: 'g', label: 'Hull' }], stages: [], abort: [], actionGroups: {}, crew: [], cockpit: null }) as unknown as VehicleDef;
  return {
    ...base,
    parts: {
      ...base.parts,
      'test-deck': box('test-deck', 12_000, [DECK.size, DECK.size, DECK.thick]),
      'test-crate': box('test-crate', 2_000, [CRATE, CRATE, CRATE]),
      'test-sled': box('test-sled', 2_000, SLED),
      'test-thin-sled': box('test-thin-sled', 2_000, SLED, 1),
      ...Object.fromEntries(Object.entries(HEIGHTS).map(([id, high]) => [id, box(id, 20_000, [2.5, 6, high], 10)])),
      'test-runway': {
        ...box('test-runway', 3e6, RUNWAY.size, 50),
        collision: [
          ...Array.from({ length: RUNWAY.size[1] / RUNWAY.plate }, (_, k) => ({ kind: 'box' as const, centre: [0, (k + 0.5) * RUNWAY.plate - RUNWAY.size[1] / 2, 0] as [number, number, number], size: [RUNWAY.size[0], RUNWAY.plate, RUNWAY.size[2]] as [number, number, number] })),
          { kind: 'box', centre: [0, RUNWAY.size[1] / 2 - 0.5, (RUNWAY.size[2] + RUNWAY.kerb) / 2], size: [RUNWAY.size[0], 1, RUNWAY.kerb] },
        ],
      },
    },
    vehicles: { ...base.vehicles, ...Object.fromEntries(['test-deck', 'test-crate', 'test-sled', 'test-thin-sled', 'test-runway', ...Object.keys(HEIGHTS)].map((id) => [id, vehicle(id)])) },
  };
}

let s: Setup;
beforeAll(async () => {
  s = setup(withBoxes(await loadLibraryOver()));
});

const index = (v: Vessel, craftId: string, inst: string): number => v.parts.findIndex((p) => p.instanceId === inst && v.crafts[p.craft]!.craftId === craftId);

/** A box vehicle on the equator, `east` metres along the ground, its centre `height` over it, its own z up, turning with the ground. */
function boxAt(island: Island, bodyId: string, vehicle: string, id: string, east: number, height: number): Vessel {
  const v = assembleVessel(s.defs, vehicle, { craft: { craftId: id, ownerId: id, joinedTick: TICK0, ids: seededCraftIds() } });
  const qf = s.system.orientation(bodyId, island.ut);
  const body = s.system.body(bodyId);
  // The equator's x is up, y east: the box's y along the east, its z up.
  v.q = quat.normalize(quat.mul(qf, quat.fromTo({ x: 0, y: 0, z: 1 }, { x: 1, y: 0, z: 0 })));
  v.r = quat.rotate(qf, v3.scale(v3.normalize({ x: body.radius, y: east, z: 0 }), body.radius + height));
  v.v = v3.cross(body.spin, v.r);
  v.w = quat.rotateInv(v.q, body.spin);
  v.hold = null;
  v.surface = 'none';
  computeMassProps(v);
  island.add(v);
  return v;
}

const heightOf = (island: Island, bodyId: string, id: string): number => v3.len(island.stateOf(id)!.r) - s.system.body(bodyId).radius;

function base(n: number, bodyId: string, ends: [string, string] = ['sc-c-port-1', 'sc-c-port-3']): Vessel {
  const orbit = lowOrbit(s.defs, bodyId, 100e3);
  const name = (k: number): string => `c${String(k).padStart(3, '0')}`;
  const v = craft(s.defs, STATION, name(0), orbit, v3.zero());
  for (let k = 1; k < n; k++) {
    const other = craft(s.defs, STATION, name(k), orbit, { x: 0, y: 0, z: 40 * k });
    const a = index(v, name(k - 1), ends[0]);
    const b = index(other, name(k), ends[1]);
    dockMerge(v, other, a, b, TICK0, snapPose(v, other, a, b));
  }
  return v;
}

describe('a deck held on the Earth at its equator, where the ground goes 3.9 m in a tick', () => {
  for (const [side, clear, stays] of [
    ['east', 0.3, false],
    ['west', 0.3, false],
    ['east', -1.5, true],
    ['west', -1.5, true],
  ] as const) {
    it(`a crate let go ${stays ? 'over' : 'just past'} its ${side} edge ${stays ? 'lies on the deck' : 'falls to the ground beside it'}`, () => {
      const island = islandAt(s, 'earth');
      const deck = boxAt(island, 'earth', 'test-deck', 'deck', 0, DECK.thick / 2);
      deck.hold = holdHere('fixed');
      // `clear`: from the deck's edge to the crate's near side.
      const east = (side === 'east' ? 1 : -1) * (DECK.size / 2 + CRATE / 2 + clear);
      boxAt(island, 'earth', 'test-crate', 'crate', east, DECK.thick + CRATE / 2 + 0.2);
      const events: SimEvent[] = [];
      for (let i = 0; i < 5 * 120; i++) for (const e of island.step().events) events.push(e);
      expect(events.filter((e) => e.type === 'partDestroyed' || e.type === 'jointBroken')).toEqual([]);
      expect(heightOf(island, 'earth', 'crate')).toBeCloseTo(CRATE / 2 + (stays ? DECK.thick : 0), 1);
    });
  }
});

describe('the links of docked vessels', () => {
  const landed = (v: Vessel, bodyId: string): Island => {
    const island = islandAt(s, bodyId);
    computeMassProps(v);
    v.r = { x: s.defs.bodies[bodyId]!.radius + 5, y: 0, z: 0 };
    v.v = v3.zero();
    v.hold = holdHere('asleep');
    v.surface = 'landed';
    island.add(v);
    return island;
  };
  for (const [bodyId, n] of [
    ['moon', 20],
    ['earth', 4],
  ] as const) {
    it(`a base of ${n} modules in a row at rest on the ${bodyId} stays whole: no link of it carries its weight`, () => {
      const island = landed(base(n, bodyId), bodyId);
      const broke: SimEvent[] = [];
      for (let i = 0; i < 5 * 120; i++) for (const e of island.step().events) if (e.type === 'jointBroken') broke.push(e);
      expect(broke).toEqual([]);
      expect(island.members.length).toBe(1);
      expect(island.member(island.members[0]!.vessel.id)!.vessel.links.length).toBe(n - 1);
    });
  }

  it('each link that holds two sides together alone is loaded by the lighter of them; a link of a ring by neither', () => {
    const v = base(5, 'moon');
    // Unequal modules: no side's sums are another's.
    v.parts.forEach((p, i) => {
      p.resources = p.resources.map((x) => (x * (1 + (p.craft * 3 + (i % 4)))) / 20);
    });
    structureOf(v);
    const chain = lighterSides(v);
    v.links.forEach((l, k) => {
      const near = new Set([v.parts[l.a]!.craft]);
      // The chain's modules on the a side of link k: joined to it by the other links.
      for (let grew = true; grew; ) {
        grew = false;
        v.links.forEach((o, j) => {
          const [ca, cb] = [v.parts[o.a]!.craft, v.parts[o.b]!.craft];
          if (j !== k && near.has(ca) !== near.has(cb)) {
            near.add(ca).add(cb);
            grew = true;
          }
        });
      }
      const sides = [v.parts.filter((p) => near.has(p.craft)), v.parts.filter((p) => !near.has(p.craft))].map((ps) => {
        const mass = ps.reduce((m, p) => m + partMass(p), 0);
        const com = v3.scale(ps.reduce((c, p) => v3.addScaled(c, p.pos, partMass(p)), v3.zero()), 1 / mass);
        return { mass, inertia: ps.reduce((i, p) => i + partMass(p) * v3.dist(p.pos, com) ** 2, 0) };
      });
      const want = sides[0]!.mass <= sides[1]!.mass ? sides[0]! : sides[1]!;
      expect(chain[k]!.mass / want.mass).toBeCloseTo(1, 9);
      expect(chain[k]!.inertia / want.inertia).toBeCloseTo(1, 6);
    });
    // The second and the fourth module joined again: the links between them lie on a ring, the outer two do not.
    addLink(v, index(v, 'c001', 'sc-c-port-2'), index(v, 'c003', 'sc-c-port-2'));
    expect(lighterSides(v).map((x) => x !== null)).toEqual([true, false, false, true, false]);
  });
});

describe('a craft at rest', () => {
  it('the island holds the same craft whatever step of its rest it is asked at: only its place turns with the ground', () => {
    const island = islandAt(s, 'moon');
    const v = craft(s.defs, STATION, 'station', lowOrbit(s.defs, 'moon', 100e3), v3.zero());
    v.r = { x: s.defs.bodies['moon']!.radius + 5, y: 0, z: 0 };
    v.v = v3.zero();
    v.hold = holdHere('asleep');
    v.surface = 'landed';
    island.add(v);
    for (let i = 0; i < 600; i++) island.step();
    const words = (): string => JSON.stringify([v.mp, v.aero, v.properAccel, v.contact, v.thrust, v.authority, v.parts.map((p) => [p.resources, p.temps, p.modules, p.wear])]);
    const at = words();
    const bytes = encodeVessel(v, { defsHash: '0'.repeat(16) }).length;
    for (let i = 0; i < 600; i++) island.step();
    expect(words()).toBe(at);
    expect(encodeVessel(v, { defsHash: '0'.repeat(16) }).length).toBe(bytes);
  });
});

describe('a sled that comes down onto the ground at speed along it', () => {
  /** What is left of it after `seconds`: the events, and its wear at each second. */
  const slide = (vehicle: string, sink: number, across: number, seconds: number): { events: SimEvent[]; wear: number[]; left: boolean } => {
    const island = islandAt(s, 'moon');
    const v = boxAt(island, 'moon', vehicle, 'sled', 0, SLED[2] / 2 + 0.02);
    const up = v3.normalize(v.r);
    v.v = v3.add(v3.addScaled(v.v, up, -sink), v3.scale(v3.normalize(v3.cross(s.system.body('moon').spin, up)), across));
    const events: SimEvent[] = [];
    const wear: number[] = [];
    for (let i = 1; i <= seconds * 120; i++) {
      for (const e of island.step().events) events.push(e);
      const m = island.member('sled');
      if (i % 120 === 0 && m) wear.push(m.vessel.parts[0]!.wear);
    }
    return { events, wear, left: island.member('sled') !== null };
  };
  const lost = (r: { events: SimEvent[] }): string[] => r.events.flatMap((e) => (e.type === 'partDestroyed' ? [e.cause] : []));

  it('slides to a stop when it sinks gently, however far over its crash tolerance it slides, and is worn no more once it lies', () => {
    const r = slide('test-sled', 1, 30, 60);
    expect(lost(r)).toEqual([]);
    expect(r.left).toBe(true);
    expect(r.wear[0]).toBeGreaterThan(0);
    expect(r.wear.at(-1)).toBeGreaterThan(r.wear[0]!);
    expect(r.wear.at(-1)).toBe(r.wear.at(-10));
  });
  it('is destroyed at the touch when it sinks faster than its tolerance', () => {
    expect(lost(slide('test-sled', 6.5, 30, 1))).toEqual(['impact']);
  });
  it('is ground away by a slide with more energy than it can wear: a thin one at 60 m/s, a sound one at 400', () => {
    for (const [vehicle, sink, across] of [
      ['test-thin-sled', 0.5, 60],
      ['test-sled', 1, 400],
    ] as const) {
      const r = slide(vehicle, sink, across, 200);
      expect(r.wear.length, `${vehicle} slides before it is worn through`).toBeGreaterThan(2);
      expect(lost(r), vehicle).toEqual(['impact']);
      expect(r.left).toBe(false);
    }
  });
});

describe('a crate that comes down onto a deck at speed along it', () => {
  /** What broke, and how fast the crate still slides over the deck at the end. */
  const land = (sink: number, across: number): { lost: string[]; slides: number } => {
    const island = islandAt(s, 'moon');
    const deck = boxAt(island, 'moon', 'test-deck', 'deck', 0, DECK.thick / 2);
    deck.hold = holdHere('fixed');
    deck.surface = 'landed';
    const crate = boxAt(island, 'moon', 'test-crate', 'crate', -DECK.size / 2 + CRATE, DECK.thick + CRATE / 2 + 0.02);
    const up = v3.normalize(crate.r);
    crate.v = v3.add(v3.addScaled(crate.v, up, -sink), v3.scale(v3.normalize(v3.cross(s.system.body('moon').spin, up)), across));
    const lost: string[] = [];
    for (let i = 0; i < 120; i++) for (const e of island.step().events) if (e.type === 'partDestroyed') lost.push(e.partId);
    const at = island.stateOf('crate');
    return { lost, slides: at ? v3.len(v3.sub(at.v, v3.cross(s.system.body('moon').spin, at.r))) : 0 };
  };

  it('slides over it and is braked when it sinks gently, however far over its crash tolerance it slides', () => {
    const r = land(1, 9);
    expect(r.lost).toEqual([]);
    expect(r.slides).toBeLessThan(9);
  });
  it('is destroyed at the touch when it sinks faster than its tolerance', () => {
    expect(land(8, 1).lost.some((id) => id.startsWith('crate/'))).toBe(true);
  });
});

describe('a craft that comes down on a long flight deck of many plates', () => {
  /** True when it is whole after `seconds`: put down `along` the deck, its nose `pitch` degrees up, or on the bare ground. */
  const whole = (vehicle: keyof typeof HEIGHTS, on: 'deck' | 'ground', sink: number, across: number, along: number, pitch: number, seconds = 1): boolean => {
    const island = islandAt(s, 'moon');
    const top = on === 'deck' ? RUNWAY.size[2] : 0;
    if (on === 'deck') {
      const deck = boxAt(island, 'moon', 'test-runway', 'runway', 0, top / 2);
      deck.hold = holdHere('fixed');
      deck.surface = 'landed';
    }
    const lean = (pitch * Math.PI) / 180;
    const c = boxAt(island, 'moon', vehicle, 'craft', along, top + HEIGHTS[vehicle] / 2 + 3 * Math.sin(lean) + 0.02);
    const up = v3.normalize(c.r);
    c.q = quat.normalize(quat.mul(c.q, quat.fromAxisAngle({ x: 1, y: 0, z: 0 }, lean)));
    c.v = v3.add(v3.addScaled(c.v, up, -sink), v3.scale(v3.normalize(v3.cross(s.system.body('moon').spin, up)), across));
    for (let i = 0; i < seconds * 120; i++) for (const e of island.step().events) if (e.type === 'partDestroyed' && e.partId.startsWith('craft/')) return false;
    return true;
  };

  for (const vehicle of Object.keys(HEIGHTS) as (keyof typeof HEIGHTS)[])
    it(`one ${HEIGHTS[vehicle]} m high is whole wherever it touches, at 15, 40 and 80 m/s along the deck, level or nose up, as on the ground`, () => {
      const lost: string[] = [];
      for (const on of ['deck', 'ground'] as const)
        for (const across of [15, 40, 80])
          for (const [sink, pitch] of [[2, 0], [2, 3], [7, 0]] as const)
            for (let k = 0; k < 5; k++) if (!whole(vehicle, on, sink, across, -120 + 3.1 * k, pitch)) lost.push(`${on} ${across} m/s, sinking ${sink}, ${pitch} deg, place ${k}`);
      expect(lost).toEqual([]);
    });

  it('it is destroyed when it runs into the kerb at the end of the deck, and when it sinks too fast', () => {
    expect(whole('test-slab', 'deck', 0.5, 40, 110, 0, 2)).toBe(false);
    expect(whole('test-box', 'deck', 0.5, 40, 110, 0, 2)).toBe(false);
    expect(whole('test-slab', 'deck', 12, 40, 0, 0)).toBe(false);
  });
});

describe('what stands beside another vessel', () => {
  it('a crate that touches it from the side is not carried by it; one on its deck is', () => {
    const island = islandAt(s, 'moon');
    for (const [id, vehicle, east, height] of [
      ['deck', 'test-deck', 0, DECK.thick / 2],
      ['above', 'test-crate', 0, DECK.thick + CRATE / 2],
      ['beside', 'test-crate', DECK.size / 2 + CRATE / 2 + 0.004, CRATE / 2],
    ] as const)
      boxAt(island, 'moon', vehicle, id, east, height);
    for (let i = 0; i < 12 * 120; i++) island.step();
    expect(island.carriersOf('above')).toEqual({ on: ['deck'], by: [] });
    expect(island.carriersOf('beside')).toEqual({ on: [], by: ['deck'] });
    expect(island.carriersOf('deck')).toEqual({ on: [], by: ['beside'] });
  });
});

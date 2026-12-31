/** Lifts, doors, hooks, beds and jacks: what they take along, what stops them, and a load that goes from one to the next. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { PartDef } from '@/core/contracts/defs';
import type { JointDef, SolidDef } from '@/core/contracts/form';
import type { DriveModuleState } from '@/core/contracts/machines';
import type { ModuleDef } from '@/core/contracts/modules';
import type { Person } from '@/core/contracts/person';
import { personRulesOf } from '@/core/defs/controls';
import { hashLibrary } from '@/core/defs/hash';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { utOfTick } from '@/sim/clock';
import type { IslandImpl } from '@/sim/island/island';
import { level } from '@/sim/island/jacks';
import { driveAt, driveFor, drivesOf, driveState } from '@/sim/modules/drive';
import { type AppliedOp, decodeIsland, decodeIslandInput, encodeIslandInput, type InputReceipt, type Island, type IslandInput } from '@/sim/island';
import { encodePerson } from '@/sim/person/codec';
import { holdHere } from '@/sim/support/hold';
import { encodeVessel, type Vessel } from '@/sim/vessel';
import { formDef } from '../assembly/build';
import { box, type BoxKind, yardSetup } from '../docking/stacks';
import { flatTerrain } from '../session/fixtures';
import { input, islandAt, loadLibrary, PILOT, replicaAgrees, stepBoth, TICK0, type Setup } from '../sim-island/helpers';

// ------------------------------------------------------------------------------------------------- things of plain boxes

type At = [number, number, number];
const slab = (at: At, size: At, on?: string): SolidDef => ({ kind: 'box', at, size, surface: 'steel', ...(on === undefined ? {} : { on }) });
const slide = (id: string, axis: At, range: [number, number], at: At = [0, 0, 0]): JointDef => ({ id, type: 'slide', parent: '', at, axis, range, channel: id });
const drive = (joint: string, rate: number, soft: number, more: Partial<Extract<ModuleDef, { type: 'drive' }>> = {}): ModuleDef => ({ type: 'drive', id: joint, joint, rate, soft, ...more });
const latch = (id: string, on: string, cls: string, load: number): ModuleDef => ({ type: 'latch', id, at: id, on, cls, reach: { distance: 0.05, angleDeg: 2, speed: 0.05 }, load });
const corners = (x: number, y: number, z: number): At[] => [-1, 1].flatMap((sx) => [-1, 1].map((sy): At => [sx * x, sy * y, z]));
const feet = (at: readonly At[]): NonNullable<PartDef['contactPoints']> => at.map((pos) => ({ pos, radius: 0.15, crashTolerance: 10 }));

/** A craft that stands on four sprung legs, their feet at the level of its underside. */
function onLegs(mass: number, size: At): BoxKind {
  const at = corners(0.3 * size[0], 0.35 * size[1], -size[2]);
  const k = (mass * 9.81) / 4 / 0.1;
  const legs = at.map((f) => ({ hinge: [f[0], f[1], 0], footStowed: f, footDeployed: f, k, c: 0.8 * Math.sqrt((k * mass) / 4), stroke: 0.3, preload: 0 }));
  return { mass, size, part: { contactPoints: at.map((pos) => ({ pos, radius: 0.2, crashTolerance: 10 })), modules: [{ type: 'legs', deployTime: 1, legs }] as unknown as PartDef['modules'] } };
}

/** A ship: a deck with a well in it, a lift that fills the well, and a door across the way to it. */
const SHIP: BoxKind = {
  mass: 5e6,
  size: [40, 60, 2],
  part: {
    // (Its bottom. The deck and what moves in it are floors for feet.)
    collision: [{ kind: 'box', centre: [0, 0, -17], size: [40, 60, 2] }],
    form: formDef('ship', {
      envelope: { min: [-20, -30, -20], max: [20, 30, 5] },
      joints: [slide('lift', [0, 0, -1], [0, 11]), slide('door', [1, 0, 0], [0, 7.5], [0, -9, 0])],
      solids: [slab([0, 0, -0.25], [16, 16, 0.5], 'lift'), slab([0, -20, -0.25], [40, 23.9, 0.5]), slab([0, 20, -0.25], [40, 23.9, 0.5]), slab([0, 0, 1.5], [7.5, 0.2, 3], 'door')],
      rest: { lift: 0, door: 0 },
    }),
    modules: [drive('lift', 0.8, 1.2, { load: 466_000, stop: 'person', waits: { shut: ['door'] } }), drive('door', 0.5, 0.8, { stop: 'person' })],
  },
};

/** A frame that stands over a load, with a hook that comes down from it. */
const GANTRY: BoxKind = {
  mass: 8000,
  size: [8, 9, 1],
  part: {
    contactPoints: feet(corners(4, 4.5, -7)),
    form: formDef('gantry', { envelope: { min: [-4, -4.5, -7.15], max: [4, 4.5, 0.5] }, joints: [slide('hoist', [0, 0, -1], [0, 5])], marks: [{ id: 'hook', on: 'hoist', at: [0, 0, -0.6], out: [0, 0, -1] }] }),
    modules: [drive('hoist', 0.3, 0.5, { load: 23_000 }), latch('hook', 'hoist', 'lift', 15_000)],
  },
};

const JACKS = ['jack-0', 'jack-1', 'jack-2', 'jack-3'];
/** From the middle of a room down to its keel, m. */
const KEEL = 1.4;
/** A room with a jack at each corner, that is lifted by its roof and lies on its keel. */
const room = (mass: number): BoxKind => ({
  mass,
  size: [4, 5, 2 * KEEL],
  part: {
    contactPoints: [KEEL - 0.15, 0.15 - KEEL].flatMap((z) => feet(corners(1.85, 2.35, z))),
    form: formDef('room', {
      envelope: { min: [-2.3, -2.5, -KEEL], max: [2.3, 2.5, KEEL] },
      joints: corners(2.2, 2, -KEEL).map((at, i) => slide(JACKS[i]!, [0, 0, -1], [0, 1.35], at)),
      marks: JACKS.map((id) => ({ id, on: id, at: [0, 0, 0], out: [0, 0, -1] })),
      sockets: [{ id: 'top', at: [0, 0, KEEL], out: [0, 0, 1], cls: 'lift', size: 1 }, ...corners(1, 2, -KEEL).map((at, i) => ({ id: `keel-${i}`, at, out: [0, 0, -1] as At, cls: 'keel', size: 1 }))],
    }),
    modules: JACKS.flatMap((id) => [drive(id, 0.12, 0.4, { load: 40_000 }), { type: 'pad', id: `pad-${id}`, at: id, out: [0.3, 1.35], crash: 2 } as ModuleDef]),
  },
});

const BED_TOP = 0.2;
const TIES = ['tie-0', 'tie-1', 'tie-2', 'tie-3'];
/** A low bed whose deck goes up and down and holds a load by its keel. */
const BED: BoxKind = {
  mass: 6000,
  size: [2.4, 7, 2 * BED_TOP],
  part: {
    contactPoints: feet(corners(1.1, 3.4, -BED_TOP - 0.15)),
    form: formDef('bed', { envelope: { min: [-1.2, -3.5, -0.5], max: [1.2, 3.5, 0.6] }, joints: [slide('deck', [0, 0, 1], [0, 0.4])], marks: corners(1, 2, BED_TOP).map((at, i) => ({ id: TIES[i]!, on: 'deck', at, out: [0, 0, 1] as At })) }),
    modules: [drive('deck', 0.1, 0.4, { load: 23_000 }), ...TIES.map((id) => latch(id, 'deck', 'keel', 14_000))],
  },
};

let s: Setup;
beforeAll(async () => {
  const defs = await loadLibrary();
  const jet = defs.parts['carrier-jet']!;
  // (One that obeys with nobody of a crew aboard.)
  const obeys = { type: 'command', crewCapacity: 0, sas: false, maxRateDegPerS: 0, seats: [], remote: true } as unknown as ModuleDef;
  s = yardSetup({ ...defs, parts: { ...defs.parts, 'carrier-jet': { ...jet, modules: [...jet.modules, obeys] } } }, { ship: SHIP, jet: onLegs(15_750, [5, 7, 1.5]), jeep: onLegs(2200, [1.6, 3, 0.8]), gantry: GANTRY, room: room(12_000), vault: room(16_000), bed: BED });
  s.deps = { ...s.deps, rules: { ...s.deps.rules, person: personRulesOf(defs) } };
});

// ------------------------------------------------------------------------------------------------------ a server and a page

const partOf = (craft: string) => ({ craft, part: 'box' });
const holderOf = (island: Island, craft: string): Vessel => island.members.find((m) => m.vessel.crafts.some((c) => c.craftId === craft))!.vessel;
const boxOf = (island: Island, craft: string) => {
  const v = holderOf(island, craft);
  return v.parts.find((p) => v.crafts[p.craft]!.craftId === craft)!;
};
/** Where the middle of a craft's one part is. */
const middleOf = (island: Island, craft: string): Vec3 => {
  const v = holderOf(island, craft);
  return v3.add(v.r, quat.rotate(v.q, boxOf(island, craft).pos));
};
/** The same in the axes of another. */
const seen = (island: Island, from: string, craft: string): Vec3 => quat.rotateInv(holderOf(island, from).q, v3.sub(middleOf(island, craft), middleOf(island, from)));
const driveOf = (island: Island, craft: string, joint: string): DriveModuleState => {
  const p = boxOf(island, craft);
  return p.modules[p.def.modules.findIndex((d) => d.type === 'drive' && d.joint === joint)] as DriveModuleState;
};

/** A server and a page that follows it, both told the same; they are held together at every tick. */
class Pair {
  readonly page: Island;
  readonly told: string[] = [];
  private readonly pending: AppliedOp[] = [];
  constructor(
    readonly server: Island,
    readonly look: () => void = () => undefined,
  ) {
    server.recordOps = true;
    this.page = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
  }
  say(what: object): InputReceipt {
    const told = input(this.server.tick, what as never);
    const answer = this.server.applyInput(told);
    // (The page hears of what was accepted.)
    if (answer.accepted) this.hear(told);
    this.look();
    return answer;
  }
  private hear(told: IslandInput): void {
    expect(this.page.applyInput(decodeIslandInput(encodeIslandInput(told)))).toMatchObject({ accepted: true });
  }
  step(): void {
    const { server } = stepBoth(this.server, this.page, this.pending);
    for (const o of server.ops) this.told.push(o.body.op === 'outcome' ? o.body.outcomes.join() : o.body.op);
    for (const deed of server.deeds ?? []) this.hear(deed);
    this.look();
    expect(replicaAgrees(this.server, this.page), `+${this.server.tick - TICK0}`).toBeNull();
  }
  run(seconds: number): void {
    for (let i = 0; i < Math.round(seconds * 120); i++) this.step();
  }
  joint = (craft: string, joint: string, to: number): InputReceipt => this.say({ kind: 'joint', key: partOf(craft), joint, to });
  latch = (craft: string, id: string, load: string | null): InputReceipt => this.say({ kind: 'latch', key: partOf(craft), latch: id, load: load === null ? null : partOf(load) });
}
const YES = { accepted: true };

/** A craft on its legs over a place of a ship, in the axes of that, going as it goes. */
function onDeck(kind: string, id: string, ship: Vessel, x: Vec3): Vessel {
  const v = box(s, 'earth', kind, id, 0, ship);
  const at = quat.rotate(ship.q, x);
  v.r = v3.add(ship.r, at);
  v.v = v3.add(ship.v, v3.cross(quat.rotate(ship.q, ship.w), at));
  for (const p of v.parts) for (const [i, m] of p.modules.entries()) if (m.type === 'legs') [m.deploy, (p.rt[i] as { target: number }).target] = [1, 1];
  return v;
}

/** A ship held in its dock, its deck 20 m up, with craft let down on its lift and asleep there. */
function docked(things: readonly (readonly [kind: string, id: string, x: number, y: number])[]): Island {
  const island = islandAt(s, 'earth');
  const ship = box(s, 'earth', 'ship', 'ship', 20);
  ship.hold = holdHere('fixed');
  ship.surface = 'landed';
  island.add(ship);
  for (const [kind, id, x, y] of things) island.add(onDeck(kind, id, ship, { x, y, z: (kind === 'jet' ? 1.5 : 0.8) + 0.22 }));
  settle(island, 6, things.map(([, id]) => id));
  return island;
}

function settle(island: Island, seconds: number, ids: readonly string[]): void {
  for (let i = 0; i < seconds * 120; i++) island.step();
  for (const id of ids) expect(island.member(id)?.vessel.hold?.kind, `${id} sleeps`).toBe('asleep');
}

describe('a lift', () => {
  it('takes two sleeping jets down eleven metres and up again, asleep all the way, on the page as on the server', () => {
    const jets = ['one', 'two'];
    const pair = new Pair(docked([['jet', 'one', -4, 0], ['jet', 'two', 4, 0]]), () => jets.forEach((id) => expect(pair?.server.member(id)!.vessel.hold?.kind ?? 'asleep').toBe('asleep')));
    const { server } = pair;
    const before = jets.map((id) => seen(server, 'ship', id));
    const go = (to: number): number => {
      expect(pair.joint('ship', 'lift', to)).toMatchObject(YES);
      const from = server.tick;
      do pair.step();
      while (server.tick < from + 20 * 120 && server.members.some((m) => m.vessel.hold?.frame.kind === 'part'));
      return (server.tick - from) / 120;
    };
    expect(go(11)).toBeCloseTo(14.95, 1);
    jets.forEach((id, k) => {
      const now = seen(server, 'ship', id);
      expect(before[k]!.z - now.z).toBeCloseTo(11, 6);
      expect(Math.hypot(now.x - before[k]!.x, now.y - before[k]!.y)).toBeLessThan(1e-6);
    });
    go(0);
    jets.forEach((id, k) => expect(v3.dist(seen(server, 'ship', id), before[k]!)).toBeLessThan(1e-6));
    // (Tied to the lift and untied again, twice each, and no word while it moves.)
    expect(pair.told).toHaveLength(8);
    expect(server.mustIntegrate(), 'nothing is left to do').toBe(false);
  });

  it('of the fleet carrier takes two sleeping jets down to the hangar', () => {
    const island = islandAt(s, 'earth');
    const ship = box(s, 'earth', 'fleet-carrier', 'ship', 0);
    ship.hold = holdHere('fixed');
    ship.surface = 'landed';
    island.add(ship);
    const hull = ship.parts.find((p) => driveFor(p, 'lift-1') !== null)!;
    const jets = [['one', 22], ['two', 32]] as const;
    for (const [id, x] of jets) island.add(onDeck('jet', id, ship, { x, y: 49, z: 19.5 + 1.5 + 0.22 }));
    settle(island, 6, jets.map(([id]) => id));
    const height = (id: string): number => quat.rotateInv(ship.q, v3.sub(island.member(id)!.vessel.r, ship.r)).z;
    const before = jets.map(([id]) => height(id));
    expect(island.applyInput(input(island.tick, { kind: 'joint', key: { craft: 'ship', part: hull.instanceId }, joint: 'lift-1', to: 11 } as never))).toMatchObject(YES);
    for (let i = 0; i < 15 * 120; i++) {
      island.step();
      for (const [id] of jets) expect(island.member(id)!.vessel.hold?.kind, `${id} +${i}`).toBe('asleep');
    }
    jets.forEach(([id], k) => expect(before[k]! - height(id)).toBeCloseTo(11, 6));
  });

  it('waits for its door, and goes when that is shut', () => {
    const pair = new Pair(docked([['jet', 'one', 0, 0]]));
    const { server } = pair;
    const high = seen(server, 'ship', 'one').z;
    pair.joint('ship', 'door', 7.5);
    pair.run(16);
    pair.joint('ship', 'lift', 11);
    pair.run(20);
    expect(driveOf(server, 'ship', 'lift').waiting).toBe(true);
    expect(driveOf(pair.page, 'ship', 'lift').waiting).toBe(true);
    expect(seen(server, 'ship', 'one').z).toBeCloseTo(high, 6);
    pair.joint('ship', 'door', 0);
    pair.run(15);
    expect(seen(server, 'ship', 'one').z, 'the door is not shut yet').toBeCloseTo(high, 6);
    pair.run(1);
    expect(driveOf(server, 'ship', 'lift').waiting).toBe(false);
    pair.run(15);
    expect(high - seen(server, 'ship', 'one').z).toBeCloseTo(11, 6);
    expect(server.member('one')!.vessel.hold?.kind).toBe('asleep');
  });

  it('refuses three jets and a jeep, and says what it takes', () => {
    const three = [['jet', 'one', -5, -3.5], ['jet', 'two', 0, 4], ['jet', 'three', 5, -3.5]] as const;
    expect(new Pair(docked(three)).joint('ship', 'lift', 11)).toMatchObject(YES);
    expect(new Pair(docked([...three, ['jeep', 'jeep', 0, -4]])).joint('ship', 'lift', 11)).toMatchObject({ accepted: false, reason: expect.stringMatching(/^Too heavy: 49\.5 t on it, and it moves 47\.\d t here$/) as string });
  });

  it('that is sent back half way comes to rest first and shakes nobody loose', () => {
    const pair = new Pair(docked([['jet', 'one', 0, 0]]));
    const { server } = pair;
    const high = seen(server, 'ship', 'one').z;
    pair.joint('ship', 'lift', 11);
    pair.run(7);
    let last = seen(server, 'ship', 'one').z;
    let speed = 0.8;
    pair.joint('ship', 'lift', 0);
    for (let i = 0; i < 12 * 120; i++) {
      pair.step();
      const { z } = seen(server, 'ship', 'one');
      const now = (last - z) * 120;
      expect(Math.abs(now - speed) * 120, `+${i}`).toBeLessThan(1.05);
      [last, speed] = [z, now];
      expect(server.member('one')!.vessel.hold?.kind).toBe('asleep');
    }
    expect(last).toBeCloseTo(high, 6);
  });

  it('is where it is for whoever comes while it moves', () => {
    const server = docked([['jet', 'one', 0, 0]]);
    new Pair(server).joint('ship', 'lift', 11);
    for (const seconds of [0.5, 4, 6]) {
      for (let i = 0; i < seconds * 120; i++) server.step();
      new Pair(server).run(0.5);
    }
  });
});

describe('a door', () => {
  /** Somebody who stands on the deck of the ship, in its axes. */
  const stand = (pair: Pair, account: string, x: number, y: number): void => {
    const person: Person = {
      id: account, account, frame: { kind: 'part', craft: 'ship', part: 'box' }, mode: 'stand', p: { x, y, z: 0 }, v: v3.zero(), base: 0, seenTurn: 0, seenTilt: 0, pitch: 0, k: 0,
      timers: { coyote: 0, hurt: 0, water: 0, still: 0, tip: 0 }, q: null, up: v3.unitZ(), hold: null,
      body: { suit: null, helmet: false, lamp: false, boots: false, tool: null, pack: 0, o2: 0, hurt: 0, carries: null }, values: [],
    };
    expect(pair.say({ kind: 'enter', person: encodePerson(person) })).toMatchObject(YES);
  };

  it('stops before whoever stands in its way, tries again, and shuts when they have gone', () => {
    const pair = new Pair(docked([]));
    const { server } = pair;
    pair.joint('ship', 'door', 7.5);
    pair.run(16);
    // (It is 7.5 m wide, and shut at the middle of the deck: open, its near edge is at 3.75 m.)
    stand(pair, 'ann', 1, -9);
    pair.joint('ship', 'door', 0);
    const edge = (): number => driveAt(driveFor(boxOf(server, 'ship'), 'door')!, driveOf(server, 'ship', 'door'), server.tick).q - 3.75;
    let least = Infinity;
    for (let i = 0; i < 20 * 120; i++) {
      pair.step();
      least = Math.min(least, edge());
    }
    expect(least).toBeGreaterThan(1);
    expect(least).toBeLessThan(1.5);
    expect(driveOf(server, 'ship', 'door').blocked).toBe(true);
    expect(driveOf(pair.page, 'ship', 'door').blocked).toBe(true);
    pair.say({ kind: 'exit', account: 'ann' });
    pair.run(16);
    expect(edge()).toBe(-3.75);
    expect(driveOf(server, 'ship', 'door').blocked).toBe(false);
  });
});

describe('the gear of an aircraft', () => {
  it('folds and comes down again at one switch, which shows at the seat how it is', () => {
    const island = islandAt(s, 'earth');
    island.add(box(s, 'earth', 'carrier-jet', 'jet', 3000), { pilot: PILOT, attended: true });
    const pair = new Pair(island);
    const { server } = pair;
    const { parts } = server.member('jet')!.vessel;
    const hull = parts.find((p) => driveFor(p, 'nose.fold') !== null)!;
    const d = driveFor(hull, 'nose.fold')!;
    const down = (): number => driveAt(d, driveState(hull, d), server.tick).q;
    const press = (): void => {
      const action = server.seatOf(PILOT)!.profile!.actions.findIndex((a) => a.id === 'gear');
      expect(pair.say({ kind: 'act', station: 1, action, arg: { kind: 'none' } }).reason ?? '').toBe('');
    };
    const shown = (): boolean => {
      const { profile, station } = server.seatOf(PILOT)!;
      return station!.controls.values[profile!.channels.findIndex((c) => c.id === 'gear')]! > 0;
    };
    expect([down(), shown()]).toEqual([1, false]);
    press();
    pair.run(3);
    expect(down()).toBeGreaterThan(0.2);
    expect(down()).toBeLessThan(0.8);
    pair.run(3);
    expect([down(), shown()]).toEqual([0, true]);
    press();
    pair.run(6);
    expect([down(), shown()]).toEqual([1, false]);
  });
});

// -------------------------------------------------------------------------------------------------- a load handed over

const MOON = 'moon';

describe('a load', () => {
  /** Set down on the plain and left until all of them sleep. */
  const standing = (things: readonly (readonly [kind: string, id: string, height: number])[], plain: { on: Setup; body: string; high: number } = { on: s, body: MOON, high: 0 }): Island => {
    const island = islandAt(plain.on, plain.body);
    for (const [kind, id, height] of things) island.add(box(s, plain.body, kind, id, plain.high + height + 0.01));
    settle(island, 8, things.map(([, id]) => id));
    return island;
  };
  /** How high the middle of a craft stands over the plain. */
  const heightOf = (island: Island, craft: string): number => v3.len(middleOf(island, craft)) - s.system.body(MOON).radius;

  it("goes from the hook to a bed and from the bed onto its jacks, and is at no tick nobody's", () => {
    const server = standing([['gantry', 'gantry', 7.15], ['room', 'room', KEEL]]);
    const all = (): number => server.members.reduce((sum, m) => sum + m.vessel.mp.mass, 0);
    let mass = all();
    const pair = new Pair(server, () => {
      expect(all()).toBeCloseTo(mass, 6);
      expect(holderOf(server, 'room').hold, `+${server.tick - TICK0}`).not.toBeNull();
    });
    // The hook comes down on its roof and takes it up.
    const hook = 7.15 - 0.6 - 2 * KEEL;
    expect(pair.latch('gantry', 'hook', 'room')).toMatchObject({ accepted: false, reason: expect.stringMatching(/m from the latch$/) as string });
    pair.joint('gantry', 'hoist', hook);
    pair.run(13);
    expect(pair.latch('gantry', 'hook', 'room')).toMatchObject(YES);
    expect(server.members).toHaveLength(1);
    pair.joint('gantry', 'hoist', hook - 1.5);
    pair.run(6);
    expect(heightOf(server, 'room')).toBeCloseTo(KEEL + 1.5, 1);
    // A bed is brought in under it, and its deck ties it down before the hook lets go.
    mass += 6000;
    pair.say({ kind: 'add', vessel: encodeVessel(box(s, MOON, 'bed', 'bed', 0.52 - 7.15, holderOf(server, 'gantry')), { defsHash: hashLibrary(s.defs) }), bornTick: server.tick, admittedFromHead: null });
    pair.run(8);
    expect(server.member('bed')!.vessel.hold?.kind).toBe('asleep');
    const gap = (): number => heightOf(server, 'room') - KEEL - (heightOf(server, 'bed') + BED_TOP);
    expect(gap()).toBeGreaterThan(0.5);
    const down = (to: number): void => {
      const { q } = driveAt(driveFor(boxOf(server, 'gantry'), 'hoist')!, driveOf(server, 'gantry', 'hoist'), server.tick);
      expect(pair.joint('gantry', 'hoist', to === 0 ? 0 : q + gap() - to)).toMatchObject(YES);
      pair.run(12);
    };
    down(0.02);
    expect(gap()).toBeCloseTo(0.02, 2);
    for (const id of TIES) expect(pair.latch('bed', id, 'room')).toMatchObject(YES);
    expect(server.members).toHaveLength(1);
    // (Held by both, it goes nowhere.)
    expect(pair.joint('gantry', 'hoist', 0)).toMatchObject({ accepted: false, reason: 'Something else holds the load as well' });
    expect(pair.latch('gantry', 'hook', null)).toMatchObject(YES);
    expect(server.members).toHaveLength(2);
    expect(holderOf(server, 'room')).toBe(holderOf(server, 'bed'));
    down(0);
    expect(heightOf(server, 'room')).toBeCloseTo(KEEL + 0.7, 1);
    // Its jacks come down while the deck holds it up, and take it over from the deck.
    expect(pair.joint('bed', 'deck', 0.4)).toMatchObject(YES);
    pair.run(5);
    const keel = heightOf(server, 'room') - KEEL;
    for (const id of JACKS) expect(pair.joint('room', id, keel - 0.05)).toMatchObject(YES);
    pair.run(9);
    expect(pair.joint('bed', 'deck', 0.35)).toMatchObject(YES);
    pair.run(2);
    for (const id of TIES) expect(pair.latch('bed', id, null)).toMatchObject(YES);
    expect(server.members).toHaveLength(3);
    expect(pair.joint('bed', 'deck', 0)).toMatchObject(YES);
    pair.run(6);
    expect(server.member('room')!.vessel.hold?.kind).toBe('asleep');
    expect(heightOf(server, 'room') - KEEL).toBeCloseTo(keel - 0.05, 2);
  });

  it('that is too heavy for the hook is not taken, and one that it takes is lifted only where the pull is low enough', () => {
    const pair = new Pair(standing([['gantry', 'gantry', 7.15], ['vault', 'vault', KEEL]]));
    pair.joint('gantry', 'hoist', 7.15 - 0.6 - 2 * KEEL);
    pair.run(14);
    expect(pair.latch('gantry', 'hook', 'vault')).toMatchObject({ accepted: false, reason: 'Too heavy: 16.0 t, and it holds 15.0 t' });
    const heavier = new Pair(standing([['gantry', 'gantry', 7.15], ['room', 'room', KEEL]], { on: { ...s, deps: { ...s.deps, terrain: flatTerrain(s.defs, { earth: 100 }) } }, body: 'earth', high: 100 }));
    heavier.joint('gantry', 'hoist', 7.15 - 0.6 - 2 * KEEL);
    heavier.run(14);
    expect(heavier.latch('gantry', 'hook', 'room')).toMatchObject(YES);
    expect(heavier.joint('gantry', 'hoist', 1)).toMatchObject({ accepted: false, reason: 'Too heavy: 12.0 t on it, and it moves 2.3 t here' });
  });
});

describe('a room of a town on its jacks', () => {
  const STEEP = Math.tan(5 * DEG);
  /** A town's ground that rises by five degrees to one side of where things are set down. */
  const onSlope = (): Setup => {
    const across = quat.rotateInv(s.system.orientation(MOON, utOfTick(TICK0)), v3.unitY());
    const radius = s.system.body(MOON).radius;
    const heightAt = (_: string, dir: Vec3): number => STEEP * v3.dot(dir, across) * radius;
    const normalAt = (_: string, dir: Vec3): Vec3 => v3.normalize(v3.addScaled(dir, across, -STEEP));
    return { ...s, deps: { ...s.deps, terrain: { ...s.deps.terrain, heightAt, stableHeightAt: heightAt, normalAt } } };
  };
  const tiltOf = (v: Vessel): number => v3.angle(quat.rotate(v.q, v3.unitZ()), v.r) / DEG;

  it('stands level on a slope of five degrees, at the height asked for, and is refused where a jack is too short', () => {
    const sloping = onSlope();
    const island = islandAt(sloping, MOON);
    const v = box(sloping, MOON, 'module-hab', 'hab', 0);
    v.q = quat.normalize(quat.mul(quat.fromAxisAngle(v3.unitZ(), -5 * DEG), v.q));
    v.r = v3.addScaled(v.r, v3.normalize(v.r), 2.2 + 0.6);
    for (const d of drivesOf(v.parts[0]!.def)) if (d.bears) Object.assign(driveState(v.parts[0]!, d), { from: d.def.id === 'swing' ? 1 : 0.6, to: d.def.id === 'swing' ? 1 : 0.6, rate: 1 });
    island.add(v);
    settle(island, 10, ['hab']);
    expect(tiltOf(v)).toBeCloseTo(5, 0);
    const rec = (island as IslandImpl).recs[0]!;
    expect(level(island as IslandImpl, rec, 0, 0.35)).toBe('The ground is too uneven for its jacks');
    const orders = level(island as IslandImpl, rec, 0, 0.8);
    if (typeof orders === 'string') throw new Error(orders);
    expect(orders).toHaveLength(4);
    for (const o of orders) expect(island.applyInput(input(island.tick, { kind: 'joint', ...o } as never))).toMatchObject(YES);
    settle(island, 12, ['hab']);
    expect(tiltOf(v)).toBeLessThan(0.5);
    expect(v3.len(v.r) - s.system.body(MOON).radius - 2.2).toBeCloseTo(0.8, 1);
  });
});

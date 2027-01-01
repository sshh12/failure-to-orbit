/** Lifts, doors, hooks, beds and jacks: what they take along, what stops them, and a load that goes from one to the next. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { PartDef } from '@/core/contracts/defs';
import type { JointDef, SolidDef } from '@/core/contracts/form';
import type { DriveModuleState } from '@/core/contracts/machines';
import type { ModuleDef } from '@/core/contracts/modules';
import type { Person } from '@/core/contracts/person';
import { personRulesOf } from '@/core/defs/controls';
import { controlProfiles } from '@/sim/control/stations';
import { hashLibrary } from '@/core/defs/hash';
import { composeLaunch } from '@/core/defs/loads';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { CONTROL_TICKS, utOfTick } from '@/sim/clock';
import type { IslandImpl } from '@/sim/island/island';
import { level } from '@/sim/island/jacks';
import { jointAt, partMotion } from '@/sim/island/joints';
import { channelsOf } from '@/sim/modules';
import { driveAt, driveFor, drivesOf, driveState, sendDrive } from '@/sim/modules/drive';
import { type AppliedOp, createIsland, decodeIsland, decodeIslandInput, encodeIslandInput, type InputReceipt, type Island, type IslandInput } from '@/sim/island';
import { encodePerson } from '@/sim/person/codec';
import { holdHere } from '@/sim/support/hold';
import { assembleVessel, encodeVessel, type Vessel } from '@/sim/vessel';
import { buildLaunch } from '@/sim/vessel/assemble';
import { nameOfPart, seededCraftIds } from '@/sim/vessel/ids';
import { parkedOf, vesselOf } from '@/universe/documents';
import { Structures } from '@/universe/documentsOut';
import { formDef } from '../assembly/build';
import { box, type BoxKind, yardSetup } from '../docking/stacks';
import { flatTerrain } from '../session/fixtures';
import { input, islandAt, loadLibrary, PILOT, replicaAgrees, stepBoth, TICK0, type Setup } from '../sim-island/helpers';
import { type At, corners, onDeck, onLegs } from './decks';
import { countrySetup, parked } from './roads';
import { openSea, spotsOf, standing, underWay } from './twoShips';

// ------------------------------------------------------------------------------------------------- things of plain boxes

const slab = (at: At, size: At, on?: string): SolidDef => ({ kind: 'box', at, size, surface: 'steel', ...(on === undefined ? {} : { on }) });
const slide = (id: string, axis: At, range: [number, number], at: At = [0, 0, 0]): JointDef => ({ id, type: 'slide', parent: '', at, axis, range, channel: id });
const drive = (joint: string, rate: number, soft: number, more: Partial<Extract<ModuleDef, { type: 'drive' }>> = {}): ModuleDef => ({ type: 'drive', id: joint, joint, rate, soft, ...more });
const latch = (id: string, on: string, cls: string, load: number): ModuleDef => ({ type: 'latch', id, at: id, on, cls, reach: { distance: 0.05, angleDeg: 2, speed: 0.05 }, load });
const feet = (at: readonly At[]): NonNullable<PartDef['contactPoints']> => at.map((pos) => ({ pos, radius: 0.15, crashTolerance: 10 }));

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
      uses: [{ id: 'lever', at: [0, -12, 1.2], verb: 'work', label: 'Lift', set: [{ joint: 'lift', to: 11 }] }],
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

/** A plate that is held by its keel and stands on nothing of its own but that. */
const PALLET: BoxKind = {
  mass: 800,
  size: [2.4, 6, 0.4],
  part: {
    contactPoints: feet(corners(1.1, 2.9, -0.05)),
    form: formDef('pallet', {
      envelope: { min: [-1.2, -3, -0.2], max: [1.2, 3, 0.2] },
      solids: [slab([0, 0, 0], [2.4, 6, 0.4])],
      sockets: corners(1, 2, -0.2).map((at, i) => ({ id: `keel-${i}`, at, out: [0, 0, -1] as At, cls: 'keel', size: 1 })),
    }),
  },
};

/** So heavy that it does not feel what falls past it. */
const BLOCK: BoxKind = { mass: 1e6, size: [3, 3, 3] };
/** The same with a door in its side. */
const VAN: BoxKind = {
  ...BLOCK,
  part: {
    form: formDef('van', { envelope: { min: [-1.5, -1.5, -1.5], max: [1.5, 1.5, 1.5] }, joints: [slide('door', [0, 1, 0], [0, 1], [1.4, 0, 0])], solids: [slab([0, 0, 0], [0.2, 1, 2], 'door')] }),
    modules: [drive('door', 0.5, 0.2)],
  },
};

let s: Setup;
beforeAll(async () => {
  const defs = await loadLibrary();
  const jet = defs.parts['carrier-jet']!;
  // (One that obeys with nobody of a crew aboard.)
  const obeys = { type: 'command', crewCapacity: 0, sas: false, maxRateDegPerS: 0, seats: [], remote: true } as unknown as ModuleDef;
  s = yardSetup({ ...defs, parts: { ...defs.parts, 'carrier-jet': { ...jet, modules: [...jet.modules, obeys] } } }, { block: BLOCK, van: VAN, plank: { mass: 500, size: [0.4, 10, 0.4] }, ship: SHIP, jet: onLegs(15_750, [5, 7, 1.5]), jeep: onLegs(2200, [1.6, 3, 0.8]), gantry: GANTRY, room: room(12_000), vault: room(16_000), bed: BED, pallet: PALLET });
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

/** A server and a page that follows it, both told the same; they are held together at every control tick, and whenever the page was told something. */
class Pair {
  readonly page: Island;
  readonly told: string[] = [];
  /** How often the server said something of its own accord. */
  deeds = 0;
  private readonly pending: AppliedOp[] = [];
  constructor(
    readonly server: Island,
    readonly look: () => void = () => undefined,
  ) {
    server.recordOps = true;
    this.page = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
  }
  say(what: object, account?: string): InputReceipt {
    const told = input(this.server.tick, what as never, account);
    const answer = this.server.applyInput(told);
    // (The page hears of what was accepted.)
    if (answer.accepted) this.hear(told);
    for (const deed of answer.report?.deeds ?? []) this.hear(deed);
    this.look();
    return answer;
  }
  private hear(told: IslandInput): void {
    expect(this.page.applyInput(decodeIslandInput(encodeIslandInput(told)))).toMatchObject({ accepted: true });
  }
  step(): void {
    const { server, taken } = stepBoth(this.server, this.page, this.pending);
    for (const o of server.ops) this.told.push(o.body.op === 'outcome' ? o.body.outcomes.join() : o.body.op);
    for (const deed of server.deeds ?? []) this.hear(deed);
    this.deeds += server.deeds?.length ?? 0;
    this.look();
    if (this.server.tick % CONTROL_TICKS !== 0 && taken.length === 0) return;
    expect(replicaAgrees(this.server, this.page), `+${this.server.tick - TICK0}`).toBeNull();
  }
  run(seconds: number): void {
    for (let i = 0; i < Math.round(seconds * 120); i++) this.step();
  }
  joint = (craft: string, joint: string, to: number): InputReceipt => this.say({ kind: 'joint', key: partOf(craft), joint, to });
  latch = (craft: string, id: string, load: string | null): InputReceipt => this.say({ kind: 'latch', key: partOf(craft), latch: id, load: load === null ? null : partOf(load) });
}
const YES = { accepted: true };

/** A ship held in its dock, its deck 20 m up, with craft let down on its lift and asleep there. */
function docked(things: readonly (readonly [kind: string, id: string, x: number, y: number])[]): Island {
  const island = islandAt(s, 'earth');
  const ship = box(s, 'earth', 'ship', 'ship', 20);
  ship.hold = holdHere('fixed');
  ship.surface = 'landed';
  island.add(ship);
  for (const [kind, id, x, y] of things) island.add(onDeck(s, kind, id, ship, { x, y, z: (kind === 'jet' ? 1.5 : 0.8) + 0.22 }));
  settle(island, 6, things.map(([, id]) => id));
  return island;
}

function settle(island: Island, seconds: number, ids: readonly string[]): void {
  for (let i = 0; i < seconds * 120; i++) island.step();
  for (const id of ids) expect(island.member(id)?.vessel.hold?.kind, `${id} sleeps`).toBe('asleep');
}

/** Somebody who stands on the deck of the ship, in its axes. */
const stand = (pair: Pair, account: string, x: number, y: number): void => {
  const person: Person = {
    id: account, account, frame: { kind: 'part', craft: 'ship', part: 'box' }, mode: 'stand', p: { x, y, z: 0 }, v: v3.zero(), base: 0, seenTurn: 0, seenTilt: 0, pitch: 0, k: 0,
    timers: { coyote: 0, hurt: 0, water: 0, still: 0, tip: 0 }, q: null, up: v3.unitZ(), hold: null,
    body: { suit: null, helmet: false, lamp: false, boots: false, tool: null, pack: 0, o2: 0, hurt: 0, carries: null }, values: [],
  };
  expect(pair.say({ kind: 'enter', person: encodePerson(person) })).toMatchObject(YES);
};

/** They press the lever by the lift. */
const press = (pair: Pair, account: string): InputReceipt => {
  const { def } = controlProfiles(s.defs).get('body')!;
  return pair.say({ kind: 'act', station: 0, action: def.actions.findIndex((x) => x.id === 'use'), arg: { kind: 'use', key: partOf('ship'), verb: 'work', item: 'lever' } }, account);
};

/** So far down the floor of the lift, half a metre thick, meets the roof of a jeep that stands under it, m. */
const MET = 11 - 1.2 - 0.5;

describe('whoever stands on a part that moves', () => {
  it.each(['fleet-carrier', 'carrier-jet'])('of the %s is where that is drawn, and nobody works out the rest of it for them', async (id) => {
    const p = assembleVessel(await loadLibrary(), id).parts[0]!;
    // All that can move is half way to its other end, each at a time of its own.
    for (const [i, d] of drivesOf(p.def).entries()) {
      const [low, high] = d.hung.range ?? [0, 1];
      const from = driveAt(d, driveState(p, d), TICK0).q;
      sendDrive(d, driveState(p, d), high - from > from - low ? high : low, TICK0 - 30 * i);
    }
    const own = { p: p.pos, q: p.rot };
    const states = p.modules;
    for (const j of p.def.form!.joints) {
      const drawn = jointAt(p, own, j.id, channelsOf(p, TICK0 + 60));
      const asked = new Set<string>();
      p.modules = new Proxy(states, { get: (t, k, r) => (typeof k === 'string' && /^\d+$/.test(k) && asked.add(k), Reflect.get(t, k, r) as unknown) });
      const stands = partMotion(p, j.id, TICK0 + 60, 1);
      p.modules = states;
      expect([stands.p, stands.q], j.id).toEqual([drawn.p, drawn.q]);
      expect(asked.size, j.id).toBeLessThan(states.length / 2);
    }
  });

  it('of a ship is worked out for all who are on her together: a deck with six jets does not ask six times what a deck with one does', async () => {
    const defs = await loadLibrary();
    const sea = openSea(defs);
    const asked = [1, 6].map((jets) => {
      const island = underWay(sea, { ship: { x: 0, y: 0, heading: 1, speed: 7 } }, 'authoritative', 2);
      for (const { id, x, y, heading } of spotsOf(defs).slice(0, jets)) island.add(standing(sea, island, id, 'ship', x, y, heading));
      for (let i = 0; i < 120; i++) island.step();
      const hull = island.member('ship')!.vessel.parts[0]!;
      const states = hull.modules;
      let n = 0;
      hull.modules = new Proxy(states, { get: (t, k, r) => (typeof k === 'string' && t[Number(k)]?.type === 'drive' && n++, Reflect.get(t, k, r) as unknown) });
      for (let i = 0; i < 4; i++) island.step();
      hull.modules = states;
      return n;
    });
    expect(asked[1]).toBeLessThan(3 * asked[0]!);
  });
});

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
    for (const [id, x] of jets) island.add(Object.assign(onDeck(s, 'jet', id, ship, { x, y: 49, z: 19.5 + 1.5 + 0.1 }), { hold: holdHere('asleep'), surface: 'landed' }));
    settle(island, 1, jets.map(([id]) => id));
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

  it('that waits for a door nobody shuts leaves its island at rest, and takes who is on it along when somebody does', () => {
    const pair = new Pair(docked([['jet', 'one', 0, 0]]));
    const { server } = pair;
    const { hold } = server.member('one')!.vessel;
    const high = seen(server, 'ship', 'one').z;
    pair.joint('ship', 'door', 7.5);
    pair.run(16);
    pair.joint('ship', 'lift', 11);
    pair.run(1);
    expect(server.mustIntegrate()).toBe(false);
    expect(server.member('one')!.vessel.hold!.frame).toEqual(hold!.frame);
    const deeds = pair.deeds;
    pair.run(10);
    expect(pair.deeds, 'and it says nothing meanwhile').toBe(deeds);
    pair.joint('ship', 'door', 0);
    pair.run(31);
    expect(high - seen(server, 'ship', 'one').z).toBeCloseTo(11, 6);
    expect(server.member('one')!.vessel.hold?.kind).toBe('asleep');
  });

  it('that something stands under stops over it, leaves its island at rest, and goes on when that is gone', () => {
    const pair = new Pair(docked([['jet', 'one', 0, 0]]));
    const { server } = pair;
    const high = seen(server, 'ship', 'one').z;
    const jeep = onDeck(s, 'jeep', 'jeep', holderOf(server, 'ship'), { x: 0, y: 0, z: -11 + 0.8 });
    jeep.hold = holdHere('fixed');
    jeep.surface = 'landed';
    pair.say({ kind: 'add', vessel: encodeVessel(jeep, { defsHash: hashLibrary(s.defs) }), bornTick: server.tick, admittedFromHead: null });
    pair.joint('ship', 'lift', 11);
    pair.run(20);
    const down = (): number => high - seen(server, 'ship', 'one').z;
    expect(down()).toBeGreaterThan(MET - 0.5);
    expect(down()).toBeLessThan(MET);
    expect(driveOf(server, 'ship', 'lift').blocked).toBe(true);
    expect(server.mustIntegrate()).toBe(false);
    const { deeds } = pair;
    pair.run(10);
    expect(pair.deeds, 'and it says nothing meanwhile').toBe(deeds);
    pair.say({ kind: 'remove', vesselId: 'jeep' });
    pair.run(12);
    expect(down()).toBeCloseTo(11, 6);
    expect(server.member('one')!.vessel.hold?.kind).toBe('asleep');
  });

  it('that waited does not set out with more on it than it moves', () => {
    const pair = new Pair(docked([['jet', 'one', -5, -3.5], ['jet', 'two', 0, 4], ['jet', 'three', 5, -3.5]]));
    const { server } = pair;
    pair.joint('ship', 'door', 7.5);
    pair.run(16);
    expect(pair.joint('ship', 'lift', 11)).toMatchObject(YES);
    pair.say({ kind: 'add', vessel: encodeVessel(onDeck(s, 'jeep', 'jeep', holderOf(server, 'ship'), { x: 0, y: -4, z: 0.8 + 0.22 }), { defsHash: hashLibrary(s.defs) }), bornTick: server.tick, admittedFromHead: null });
    pair.run(6);
    const high = seen(server, 'ship', 'one').z;
    pair.joint('ship', 'door', 0);
    pair.run(20);
    expect(seen(server, 'ship', 'one').z).toBeCloseTo(high, 6);
    pair.say({ kind: 'remove', vesselId: 'jeep' });
    pair.run(18);
    expect(high - seen(server, 'ship', 'one').z).toBeCloseTo(11, 6);
  });

  it('meets nobody while the clock of its island runs a hundred times as fast', () => {
    const server = docked([]);
    const jeep = onDeck(s, 'jeep', 'jeep', holderOf(server, 'ship'), { x: 0, y: 0, z: -11 + 0.8 });
    jeep.hold = holdHere('fixed');
    jeep.surface = 'landed';
    server.add(jeep);
    server.step();
    server.canonicalCut = true;
    server.applyInput(input(server.tick, { kind: 'rate', rate: 100 } as never));
    server.applyInput(input(server.tick, { kind: 'joint', key: partOf('ship'), joint: 'lift', to: 11 } as never));
    const end = server.tick + 60 * 120;
    let landings = 0;
    for (; server.tick < end; landings++) {
      const { tick } = server;
      server.advanceTo(end + 400);
      if (server.tick === tick) server.step();
    }
    const lift = driveOf(server, 'ship', 'lift');
    expect(lift.blocked).toBe(true);
    expect(lift.to).toBeLessThan(MET);
    // (And when it stands the island makes long strides again.)
    expect(landings).toBeLessThan(450);
  });

  it('refuses three jets and a jeep, and says what it takes', () => {
    const three = [['jet', 'one', -5, -3.5], ['jet', 'two', 0, 4], ['jet', 'three', 5, -3.5]] as const;
    expect(new Pair(docked(three)).joint('ship', 'lift', 11)).toMatchObject(YES);
    expect(new Pair(docked([...three, ['jeep', 'jeep', 0, -4]])).joint('ship', 'lift', 11)).toMatchObject({ accepted: false, reason: expect.stringMatching(/^Too heavy: 49\.5 t on it, and it moves 47\.\d t here$/) as string });
  });

  it('goes at a lever, and tells whoever pulled it why it does not', () => {
    const three = [['jet', 'one', -5, -3.5], ['jet', 'two', 0, 4], ['jet', 'three', 5, -3.5]] as const;
    for (const [things, outcome] of [[three, { ok: true }], [[...three, ['jeep', 'jeep', 0, -4]] as const, { ok: false, reason: expect.stringMatching(/^Too heavy: 49\.5 t on it/) as string }]] as const) {
      const pair = new Pair(docked(things));
      stand(pair, 'ann', 0, -13);
      expect(press(pair, 'ann').outcome).toMatchObject(outcome);
      pair.run(2);
      expect(driveOf(pair.server, 'ship', 'lift').to).toBe(outcome.ok ? 11 : 0);
    }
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
  it('that is shut and metres away does nothing to what falls past it', () => {
    const past = (kind: string): Vessel => {
      const island = islandAt(s, 'earth');
      const on = box(s, 'earth', kind, 'other', 6000);
      const plank = box(s, 'earth', 'plank', 'plank', 0, on);
      plank.r = v3.add(on.r, quat.rotate(on.q, { x: 5, y: 0, z: 1 }));
      island.add(on);
      island.add(plank);
      for (let i = 0; i < 60; i++) island.step();
      return island.member('plank')!.vessel;
    };
    const [door, none] = [past('van'), past('block')];
    for (const x of ['r', 'v', 'w', 'q'] as const) expect(door[x], x).toEqual(none[x]);
  });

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

  it('stays down while the aircraft stands on it', () => {
    const field = countrySetup(s.defs, 'earth');
    const island = islandAt(field, 'earth');
    const v = parked(field, 'earth', 'carrier-jet', {}, 'jet');
    island.add(v, { pilot: PILOT, attended: true });
    for (let i = 0; i < 20 * 120 && v.hold === null; i++) island.step();
    expect(v.hold?.kind).toBe('asleep');
    const hull = v.parts.find((p) => driveFor(p, 'nose.fold') !== null)!;
    const d = driveFor(hull, 'nose.fold')!;
    const action = island.seatOf(PILOT)!.profile!.actions.findIndex((a) => a.id === 'gear');
    const { outcome } = island.applyInput(input(island.tick, { kind: 'act', station: 1, action, arg: { kind: 'none' } } as never));
    expect(outcome).toMatchObject({ ok: false, reason: 'The gear moves only in the air' });
    for (let i = 0; i < 6 * 120; i++) island.step();
    expect(driveAt(d, driveState(hull, d), island.tick).q).toBe(1);
    expect(v.hold?.kind).toBe('asleep');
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

  /** A room on the hook of a gantry, which has it `up` metres to go. */
  const hung = (): { island: Island; hook: number } => {
    const island = standing([['gantry', 'gantry', 7.15], ['room', 'room', KEEL]]);
    const hook = 7.15 - 0.6 - 2 * KEEL;
    for (const what of [{ kind: 'joint', key: partOf('gantry'), joint: 'hoist', to: hook }, { kind: 'latch', key: partOf('gantry'), latch: 'hook', load: partOf('room') }]) {
      expect(island.applyInput(input(island.tick, what as never))).toMatchObject(YES);
      for (let i = 0; i < 14 * 120; i++) if (what.kind === 'joint') island.step();
    }
    return { island, hook };
  };
  const lift = (island: Island, to: number): void => void expect(island.applyInput(input(island.tick, { kind: 'joint', key: partOf('gantry'), joint: 'hoist', to } as never))).toMatchObject(YES);
  /** Its hook opens: the room falls to the ground, and the hoist goes up without it. */
  const letsGo = (island: Island): void => {
    expect(island.applyInput(input(island.tick, { kind: 'latch', key: partOf('gantry'), latch: 'hook', load: null } as never))).toMatchObject(YES);
    expect(island.members).toHaveLength(2);
    lift(island, 0);
    settle(island, 10, ['room']);
    expect(heightOf(island, 'room')).toBeCloseTo(KEEL, 1);
  };

  it.each([['in one stride', null], ['at a hundred times the pace', 100]] as const)('that is lifted while nobody looks, %s, hangs from the hook and is let go of', (_, rate) => {
    const { island, hook } = hung();
    const before = seen(island, 'gantry', 'room').z;
    if (rate !== null) {
      island.canonicalCut = true;
      island.applyInput(input(island.tick, { kind: 'rate', rate } as never));
    }
    lift(island, hook - 3);
    const end = island.tick + 20 * 120;
    let strides = 0;
    for (; island.tick < end; strides++) {
      const { tick } = island;
      island.advanceTo(end + 400);
      if (island.tick === tick) island.step();
    }
    expect(strides).toBeLessThan(20);
    expect(seen(island, 'gantry', 'room').z - before).toBeCloseTo(3, 6);
    letsGo(island);
  });

  it('that is put away while it is lifted hangs from the hook when it is fetched, and is let go of', () => {
    const { island, hook } = hung();
    const before = seen(island, 'gantry', 'room').z;
    lift(island, hook - 3);
    for (let i = 0; i < 3 * 120; i++) island.step();
    const away = parkedOf(holderOf(island, 'room'), { defs: s.defs, body: MOON, tick: island.tick, born: island.tick, batch: 0 })!;
    const later = createIsland(s.deps, { id: 'later', tick: island.tick + 3600 * 120, bodyId: MOON, mode: 'authoritative' });
    later.add(vesselOf(JSON.parse(JSON.stringify(away)) as typeof away, s.defs).vessel);
    for (let i = 0; i < 120; i++) later.step();
    expect(seen(later, 'gantry', 'room').z - before).toBeCloseTo(3, 6);
    letsGo(later);
  });

  it('that was launched on the hook goes down with it, and is let go of', () => {
    const { defs } = s;
    const launch = composeLaunch(defs.vehicles['heavy-lander']!, [{ bay: 'hoist', vehicle: 'module-hab' }], defs);
    if (typeof launch === 'string') throw new Error(launch);
    const v = buildLaunch(defs, launch, { ids: seededCraftIds(), craftId: 'lander' });
    // (Its own up is along y.)
    const on = box(s, MOON, 'gantry', 'x', 12);
    Object.assign(v, { r: on.r, v: on.v, w: v3.zero(), q: quat.mul(on.q, quat.fromAxisAngle(v3.unitX(), 90 * DEG)), hold: holdHere('fixed'), surface: 'landed' });
    const island = islandAt(s, MOON);
    island.add(v);
    island.step();
    const key = nameOfPart(v, v.parts.findIndex((p) => driveFor(p, 'hoist') !== null));
    const room = v.crafts[1]!.craftId;
    const height = (): number => v.parts.find((p) => p.craft === 1)!.pos.y;
    const from = height();
    expect(island.applyInput(input(island.tick, { kind: 'joint', key, joint: 'hoist', to: 2 } as never))).toMatchObject(YES);
    for (let i = 0; i < 10 * 120; i++) island.step();
    expect(from - height()).toBeCloseTo(2, 6);
    expect(island.applyInput(input(island.tick, { kind: 'latch', key, latch: 'hook', load: null } as never))).toMatchObject(YES);
    expect(island.member(room)?.vessel.parts.length).toBeGreaterThan(0);
  });

  it('is shown to others where it came to rest', () => {
    const { island, hook } = hung();
    const v = holderOf(island, 'room');
    const told = new Structures(s.defs, () => v);
    const shown = (): Vec3 => {
      const at = (JSON.parse(told.of(v.id)!.text) as { place: { p: Vec3 }[] }).place[0]!.p;
      return Array.isArray(at) ? v3.fromTuple(at as never) : at;
    };
    const first = shown();
    expect(v3.dist(first, boxOf(island, 'room').pos)).toBeLessThan(1e-6);
    lift(island, hook - 3);
    const all = new Set<number>();
    for (let i = 0; i < 14 * 120; i++) {
      island.step();
      all.add(told.of(v.id)!.revision);
    }
    expect(v3.dist(first, shown())).toBeCloseTo(3, 6);
    expect(v3.dist(shown(), boxOf(island, 'room').pos)).toBeLessThan(1e-6);
    expect(all.size, 'told as it sets out and as it arrives').toBe(2);
  });

  it('that somebody sleeps on takes them along, and counts with them', () => {
    const island = standing([['bed', 'bed', 0.5]]);
    const order = (what: object): InputReceipt => island.applyInput(input(island.tick, what as never));
    order({ kind: 'joint', key: partOf('bed'), joint: 'deck', to: 0.4 });
    for (let i = 0; i < 6 * 120; i++) island.step();
    const pallet = box(s, MOON, 'pallet', 'pallet', BED_TOP + 0.4 + 0.2 + 0.005, holderOf(island, 'bed'));
    pallet.hold = holdHere('asleep');
    pallet.surface = 'landed';
    island.add(pallet);
    island.step();
    for (const id of TIES) expect(order({ kind: 'latch', key: partOf('bed'), latch: id, load: partOf('pallet') })).toMatchObject(YES);
    island.add(onDeck(s, 'jeep', 'jeep', holderOf(island, 'bed'), { x: 0, y: 0, z: BED_TOP + 0.4 + 0.4 + 0.8 + 0.22 }));
    settle(island, 10, ['jeep']);
    const pair = new Pair(island);
    const { server } = pair;
    const over = seen(server, 'pallet', 'jeep');
    for (const to of [0, 0.4]) {
      const from = seen(server, 'bed', 'jeep');
      expect(pair.joint('bed', 'deck', to)).toMatchObject(YES);
      for (let i = 0; i < 7 * 120; i++) {
        pair.step();
        expect(server.member('jeep')!.vessel.hold?.kind, `+${i}`).toBe('asleep');
      }
      expect(v3.dist(from, seen(server, 'bed', 'jeep'))).toBeCloseTo(0.4, 6);
      expect(v3.dist(seen(server, 'pallet', 'jeep'), over)).toBeLessThan(1e-6);
    }
    // (A deck that moves two tonnes and a half here moves the pallet, and not the jeep on it as well.)
    const weak = driveFor(boxOf(server, 'bed'), 'deck')!;
    const { load } = weak.def;
    weak.def.load = 2500 * 1.62;
    expect(pair.joint('bed', 'deck', 0)).toMatchObject({ accepted: false, reason: expect.stringMatching(/^Too heavy: 3\.0 t on it/) as string });
    weak.def.load = load!;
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

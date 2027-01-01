/** A driver's late input: the car goes as if it had come in time, or as if nothing could be done about it, and nothing between. */
import { beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { DefLibrary, PartDef } from '@/core/contracts/defs';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { ModuleDef } from '@/core/contracts/modules';
import { stepsOf } from '@/core/controls/bind';
import { controlProfiles } from '@/sim/control/stations';
import { kindOf } from '@/sim/modules';
import { type AdvanceReport, decodeIsland, type InputReceipt, type Island, type IslandInput } from '@/sim/island';
import { box, type BoxKind, DECK, DECK_TOP, floatingHull, hullOf, seenFrom, yardSetup } from '../docking/stacks';
import { form } from '../support/scene';
import { Driver, onDeck } from '../sim-modules/roads';
import { input, loadLibrary, PILOT, type Setup } from './helpers';

let lib: DefLibrary;
beforeAll(async () => {
  lib = await loadLibrary();
});

/** A hull with a deck to drive on. */
const decked = (mass: number): BoxKind => {
  const [x, y, z] = DECK;
  return { ...hullOf(mass), part: { form: form({ solids: [{ kind: 'box', at: [0, 0, DECK_TOP - z / 2], size: [x, y, z], surface: 'deck-nonskid' }] }) } };
};
const ship = (mass = 1e8): Setup => yardSetup(lib, { hull: decked(mass) });

interface Word {
  /** Ticks into the drive. */
  at: number;
  steer: number;
  drive: number;
}

/** A car that drives about a ship under way; what is said at the wheel comes `late` by so many ticks. */
class Drive {
  readonly island: Island;
  readonly driver: Driver;
  private readonly from: number;
  readonly receipts: InputReceipt[] = [];
  private seq = 1e6;
  constructor(
    s: Setup,
    private readonly words: readonly Word[],
    private readonly late: number,
    private readonly meanwhile?: (island: Island, ticks: number) => void,
  ) {
    this.island = floatingHull(s, 3);
    const hull = this.island.member('hull')!.vessel;
    // (She makes way and turns while she does.)
    hull.v = v3.add(hull.v, quat.rotate(hull.q, { x: 0, y: 8, z: 0 }));
    hull.w = v3.add(hull.w, { x: 0, y: 0, z: 0.02 });
    this.island.add(onDeck(s, hull, DECK_TOP, 'jeep', 0, -60));
    this.driver = new Driver(s, this.island);
    for (let i = 0; i < 60; i++) this.island.step();
    this.driver.sit().hands({ drive: 0.6 });
    for (let i = 0; i < 240; i++) this.island.step();
    this.from = this.island.tick;
  }
  run(ticks: number): this {
    for (let i = 0; i < ticks; i++) {
      for (const w of this.words) if (w.at + this.late === i) this.say(w, this.from + w.at);
      this.meanwhile?.(this.island, i);
      this.island.step();
    }
    return this;
  }
  private say({ steer, drive }: Word, tick: number): void {
    const { number, def } = controlProfiles(lib).get('road')!;
    const of: Record<string, number> = { steer, drive };
    this.receipts.push(this.island.applyInput({ ...input(tick, { kind: 'controls', station: 1, controls: { profile: number, values: def.channels.map((c) => (c.by === undefined ? stepsOf(c, of[c.id] ?? 0) : 0)) } }, PILOT), seq: this.seq++ }));
  }
  get place(): Vec3 {
    return seenFrom(this.island, 'hull', 'car');
  }
}

const WORDS: Word[] = [
  { at: 21, steer: 0.4, drive: 0.8 },
  { at: 50, steer: -0.5, drive: 0.5 },
  { at: 54, steer: -0.7, drive: 0.2 },
  { at: 99, steer: 0, drive: -0.6 },
];

describe('what a driver did comes late over the net', () => {
  it.each([1, 8, 29, 60])('%d ticks late it counts from when it was done: the ship and the car are where they would be, to the bit', (late) => {
    const inTime = new Drive(ship(), WORDS, 0).run(180);
    const d = new Drive(ship(), WORDS, late).run(180);
    expect(d.receipts.every((r, k) => r.accepted && r.appliedTick === inTime.receipts[k]!.appliedTick)).toBe(true);
    expect(d.place).toEqual(inTime.place);
    expect(d.island.hash()).toBe(inTime.island.hash());
  });

  it('a car that had gone to sleep on the deck sets off when its driver did, and the pages are told that it woke', () => {
    const [inTime, d] = [0, 8].map((late) => {
      const s = ship();
      const island = floatingHull(s, 3);
      island.recordOps = true;
      island.add(onDeck(s, island.member('hull')!.vessel, DECK_TOP, 'jeep', 0, -60));
      const driver = new Driver(s, island);
      driver.sit();
      for (let i = 0; i < 15 * 120; i++) island.step();
      expect(driver.vessel.hold?.kind).toBe('asleep');
      const at = island.tick;
      for (let i = 0; i < late; i++) island.step();
      const { number, def } = controlProfiles(lib).get('road')!;
      const said = island.applyInput({ ...input(at, { kind: 'controls', station: 1, controls: { profile: number, values: def.channels.map((c) => (c.id === 'drive' ? stepsOf(c, 1) : 0)) } }, PILOT), seq: 9e6 });
      expect(said).toEqual({ appliedTick: at, accepted: true });
      const told: string[] = [];
      for (let i = late; i < 120; i++) for (const { body } of island.step().ops) told.push(body.op);
      return { island, told };
    }) as [{ island: Island; told: string[] }, { island: Island; told: string[] }];
    expect(d.island.hash()).toBe(inTime.island.hash());
    expect(v3.len(d.island.member('car')!.vessel.v)).toBeGreaterThan(0);
    expect(d.told).toContain('outcome');
  });

  it('later than half a second it counts from when it comes', () => {
    const d = new Drive(ship(), WORDS, 61).run(180);
    expect(d.receipts.map((r, k) => r.appliedTick - WORDS[k]!.at - d.receipts[0]!.appliedTick + WORDS[0]!.at)).toEqual([0, 0, 0, 0]);
    const inTime = new Drive(ship(), WORDS, 0).run(180);
    expect(v3.dist(d.place, inTime.place)).toBeGreaterThan(0.1);
  });

  it('a ship that feels the car keeps what it did to her: it counts from when it comes', () => {
    const d = new Drive(ship(1e6), WORDS, 8).run(180);
    for (const [k, r] of d.receipts.entries()) expect(r).toEqual({ appliedTick: d.receipts[0]!.appliedTick + WORDS[k]!.at - WORDS[0]!.at, accepted: true });
    const back = d.receipts[0]!.appliedTick;
    expect(back).toBe(new Drive(ship(1e6), WORDS, 0).run(30).receipts[0]!.appliedTick + 8);
  });

  it('something came down on the car in between, and both keep what happened', () => {
    const s = ship();
    const on = (island: Island, i: number): void => {
      if (i !== 20) return;
      const load = box(s, 'earth', 'container', 'load', 0, island.member('car')!.vessel);
      load.r = v3.add(load.r, quat.rotate(island.member('car')!.vessel.q, { x: 0, y: 0, z: 3.3 }));
      island.add(load);
    };
    const late = new Drive(s, [{ at: 50, steer: 0.5, drive: 0.5 }], 8, on);
    const twin = new Drive(s, [{ at: 58, steer: 0.5, drive: 0.5 }], 0, on);
    late.run(59);
    twin.run(59);
    expect(late.receipts[0]!.appliedTick).toBe(twin.receipts[0]!.appliedTick);
    expect(late.place).toEqual(twin.place);
  });
});

describe('what came late would have run the car into something', () => {
  /** How far before the middle of the car its nose ends, and the rack it carries there, m. */
  const NOSE = 2;
  const LATE = 56;
  interface Yard {
    /** What the car bears without breaking, m/s; absent: what a jeep does. */
    car?: number;
    /** A rack before the nose that breaks at the least touch. */
    rack?: boolean;
    /** What the screen across the deck bears, m/s. */
    screen: number;
  }

  /** A jeep at speed on a ship with a screen across her deck, `wall` along it; null: none. The driver brakes, and did not: that word comes late, in time, or as said now. */
  function run({ car, rack = false, screen }: Yard, wall: number | null, word: 'late' | 'inTime' | 'now', ticks = LATE) {
    const size: BoxKind['size'] = [30, 4, 10];
    const jeep = lib.parts['jeep']!;
    const kinds: Record<string, BoxKind> = {
      hull: decked(1e8),
      screen: { mass: 1000, size, part: { crashTolerance: screen, joint: { maxAccelG: 1e9 } as PartDef['joint'] } },
      rack: { mass: 5, size: [1, 0.2, 0.2], part: { crashTolerance: 0.1, joint: { maxAccelG: 1e9 } as PartDef['joint'] } },
    };
    const base: DefLibrary = { ...lib, parts: { ...lib.parts, jeep: { ...jeep, ...(car !== undefined && { crashTolerance: car }) } } };
    const s = yardSetup(base, kinds);
    const on = (vehicle: string, part: string, position: BoxKind['size']): void => {
      const v = s.defs.vehicles[vehicle]!;
      (s.defs.vehicles as Record<string, unknown>)[vehicle] = { ...v, parts: [...v.parts, { id: part, def: part, parent: v.parts[0]!.id, position, stageGroup: v.parts[0]!.stageGroup }] };
    };
    if (wall !== null) on('hull', 'screen', [0, wall + size[1] / 2, DECK_TOP + size[2] / 2]);
    if (rack) on('jeep', 'rack', [0, NOSE + 0.4, 0.9]);
    const island = floatingHull(s, 3);
    island.recordOps = true;
    const hull = island.member('hull')!.vessel;
    const it = onDeck(s, hull, DECK_TOP, 'jeep', 0, -60);
    it.v = v3.add(it.v, quat.rotate(hull.q, { x: 0, y: 25, z: 0 }));
    island.add(it);
    new Driver(s, island).sit().hands({ drive: 0 });
    for (let i = 0; i < 40; i++) island.step();
    const { number, def } = controlProfiles(lib).get('road')!;
    const at = island.tick;
    const say = (tick: number, drive: number, seq: number): InputReceipt =>
      island.applyInput({ ...input(tick, { kind: 'controls', station: 1, controls: { profile: number, values: def.channels.map((c) => (c.id === 'drive' ? stepsOf(c, drive) : 0)) } }, PILOT), seq });
    say(at, -1, 1e6);
    if (word === 'inTime') say(at, 1, 1e6 + 1);
    const events: string[] = [];
    let broken = 0;
    for (let i = 0; i < ticks; i++) {
      const report = island.step();
      for (const e of report.events) events.push(e.type);
      broken += report.broken?.length ?? 0;
    }
    const receipt = word === 'inTime' ? null : say(word === 'late' ? at : island.tick, 1, 1e6 + 1);
    const parts = (id: string): number => island.member(id)?.vessel.parts.length ?? 0;
    return { island, events, broken, receipt, at, parts };
  }

  it.each<[string, Yard, { car: number; hull: number }, { car: number; hull: number }]>([
    ['it would have been wrecked', { screen: 1e6 }, { car: 1, hull: 2 }, { car: 0, hull: 2 }],
    ['it would have lost what it carries before its nose', { car: 1e6, rack: true, screen: 1e6 }, { car: 2, hull: 2 }, { car: 1, hull: 2 }],
    ['it would have broken the screen', { car: 1e6, screen: 1e-5 }, { car: 1, hull: 2 }, { car: 1, hull: 1 }],
  ])('%s: nothing of that has happened, and the word counts from when it comes', (_, yard, whole, struck) => {
    const [slow, fast] = (['now', 'late'] as const).map((w) => seenFrom(run(yard, null, w).island, 'hull', 'car').y) as [number, number];
    expect(fast - slow).toBeGreaterThan(0.5);
    const wall = (slow + fast) / 2 + NOSE + (yard.rack ? 0.5 : 0);

    const inTime = run(yard, wall, 'inTime');
    expect({ car: inTime.parts('car'), hull: inTime.parts('hull') }).toEqual(struck);

    const [now, late] = [run(yard, wall, 'now'), run(yard, wall, 'late')];
    expect(late.events).toEqual([]);
    expect(late.receipt).toEqual({ appliedTick: late.at + LATE, accepted: true });
    expect({ car: late.parts('car'), hull: late.parts('hull') }).toEqual(whole);
    expect(late.island.seatOf(PILOT)?.vesselId).toBe('car');
    expect(Buffer.compare(late.island.encode(), now.island.encode())).toBe(0);
    for (let i = 0; i < 120; i++) expect(late.island.step()).toEqual(now.island.step());
    expect(late.island.hash()).toBe(now.island.hash());
  });

  it.each([8, LATE])('the car would have come to numbers no car can have: nothing of that has happened, and the word, %d ticks late, counts from when it comes', (ticks) => {
    const yard: Yard = { screen: 1e6 };
    const wheels = kindOf('wheels');
    const { update } = wheels;
    // (With the throttle open what is left in the tank is no number, and so neither is the mass of the car.)
    vi.spyOn(wheels, 'update').mockImplementation(function (this: unknown, c, def, state) {
      if (c.input('throttle') > 0) c.vessel.parts[0]!.resources[0] = NaN;
      return update!.call(this, c, def, state);
    });
    onTestFinished(() => void vi.restoreAllMocks());
    expect(run(yard, null, 'inTime', ticks).broken).toBeGreaterThan(0);
    const [now, late] = [run(yard, null, 'now', ticks), run(yard, null, 'late', ticks)];
    expect(late.broken).toBe(0);
    expect(late.receipt).toEqual({ appliedTick: late.at + ticks, accepted: true });
    expect(Buffer.compare(late.island.encode(), now.island.encode())).toBe(0);
  });
});

describe('joints of the ship that carries the car move', () => {
  /** Her deck from rail to rail is a lift that goes up, and a wall on it slides along the way of the car and stops for whoever stands there. */
  const moving = (): Setup => {
    const [x, y, z] = DECK;
    const plate = 0.1;
    const slide = (id: string, axis: BoxKind['size'], to: number) => ({ id, type: 'slide' as const, parent: '', at: [0, 0, 0] as BoxKind['size'], axis, range: [0, to] as [number, number], channel: id });
    const drive = (joint: string, rate: number, more: object = {}): ModuleDef => ({ type: 'drive', id: joint, joint, rate, soft: 0.5, ...more }) as ModuleDef;
    const low: BoxKind['size'] = [x, y, z - 2 * plate];
    return yardSetup(lib, {
      hull: {
        ...hullOf(1e8),
        part: {
          collision: [{ kind: 'box', centre: [0, 0, DECK_TOP - 2 * plate - low[2] / 2], size: low }],
          form: form({
            joints: [slide('lift', [0, 0, 1], 3), slide('wall', [0, -1, 0], 60)],
            solids: [
              { kind: 'box', at: [0, 0, DECK_TOP - 2 * plate - low[2] / 2], size: low, surface: 'deck-nonskid' },
              { kind: 'box', at: [0, 0, DECK_TOP - plate / 2], size: [x - 2, y - 20, plate], surface: 'deck-nonskid', on: 'lift' },
              { kind: 'box', at: [0, 0, DECK_TOP + 2], size: [8, 0.5, 3], surface: 'deck-nonskid', on: 'wall' },
            ],
            rest: { lift: 0, wall: 0 },
          }),
          modules: [drive('lift', 1), drive('wall', 6, { stop: 'person' })],
        },
      },
    });
  };
  const send = (island: Island, joint: string, to: number): void =>
    void expect(island.applyInput(input(island.tick, { kind: 'joint', key: { craft: 'hull', part: 'box' }, joint, to }))).toMatchObject({ accepted: true });

  it('a word from before the lift set out counts from when it comes; one from under way counts from when it was meant', () => {
    const up = (island: Island, i: number): void => {
      if (i === 30) send(island, 'lift', 3);
    };
    const run = (words: Word[], late: number): Drive => new Drive(moving(), words, late, up).run(120);
    const before: Word = { at: 25, steer: 0.4, drive: 0.8 };
    const [late, now] = [run([before], 8), run([{ ...before, at: 33 }], 0)];
    expect(late.receipts[0]!.appliedTick).toBe(now.receipts[0]!.appliedTick);
    expect(late.island.hash()).toBe(now.island.hash());

    const during: Word = { at: 60, steer: 0.4, drive: 0.8 };
    const [back, inTime] = [run([during], 8), run([during], 0)];
    expect(back.receipts[0]!.appliedTick).toBe(inTime.receipts[0]!.appliedTick);
    expect(back.place.z).toBeGreaterThan(DECK_TOP + 0.5);
    expect(back.island.hash()).toBe(inTime.island.hash());
  });

  it('the ship stops her wall before the car while its driver is on a slow line: a replay of it all ends in the same place', () => {
    const s = moving();
    const island = floatingHull(s, 3);
    island.add(onDeck(s, island.member('hull')!.vessel, DECK_TOP, 'jeep', 0, -40));
    const driver = new Driver(s, island);
    for (let i = 0; i < 60; i++) island.step();
    driver.sit();
    island.letPastGo();
    const bytes = island.encode();
    const copy = decodeIsland(s.deps, bytes);
    copy.replays = true;

    const { number, def } = controlProfiles(lib).get('road')!;
    const journal: { at: number; input: IslandInput }[] = [];
    const give = (i: IslandInput): InputReceipt => {
      journal.push({ at: island.tick, input: i });
      return island.applyInput(i);
    };
    give({ ...input(island.tick, { kind: 'joint', key: { craft: 'hull', part: 'box' }, joint: 'wall', to: 60 }), seq: 1 });
    let met = 0;
    let wentBack = 0;
    for (let i = 0; i < 1200; i++) {
      const { deeds = [] }: AdvanceReport = island.step();
      for (const d of deeds) journal.push({ at: island.tick, input: d });
      met += deeds.length;
      // (Words too far apart to hide each other: some of them are the first after the wall was stopped or went on, and from just then.)
      if (i < 10 || i % 5 !== 0) continue;
      const late = 1 + (i % 3);
      const tick = island.tick - late;
      const said = give({ ...input(tick, { kind: 'controls', station: 1, controls: { profile: number, values: def.channels.map((c) => (c.by === undefined ? stepsOf(c, c.id === 'drive' ? 0.3 * Math.sin(i / 9) : c.id === 'steer' ? 0.2 * Math.sin(i / 5) : 0) : 0)) } }, PILOT), seq: 1000 + i });
      if (said.appliedTick === tick) wentBack++;
    }
    expect(met).toBeGreaterThan(0);
    expect(wentBack).toBeGreaterThan(100);

    for (const row of journal) {
      while (copy.tick < row.at) copy.step();
      copy.applyInput(row.input);
    }
    while (copy.tick < island.tick) copy.step();
    expect(copy.hash()).toBe(island.hash());
  });
});

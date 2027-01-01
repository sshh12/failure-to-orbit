/** A driver's late input: the car goes as if it had come in time, or as if nothing could be done about it, and nothing between. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { stepsOf } from '@/core/controls/bind';
import { controlProfiles } from '@/sim/control/stations';
import type { InputReceipt, Island } from '@/sim/island';
import { box, DECK, DECK_TOP, floatingHull, hullOf, seenFrom, yardSetup } from '../docking/stacks';
import { form } from '../support/scene';
import { Driver, onDeck } from '../sim-modules/roads';
import { input, loadLibrary, PILOT, type Setup } from './helpers';

let lib: DefLibrary;
beforeAll(async () => {
  lib = await loadLibrary();
});

const ship = (mass = 1e8): Setup => {
  const [x, y, z] = DECK;
  return yardSetup(lib, { hull: { ...hullOf(mass), part: { form: form({ solids: [{ kind: 'box', at: [0, 0, DECK_TOP - z / 2], size: [x, y, z], surface: 'deck-nonskid' }] }) } } });
};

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

/**
 * Stations: what a hand at one asks, what the machine gets, who may press what, and how a hand takes over from the assist and from a
 * plan and gives back. A ship in orbit with several seats, on the island a server runs.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { ActionArg } from '@/core/contracts/control';
import type { DefLibrary } from '@/core/contracts/defs';
import type { PartKey } from '@/core/contracts/ids';
import type { JointDrive } from '@/core/contracts/settlement';
import { v3, type Vec3 } from '@/core/math/vec3';
import { quat } from '@/core/math/quat';
import { decodeIsland, decodeIslandInput, encodeIslandInput, INPUT_REPLICATION, type Island, type IslandInput } from '@/sim/island';
import { registerKinds } from '@/sim/modules';
import { blower, type BlowerDef, type BlowerState } from '../sim-modules/blower';
import { said, type Say } from '../../support/said';
import { tellStations } from '../../support/stations';
import { controls, islandAt, loadLibrary, orbiter, PILOT, setup, type Setup } from '../sim-island/helpers';

const MATE = 'pilot-b';
const GOAL = 'goal-1';
const SHIP = 'alpha';

registerKinds([blower]);

let s: Setup;
let seq = 0;
beforeAll(async () => {
  s = setup(await loadLibrary());
});

function ship(pilot: string | null = PILOT, of: Setup = s): Island {
  const { mu, radius } = of.defs.bodies['earth']!;
  const island = islandAt(of, 'earth');
  island.add(orbiter(of.defs, SHIP, 4, mu, radius + 400e3), { pilot, attended: pilot !== null });
  island.settle(SHIP);
  return island;
}
const give = (island: Island, i: Say, who = PILOT): ReturnType<Island['applyInput']> => island.applyInput(said({ ...i, tick: island.tick, accountId: who, seq: ++seq }));
const stick = (island: Island, c: Parameters<typeof controls>[0], who = PILOT): ReturnType<Island['applyInput']> => give(island, { kind: 'controls', vesselId: SHIP, controls: controls(c), sasHold: null }, who);
const run = (island: Island, seconds: number, each?: () => void): void => {
  for (let k = 0; k < seconds * 120; k++) {
    if (k % 4 === 0) each?.();
    island.step();
  }
};
const vessel = (island: Island): NonNullable<ReturnType<Island['member']>>['vessel'] => island.member(SHIP)!.vessel;
const nose = (island: Island): Vec3 => quat.rotate(vessel(island).q, { x: 0, y: 1, z: 0 });
const seatKey = (island: Island, who = PILOT): { key: PartKey; item: string } => ({ key: island.seatOf(who)!.part!, item: island.seatOf(who)!.item! });
/** Beside the pilot, in the next free seat of the ship. */
const board = (island: Island, who = MATE): void => expect(give(island, { kind: 'seat', vesselId: SHIP, aboard: true }, who).accepted).toBe(true);
const degrees = (a: Vec3, b: Vec3): number => (v3.angle(a, b) * 180) / Math.PI;

describe('several people in one ship', () => {
  it("a passenger's switch stays: a hundred samples of the pilot after it do not turn the lamps back, and both stations show them on", () => {
    const island = ship();
    board(island);
    const before = vessel(island).lightsOn;
    expect(give(island, { kind: 'command', vesselId: SHIP, command: { kind: 'lights' } }, MATE).outcome?.ok).toBe(true);
    for (let k = 0; k < 100; k++) {
      expect(stick(island, { pitch: k % 2 ? 0.2 : 0 }).accepted).toBe(true);
      island.step();
    }
    expect(vessel(island).lightsOn).toBe(!before);
    const lamps = (who: string): number => {
      const seat = island.seatOf(who)!;
      return seat.station!.controls.values[seat.profile!.channels.findIndex((c) => c.id === 'lights')]!;
    };
    expect([lamps(PILOT), lamps(MATE)]).toEqual([before ? 0 : 1, before ? 0 : 1]);
  });

  it('only who sits at the helm steers: the sticks of the next seat move nothing, and its switches of the whole ship are refused with a reason', () => {
    const island = ship();
    board(island);
    const alone = decodeIsland(s.deps, island.encode());
    run(island, 2, () => expect(stick(island, { pitch: 1, throttle: 1 }, MATE).accepted).toBe(true));
    run(alone, 2);
    expect(degrees(nose(island), nose(alone))).toBe(0);
    expect(vessel(island).throttle).toBe(0);
    expect(give(island, { kind: 'command', vesselId: SHIP, command: { kind: 'sas', on: true } }, MATE)).toMatchObject({ accepted: false, reason: 'Not at the helm' });
    // The helm is free: the next one who sits down at a place to fly from has it.
    give(island, { kind: 'seat', vesselId: SHIP, aboard: false });
    expect(island.seatOf(PILOT)).toBeNull();
    expect(island.member(SHIP)!.pilot).toBe(MATE);
    run(island, 4, () => stick(island, { pitch: 1 }, MATE));
    expect(degrees(nose(island), nose(alone))).toBeGreaterThan(1);
  });

  it("a seat is one person's, whether an account or a goal flies: a taken one is refused, and what is meant for the last seat moves nothing in the next", () => {
    const island = ship();
    const { key, item } = seatKey(island);
    expect(give(island, { kind: 'station', account: MATE, vesselId: SHIP, craftId: null, key, item, number: 1 }, MATE)).toMatchObject({ accepted: false, reason: 'Somebody sits there' });
    board(island);
    const other = seatKey(island, MATE);
    give(island, { kind: 'seat', vesselId: SHIP, aboard: false }, MATE);
    expect(give(island, { kind: 'station', account: PILOT, vesselId: SHIP, craftId: null, ...other, number: 2 }).accepted).toBe(true);
    expect(island.seatOf(PILOT)).toMatchObject({ part: other.key, item: other.item, number: 2 });
    // (`said` speaks for the first seat.)
    expect(stick(island, { throttle: 1 })).toMatchObject({ accepted: false });
    expect(island.seatOf(PILOT)!.controls.throttle).toBe(0);
  });
});

describe('a machine that listens to a lever', () => {
  const FAN: BlowerDef = { type: 'blower', id: 'fan', at: [0, 0, 0], push: 1, burn: 1e-9, lag: 0.05, resource: 'RCSProp', bind: { lever: { channel: 'throttle' } } };
  /** The library with the fan on every part people sit in. */
  const fanned = (defs: DefLibrary): DefLibrary => ({
    ...defs,
    parts: Object.fromEntries(Object.entries(defs.parts).map(([id, p]) => [id, p.resources?.some((r) => r.resource === 'RCSProp') && p.modules.some((m) => m.type === 'command') ? { ...p, modules: [...p.modules, FAN as never] } : p])),
  });
  const fan = (island: Island): number => {
    for (const p of vessel(island).parts) for (const m of p.modules as unknown as BlowerState[]) if (m.type === 'blower') return m.speed;
    throw new Error('no fan aboard');
  };

  it('goes by the lever of whoever is at the helm, whatever the next seat does with its own', () => {
    const island = ship(PILOT, setup(fanned(s.defs)));
    board(island);
    run(island, 2, () => {
      stick(island, { throttle: 0.25 });
      stick(island, { throttle: 1 }, MATE);
    });
    expect(fan(island)).toBeCloseTo(0.25, 3);
    run(island, 2, () => {
      stick(island, {});
      stick(island, { throttle: 1 }, MATE);
    });
    expect(fan(island)).toBe(0);
  });
});

describe('hands, assist and plan', () => {
  it('hands off holds the present heading: a turn let go of comes to rest and the nose stays where it is', () => {
    const island = ship();
    give(island, { kind: 'command', vesselId: SHIP, command: { kind: 'sas', on: true } });
    const start = nose(island);
    const driver = (): string => island.seatOf(PILOT)!.station!.drivers[1]!;
    run(island, 8, () => stick(island, { pitch: 1 }));
    expect(driver()).toBe('hand');
    const letGo = nose(island);
    expect(degrees(start, letGo)).toBeGreaterThan(2);
    run(island, 25, () => stick(island, {}));
    expect(driver()).toBe('assist');
    const held = nose(island);
    // (So heavy a ship swings past and is brought back.)
    expect(degrees(letGo, held)).toBeLessThan(1.5);
    run(island, 20, () => stick(island, {}));
    expect(degrees(held, nose(island))).toBeLessThan(0.15);
  });

  const EVERY = 0b1111;
  const byPlan = (island: Island, c: Parameters<typeof controls>[0]): boolean => {
    const meant = said({ kind: 'controls', vesselId: SHIP, controls: controls(c), sasHold: null, tick: island.tick, accountId: GOAL, seq: ++seq });
    return island.applyInput({ ...meant, station: 0 } as IslandInput).accepted;
  };

  it('a plan flies a ship nobody sits in, and has no say once it is let go', () => {
    const crewed = ship();
    const at = seatKey(crewed);
    const island = ship(null);
    expect(byPlan(island, { pitch: 1 })).toBe(false);
    expect(give(island, { kind: 'engage', ...at, goal: GOAL, groups: EVERY, confirm: false }, GOAL).accepted).toBe(true);
    const start = nose(island);
    run(island, 5, () => expect(byPlan(island, { pitch: 1 })).toBe(true));
    expect(degrees(start, nose(island))).toBeGreaterThan(1);
    give(island, { kind: 'engage', ...at, goal: null, groups: 0, confirm: false }, GOAL);
    expect(byPlan(island, { pitch: 1 })).toBe(false);
  });

  it('a hand takes its sticks from a plan by moving them, a touch does not; where the plan asks for it, the second push does it', () => {
    for (const confirm of [false, true]) {
      const island = ship();
      give(island, { kind: 'engage', ...seatKey(island), goal: GOAL, groups: EVERY, confirm }, GOAL);
      const driver = (): string => island.seatOf(PILOT)!.station!.drivers[1]!;
      run(island, 0.1, () => stick(island, { pitch: 1 }));
      run(island, 1, () => stick(island, { pitch: 0.03 }));
      expect(driver(), 'a touch, and a stick that is a little off its middle').toBe('plan');
      run(island, 0.5, () => stick(island, { pitch: 1 }));
      expect(driver(), `the first push, confirm ${confirm}`).toBe(confirm ? 'plan' : 'hand');
      run(island, 0.5, () => stick(island, {}));
      run(island, 0.5, () => stick(island, { pitch: 1 }));
      expect(driver()).toBe('hand');
      // The levers it did not touch are the plan's still.
      expect(island.seatOf(PILOT)!.station!.drivers[0]).toBe('plan');
      byPlan(island, { throttle: 0.5, pitch: -1 });
      expect(island.seatOf(PILOT)!.controls.throttle).toBeCloseTo(0.5, 3);
      expect(island.seatOf(PILOT)!.controls.pitch).toBe(1);
    }
  });

  const engaged = (c: Parameters<typeof controls>[0], confirm = false): Island => {
    const island = ship();
    stick(island, { throttle: 0.8 });
    run(island, 0.5);
    give(island, { kind: 'engage', ...seatKey(island), goal: GOAL, groups: EVERY, confirm }, GOAL);
    byPlan(island, c);
    run(island, 0.5);
    return island;
  };
  const flown = (island: Island, who = PILOT): { by: string[]; throttle: number; pitch: number } => {
    const seat = island.seatOf(who)!;
    return { by: [...seat.station!.drivers], throttle: Math.round(seat.controls.throttle * 1000) / 1000, pitch: Math.round(seat.controls.pitch * 100) / 100 };
  };
  const PLANNED = ['plan', 'plan', 'plan', 'plan'];

  it('who gets up and sits down again takes nothing from the plan, wherever the lever of the seat stands; moving it then does', () => {
    for (const lever of [null, 0, 0.8]) {
      const island = engaged({ throttle: 0.6 });
      give(island, { kind: 'seat', vesselId: SHIP, aboard: false });
      run(island, 0.5);
      byPlan(island, { throttle: 0.5 });
      give(island, { kind: 'seat', vesselId: SHIP, aboard: true });
      run(island, 1, () => void (lever !== null && stick(island, { throttle: lever })));
      expect(flown(island), `lever at ${lever}`).toEqual({ by: PLANNED, throttle: 0.5, pitch: 0 });
      if (lever === null) stick(island, { throttle: 0 });
      run(island, 0.5, () => stick(island, { throttle: 0.4 }));
      expect(flown(island)).toEqual({ by: ['hand', 'plan', 'plan', 'plan'], throttle: 0.4, pitch: 0 });
    }
  });

  it('a pilot nobody hears any more takes nothing from the plan, and neither when they are heard again', () => {
    const island = engaged({ throttle: 0.6, pitch: 0.4 });
    for (const timer of ['handsOff', 'enginesOff'] as const) {
      give(island, { kind: 'timer', timer, vesselId: SHIP });
      run(island, 1);
      expect(flown(island), timer).toEqual({ by: PLANNED, throttle: 0.6, pitch: 0.4 });
    }
    run(island, 1, () => stick(island, { throttle: 0.2 }));
    expect(flown(island)).toEqual({ by: PLANNED, throttle: 0.6, pitch: 0.4 });
  });

  it('a plan that is told to let go while a hand is at the lever leaves it where the hand has put it, and one nobody touched where it was', () => {
    const island = engaged({ throttle: 0.6, pitch: 0.4 });
    const letsGo = (): void => {
      give(island, { kind: 'engage', ...seatKey(island), goal: null, groups: 0, confirm: false }, GOAL);
      run(island, 1);
    };
    // (Shut with one press, and the button for the ship pressed in the same moment.)
    stick(island, { throttle: 0 });
    run(island, 0.05);
    letsGo();
    expect(flown(island).throttle).toBe(0);
    give(island, { kind: 'engage', ...seatKey(island), goal: GOAL, groups: EVERY, confirm: false }, GOAL);
    byPlan(island, { throttle: 0.6 });
    run(island, 0.5, () => stick(island, { throttle: 0.02 }));
    letsGo();
    expect(flown(island).throttle).toBe(0.6);
  });

  it('a lever left open stays so when somebody sits down at it', () => {
    const island = ship();
    stick(island, { throttle: 0.8 });
    const first = seatKey(island);
    board(island);
    const other = seatKey(island, MATE);
    give(island, { kind: 'seat', vesselId: SHIP, aboard: false }, MATE);
    const sit = (at: typeof first, number: number): void => expect(give(island, { kind: 'station', account: PILOT, vesselId: SHIP, craftId: null, ...at, number }).accepted).toBe(true);
    sit(other, 2);
    run(island, 0.5);
    sit(first, 3);
    run(island, 1);
    expect(flown(island).throttle).toBe(0.8);
  });

  it('a ship that goes to another island with its pilot is flown on by its plan: the hands come with it and have moved nothing', () => {
    const island = engaged({ throttle: 0.6, pitch: 0.4 });
    const { hand, station } = island.seatOf(PILOT)!;
    const gone = island.remove(SHIP)!;
    const next = islandAt(s, 'earth');
    next.add(gone, { pilot: PILOT, attended: true });
    expect(station!.goal).toBe(GOAL);
    next.applyInput(next.inputOf(PILOT, { kind: 'controls', ...hand }, { tick: next.tick, seq: 1 }));
    run(next, 1);
    run(next, 1, () => stick(next, { throttle: 0.8 }));
    expect(flown(next)).toEqual({ by: PLANNED, throttle: 0.6, pitch: 0.4 });
  });

  it('whoever watches a ship a plan flies sees its levers, with somebody aboard and with nobody, and no hand takes it over there', () => {
    for (const aboard of [true, false]) {
      const island = engaged({ throttle: 0.6 });
      if (!aboard) give(island, { kind: 'seat', vesselId: SHIP, aboard: false });
      const watcher = decodeIsland(s.deps, island.encode(), { mode: 'predict' });
      byPlan(island, { throttle: 0.3, pitch: 0.5 });
      tellStations(s.defs, island, watcher, SHIP);
      run(island, 1);
      run(watcher, 1);
      const station = (x: Island) => vessel(x).parts.flatMap((p) => p.stations ?? [])[0]!;
      expect(station(watcher).drivers).toEqual(PLANNED);
      expect(station(watcher).controls).toEqual(station(island).controls);
      expect(vessel(watcher).appliedControls.throttle).toBeGreaterThan(0);
      expect(degrees(nose(island), nose(watcher))).toBeLessThan(0.01);
    }
  });

  it('an island saved while a hand is taking over goes on as the one that was not', () => {
    const island = ship();
    board(island);
    give(island, { kind: 'engage', ...seatKey(island), goal: GOAL, groups: EVERY, confirm: true }, GOAL);
    run(island, 0.1, () => stick(island, { pitch: 1 }));
    const bytes = island.encode();
    const again = decodeIsland(s.deps, bytes);
    expect(again.hash()).toBe(island.hash());
    const kept = island.saveState();
    const fly = (x: Island): string => (run(x, 3, () => stick(x, { pitch: 1, yaw: 0.3 })), x.hash());
    // (The inputs are numbered; one flight's numbers are not the other's, and no number is in the state once it is applied.)
    const first = fly(island);
    expect(fly(again)).toBe(first);
    island.restoreState(kept);
    expect(fly(island)).toBe(first);
  });
});

describe('what a button takes', () => {
  it('another thing than it is made for is refused and moves nothing; what may be left out turns the switch over', () => {
    const island = ship();
    const press = (id: string, arg: ActionArg): ReturnType<Island['applyInput']> => {
      const action = island.seatOf(PILOT)!.profile!.actions.findIndex((a) => a.id === id);
      return island.applyInput({ kind: 'act', station: 1, action, arg, tick: island.tick, accountId: PILOT, seq: ++seq });
    };
    const before = vessel(island).rcsEnabled;
    expect(press('rcs', { kind: 'part', key: seatKey(island).key })).toMatchObject({ accepted: false, reason: 'Not what this button takes' });
    expect(press('stage', { kind: 'number', value: 1 }).accepted).toBe(false);
    expect(press('armPort', { kind: 'none' }).accepted).toBe(false);
    expect(vessel(island).rcsEnabled).toBe(before);
    expect(press('rcs', { kind: 'none' }).outcome?.ok).toBe(true);
    expect(vessel(island).rcsEnabled).toBe(!before);
    expect(press('rcs', { kind: 'number', value: before ? 1 : 0 }).outcome?.ok).toBe(true);
    expect(vessel(island).rcsEnabled).toBe(before);
    expect(press('controlPoint', { kind: 'none' }).outcome?.ok).toBe(true);
  });

  it('a button that needs a right to the craft is refused as long as nobody can say who has it', () => {
    const rocket = s.defs.controls!['rocket']!;
    const locked = { ...s.defs, controls: { ...s.defs.controls, rocket: { ...rocket, actions: rocket.actions.map((a) => (a.id === 'lights' ? { ...a, authority: 'take' as const } : a)) } } };
    const island = ship(PILOT, setup(locked));
    const lit = vessel(island).lightsOn;
    expect(give(island, { kind: 'command', vesselId: SHIP, command: { kind: 'lights' } })).toMatchObject({ accepted: false, reason: expect.stringMatching(/\w/) });
    expect(vessel(island).lightsOn).toBe(lit);
  });
});

describe("the bytes of the island's inputs", () => {
  const key: PartKey = { craft: SHIP, part: 'hatch' };
  const drive: JointDrive = { key, joint: 'door', from: 0, to: 1.25, rate: 0.5, at: { tick: 9 } };
  const at = { tick: 112_588_900_009, accountId: PILOT, seq: 7 };
  const act = (arg: Extract<IslandInput, { kind: 'act' }>['arg']): IslandInput => ({ ...at, kind: 'act', station: 3, action: 11, arg });
  const NOBODYS: IslandInput[] = [
    { ...at, kind: 'enter', person: new Uint8Array([1, 2, 250]) },
    { ...at, kind: 'person', account: MATE, op: { op: 'station', key, item: 'cdr', path: 'side', station: 4, from: 112_588_900_010 } },
    { ...at, kind: 'joint', key, joint: 'door', to: -0.5 },
    { ...at, kind: 'upright', key },
    { ...at, kind: 'joint', key, joint: 'door', to: 0.5, met: 'halt' },
    { ...at, kind: 'joint', key, joint: 'door', to: 0.5, met: 'go' },
    { ...at, kind: 'latch', key, latch: 'hook', load: key },
    { ...at, kind: 'latch', key, latch: 'hook', load: null },
  ];
  const inputs = (): IslandInput[] => [
    { ...at, kind: 'flow', start: { id: 2, from: 'a', to: 'b', mix: [{ resource: 'lox', share: 0.7 }, { resource: 'rp1', share: 0.3 }], kg: null, by: PILOT } },
    { ...at, kind: 'flow', stop: 2 },
    { ...at, kind: 'controls', station: 255, controls: { profile: 4, values: [65535, -127, 0, 127, 0, 0, 0, 4_294_967_295] } },
    { ...at, kind: 'controls', station: 1, controls: { profile: 0, values: Array.from({ length: 32 }, (_, i) => (i === 31 ? -5 : 0)) } },
    act({ kind: 'none' }),
    act({ kind: 'number', value: -0.1 }),
    act({ kind: 'number', value: NaN }),
    act({ kind: 'part', key }),
    act({ kind: 'part', key, item: 'left' }),
    act({ kind: 'partNumber', key, value: 1 }),
    act({ kind: 'use', key, verb: 'open', item: 'door' }),
    { ...at, kind: 'exit', account: MATE },
    { ...at, kind: 'station', account: MATE, vesselId: SHIP, craftId: null, key, item: 'cdr', number: 200 },
    { ...at, kind: 'station', account: MATE, vesselId: SHIP, craftId: SHIP, key: null, item: null, number: 1 },
    { ...at, kind: 'engage', key, item: 'cdr', goal: GOAL, groups: 5, confirm: true },
    { ...at, kind: 'engage', key, item: 'cdr', goal: null, groups: 0, confirm: false },
    { ...at, kind: 'helm', vesselId: SHIP, pilot: MATE, craftId: null, controlPartKey: `${SHIP}/capsule` },
    { ...at, kind: 'add', vessel: new Uint8Array([9, 8]), bornTick: 5, admittedFromHead: null },
    { ...at, kind: 'remove', vesselId: SHIP, reason: 'left' },
    { ...at, kind: 'reservation', vesselId: SHIP, state: 'granted' },
    { ...at, kind: 'destruct', vesselId: SHIP },
    { ...at, kind: 'timer', timer: 'handsOff', vesselId: SHIP },
    { ...at, kind: 'rate', rate: 4 },
    { ...at, kind: 'mergeAt', mergeTick: 1e12 },
    { ...at, kind: 'protect', vesselId: SHIP, on: true },
    { ...at, kind: 'settle', vesselId: SHIP },
    { ...at, kind: 'clearing', a: 'a', b: 'b', on: true, sinceTick: 4 },
    { ...at, kind: 'jump', toTick: 112_588_999_999 },
    { ...at, kind: 'fixture', id: 'town', revision: 12 },
    { ...at, kind: 'fixture', id: 'town', revision: null },
    { ...at, kind: 'fixtureState', id: 'town', stateSeq: 300, patch: { drives: [drive] } },
    ...NOBODYS,
  ];

  it('every kind goes round, and one cut short is refused and never half read', () => {
    const all = inputs();
    expect(new Set(all.map((i) => i.kind))).toEqual(new Set(Object.keys(INPUT_REPLICATION)));
    for (const i of all) {
      const bytes = encodeIslandInput(i);
      expect(decodeIslandInput(bytes), i.kind).toEqual(i);
      for (let n = 0; n < bytes.length; n++) expect(() => decodeIslandInput(bytes.slice(0, n)), `${i.kind} cut at ${n}`).toThrow();
    }
  });

  it('what is about nobody or nothing aboard is refused in words and changes nothing', () => {
    const island = ship();
    const before = island.hash();
    for (const i of NOBODYS) expect(island.applyInput({ ...i, tick: island.tick }), i.kind).toMatchObject({ accepted: false, reason: expect.stringMatching(/\w/) });
    expect(island.hash()).toBe(before);
  });
});

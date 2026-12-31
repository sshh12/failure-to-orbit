import type { Berth } from '@/core/contracts/assembly';
import type { PartDef } from '@/core/contracts/defs';
import type { ModuleDef } from '@/core/contracts/modules';
import type { JointDrive, SettlementState } from '@/core/contracts/settlement';
import { airMass, dailyDaylight, groundDaylight, powerPlans, pumpOut, served, sunlitShare, TICKS, powerFrom, advancePower, lineAt, ventSeconds, reach, zoneIndex, type Daylight, type PowerPlan, type ReachInput } from '@/sim/assembly';
import { createBodySystem } from '@/sim/bodies';
import { advanceTo, applyPatch, carryOver, endHeld, jointAt, makeTown, newState, openDoors, patchOf, pressureAt, readPower, setAside, setDrive, siteDaylight, tankOf, townReach, type Town } from '@/sim/settlement/state';
import { describe, expect, it } from 'vitest';
import { loadLibrary } from '../sim-vessel/helpers';
import { dice, door, driven, facing, formDef, partDef, portDef, room, slide, Yard } from './build';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const LUNAR_DAY = 29.53 * DAY;
const NOMINAL = 56_500;

/** Sunrise at 0, sunset half a lunar day later. */
const moonSun = (): Daylight => groundDaylight((t) => Math.sin((2 * Math.PI * (t + 0.5)) / LUNAR_DAY), LUNAR_DAY);
const law = {
  still: (d: JointDrive): number => ('upMs' in d.at ? d.at.upMs : 0) + (Math.abs(d.to - d.from) / d.rate) * 1000,
  at: (d: JointDrive, t: number): number => {
    const s = 'upMs' in d.at ? d.at.upMs : 0;
    const way = ((t - s) / 1000) * d.rate;
    return way >= Math.abs(d.to - d.from) ? d.to : d.from + Math.sign(d.to - d.from) * Math.max(0, way);
  },
};

const works: ModuleDef[] = [
  { type: 'battery', kWh: 300 },
  { type: 'load', id: 'machines', kW: 8, shed: 'work' },
  { type: 'load', id: 'lamps', kW: 4, shed: 'light' },
  { type: 'air', zone: 'in', supply: 0.02, own: 0.3 },
];
const hab: ModuleDef[] = [{ type: 'load', kW: 15, shed: 'comfort' }, { type: 'load', id: 'plants', kW: 15, shed: 'garden', cable: true }];
const hut = (id: string, modules: ModuleDef[], volume = 74): PartDef => partDef(id, { modules, form: formDef(id, { zones: [room('in', 0, 4, volume)] }), resources: [{ resource: 'LOX', capacity: 22_000, tankBottomY: 0, tankHeight: 1 }, { resource: 'CH4', capacity: 8_000, tankBottomY: 1, tankHeight: 1 }] });
/** An airlock: a cabin, a chamber, a door between, a hatch out, and a valve to either side of the chamber. */
const lock = partDef('lock', {
  modules: [...['inner', 'outer', 'vent', 'fill'].map((j) => driven(j)), { type: 'valve', id: 'v1', joint: 'vent' }, { type: 'valve', id: 'v2', joint: 'fill' }],
  form: formDef('lock', {
    zones: [room('cabin', 0, 2, 27), room('chamber', 2, 4, 13)],
    joints: ['inner', 'outer', 'vent', 'fill'].map((j) => slide(j)),
    doors: [door('inner', 'cabin', 'chamber', 2), door('outer', 'chamber', '', 3), door('vent', 'chamber', '', 3, { width: 0.2, height: 0.11 }), door('fill', 'cabin', 'chamber', 2, { width: 0.2, height: 0.11 })],
  }),
});
const field = partDef('field', { modules: [{ type: 'generator', source: 'sun', kW: 50, cable: true }] });

/** Four modules in a row, each door ring joined to the next, and a solar field on a cable. */
function makeRow(o: { damaged?: Record<string, number>; without?: string; sun?: Daylight; berths?: Berth[] } = {}): Town {
  const yard = new Yard();
  const row: [string, PartDef][] = [['works', hut('works', works)], ['hab', hut('hab', hab)], ['commons', hut('commons', [])], ['lock', lock]];
  let before = -1;
  let x = 0;
  for (const [id, def] of row) {
    x += 7;
    if (id === o.without) {
      before = -1;
      continue;
    }
    yard.craft(id);
    const m = yard.part('main', def, -1, { x, y: 0, z: 0 });
    const left = yard.part('left', portDef('ring'), m, { x: -2, y: 1, z: 0 }, facing(-1, 0));
    const right = yard.part('right', portDef('ring'), m, { x: 2, y: 1, z: 0 }, facing(1, 0));
    if (before >= 0) yard.link(before, left, 'flex');
    before = right;
  }
  yard.craft('field');
  yard.part('main', field);
  return makeTown({ assembly: yard, berths: o.berths ?? [], air: { nominal: NOMINAL, outside: 0 }, daylight: o.sun ?? moonSun(), joints: law, damage: (p) => (p.instanceId === 'main' ? (o.damaged?.[yard.crafts[p.craft]!.craftId] ?? 0) : 0) });
}
const at = (craft: string, part = 'main'): { craft: string; part: string } => ({ craft, part });
const move = (town: Town, state: SettlementState, craft: string, part: string, joint: string, to: number, upMs: number, rate = 1.25): SettlementState =>
  setDrive(town, state, { key: at(craft, part), joint, from: jointAt(town, state, at(craft, part), joint, upMs), to, rate, at: { upMs } });
/** The two doors between a module and the next one, both opened. */
const openUp = (town: Town, state: SettlementState, a: string, b: string, upMs: number): SettlementState => move(town, move(town, state, a, 'right', 'door', 1.25, upMs), b, 'left', 'door', 1.25, upMs);
const pressure = (town: Town, s: SettlementState, craft: string, t: number, zone = 'in'): number => pressureAt(town, advanceTo(town, s, t), at(craft), zone, t);

describe('the sun', () => {
  it('shines on an orbit for the share of a revolution that geometry gives', () => {
    const share = (beta: number): number => sunlitShare(6771, 6371, (beta * Math.PI) / 180);
    expect([0, 40, 60, 70].map((b) => Math.round(share(b) * 100))).toEqual([61, 65, 74, 96]);
    expect(share(75)).toBe(1);
  });

  it('rises at the same moment from wherever one looks for it', () => {
    const rnd = dice(3);
    const asked = moonSun();
    const noon = asked(LUNAR_DAY / 4);
    expect(noon.share).toBe(1);
    for (let k = 0; k < 50; k++) expect(moonSun()((rnd() * 0.49 + 0.001) * LUNAR_DAY)).toMatchObject({ share: 1, until: noon.until });
    expect(Math.abs(noon.until - LUNAR_DAY / 2)).toBeLessThan(2);
    expect(groundDaylight(() => -1, DAY)(5)).toMatchObject({ share: 0, until: 64 * DAY });
  });

  it('stands over a place on the Moon for half of each lunar day, a year in 26 pieces', async () => {
    const system = createBodySystem(await loadLibrary());
    const sun = siteDaylight(system, 'moon', 10, 20, (upMs) => 8.2e8 + upMs / 1000);
    let pieces = 0;
    let lit = 0;
    for (let t = 0; t < 365.25 * DAY; pieces++) {
      const { share, until } = sun(t);
      lit += share * (until - t);
      t = until;
    }
    expect(pieces).toBeGreaterThanOrEqual(25);
    expect(pieces).toBeLessThanOrEqual(26);
    expect(lit / (365.25 * DAY)).toBeCloseTo(0.5, 1);
  });

  it('is weaker the farther the Sun is: a field that gives 50 kW on the Moon gives 18 to 26 on Mars and half of one on Titan', async () => {
    const system = createBodySystem(await loadLibrary());
    /** The least and the most of two years, by daylight. */
    const field = (body: string): [number, number] => {
      const sun = siteDaylight(system, body, 10, 20, (upMs) => 8.2e8 + upMs / 1000);
      const seen: number[] = [];
      for (let t = 0; t < 730 * DAY; ) {
        const { share, until } = sun(t);
        // From anywhere in it the same daylight is seen.
        if (share > 0) expect(siteDaylight(system, body, 10, 20, (upMs) => 8.2e8 + upMs / 1000)((t + until) / 2)).toMatchObject({ share, until });
        if (share > 0) seen.push(50 * share);
        t = until;
      }
      return [Math.min(...seen), Math.max(...seen)];
    };
    const within = ([least, most]: [number, number], a: number, b: number): void => {
      expect(least).toBeGreaterThan(a);
      expect(most).toBeLessThan(b);
    };
    within(field('moon'), 48, 52);
    within(field('mars'), 17.5, 26.5);
    within(field('titan'), 0.45, 0.65);
  });
});

describe('power', () => {
  it('sheds the garden first and the light last, and dims before it goes out', () => {
    const net: PowerPlan = { zones: [], steady: 0, sun: 50, loads: { garden: 15, work: 8, comfort: 10, locks: 2, light: 7 }, own: 0, capacity: 100, batteries: [] };
    expect(served(net, 1, 0)).toEqual({ garden: 1, work: 1, comfort: 1, locks: 1, light: 1 });
    expect(served(net, 0, 0.6)).toEqual({ garden: expect.closeTo(0.2, 9), work: 1, comfort: 1, locks: 1, light: 1 });
    expect(served(net, 0, 0.1)).toEqual({ garden: 0, work: 0, comfort: 0, locks: 0, light: 5 / 7 });
    // What the air modules have of their own: locks still work and lights are dim when there is nothing else.
    const own = { ...net, own: 0.3 };
    expect(served(own, 0, 0)).toEqual({ garden: 0, work: 0, comfort: 0, locks: expect.closeTo(0.3 / 9, 9), light: expect.closeTo(0.3 / 9, 9) });
    expect(served(own, 0, 0.6)).toEqual(served(net, 0, 0.6));
    expect(served({ ...net, own: 30 }, 0, 0)).toEqual({ garden: 0, work: 0, comfort: 0, locks: 1, light: 1 });
  });

  it('is one network over docked ports, cargo latches and cables, and none over a gap', () => {
    const town = makeRow();
    expect(town.power).toHaveLength(1);
    expect(town.power[0]).toMatchObject({ steady: 0, sun: 50, capacity: 300 * 3600, loads: { garden: 15, work: 8, comfort: 15, locks: 0, light: 4 } });
    expect(makeRow({ without: 'commons' }).power).toHaveLength(1);
    const alone = new Yard();
    alone.craft('a');
    alone.part('x', hut('works', works));
    alone.craft('b');
    alone.part('x', hut('works', works));
    expect(powerPlans({ assemblies: [alone], berths: [], shut: () => false })).toHaveLength(2);
  });

  it('keeps every kilojoule: what is stored is what came in less what was used, step by step', () => {
    const town = makeRow();
    let s = newState(town, 'town', 0);
    // The same reckoned the slow way, a minute at a time.
    let stored = 300 * 3600;
    const minute = 60_000;
    for (let t = 0; t < 1.5 * LUNAR_DAY; t += minute) {
      const sun = t < LUNAR_DAY / 2 || t >= LUNAR_DAY ? 50 : 0;
      stored = Math.min(300 * 3600, Math.max(0, stored + (sun - 42) * 60));
      if ((t / minute) % 977 === 0) {
        s = advanceTo(town, s, t + minute);
        expect(Math.abs(readPower(town, s, t + minute)[0]!.stored - stored)).toBeLessThanOrEqual(42 * 60);
      }
    }
    // Seven hours of light after sunset, then dim, and charged again when the sun is back.
    const sunset = LUNAR_DAY / 2;
    const fresh = newState(town, 'town', 0);
    const read = (t: number): ReturnType<typeof readPower>[0] => readPower(town, advanceTo(town, fresh, t), t)[0]!;
    expect(read(sunset + 7 * HOUR).served.light).toBe(1);
    expect(read(sunset + 7.2 * HOUR)).toMatchObject({ stored: 0, served: { comfort: 0, light: expect.closeTo(0.3 / 4, 9) } });
    expect(read(LUNAR_DAY + 10 * HOUR).stored).toBeCloseTo(8 * 36_000, -2);
    expect(read(LUNAR_DAY + 38 * HOUR).stored).toBe(300 * 3600);
  });

  it('changes its light from day to day whatever a day is long', () => {
    for (let day = 1000; day < 1040; day += 0.37) {
      const sun = dailyDaylight((noon) => noon, day);
      for (let t = 0, k = 0; k < 300; k++) {
        const { until } = sun(t);
        expect(until).toBeGreaterThan(t);
        expect(sun(until - 1)).toEqual(sun(t));
        t = until;
      }
    }
  });

  it('runs a station in orbit from noon to noon by its share of sun', () => {
    const net: PowerPlan = { zones: [0], steady: 0, sun: 60, loads: { garden: 0, work: 40, comfort: 0, locks: 0, light: 0 }, own: 0, capacity: 120 * 3600, batteries: [] };
    const day = 86_400 * 120;
    const sun = dailyDaylight((noon) => sunlitShare(6771, 6371, (noon / day) * 0.2), day);
    const start = powerFrom(net, 60 * 3600, sun, TICKS, 0);
    const later = advancePower(net, start, sun, TICKS, 0.4 * day);
    // 60 kW x 0.61 = 36.7 kW: 3.3 kW short.
    expect(lineAt(later.stored, TICKS, 0.4 * day)).toBeCloseTo(60 * 3600 + (60 * sunlitShare(6771, 6371, 0) - 40) * 0.4 * 86_400, 3);
    expect(advancePower(net, start, sun, TICKS, 40 * day).stored.value).toBe(net.capacity);
  });
});

describe('air', () => {
  it('leaves a chamber through its valve in fourteen seconds, or goes back by the pump in a minute', () => {
    expect(ventSeconds(13, 0.022, NOMINAL)).toBeCloseTo(14.1, 1);
    expect(airMass(NOMINAL, 13)).toBeCloseTo(8.7, 1);
    const pump = pumpOut(13, NOMINAL);
    expect(pump.seconds).toBeGreaterThan(55);
    expect(pump.seconds).toBeLessThan(65);
    expect(pump.lost).toBeCloseTo(0.87, 2);
  });

  it('lets one person out through a lock and keeps the cabin full', () => {
    const town = makeRow();
    let s = newState(town, 'town', 0);
    s = move(town, s, 'lock', 'main', 'vent', 1.25, 10_000, 100);
    expect(pressure(town, s, 'lock', 17_000, 'chamber')).toBeCloseTo(NOMINAL / 2, -3);
    expect(pressure(town, s, 'lock', 24_200, 'chamber')).toBe(0);
    expect(pressure(town, s, 'lock', 24_200, 'cabin')).toBe(NOMINAL);
    // And back: shut the vent, open the valve to the cabin. Both end at one pressure, and no air is made of it.
    s = move(town, s, 'lock', 'main', 'vent', 0, 60_000, 100);
    s = move(town, s, 'lock', 'main', 'fill', 1.25, 61_000, 100);
    const mixed = (NOMINAL * 27) / 40;
    for (const t of [63_000, 68_000, 74_000, 90_000]) {
      const [c, l] = ['cabin', 'chamber'].map((z) => pressure(town, s, 'lock', t, z));
      expect((c! * 27 + l! * 13) / 40).toBeCloseTo(mixed, 6);
    }
    expect(pressure(town, s, 'lock', 90_000, 'chamber')).toBeCloseTo(mixed, 6);
  });

  it('stays in the rest of the town when a wall is holed, and comes back when it is mended', () => {
    const whole = makeRow();
    let s = newState(whole, 'town', 0);
    for (const [a, b] of [['works', 'hab'], ['hab', 'commons'], ['commons', 'lock']] as const) s = openUp(whole, s, a, b, 60_000);
    s = advanceTo(whole, s, 600_000);
    // The ways between the ports had been empty: the rooms fill them, and the works make up for it.
    expect(pressure(whole, s, 'commons', HOUR)).toBe(NOMINAL);
    const together = (town: Town, t: number): boolean => {
      const r = reach(townReach(town, s, 'walk', t), 'walk');
      return r.group[zoneIndex(r, at('works'))] === r.group[zoneIndex(r, at('commons'))];
    };
    s = advanceTo(whole, s, HOUR);
    expect(together(whole, HOUR)).toBe(true);
    const hit = HOUR + 5_000;
    const holed = makeRow({ damaged: { commons: 0.8 } });
    s = carryOver(whole, s, holed, hit);
    const shut = openDoors(holed, s, at('commons'), hit).filter((d) => d.key.craft === 'commons');
    expect(shut).toHaveLength(2);
    for (const d of shut) s = move(holed, s, d.key.craft, d.key.part, d.joint, 0, hit);
    const later = hit + 20 * 60_000;
    expect(pressure(holed, s, 'commons', later)).toBe(0);
    for (const c of ['works', 'hab']) expect(pressure(holed, s, c, later)).toBeGreaterThan(NOMINAL - 500);
    s = advanceTo(holed, s, later);
    expect(together(holed, later)).toBe(false);
    // Mended, and opened to the works' air by a crack of the door: about forty minutes for 74 m^3 at 0.02 kg/s, and the ways.
    s = carryOver(holed, s, whole, later);
    s = move(whole, s, 'commons', 'left', 'door', 1.25, later);
    expect(pressure(whole, s, 'commons', later + 30 * 60_000)).toBeLessThan(NOMINAL - 500);
    expect(pressure(whole, s, 'commons', later + 55 * 60_000)).toBe(NOMINAL);
    expect(pressure(whole, s, 'works', later + 55 * 60_000)).toBe(NOMINAL);
  });
});

describe('a room without power for everybody', () => {
  /** One hut with 4 kW of light and 10 kW of garden, holed for an hour; Pa in it a day after it was mended. */
  function mended(kW: number, own: number): number {
    const build = (damage: number): Town => {
      const yard = new Yard();
      yard.craft('hab');
      yard.part('main', hut('hab', [{ type: 'generator', source: 'steady', kW }, { type: 'load', kW: 4, shed: 'light' }, { type: 'load', id: 'plants', kW: 10, shed: 'garden' }, { type: 'air', zone: 'in', supply: 0.02, own }]));
      return makeTown({ assembly: yard, berths: [], air: { nominal: NOMINAL, outside: 0 }, daylight: () => ({ share: 0, until: Infinity }), joints: law, damage: () => damage });
    };
    const [whole, holed] = [build(0), build(0.7)];
    let s = carryOver(whole, newState(whole, 'town', 0), holed, HOUR);
    expect(pressure(holed, s, 'hab', 2 * HOUR)).toBeLessThan(NOMINAL / 10);
    s = carryOver(holed, s, whole, 2 * HOUR);
    return pressure(whole, s, 'hab', 26 * HOUR);
  }

  it('gets its air back while the garden is short, and in the dark from what the air module has of its own', () => {
    expect(mended(13.5, 0.3)).toBe(NOMINAL);
    expect(mended(0, 0.3)).toBe(NOMINAL);
    expect(mended(13.5, 0)).toBe(NOMINAL);
    expect(mended(0, 0)).toBeLessThan(NOMINAL / 10);
  });

  it('gets it from sunrise on where the air module has nothing of its own', () => {
    const build = (damage: number): Town => {
      const yard = new Yard();
      yard.craft('hab');
      yard.part('main', hut('hab', [{ type: 'generator', source: 'sun', kW: 3 }, { type: 'load', kW: 4, shed: 'light' }, { type: 'air', zone: 'in', supply: 0.02, own: 0 }]));
      return makeTown({ assembly: yard, berths: [], air: { nominal: NOMINAL, outside: 0 }, daylight: moonSun(), joints: law, damage: () => damage });
    };
    const [whole, holed] = [build(0), build(0.7)];
    const night = LUNAR_DAY / 2 + HOUR;
    let s = carryOver(whole, newState(whole, 'town', 0), holed, night);
    s = carryOver(holed, s, whole, night + HOUR);
    expect(pressure(whole, s, 'hab', LUNAR_DAY - HOUR)).toBeLessThan(NOMINAL / 10);
    expect(pressure(whole, s, 'hab', LUNAR_DAY + 2 * HOUR)).toBe(NOMINAL);
  });
});

describe('a visitor at a port of a town', () => {
  const visit: Berth = { own: { craft: 'rover', part: 'port' }, host: at('lock', 'right'), roll: 0, gap: 2 };

  it('finds the air kept when the door to it opens, and the town loses it when the door stands open behind it', () => {
    const [alone, visited] = [makeRow(), makeRow({ berths: [visit] })];
    let s = carryOver(alone, newState(alone, 'town', 0), visited, HOUR);
    s = move(visited, s, 'lock', 'right', 'door', 1.25, HOUR);
    const later = HOUR + 10 * 60_000;
    expect(pressure(visited, s, 'lock', later, 'cabin')).toBeGreaterThan(NOMINAL * 0.9);
    s = carryOver(visited, s, alone, later);
    expect(pressure(alone, s, 'lock', later + 10 * 60_000, 'cabin')).toBeLessThan(NOMINAL / 10);
  });

  it('is somebody to walk to only where the visitor is in the same time', () => {
    const town = makeRow({ berths: [visit] });
    let s = newState(town, 'town', 0);
    s = move(town, s, 'lock', 'right', 'door', 1.25, HOUR);
    const t = 3 * HOUR;
    s = advanceTo(town, s, t);
    const together = (input: ReachInput): boolean => {
      const r = reach(input, 'walk');
      return r.group[zoneIndex(r, at('lock'), 'cabin')] === r.group[zoneIndex(r, at('lock', 'right'))];
    };
    const rover = new Yard();
    rover.craft('rover');
    rover.part('port', portDef('ring'));
    const input = { ...townReach(town, s, 'walk', t), pressure: (): number => NOMINAL };
    expect(together(input)).toBe(false);
    expect(together({ ...input, assemblies: [...input.assemblies, rover] })).toBe(true);
  });
});

describe('a town nobody looks at', () => {
  /** A year of doors, holes, visitors' pumps and nights, `cuts` looks in between. */
  function year(seed: number, cuts: number): { state: SettlementState; asked: number } {
    const rnd = dice(seed);
    const looks = dice(seed + 1000);
    let asked = 0;
    const real = moonSun();
    const seen = new Set<number>();
    const sun: Daylight = (t) => {
      const l = real(t);
      if (!seen.has(l.until)) asked++;
      seen.add(l.until);
      return l;
    };
    const towns = [makeRow({ sun }), makeRow({ sun, damaged: { hab: 0.65 } })];
    let town = towns[0]!;
    let s = newState(town, 'town', 0);
    const end = 365 * DAY;
    const acts = Array.from({ length: 40 }, (_, k) => ({ t: Math.floor(rnd() * end), k })).sort((a, b) => a.t - b.t);
    const look = Array.from({ length: cuts }, () => looks() * end).sort((a, b) => a - b);
    let n = 0;
    for (const { t, k } of [...acts, { t: end, k: -1 }]) {
      for (; n < look.length && look[n]! < t; n++) s = advanceTo(town, s, look[n]!);
      if (k < 0) s = advanceTo(town, s, t);
      else if (k % 8 === 0) {
        const next = towns[towns.indexOf(town) === 0 ? 1 : 0]!;
        s = carryOver(town, s, next, t);
        town = next;
      } else {
        const [craft, part, joint] = ([['works', 'right', 'door'], ['hab', 'left', 'door'], ['hab', 'right', 'door'], ['commons', 'left', 'door'], ['lock', 'main', 'vent'], ['lock', 'main', 'fill'], ['lock', 'main', 'inner']] as const)[Math.floor(rnd() * 7)]!;
        s = move(town, s, craft, part, joint, rnd() < 0.5 ? 1.25 : 0, t);
      }
    }
    return { state: s, asked };
  }

  it('is to the last bit the same however often somebody looked', () => {
    let stirred = 0;
    for (let seed = 1; seed <= 12; seed++) {
      const once = year(seed, 0).state;
      expect(year(seed, 700).state).toEqual(once);
      stirred += once.air.length;
    }
    expect(stirred).toBeGreaterThan(0);
  });

  it('lives through a year from sunrise to sunset, not from tick to tick', () => {
    const real = moonSun();
    const seen = new Set<number>();
    const town = makeRow({ sun: (t) => {
      const l = real(t);
      seen.add(l.until);
      return l;
    } });
    advanceTo(town, newState(town, 'town', 0), 365 * DAY);
    expect(seen.size).toBeLessThanOrEqual(26);
  });

  it('shares its charge when it is taken apart, and has all of it again when it is put together', () => {
    const second: ModuleDef[] = [{ type: 'battery', kWh: 100 }];
    const build = (joined: boolean): Town => {
      const yard = new Yard();
      yard.craft('a');
      const a = yard.part('main', hut('a', [{ type: 'battery', kWh: 300 }, { type: 'load', kW: 10, shed: 'work' }]));
      yard.craft('b');
      const b = yard.part('main', hut('b', second));
      if (joined) yard.link(a, b, 'latch');
      return makeTown({ assembly: yard, berths: [], air: { nominal: NOMINAL, outside: 0 }, daylight: moonSun(), joints: law, damage: () => 0 });
    };
    const [one, two] = [build(true), build(false)];
    const sum = (town: Town, s: SettlementState, t: number): number => readPower(town, s, t).reduce((x, n) => x + n.stored, 0);
    let s = newState(one, 'town', 0);
    const t = 10 * HOUR;
    s = advanceTo(one, s, t);
    expect(sum(one, s, t)).toBeCloseTo(400 * 3600 - 10 * 36_000, 6);
    s = carryOver(one, s, two, t);
    expect(readPower(two, s, t).map((n) => n.stored / 3600)).toEqual([expect.closeTo(225, 9), expect.closeTo(75, 9)]);
    s = carryOver(two, s, one, t);
    expect(sum(one, s, t)).toBeCloseTo(300 * 3600, 6);
  });
});

describe('the tanks of a town', () => {
  const mix = [{ resource: 'LOX', share: 0.75 }, { resource: 'CH4', share: 0.25 }];
  const name = (r: string): string => r;

  it('never give two ships one kilogram, nor take in more than they hold', () => {
    const town = makeRow();
    const rnd = dice(11);
    let s = newState(town, 'town', 0);
    const key = at('works');
    const total = (): number => ['LOX', 'CH4'].reduce((x, r) => x + tankOf(town, s, key, r)!.kg, 0);
    const running = new Map<number, number>();
    let aboard = 0;
    const start = total();
    let refused = 0;
    for (let id = 1; id <= 1000; id++) {
      const kg = (rnd() < 0.55 ? 1 : -1) * rnd() * 12_000;
      const got = setAside(town, s, { id, key, mix, kg, by: `ship ${id % 7}` }, name);
      if (typeof got === 'string') refused++;
      else {
        s = got.state;
        expect(Math.abs(got.held.kg)).toBeLessThanOrEqual(Math.abs(kg));
        running.set(id, got.held.kg);
      }
      if (running.size > 2 || rnd() < 0.3) {
        const [first, held] = [...running][0] ?? [];
        if (first === undefined || held === undefined) continue;
        const pumped = rnd() < 0.5 ? Math.abs(held) : rnd() * Math.abs(held);
        s = endHeld(town, s, first, pumped);
        const again = s;
        s = endHeld(town, s, first, pumped);
        expect(s).toBe(again);
        aboard += Math.sign(held) * pumped;
        running.delete(first);
      }
      const out = [...running.values()].filter((x) => x > 0).reduce((a, b) => a + b, 0);
      expect(Math.abs(total() + out + aboard - start)).toBeLessThan(1e-6);
      for (const [r, cap] of [['LOX', 22_000], ['CH4', 8_000]] as const) {
        const { kg: now } = tankOf(town, s, key, r)!;
        expect(now).toBeGreaterThan(-1e-6);
        expect(now).toBeLessThan(cap + 1e-6);
      }
    }
    expect(refused).toBeGreaterThan(0);
  });

  it('say why there is nothing to be had', () => {
    const town = makeRow();
    let s = newState(town, 'town', 0);
    for (const share of [-1, 0, NaN, 2]) expect(setAside(town, s, { id: 1, key: at('works'), mix: [{ resource: 'LOX', share }], kg: 100, by: 'x' }, name)).toBe('Say what to pump, in shares of one whole');
    for (const kg of [0, NaN, Infinity]) expect(setAside(town, s, { id: 1, key: at('works'), mix, kg, by: 'x' }, name)).toBe('Say how much');
    expect(setAside(town, s, { id: 1, key: at('works'), mix, kg: -10, by: 'x' }, name)).toBe('The tank for LOX is full');
    expect(setAside(town, s, { id: 1, key: at('field'), mix, kg: 10, by: 'x' }, name)).toBe('There is no tank for LOX');
    const all = setAside(town, s, { id: 1, key: at('works'), mix: [{ resource: 'LOX', share: 1 }], kg: 1e9, by: 'x' }, name);
    if (typeof all === 'string') throw new Error(all);
    s = all.state;
    expect(all.held.kg).toBe(22_000);
    expect(setAside(town, s, { id: 2, key: at('works'), mix, kg: 10, by: 'y' }, name)).toBe('There is no LOX left');
  });
});

describe('a client that hears of changes', () => {
  it('has the town the server has, now and at any later time', () => {
    const town = makeRow();
    let server = newState(town, 'town', 0);
    let client = JSON.parse(JSON.stringify(server)) as SettlementState;
    const tell = (next: SettlementState): void => {
      client = applyPatch(client, JSON.parse(JSON.stringify(patchOf(server, next))));
      server = next;
      const sorted = (s: SettlementState): unknown => ({ ...s, drives: [...s.drives].sort((a, b) => JSON.stringify(a.key).localeCompare(JSON.stringify(b.key))), air: [...s.air].sort((a, b) => JSON.stringify(a.zone).localeCompare(JSON.stringify(b.zone))) });
      expect(sorted(client)).toEqual(sorted(server));
    };
    tell(openUp(town, server, 'works', 'hab', 5_000));
    tell(move(town, server, 'lock', 'main', 'vent', 1.25, 8_000));
    const aside = setAside(town, server, { id: 3, key: at('hab'), mix: [{ resource: 'LOX', share: 1 }], kg: 500, by: 'x' }, (r) => r);
    if (typeof aside === 'string') throw new Error(aside);
    tell(aside.state);
    tell(endHeld(town, server, 3, 200));
    tell(advanceTo(town, server, 20 * DAY));
    expect(patchOf(server, server)).toEqual({ seq: server.seq, upMs: server.upMs });
    const t = 21 * DAY;
    expect(readPower(town, advanceTo(town, client, t), t)).toEqual(readPower(town, advanceTo(town, server, t), t));
  });
});

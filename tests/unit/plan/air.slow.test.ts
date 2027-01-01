/** On wings over level country: from field to field, round and round a place, and down on a runway from wherever it comes in. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { Goal, PlaceRef } from '@/core/contracts/plan';
import { dirToLatLon } from '@/core/geo/cubeSphere';
import { v3 } from '@/core/math/vec3';
import { between } from '@/plan/laws/air';
import type { Way } from '@/plan/laws/funnel';
import { wayTo } from '@/plan/laws/funnel';
import { loadLibrary, setup, type Setup } from '../sim-island/helpers';
import { Airfield, type Begins, plain } from './airfield';
import type { Pilot } from './sky';

const PLANES = ['carrier-jet', 'utility-plane'] as const;
/** Twice round the clock for the slowest of them. */
const LONG = 2400;

let defs: DefLibrary;
let country: Setup;
beforeAll(async () => {
  defs = await loadLibrary();
  const s = setup(defs);
  country = { ...s, deps: { ...s.deps, terrain: plain(defs) } };
});

const strip = (id: 'east-runway' | 'west-runway', from: 'start' | 'end' = 'start'): PlaceRef => ({ kind: 'strip', site: 'ka-lae', id, from });
const landOn = (at: PlaceRef): Goal => ({ kind: 'reach', at, arrive: 'stop' });
const wayOf = (f: Airfield, at: PlaceRef): Way => wayTo(at, f.sky.island.tick, f.world)!;
const fuel = (f: Airfield): number => f.sky.state('a').resources['JetFuel']!;

/** It stands on the strip, near its middle, and nothing of it is broken. */
function stands(f: Airfield, pilot: Pilot, at: PlaceRef, parts: number): boolean {
  const v = f.sky.vessel('a');
  if (v === undefined || v.parts.length !== parts || pilot.end?.kind !== 'done' || !f.sky.state('a').landed) return false;
  const lie = f.lie('a', at);
  const way = wayOf(f, at);
  return f.over('a').speed < 1 && Math.abs(lie.off) < way.width / 4 && lie.ahead > 0 && lie.ahead < way.length;
}

/** Every sentence over its flight, in order. */
function told(pilot: Pilot): { words: string[]; look(): void } {
  const words: string[] = [];
  return {
    words,
    look: () => {
      const say = pilot.record.leg?.say;
      if (say !== undefined && words.at(-1) !== say) words.push(say);
    },
  };
}

describe('an aircraft on its way', () => {
  it.each(PLANES)('takes off from one runway and lands on the other: %s', (vehicle) => {
    const f = new Airfield(defs, country);
    const { parts } = f.put(vehicle, 'a', strip('east-runway'), { out: 100, stands: true });
    const to = strip('west-runway');
    const pilot = f.auto('a', landOn(to));
    const { length } = parts;
    f.sky.run(LONG);
    expect(pilot.end).toEqual({ kind: 'done' });
    expect(stands(f, pilot, to, length)).toBe(true);
    expect(pilot.legs).toEqual(['takeoff', 'cruise', 'final', 'touch']);
    // It pulled at nothing that it has not got.
    expect(f.sky.refused).toEqual([]);
  }, 300_000);

  it.each(PLANES)('flies to a place far away and circles over it: %s', (vehicle) => {
    const f = new Airfield(defs, country);
    f.put(vehicle, 'a', strip('east-runway'), { out: 100, stands: true });
    const from = f.over('a');
    const there = v3.normalize(v3.addScaled(from.up, v3.normalize(v3.cross(from.up, v3.unitZ())), 80e3 / v3.len(from.p)));
    const at: PlaceRef = { kind: 'point', body: 'earth', ...dirToLatLon(there) };
    const pilot = f.auto('a', { kind: 'reach', at, arrive: 'hold', height: 800 });
    const away = (): number => between(f.over('a').p, there, v3.len(from.p));
    expect(away()).toBeGreaterThan(79e3);
    f.sky.run(LONG, () => {
      if (away() < 5000) pilot.end = { kind: 'done' };
    });
    expect(away()).toBeLessThan(5000);
    pilot.end = null;
    f.sky.run(200);
    let [least, most, low, high] = [Infinity, 0, Infinity, 0];
    f.sky.run(400, () => {
      const own = f.over('a');
      [least, most] = [Math.min(least, away()), Math.max(most, away())];
      [low, high] = [Math.min(low, own.height), Math.max(high, own.height)];
    });
    // The same round every time, and the height it was told over ground that lies at 5 m.
    expect(most - least).toBeLessThan(150);
    expect(most).toBeLessThan(6000);
    expect(low).toBeGreaterThan(790);
    expect(high).toBeLessThan(820);
    expect(pilot.end).toBeNull();
  }, 300_000);

  it('circles where it is for as long as it is told', () => {
    const f = new Airfield(defs, country);
    f.put('utility-plane', 'a', strip('east-runway'), { out: 2000, off: 500, over: 400, speed: 55 });
    const from = f.over('a').p;
    const began = f.sky.island.tick;
    const pilot = f.auto('a', { kind: 'hold', seconds: 300 });
    f.sky.run(400);
    expect(pilot.end).toEqual({ kind: 'done' });
    expect((f.sky.island.tick - began) / 120).toBeCloseTo(300, 0);
    expect(between(f.over('a').p, from, v3.len(from))).toBeLessThan(3000);
    expect(f.sky.state('a').landed).toBe(false);
  }, 300_000);
});

describe('how high it goes', () => {
  it.each([
    { height: 60_000, says: 'It cannot fly that high: at most 11 km above the ground there.', instead: 11_000 },
    { height: 20, says: 'That is too low: it flies at least 100 m above the ground.', instead: 100 },
  ])('is refused at $height m, and offered at $instead m', ({ height, says, instead }) => {
    const f = new Airfield(defs, country);
    f.put('carrier-jet', 'a', strip('east-runway'), { out: 4000, over: 300 });
    const goal: Goal = { kind: 'reach', at: { kind: 'point', body: 'earth', lat: 0.33, lon: -2.71 }, arrive: 'hold', height };
    expect(f.sky.plan('a', goal)).toMatchObject({ ok: false, reason: says, instead: { ...goal, height: instead } });
  });
});

describe('what is in the tanks', () => {
  it('says before it goes that the way is too long, and offers the nearest runway', () => {
    const f = new Airfield(defs, country);
    f.put('carrier-jet', 'a', strip('east-runway'), { out: 9000, off: 3000, over: 300, fuel: 0.2 });
    const answer = f.sky.plan('a', { kind: 'reach', at: { kind: 'point', body: 'earth', lat: 0.5, lon: -2.3 }, arrive: 'pass' });
    expect(answer).toMatchObject({ ok: false, reason: expect.stringMatching(/^It has \d+ kg of fuel; the way there and back takes [\d,]+ kg/), instead: { kind: 'reach', at: { kind: 'strip', id: 'east-runway' }, arrive: 'stop' } });
  });

  it('circles until they run low, and comes down with something left', () => {
    const f = new Airfield(defs, country);
    const { parts } = f.put('carrier-jet', 'a', strip('east-runway'), { out: 9000, off: 3000, over: 300, fuel: 0.3 });
    const { length } = parts;
    const pilot = f.auto('a', { kind: 'hold', seconds: null });
    const { words, look } = told(pilot);
    f.sky.run(4000, look);
    expect(words[0]).toBe('Circling here');
    expect(stands(f, pilot, strip('east-runway'), length) || stands(f, pilot, strip('east-runway', 'end'), length)).toBe(true);
    expect(fuel(f)).toBeGreaterThan(500);
  }, 300_000);

  it.each([0.05, 0.015])('lands with what would not take it anywhere else, and says so before: %f of a full load', (share) => {
    const f = new Airfield(defs, country);
    const at = strip('east-runway');
    const { parts } = f.put('carrier-jet', 'a', at, { out: 4000, speed: 75, fuel: share });
    const { length } = parts;
    const answer = f.sky.plan('a', landOn(at));
    expect(answer).toMatchObject({ ok: true, plan: { warnings: share < 0.03 ? [expect.stringMatching(/^It may run dry on the way/)] : [] } });
    const pilot = f.auto('a', landOn(at));
    f.sky.run(LONG);
    expect(stands(f, pilot, at, length)).toBe(true);
    expect(pilot.legs).toEqual(['final', 'touch']);
  }, 300_000);

  it('keeps some to spare before it leaves the ground', () => {
    const f = new Airfield(defs, country);
    f.put('carrier-jet', 'a', strip('east-runway'), { out: 100, stands: true, fuel: 0.2 });
    expect(f.sky.plan('a', landOn(strip('west-runway')))).toMatchObject({ ok: false, reason: expect.stringMatching(/some must be left\.$/) });
  });

  it('burns no more than the plan has reckoned', () => {
    const f = new Airfield(defs, country);
    f.put('carrier-jet', 'a', strip('east-runway'), { out: 100, stands: true });
    const before = fuel(f);
    const pilot = f.auto('a', landOn(strip('west-runway')));
    f.sky.run(LONG);
    const first = pilot.plans[0]!;
    const reckoned = first.ok ? first.plan.legs.reduce((sum, l) => sum + l.need.kg['JetFuel']!, 0) : 0;
    expect(before - fuel(f)).toBeLessThan(reckoned);
    expect(before - fuel(f)).toBeGreaterThan(reckoned / 4);
  }, 300_000);
});

describe('a runway', () => {
  it('is not landed on while somebody stands on it, and is once they are gone', () => {
    const f = new Airfield(defs, country);
    const at = strip('east-runway');
    f.put('utility-plane', 'b', at, { out: -400, stands: true });
    const { parts } = f.put('carrier-jet', 'a', at, { out: 4000 });
    const { length } = parts;
    const pilot = f.auto('a', landOn(at));
    const { words, look } = told(pilot);
    let low = Infinity;
    f.sky.run(200, () => {
      look();
      low = Math.min(low, f.over('a').height);
    });
    expect(words).toContain('Somebody is on the runway: it waits above');
    expect(low).toBeGreaterThan(150);
    f.sky.island.remove('b');
    f.sky.run(LONG, look);
    expect(stands(f, pilot, at, length)).toBe(true);
  }, 300_000);

  it('is not landed on while somebody stands on it between others who stand beside it', () => {
    const f = new Airfield(defs, country);
    const at = strip('east-runway');
    f.put('utility-plane', 'b', at, { out: 0, stands: true });
    f.put('utility-plane', 'c', at, { out: 150, off: 70, stands: true });
    f.put('utility-plane', 'd', at, { out: -150, off: 70, stands: true });
    f.put('carrier-jet', 'a', at, { out: 4000 });
    const first = (): string | null => {
      const answer = f.sky.plan('a', landOn(at));
      return answer.ok ? answer.plan.legs[0]!.say.now : null;
    };
    expect(first()).toBe('Somebody is on the runway: it waits above');
    f.sky.island.remove('b');
    expect(first()).toBe('Coming down to the runway');
  });

  it('is left for another one before the tanks are too low to wait', () => {
    const f = new Airfield(defs, country);
    const at = strip('east-runway');
    f.put('utility-plane', 'b', at, { out: 0, stands: true });
    f.put('carrier-jet', 'a', at, { out: 4000, fuel: 0.1 });
    expect(f.sky.plan('a', landOn(at))).toMatchObject({ ok: false, reason: 'Somebody is on the runway, and it has not the fuel to wait any longer.', instead: { kind: 'reach', at: { id: 'west-runway' }, arrive: 'stop' } });
  });

  it('is not taken off from while somebody stands on it, and is once they are gone', () => {
    const f = new Airfield(defs, country);
    const at = strip('east-runway');
    f.put('utility-plane', 'b', at, { out: -900, stands: true });
    f.put('carrier-jet', 'a', at, { out: 100, stands: true });
    const pilot = f.auto('a', landOn(strip('west-runway')));
    const { words, look } = told(pilot);
    const began = f.lie('a', at).left;
    f.sky.run(60, look);
    expect(words).toEqual(['Somebody is on the runway: it waits']);
    expect(Math.abs(f.lie('a', at).left - began)).toBeLessThan(1);
    f.sky.island.remove('b');
    f.sky.run(60, look);
    expect(words).toContain('Taking off');
    expect(f.sky.state('a').landed).toBe(false);
  }, 300_000);

  it('is stopped on by whoever gets no faster', () => {
    const f = new Airfield(defs, country);
    const at = strip('east-runway');
    const v = f.put('carrier-jet', 'a', at, { out: 100, stands: true });
    const { length } = v.parts;
    const pilot = f.auto('a', landOn(strip('west-runway')));
    const { words, look } = told(pilot);
    let fastest = 0;
    f.sky.run(200, () => {
      look();
      fastest = Math.max(fastest, f.over('a').speed);
      // (Its engine is ill.)
      for (const m of v.parts.flatMap((p) => p.modules)) if (m.type === 'airEngine') m.n1 = Math.min(m.n1, 0.45);
    });
    expect(fastest).toBeGreaterThan(15);
    expect(words).toContain('It gets no faster and stops.');
    expect(pilot.end?.kind).toBe('failed');
    expect(f.sky.vessel('a')?.parts.length).toBe(length);
    expect(f.over('a').speed).toBeLessThan(0.5);
    expect(f.lie('a', at).ahead).toBeGreaterThan(0);
  }, 300_000);

  it('is stopped on before whoever comes on to it', () => {
    const f = new Airfield(defs, country);
    const at = strip('east-runway');
    f.put('utility-plane', 'b', at, { out: -900, off: 70, stands: true });
    f.put('carrier-jet', 'a', at, { out: 100, stands: true });
    const pilot = f.auto('a', landOn(strip('west-runway')));
    const { words, look } = told(pilot);
    f.sky.run(60, () => {
      look();
      if (f.over('a').speed < 40 || f.lie('b', at).off < 60) return;
      f.sky.island.remove('b');
      f.put('utility-plane', 'b', at, { out: -900, stands: true });
    });
    expect(words).toEqual(['Taking off', 'Somebody is on the runway: it stops.', 'Somebody is on the runway: it waits']);
    expect(f.over('a').speed).toBeLessThan(0.5);
    expect(f.lie('a', at).left - f.lie('b', at).left).toBeGreaterThan(40);
  }, 300_000);

  /** From anywhere it may turn in to the glide path: beside it, over or under it, with any weight, and its nose not quite along it. */
  function comesIn(k: number): { vehicle: (typeof PLANES)[number]; at: PlaceRef; begins: Begins } {
    const spread = (step: number, n: number): number => ((k * step) % n) / (n - 1);
    const vehicle = PLANES[k % 2]!;
    const jet = vehicle === 'carrier-jet';
    return {
      vehicle,
      at: strip(k % 4 < 2 ? 'east-runway' : 'west-runway', k % 8 < 4 ? 'start' : 'end'),
      begins: {
        out: (jet ? 3500 : 2200) + 1500 * spread(7, 25), off: (jet ? 400 : 250) * (2 * spread(11, 25) - 1), over: 60 * spread(3, 25) - 30,
        speed: (jet ? 72 : 34) + 8 * spread(13, 25), askew: 0.4 * spread(17, 25) - 0.2, fuel: 0.3 + 0.7 * spread(19, 25),
      },
    };
  }

  const HUNDRED = [0, 1, 2, 3];
  const first: boolean[] = [];
  it.each(HUNDRED)('takes whoever comes in to it, and whoever misses it flies on and comes again: %i', (part) => {
    for (let k = part * 25; k < part * 25 + 25; k++) {
      const { vehicle, at, begins } = comesIn(k);
      const f = new Airfield(defs, country);
      const { length } = f.put(vehicle, 'a', at, begins).parts;
      const pilot = f.auto('a', landOn(at));
      f.sky.run(LONG);
      expect(stands(f, pilot, at, length), `${k}: ${vehicle} ${JSON.stringify(begins)} ${JSON.stringify(pilot.end)} ${pilot.legs.join()}`).toBe(true);
      first.push(!pilot.legs.includes('cruise'));
    }
  }, 600_000);

  it('is reached at the first try ninety-eight times in a hundred', () => {
    expect(first).toHaveLength(100);
    expect(first.filter(Boolean).length).toBeGreaterThanOrEqual(98);
  });
});

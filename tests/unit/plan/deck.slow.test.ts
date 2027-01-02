/** Aircraft and a ship under way in a moderate sea: into a wire of her deck, round again when none holds, and off one of her catapults. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { HookModuleState } from '@/core/contracts/machines';
import type { Goal, PlaceRef } from '@/core/contracts/plan';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { onWheels } from '../../../tools/plan/ground';
import { loadLibrary, PILOT, TICK0 } from '../sim-island/helpers';
import { act, board, harbour, type Harbour, ship } from '../sim-modules/harbour';
import { Airfield, type Begins } from './airfield';
import type { Pilot } from './sky';

const JET = 'carrier-jet';
const DECK: PlaceRef = { kind: 'craft', craft: 'cv', drive: 'strip' };
const LAND: Goal = { kind: 'reach', at: DECK, arrive: 'stop' };
/** Of the waves of the place, where 1 is a significant height of 1.7 m. */
const MODERATE = 1.5;
const LAG = 36; // ticks, 300 ms
const TIME = 1500;

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadLibrary();
});

/** A ship that does 12 m/s to the north, and has for so many ticks. */
function atSea(ticks: number, swell = MODERATE): { h: Harbour; f: Airfield } {
  const h = harbour(defs, swell, 4000, false);
  const f = new Airfield(h.defs, h, [ship(h, 'fleet-carrier', 'cv', { x: 0, y: 3000, heading: 0, speed: 12 })]);
  const { island } = f.sky;
  board(island, 'cv', 'cap');
  act(h, island, 'cap', 'cruise', 12);
  act(h, island, 'cap', 'heading', 0);
  for (let i = 0; i < ticks; i++) island.step();
  return { h, f };
}

const hookOf = (f: Airfield): HookModuleState => f.sky.vessel('a')!.parts.flatMap((p) => p.modules).find((m): m is HookModuleState => m.type === 'hook')!;

interface Landing {
  pilot: Pilot;
  /** It stands on the deck, whole, with a wire having held it. */
  stands: boolean;
  /** No wire, or a pass broken off before. */
  rounds: string[];
}

function comeDown(f: Airfield, parts: number, each?: () => void): Landing {
  const pilot = f.auto('a', LAND);
  let caught = false;
  const rounds: string[] = [];
  let was = '';
  f.sky.run(TIME, () => {
    if (!f.sky.vessel('a')) return;
    each?.();
    caught ||= hookOf(f).engaged !== null;
    const say = pilot.record.leg?.say ?? '';
    if (say !== was && say.endsWith('it goes round again.')) rounds.push(say);
    was = say;
  });
  const v = f.sky.vessel('a');
  const stands = caught && pilot.end?.kind === 'done' && v?.parts.length === parts && Math.abs(f.lie('a', DECK).height) < 5 && f.lie('a', DECK).speed < 1;
  return { pilot, stands, rounds };
}

/** From anywhere near the glide path, and at any moment of the swell. */
function comesIn(k: number): { ticks: number; begins: Begins } {
  const spread = (step: number, n: number): number => ((k * step) % n) / (n - 1);
  return {
    ticks: 600 + Math.round(2400 * spread(7, 25)) + 37 * Math.floor(k / 25),
    begins: { out: 2800 + 1200 * spread(11, 25), off: 200 * spread(3, 25) - 100, over: 40 * spread(13, 25) - 20, speed: 71 + 7 * spread(17, 25), askew: 0.2 * spread(19, 25) - 0.1, fuel: 0.15 + 0.45 * spread(9, 25) },
  };
}

describe.each([
  { line: 'at once', late: 0, least: 95 },
  { line: 'after 300 ms', late: LAG, least: 91 },
])('an aircraft that hears its pilot $line', ({ late, least }) => {
  const first: boolean[] = [];
  it.each([0, 1, 2, 3])('is held by a wire of a deck that moves, or flies on and comes again: %i', (part) => {
    for (let k = part * 25; k < part * 25 + 25; k++) {
      const { ticks, begins } = comesIn(k);
      const { f } = atSea(ticks);
      f.sky.late = late;
      const { length } = f.put(JET, 'a', DECK, begins).parts;
      const { pilot, stands, rounds } = comeDown(f, length);
      expect(stands, `${k}: ${JSON.stringify(begins)} ${JSON.stringify(pilot.end)} ${pilot.legs.join()} ${rounds.join(' ')}`).toBe(true);
      first.push(rounds.length === 0);
    }
  }, 900_000);

  it(`has a wire at the first try ${least} times in a hundred`, () => {
    expect(first).toHaveLength(100);
    expect(first.filter(Boolean).length).toBeGreaterThanOrEqual(least);
  });
});

describe('a ship with a flight deck', () => {
  it.each([0.4, 0.08])('sees an aircraft that no wire holds fly on, and come again: %f of a full load', (fuel) => {
    const { f } = atSea(900);
    const { length } = f.put(JET, 'a', DECK, { out: 3000, fuel }).parts;
    let low = Infinity;
    let missed = false;
    // (Its hook is stuck the first time.)
    const { stands, rounds, pilot } = comeDown(f, length, () => {
      const { height, left } = f.lie('a', DECK);
      if (!missed) hookOf(f).down = false;
      else if (left < 0) low = Math.min(low, height);
      missed ||= pilotSays(f).startsWith('No wire');
    });
    expect(rounds[0]).toBe('No wire held it: it goes round again.');
    expect(low).toBeGreaterThan(0);
    expect(stands, JSON.stringify(pilot.end)).toBe(true);
  }, 300_000);

  it('has nobody land on it while somebody stands there, and has them once the deck is free', () => {
    const { f } = atSea(900);
    const { length } = f.put(JET, 'b', DECK, { out: 3000, fuel: 0.4 }).parts;
    const first = f.auto('b', LAND);
    f.sky.run(200);
    expect(first.end).toEqual({ kind: 'done' });
    f.put(JET, 'a', DECK, { out: 3000, fuel: 0.4 });
    const pilot = f.auto('a', LAND);
    let low = Infinity;
    f.sky.run(200, () => {
      low = Math.min(low, f.lie('a', DECK).height);
    });
    expect(pilot.record.leg?.say).toBe('Somebody is on the deck: it waits above');
    expect(low).toBeGreaterThan(100);
    expect(f.sky.vessel('b')?.parts.length).toBe(length);
    f.sky.island.remove('b');
    f.sky.run(TIME);
    expect(pilot.end).toEqual({ kind: 'done' });
    expect(f.lie('a', DECK).speed).toBeLessThan(1);
  }, 300_000);

  it.each([250, 600])('takes one of two that come down %i m apart, and sends the other round', (apart) => {
    const { f } = atSea(900);
    const { length } = f.put(JET, 'b', DECK, { out: 3000, fuel: 0.4 }).parts;
    f.put(JET, 'a', DECK, { out: 3000 + apart, fuel: 0.4 });
    const [first, second] = [f.auto('b', LAND), f.auto('a', LAND)];
    const words = new Set<string>();
    f.sky.run(200, () => words.add(second.record.leg?.say ?? ''));
    expect(first.end).toEqual({ kind: 'done' });
    expect(words).toContain('Somebody is on the deck: it goes round again.');
    expect(second.end).toBeNull();
    expect(['a', 'b'].map((id) => f.sky.vessel(id)?.parts.length)).toEqual([length, length]);
    expect(f.lie('a', DECK).height).toBeGreaterThan(100);
  }, 300_000);

  it('is where one that circles at sea comes down when its tanks run low', () => {
    const { f } = atSea(900);
    const { length } = f.put(JET, 'a', DECK, { out: 6000, off: 1000, over: 300, fuel: 0.3 }).parts;
    const pilot = f.auto('a', { kind: 'hold', seconds: null });
    f.sky.run(TIME);
    expect(pilot.end).toEqual({ kind: 'done' });
    expect(f.sky.vessel('a')?.parts.length).toBe(length);
    expect(f.lie('a', DECK).speed).toBeLessThan(1);
    expect(Math.abs(f.lie('a', DECK).height)).toBeLessThan(5);
  }, 300_000);

  it('shoots one off, and has it back', () => {
    const { h, f } = atSea(900);
    const jet = onCatapult(h, f, 'c1');
    const { stands, pilot } = comeDown(f, jet);
    expect(pilot.legs).toEqual(['catapult', 'cruise', 'final', 'touch']);
    expect(stands).toBe(true);
    expect(f.sky.refused).toEqual([]);
  }, 300_000);

  it('shoots one off while another stands right beside it', () => {
    const { h, f } = atSea(900);
    onCatapult(h, f, 'c1');
    onCatapult(h, f, 'c1', 'b', -16);
    const pilot = f.auto('a', { kind: 'reach', at: { kind: 'point', body: 'earth', lat: 0.33, lon: -2.71 }, arrive: 'hold' });
    f.sky.run(60);
    expect(pilot.end).toBeNull();
    expect(f.lie('a', DECK).height).toBeGreaterThan(60);
  }, 300_000);
});

const pilotSays = (f: Airfield): string => f.sky.pilots[0]?.record.leg?.say ?? '';

/** An aircraft stands at the beginning of a catapult, its launch bar over the shuttle, or so many m to the right of there. Its parts. */
function onCatapult({ defs: lib }: Harbour, f: Airfield, id: string, craft = 'a', aside = 0): number {
  const { island } = f.sky;
  const cv = f.sky.vessel('cv')!;
  const [from, to] = Object.values(lib.parts).flatMap((p) => p.form?.drive ?? []).find((d) => d.id === id)!.axis!.map(v3.fromTuple);
  const along = v3.normalize(v3.sub(to!, from!));
  const { v, lowest } = onWheels(lib, JET, TICK0, craft, PILOT, 1);
  const bar = v.parts.flatMap((p) => p.def.modules).find((m) => m.type === 'launchBar')!;
  const at = v3.addScaled(v3.addScaled(v3.addScaled(from!, v3.unitZ(), 0.02 - lowest), along, -bar.at[1]), v3.cross(along, v3.unitZ()), aside);
  v.q = quat.normalize(quat.mul(cv.q, quat.fromBasis(v3.cross(along, v3.unitZ()), along, v3.unitZ())));
  v.r = v3.add(cv.r, quat.rotate(cv.q, at));
  v.v = v3.add(cv.v, quat.rotate(cv.q, v3.cross(cv.w, at)));
  v.w = quat.rotateInv(v.q, quat.rotate(cv.q, cv.w));
  island.add(v);
  for (let i = 0; i < 240; i++) island.step();
  return v.parts.length;
}

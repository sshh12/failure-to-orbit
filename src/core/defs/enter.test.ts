/** Where everybody begins, as an operator states it. */
import { describe, expect, it } from 'vitest';
import type { PlaceDef, WorldDefs } from '../contracts/things';
import { enterRules } from './enter';

const place = (id: string, fallback: string | null): PlaceDef => ({ id, fallback }) as PlaceDef;
const PLACES = { deck: place('deck', 'quay'), quay: place('quay', null) };
const world = (...there: ('deck' | 'quay')[]): WorldDefs => ({ routes: {}, roster: {}, places: Object.fromEntries(there.map((id) => [id, PLACES[id]])), waiting: { deck: 'the vehicle "ship"' } });
const read = (stated: unknown, w = world('deck', 'quay')) =>
  enterRules(stated, PLACES, w, (what) => {
    throw new Error(what);
  });

describe('the rules of coming in', () => {
  it('begin where the file says, or at what stands in for it while that waits for its ship', () => {
    const stated = { start: 'deck', again: 10, reach: 5 };
    expect(read(stated)).toEqual(stated);
    expect(read(stated, world('quay')).start).toBe('quay');
    expect(() => read(stated, world())).toThrow(/nobody can begin at "deck"/);
  });

  it('refuse a place that is none, and numbers that mean nothing', () => {
    expect(() => read({ start: 'constructor', again: 10, reach: 5 })).toThrow(/"start"/);
    expect(() => read({ start: 'deck', again: -1, reach: 5 })).toThrow(/"again"/);
    expect(() => read({ start: 'deck', again: 10, reach: 0 })).toThrow(/"reach"/);
    expect(() => read(undefined)).toThrow(/an object/);
  });
});

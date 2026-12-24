import { describe, expect, it } from 'vitest';
import type { PlaceDef } from '@/core/contracts/things';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { Spot } from '@/sim/world/roster';
import { arriveAt, type Arrival, type Arriving } from '@/universe/places';
import { DECK, R, hillside, lab, plan, type Lab } from './lab';

type Stood = Extract<Arrival, { spot: Spot }>;

/** A door that people come in by, one after the other, and stay where they are put. */
function door(l: Lab, about: Partial<Arriving> = {}): { come(at: string): Arrival | null; people: Stood[] } {
  const people: Stood[] = [];
  const who: Arriving = {
    may: () => true,
    crowded: (spot, reach) => people.some((p) => JSON.stringify(p.spot.frame) === JSON.stringify(spot.frame) && v3.dist(p.spot.p, spot.p) < reach),
    clear: () => true,
    ...about,
  };
  return {
    people,
    come: (at) => {
      const arrival = arriveAt(l.defs.world!, l.roster, at, 'quay', who);
      if (arrival && 'spot' in arrival) people.push(arrival);
      return arrival;
    },
  };
}
const where = (a: Arrival | null): string => (a === null ? 'nowhere' : 'wait' in a ? `wait for ${a.wait}` : `${a.place} ${a.i}`);

describe('coming in', () => {
  it('ten people who open the same link stand side by side on the deck, the next one on the quay', () => {
    const d = door(lab());
    for (let i = 0; i < 10; i++) expect(where(d.come('deck'))).toBe(`deck ${i}`);
    const at = d.people.map((p) => p.spot.p);
    for (const [i, p] of at.entries()) {
      expect(d.people[i]!.spot.frame).toEqual({ kind: 'part', craft: 'ferry-1#0', part: 'hull' });
      expect(p.z).toBe(DECK);
      for (const q of at.slice(i + 1)) expect(v3.dist(p, q)).toBeGreaterThan(0.8);
    }
    expect(d.people[0]!.spot.ahead).toEqual({ x: 0, y: 1, z: 0 });
    expect(where(d.come('deck'))).toBe('quay 0');
  });

  it('a spot is somebody else\'s again as soon as its first owner has walked off', () => {
    const d = door(lab());
    d.come('deck');
    d.come('deck');
    d.people.shift();
    expect(where(d.come('deck'))).toBe('deck 0');
  });

  it('stands on the ground, upright, and looks the way the place does', () => {
    const { spot } = door(lab()).come('quay') as Stood;
    const p = v3.normalize(spot.p);
    expect(v3.len(spot.p) - R).toBeCloseTo(hillside(p), 6);
    expect(v3.angle(spot.up, p)).toBeLessThan(1e-12);
    const here = plan(p);
    const there = plan(v3.normalize(v3.addScaled(spot.p, spot.ahead, 100)));
    expect(there.e - here.e).toBeCloseTo(100, 1);
    expect(there.n - here.n).toBeCloseTo(0, 1);
  });

  it('does not come in where something stands in the way', () => {
    const blocked: Vec3 = { x: -3, y: 10, z: DECK };
    expect(where(door(lab(), { clear: (s) => v3.dist(s.p, blocked) > 2 }).come('deck'))).toBe('deck 2');
  });

  it('comes in at the next place while the ship is lost, and where they may', () => {
    const l = lab();
    l.slots.set('ferry-1/0', { entry: 'ferry-1', k: 0, n: 1, state: 'away', sinceUpMs: 0 });
    expect(where(door(l).come('deck'))).toBe('quay 0');
    const mine = (p: PlaceDef): boolean => p.for === 'anyone';
    expect(where(door(lab(), { may: mine }).come('hop'))).toBe('quay 0');
    expect(where(door(lab()).come('hop'))).toBe('hop 0');
  });

  it('comes in where everybody begins when the link names no place there is', () => {
    for (const link of ['atlantis', 'constructor', '__proto__', '']) expect(where(door(lab()).come(link)), link).toBe('quay 0');
  });

  it('waits for the ground of a place, and does not for a deck', () => {
    const l = lab();
    const quay = plan(v3.normalize((door(l).come('quay') as Stood).spot.p));
    l.ground = null;
    const d = door(l);
    const answer = d.come('quay') as Extract<Arrival, { wait: string }>;
    expect(answer).toMatchObject({ wait: 'ground', body: 'home' });
    // What has to be loaded is said: the spot they will stand on.
    expect(Math.hypot(plan(answer.dir).e - quay.e, plan(answer.dir).n - quay.n)).toBeLessThan(1e-3);
    expect(where(d.come('deck'))).toBe('deck 0');
  });

  it('is told so when there is no room anywhere', () => {
    const d = door(lab());
    for (let i = 0; i < 3; i++) d.come('quay');
    expect(where(d.come('quay'))).toBe('nowhere');
  });

  it('a place in a town turns with the town, and is not there before it', () => {
    const l = lab();
    expect(where(door(l).come('town'))).toBe('quay 0');
    const site = { body: 'home', lat: 0.7, lon: -1.2, heading: 0 };
    l.towns.set('town-1', site);
    const first = (door(l).come('town') as Stood).spot;
    l.towns.set('town-1', { ...site, heading: Math.PI / 2 });
    const turned = (door(l).come('town') as Stood).spot;
    expect(v3.angle(first.ahead, turned.ahead)).toBeCloseTo(Math.PI / 2, 4);
    const middle = v3.scale(v3.normalize({ x: Math.cos(0.7) * Math.cos(-1.2), y: Math.cos(0.7) * Math.sin(-1.2), z: Math.sin(0.7) }), v3.len(first.p));
    for (const s of [first, turned]) expect(v3.dist(s.p, middle)).toBeCloseTo(Math.hypot(10, 20), 1);
  });
});

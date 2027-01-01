/** A car without a driver among others on level land: how it comes to its stand, what it does about who is in its way, and what it says when it cannot go. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { Goal, SeenThing } from '@/core/contracts/plan';
import type { TerrainProvider } from '@/core/contracts/terrain';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { signed } from '@/plan/laws/path';
import { countryDefs, DEG, landOf, type Place, placeOf } from './country';
import { along, type Stand, standing, Yard } from './yard';

/** Far from every road, m east of the site. */
const FIELD = -3000;
const NORTH = 0;

let defs: DefLibrary;
let land: TerrainProvider;
let port: Place;
beforeAll(async () => {
  defs = await countryDefs();
  land = landOf(defs);
  port = placeOf(defs);
});

const at = (east: number, north: number): Vec3 => port.at(FIELD + east, north);
const flat = (p: Vec3): [number, number] => {
  const [e, n] = port.flat(p);
  return [e - FIELD, n];
};
const goTo = ({ p, heading }: { p: Vec3; heading?: number }): Goal => {
  const up = v3.normalize(p);
  return { kind: 'reach', at: { kind: 'point', body: 'earth', lat: Math.asin(up.z), lon: Math.atan2(up.y, up.x), ...(heading !== undefined && { heading }) }, arrive: 'stop' };
};
/** Cars in the field, the first of them one that is given goals. */
function field(...cars: Stand[]): Yard {
  return new Yard(defs, land, 'earth', cars.map((stand, i) => standing(defs, land, 'earth', 'jeep', stand, i === 0 ? 'car' : `other-${i}`))).rest(2);
}
function expectOn(yard: Yard, to: Stand): void {
  const is = yard.at('car');
  expect(v3.len(v3.reject(v3.sub(is.p, to.p), v3.normalize(to.p)))).toBeLessThan(0.3);
  expect(Math.abs(signed(is.heading - to.heading))).toBeLessThan(3 * DEG);
  expect(is.speed).toBeLessThan(0.05);
}

describe('a car that nobody drives', () => {
  it.each([
    ['6 m behind it', 0, -6, 0, 30],
    ['beside it', 4, 0, 0, 90],
    ['that looks the other way', 0, 30, 180, 90],
    ['round the corner', 40, 60, 90, 60],
  ])('comes onto a stand %s, and its brake is on then', (_, east, north, heading, within) => {
    const yard = field({ p: at(0, 0), heading: NORTH });
    const to = { p: at(east, north), heading: heading * DEG };
    const pilot = yard.sky.auto('car', goTo(to));
    yard.run(within);
    expect(pilot.end).toEqual({ kind: 'done' });
    expectOn(yard, to);
    const station = yard.sky.vessel('car')!.parts.flatMap((p) => p.stations ?? [])[0]!;
    expect(station.controls.values).toContain(255);
  });

  it('drives round whoever stands on its way, and as long as somebody else is on its stand it does not go there', () => {
    const [to, taken] = [{ p: at(0, 80), heading: 0 }, { p: at(30, 80), heading: 0 }];
    const yard = field({ p: at(0, 0), heading: NORTH }, { p: at(0, 40), heading: 90 * DEG }, taken);
    expect(yard.sky.plan('car', goTo(taken))).toMatchObject({ ok: false, reason: 'Something stands there already.' });
    const pilot = yard.sky.auto('car', goTo(to));
    let closest = Infinity;
    yard.run(90, () => (closest = Math.min(closest, v3.dist(yard.at('car').p, yard.at('other-1').p))));
    expect(pilot.end).toEqual({ kind: 'done' });
    expectOn(yard, to);
    expect(closest).toBeGreaterThan(2);
    expect(yard.at('other-1').speed).toBeLessThan(0.05);
  });

  it('stops before somebody on foot, says that it waits, and goes on when they have gone', () => {
    const to = { p: at(0, 100), heading: 0 };
    const yard = field({ p: at(0, 0), heading: NORTH });
    const { sky } = yard;
    const cars = sky.about!;
    const turned = (): ReturnType<typeof quat.identity> => sky.s.system.orientation('earth', sky.island.ut);
    /** Somebody who stands in the way. */
    const person = (): SeenThing => {
      const r = quat.rotate(turned(), at(0.5, 50));
      return { r, v: v3.cross(sky.s.system.spin('earth'), r), q: quat.normalize(quat.mul(turned(), quat.fromTo(v3.unitY(), v3.normalize(at(0, 50))))), box: { at: [0, 0.9, 0], half: [0.3, 0.9, 0.3] }, person: true };
    };
    sky.about = (craft, reach) => [...cars(craft, reach), person()];
    const pilot = sky.auto('car', goTo(to));
    yard.run(40);
    const [, north] = flat(yard.at('car').p);
    expect(north).toBeGreaterThan(40);
    expect(north).toBeLessThan(48);
    expect(yard.at('car').speed).toBeLessThan(0.05);
    expect(pilot.record.leg?.say).toBe('Something is in the way: waiting.');
    yard.run(60);
    expect(pilot.end).toBe(null);
    expect(flat(yard.at('car').p)[1]).toBeLessThan(48);
    sky.about = cars;
    yard.run(60);
    expect(pilot.end).toEqual({ kind: 'done' });
    expectOn(yard, to);
  });

  it('comes to a stop on the spot when it is to stay, however fast it goes', () => {
    const yard = field({ p: at(0, 0), heading: NORTH });
    yard.sky.auto('car', goTo({ p: at(0, 300) }));
    yard.run(20);
    const { p, speed } = yard.at('car');
    expect(speed).toBeGreaterThan(5);
    const pilot = yard.sky.auto('car', { kind: 'hold', seconds: 5 });
    yard.run(20);
    expect(pilot.end?.kind).not.toBe('failed');
    expect(yard.at('car').speed).toBeLessThan(0.05);
    expect(v3.dist(yard.at('car').p, p)).toBeLessThan((speed * speed) / (2 * 0.2 * 9.8) + 5);
  });

  it('turns back to what it has been sent past', () => {
    const yard = field({ p: at(0, 0), heading: NORTH });
    yard.sky.auto('car', goTo({ p: at(0, 300) }));
    yard.run(20);
    const to = { p: at(0, 20), heading: 180 * DEG };
    const pilot = yard.sky.auto('car', goTo(to));
    yard.run(120);
    expect(pilot.end).toEqual({ kind: 'done' });
    expectOn(yard, to);
  });

  it('comes up beside another car and leaves it room', () => {
    const yard = field({ p: at(0, 0), heading: NORTH }, { p: at(0, 60), heading: 0 });
    const pilot = yard.sky.auto('car', { kind: 'meet', with: 'other-1', distance: 0 } as Goal);
    yard.run(60);
    expect(pilot.end).toEqual({ kind: 'done' });
    const off = v3.dist(yard.at('car').p, yard.at('other-1').p);
    expect(off).toBeGreaterThan(4.5);
    expect(off).toBeLessThan(15);
  });

  it('says in one sentence why it does not set out', () => {
    const yard = field({ p: at(0, 0), heading: NORTH }, { p: at(0, 40), heading: NORTH });
    expect(yard.sky.plan('car', goTo({ p: port.at(1400, 0) }))).toMatchObject({ ok: false, reason: 'That place is under water.' });
    expect(yard.sky.plan('car', { kind: 'dock', with: { kind: 'craft', craft: 'other-1' } })).toMatchObject({ ok: false });
    // (20 m over the ground: on the deck of a ship, which may be under way.)
    const aloft = new Yard(defs, land, 'earth', [standing(defs, land, 'earth', 'jeep', { p: port.at(FIELD, 0, 30), heading: NORTH })]);
    expect(aloft.sky.plan('car', goTo({ p: at(0, 400) }))).toMatchObject({ ok: false, reason: 'It stands on a deck: it can only be driven off that by hand.' });
    for (const part of yard.sky.vessel('car')!.parts) part.resources.fill(0.01);
    const answer = yard.sky.plan('car', goTo({ p: at(0, 400) }));
    expect(answer).toMatchObject({ ok: false, reason: expect.stringMatching(/^It has fuel for \d+ m, and it is \d+ m to there\.$/) });
  });
});

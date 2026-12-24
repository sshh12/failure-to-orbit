import { describe, expect, it } from 'vitest';
import type { Motion } from '@/core/contracts/frames';
import { TICKS_PER_SECOND } from '@/core/contracts/net';
import type { RouteDef } from '@/core/contracts/things';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { dirFromLatLon } from '@/sim/frames/bodyFrames';
import { layRoute, sailing, sailingAt, type Route, type Sailing } from '@/sim/world/route';

const DEG = Math.PI / 180;
const YEAR = Math.round(365.25 * 86_400) * TICKS_PER_SECOND;
const QUARTER = 0.25;

/** Corners in metres about a place of a body: any coast, any size of body. */
const line = (radius: number, lat: number, lon: number, corners: [number, number][], turnRadius: number): Route => {
  const points = corners.map(([e, n]) => ({ lat: lat + n / radius / DEG, lon: lon + e / (radius * Math.cos(lat * DEG)) / DEG }));
  const def: RouteDef = { id: 'line', body: 'body', points, turnRadius };
  return layRoute(def, radius);
};
const cornersOf = (radius: number, lat: number, lon: number, corners: [number, number][]): Vec3[] => corners.map(([e, n]) => dirFromLatLon(lat * DEG + n / radius, lon * DEG + e / (radius * Math.cos(lat * DEG))));

const BOX: [number, number][] = [[0, 0], [4000, 0], [4000, -2200], [0, -2200]];
/** Turns both ways, an open corner and a narrow one. */
const BENT: [number, number][] = [[0, 0], [9000, 1000], [15_000, -4000], [9000, -7000], [13_000, -14_000], [-2000, -9000]];
const EARTH = 6_371_000;
const COURSES: { name: string; radius: number; lat: number; lon: number; corners: [number, number][]; turn: number; speed: number }[] = [
  { name: 'a box off a coast', radius: EARTH, lat: 19, lon: -155.6, corners: BOX, turn: 1000, speed: 5 },
  { name: 'turns to both sides, far north', radius: EARTH, lat: 71, lon: 24, corners: BENT, turn: 700, speed: 11.3 },
  { name: 'a small body, where the sea is round', radius: 120_000, lat: -31, lon: 179.98, corners: BENT, turn: 900, speed: 7 },
];

const ahead = (m: Motion): Vec3 => quat.rotate(m.q, { x: 0, y: 1, z: 0 });

/** Metres from the line as a chart has it: the great circles between the corners, or the circle inside a corner that touches both. */
function offTheLine(p: Vec3, corners: Vec3[], radius: number, turn: number): number {
  const n = corners.length;
  const up = v3.normalize(p);
  const rho = turn / radius;
  let best = Infinity;
  for (let i = 0; i < n; i++) {
    const a = corners[i]!;
    const b = corners[(i + 1) % n]!;
    const pole = v3.normalize(v3.cross(a, b));
    const within = v3.dot(v3.cross(a, up), pole) > -1e-12 && v3.dot(v3.cross(up, b), pole) > -1e-12;
    const off = Math.abs(Math.asin(v3.dot(up, pole)));
    if (within) best = Math.min(best, off * radius);
    // The circle in the corner at b: its centre `rho` from both straights, found by walking the bisector.
    const next = v3.normalize(v3.cross(b, corners[(i + 2) % n]!));
    const side = Math.sign(v3.dot(v3.cross(pole, next), b));
    const inner = v3.normalize(v3.reject(v3.scale(v3.add(pole, next), side), b));
    let lo = 0;
    let hi = 1;
    for (let k = 0; k < 60; k++) {
      const mid = (lo + hi) / 2;
      const c = v3.add(v3.scale(b, Math.cos(mid)), v3.scale(inner, Math.sin(mid)));
      if (Math.asin(side * v3.dot(c, pole)) < rho) lo = mid;
      else hi = mid;
    }
    const c = v3.add(v3.scale(b, Math.cos(lo)), v3.scale(inner, Math.sin(lo)));
    if (v3.angle(up, b) < v3.angle(c, b)) best = Math.min(best, Math.abs(v3.angle(up, c) - rho) * radius);
  }
  return best;
}

describe.each(COURSES)('a ship on her route: $name', ({ radius, lat, lon, corners, turn, speed }) => {
  const route = line(radius, lat, lon, corners, turn);
  const chart = cornersOf(radius, lat, lon, corners);
  const ship: Sailing = sailing(route, speed, 0.3);

  it('is on her line to a millimetre after a hundred years, and where the first lap had her', () => {
    const start = 100 * YEAR;
    const step = Math.floor(ship.lap / 997);
    for (let i = 0; i < 1000; i++) {
      const tick = start + i * step;
      const now = sailingAt(ship, tick);
      expect(offTheLine(now.p, chart, radius, turn), `tick ${tick}`).toBeLessThan(1e-3);
      expect(Math.abs(v3.len(now.p) - radius)).toBeLessThan(1e-3);
      expect(v3.dist(now.p, sailingAt(ship, tick % ship.lap).p)).toBeLessThan(1e-3);
    }
  });

  it('makes the speed asked for, all the way round, and her velocity is the way she goes', () => {
    expect(Math.abs(ship.speed / speed - 1)).toBeLessThan(1e-5);
    const seconds = Math.floor(ship.lap / TICKS_PER_SECOND);
    const stride = Math.max(1, Math.floor(seconds / 2000));
    for (let s = 0; s < seconds; s += stride) {
      const tick = 40 * YEAR + s * TICKS_PER_SECOND;
      const a = sailingAt(ship, tick - 6);
      const m = sailingAt(ship, tick);
      const b = sailingAt(ship, tick + 6);
      const made = v3.scale(v3.sub(b.p, a.p), TICKS_PER_SECOND / 12);
      // Where a turn begins, the mean of the twentieth of a second around it is that of a straight and a turn.
      expect(v3.dist(made, m.v)).toBeLessThan((ship.speed ** 2 / turn) * 0.0125 + 1e-4);
      expect(Math.abs(v3.len(m.v) - ship.speed)).toBeLessThan(1e-9);
      expect(v3.angle(ahead(m), m.v)).toBeLessThan(1e-6);
    }
  });

  it('has no step in place, heading or speed where a straight becomes a turn, between ticks as at them', () => {
    // The hardest she turns, in a quarter of a tick; no more than that may lie between two pictures.
    const most = (ship.speed / turn + ship.speed / radius) * (QUARTER / TICKS_PER_SECOND);
    let joins = 0;
    for (const piece of route.pieces) {
      const at = Math.round((piece.from / route.length) * ship.lap) - ship.ahead + 100 * YEAR - ((100 * YEAR) % ship.lap);
      let before = sailingAt(ship, at - 8);
      for (let q = 1; q <= 64; q++) {
        const now = sailingAt(ship, at - 8 + q * QUARTER);
        expect(Math.abs(v3.dist(now.p, before.p) - (ship.speed * QUARTER) / TICKS_PER_SECOND)).toBeLessThan(1e-7);
        expect(v3.angle(ahead(now), ahead(before))).toBeLessThan(most * 1.01 + 1e-9);
        expect(v3.dist(now.v, before.v)).toBeLessThan(ship.speed * most * 1.01 + 1e-7);
        before = now;
      }
      joins++;
    }
    expect(joins).toBe(2 * corners.length);
  });

  it('tells who stands on deck how she turns', () => {
    const h = 30;
    for (let i = 0; i < 200; i++) {
      const tick = 3 * YEAR + Math.floor((i * ship.lap) / 200);
      const a = sailingAt(ship, tick - h);
      const b = sailingAt(ship, tick + h);
      const between = quat.toRotVec(quat.mul(quat.conj(a.q), b.q));
      const rate = v3.scale(between, TICKS_PER_SECOND / (2 * h));
      const said = sailingAt(ship, tick).w;
      const bends = Math.abs(sailingAt(ship, tick - h).w.z - sailingAt(ship, tick + h).w.z) > 1e-9;
      if (!bends) expect(v3.dist(rate, said)).toBeLessThan(1e-6);
    }
  });
});

describe('several ships on one route', () => {
  it('keep their distance for ever', () => {
    const route = line(EARTH, 10, 10, BOX, 1000);
    const first = sailing(route, 5);
    const second = sailing(route, 5, 0.5);
    const half = first.lap / 2;
    for (let i = 0; i < 50; i++) {
      const tick = 100 * YEAR + i * 7919;
      expect(v3.dist(sailingAt(second, tick).p, sailingAt(first, tick + Math.round(half)).p)).toBeLessThan(0.05);
    }
  });
});

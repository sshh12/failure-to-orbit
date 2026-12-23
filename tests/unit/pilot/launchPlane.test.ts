import { describe, expect, it } from 'vitest';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { headingFor, launchWindow, planeOf, planeOver } from '@/pilot/launchPlane';

const RADIUS = 6_371_000;
const pole = { x: 0, y: 0, z: 1 };
const rate = 7.2921e-5;
const SPEED = 7790;
const site = (latitude: number, longitude: number): Vec3 => v3.scale({ x: Math.cos(latitude) * Math.cos(longitude), y: Math.cos(latitude) * Math.sin(longitude), z: Math.sin(latitude) }, RADIUS);
const beside = (r: Vec3, normal: Vec3): number => Math.asin(v3.dot(v3.normalize(r), normal));

describe('the plane of a launch', () => {
  it('a pad passes under an orbit twice a day, once northward and once southward', () => {
    const [latitude, longitude] = [19 * DEG, 0.7];
    const normal = planeOf(51.6 * DEG, 2.1);
    const r = site(latitude, longitude);
    const first = launchWindow({ r, pole, rate, normal, speed: SPEED });
    const second = launchWindow({ r, pole, rate, normal, speed: SPEED, after: first.wait + 60 });
    const third = launchWindow({ r, pole, rate, normal, speed: SPEED, after: second.wait + 60 });
    for (const w of [first, second]) expect(Math.abs(beside(site(latitude, longitude + rate * w.wait), normal))).toBeLessThan(1e-6);
    expect(first.northward).not.toBe(second.northward);
    expect(third.wait - first.wait).toBeCloseTo((2 * Math.PI) / rate, 3);
    const [up, down] = first.northward ? [first, second] : [second, first];
    // The ground turns eastward with the ship, so that its way over the ground is nearer to north and south than the orbit's.
    expect(up.azimuth / DEG).toBeGreaterThan(36);
    expect(up.azimuth / DEG).toBeLessThan(41);
    expect(down.azimuth / DEG).toBeCloseTo(180 - up.azimuth / DEG, 3);
  });

  it('an orbit tilted less than the pad lies from the equator is never overhead: the window is the nearest pass, due east', () => {
    const r = site(28 * DEG, 0);
    const w = launchWindow({ r, pole, rate, normal: planeOf(10 * DEG, 1), speed: SPEED });
    expect(w.offset / DEG).toBeCloseTo(18, 6);
    expect(w.azimuth / DEG).toBeCloseTo(90, 6);
  });

  it('the plane of an inclination over a pad holds the pad, and one that no launch from there reaches is the nearest', () => {
    const r = site(19 * DEG, 1);
    for (const northward of [true, false]) {
      const normal = planeOver(r, pole, 51.6 * DEG, northward);
      expect(Math.acos(normal.z) / DEG).toBeCloseTo(51.6, 6);
      expect(beside(r, normal)).toBeCloseTo(0, 9);
      expect(headingFor(normal, r, { x: 0, y: 0, z: 0 }, SPEED).z > 0).toBe(northward);
    }
    expect(Math.acos(planeOver(r, pole, 5 * DEG).z) / DEG).toBeCloseTo(19, 6);
  });
});

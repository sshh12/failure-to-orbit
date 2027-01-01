/** Ground to stand on while the tiles are on their way (src/terrain/region.ts). */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { v3, type Vec3 } from '@/core/math/vec3';
import { placeAxes, ringDirection } from '@/core/packs';
import { createRegionHeights } from '@/terrain/region';
import { loadLibrary } from '../../../tools/sim/realWorld';
import { FIRM, firmPlace, LateTiles } from '../../support/firmPlace';

const UP = v3.normalize(v3.new(0.3, -0.8, 0.4));
const axes = placeAxes(UP);
let defs: DefLibrary;
let body: string;
let radius: number;
beforeAll(async () => {
  defs = await loadLibrary();
  body = Object.values(defs.sites)[0]!.bodyId;
  ({ radius } = defs.bodies[body]!);
});

/** So many metres east and north of the place. */
const at = (e: number, n = 0): Vec3 => ringDirection(UP, axes, radius, e, n);
/** An island of 40 m with low waves of ground, and the deep sea round it. */
const hills = (dir: Vec3): number => {
  const e = v3.dot(dir, axes.east) * radius;
  const n = v3.dot(dir, axes.north) * radius;
  return Math.max(-3000, 40 + 3 * Math.sin(e / 90) * Math.cos(n / 70) - Math.max(0, Math.hypot(e, n) - 1200) * 0.2);
};
const open = () => {
  const tiles = new LateTiles(defs, (_body, dir) => hills(dir));
  const region = createRegionHeights(tiles.terrain, defs);
  return { tiles, region, terrain: region.terrain };
};

describe('a place whose ground has come before the tiles', () => {
  it('is stood on at once: whoever waits for the planet goes on, and the ground is the true one to some centimetres', async () => {
    const { region, terrain } = open();
    const waits = terrain.loadBody(body, 'page');
    expect(terrain.bodyLoaded(body)).toBe(false);
    region.standOn(firmPlace(defs, body, UP, hills));
    await expect(waits).resolves.toEqual({ ok: true });
    for (let i = 0; i < 200; i++) {
      const dir = at(FIRM * Math.sqrt(i / 200) * Math.cos(i * 2.4), FIRM * Math.sqrt(i / 200) * Math.sin(i * 2.4));
      expect(terrain.residency(body, dir).complete).toBe(true);
      expect(Math.abs(terrain.heightAt(body, dir) - hills(dir))).toBeLessThan(0.1);
      expect(terrain.surfaceKind(body, dir)).toBe('land');
      expect(v3.angle(terrain.normalAt(body, dir, 2), dir)).toBeLessThan(0.1);
    }
  });

  it('holds nobody over land it knows too little of, and lets a ship go over the deep sea', () => {
    const { region, terrain } = open();
    region.standOn(firmPlace(defs, body, UP, hills));
    expect(terrain.residency(body, at(FIRM + 300)).complete).toBe(false);
    expect(terrain.standsIn!(body, at(FIRM + 300))).toBe(false);
    expect(terrain.residency(body, at(20_000)).complete).toBe(true);
    expect(terrain.surfaceKind(body, at(20_000))).toBe('water');
    expect(terrain.residency(body, v3.neg(UP)).complete).toBe(false);
  });

  it('is no further believed than it was found to be the ground itself', () => {
    const { region, terrain } = open();
    region.standOn(firmPlace(defs, body, UP, (dir) => hills(dir) + (v3.angle(dir, UP) * radius > 30 ? 0.9 : 0), 20));
    expect(terrain.residency(body, at(19)).complete).toBe(true);
    expect(terrain.standsIn!(body, at(0, 19))).toBe(true);
    for (const m of [21, 40, 200, 390]) {
      expect(terrain.residency(body, at(m)).complete).toBe(false);
      expect(terrain.standsIn!(body, at(0, m))).toBe(false);
    }
  });

  it('knows no height beyond what the place reaches until the planet is in, and says so', async () => {
    const { tiles, region, terrain } = open();
    region.standOn(firmPlace(defs, body, UP, hills));
    const [here, there] = [at(20_000), v3.neg(UP)];
    expect(terrain.bodyLoaded(body, here)).toBe(true);
    expect(terrain.bodyLoaded(body, there)).toBe(false);
    // (Whoever flies there without asking is told the highest ground there is, never that of a place on the other side.)
    const { max } = terrain.elevationRange(body);
    expect([terrain.heightAt(body, there), terrain.stableHeightAt(body, there, 1)]).toEqual([max, max]);
    const disc = terrain.loadDisc(body, there, 100, 'craft');
    tiles.come();
    await disc;
    expect(terrain.bodyLoaded(body, there)).toBe(true);
    expect(terrain.stableHeightAt(body, there, 1)).toBe(hills(there));
  });

  it('keeps what flies above the ground off it: nowhere does the ground stand higher than is said', () => {
    const { region, terrain } = open();
    region.standOn(firmPlace(defs, body, UP, hills));
    for (let m = 1; m < 30_000; m *= 1.15) for (let a = 0; a < 6; a++) {
      const dir = at(m * Math.cos(a), m * Math.sin(a));
      expect(terrain.stableHeightAt(body, dir, 1) + terrain.stableSurfaceBoundAt(body, dir, 1)!).toBeGreaterThan(hills(dir));
    }
  });

  it('gives way to the tiles round it when they are in, and nobody is moved by it', async () => {
    const { tiles, region, terrain } = open();
    region.standOn(firmPlace(defs, body, UP, hills));
    const before = terrain.heightAt(body, at(30, 20));
    const disc = terrain.loadDisc(body, UP, 5000, 'craft');
    tiles.come();
    await disc;
    expect(terrain.heightAt(body, at(30, 20))).toBe(hills(at(30, 20)));
    expect(Math.abs(terrain.heightAt(body, at(30, 20)) - before)).toBeLessThan(0.1);
    expect(terrain.residency(body, at(FIRM + 300)).complete).toBe(true);
    expect(terrain.heightAt(body, v3.neg(UP))).toBe(hills(v3.neg(UP)));
  });
});

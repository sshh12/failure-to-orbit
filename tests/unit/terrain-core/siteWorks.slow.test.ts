/**
 * The roads, runways and berths of the launch sites on the baked planet: what a jeep, a light plane and a ship with
 * twelve metres of draught meet there, asked of the same height authority the simulation asks.
 */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '../../../src/core/contracts/defs';
import { fsDefSource } from '../../../src/core/defs/fsSource';
import { loadDefs } from '../../../src/core/defs/loader';
import { dirToTile, tileUvToDir } from '../../../src/core/geo/cubeSphere';
import type { Vec3 } from '../../../src/core/math/vec3';
import { bodyStrips, segmentEnds, type Strip } from '../../../src/terrain/earthworks';
import { createFsTileSource } from '../../../src/terrain/fsTileSource';
import { createTerrainProvider, type TerrainAuthority } from '../../../src/terrain/provider';

const TILES = path.resolve('data/tiles');
const SITE = 'ka-lae';
/** A jeep's wheel tracks from the middle of the road, m. */
const TRACK = 0.8;

describe.skipIf(!existsSync(path.join(TILES, 'earth/manifest.json')))('the works of a site on the real ground', () => {
  let defs: DefLibrary;
  let tp: TerrainAuthority;
  let R: number;
  let strips: Strip[];
  const levelled = (): Strip[] => strips.filter((s) => s.blend > 0 && s.source.startsWith(`sites/${SITE}.json earthwork`));
  const point = (s: Strip, e: number, n: number): Vec3 => {
    const u = e / R;
    const v = n / R;
    const w = Math.sqrt(1 - u * u - v * v);
    const { origin: o, east, north } = s.frame;
    return { x: o.x * w + east.x * u + north.x * v, y: o.y * w + east.y * u + north.y * v, z: o.z * w + east.z * u + north.z * v };
  };
  /** Points along a strip `side` metres to the left of its line, about every `step` metres. */
  const along = (s: Strip, side: number, step: number): { d: Vec3; s: number }[] => {
    const out: { d: Vec3; s: number }[] = [];
    let at = 0;
    let next = 0;
    for (let i = 0; i < s.count; i++) {
      const [ax, ay, bx, by] = segmentEnds(s, i);
      const L = Math.hypot(bx - ax, by - ay);
      const tx = (bx - ax) / L;
      const ty = (by - ay) / L;
      for (; next < at + L; next += step) out.push({ d: point(s, ax + tx * (next - at) - ty * side, ay + ty * (next - at) + tx * side), s: next });
      at += L;
    }
    return out;
  };
  const load = async (d: Vec3, r: number): Promise<void> => {
    const got = await tp.loadDisc('earth', d, r, 'test');
    expect(got.ok).toBe(true);
  };
  /** Heights of the collision surface along a line, the ground under it loaded as a driver's would be. */
  const profile = async (line: { d: Vec3; s: number }[]): Promise<number[]> => {
    const out: number[] = [];
    const chunk = 4000;
    for (let i = 0; i < line.length; i += chunk) {
      const part = line.slice(i, i + chunk);
      await load(part[part.length >> 1]!.d, (part[part.length - 1]!.s - part[0]!.s) / 2 + 60);
      for (const p of part) out.push(tp.heightAt('earth', p.d));
    }
    return out;
  };

  beforeAll(async () => {
    defs = await loadDefs(fsDefSource());
    R = defs.bodies['earth']!.radius;
    tp = await createTerrainProvider(defs, createFsTileSource(TILES), { bodies: ['earth'], fieldAtLoad: false });
    strips = bodyStrips(defs.bodies['earth']!, Object.values(defs.sites));
  }, 120_000);

  it('a jeep drives every road end to end: no bump over 3 cm in 3 m, no grade over 8 %', async () => {
    const roads = levelled().filter((s) => s.def.kind === 'ribbon' && s.mode === 'both');
    expect(roads.length).toBeGreaterThan(5);
    const step = 0.5;
    for (const s of roads) {
      let bump = 0;
      let bumpAt = 0;
      let grade = 0;
      let gradeAt = 0;
      let tilt = 0;
      let tiltAt = 0;
      const sides = [];
      for (const side of [-TRACK, TRACK]) {
        const line = along(s, side, step);
        const h = await profile(line);
        sides.push(h);
        for (let i = 3; i + 3 < h.length; i++) {
          const b = Math.abs(h[i]! - (h[i - 3]! + h[i + 3]!) / 2);
          if (b > bump) [bump, bumpAt] = [b, line[i]!.s];
        }
        for (let i = 0; i + 20 < h.length; i++) {
          const g = Math.abs(h[i + 20]! - h[i]!) / (20 * step);
          if (g > grade) [grade, gradeAt] = [g, line[i]!.s];
        }
      }
      for (let i = 0; i < sides[0]!.length; i++) {
        const t = Math.abs(sides[0]![i]! - sides[1]![i]!) / (2 * TRACK);
        if (t > tilt) [tilt, tiltAt] = [t, i * step];
      }
      console.log(`[road] ${s.def.id}: ${(s.length / 1000).toFixed(2)} km, bump ${(bump * 100).toFixed(1)} cm at ${bumpAt.toFixed(0)} m, grade ${(grade * 100).toFixed(1)} % at ${gradeAt.toFixed(0)} m, crossfall ${(tilt * 100).toFixed(1)} % at ${tiltAt.toFixed(0)} m`);
      expect(bump, s.source).toBeLessThan(0.03);
      expect(grade, s.source).toBeLessThan(0.08);
      expect(tilt, s.source).toBeLessThan(0.08);
    }
  }, 180_000);

  it('a light plane has runways of 1,800 m and more, straight and even to 1 cm, no steeper than 1 %', async () => {
    const runways = levelled().filter((s) => s.def.markings?.kind === 'runway');
    expect(runways.length).toBe(2);
    for (const s of runways) {
      expect(s.length).toBeGreaterThanOrEqual(1800);
      for (const side of [-s.half + 1, 0, s.half - 1]) {
        const line = along(s, side, 5);
        const h = await profile(line);
        const g = (h[h.length - 1]! - h[0]!) / (line[line.length - 1]!.s - line[0]!.s);
        expect(Math.abs(g)).toBeLessThan(0.01);
        for (let i = 0; i < h.length; i++) expect(Math.abs(h[i]! - h[0]! - g * line[i]!.s)).toBeLessThan(0.01);
      }
    }
  }, 60_000);

  it('a ship of 12 m draught lies at every berth with two metres and more under its keel', async () => {
    const sea = defs.bodies['earth']!.ocean!.seaLevel;
    const berths = levelled().filter((s) => s.mode === 'cut' && s.def.kind === 'area');
    expect(berths.length).toBe(2);
    for (const s of berths) {
      for (let side = -s.half + 1; side < s.half; side += 6) {
        for (const h of await profile(along(s, side, 6))) expect(h).toBeLessThan(sea - 14);
      }
      const mid = along(s, 0, s.length / 2)[1]!.d;
      expect(tp.surfaceKind('earth', mid)).toBe('water');
    }
  }, 60_000);

  it('what is drawn is what is hit, on the paving, on the batters and on the dredged sea floor', async () => {
    const level = defs.bodies['earth']!.terrain!.maxRenderLevel;
    let checked = 0;
    for (const s of levelled()) {
      for (const side of [0, s.edge + s.blend / 2]) {
        const line = along(s, side, Math.max(40, s.length / 6));
        for (const p of line) {
          const key = dirToTile(p.d, level).key;
          await tp.prepareTile('earth', key);
          await load(p.d, 60);
          const g = tp.bakeGeometry('earth', key);
          for (const [i, j] of [[5, 9], [32, 32], [60, 41]] as const) {
            expect(Math.abs(tp.heightAt('earth', tileUvToDir(key, i / 64, j / 64)) - g.heights[j * 65 + i]!)).toBeLessThan(2e-3);
            checked++;
          }
        }
      }
    }
    expect(checked).toBeGreaterThan(200);
  }, 180_000);

  it('says what lies under a wheel: asphalt on the road, gravel beside it, concrete at a pad, the land beyond, the sea floor', async () => {
    const road = levelled().find((s) => s.def.kind === 'ribbon' && s.def.markings?.kind === 'road' && s.length > 1000)!;
    const on = (side: number): Vec3 => along(road, side, 700)[1]!.d;
    await load(on(0), 100);
    expect(tp.surfaceAt('earth', on(0)).id).toBe('asphalt');
    expect(tp.surfaceAt('earth', on(road.half + 0.5)).id).toBe('gravel');
    expect(['asphalt', 'gravel', 'concrete']).not.toContain(tp.surfaceAt('earth', on(road.edge + 200)).id);
    expect(tp.surfaceAt('earth', on(0)).rollingResistance).toBeLessThan(tp.surfaceAt('earth', on(road.edge + 200)).rollingResistance);
    const pad = strips.find((s) => s.source.includes('pad') && s.def.surface === 'concrete')!;
    const centre = along(pad, 0, pad.length / 2)[1]!.d;
    await load(centre, 50);
    expect(tp.surfaceAt('earth', centre).id).toBe('concrete');
    const berth = levelled().find((s) => s.mode === 'cut')!;
    const deep = along(berth, 0, berth.length / 2)[1]!.d;
    await load(deep, 50);
    expect(tp.surfaceAt('earth', deep).id).toBe('sea-floor');
  }, 60_000);
});

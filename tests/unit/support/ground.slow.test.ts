/** Wheels on the real planet: on the runway, and across the open country beside it. */
import { existsSync } from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { FrameSource } from '@/core/contracts/frames';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { latLonToDir } from '@/core/geo/cubeSphere';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { surfaceIndex } from '@/sim/support/set';
import { groundOf, StepSupport } from '@/sim/support/world';
import { createFsTileSource } from '@/terrain/fsTileSource';
import { createTerrainProvider, type TerrainAuthority } from '@/terrain/provider';
import { timed } from '../../support/speed';
import { LEAN, newHit, query } from './scene';

const TILES = path.resolve('data/tiles');

describe.skipIf(!existsSync(path.join(TILES, 'earth/manifest.json')))('a wheel on the ground of the launch site', () => {
  let defs: DefLibrary;
  let terrain: TerrainAuthority;
  let site: Vec3;
  let world: StepSupport;
  const frames: FrameSource = { at: (ref) => (ref.kind === 'body' ? { o: v3.zero(), r: LEAN, v: v3.zero(), w: v3.new(0, 0, 7.292e-5) } : null) };
  const begin = (tick: number): void => world.begin(tick / 120, groundOf(terrain, defs.bodies['earth']!, defs.surfaces, null));

  beforeAll(async () => {
    defs = await loadDefs(fsDefSource());
    terrain = await createTerrainProvider(defs, createFsTileSource(TILES), { bodies: ['earth'], fieldAtLoad: false });
    const at = Object.values(defs.sites).find((s) => s.bodyId === 'earth')!.location;
    site = latLonToDir(at.latDeg * DEG, at.lonDeg * DEG);
    expect((await terrain.loadDisc('earth', site, 1500, 'test')).ok).toBe(true);
    world = new StepSupport(frames, 1000);
  });

  it('meets the surface that is drawn, from whichever way the strut leans', () => {
    const R = defs.bodies['earth']!.radius;
    const east = v3.normalize(v3.cross(v3.unitZ(), site));
    const north = v3.cross(site, east);
    const hit = newHit();
    let met = 0;
    let steepest = 0;
    let worst = 0;
    for (let k = 0; k < 4000; k++) {
      if (k % 50 === 0) begin(k);
      const e = -1300 + 0.65 * k;
      const d = v3.normalize(v3.addScaled(v3.addScaled(site, east, e / R), north, (300 * Math.sin(k / 300)) / R));
      const top = v3.scale(d, R + terrain.heightAt('earth', d) + 0.6);
      const lean = v3.normalize(v3.addScaled(v3.addScaled(v3.neg(d), east, 0.2 * Math.sin(k)), north, 0.2 * Math.cos(1.3 * k)));
      if (!world.cast(query({ from: quat.rotate(LEAN, top), dir: quat.rotate(LEAN, lean), reach: 2, baseline: 0.3 }), hit)) continue;
      met++;
      const p = quat.rotateInv(LEAN, hit.at);
      worst = Math.max(worst, Math.abs(v3.len(p) - R - terrain.heightAt('earth', v3.normalize(p))));
      steepest = Math.max(steepest, Math.acos(Math.min(1, v3.dot(quat.rotateInv(LEAN, hit.n), d))) / DEG);
      expect(hit.surface).toBe(surfaceIndex(defs.surfaces, terrain.surfaceAt('earth', v3.normalize(p)).id));
    }
    console.log(`met ${met} of 4000, the worst ${(worst * 1000).toFixed(1)} mm off the surface, slopes to ${steepest.toFixed(0)} degrees`);
    expect(met).toBe(4000);
    expect(worst).toBeLessThan(0.01);
  });

  timed('costs a few microseconds a sub-step for each wheel', () => {
    const R = defs.bodies['earth']!.radius;
    const hit = newHit();
    const at = v3.scale(site, R + terrain.heightAt('earth', site) + 0.6);
    const from = quat.rotate(LEAN, at);
    const dir = quat.rotate(LEAN, v3.neg(site));
    const q = query({ from, dir, reach: 1.2 });
    let best = Infinity;
    for (let round = 0; round < 200; round++) {
      begin(round);
      const t0 = performance.now();
      for (let sub = 0; sub < 4; sub++) for (let ray = 0; ray < 12; ray++) world.cast({ ...q, sub, from: v3.addScaled(from, dir, -0.01 * ray), baseline: 0.2 + 0.001 * ray }, hit);
      best = Math.min(best, (performance.now() - t0) / 48);
    }
    console.log(`a cast on the ground: ${(best * 1000).toFixed(2)} us`);
    expect(best * 1000).toBeLessThan(5);
  });
});

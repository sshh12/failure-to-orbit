import { describe, expect, it } from 'vitest';
import type { MeshEntry } from '@/core/packs';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { lookMesh, type LookSource } from '@/render/shared/looks';
import { LookStore } from '../../tools/pack/lookStore';
import { sceneOf, TOWN_SCENES } from './liteScenes';
import { D, defs, GROUND, MOST_DRAWS, MOST_TRIANGLES, PLAIN, stage } from './liteStage';

/** The looks a page gets out of packs, made here. */
function asPacked(): LookSource {
  const store = new LookStore(defs);
  return {
    async ask(look, level) {
      if (!defs.parts[look] && !look.startsWith('vehicle:')) return null;
      const of = store.levels(look).levels.map(({ entry, bytes }) => ({ entry: entry as MeshEntry, bytes })).filter((l) => l.entry.level <= level);
      const best = of[of.length - 1];
      return best ? lookMesh({ ...best.entry, hash: best.entry.id }, new Uint8Array(best.bytes)) : null;
    },
  };
}

describe.skipIf(!D)('a town on a phone', () => {
  for (const device of [PLAIN, 'an Android phone in compatibility mode']) {
    it(`from outside, out of a window and along its doors, standing, walking and looking round, is inside a frame's cost on ${device}`, async () => {
      const s = await stage(device, asPacked());
      for (const id of TOWN_SCENES) {
        const scene = sceneOf(defs, id, () => GROUND);
        await s.settle(scene);
        s.most();
        const { positionRoot, qViewToRoot } = scene.camera;
        const ahead = quat.rotate(qViewToRoot, { x: 0, y: 0, z: -1 });
        const way = { town: 30, window: 0, doors: 12 }[id];
        for (let i = 0; i < 90; i++) await s.frame({ ...scene, camera: { ...scene.camera, positionRoot: v3.addScaled(positionRoot, ahead, (way * (1 - Math.cos((i / 45) * Math.PI))) / 2) } });
        for (let i = 0; i < 90; i++) await s.frame({ ...scene, camera: { ...scene.camera, qViewToRoot: quat.mul(quat.fromAxisAngle(v3.normalize(positionRoot), (i / 90) * 2 * Math.PI), qViewToRoot) } });
        const { draws, triangles } = s.most();
        expect.soft(draws, id).toBeLessThan(MOST_DRAWS);
        expect.soft(triangles, id).toBeLessThan(MOST_TRIANGLES);
        expect.soft(s.craft.vessels.stats.things, id).toBeGreaterThan(0);
      }
      expect(s.errors.map((e) => e.split('\n')[0])).toEqual([]);
      expect(s.said()).toEqual([]);
    }, 300_000);
  }
});

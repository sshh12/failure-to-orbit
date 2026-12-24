import { describe, expect, it } from 'vitest';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { SCENES, sceneOf } from './liteScenes';
import { baked, D, defs, DEVICES, fourScenes, GROUND, MOST_DRAWS, MOST_TRIANGLES, packs, PLAIN, stage } from './liteStage';

describe.skipIf(!D)('what every phone draws', () => {
  for (const device of Object.keys(DEVICES)) it(`a pad, an orbit, the Moon and forty craft are inside a frame's cost on ${device}`, () => fourScenes(device), 120_000);
  it.skipIf(!baked)('so they are with looks out of packs', () => fourScenes(PLAIN, packs), 120_000);

  for (const id of SCENES) {
    it(`${id}: a camera that flies in and out and turns round never costs a frame more than there is`, async () => {
      const s = await stage(PLAIN);
      const scene = sceneOf(defs, id, () => GROUND);
      await s.settle(scene);
      s.most();
      const { positionRoot, qViewToRoot } = scene.camera;
      const ahead = quat.rotate(qViewToRoot, { x: 0, y: 0, z: -1 });
      const way = { pad: 90, orbit: 20, moon: 14, forty: 260 }[id];
      for (let i = 0; i < 480; i++) {
        await s.frame({ ...scene, camera: { ...scene.camera, positionRoot: v3.addScaled(positionRoot, ahead, (way * (1 - Math.cos((i / 240) * Math.PI))) / 2) } });
      }
      for (let i = 0; i < 180; i++) {
        await s.frame({ ...scene, camera: { ...scene.camera, qViewToRoot: quat.mul(quat.fromAxisAngle(v3.normalize(positionRoot), (i / 180) * 2 * Math.PI), qViewToRoot) } });
      }
      const { draws, triangles } = s.most();
      expect.soft(draws).toBeLessThan(MOST_DRAWS);
      expect.soft(triangles).toBeLessThan(MOST_TRIANGLES);
      expect(s.said()).toEqual([]);
    }, 120_000);
  }
});

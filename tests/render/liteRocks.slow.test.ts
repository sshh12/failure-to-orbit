/** A field of rocks takes its triangles from what a phone's frame has for craft, and comes on top of nothing. */
import { describe, expect, it, vi } from 'vitest';
import { v3, type Vec3 } from '@/core/math';
import { TileWorkerStub } from '../unit/render-lite/phone';
import { sceneOf } from './liteScenes';
import { D, defs, GROUND, MOST_TRIANGLES, PLAIN, stage } from './liteStage';

/** Even ground with a rock every three metres. */
class StonyGround extends TileWorkerStub {
  protected override height(): number {
    return GROUND;
  }
  protected override rocks(dir: Vec3, reach: number, radius: number): Vec3[] {
    const step = 3;
    const n = Math.floor(reach / step);
    const east = v3.normalize(v3.cross({ x: 0, y: 0, z: 1 }, dir));
    const north = v3.cross(dir, east);
    const out: Vec3[] = [];
    for (let i = -n; i <= n; i++) for (let j = -n; j <= n; j++) out.push(v3.normalize(v3.addScaled(v3.addScaled(dir, east, (i * step) / radius), north, (j * step) / radius)));
    return out;
  }
}

/** The same without a rock. */
class BareGround extends StonyGround {
  protected override rocks(): Vec3[] {
    return [];
  }
}

describe.skipIf(!D)('forty craft in a field of rocks', () => {
  it('are all there, inside what a phone draws', async () => {
    const drawn = async (ground: typeof TileWorkerStub): Promise<{ all: number; things: number; other: number }> => {
      vi.stubGlobal('Worker', ground);
      const s = await stage(PLAIN);
      const { snapshot, camera } = sceneOf(defs, 'forty', () => GROUND);
      // (From as low as the rocks are seen.)
      const scene = { snapshot, camera: { ...camera, positionRoot: v3.addScaled(camera.positionRoot, v3.normalize(camera.positionRoot), -43) } };
      await s.settle(scene);
      s.most();
      await s.frame(scene);
      const all = s.most().triangles;
      const { vessels, site } = s.craft;
      return { all, things: vessels.stats.things, other: all - [vessels, site].reduce((n, { stats }) => n + stats.triangles + stats.shadowTriangles, 0) };
    };
    const bare = await drawn(BareGround);
    const stony = await drawn(StonyGround);
    // (Those in the view: what is beside it is not drawn.)
    expect(stony.other - bare.other).toBeGreaterThan(15_000);
    expect(stony.all).toBeLessThan(MOST_TRIANGLES);
    // (What the rocks take the craft and their pads go without: coarser, not fewer.)
    expect(stony.all - stony.other).toBeLessThan(bare.all - bare.other - 5_000);
    expect(stony.things).toBe(bare.things);
  }, 120_000);
});

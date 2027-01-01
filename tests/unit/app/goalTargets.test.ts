/** Where somebody taps the ground is where they are taken: the flag comes to stand under their finger. */
import { expect, it } from 'vitest';
import { onPicture, spotUnder } from '@/app/goalTargets';
import type { CameraState } from '@/core/contracts/render';
import type { SimSnapshot } from '@/core/contracts/sim';
import { quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import type { TerrainAuthority } from '@/terrain';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';

const defs = await loadDefs(fsDefSource('data/defs'));
const [W, H] = [1280, 720];
const { radius } = defs.bodies['moon']!;

/** Looking over hilly ground from so far above it, so steeply down. */
function looks(height: (dir: Vec3) => number, above: number, down: number) {
  const up = v3.normalize({ x: 0.6, y: -0.5, z: 0.4 });
  const north = v3.normalize(v3.reject(v3.unitZ(), up));
  const ahead = v3.addScaled(v3.scale(north, Math.cos(down)), up, -Math.sin(down));
  const right = v3.normalize(v3.cross(ahead, up));
  const terrain = { bodyLoaded: () => true, stableHeightAt: (_: string, dir: Vec3) => height(dir), elevationRange: () => ({ min: -9000, max: 11000 }) } as unknown as TerrainAuthority;
  const camera = { positionRoot: v3.scale(up, radius + height(up) + above), qViewToRoot: quat.fromBasis(right, v3.cross(right, ahead), v3.neg(ahead)), fovY: 50 * DEG, insideVesselId: null } as unknown as CameraState;
  const s = { bodies: [{ id: 'moon', rRoot: v3.zero(), qFixedToRoot: quat.identity() }] } as unknown as SimSnapshot;
  return (x: number, y: number) => {
    const spot = spotUnder(s, defs, terrain, camera, x, y, W, H);
    return spot && onPicture(s, defs, terrain, camera, spot, W, H);
  };
}

const TAPS = [[640, 400], [300, 500], [1000, 650], [640, 700]] as const;
/** Long hills, a few metres high, some hundred metres apart. */
const hills = (dir: Vec3): number => 4 * Math.sin((dir.z * radius) / 90) * Math.cos((dir.x * radius) / 130);

it.each([
  ['at a wheel on high ground', 64, 3, 15],
  ['at a wheel on ground below the mean of its world', -2500, 3, 15],
  ['low over high ground', 1800, 300, 20],
  ['from orbit', -2500, 100_000, 60],
])('the flag stands where the ground was tapped %s', (_, height, above, down) => {
  const picture = looks((dir) => height + hills(dir), above, down * DEG);
  for (const [x, y] of TAPS) {
    const flag = picture(x, y);
    expect(flag, `${x}, ${y}`).not.toBeNull();
    expect(Math.hypot(flag!.x - x, flag!.y - y), `${x}, ${y}`).toBeLessThan(2);
  }
});

it('a tap on the sky is no place', () => {
  expect(looks(() => 64, 3, 0)(640, 100)).toBeNull();
});

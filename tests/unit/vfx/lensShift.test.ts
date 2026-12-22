/**
 * The lens shift in the effects (CameraState.lensShift): the ray of the previous camera, built from what
 * `prevCameraUniforms` packs, ends on the point the previous frame's matrix projected, with a shift and without.
 */
import { describe, expect, it } from 'vitest';
import type { CameraState } from '@/core/contracts/render';
import { mat4, quat, v3, type Vec3 } from '@/core/math';
import { buildProjection, lensShiftOf } from '@/render/core/frame/math';
import { prevCameraUniforms } from '@/render/vfx/particles';

describe('the ray of the previous camera, from what the particle step is given', () => {
  const W = 1600;
  const H = 900;
  const FOV = (50 * Math.PI) / 180;
  const q = quat.fromAxisAngle(v3.normalize({ x: 0.3, y: 1, z: -0.2 }), 0.9);
  const cameraOf = (lensShift?: [number, number]): CameraState => ({ positionRoot: v3.zero(), qViewToRoot: q, fovY: FOV, ...(lensShift ? { lensShift } : {}) }) as CameraState;

  /** A point 40 m ahead of the camera and off its axis, in ROOT axes relative to the eye. */
  const point = quat.rotate(q, { x: 9, y: -4, z: -40 });

  /** The shader's arithmetic: where the previous frame's depth puts the surface seen at `ndc`, `depth` metres along the axis. */
  const surfaceAt = (u: ReturnType<typeof prevCameraUniforms>, ndc: { x: number; y: number }, depth: number, shift: readonly [number, number]): Vec3 => {
    const ax = (ndc.x - shift[0]) * u.tanX;
    const ay = (ndc.y - shift[1]) * u.tanY;
    return { x: (u.forward[0] + u.right[0] * ax + u.up[0] * ay) * depth, y: (u.forward[1] + u.right[1] * ax + u.up[1] * ay) * depth, z: (u.forward[2] + u.right[2] * ax + u.up[2] * ay) * depth };
  };

  /** The point through the matrix the core keeps of a frame for the next one (`prevViewProj`): unjittered projection times view. */
  const project = (camera: CameraState): { x: number; y: number } => {
    const viewProj = mat4.mul(buildProjection(camera.fovY, W, H, [0, 0], lensShiftOf(camera)).projUnjittered, mat4.viewRotation(camera.qViewToRoot));
    const clip = mat4.transformPoint(viewProj, point);
    return { x: clip.x / clip.w, y: clip.y / clip.w };
  };

  it('ends on the projected point under a lens shift; without the shift it misses by the shift', () => {
    const camera = cameraOf([0.3, -0.2]);
    const u = prevCameraUniforms(camera, [W, H]);
    expect(u.shift).toEqual([0.3, -0.2]);
    const ndc = project(camera);
    const depth = v3.dot(point, { x: u.forward[0], y: u.forward[1], z: u.forward[2] });
    expect(depth).toBeCloseTo(40, 9);
    expect(v3.dist(surfaceAt(u, ndc, depth, u.shift), point)).toBeLessThan(1e-9);
    // The ray as it was formed before: 0.3 of the half width and 0.2 of the half height beside the point.
    const missed = v3.dist(surfaceAt(u, ndc, depth, [0, 0]), point);
    expect(missed).toBeCloseTo(40 * Math.hypot(0.3 * u.tanX, 0.2 * u.tanY), 6);
    expect(missed).toBeGreaterThan(9);
  });

  it('is the ray it always was for a camera without a shift: the same floats, and a shift of zero', () => {
    const camera = cameraOf();
    const u = prevCameraUniforms(camera, [W, H]);
    expect(u.shift).toEqual([0, 0]);
    // The values the step was given before the shift was packed: the camera's axes and the two tangents.
    const axis = (x: number, y: number, z: number): number[] => {
      const r = quat.rotate(q, { x, y, z });
      return [r.x, r.y, r.z];
    };
    for (const [got, want] of [
      [u.right, axis(1, 0, 0)],
      [u.up, axis(0, 1, 0)],
      [u.forward, axis(0, 0, -1)],
    ] as const) {
      for (let i = 0; i < 3; i++) expect(got[i]).toBeCloseTo(want[i]!, 12);
    }
    expect(u.tanY).toBe(Math.tan(FOV / 2));
    expect(u.tanX).toBe(Math.tan(FOV / 2) * (W / H));
    // Subtracting it changes no bit of a frame position (x - 0 is x in every float), so the ray is the same.
    for (const x of [0.731, -0.98, 0, 1e-7]) expect(Math.fround(Math.fround(x) - Math.fround(u.shift[0]))).toBe(Math.fround(x));
    const ndc = project(camera);
    expect(v3.dist(surfaceAt(u, ndc, 40, u.shift), point)).toBeLessThan(1e-9);
  });
});

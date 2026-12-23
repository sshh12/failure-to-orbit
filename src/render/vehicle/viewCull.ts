/**
 * Is a sphere - or a shadow it can cast - in the camera's view? The test the site feature makes ONCE PER PAD
 * before anything of the pad is posed: a pad that fails it costs nothing that frame.
 *
 * The camera's frustum is the one the mesh batches cull with (`MeshBatch.add`): the four side planes of the
 * unjittered projection (off-centre under a lens shift: `frustumTangents`) and the eye plane, no far plane.
 * A caster outside the frustum still matters where its SHADOW falls into it, so the sphere is swept along the
 * shadow's direction (away from the sun) by the length of the longest shadow it can throw: a capsule. A plane
 * culls the capsule only when both of its ends are outside it by more than the radius (the planes are linear,
 * so the whole segment is outside too); an unbounded sweep (a low sun) is culled by a plane only where the
 * shadow runs out of it or along it.
 */
import type { FrameContext } from '@/core/contracts/render';
import type { Vec3 } from '@/core/math';
import { frustumTangents, lensShiftOf } from '@/render/core/frame/math';

export class ViewCull {
  private m: ArrayLike<number> = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
  private right = 1;
  private left = 1;
  private top = 1;
  private bottom = 1;
  /** Each side plane's radius factor (the batch's `Math.hypot(1, tangent)`). */
  private kr = Math.SQRT2;
  private kl = Math.SQRT2;
  private kt = Math.SQRT2;
  private kb = Math.SQRT2;

  /** Call once a frame before any `visible`. */
  begin(frame: Pick<FrameContext, 'view' | 'projUnjittered' | 'camera'>): void {
    this.m = frame.view;
    const side = frustumTangents(1 / frame.projUnjittered[0]!, 1 / frame.projUnjittered[5]!, lensShiftOf(frame.camera));
    this.right = side.right;
    this.left = side.left;
    this.top = side.top;
    this.bottom = side.bottom;
    this.kr = Math.hypot(1, side.right);
    this.kl = Math.hypot(1, side.left);
    this.kt = Math.hypot(1, side.top);
    this.kb = Math.hypot(1, side.bottom);
  }

  /**
   * Can the sphere at `c` (camera-relative, ROOT axes) of radius `r`, or its shadow, be in the view? `shadow` is
   * the unit direction its shadow falls along (ROOT axes; away from the sun) and `length` how far along it the
   * shadow can reach, m (0: no sweep; Infinity: unbounded).
   */
  visible(c: Vec3, r: number, shadow: Vec3, length: number): boolean {
    const m = this.m;
    // View-space coordinates of the centre and of the sweep's direction (the view has no translation).
    const cx = m[0]! * c.x + m[4]! * c.y + m[8]! * c.z;
    const cy = m[1]! * c.x + m[5]! * c.y + m[9]! * c.z;
    const cd = -(m[2]! * c.x + m[6]! * c.y + m[10]! * c.z);
    const sweep = length > 0;
    const dx = sweep ? m[0]! * shadow.x + m[4]! * shadow.y + m[8]! * shadow.z : 0;
    const dy = sweep ? m[1]! * shadow.x + m[5]! * shadow.y + m[9]! * shadow.z : 0;
    const dd = sweep ? -(m[2]! * shadow.x + m[6]! * shadow.y + m[10]! * shadow.z) : 0;
    // Each plane as g(p) > threshold inside (g linear in view space): outside when the start and the end of the
    // sweep both are at or under the threshold (for an unbounded sweep: the start is, and the sweep does not
    // climb back toward the inside).
    const out = (gc: number, gd: number, threshold: number): boolean => gc <= threshold && (length === Infinity ? gd <= 0 : gc + length * gd <= threshold);
    if (out(cd, dd, -r)) return false;
    if (out(cd * this.right - cx, dd * this.right - dx, -r * this.kr)) return false;
    if (out(cd * this.left + cx, dd * this.left + dx, -r * this.kl)) return false;
    if (out(cd * this.top - cy, dd * this.top - dy, -r * this.kt)) return false;
    if (out(cd * this.bottom + cy, dd * this.bottom + dy, -r * this.kb)) return false;
    return true;
  }
}

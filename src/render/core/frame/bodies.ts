/**
 * THE FRAME'S BODIES, BY ROLE (package home-by-role, the lead's decision of 2026-12-02).
 *
 * A frame holds at most MAX_BODIES bodies: `FrameContext.bodies`, the body block of the frame uniforms, the rows
 * of the Hapke table, the casters of the shadow plan. Which bodies those are is decided here, from what the
 * snapshot says about the viewer and what the library says about the body tree, never from the place of a body
 * in the snapshot's list and never from the root of the tree:
 *
 *   THE FOCUS SYSTEM   the body of `snapshot.frame.origin` (the sphere of influence the viewer is in), its
 *                      ancestors up to the root of the tree, the star (`snapshot.starId`: among the ancestors
 *                      where the tree hangs from it, stated by the snapshot where it does not), and the origin
 *                      body's attractor children.
 *
 * A body of the snapshot that is not in the focus system is no frame body: the sky draws it as a far image
 * (through `frame.snapshot.bodies` and `FrameContext.bodyPose`, which serves every body of the snapshot), it
 * casts no shadow, eclipses nothing and gives no planetshine. The planetshine's sources and the occluders of
 * the CPU twins in math.ts (`planetshineAt`, `shineVisibleFraction`, `sunVisibilityAt`) are the focus system
 * too, as the shaders' loops are the frame's bodies.
 *
 * THE ORDER of the frame's bodies is the order of their ids: the same whatever library is live and whatever the
 * tree's root is (a session lists its bodies in the tree's order from the root, which differs between a
 * library rooted at the home planet and one rooted at the star).
 *
 * PROVISIONAL where more than MAX_BODIES bodies qualify (a giant with many moons): the origin's body and the
 * star are kept and the rest are taken by apparent angular radius at the camera, largest first. The general
 * design (which bodies a frame holds, how many, how the choice changes without a step in the picture) is the
 * planet-render package's, in wave 5.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { SimSnapshot } from '@/core/contracts/sim';
import { v3, type Vec3 } from '@/core/math';
import { MAX_BODIES } from './limits';

/** The ids of the focus system of a snapshot (see the header): every body that qualifies, without the frame's limit. */
export function focusSystem(snapshot: SimSnapshot, defs: DefLibrary): ReadonlySet<string> {
  const origin = snapshot.frame.origin.bodyId;
  const ids = new Set<string>([origin]);
  // Ancestors, up to the root (a tree cannot be deeper than it has bodies: no loop on a broken parent chain).
  let parent = defs.bodies[origin]?.parent ?? null;
  for (let depth = Object.keys(defs.bodies).length; parent !== null && depth > 0; depth--) {
    ids.add(parent);
    parent = defs.bodies[parent]?.parent ?? null;
  }
  ids.add(snapshot.starId);
  for (const b of Object.values(defs.bodies)) if (b.parent === origin && b.gravityRole === 'attractor') ids.add(b.id);
  return ids;
}

/**
 * The bodies of a frame: the focus system's bodies that the snapshot has, in id order, at most `max` of them
 * (the provisional rule of the header where more qualify; `cameraRoot` is the camera's ROOT position).
 */
export function frameBodyIds(snapshot: SimSnapshot, defs: DefLibrary, cameraRoot: Vec3, max: number = MAX_BODIES): string[] {
  const system = focusSystem(snapshot, defs);
  let chosen = snapshot.bodies.filter((b) => system.has(b.id));
  if (chosen.length > max) {
    const kept = (id: string): boolean => id === snapshot.frame.origin.bodyId || id === snapshot.starId;
    const apparent = new Map(chosen.map((b) => [b.id, Math.asin(Math.min(1, (defs.bodies[b.id]?.radius ?? 0) / Math.max(v3.dist(b.rRoot, cameraRoot), 1e-3)))]));
    const first = chosen.filter((b) => kept(b.id));
    const rest = chosen.filter((b) => !kept(b.id)).sort((a, b) => apparent.get(b.id)! - apparent.get(a.id)! || (a.id < b.id ? -1 : 1));
    chosen = [...first, ...rest].slice(0, max);
  }
  return chosen.map((b) => b.id).sort();
}

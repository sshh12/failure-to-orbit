/**
 * WHO LOOKS, and what carries them (`SimSnapshot.viewer`). Somebody on foot follows no vessel: their place is told in the frame of
 * what they stand on, sit in or fall past, and a camera that is theirs moves with that.
 */
import type { FrameRef, Pose } from '@/core/contracts/frames';
import type { SimSnapshot, VesselSnapshot } from '@/core/contracts/sim';
import type { ViewerSnapshot } from '@/core/contracts/viewer';
import { quat, type Quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';

const inside = (outer: Pose, inner: Pose): Pose => ({ p: v3.add(outer.p, quat.rotate(outer.q, inner.p)), q: quat.mul(outer.q, inner.q) });

export function sameRef(a: FrameRef, b: FrameRef): boolean {
  if (a.kind === 'part' || b.kind === 'part') return a.kind === 'part' && b.kind === 'part' && a.craft === b.craft && a.part === b.part && a.joint === b.joint;
  return a.kind === b.kind && a.body === b.body;
}

/** They sit: at the controls of a station, or along for the ride in a seat that has none. */
export const isSeated = ({ station, person }: ViewerSnapshot): boolean => station !== null || person?.mode === 'station';

/** The vessel a frame is a part of; null: it is none of the vessels in the picture (a thing that stands, the ground, free space). */
export const vesselOfFrame = (s: SimSnapshot, ref: FrameRef): VesselSnapshot | null => (ref.kind === 'part' ? (s.vessels.find((v) => v.crafts.some((c) => c.id === ref.craft)) ?? null) : null);

/** Frame axes -> ROOT, for the frame the viewer's place is told in. */
export const axesOfFrame = (v: ViewerSnapshot): Quat => quat.normalize(quat.mul(v.eyeRoot.q, quat.conj(v.eye.q)));

/** The body whose ground is nearest below a place. */
export function bodyUnder(s: SimSnapshot, radius: (bodyId: string) => number, at: Vec3): string {
  let best = s.frame.origin.bodyId;
  let height = Infinity;
  for (const b of s.bodies) {
    const h = v3.dist(b.rRoot, at) - radius(b.id);
    if (h < height) [best, height] = [b.id, h];
  }
  return best;
}

/** A body that turns, or a part of a vessel. (A piece of the part that moves by itself counts as the part: it is asked for one picture's way, when somebody steps on or off.) */
function poseOf(s: SimSnapshot, ref: FrameRef): Pose | null {
  if (ref.kind !== 'part') {
    const b = s.bodies.find((x) => x.id === ref.body);
    return b ? { p: b.rRoot, q: b.qFixedToRoot } : null;
  }
  const v = vesselOfFrame(s, ref);
  const part = v?.parts.find((p) => p.craftId === ref.craft && p.instanceId === ref.part);
  return v && part ? inside({ p: v.rRoot, q: v.q }, { p: part.localPos, q: part.localRot }) : null;
}

/**
 * Where the viewer's eye of the picture before is now if it stayed where it was on what carries them now, in ROOT. Also from the quay
 * on board: there the place is told against the deck. Null: that was not in the picture before.
 */
export function eyeLeftBehind(before: SimSnapshot, now: SimSnapshot, radius: (bodyId: string) => number): Pose | null {
  const [was, is] = [before.viewer, now.viewer];
  if (!was || !is) return null;
  if (sameRef(was.frame, is.frame)) {
    const axes = axesOfFrame(is);
    return { p: v3.add(is.eyeRoot.p, quat.rotate(axes, v3.sub(was.eye.p, is.eye.p))), q: quat.mul(axes, was.eye.q) };
  }
  // (What stands is no vessel: it moves as the ground does.)
  return goneWith([is.frame, { kind: 'body', body: bodyUnder(now, radius, is.eyeRoot.p) }], was.eyeRoot, before, now);
}

/** Where `at` is when what it is on went from `a` to `b`. */
const along = (at: Pose, a: Pose, b: Pose): Pose => inside(b, { p: quat.rotateInv(a.q, v3.sub(at.p, a.p)), q: quat.mul(quat.conj(a.q), at.q) });

/** A place one picture later when it goes with the first of these that is in both pictures. */
function goneWith(refs: readonly FrameRef[], at: Pose, before: SimSnapshot, now: SimSnapshot): Pose | null {
  for (const ref of refs) {
    const [a, b] = [poseOf(before, ref), poseOf(now, ref)];
    if (a && b) return along(at, a, b);
  }
  return null;
}

/** The frame the viewer's place is told in, by what they say of it themselves: so a lift goes as it goes, and not as the hull about it. */
function frameOf(v: ViewerSnapshot): Pose {
  const q = axesOfFrame(v);
  return { p: v3.sub(v.eyeRoot.p, quat.rotate(q, v.eye.p)), q };
}

/**
 * Where a place about the viewer is one picture later when it goes with what carries them: what they are on, and in the picture in which
 * that changes the part they were on, else the one they are on now, else the ground if one of the two stands on it. On the ground and in
 * the air it goes with their own eye.
 */
export function carriedWithViewer(at: Pose, before: SimSnapshot, now: SimSnapshot, radius: (bodyId: string) => number): Pose | null {
  const [was, is] = [before.viewer, now.viewer];
  if (!was || !is) return null;
  if (is.frame.kind === 'part' && sameRef(was.frame, is.frame)) return along(at, frameOf(was), frameOf(is));
  const refs: FrameRef[] = [was.frame, is.frame].filter((r) => r.kind === 'part');
  if (refs.length > 0) refs.push({ kind: 'body', body: bodyUnder(now, radius, is.eyeRoot.p) });
  return goneWith(refs, at, before, now) ?? { p: v3.add(is.eyeRoot.p, v3.sub(at.p, was.eyeRoot.p)), q: at.q };
}

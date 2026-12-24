/**
 * WHERE A MOVING PIECE STANDS. The one function of colliders, frames, people, camera, sound and both renderers: what is drawn
 * cannot disagree with what is stood on.
 */
import type { FormDef, JointDef, PartChannels } from '../contracts/form';
import type { Pose } from '../contracts/frames';
import type { Vec3 } from '../math/vec3';
import { clamp, DEG } from '../math/scalar';

/** The value a channel has now; while nothing has been published, the one the form rests with. */
export function channelValue(form: FormDef, channels: PartChannels | null, name: string): number {
  const i = channels === null ? -1 : channels.names.indexOf(name);
  return i >= 0 ? channels!.values[i]! : (form.rest[name] ?? 0);
}

/** A joint's place along or about its axis for a value of its channel: metres (slide) or degrees. */
export function jointPosition(j: JointDef, value: number): number {
  let q = value;
  const c = j.curve;
  if (c !== undefined && c.length > 0) {
    let i = 0;
    while (i < c.length && c[i]![0] < value) i++;
    if (i === 0) q = c[0]![1];
    else if (i === c.length) q = c[i - 1]![1];
    else {
      const [x0, y0] = c[i - 1]!;
      const [x1, y1] = c[i]!;
      q = y0 + ((y1 - y0) * (value - x0)) / (x1 - x0);
    }
  }
  return j.range === undefined ? q : clamp(q, j.range[0], j.range[1]);
}

/** `out` becomes `a` times `out`, `a` given as a point and a turn. */
function lead(out: Pose, px: number, py: number, pz: number, ax: number, ay: number, az: number, aw: number): void {
  const { p, q } = out;
  const tx = 2 * (ay * p.z - az * p.y);
  const ty = 2 * (az * p.x - ax * p.z);
  const tz = 2 * (ax * p.y - ay * p.x);
  const x = p.x + aw * tx + (ay * tz - az * ty);
  const y = p.y + aw * ty + (az * tx - ax * tz);
  const z = p.z + aw * tz + (ax * ty - ay * tx);
  p.x = x + px;
  p.y = y + py;
  p.z = z + pz;
  const { x: bx, y: by, z: bz, w: bw } = q;
  q.x = aw * bx + ax * bw + ay * bz - az * by;
  q.y = aw * by - ax * bz + ay * bw + az * bx;
  q.z = aw * bz + ax * by - ay * bx + az * bw;
  q.w = aw * bw - ax * bx - ay * by - az * bz;
}

function jointOf(form: FormDef, id: string): JointDef {
  for (const j of form.joints) if (j.id === id) return j;
  throw new Error(`form "${form.id}" has no joint "${id}"`);
}

/**
 * The pose of a joint's own axes in the part: the product of its parents' poses, each `T(at) R(axis, position) turn`. '' is the
 * part itself. Writes `out` and allocates nothing.
 */
export function jointPose(form: FormDef, joint: string, channels: PartChannels | null, out: Pose): Pose {
  out.p.x = out.p.y = out.p.z = 0;
  out.q.x = out.q.y = out.q.z = 0;
  out.q.w = 1;
  for (let id = joint; id !== ''; ) {
    const j = jointOf(form, id);
    const t = j.turn;
    if (t !== undefined) lead(out, 0, 0, 0, t[0], t[1], t[2], t[3]);
    const s = jointPosition(j, channelValue(form, channels, j.channel));
    const [ax, ay, az] = j.axis;
    const [px, py, pz] = j.at;
    if (j.type === 'slide') lead(out, px + ax * s, py + ay * s, pz + az * s, 0, 0, 0, 1);
    else {
      const half = (s * DEG) / 2;
      const sin = Math.sin(half);
      lead(out, px, py, pz, ax * sin, ay * sin, az * sin, Math.cos(half));
    }
    id = j.parent;
  }
  return out;
}

/** A point given in a pose's own axes, in the axes the pose is given in. */
export function posePoint(pose: Pose, x: number, y: number, z: number, out: Vec3): Vec3 {
  const { p, q } = pose;
  const tx = 2 * (q.y * z - q.z * y);
  const ty = 2 * (q.z * x - q.x * z);
  const tz = 2 * (q.x * y - q.y * x);
  out.x = x + q.w * tx + (q.y * tz - q.z * ty) + p.x;
  out.y = y + q.w * ty + (q.z * tx - q.x * tz) + p.y;
  out.z = z + q.w * tz + (q.x * ty - q.y * tx) + p.z;
  return out;
}

/** The box a part fills. */
import type { PartDef } from '../contracts/defs';
import type { Vec3 } from '../math/vec3';

/** Its corners count within this of the part's own size, m. */
const TOUCH = 0.01;

/**
 * The corners of the box round a part's form. Null = it has no form, or it is round: its own size does not reach the corners, and
 * whoever asks for what they are inside of would be told of thin air.
 */
export function boxCorners(def: PartDef): Vec3[] | null {
  if (!def.form) return null;
  const { min, max } = def.form.envelope;
  if (Math.hypot(Math.max(-min[0], max[0]), Math.max(-min[2], max[2])) > def.bounds.radius + TOUCH) return null;
  return [min, max].flatMap((x) => [min, max].flatMap((y) => [min, max].map((z) => ({ x: x[0], y: y[1], z: z[2] }))));
}

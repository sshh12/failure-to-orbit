/**
 * THE PLANE A SITE IS LAID OUT IN: metres east and north of a point of a body's ground. What is paved, what is painted, where a
 * driver goes and where things stand are worked out here once, so that they are one place.
 */
import { v3, type Vec3 } from '../math/vec3';

/** East and north axes at a unit direction: the tangent plane a strip is laid out in. */
export interface TangentFrame {
  origin: Vec3;
  east: Vec3;
  north: Vec3;
}

/** The spin axis is +Z of the body-fixed frame; at a pole east is +X. */
export function tangentFrame(d: Vec3): TangentFrame {
  const l = Math.hypot(d.x, d.y);
  const east = l < 1e-12 ? { x: 1, y: 0, z: 0 } : { x: -d.y / l, y: d.x / l, z: 0 };
  return { origin: d, east, north: { x: -d.z * east.y, y: d.z * east.x, z: d.x * east.y - d.y * east.x } };
}

/** The unit direction over a place of the plane, on a body of this radius. */
export function overPlane({ origin, east, north }: TangentFrame, radius: number, e: number, n: number): Vec3 {
  const u = e / radius;
  const v = n / radius;
  return v3.addScaled(v3.addScaled(v3.scale(origin, Math.sqrt(1 - u * u - v * v)), east, u), north, v);
}

/** Chords of a corner leave its circle by no more than this, m. */
const SAGITTA_M = 0.02;

/** Points of a line with its corners rounded: [x, y, distance along the line's own legs as a share of leg + index]. */
export function roundedLine(points: readonly (readonly [number, number, number?])[], bend: number): { x: number; y: number; knot: number }[] {
  const out: { x: number; y: number; knot: number }[] = [];
  const n = points.length;
  for (let i = 0; i < n; i++) {
    const [px, py] = points[i]!;
    if (i === 0 || i === n - 1 || bend <= 0) {
      out.push({ x: px, y: py, knot: i });
      continue;
    }
    const [ax, ay] = points[i - 1]!;
    const [bx, by] = points[i + 1]!;
    const la = Math.hypot(px - ax, py - ay);
    const lb = Math.hypot(bx - px, by - py);
    const ux = (px - ax) / la;
    const uy = (py - ay) / la;
    const vx = (bx - px) / lb;
    const vy = (by - py) / lb;
    const turn = Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy);
    if (Math.abs(turn) < 1e-4) {
      out.push({ x: px, y: py, knot: i });
      continue;
    }
    const k = Math.tan(Math.abs(turn) / 2);
    // Two corners share the leg between them.
    const cut = Math.min(bend * k, 0.499 * la, 0.499 * lb);
    const r = cut / k;
    const steps = Math.max(2, Math.ceil(Math.abs(turn) / Math.sqrt((8 * SAGITTA_M) / Math.max(r, 1))));
    // Centre: from the arc's first point, r to the side the line turns to.
    const sx = px - ux * cut;
    const sy = py - uy * cut;
    const side = Math.sign(turn);
    const cx = sx - uy * side * r;
    const cy = sy + ux * side * r;
    for (let j = 0; j <= steps; j++) {
      const a = (turn * j) / steps;
      const c = Math.cos(a);
      const s = Math.sin(a);
      const dx = sx - cx;
      const dy = sy - cy;
      const f = j / steps;
      const knot = f < 0.5 ? i - (1 - 2 * f) * (cut / la) : i + (2 * f - 1) * (cut / lb);
      out.push({ x: cx + c * dx - s * dy, y: cy + s * dx + c * dy, knot });
    }
  }
  return out;
}

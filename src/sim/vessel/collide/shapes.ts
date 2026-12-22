/**
 * The collision pieces of a part, in VES:
 *
 *  - one jettisoned fairing panel (`PartRuntime.panel`) is the solid sector of its panel between
 *    PANEL_INNER_FRACTION and 1.0 of the bounds radius over the full height, covered by PANEL_WEDGES convex
 *    prisms (the envelope the clearance query always had);
 *  - a part with authored `PartDef.collision` shapes is those shapes (cylinder, frustum, capsule, box, hull;
 *    a `shell` is its `segments` wedges);
 *  - a part with a `legs` module is the cylinder around its hinges and its feet at the CURRENT deployment;
 *  - every other part is the solid cylinder `PartDef.bounds`.
 *
 * Every piece is a core inflated by a margin (./convex.ts). The core of a cylinder, a frustum, a box and a
 * wedge is the shape moved inward by the margin, so faces and walls are exactly the part data's and edges are
 * rounded by the margin; an authored `hull` is its points inflated by the margin (one centimetre fatter than
 * authored: a hull cannot be moved inward without its faces); a capsule is exact. A wedge of a shell or of a
 * panel lies between the chord of its inner arc and the tangent of its outer arc: it contains the ring's
 * sector, reaches (1 / cos(half step) - 1) of the outer radius beyond it and (1 - cos(half step)) of the inner
 * radius into the hollow (0.9 % with a panel's six wedges; a shell's `segments` decide it).
 */
import type { CollisionShapeDef } from '@/core/contracts/defs';
import { quat, type Quat } from '@/core/math/quat';
import { DEG } from '@/core/math/scalar';
import type { Vec3 } from '@/core/math/vec3';
import { legFootLocal, panelAzimuth } from '../structure';
import type { PartRuntime } from '../types';
import { BOX, HULL, newPiece, ROUND, SEGMENT, type Piece } from './convex';

/** Number of convex wedges that cover one fairing panel, and the inner radius of its sector as a fraction of the bounds radius. */
export const PANEL_WEDGES = 6;
export const PANEL_INNER_FRACTION = 0.6;
/** Radius of the rounding of a piece's edges, m (never more than a quarter of the piece's thinnest dimension). */
export const PIECE_MARGIN = 0.01;
/** Pad radius of a leg's foot when the part states no contact point for it, m. */
const DEFAULT_PAD_RADIUS = 0.3;

const marginFor = (thin: number): number => Math.max(0, Math.min(PIECE_MARGIN, 0.25 * thin));

interface Frame {
  pos: Vec3;
  rot: Quat;
}

/** A point of the part frame in VES. */
function point(f: Frame, x: number, y: number, z: number): Vec3 {
  const r = quat.rotate(f.rot, { x, y, z });
  return { x: r.x + f.pos.x, y: r.y + f.pos.y, z: r.z + f.pos.z };
}

function setFrame(p: Piece, f: Frame, c: Vec3, a: Vec3, u: Vec3): void {
  const an = quat.rotate(f.rot, a);
  const un = quat.rotate(f.rot, u);
  p.cx = c.x;
  p.cy = c.y;
  p.cz = c.z;
  p.ax = an.x;
  p.ay = an.y;
  p.az = an.z;
  p.ux = un.x;
  p.uy = un.y;
  p.uz = un.z;
  // w = u x a, so that (u, a, w) is right-handed like (x, y, z).
  p.wx = un.y * an.z - un.z * an.y;
  p.wy = un.z * an.x - un.x * an.z;
  p.wz = un.x * an.y - un.y * an.x;
}

const X: Vec3 = { x: 1, y: 0, z: 0 };
const Y: Vec3 = { x: 0, y: 1, z: 0 };

/** A cone frustum about the part's Y axis (a cylinder when the radii are equal). */
function frustum(part: number, f: Frame, rLow: number, yLow: number, rHigh: number, yHigh: number): Piece {
  if (yHigh < yLow) return frustum(part, f, rHigh, yHigh, rLow, yLow);
  const p = newPiece();
  p.part = part;
  p.kind = ROUND;
  const h = yHigh - yLow;
  const rMax = Math.max(rLow, rHigh);
  p.thin = Math.min(h, 2 * rMax);
  const m = marginFor(p.thin);
  // The side wall moved inward by m (perpendicular to it) and the two ends by m.
  const slant = Math.hypot(rHigh - rLow, h);
  const k = h > 0 ? m / h : 0;
  const side = h > 0 ? (m * slant) / h : m;
  p.r0 = Math.max(0, rLow + (rHigh - rLow) * k - side);
  p.r1 = Math.max(0, rHigh - (rHigh - rLow) * k - side);
  p.hh = Math.max(0, h / 2 - m);
  p.margin = m;
  p.bound = Math.hypot(rMax, h / 2);
  setFrame(p, f, point(f, 0, (yLow + yHigh) / 2, 0), Y, X);
  return p;
}

/** A right prism over a convex polygon in the part's (x, z) plane between two heights, as a hull with its face normals. */
function prism(part: number, f: Frame, poly: readonly number[], yLow: number, yHigh: number): Piece {
  const n = poly.length / 2;
  // Counter-clockwise order seen from +Y onto (z, x)... the sign of the area decides; the normals follow from it.
  let area = 0;
  for (let k = 0; k < n; k++) {
    const j = (k + 1) % n;
    area += poly[2 * k]! * poly[2 * j + 1]! - poly[2 * j]! * poly[2 * k + 1]!;
  }
  const pts: number[] = [];
  for (let k = 0; k < n; k++) {
    const s = area >= 0 ? k : n - 1 - k;
    pts.push(poly[2 * s]!, poly[2 * s + 1]!);
  }
  // Outward edge normals (edge k runs from vertex k to k + 1) and the polygon's smallest width.
  const nx: number[] = [];
  const nz: number[] = [];
  let width = Infinity;
  for (let k = 0; k < n; k++) {
    const j = (k + 1) % n;
    const ex = pts[2 * j]! - pts[2 * k]!;
    const ez = pts[2 * j + 1]! - pts[2 * k + 1]!;
    const l = Math.hypot(ex, ez);
    nx.push(ez / l);
    nz.push(-ex / l);
    let far = 0;
    for (let q = 0; q < n; q++) far = Math.max(far, -((pts[2 * q]! - pts[2 * k]!) * nx[k]! + (pts[2 * q + 1]! - pts[2 * k + 1]!) * nz[k]!));
    width = Math.min(width, far);
  }
  const h = yHigh - yLow;
  const p = newPiece();
  p.part = part;
  p.kind = HULL;
  p.thin = Math.min(width, h);
  const m = marginFor(p.thin);
  p.margin = m;
  // Every edge line moved inward by m: the vertex between edges k - 1 and k is where the two moved lines meet.
  const inner: number[] = [];
  for (let k = 0; k < n; k++) {
    const i = (k + n - 1) % n;
    const c1 = nx[i]! * pts[2 * k]! + nz[i]! * pts[2 * k + 1]! - m;
    const c2 = nx[k]! * pts[2 * k]! + nz[k]! * pts[2 * k + 1]! - m;
    const det = nx[i]! * nz[k]! - nz[i]! * nx[k]!;
    if (Math.abs(det) < 1e-12) inner.push(pts[2 * k]! - m * nx[k]!, pts[2 * k + 1]! - m * nz[k]!);
    else inner.push((c1 * nz[k]! - c2 * nz[i]!) / det, (nx[i]! * c2 - nx[k]! * c1) / det);
  }
  let cx = 0;
  let cz = 0;
  for (let k = 0; k < n; k++) {
    cx += pts[2 * k]! / n;
    cz += pts[2 * k + 1]! / n;
  }
  const yMid = (yLow + yHigh) / 2;
  const c = point(f, cx, yMid, cz);
  setFrame(p, f, c, Y, X);
  const out = new Float64Array(6 * n);
  let bound = 0;
  for (let k = 0; k < n; k++) {
    for (let e = 0; e < 2; e++) {
      const v = point(f, inner[2 * k]!, e === 0 ? yLow + m : yHigh - m, inner[2 * k + 1]!);
      out[3 * (2 * k + e)] = v.x;
      out[3 * (2 * k + e) + 1] = v.y;
      out[3 * (2 * k + e) + 2] = v.z;
      bound = Math.max(bound, Math.hypot(v.x - c.x, v.y - c.y, v.z - c.z));
    }
  }
  p.pts = out;
  p.bound = bound + m;
  const normals = new Float64Array(3 * (n + 1));
  normals[0] = p.ax;
  normals[1] = p.ay;
  normals[2] = p.az;
  for (let k = 0; k < n; k++) {
    const d = quat.rotate(f.rot, { x: nx[k]!, y: 0, z: nz[k]! });
    normals[3 * (k + 1)] = d.x;
    normals[3 * (k + 1) + 1] = d.y;
    normals[3 * (k + 1) + 2] = d.z;
  }
  p.normals = normals;
  return p;
}

/**
 * The wedge of a ring between the azimuths a0 and a1 (measured about +Y from +Z toward +X): between the chord
 * of the inner arc and the tangent of the outer arc at the wedge's middle.
 */
function wedge(part: number, f: Frame, rInner: number, rOuter: number, a0: number, a1: number, yLow: number, yHigh: number): Piece {
  const outer = rOuter / Math.cos((a1 - a0) / 2);
  return prism(part, f, [rInner * Math.sin(a0), rInner * Math.cos(a0), outer * Math.sin(a0), outer * Math.cos(a0), outer * Math.sin(a1), outer * Math.cos(a1), rInner * Math.sin(a1), rInner * Math.cos(a1)], yLow, yHigh);
}

/** rotationDeg [rx, ry, rz]: about the X axis, then Y, then Z (fixed axes), as the vehicle files' placements. */
function eulerDeg(r: readonly [number, number, number]): Quat {
  const qx = quat.fromAxisAngle({ x: 1, y: 0, z: 0 }, r[0] * DEG);
  const qy = quat.fromAxisAngle({ x: 0, y: 1, z: 0 }, r[1] * DEG);
  const qz = quat.fromAxisAngle({ x: 0, y: 0, z: 1 }, r[2] * DEG);
  return quat.normalize(quat.mul(qz, quat.mul(qy, qx)));
}

function authored(part: number, f: Frame, s: CollisionShapeDef, out: Piece[]): void {
  switch (s.kind) {
    case 'cylinder':
      out.push(frustum(part, f, s.radius, s.yMin, s.radius, s.yMax));
      return;
    case 'frustum':
      out.push(frustum(part, f, s.r0, s.y0, s.r1, s.y1));
      return;
    case 'capsule': {
      const p = newPiece();
      p.part = part;
      p.kind = SEGMENT;
      const dx = s.b[0] - s.a[0];
      const dy = s.b[1] - s.a[1];
      const dz = s.b[2] - s.a[2];
      const l = Math.hypot(dx, dy, dz);
      const a = l > 0 ? { x: dx / l, y: dy / l, z: dz / l } : Y;
      // Any unit vector normal to the segment.
      const ref = Math.abs(a.y) < 0.9 ? Y : X;
      const k = ref.x * a.x + ref.y * a.y + ref.z * a.z;
      const ux = ref.x - k * a.x;
      const uy = ref.y - k * a.y;
      const uz = ref.z - k * a.z;
      const ul = Math.hypot(ux, uy, uz);
      setFrame(p, f, point(f, (s.a[0] + s.b[0]) / 2, (s.a[1] + s.b[1]) / 2, (s.a[2] + s.b[2]) / 2), a, { x: ux / ul, y: uy / ul, z: uz / ul });
      p.hh = l / 2;
      p.margin = s.radius;
      p.bound = l / 2 + s.radius;
      p.thin = 2 * s.radius;
      out.push(p);
      return;
    }
    case 'box': {
      const p = newPiece();
      p.part = part;
      p.kind = BOX;
      const rot = s.rotationDeg ? eulerDeg(s.rotationDeg) : quat.identity();
      p.thin = Math.min(s.size[0], s.size[1], s.size[2]);
      const m = marginFor(p.thin);
      const g: Frame = { pos: f.pos, rot: quat.normalize(quat.mul(f.rot, rot)) };
      setFrame(p, g, point(f, s.centre[0], s.centre[1], s.centre[2]), Y, X);
      p.hu = s.size[0] / 2 - m;
      p.hh = s.size[1] / 2 - m;
      p.hw = s.size[2] / 2 - m;
      p.margin = m;
      p.bound = Math.hypot(s.size[0], s.size[1], s.size[2]) / 2;
      out.push(p);
      return;
    }
    case 'hull': {
      const p = newPiece();
      p.part = part;
      p.kind = HULL;
      const n = s.points.length;
      const pts = new Float64Array(3 * n);
      let cx = 0;
      let cy = 0;
      let cz = 0;
      const lo = [Infinity, Infinity, Infinity];
      const hi = [-Infinity, -Infinity, -Infinity];
      for (let k = 0; k < n; k++) {
        const q = s.points[k]!;
        const v = point(f, q[0], q[1], q[2]);
        pts[3 * k] = v.x;
        pts[3 * k + 1] = v.y;
        pts[3 * k + 2] = v.z;
        cx += v.x / n;
        cy += v.y / n;
        cz += v.z / n;
        for (let e = 0; e < 3; e++) {
          lo[e] = Math.min(lo[e]!, q[e]!);
          hi[e] = Math.max(hi[e]!, q[e]!);
        }
      }
      setFrame(p, f, { x: cx, y: cy, z: cz }, Y, X);
      let bound = 0;
      for (let k = 0; k < n; k++) bound = Math.max(bound, Math.hypot(pts[3 * k]! - cx, pts[3 * k + 1]! - cy, pts[3 * k + 2]! - cz));
      p.pts = pts;
      p.margin = PIECE_MARGIN;
      p.bound = bound + PIECE_MARGIN;
      p.thin = Math.max(2 * PIECE_MARGIN, Math.min(hi[0]! - lo[0]!, hi[1]! - lo[1]!, hi[2]! - lo[2]!));
      out.push(p);
      return;
    }
    case 'shell': {
      const n = Math.max(3, Math.floor(s.segments));
      const step = (2 * Math.PI) / n;
      for (let k = 0; k < n; k++) out.push(wedge(part, f, s.rInner, s.rOuter, k * step, (k + 1) * step, s.yMin, s.yMax));
    }
  }
}

/** The collision pieces of part `index`, in VES, appended to `out`. */
export function partPieces(p: PartRuntime, index: number, out: Piece[]): void {
  const f: Frame = { pos: p.pos, rot: p.rot };
  const b = p.def.bounds;
  if (p.panel) {
    const half = Math.PI / p.panel.count;
    const az0 = panelAzimuth(p.panel.index, p.panel.count) - half;
    const step = (2 * half) / PANEL_WEDGES;
    for (let k = 0; k < PANEL_WEDGES; k++) out.push(wedge(index, f, b.radius * PANEL_INNER_FRACTION, b.radius, az0 + k * step, az0 + (k + 1) * step, b.yMin, b.yMax));
    return;
  }
  if (p.def.collision && p.def.collision.length > 0) {
    for (const s of p.def.collision) authored(index, f, s, out);
    return;
  }
  // A part with a `legs` module IS ITS LEGS: one capsule per leg, from the hinge to the foot at the CURRENT
  // deployment, as thick as the foot's pad. (Until contact-docking's second builder it was the solid cylinder
  // around all hinges and feet, the clearance query's old envelope: as a collider that cylinder filled the space
  // between and under the legs, and a lander whose legs came down beside the adapter ring it had just left was
  // "in" the ring and moved off it by the pass: tests/unit/session/viewReference.test.ts, qa-leo.)
  let legs = false;
  for (let m = 0; m < p.def.modules.length; m++) {
    const md = p.def.modules[m]!;
    const ms = p.modules[m]!;
    if (md.type !== 'legs' || ms.type !== 'legs') continue;
    legs = true;
    for (let l = 0; l < md.legs.length; l++) {
      const pad = p.def.contactPoints?.[l]?.radius ?? DEFAULT_PAD_RADIUS;
      authored(index, f, { kind: 'capsule', a: md.legs[l]!.hinge, b: legFootLocal(md, l, ms.deploy), radius: pad }, out);
    }
  }
  if (!legs) out.push(frustum(index, f, b.radius, b.yMin, b.radius, b.yMax));
}

/**
 * 'pad.groundworks': what stands up from the ground of a launch complex beside its hardware: earth berms that
 * shield the tank farms from the pad, and the lamp posts of its roads. (The ground itself, its paving and its
 * roads are the pad's earthworks: PadDef.earthworks, drawn by the terrain.) Built on the surveyed ground
 * (./survey.ts): every foot reaches below the lowest terrain round it.
 *
 * Positions are in the site frame of the structure (+X east, +Z south), given by its parameters:
 *
 *   berms   "x,z,radius,a0Deg,a1Deg,height;..."  arcs about (x, z), angles from +X toward -Z
 *   poles   "x,z,headingDeg;..."                 lamp posts (the arm points along the heading)
 *
 * Models: 'berms', 'poles' and 'pole-lamps' (lit at night).
 */

import { MeshBuilder, xf } from '../geom/builder';
import { DEG, TAU, box, frustum, rod } from '../geom/prims';
import { buildModel, noise2, parseList } from '../parts/common';
import type { GroundField } from './survey';
import { strParam, type SiteGenerator } from './types';

/** A berm's foot is this far below the lowest terrain there, m. */
const FOOT_COVER = 0.5;

/** Polyline "x,z>x,z>..." of a parameter. */
export function parsePath(text: string, what: string): [number, number][] {
  const pts = text.split('>').map((q) => q.split(',').map(Number) as [number, number]);
  if (pts.length < 2 || pts.some((q) => q.length !== 2 || !Number.isFinite(q[0]) || !Number.isFinite(q[1]))) throw new Error(`${what}: bad path "${text}"`);
  return pts;
}

/** Round the corners of a plan polyline with arcs of `radius` (less where a leg is too short for it). */
export function filletPlan(pts: [number, number][], radius: number, closed = false): [number, number][] {
  if (radius <= 0 || pts.length < 3) return pts.slice();
  const n = pts.length;
  const out: [number, number][] = [];
  const first = closed ? 0 : 1;
  const last = closed ? n - 1 : n - 2;
  if (!closed) out.push(pts[0]!);
  for (let i = first; i <= last; i++) {
    const p = pts[i]!;
    const a = pts[(i - 1 + n) % n]!;
    const c = pts[(i + 1) % n]!;
    const la = Math.hypot(a[0] - p[0], a[1] - p[1]);
    const lc = Math.hypot(c[0] - p[0], c[1] - p[1]);
    const ua: [number, number] = [(a[0] - p[0]) / la, (a[1] - p[1]) / la];
    const uc: [number, number] = [(c[0] - p[0]) / lc, (c[1] - p[1]) / lc];
    const cos = Math.max(-1, Math.min(1, ua[0] * uc[0] + ua[1] * uc[1]));
    const half = Math.acos(cos) / 2;
    if (half > Math.PI / 2 - 0.02) {
      out.push(p);
      continue;
    }
    // Tangent length of the arc, kept inside 45 % of both legs.
    const t = Math.min(radius / Math.tan(half), 0.45 * la, 0.45 * lc);
    const r = t * Math.tan(half);
    const bis: [number, number] = [ua[0] + uc[0], ua[1] + uc[1]];
    const bl = Math.hypot(bis[0], bis[1]);
    const centre: [number, number] = [p[0] + (bis[0] / bl) * (r / Math.sin(half)), p[1] + (bis[1] / bl) * (r / Math.sin(half))];
    const a0 = Math.atan2(p[1] + ua[1] * t - centre[1], p[0] + ua[0] * t - centre[0]);
    let sweep = Math.atan2(p[1] + uc[1] * t - centre[1], p[0] + uc[0] * t - centre[0]) - a0;
    while (sweep > Math.PI) sweep -= TAU;
    while (sweep < -Math.PI) sweep += TAU;
    const steps = Math.max(2, Math.ceil((Math.abs(sweep) * r) / 3));
    for (let k = 0; k <= steps; k++) out.push([centre[0] + r * Math.cos(a0 + (sweep * k) / steps), centre[1] + r * Math.sin(a0 + (sweep * k) / steps)]);
  }
  if (!closed) out.push(pts[n - 1]!);
  return out;
}

export interface Station {
  p: [number, number];
  /** Unit normal to the LEFT of travel seen from above (+Z is south), and the unit direction of travel. */
  n: [number, number];
  d: [number, number];
  /** Distance along the path, m. */
  s: number;
}

/** Stations along a plan polyline about every `spacing` metres (both ends exact). */
export function stationsAlong(pts: [number, number][], spacing: number): Station[] {
  const cum: number[] = [0];
  for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1]! + Math.hypot(pts[i]![0] - pts[i - 1]![0], pts[i]![1] - pts[i - 1]![1]));
  const total = cum[cum.length - 1]!;
  const count = Math.max(1, Math.round(total / spacing));
  const at = (s: number): [number, number] => {
    let i = 1;
    while (i < pts.length - 1 && cum[i]! < s) i++;
    const t = (s - cum[i - 1]!) / Math.max(1e-9, cum[i]! - cum[i - 1]!);
    return [pts[i - 1]![0] + (pts[i]![0] - pts[i - 1]![0]) * t, pts[i - 1]![1] + (pts[i]![1] - pts[i - 1]![1]) * t];
  };
  const out: Station[] = [];
  for (let k = 0; k <= count; k++) {
    const s = (total * k) / count;
    const a = at(Math.max(0, s - 0.5));
    const c = at(Math.min(total, s + 0.5));
    const l = Math.hypot(c[0] - a[0], c[1] - a[1]) || 1;
    const d: [number, number] = [(c[0] - a[0]) / l, (c[1] - a[1]) / l];
    out.push({ p: at(s), n: [d[1], -d[0]], d, s });
  }
  return out;
}

/**
 * Earth berm on the ground: an arc about (cx, cz) of radius `r` from a0 to a1, `h` high. A pushed-up bank,
 * not a prism: a rounded cross-section (a cosine bell from toe to toe), a crest that wanders, a surface that
 * is lumpy at the scale of a bulldozer blade, and ends that run out to nothing in height and in width on a
 * rounded plan.
 */
function berm(b: MeshBuilder, ground: GroundField, cx: number, cz: number, r: number, a0: number, a1: number, h: number): void {
  if (b.skips) return;
  b.begin(false, 'berm');
  const n = Math.max(6, Math.round((Math.abs(a1 - a0) * r) / b.pick(2, 4, 12)));
  const across = b.pick(10, 6, 4);
  const base = h * 2.3;
  const rows: number[][] = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const th = a0 + (a1 - a0) * t;
    // Height and width run out over the first and last 15 per cent, on a rounded end.
    const e = Math.min(1, t / 0.15, (1 - t) / 0.15);
    const k = Math.sqrt(Math.max(0, 1 - (1 - e) * (1 - e))) * (0.88 + 0.24 * noise2(t * 7, r * 0.1, 41));
    const half = base * Math.max(0.12, k);
    const c = Math.cos(th);
    const s = Math.sin(th);
    const under = ground.hi(cx + r * c, cz - r * s);
    const row: number[] = [];
    for (let j = 0; j <= across; j++) {
      const u = j / across;
      const dr = (2 * u - 1) * half;
      const x = cx + (r + dr) * c;
      const z = cz - (r + dr) * s;
      const bell = 0.5 * (1 - Math.cos(2 * Math.PI * u));
      const toe = j === 0 || j === across;
      const lump = 0.22 * (noise2(x / 2.6, z / 2.6, 45) - 0.5) + 0.1 * (noise2(x / 0.9, z / 0.9, 47) - 0.5);
      const y = toe ? ground.lo(x, z) - FOOT_COVER : under + h * k * bell + lump * bell;
      // Normal from the bell's slope across the bank (radial plane).
      const slope = toe ? (j === 0 ? 0.5 : -0.5) : (h * k * Math.PI * Math.sin(2 * Math.PI * u)) / (2 * half);
      const l = Math.hypot(slope, 1);
      const v = b.v(x, y, z, (-c * slope) / l, 1 / l, (s * slope) / l, -s, 0, -c, th * r, dr);
      b.setMask(v, 0, toe ? 0.7 : 0.75 + 0.25 * bell, 0.15 + 0.35 * noise2(x / 6, z / 6, 43), 0);
      row.push(v);
    }
    rows.push(row);
  }
  const ccw = a1 > a0;
  for (let i = 0; i < n; i++) {
    for (let j = 0; j < across; j++) {
      // Radius grows with j; theta from +X toward -Z is counter-clockwise from above.
      if (ccw) b.quad(rows[i]![j]!, rows[i]![j + 1]!, rows[i + 1]![j + 1]!, rows[i + 1]![j]!);
      else b.quad(rows[i]![j]!, rows[i + 1]![j]!, rows[i + 1]![j + 1]!, rows[i]![j + 1]!);
    }
  }
}

/** Height of a road lamp post and the reach of its arm, m. */
const POLE_HEIGHT = 9;
const POLE_ARM = 1.8;

export const padGroundworks: SiteGenerator = ({ params, ground }) => {
  const berms = parseList(strParam(params, 'berms', '')).map((e) => ({ x: e.n[0]!, z: e.n[1]!, r: e.n[2]!, a0: e.n[3]! * DEG, a1: e.n[4]! * DEG, h: e.n[5] ?? 3 }));
  const poles = parseList(strParam(params, 'poles', '')).map((e) => ({ x: e.n[0]!, z: e.n[1]!, heading: (e.n[2] ?? 0) * DEG }));

  const mounds = buildModel('pad.groundworks.berms', (b) => {
    b.mat('gravel-fill').masks(0, 1, 0.3, 0);
    for (const m of berms) berm(b, ground, m.x, m.z, m.r, m.a0, m.a1, m.h);
  });
  // Road lamp posts: a tapered steel pole on a concrete plinth, an arm, a luminaire.
  const poleFrame = (p: { x: number; z: number; heading: number }, fn: () => void, b: MeshBuilder): void => void b.at(xf.mul(xf.translate(p.x, ground.lo(p.x, p.z) - 0.3, p.z), xf.rotY(-p.heading)), fn);
  const poleModel = buildModel('pad.groundworks.poles', (b) => {
    for (const p of poles) {
      const plinth = ground.hi(p.x, p.z) - ground.lo(p.x, p.z) + 0.3 + 0.35;
      poleFrame(
        p,
        () => {
          b.mat('concrete-wall').masks(0, 1, 0.3, 0);
          box(b, 0.6, plinth, 0.6, [0, plinth / 2, 0], 'pole-base');
          b.mat('galvanised').masks(0.15, 1, 0.25, 0);
          frustum(b, 0.11, 0.06, plinth, plinth + POLE_HEIGHT, b.pick(10, 6, 4), 'pole');
          rod(b, [0, plinth + POLE_HEIGHT - 0.1, 0], [0, plinth + POLE_HEIGHT + 0.25, -POLE_ARM], 0.035, b.pick(8, 5, 4), 'pole-arm');
          b.mat('steel-dark');
          box(b, 0.34, 0.12, 0.8, [0, plinth + POLE_HEIGHT + 0.27, -POLE_ARM - 0.25], 'luminaire');
        },
        b,
      );
    }
  });
  const poleLamps = buildModel('pad.groundworks.poleLamps', (b) => {
    b.mat('lamp').masks(0, 1, 0, 0);
    for (const p of poles) {
      const plinth = ground.hi(p.x, p.z) - ground.lo(p.x, p.z) + 0.3 + 0.35;
      poleFrame(p, () => box(b, 0.26, 0.03, 0.6, [0, plinth + POLE_HEIGHT + 0.2, -POLE_ARM - 0.25], 'lens'), b);
    }
  });
  const withBerms = berms.length > 0;
  const withPoles = poles.length > 0;
  return {
    models: { ...(withBerms ? { berms: mounds } : {}), ...(withPoles ? { poles: poleModel, 'pole-lamps': poleLamps } : {}) },
    pose: (state, emit) => {
      if (withBerms) emit('berms', null, null, { grime: 1 });
      if (withPoles) {
        emit('poles', null, null, { fineShadowOnly: true });
        emit('pole-lamps', null, null, { emissive: state.night * 0.35, castShadow: false });
      }
    },
  };
};


/**
 * WALLS AND FLOORS CUT INTO CONVEX PIECES. A wall is cut round its openings once: its solids and its mesh are made of the
 * same cells, so what is seen cannot disagree with what is walked into. A floor's outline becomes the patches wheels roll on.
 *
 * Every function here is pure. `fail` ends the work with a sentence about the wall or the outline it was given.
 */
import type { DoorDef, PaneDef, SolidDef, WallDef } from '../contracts/form';
import type { Vec3Tuple } from '../math/vec3';
import { DEG, RAD } from '../math/scalar';

export type Fail = (what: string) => never;

/** [u0, v0, u1, v1] in a wall's own two directions: metres on a flat wall and a disc, degrees round and metres along a drum. */
export type WallCell = [u0: number, v0: number, u1: number, v1: number];

const EPS = 1e-6;
/**
 * What an edge may be off by before it is a slip of the pen, m. Two edges nearer to one another than this are one: turning a kit
 * moves its points by hundredths of a millimetre, and what is left between such edges is too thin to be a body.
 */
const FLAT = 0.002;
/** Corners of one face of a cell of a disc: two faces of them stay under what a convex solid may have. */
const DISC_COLUMNS = 7;

export const add = (a: Vec3Tuple, b: Vec3Tuple, k = 1): Vec3Tuple => [a[0] + b[0] * k, a[1] + b[1] * k, a[2] + b[2] * k];
export const dot = (a: Vec3Tuple, b: Vec3Tuple): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
export const cross = (a: Vec3Tuple, b: Vec3Tuple): Vec3Tuple => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const unit = (a: Vec3Tuple): Vec3Tuple => {
  const l = Math.hypot(...a);
  return [a[0] / l, a[1] / l, a[2] / l];
};
/** A tenth of a millimetre is as fine as a wall is built. */
const rounded = (p: Vec3Tuple): Vec3Tuple => [Math.round(p[0] * 1e4) / 1e4 + 0, Math.round(p[1] * 1e4) / 1e4 + 0, Math.round(p[2] * 1e4) / 1e4 + 0];

// ---------------------------------------------------------------------------------------------------- walls

/** What an opening of a door or a pane is to a wall: the middle of it, its upright and its size. */
interface Opening {
  id: string;
  middle: Vec3Tuple;
  up: Vec3Tuple;
  width: number;
  height: number;
}

function openingOf(id: string, doors: readonly DoorDef[], panes: readonly PaneDef[], fail: Fail): Opening {
  const d = doors.find((x) => x.id === id);
  // A door's point is the middle of its sill, a pane's its own middle.
  if (d) return { id, middle: add(d.at, d.up, d.height / 2), up: d.up, width: d.width, height: d.height };
  const p = panes.find((x) => x.id === id);
  if (p) return { id, middle: p.at, up: p.up, width: p.width, height: p.height };
  return fail(`"openings" names "${id}", which is neither a door nor a pane`);
}

/** Where a panel is cut in one direction: its own lines, and an edge of each opening unless a line lies within `near` of it. */
function linesOf(own: readonly number[], edges: readonly number[], near: number): number[] {
  const all = [...own];
  for (const e of edges) {
    const x = Math.min(own[own.length - 1]!, Math.max(own[0]!, e));
    if (!all.some((y) => Math.abs(y - x) < near)) all.push(x);
  }
  return all.sort((a, b) => a - b);
}

/** The panel [0..us] x [0..vs] less its openings, as few upright cells as its cuts allow. `near`: what is no distance in u and in v. */
function cellsOf(us: readonly number[], vs: readonly number[], open: readonly WallCell[], near: readonly [number, number] = [FLAT, FLAT]): WallCell[] {
  const u = linesOf(us, open.flatMap((o) => [o[0], o[2]]), near[0]);
  const v = linesOf(vs, open.flatMap((o) => [o[1], o[3]]), near[1]);
  const on = (lines: readonly number[], x: number): number => lines.reduce((best, y) => (Math.abs(y - x) < Math.abs(best - x) ? y : best));
  const holes = open.map((o): WallCell => [on(u, o[0]), on(v, o[1]), on(u, o[2]), on(v, o[3])]);
  const out: WallCell[] = [];
  for (let i = 0; i + 1 < u.length; i++) {
    const um = (u[i]! + u[i + 1]!) / 2;
    let from = -1;
    for (let j = 0; j + 1 < v.length; j++) {
      const vm = (v[j]! + v[j + 1]!) / 2;
      const hole = holes.some((o) => um > o[0] && um < o[2] && vm > o[1] && vm < o[3]);
      if (!hole && from < 0) from = j;
      const ends = hole || j + 2 === v.length;
      if (from >= 0 && ends) {
        out.push([u[i]!, v[from]!, u[i + 1]!, v[hole ? j : j + 1]!]);
        from = -1;
      }
    }
  }
  return out;
}

/** An opening on a flat face with these two directions, or a rectangle as it stands. */
function flatOpenings(w: WallDef, at: Vec3Tuple, u: Vec3Tuple, v: Vec3Tuple, find: (id: string) => Opening, fail: Fail): WallCell[] {
  return w.openings.map((o): WallCell => {
    if (typeof o !== 'string') return o;
    const d = find(o);
    const along = Math.abs(dot(d.up, v));
    if (along > EPS && along < 1 - 1e-3) fail(`its opening "${o}" stands askew in it`);
    const [w2, h2] = along > 0.5 ? [d.width / 2, d.height / 2] : [d.height / 2, d.width / 2];
    const r = add(d.middle, at, -1);
    const [cu, cv] = [dot(r, u), dot(r, v)];
    return [cu - w2, cv - h2, cu + w2, cv + h2];
  });
}

/** The columns a cell of a disc is drawn with: its ends, where the rim crosses its upper and lower edge, and the rest where the rim turns most. */
export function discColumns(R: number, [u0, v0, u1, v1]: WallCell): number[] {
  const angle = (u: number): number => Math.asin(Math.max(-1, Math.min(1, u / R)));
  const corners = [v0, v1].filter((v) => Math.abs(v) < R).map((v) => Math.sqrt(R * R - v * v));
  const us = [u0, u1, ...corners.flatMap((c) => [-c, c]).filter((c) => c > u0 + EPS && c < u1 - EPS)].sort((a, b) => a - b).filter((u, i, a) => i === 0 || u - a[i - 1]! > EPS);
  /** How much of the rim lies over or under this stretch, as an angle. */
  const turn = (a: number, b: number): number => {
    const h = Math.sqrt(Math.max(0, R * R - ((a + b) / 2) ** 2));
    return h <= v1 || -h >= v0 ? angle(b) - angle(a) : 0;
  };
  while (us.length < DISC_COLUMNS) {
    let most = 0;
    let at = -1;
    for (let i = 0; i + 1 < us.length; i++) {
      const t = turn(us[i]!, us[i + 1]!);
      if (t > most + EPS) [most, at] = [t, i];
    }
    if (at < 0) break;
    us.splice(at + 1, 0, R * Math.sin((angle(us[at]!) + angle(us[at + 1]!)) / 2));
  }
  return us;
}

/** A disc's cell less what lies outside its rim, or null when nothing is left that is a body. */
function discCell(R: number, c: WallCell): WallCell | null {
  const nearest = Math.max(c[1], -c[3], 0);
  if (nearest >= R) return null;
  const reach = Math.sqrt(R * R - nearest * nearest);
  const u0 = Math.max(c[0], -reach);
  const u1 = Math.min(c[2], reach);
  // It is highest where it is nearest to the upright through the middle.
  const h = Math.sqrt(Math.max(0, R * R - Math.max(u0, -u1, 0) ** 2));
  return u1 - u0 > FLAT && Math.min(c[3], h) - Math.max(c[1], -h) > FLAT ? [u0, c[1], u1, c[3]] : null;
}

/**
 * The solids of a wall, one per cell, and the cells. Doors and panes named in its `openings` are laid onto it from where they
 * stand; one that does not touch it is refused.
 */
export function cutWall(w: WallDef, doors: readonly DoorDef[], panes: readonly PaneDef[], fail: Fail): { solids: SolidDef[]; cells: WallCell[] } {
  const base = { ...(w.on ? { on: w.on } : {}), surface: w.surface, ...(w.zone ? { zone: w.zone } : {}) };
  const hull = (points: Vec3Tuple[]): SolidDef => ({ ...base, kind: 'hull', points: points.map(rounded) });
  const find = (id: string): Opening => openingOf(id, doors, panes, fail);
  const reaches = (open: WallCell[], lo: [number, number], hi: [number, number]): void =>
    open.forEach((o, i) => {
      if (o[2] <= lo[0] + FLAT || o[0] >= hi[0] - FLAT || o[3] <= lo[1] + FLAT || o[1] >= hi[1] - FLAT) fail(`its opening ${JSON.stringify(w.openings[i])} does not touch it`);
    });

  if (w.kind === 'flat') {
    if (Math.abs(dot(w.u, w.v)) > 1e-3) fail('"u" and "v" must be at right angles');
    const back = cross(w.v, w.u);
    const open = flatOpenings(w, w.at, w.u, w.v, find, fail);
    reaches(open, [0, 0], w.size);
    const cells = cellsOf([0, w.size[0]], [0, w.size[1]], open);
    const at = (u: number, v: number): Vec3Tuple => add(add(w.at, w.u, u), w.v, v);
    return {
      cells,
      solids: cells.map(([a, b, c, d]) => hull([at(a, b), at(c, b), at(c, d), at(a, d)].flatMap((p) => [p, add(p, back, w.thick)]))),
    };
  }

  if (w.kind === 'drum') {
    if (Math.abs(dot(w.axis, w.zero)) > 1e-3) fail('"zero" must be at right angles to "axis"');
    const side = cross(w.axis, w.zero);
    const inner = w.radius - w.thick;
    const at = (r: number, deg: number, y: number): Vec3Tuple => add(add(add(w.at, w.zero, r * Math.cos(deg * DEG)), side, r * Math.sin(deg * DEG)), w.axis, y);
    const laid = w.openings.map((o): WallCell => {
      if (typeof o !== 'string') return o;
      const d = find(o);
      const lengthwise = Math.abs(dot(d.up, w.axis)) > 0.5;
      const [round, along] = lengthwise ? [d.width, d.height] : [d.height, d.width];
      if (round / 2 >= inner) fail(`its opening "${o}" is wider than the drum`);
      const r = add(d.middle, w.at, -1);
      if (Math.hypot(dot(r, w.zero), dot(r, side)) < inner / 2) fail(`its opening "${o}" does not touch it`);
      const mid = Math.atan2(dot(r, side), dot(r, w.zero)) * RAD;
      const half = Math.asin(round / 2 / inner) * RAD;
      const y = dot(r, w.axis);
      return [mid - half, y - along / 2, mid + half, y + along / 2];
    });
    reaches(laid.map((o) => [0, o[1], 1, o[3]]), [0, -w.length / 2], [1, w.length / 2]);
    // An opening may lie across the line where the angles begin again.
    const open = laid.flatMap(([a, b, c, d]): WallCell[] => {
      const turns = Math.floor(a / 360) * 360;
      const [from, to] = [a - turns, c - turns];
      return to > 360 ? [[from, b, 360, d], [0, b, to - 360, d]] : [[from, b, to, d]];
    });
    const wedges = Array.from({ length: w.wedges + 1 }, (_, i) => (360 * i) / w.wedges);
    const cells = cellsOf(wedges, [-w.length / 2, w.length / 2], open, [(FLAT / w.radius) * RAD, FLAT]);
    return {
      cells,
      solids: cells.map(([a, b, c, d]) => hull([a, c].flatMap((t) => [b, d].flatMap((y) => [at(w.radius, t, y), at(inner, t, y)])))),
    };
  }

  if (Math.abs(dot(w.out, w.up)) > 1e-3) fail('"up" must be at right angles to "out"');
  const side = cross(w.up, w.out);
  const R = w.radius;
  const open = flatOpenings(w, w.at, side, w.up, find, fail);
  reaches(open, [-R, -R], [R, R]);
  const cells = cellsOf([-R, R], [-R, R], open)
    .map((c) => discCell(R, c))
    .filter((c) => c !== null);
  const at = (u: number, v: number): Vec3Tuple => add(add(w.at, side, u), w.up, v);
  return {
    cells,
    solids: cells.map((c) => {
      const face: Vec3Tuple[] = [];
      for (const u of discColumns(R, c)) {
        const h = Math.sqrt(Math.max(0, R * R - u * u));
        const [low, high] = [Math.max(c[1], -h), Math.min(c[3], h)];
        face.push(at(u, low));
        if (high - low > EPS) face.push(at(u, high));
      }
      return hull(face.flatMap((p) => [p, add(p, w.out, -w.thick)]));
    }),
  };
}

// ------------------------------------------------------------------------------------------------- outlines

type P2 = [number, number];

const turnAt = (a: P2, b: P2, c: P2): number => (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);

function isConvex(p: readonly P2[]): boolean {
  return p.every((a, i) => turnAt(a, p[(i + 1) % p.length]!, p[(i + 2) % p.length]!) >= -EPS);
}

/** Without points that repeat and points in the middle of a straight side. Fewer than three are left of what is no floor. */
function tidy(p: readonly P2[]): P2[] {
  const q = p.filter((a, i) => {
    const b = p[(i + p.length - 1) % p.length]!;
    return Math.hypot(a[0] - b[0], a[1] - b[1]) > FLAT;
  });
  return q.filter((b, i) => Math.abs(turnAt(q[(i + q.length - 1) % q.length]!, b, q[(i + 1) % q.length]!)) > EPS);
}

/** Whether two sides cross by more than an edge may be off: a hole may be flush with the outline. */
function crosses(a: P2, b: P2, c: P2, d: P2): boolean {
  const off = (p: P2, q: P2, r: P2): number => ((q[0] - p[0]) * (r[1] - p[1]) - (q[1] - p[1]) * (r[0] - p[0])) / Math.hypot(q[0] - p[0], q[1] - p[1]);
  const parted = (x: number, y: number): boolean => Math.min(x, y) < -FLAT && Math.max(x, y) > FLAT;
  return parted(off(a, b, c), off(a, b, d)) && parted(off(c, d, a), off(c, d, b));
}

function inside(loop: readonly P2[], p: P2): boolean {
  let is = false;
  for (let i = 0, j = loop.length - 1; i < loop.length; j = i++) {
    const [a, b] = [loop[i]!, loop[j]!];
    if (a[1] > p[1] !== b[1] > p[1] && p[0] < ((b[0] - a[0]) * (p[1] - a[1])) / (b[1] - a[1]) + a[0]) is = !is;
  }
  return is;
}

/** Slabs between the heights where a side begins or ends, each grown into the one over it while both stay one convex patch. */
function sweep(loops: readonly (readonly P2[])[], most: number): P2[][] {
  const heights: number[] = [];
  for (const y of loops.flatMap((l) => l.map((p) => p[1])).sort((a, b) => a - b)) if (heights.length === 0 || y - heights[heights.length - 1]! > FLAT) heights.push(y);
  const done: P2[][] = [];
  let open: P2[][] = [];
  for (let k = 0; k + 1 < heights.length; k++) {
    const [y0, y1] = [heights[k]!, heights[k + 1]!];
    const mid = (y0 + y1) / 2;
    const sides: { at: number; low: number; high: number }[] = [];
    for (const loop of loops) {
      loop.forEach((p, i) => {
        const q = loop[(i + 1) % loop.length]!;
        if ((p[1] - mid) * (q[1] - mid) >= 0) return;
        const [bottom, top] = p[1] < q[1] ? [p, q] : [q, p];
        const x = (y: number): number => (y <= bottom[1] ? bottom[0] : y >= top[1] ? top[0] : bottom[0] + ((top[0] - bottom[0]) * (y - bottom[1])) / (top[1] - bottom[1]));
        sides.push({ at: x(mid), low: x(y0), high: x(y1) });
      });
    }
    sides.sort((a, b) => a.at - b.at);
    const next: P2[][] = [];
    for (let i = 0; i + 1 < sides.length; i += 2) {
      const [l, r] = [sides[i]!, sides[i + 1]!];
      const slab = tidy([[l.low, y0], [r.low, y0], [r.high, y1], [l.high, y1]]);
      if (slab.length < 3) continue;
      // The one under it whose upper side is this one's lower side.
      const under = open.find((o) => {
        const top = o.filter((p) => Math.abs(p[1] - y0) < EPS);
        return top.length === 2 && Math.abs(Math.min(top[0]![0], top[1]![0]) - l.low) < EPS && Math.abs(Math.max(top[0]![0], top[1]![0]) - r.low) < EPS;
      });
      if (under) {
        const at = under.findIndex((p) => Math.abs(p[1] - y0) < EPS && Math.abs(p[0] - r.low) < EPS);
        const both = tidy([...under.slice(0, at + 1), [r.high, y1], [l.high, y1], ...under.slice(at + 1)]);
        if (isConvex(both) && both.length <= most) {
          next.push(both);
          open = open.filter((o) => o !== under);
          continue;
        }
      }
      next.push(slab);
    }
    done.push(...open);
    open = next;
  }
  return [...done, ...open];
}

/**
 * A flat outline with holes as convex patches of at most `most` corners. The outline runs anticlockwise seen from the side
 * things stand on; the patches do too.
 */
export function cutOutline(outline: readonly Vec3Tuple[], holes: readonly (readonly Vec3Tuple[])[], most: number, fail: Fail): Vec3Tuple[][] {
  let normal: Vec3Tuple = [0, 0, 0];
  outline.forEach((p, i) => (normal = add(normal, cross(p, outline[(i + 1) % outline.length]!))));
  if (Math.hypot(...normal) / 2 < 1e-4) fail('its outline encloses nothing');
  normal = unit(normal);
  const from = outline[0]!;
  // Across the thing first: a deck is swept from end to end, and its patches lie across it.
  const lead: Vec3Tuple = Math.abs(normal[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
  const u = unit(add(lead, normal, -dot(lead, normal)));
  const v = cross(normal, u);
  const flat = (loop: readonly Vec3Tuple[], what: string): P2[] =>
    loop.map((p, i) => {
      const r = add(p, from, -1);
      if (Math.abs(dot(r, normal)) > FLAT) fail(`${what} is not flat: its corner ${i} is ${(Math.abs(dot(r, normal)) * 1000).toFixed(0)} mm off the plane of the others`);
      return [dot(r, u), dot(r, v)];
    });
  const rim = flat(outline, 'its outline');
  const gaps = holes.map((h, i) => flat(h, `its hole ${i}`));
  const loops = [rim, ...gaps];
  const sides = loops.flatMap((l) => l.map((p, i): [P2, P2] => [p, l[(i + 1) % l.length]!]));
  for (let i = 0; i < sides.length; i++) {
    for (let j = i + 1; j < sides.length; j++) if (crosses(...sides[i]!, ...sides[j]!)) fail('its outline crosses itself or a hole');
  }
  gaps.forEach((g, i) => {
    if (!inside(rim, [g.reduce((s, p) => s + p[0], 0) / g.length, g.reduce((s, p) => s + p[1], 0) / g.length])) fail(`its hole ${i} lies outside its outline`);
  });
  return sweep(loops, most).map((p) => p.map(([a, b]) => rounded(add(add(from, u, a), v, b))));
}

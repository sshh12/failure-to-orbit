/**
 * The contacts of a whole group in one sub-step, solved together: sequential impulses over every point of every pair,
 * each normal then its friction, the sweeps in alternate directions so that a load goes up a pile and down it.
 *
 * Each point starts from the impulse it carried in the sub-step before (the warm start): a pile at rest is solved before
 * the first sweep, and what a few sweeps leave of a new load is taken up over the next sub-steps instead of being lost.
 * A sweep that changes nothing ends the solve.
 *
 * WHAT IS HEAVY ON WHAT IS LIGHT is beyond sweeps: an impulse passes through a light body in shares of its own mass, and a
 * ship on a crate would sink through it. There the crate is weighed heavier (`weighRows`).
 */
import { angular, push, weigh, type Body } from './body';

/** One point of a contact in a sub-step. */
export interface Row {
  a: Body;
  b: Body;
  /** Unit normal from a toward b, and two tangents, frame axes. */
  nx: number;
  ny: number;
  nz: number;
  t1x: number;
  t1y: number;
  t1z: number;
  t2x: number;
  t2y: number;
  t2z: number;
  /** Lever arms of the point from the two centres of mass, frame axes. */
  rax: number;
  ray: number;
  raz: number;
  rbx: number;
  rby: number;
  rbz: number;
  /** Gap along the normal, m (negative: overlap). */
  gap: number;
  /** The least normal relative velocity the contact asks for (positive = separating), and the tangential one it holds. */
  target: number;
  s1: number;
  s2: number;
  kn: number;
  k1: number;
  k2: number;
  /** Impulses on b along the normal and the tangents. */
  ln: number;
  l1: number;
  l2: number;
  /** The impulse that takes the overlap out (positions only). */
  lp: number;
  /** An overlap that is left alone unless the contact carries load. */
  loadOnly: boolean;
}

/** A sweep in which no point's velocity changed by more than this ends the solve, m/s. */
const SETTLED = 1e-8;
/** Impulses that change a body's velocity by more than this in a sub-step before a sweep is made are not those of its rest, m/s. */
const THROWN = 0.5;
/** The most a body can carry, as a multiple of its own mass, for the sweeps to settle it. */
const MASS_RATIO = 10;
/** Sweeps of the overlap solve. */
const SHIFT_SWEEPS = 4;

/** Relative velocity of the point on b against the one on a along (dx, dy, dz). */
export function relVel(c: Row, dx: number, dy: number, dz: number): number {
  const a = c.a;
  const b = c.b;
  const vx = b.vx + (b.wy * c.rbz - b.wz * c.rby) - a.vx - (a.wy * c.raz - a.wz * c.ray);
  const vy = b.vy + (b.wz * c.rbx - b.wx * c.rbz) - a.vy - (a.wz * c.rax - a.wx * c.raz);
  const vz = b.vz + (b.wx * c.rby - b.wy * c.rbx) - a.vz - (a.wx * c.ray - a.wy * c.rax);
  return vx * dx + vy * dy + vz * dz;
}

const inverseMass = (c: Row, x: number, y: number, z: number): number => c.a.invMass + c.b.invMass + angular(c.a.I, c.rax, c.ray, c.raz, x, y, z) + angular(c.b.I, c.rbx, c.rby, c.rbz, x, y, z);

/** The tangents of a row's normal (the normal crossed with the frame axis it is least along, and the third of the triad) and its effective masses. */
export function prepareRow(c: Row): void {
  const ax = Math.abs(c.nx);
  const ay = Math.abs(c.ny);
  const az = Math.abs(c.nz);
  let ex = 0;
  let ey = 0;
  let ez = 0;
  if (ax <= ay && ax <= az) ex = 1;
  else if (ay <= az) ey = 1;
  else ez = 1;
  const tx = c.ny * ez - c.nz * ey;
  const ty = c.nz * ex - c.nx * ez;
  const tz = c.nx * ey - c.ny * ex;
  const tl = 1 / Math.sqrt(tx * tx + ty * ty + tz * tz);
  c.t1x = tx * tl;
  c.t1y = ty * tl;
  c.t1z = tz * tl;
  c.t2x = c.ny * c.t1z - c.nz * c.t1y;
  c.t2y = c.nz * c.t1x - c.nx * c.t1z;
  c.t2z = c.nx * c.t1y - c.ny * c.t1x;
  c.kn = inverseMass(c, c.nx, c.ny, c.nz);
  c.k1 = inverseMass(c, c.t1x, c.t1y, c.t1z);
  c.k2 = inverseMass(c, c.t2x, c.t2y, c.t2z);
}

/** Give the two bodies an impulse along the row's axes. */
function apply(c: Row, dn: number, d1: number, d2: number): void {
  const x = dn * c.nx + d1 * c.t1x + d2 * c.t2x;
  const y = dn * c.ny + d1 * c.t1y + d2 * c.t2y;
  const z = dn * c.nz + d1 * c.t1z + d2 * c.t2z;
  push(c.b, 1, x, y, z, c.rbx, c.rby, c.rbz);
  push(c.a, -1, x, y, z, c.rax, c.ray, c.raz);
}

/** One point: the normal, then the friction within its cone. Returns the largest change of velocity it made. */
function visit(c: Row, friction: number): number {
  if (!(c.kn > 0)) return 0;
  let ln = c.ln + (c.target - relVel(c, c.nx, c.ny, c.nz)) / c.kn;
  if (!(ln > 0)) ln = 0;
  const dn = ln - c.ln;
  c.ln = ln;
  let moved = Math.abs(dn) * c.kn;
  if (dn !== 0) apply(c, dn, 0, 0);
  const limit = friction * ln;
  if (!(limit > 0) && c.l1 === 0 && c.l2 === 0) return moved;
  let l1 = c.l1 + (c.s1 - relVel(c, c.t1x, c.t1y, c.t1z)) / c.k1;
  let l2 = c.l2 + (c.s2 - relVel(c, c.t2x, c.t2y, c.t2z)) / c.k2;
  const l = Math.sqrt(l1 * l1 + l2 * l2);
  if (l > limit) {
    l1 *= limit / l;
    l2 *= limit / l;
  }
  const d1 = l1 - c.l1;
  const d2 = l2 - c.l2;
  c.l1 = l1;
  c.l2 = l2;
  if (d1 !== 0 || d2 !== 0) apply(c, 0, d1, d2);
  moved = Math.max(moved, Math.abs(d1) * c.k1, Math.abs(d2) * c.k2);
  return moved;
}

const thrown = (b: Body): boolean => (b.jx * b.jx + b.jy * b.jy + b.jz * b.jz) * b.invMass * b.invMass > THROWN * THROWN;

/**
 * Begin from the impulses the rows had. They balance what they carried: where it has gone (a heavy body has just left a light
 * one) they would throw a body, and the sweeps would not catch it - so its rows begin at nothing.
 */
function start(rows: readonly Row[], n: number): void {
  for (let i = 0; i < n; i++) {
    const c = rows[i]!;
    if (c.ln !== 0 || c.l1 !== 0 || c.l2 !== 0) apply(c, c.ln, c.l1, c.l2);
  }
  for (let again = true; again; ) {
    again = false;
    for (let i = 0; i < n; i++) {
      const c = rows[i]!;
      if ((c.ln === 0 && c.l1 === 0 && c.l2 === 0) || !(thrown(c.a) || thrown(c.b))) continue;
      apply(c, -c.ln, -c.l1, -c.l2);
      c.ln = c.l1 = c.l2 = 0;
      again = true;
    }
  }
}

/** Solve the first `n` rows on the bodies' velocities. */
export function solveRows(rows: readonly Row[], n: number, sweeps: number, friction: number): void {
  start(rows, n);
  for (let it = 0; it < sweeps; it++) {
    let moved = 0;
    if (it % 2 === 0) for (let i = 0; i < n; i++) moved = Math.max(moved, visit(rows[i]!, friction));
    else for (let i = n - 1; i >= 0; i--) moved = Math.max(moved, visit(rows[i]!, friction));
    if (moved < SETTLED) return;
  }
}

/**
 * Weigh the light bodies that much lies on: each counts for `1 / MASS_RATIO` of the load it carries, all that stands on it
 * together, shared out by the impulses the rows start from. (`weigh`: what this costs is a little phantom inertia while
 * such a body is moved, and nothing at rest.) Returns whether any was: what is stacked so unevenly takes more sweeps.
 */
export function weighRows(rows: readonly Row[], n: number): boolean {
  let least = 0;
  let all = 0;
  for (let i = 0; i < n; i++) {
    const { a, b, ln } = rows[i]!;
    if (!(ln > 0)) continue;
    least = Math.max(least, a.invMass, b.invMass);
    // (Counted once for every point, so never less than there is: this only says whether the question is worth asking.)
    all += (a.invMass > 0 ? 1 / a.invMass : 0) + (b.invMass > 0 ? 1 / b.invMass : 0);
  }
  if (!(all * least > MASS_RATIO)) return false;
  const top = findLevels(rows, n);
  if (top < 2) return false;
  for (let i = 0; i < n; i++) {
    const { a, b, ln } = rows[i]!;
    if (ln > 0 && a.level !== b.level) (a.level > b.level ? a : b).stands += ln;
  }
  // From the top down: what a body passes on is known when all that stands on it has passed on its own.
  for (let level = top; level > 1; level--) {
    for (let i = 0; i < n; i++) {
      const { a, b, ln } = rows[i]!;
      if (!(ln > 0) || a.level === b.level) continue;
      const [low, high] = a.level < b.level ? [a, b] : [b, a];
      if (high.level === level) low.over += (ln / high.stands) * (1 / high.invMass + high.over);
    }
  }
  let any = false;
  for (let i = 0; i < n; i++) {
    for (const b of [rows[i]!.a, rows[i]!.b]) {
      const heavier = (b.over * b.invMass) / MASS_RATIO;
      if (!(b.level > 0) || b.share !== 1 || !(heavier > 1)) continue;
      weigh(b, 1 / heavier);
      any = true;
    }
  }
  if (any) for (let i = 0; i < n; i++) prepareRow(rows[i]!);
  return any;
}

/** Through how many loaded contacts each body stands on one that does not move, or in a cluster without one on its heaviest. Returns the most of any. */
function findLevels(rows: readonly Row[], n: number): number {
  let top = 0;
  for (let i = 0; i < n; i++) {
    for (const b of [rows[i]!.a, rows[i]!.b]) {
      b.level = b.invMass === 0 ? 0 : Infinity;
      b.over = 0;
      b.stands = 0;
    }
  }
  for (;;) {
    for (let grew = true; grew; ) {
      grew = false;
      for (let i = 0; i < n; i++) {
        const { a, b, ln } = rows[i]!;
        if (!(ln > 0)) continue;
        const [low, high] = a.level <= b.level ? [a, b] : [b, a];
        if (!(low.level + 1 < high.level)) continue;
        high.level = low.level + 1;
        grew = true;
      }
    }
    let base: Body | null = null;
    for (let i = 0; i < n; i++) {
      if (!(rows[i]!.ln > 0)) continue;
      for (const b of [rows[i]!.a, rows[i]!.b]) if (b.level === Infinity && (base === null || b.invMass < base.invMass)) base = b;
    }
    if (base === null) break;
    base.level = 0;
  }
  for (let i = 0; i < n; i++) for (const b of [rows[i]!.a, rows[i]!.b]) if (b.level < Infinity && b.level > top) top = b.level;
  return top;
}

function nudge(b: Body, s: number, c: Row, rx: number, ry: number, rz: number): void {
  if (b.invMass === 0) return;
  const x = s * c.nx;
  const y = s * c.ny;
  const z = s * c.nz;
  b.px += x * b.invMass;
  b.py += y * b.invMass;
  b.pz += z * b.invMass;
  const lx = ry * z - rz * y;
  const ly = rz * x - rx * z;
  const lz = rx * y - ry * x;
  const I = b.I;
  b.ox += I[0]! * lx + I[1]! * ly + I[2]! * lz;
  b.oy += I[3]! * lx + I[4]! * ly + I[5]! * lz;
  b.oz += I[6]! * lx + I[7]! * ly + I[8]! * lz;
}

/**
 * The rates that take the overlaps beyond the slop out (`Body.px..oz`), of every point together: what is pushed out of
 * one support is not pushed into the next. In part and at a bounded speed, as positions only: a correction through the
 * velocities would throw the bodies apart.
 */
export function correctRows(rows: readonly Row[], n: number, h: number, slop: number, fraction: number, maxSpeed: number): void {
  let any = false;
  for (let i = 0; i < n && !any; i++) any = rows[i]!.gap < -slop && (!rows[i]!.loadOnly || rows[i]!.ln > 0);
  if (!any) return;
  for (let i = 0; i < n; i++) rows[i]!.lp = 0;
  for (let it = 0; it < SHIFT_SWEEPS; it++) {
    for (let i = 0; i < n; i++) {
      const c = rows[i]!;
      if (!(c.kn > 0) || (c.loadOnly && !(c.ln > 0))) continue;
      const a = c.a;
      const b = c.b;
      const want = c.gap >= 0 ? -c.gap / h : Math.min((fraction * Math.max(0, -c.gap - slop)) / h, maxSpeed);
      const v =
        (b.px + (b.oy * c.rbz - b.oz * c.rby) - a.px - (a.oy * c.raz - a.oz * c.ray)) * c.nx +
        (b.py + (b.oz * c.rbx - b.ox * c.rbz) - a.py - (a.oz * c.rax - a.ox * c.raz)) * c.ny +
        (b.pz + (b.ox * c.rby - b.oy * c.rbx) - a.pz - (a.ox * c.ray - a.oy * c.rax)) * c.nz;
      let lp = c.lp + (want - v) / c.kn;
      if (!(lp > 0)) lp = 0;
      const d = lp - c.lp;
      c.lp = lp;
      if (d === 0) continue;
      nudge(b, d, c, c.rbx, c.rby, c.rbz);
      nudge(a, -d, c, c.rax, c.ray, c.raz);
    }
  }
}

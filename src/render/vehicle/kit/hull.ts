/**
 * Bodies of plates: ships' hulls, sponsons, tapered houses. Sections of `across` points [x, y, z] each stand one behind the other along
 * y, and every point is joined to the same one of the next. `both`: a section is the starboard half from the keel up, and the port half
 * is its mirror; else it goes all the way round. Between sections the plates bulge outward, as the solids of a form do: a look drawn
 * through the corners of its solids lies on them. The first `wet` lines of points, the last of them the waterline, bound what has the paint of
 * a ship's bottom. Plates are shaded as one curve where they meet at a flat angle, and keep their knuckles.
 */
import type { Vec3Tuple } from '@/core/math';
import { add3, cross3, dot3, len3, norm3, scale3, sub3 } from '../geom/builder';
import type { PieceDef } from './schema';
import { byLevel, trianglesOf, type P2 } from './shapes';

/** Cosine of the turn between two plates from which their edge is a knuckle. */
const KNUCKLE = 0.86;
/** Triangles smaller than this, m^2, are a point where plates run together. */
const NOTHING = 1e-7;

type Section = readonly Vec3Tuple[];

/** How far a point is from the straight line between two others at its share of the way. */
const offLine = (p: Vec3Tuple, a: Vec3Tuple, b: Vec3Tuple): number => {
  const d = sub3(b, a);
  const t = dot3(sub3(p, a), d) / Math.max(dot3(d, d), 1e-12);
  return len3(sub3(p, add3(a, scale3(d, Math.min(Math.max(t, 0), 1)))));
};

/** Of rows of points those without which the rest would be `off` out of true; the first and the last stay. */
function kept(rows: readonly Section[], off: number): number[] {
  const out = [0];
  for (let i = 0; i < rows.length - 1; ) {
    let to = i + 1;
    while (to + 1 < rows.length && rows.slice(i + 1, to + 1).every((row) => row.every((p, j) => offLine(p, rows[i]![j]!, rows[to + 1]![j]!) <= off))) to++;
    out.push((i = to));
  }
  return out;
}

export const hullPieces: readonly PieceDef[] = [
  {
    id: 'hull',
    faces: ['side', 'top', 'cap', 'under'],
    args: { across: { is: 'number', over: 1 }, points: { is: 'rows', size: 3 }, both: { is: 'flag', or: true }, wet: { is: 'number', or: 0 } },
    make(args, { level, face }, b) {
      const [across, points, both] = [args['across'] as number, args['points'] as Vec3Tuple[], args['both'] as boolean];
      let wet = args['wet'] as number;
      if (!Number.isInteger(across) || points.length % across !== 0 || points.length < 2 * across) throw new Error('"points" must be two or more sections of "across" points each');
      if (across < (both ? 2 : 3)) throw new Error('"across" is too few points to go round a section');
      if (wet !== 0 && (!both || !Number.isInteger(wet) || wet < 2 || wet >= across)) throw new Error('"wet" must be from 2 to one less than "across", of a body that is its own mirror');
      if (b.skips) return;
      let sections: Section[] = Array.from({ length: points.length / across }, (_, k) => points.slice(k * across, (k + 1) * across));
      const size = Math.max(...[0, 2].map((a) => Math.max(...points.map((p) => p[a]!)) - Math.min(...points.map((p) => p[a]!))));
      const off = size * byLevel(level, 0, 0.004, 0.015, 0.1);
      if (off > 0) {
        sections = kept(sections, off).map((k) => sections[k]!);
        const all = sections[0]!.map((_, j) => sections.map((s) => s[j]!));
        const lines = wet > 0 ? [...kept(all.slice(0, wet), off), ...kept(all.slice(wet - 1), off).slice(1).map((j) => j + wet - 1)] : kept(all, off);
        if (lines.length >= (both ? 2 : 3)) {
          sections = sections.map((s) => lines.map((j) => s[j]!));
          wet = lines.filter((j) => j < wet).length;
        }
      }
      const rings = sections.map((s): Section => (both ? [...s, ...s.map(([x, y, z]): Vec3Tuple => [-x, y, z]).reverse()] : s));
      const n = rings[0]!.length;

      interface Plate {
        corners: [Vec3Tuple, Vec3Tuple, Vec3Tuple];
        group: 'side' | 'top' | 'cap' | 'under';
        /** How far round its section each corner is, m. */
        round: [number, number, number];
      }
      const plates: Plate[] = [];
      const volume = (p: Vec3Tuple, q: Vec3Tuple, r: Vec3Tuple): number => dot3(p, cross3(q, r)) / 6;
      const end = (ring: Section, last: boolean, group: 'cap' | 'under'): void => {
        // Seen along the body from behind; a corner that repeats the one before it is none.
        const own = ring.filter((p, j) => len3(sub3(p, ring[(j + 1) % ring.length]!)) > 1e-5);
        const known = new Map(own.map((p) => [`${p[0]},${p[2]}`, p]));
        if (known.size < 3) return;
        for (const t of trianglesOf(left(own.map((p): P2 => [p[0], p[2]])))) {
          const [p, q, r] = t.map((c) => known.get(`${c[0]},${c[1]}`)!) as [Vec3Tuple, Vec3Tuple, Vec3Tuple];
          plates.push({ corners: last ? [p, r, q] : [p, q, r], group, round: [0, 0, 0] });
        }
      };
      // The sides go round the way the ends do.
      const turn = area(rings.reduce((most, r) => (Math.abs(area(r)) > Math.abs(area(most)) ? r : most))) > 0 ? 1 : -1;
      for (const last of [false, true]) {
        const ring = rings[last ? rings.length - 1 : 0]!;
        if (wet === 0) end(ring, last, 'cap');
        else {
          end([...ring.slice(0, wet), ...ring.slice(n - wet)], last, 'under');
          end(ring.slice(wet - 1, n - wet + 1), last, 'cap');
        }
      }
      const rounds = rings.map((ring) => ring.reduce<number[]>((s, p, j) => [...s, s[j]! + len3(sub3(ring[(j + 1) % n]!, p))], [0]));
      for (let k = 0; k + 1 < rings.length; k++) {
        for (let j = 0; j < n; j++) {
          const i = (j + 1) % n;
          type C = [Vec3Tuple, number];
          const four: C[] = [[rings[k]![j]!, rounds[k]![j]!], [rings[k]![i]!, rounds[k]![j + 1]!], [rings[k + 1]![i]!, rounds[k + 1]![j + 1]!], [rings[k + 1]![j]!, rounds[k + 1]![j]!]];
          const [p, q, r, s] = (turn > 0 ? [four[1]!, four[0]!, four[3]!, four[2]!] : four) as [C, C, C, C];
          // Of the two ways to fold a twisted plate the one that holds more.
          const [one, two] = [volume(p[0], q[0], r[0]) + volume(p[0], r[0], s[0]), volume(q[0], r[0], s[0]) + volume(q[0], s[0], p[0])];
          for (const t of one >= two ? [[p, q, r], [p, r, s]] : [[q, r, s], [q, s, p]]) {
            const corners = t.map((c) => c![0]) as Plate['corners'];
            const under = j < wet - 1 || j > n - 1 - wet;
            const top = norm3(cross3(sub3(corners[1], corners[0]), sub3(corners[2], corners[0])))[2] > 0.7;
            plates.push({ corners, group: under ? 'under' : top ? 'top' : 'side', round: t.map((c) => c![1]) as Plate['round'] });
          }
        }
      }

      const solid = plates.map((plate) => ({ ...plate, n: cross3(sub3(plate.corners[1], plate.corners[0]), sub3(plate.corners[2], plate.corners[0])) })).filter((t) => len3(t.n) > 2 * NOTHING);
      const key = (p: Vec3Tuple): string => p.map((x) => Math.round(x * 1e4)).join();
      const met = new Map<string, Vec3Tuple[]>();
      for (const t of solid) for (const p of t.corners) (met.get(key(p)) ?? met.set(key(p), []).get(key(p))!).push(t.n);
      b.begin(true, 'hull');
      const made = new Map<string, number>();
      for (const t of solid) {
        const flat = norm3(t.n);
        const ahead = Math.abs(flat[1]) > 0.7;
        face(t.group);
        const ids = t.corners.map((p, c) => {
          const smooth = norm3(met.get(key(p))!.filter((m) => dot3(norm3(m), flat) > KNUCKLE).reduce<Vec3Tuple>((s, m) => add3(s, m), [0, 0, 0]));
          // Maps run along the body and round it; over an end and a deck they lie flat.
          const along: Vec3Tuple = ahead ? [1, 0, 0] : [0, 1, 0];
          const t0 = sub3(along, scale3(smooth, dot3(along, smooth)));
          const tangent = len3(t0) > 1e-3 ? norm3(t0) : norm3(cross3(smooth, [0, 0, 1]));
          const [u, v] = ahead ? [p[0], -Math.sign(flat[1]) * p[2]] : t.group === 'top' ? [p[1], -p[0]] : [p[1], turn * t.round[c]!];
          const id = `${t.group},${key(p)},${key(smooth)},${v.toFixed(3)}`;
          let at = made.get(id);
          if (at === undefined) {
            b.ao = smooth[2] < 0 ? 1 + 0.25 * smooth[2] : 1;
            made.set(id, (at = b.vt(p, smooth, tangent, u, v)));
          }
          return at;
        });
        b.tri(ids[0]!, ids[1]!, ids[2]!);
      }
    },
  },
];

function area(ring: Section): number {
  return ring.reduce((s, p, j) => s + p[0] * ring[(j + 1) % ring.length]![2] - p[2] * ring[(j + 1) % ring.length]![0], 0) / 2;
}
const left = (ring: P2[]): P2[] => (ring.reduce((s, p, j) => s + p[0] * ring[(j + 1) % ring.length]![1] - p[1] * ring[(j + 1) % ring.length]![0], 0) > 0 ? ring : ring.reverse());

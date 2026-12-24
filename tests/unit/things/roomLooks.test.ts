/** The rooms as they are drawn: what somebody in them sees, and would walk through, is what stands there. */
import { describe, expect, it } from 'vitest';
import type { Vec3Tuple as V } from '@/core/math/vec3';
import { placeAt } from '@/render/vehicle/kit/bodies';
import { pieceMeshes } from '@/render/vehicle/kit/check';
import { xf } from '@/render/vehicle/geom/builder';
import { loadThings, type Loaded } from '../../../tools/things/load';

const ROOMS = ['module-node', 'module-hab', 'module-commons', 'module-ops', 'module-store'];
const things = await loadThings(undefined, [...ROOMS, 'port-h-door', 'port-h-plain']);
const thing = (id: string): Loaded => things.find((t) => t.part.id === id)!;
const FLOOR = -1.05;
/** Half of the way that is kept free, and as high as a helmet reaches over the floor. */
const [HALF, HEAD] = [0.6, 2];
/** Where the middle of the way lies in a room that has a table at one side of it. */
const ASIDE: Readonly<Record<string, number>> = { 'module-commons': 0.45 };

interface Triangle {
  piece: string;
  at: readonly [V, V, V];
}
const sub = (a: V, b: V): V => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a: V, b: V): number => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a: V, b: V): V => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];

/** Everything a thing draws close by, as it stands at rest. */
function drawn(t: Loaded): Triangle[] {
  const { form } = t.part;
  return pieceMeshes(t)!.flatMap(({ name, joint, mesh }) => {
    const place = joint ? placeAt(form!, joint, form!.rest) : null;
    const corner = (i: number): V => {
      const p: V = [mesh.positions[i * 3]!, mesh.positions[i * 3 + 1]!, mesh.positions[i * 3 + 2]!];
      return place ? (xf.apply(place, p) as V) : p;
    };
    return Array.from({ length: mesh.indices.length / 3 }, (_, k): Triangle => ({ piece: name, at: [corner(mesh.indices[k * 3]!), corner(mesh.indices[k * 3 + 1]!), corner(mesh.indices[k * 3 + 2]!)] }));
  });
}

/** How far along `d` from `o` the triangle is met, or Infinity; from behind only with `both`. */
function meet({ at: [a, b, c] }: Triangle, o: V, d: V, both: boolean): number {
  const [e, f] = [sub(b, a), sub(c, a)];
  const p = cross(d, f);
  const det = dot(e, p);
  if (both ? Math.abs(det) < 1e-12 : det < 1e-12) return Infinity;
  const s = sub(o, a);
  const u = dot(s, p) / det;
  const q = cross(s, e);
  const v = dot(d, q) / det;
  if (u < -1e-9 || v < -1e-9 || u + v > 1 + 1e-9) return Infinity;
  const far = dot(f, q) / det;
  return far > 1e-6 ? far : Infinity;
}
const first = (all: readonly Triangle[], o: V, d: V, both = false): { far: number; piece: string } =>
  all.reduce((best, t) => { const far = meet(t, o, d, both); return far < best.far ? { far, piece: t.piece } : best; }, { far: Infinity, piece: '' });
const steps = (from: number, to: number, n: number): number[] => Array.from({ length: n + 1 }, (_, i) => from + ((to - from) * i) / n);

describe('a room as it is drawn', () => {
  it('keeps 1.2 m of its length free from door to door, as high as a helmet', () => {
    for (const id of ROOMS) {
      const all = drawn(thing(id));
      const inWay = new Set<string>();
      const middle = ASIDE[id] ?? 0;
      // Beside the middle the way ends at the caps, where one steps over to the door.
      const end = middle === 0 ? 2.79 : 2.5;
      const inside = ([x, y, z]: V): boolean => Math.abs(x - middle) < HALF - 1e-3 && Math.abs(y) < end && z > FLOOR + 0.01 && z < FLOOR + HEAD;
      for (const t of all) if (t.at.some(inside)) inWay.add(t.piece);
      for (const x of steps(-HALF + 0.005, HALF - 0.005, 24)) for (const z of steps(FLOOR + 0.012, FLOOR + HEAD, 40)) {
        const { far, piece } = first(all, [middle + x, -end, z], [0, 1, 0], true);
        if (far < 2 * end) inWay.add(piece);
      }
      expect([...inWay], id).toEqual([]);
    }
  });

  it('keeps the ways to the doors in a side free as well', () => {
    const all = drawn(thing('module-node'));
    for (const y of steps(-HALF + 0.005, HALF - 0.005, 24)) for (const z of steps(FLOOR + 0.012, FLOOR + HEAD, 40)) {
      const { far, piece } = first(all, [-1.79, y, z], [1, 0, 0], true);
      expect(far, `${piece} at y ${y}, z ${z}`).toBeGreaterThan(3.58);
    }
  });

  it('lets no light in through a wall', () => {
    // From places in the room, every way but out of a door or a window ends on something that is drawn.
    for (const id of ROOMS) {
      const t = thing(id);
      const all = drawn(t);
      const { panes } = t.part.form!;
      const outBy = (o: V, d: V): boolean => {
        const at = (axis: 0 | 1, plane: number): V => { const k = (plane - o[axis]) / d[axis]; return [o[0] + d[0] * k, o[1] + d[1] * k, o[2] + d[2] * k]; };
        const door = (across: number, up: number): boolean => Math.abs(across) < 0.601 && Math.abs(up) < 1.051;
        const end = at(1, Math.sign(d[1]) * 2.8);
        if (door(end[0], end[2])) return true;
        const side = at(0, Math.sign(d[0]) * 1.8);
        if (id === 'module-node' && door(side[1], side[2])) return true;
        return panes.some((p) => {
          const k = dot(sub(p.at, o), p.normal) / dot(d, p.normal);
          const [r, up] = [cross(p.up, p.normal), sub([o[0] + d[0] * k, o[1] + d[1] * k, o[2] + d[2] * k], p.at)];
          return k > 0 && Math.abs(dot(up, r)) < p.width / 2 + 1e-3 && Math.abs(dot(up, p.up)) < p.height / 2 + 1e-3;
        });
      };
      const leaks: string[] = [];
      let looked = 0;
      for (const o of [[0.013, 0.017, 0.3], [0.21, 2.03, 0.51], [-0.33, -2.11, -0.62]] as V[]) for (let i = 0; i < 700; i++) {
        const z = 1 - (2 * (i + 0.5)) / 700;
        const [r, a] = [Math.sqrt(1 - z * z), i * 2.399963];
        const d: V = [r * Math.cos(a), r * Math.sin(a), z];
        if (outBy(o, d)) continue;
        looked++;
        if (first(all, o, d).far === Infinity) leaks.push(`from ${o} along ${d.map((x) => x.toFixed(2))}`);
      }
      expect(leaks, id).toEqual([]);
      expect(looked, id).toBeGreaterThan(1200);
    }
  });

  it('has its door shut without a gap', () => {
    const all = drawn(thing('port-h-door'));
    for (const x of steps(-0.59, 0.59, 59)) for (const z of steps(-1.04, 1.04, 26)) for (const side of [1, -1]) {
      expect(first(all, [x, side, z], [0, -side, 0]).far, `${x} ${z} from ${side}`).toBeLessThan(2);
    }
  });
});

describe('a desk in operations', () => {
  const ops = thing('module-ops');
  const all = drawn(ops);
  const form = ops.part.form!;
  const desks = form.stations;

  it('shows whoever sits at it its three screens, near enough to read and with nothing before them', () => {
    expect(desks).toHaveLength(4);
    const seen = new Set<string>();
    for (const s of desks) {
      const near = form.marks.filter((m) => m.id.startsWith('screen-') && Math.hypot(...sub(m.at, s.eye)) < 1.3);
      expect(near.map((m) => m.id.slice(-1)).sort(), s.id).toEqual(['1', '2', '3']);
      for (const m of near) {
        const way = sub(m.at, s.eye);
        const far = Math.hypot(...way);
        const d = way.map((x) => x / far) as V;
        expect(first(all, s.eye, d).far, `${m.id} from ${s.id}`).toBeGreaterThan(far - 0.02);
        // Without turning more than the head.
        expect(dot(d, s.look!), `${m.id} from ${s.id}`).toBeGreaterThan(Math.cos((40 * Math.PI) / 180));
        expect(dot(d, m.out!), `${m.id} faces ${s.id}`).toBeLessThan(-0.7);
        seen.add(m.id);
      }
    }
    expect(seen.size).toBe(12);
  });

  it('has room for the knees under its top', () => {
    for (const s of desks) {
      // From the front of the cushion to the panel behind the desk, at the height of a knee.
      const from: V = [s.eye[0], s.eye[1] + 0.12, FLOOR + 0.55];
      for (const dx of [-0.2, 0, 0.2]) expect(first(all, [from[0] + dx, from[1], from[2]], [0, 1, 0]).far, s.id).toBeGreaterThan(0.6);
    }
  });
});

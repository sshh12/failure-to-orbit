import { describe, expect, it } from 'vitest';
import { joined, Nearest, samplesOf, trianglesOf, type Shape } from '../../../tools/pack/shape';
import { outline, simplified, visible } from '../../../tools/pack/simplify';

const AT_HOME = { p: [0, 0, 0], q: [0, 0, 0, 1] } as { p: [number, number, number]; q: [number, number, number, number] };
const [WHITE, RED] = [0, 1];

/** An open tube round y, red between y = 4 and 5, with the seam of its maps along one line. */
function tube(radius: number, height: number, sides: number, floors: number): Shape {
  const p: number[] = [];
  const n: number[] = [];
  const uv: number[] = [];
  const index: number[] = [];
  const material: number[] = [];
  for (let j = 0; j <= floors; j++) {
    for (let i = 0; i <= sides; i++) {
      const a = ((i % sides) / sides) * 2 * Math.PI;
      p.push(Math.sin(a) * radius, (j / floors) * height, Math.cos(a) * radius);
      n.push(Math.sin(a), 0, Math.cos(a));
      uv.push(i / sides, (j / floors) * height);
    }
  }
  for (let j = 0; j < floors; j++) {
    for (let i = 0; i < sides; i++) {
      const a = j * (sides + 1) + i;
      index.push(a, a + 1, a + sides + 1, a + 1, a + sides + 2, a + sides + 1);
      const y = ((j + 0.5) / floors) * height;
      material.push(...(y > 4 && y < 5 ? [RED, RED] : [WHITE, WHITE]));
    }
  }
  return { p: Float64Array.from(p), n: Float32Array.from(n), uv: Float32Array.from(uv), mask: new Float32Array(p.length).fill(1), index: Uint32Array.from(index), material: Uint16Array.from(material) };
}

function box(at: [number, number, number], size: number): Shape {
  const p: number[] = [];
  const n: number[] = [];
  const index: number[] = [];
  for (const axis of [0, 1, 2]) {
    for (const side of [-1, 1]) {
      const [b, c] = [(axis + 1) % 3, (axis + 2) % 3];
      const base = p.length / 3;
      for (const [u, v] of [[-1, -1], [1, -1], [1, 1], [-1, 1]] as const) {
        const q = [...at];
        q[axis]! += (side * size) / 2;
        q[b]! += (u * size) / 2;
        q[c]! += (v * size) / 2;
        p.push(...q);
        n.push(...[0, 1, 2].map((a) => (a === axis ? side : 0)));
      }
      index.push(...(side > 0 ? [0, 1, 2, 0, 2, 3] : [0, 2, 1, 0, 3, 2]).map((i) => base + i));
    }
  }
  return { p: Float64Array.from(p), n: Float32Array.from(n), uv: new Float32Array((p.length / 3) * 2), mask: new Float32Array(p.length).fill(1), index: Uint32Array.from(index), material: new Uint16Array(index.length / 3) };
}

const all = (...shapes: Shape[]): Shape => joined(shapes.map((shape) => ({ shape, at: AT_HOME })));
const areaOf = (s: Shape, m: number): number => {
  let sum = 0;
  for (let t = 0; t < trianglesOf(s); t++) {
    if (s.material[t] !== m) continue;
    const [a, b, c] = [0, 1, 2].map((k) => s.p.subarray(s.index[t * 3 + k]! * 3, s.index[t * 3 + k]! * 3 + 3)) as [Float64Array, Float64Array, Float64Array];
    const e = [0, 1, 2].map((k) => b[k]! - a[k]!);
    const f = [0, 1, 2].map((k) => c[k]! - a[k]!);
    sum += Math.hypot(e[1]! * f[2]! - e[2]! * f[1]!, e[2]! * f[0]! - e[0]! * f[2]!, e[0]! * f[1]! - e[1]! * f[0]!) / 2;
  }
  return sum;
};

describe('a tank 4 m across and 10 m long, seen from afar', () => {
  const near = tube(2, 10, 96, 40);

  it.each([0.02, 0.1])('has far fewer triangles and its skin nowhere more than %f m off', (reach) => {
    const far = simplified(near, reach);
    expect(trianglesOf(far)).toBeLessThan(trianglesOf(near) / 8);
    const points = samplesOf(far, 4000);
    for (let i = 0; i < points.length; i += 3) expect(Math.abs(Math.hypot(points[i]!, points[i + 2]!) - 2)).toBeLessThanOrEqual(reach);
    // Both ends are still there.
    expect(Math.min(...far.p.filter((_, i) => i % 3 === 1))).toBeCloseTo(0, 6);
    expect(Math.max(...far.p.filter((_, i) => i % 3 === 1))).toBeCloseTo(10, 6);
  });

  it('keeps its red band where it was, and its maps from sliding', () => {
    const far = simplified(near, 0.02);
    expect(areaOf(far, RED)).toBeCloseTo(areaOf(near, RED), 0);
    for (let t = 0; t < trianglesOf(far); t++) {
      const v = [0, 1, 2].map((k) => far.index[t * 3 + k]!);
      for (const i of v) {
        if (far.material[t] === RED) expect(far.p[i * 3 + 1]).toBeGreaterThan(3.97);
        expect(Math.abs(far.uv[i * 2 + 1]! - far.p[i * 3 + 1]!)).toBeLessThan(0.03);
      }
      expect(Math.max(...v.map((i) => far.uv[i * 2]!)) - Math.min(...v.map((i) => far.uv[i * 2]!))).toBeLessThan(0.5);
    }
  });

  it('loses the bolts on it before it loses its shape', () => {
    const bolts = Array.from({ length: 30 }, (_, i) => box([2 * Math.sin(i / 5), 1 + i / 4, 2 * Math.cos(i / 5)], 0.03));
    const far = simplified(all(near, ...bolts), 0.1);
    expect(trianglesOf(far)).toBeLessThanOrEqual(trianglesOf(simplified(near, 0.1)) * 1.2);
  });
});

describe('a thing at the horizon', () => {
  it('is a few triangles that stand where it stood: a tank with its engine and a mast apart', () => {
    const thing = all(tube(2, 10, 96, 40), tube(0.8, 2, 48, 20), box([9, 1, 0], 1.5));
    const far = outline(thing, 0.5, 100);
    expect(trianglesOf(far)).toBeLessThanOrEqual(100);
    const [a, b] = [new Nearest(thing.p, thing.index), new Nearest(far.p, far.index)];
    for (const [points, from] of [[samplesOf(thing, 3000), b], [samplesOf(far, 3000), a]] as const) {
      for (let i = 0; i < points.length; i += 3) expect(from.distance(points[i]!, points[i + 1]!, points[i + 2]!)).toBeLessThanOrEqual(0.5);
    }
  });

  it('keeps what stands apart even when that takes more triangles than it should have', () => {
    const lamps = all(...Array.from({ length: 12 }, (_, i) => box([i * 40, 0, 0], 1)));
    const far = outline(lamps, 5, 20);
    for (let i = 0; i < 12; i++) expect(new Nearest(far.p, far.index).distance(i * 40, 0, 0), `lamp ${i}`).toBeLessThan(5);
  });
});

it('what is inside a closed box is not carried along', () => {
  const seen = visible(all(box([0, 0, 0], 4), tube(0.5, 1, 24, 4)), 256, () => false);
  expect(trianglesOf(seen)).toBe(12);
  // Unless the box is a cage.
  const cage = box([0, 0, 0], 4);
  cage.material.fill(RED);
  expect(trianglesOf(visible(all(cage, tube(0.5, 1, 24, 4)), 256, () => false, (m) => m === RED))).toBeGreaterThan(12 + 100);
});

/** The houses of a town as they are built: the tunnels between them, and how dark their rooms are while the doors are shut. */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { quat, v3, type Vec3 } from '@/core/math';
import type { BuiltMesh } from '@/render/vehicle/geom/builder';
import { checkMesh } from '@/render/vehicle/geom/validate';
import { kitPart } from '@/render/vehicle/parts/kit';
import { placeTunnels, tunnelModel } from '@/render/vehicle/tunnels';
import { reliefTurned } from '../kit/relief';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadDefs(fsDefSource());
});

const X = { x: 1, y: 0, z: 0 };
const Z = { x: 0, y: 0, z: 1 };

describe('a tunnel between two houses', () => {
  /** A doorway 1.2 m wide and 2.1 m high, seen by who looks along x turned by `yaw` degrees: sill left and right, lintel right and left. */
  const doorway = (sill: Vec3, yaw = 0): Vec3[] =>
    [[0.6, 0], [-0.6, 0], [-0.6, 2.1], [0.6, 2.1]].map(([y, z]) => v3.add(sill, quat.rotate(quat.fromAxisAngle(Z, (yaw * Math.PI) / 180), { x: 0, y: y!, z: z! })));
  const look = { out: 'rubber', in: 'alu-machined', floor: 'floor-room' };
  const rings = [doorway(v3.zero()), doorway({ x: 2.6, y: 0.4, z: 0.3 }, 10)];
  /** What somebody sees who looks from `eye` along `way`: the material of the nearest face that is turned to them. */
  const seen = (m: BuiltMesh, eye: Vec3, way: Vec3): string | null => {
    let [nearest, what] = [Infinity, null as string | null];
    for (const g of m.groups) {
      for (let i = g.start; i < g.start + g.count; i += 3) {
        const [a, b, c] = [0, 1, 2].map((k) => v3.fromTuple([0, 1, 2].map((x) => m.positions[m.indices[i + k]! * 3 + x]!) as [number, number, number])) as [Vec3, Vec3, Vec3];
        const [ab, ac, ae] = [v3.sub(b, a), v3.sub(c, a), v3.sub(eye, a)];
        const n = v3.cross(ab, ac);
        const facing = -v3.dot(way, n);
        if (facing <= 0) continue;
        const e = v3.cross(ae, way);
        const [t, u, v] = [v3.dot(ae, n) / facing, v3.dot(ac, e) / facing, -v3.dot(ab, e) / facing];
        if (t > 0 && t < nearest && u >= -1e-9 && v >= -1e-9 && u + v <= 1 + 1e-9) [nearest, what] = [t, m.materialIds[g.material]!];
      }
    }
    return what;
  };
  const ways = Array.from({ length: 4000 }, (_, i) => {
    const [z, a] = [1 - (2 * i + 1) / 4000, i * 2.399963];
    return { x: Math.sqrt(1 - z * z) * Math.cos(a), y: Math.sqrt(1 - z * z) * Math.sin(a), z };
  });
  /** The tunnel as it is drawn, back in the axes the doorways are given in. */
  const model = (): BuiltMesh[] => {
    const [{ tunnel, p, q }] = placeTunnels([rings], look) as [ReturnType<typeof placeTunnels>[number]];
    const turned = (A: Float32Array, size: number, from: Vec3): Float32Array => {
      const out = A.slice();
      for (let i = 0; i < A.length; i += size) out.set(v3.toTuple(v3.add(from, quat.rotate(q, { x: A[i]!, y: A[i + 1]!, z: A[i + 2]! }))), i);
      return out;
    };
    return (tunnelModel(tunnel).data.lods as BuiltMesh[]).map((m) => ({ ...m, positions: turned(m.positions, 3, p), normals: turned(m.normals, 3, v3.zero()), tangents: turned(m.tangents, 4, v3.zero()) }));
  };

  it('has a floor under whoever walks through it and walls all round them, without a gap', () => {
    const [near] = model();
    const eye = { x: 1.3, y: 0.2, z: 1.85 };
    /** Whether a look ends in one of the two doorways. */
    const leaves = (way: Vec3): boolean =>
      rings.some((ring) => {
        const n = v3.cross(v3.sub(ring[1]!, ring[0]!), v3.sub(ring[3]!, ring[0]!));
        const t = v3.dot(v3.sub(ring[0]!, eye), n) / v3.dot(way, n);
        const at = v3.sub(v3.addScaled(eye, way, t), ring[0]!);
        const [u, v] = [1, 3].map((k) => v3.dot(at, v3.normalize(v3.sub(ring[k]!, ring[0]!))));
        return t > 0 && u! > -0.07 && u! < 1.27 && v! > -0.01 && v! < 2.17;
      });
    const looks = ways.filter((way) => !leaves(way)).map((way) => ({ way, what: seen(near!, eye, way) }));
    expect(looks.length).toBeGreaterThan(3000);
    expect(looks.filter(({ what }) => what === null || what === look.out)).toEqual([]);
    expect(looks.filter(({ way }) => way.z < -0.99).every(({ what }) => what === look.floor)).toBe(true);
  });

  it('is its bellows from outside, near and far', () => {
    for (const m of model()) {
      const eyes = ways.filter((w) => Math.abs(w.x) < 0.5).map((w) => v3.addScaled({ x: 1.3, y: 0.2, z: 1.2 }, w, 8));
      expect(new Set(eyes.map((eye) => seen(m, eye, v3.normalize(v3.sub({ x: 1.3, y: 0.2, z: 1.2 }, eye)))))).toEqual(new Set([look.out]));
    }
  });

  it('has light fall into its relief from the right side', () => {
    for (const m of model()) {
      expect(checkMesh(m)).toMatchObject({ badNormals: 0, badTangents: 0, degenerate: 0, flipped: 0 });
      expect(reliefTurned(m)).toBe(0);
    }
  });
});

describe('a house by day with its doors shut', () => {
  const modelOf = (def: string, name: string): BuiltMesh => kitPart(defs.parts[def]!, defs.parts[def]!.form!).models[name]!.lods[0]! as BuiltMesh;
  /** The least and the most of the sky's light on the corners of a model that `at` picks, by where they are and which way they look. */
  const sky = (m: BuiltMesh, at: (p: Vec3, n: Vec3) => boolean): [number, number] => {
    const of: number[] = [];
    const vec = (A: Float32Array, i: number): Vec3 => ({ x: A[i * 3]!, y: A[i * 3 + 1]!, z: A[i * 3 + 2]! });
    for (let i = 0; i < m.positions.length / 3; i++) if (at(vec(m.positions, i), vec(m.normals, i))) of.push(m.masks![i * 4 + 1]! / 255);
    expect(of.length).toBeGreaterThan(0);
    return [Math.min(...of), Math.max(...of)];
  };
  /** Whether a corner is one of the pieces called `tag`. */
  const piecesOf = (m: BuiltMesh, tag: string): ((p: Vec3) => boolean) => {
    const of = new Set(Array.from(m.indices).filter((_, k) => m.meta.tags[m.meta.triComponent[Math.floor(k / 3)]!] === tag).map((i) => [0, 1, 2].map((a) => m.positions[i * 3 + a]!).join()));
    return (p) => of.has(v3.toTuple(p).join());
  };
  /** The same of the pieces called `tag` that are so near to a window. */
  const byWindow = (vehicle: string, tag: string, at: (p: Vec3, n: Vec3, pane: Vec3) => boolean): [number, number] => {
    const m = modelOf(vehicle, '|');
    const pane = v3.fromTuple(defs.parts[vehicle]!.form!.panes[0]!.at);
    const of = piecesOf(m, tag);
    return sky(m, (p, n) => of(p) && v3.dist(p, pane) < 1.6 && at(p, n, pane));
  };
  const DARK = 0.15;

  it('is dark within: its walls, both its ends and its doors, and light without', () => {
    for (const hull of ['module-hab', 'module-node', 'module-commons']) {
      const m = modelOf(hull, '|');
      // (What fills the gap round a port outside has its back to the wall there, where nobody sees it.)
      const ofWall = piecesOf(m, 'wall');
      expect(sky(m, (p, n) => ofWall(p) && Math.abs(Math.hypot(p.x, p.z) - 2) < 0.01 && p.x * n.x + p.z * n.z < -1.8)[1], `${hull}, walls`).toBeLessThan(DARK);
      for (const end of [1, -1]) {
        const ofEnd = (p: Vec3): boolean => p.y * end > 2.5 && Math.hypot(p.x, p.z) < 2.16;
        expect(sky(m, (p, n) => ofEnd(p) && p.y * end < 2.7 && n.y * end < -0.9)[1], `${hull}, end`).toBeLessThan(DARK);
        expect(sky(m, (p, n) => ofEnd(p) && n.y * end > 0.9)[0], `${hull}, end from outside`).toBeGreaterThan(0.4);
      }
    }
    const leaf = modelOf('port-h-door', 'door|');
    expect(sky(leaf, (_, n) => n.y > 0.9)[1]).toBeGreaterThan(0.8);
    expect(sky(leaf, (_, n) => n.y < -0.9)[1]).toBeLessThan(DARK);
  });

  it('is dark within round its windows too: the frames, and a shutter that has been run shut', () => {
    for (const hull of ['module-hab', 'module-commons']) expect(byWindow(hull, 'frame', (p, n, pane) => n.x < 0.3 && p.x < pane.x)[1], `${hull}, frame`).toBeLessThan(DARK);
    const shutter = modelOf('module-commons', 'shutter|');
    expect(sky(shutter, (_, n) => n.x < -0.6)[1], 'shutter from within').toBeLessThan(DARK);
    expect(sky(shutter, (_, n) => n.x > 0.6)[0], 'shutter from outside').toBeGreaterThan(0.8);
  });

  it('keeps the light of the hull that stands out into a port at its side, before the door there', () => {
    const jamb = (p: Vec3, n: Vec3): boolean => Math.abs(n.y) > 0.9 && Math.abs(Math.abs(p.y) - 0.6) < 0.02 && Math.abs(p.z) < 1.12;
    const m = modelOf('module-node', '|');
    for (const side of [1, -1]) {
      expect(sky(m, (p, n) => jamb(p, n) && p.x * side > 1.9)[0], 'before the door').toBeGreaterThan(0.8);
      expect(sky(m, (p, n) => jamb(p, n) && p.x * side > 1.5 && p.x * side < 1.88)[1], 'behind it').toBeLessThan(DARK);
    }
  });

  it('keeps the light of what is outdoors: the rim of a port, the sides of a window before its glass, and what runs beside it', () => {
    expect(sky(modelOf('port-h-door', '|'), (p, n) => Math.hypot(p.x, p.z) > 1.4 && p.x * n.x + p.z * n.z > 1.3)[0]).toBeGreaterThan(0.8);
    const window = defs.parts['module-commons']!.form!.panes[0]!;
    const side = (radius: number) => (p: Vec3, n: Vec3): boolean =>
      Math.abs(Math.hypot(p.x, p.z) - radius) < 0.02 && p.x > 1.8 && Math.abs(v3.dot(n, X)) < 0.5 && Math.abs(p.y - window.at[1]) < window.width / 2 + 0.01 && Math.abs(p.z - window.at[2]) < window.height / 2 + 0.01;
    expect(sky(modelOf('module-commons', '|'), side(2.2))[0]).toBeGreaterThan(0.6);
    expect(sky(modelOf('module-commons', '|'), side(2))[1]).toBeLessThan(DARK);
    for (const tag of ['rod', 'tube']) expect(byWindow('module-commons', tag, (p) => Math.hypot(p.x, p.z) > 2.2)[0], tag).toBeGreaterThan(0.5);
  });
});

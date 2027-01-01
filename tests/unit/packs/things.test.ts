import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { DefLibrary, PartDef } from '@/core/contracts/defs';
import type { LookPiece } from '@/core/contracts/form';
import type { PieceDef } from '@/render/vehicle/kit';
import { analyzeVehicle } from '@/sim/vessel/analyze';
import { levelsOf, partLook, type Look } from '../../../tools/pack/look';
import { menuFacts } from '../../../tools/server/menuFacts';
import { turning, trianglesOf } from '../../../tools/pack/shape';
import { loadLibrary } from '../../../tools/sim/realWorld';

// A flag on a pole: its cloth to +x of the pole, on both sides, with a face for each.
const flag = vi.hoisted((): PieceDef => ({
  id: 'flag',
  faces: ['front', 'back'],
  args: { width: { is: 'number', or: 2 } },
  make: ({ width }, ctx, b) => {
    const sheet = (z: number, out: number): void => {
      b.begin(false);
      const v = ([[0, 0], [width, 0], [width, 1], [0, 1]] as [number, number][]).map(([x, y]) => b.v(x, y, z, 0, 0, out, 1, 0, 0, x, y));
      if (out > 0) b.quad(v[0]!, v[1]!, v[2]!, v[3]!);
      else b.quad(v[3]!, v[2]!, v[1]!, v[0]!);
    };
    ctx.face('front');
    sheet(0.01, 1);
    ctx.face('back');
    sheet(-0.01, -1);
  },
}));
vi.mock('@/render/vehicle/kit', async (original) => {
  const real = await original<typeof import('@/render/vehicle/kit')>();
  return { ...real, PIECES: new Map([...real.PIECES, ['flag', flag]]) };
});

let defs: DefLibrary;
beforeAll(async () => void (defs = await loadLibrary()));

/** Every triangle of the thing at rest: its corners, the normal it is lit with and its material. */
function trianglesAtRest(look: Look): { corners: number[][]; normal: number[]; material: string }[] {
  return look.pieces.flatMap(({ shape: s, rest }) =>
    rest.flatMap(({ p, q }) => {
      const turn = turning(q);
      const point = (v: number): number[] => {
        const out = new Float64Array(3);
        turn(s.p, v * 3, out, 0);
        return [...out].map((x, a) => x + p[a]!);
      };
      return Array.from({ length: trianglesOf(s) }, (_, t) => {
        const v = [...s.index.subarray(t * 3, t * 3 + 3)];
        const n = new Float32Array(3);
        turn(s.n, v[0]! * 3, n, 0);
        return { corners: v.map(point), normal: [...n], material: look.materials[s.material[t]!]! };
      });
    }),
  );
}

/** Which way a triangle faces: its corners run round it counter-clockwise. */
function facing([a, b, c]: number[][]): number[] {
  const e = [0, 1, 2].map((k) => b![k]! - a![k]!);
  const f = [0, 1, 2].map((k) => c![k]! - a![k]!);
  return [e[1]! * f[2]! - e[2]! * f[1]!, e[2]! * f[0]! - e[0]! * f[2]!, e[0]! * f[1]! - e[1]! * f[0]!];
}
const along = (a: readonly number[], b: readonly number[]): number => a.reduce((s, x, i) => s + x * b[i]!, 0);

describe('a thing nobody has drawn yet', () => {
  const bare = (): PartDef => Object.values(defs.parts).find((p) => p.form && !p.look && !p.visual)!;

  it('is seen as what one bumps into: as large as its form says, every face turned outwards', () => {
    const part = bare();
    const triangles = trianglesAtRest(partLook(defs, part.id));
    expect(triangles.length).toBeGreaterThan(50);
    for (const t of triangles) expect(along(facing(t.corners), t.normal)).toBeGreaterThan(0);
    const { min, max } = part.form!.envelope;
    for (const a of [0, 1, 2]) {
      const at = triangles.flatMap((t) => t.corners.map((c) => c[a]!));
      expect(Math.min(...at)).toBeGreaterThan(min[a]! - 0.1);
      expect(Math.max(...at)).toBeLessThan(max[a]! + 0.1);
      expect(Math.max(...at) - Math.min(...at)).toBeGreaterThan((max[a]! - min[a]!) * 0.6);
    }
  });

  it('comes in its coarser levels too, each with no more triangles than the one before', () => {
    const levels = levelsOf(partLook(defs, bare().id));
    expect(levels.map((l) => l.level)).toEqual([1, 2, 3]);
    const count = levels.map((l) => l.look.pieces.reduce((s, p) => s + trianglesOf(p.shape), 0));
    expect(count[1]).toBeLessThanOrEqual(count[0]!);
    expect(count[2]).toBeLessThanOrEqual(count[1]!);
  });
});

describe('a thing put together from pieces', () => {
  const wearing = (...kit: LookPiece[]): Look => {
    const part = Object.values(defs.parts).find((p) => p.form)!;
    const look = { form: part.form!.id, model: { kit }, paint: { body: { default: 'x', choices: [] } }, sounds: [], lamps: [], screens: [] };
    return partLook({ ...defs, parts: { ...defs.parts, [part.id]: { ...part, look } } }, part.id);
  };
  const piece: LookPiece = { piece: 'flag', zone: null, at: [10, 0, 0], turn: [0, 0, 0, 1], mirrored: false, materials: { '*': 'paint-white', back: 'paint-red' }, args: {} };

  it('has each piece where the look puts it, and the second of a pair as its image in a mirror', () => {
    const right = trianglesAtRest(wearing(piece));
    const left = trianglesAtRest(wearing({ ...piece, at: [-10, 0, 0], mirrored: true }));
    const xs = (list: typeof right): number[] => list.flatMap((t) => t.corners.map((c) => c[0]!));
    expect([Math.min(...xs(right)), Math.max(...xs(right))]).toEqual([10, 12]);
    expect([Math.min(...xs(left)), Math.max(...xs(left))]).toEqual([-12, -10]);
    // A mirror turns nothing inside out: the red side is still seen from behind.
    for (const t of [...right, ...left]) {
      expect(along(facing(t.corners), t.normal)).toBeGreaterThan(0);
      expect(t.normal[2]).toBe(t.material === 'paint-red' ? -1 : 1);
    }
  });

  it('stops with the name of what is wrong with its look', () => {
    expect(() => wearing({ ...piece, piece: 'sail' })).toThrow(/no piece "sail"/);
    expect(() => wearing({ ...piece, args: { width: 'wide' } })).toThrow(/"width".*number/);
    expect(() => wearing({ ...piece, materials: { back: 'paint-red' } })).toThrow(/"front".*no material/);
    expect(() => wearing({ ...piece, materials: { '*': 'velvet' } })).toThrow(/no material "velvet"/);
  });
});

describe('what the menu says before the game is there', () => {
  it('is what the game will say: the ships on offer with their true numbers, and every site with its pads', () => {
    const facts = menuFacts(defs);
    expect(facts.vehicles.length).toBeGreaterThan(3);
    for (const v of facts.vehicles) {
      const can = analyzeVehicle(defs, defs.vehicles[v.id]!);
      expect(v.massKg).toBeCloseTo(can.massWet, -1);
      expect(v.heightM).toBeCloseTo(can.height, 0);
      expect(v.seats).toBe(can.crewCapacity);
      if (v.deltaV !== null) expect(v.deltaV).toBeCloseTo(can.deltaVTotal, -1);
      // What gets to orbit has room for something, and not for more than such a rocket ever lifted.
      expect(v.payloadKg === null).toBe(can.deltaVInOrbit === null || v.deltaV === null);
      if (v.payloadKg !== null) {
        expect(v.payloadKg).toBeGreaterThan(0);
        expect(v.payloadKg).toBeLessThan(v.massKg * 0.1);
      }
      expect(v.name.length * v.blurb.length).toBeGreaterThan(0);
      expect(v.reach).not.toContain(defs.rootBodyId);
    }
    // A new player is shown first what is made for them.
    expect(facts.vehicles[0]!.difficulty).toBe('beginner');
    expect(facts.places.map((p) => p.id).sort()).toEqual(Object.keys(defs.sites).sort());
    for (const p of facts.places) expect(p.pads.length).toBe(defs.sites[p.id]!.pads.length);
  });
});

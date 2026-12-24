import { describe, expect, it } from 'vitest';
import { kindOf, openPiece, PackError, readPack } from '@/core/packs';
import { Numbering, type Piece } from '../../../tools/pack/piece';
import type { Shape } from '../../../tools/pack/shape';
import { meshContent, writePack } from '../../../tools/pack/writePack';

const buffer = (b: Buffer): ArrayBuffer => b.buffer.slice(b.byteOffset, b.byteOffset + b.length) as ArrayBuffer;
const NOTHING = { looks: {}, ground: null };

/** A wavy sheet of n x n squares, 20 m wide, of concrete with a fence along the far half. */
function sheet(n: number, numbers: Numbering): Shape {
  const side = n + 1;
  const p = new Float64Array(side * side * 3);
  const normal = new Float32Array(p.length);
  const uv = new Float32Array(side * side * 2);
  const mask = new Float32Array(p.length);
  for (let i = 0; i < side * side; i++) {
    const [x, z] = [((i % side) / n) * 20 - 5, (Math.floor(i / side) / n) * 20 + 30];
    p.set([x, Math.sin(x / 3) + 100, z], i * 3);
    const l = Math.hypot(Math.cos(x / 3) / 3, 1);
    normal.set([-Math.cos(x / 3) / 3 / l, 1 / l, 0], i * 3);
    uv.set([x * 1.5, z * 1.5], i * 2);
    mask.set([0.5, (i % 16) / 15, 1], i * 3);
  }
  const index: number[] = [];
  const material: number[] = [];
  const [wall, fence] = [numbers.of('concrete-wall'), numbers.of('chainlink')];
  for (let i = 0; i < n * n; i++) {
    const a = Math.floor(i / n) * side + (i % n);
    index.push(a, a + side, a + 1, a + 1, a + side, a + side + 1);
    // Every other row first, so that the two do not come in order.
    const m = Math.floor(i / n) % 2 === 0 ? fence : wall;
    material.push(m, m);
  }
  return { p, n: normal, uv, mask, index: Uint32Array.from(index), material: Uint16Array.from(material) };
}

function sheetPack(n: number): { shape: Shape; numbers: Numbering; pack: ReturnType<typeof writePack> } {
  const numbers = new Numbering();
  const shape = sheet(n, numbers);
  const piece: Piece = { joint: 'door', zone: 'hall', glass: false, rest: [{ p: [1, 2, 3], q: [0, 0, 0, 1] }], shape };
  const content = meshContent({ look: { id: 'sheet', materials: numbers.list, pieces: [piece], centre: [5, 100, 40], radius: 15 }, level: 1 });
  return { shape, numbers, pack: writePack('look:sheet', [content], NOTHING) };
}

describe('a mesh that went through a pack', () => {
  it('is the same to the eye: places within 0.2 mm, normals within a degree, maps within a hundredth of a repeat, each triangle its material', () => {
    const { shape, numbers, pack } = sheetPack(40);
    const read = readPack(buffer(pack.file));
    const entry = read.mesh('sheet', 1)!;
    expect(entry.pieces).toHaveLength(1);
    const piece = entry.pieces[0]!;
    expect([piece.joint, piece.zone, piece.rest[0]!.p]).toEqual(['door', 'hall', [1, 2, 3]]);
    const open = openPiece(entry, piece, read.bytes(entry));
    expect(open.indices.length).toBe(shape.index.length);
    // The triangles in their new order: what is cut out behind the rest.
    const cut = shape.material.reduce((s, m) => s + (numbers.list[m] === 'chainlink' ? 3 : 0), 0);
    expect(piece.solid).toBe(shape.index.length - cut);
    const order = [...shape.material.keys()].sort((a, b) => Number(numbers.list[shape.material[a]!] === 'chainlink') - Number(numbers.list[shape.material[b]!] === 'chainlink') || a - b);
    order.forEach((t, i) => {
      const at = [0, 1, 2].map((c) => ({ was: shape.index[t * 3 + c]!, is: open.indices[i * 3 + c]! }));
      const wholeRepeats = [0, 1].map((a) => Math.round(open.uvs[at[0]!.is * 2 + a]! - shape.uv[at[0]!.was * 2 + a]!));
      for (const { was, is } of at) {
        expect(entry.materials[open.material[is]!]!.id).toBe(numbers.list[shape.material[t]!]);
        expect(Math.hypot(...[0, 1, 2].map((a) => open.positions[is * 3 + a]! - shape.p[was * 3 + a]!))).toBeLessThan(2e-4 * 2);
        expect([0, 1, 2].reduce((s, a) => s + open.normals[is * 3 + a]! * shape.n[was * 3 + a]!, 0)).toBeGreaterThan(Math.cos(Math.PI / 180));
        // (Whole repeats may be taken off, the same ones for a triangle.)
        for (let a = 0; a < 2; a++) expect(Math.abs(open.uvs[is * 2 + a]! - shape.uv[was * 2 + a]! - wholeRepeats[a]!)).toBeLessThan(0.01);
        expect(open.soot[is]!).toBeCloseTo(shape.mask[was * 3 + 1]!, 5);
        expect(open.occlusion[is]!).toBeCloseTo(shape.mask[was * 3]!, 2);
      }
    });
  });

  it('may have more corners than a 16-bit index counts: it comes in several pieces', () => {
    const { shape, pack } = sheetPack(260);
    const read = readPack(buffer(pack.file));
    const entry = read.mesh('sheet', 1)!;
    expect(entry.pieces.length).toBeGreaterThan(1);
    expect(entry.pieces.reduce((s, p) => s + p.i[1], 0)).toBe(shape.index.length);
    for (const p of entry.pieces) {
      const { indices } = openPiece(entry, p, read.bytes(entry));
      for (const i of indices) if (i >= p.v[1]) throw new Error('an index points outside its piece');
    }
  });
});

describe('a pack', () => {
  const words = (text: string): Uint8Array => new TextEncoder().encode(text);
  const stars = (id: string, bytes: Uint8Array): { entry: { kind: 'stars'; id: string; count: number }; bytes: Uint8Array } => ({ entry: { kind: 'stars', id, count: 0 }, bytes });

  it('gives back what was put in, and holds twice the same thing once', () => {
    const one = writePack('kit', [stars('a', words('seven b')), stars('b', words('other'))], NOTHING);
    const two = writePack('kit', [stars('a', words('seven b')), stars('b', words('other')), stars('c', words('seven b'))], NOTHING);
    const read = readPack(buffer(two.file));
    expect(read.all('stars').map((e) => new TextDecoder().decode(read.bytes(e)))).toEqual(['seven b', 'other', 'seven b']);
    const data = (p: typeof one): number => p.file.length - 8 - p.file.readUInt32LE(4);
    expect(data(two)).toBe(data(one));
  });

  it('is refused when it was cut short, is something else or of another version', () => {
    const { file } = writePack('kit', [stars('a', words('some bytes that matter'))], NOTHING);
    expect(() => readPack(buffer(file))).not.toThrow();
    for (const n of [0, 7, 40, file.length - 8]) expect(() => readPack(buffer(file.subarray(0, n))), `${n} bytes`).toThrow(PackError);
    expect(() => readPack(buffer(Buffer.from('<!doctype html><title>Not found</title>')))).toThrow(PackError);
    expect(() => readPack(buffer(Buffer.from(file.toString('latin1').replace('"v":1', '"v":2'), 'latin1')))).toThrow(PackError);
    expect(() => kindOf('music')).toThrow();
  });

  it('that weighs more than a phone should wait for is not made', () => {
    const noise = new Uint8Array(700_000);
    for (let i = 0, x = 1; i < noise.length; i++) noise[i] = (x = (x * 48271) % 2147483647) >> 7;
    expect(() => writePack('look:a', [stars('a', noise)], NOTHING)).toThrow(/limit/);
    expect(() => writePack('place:a', [stars('a', noise)], NOTHING)).not.toThrow();
  });
});

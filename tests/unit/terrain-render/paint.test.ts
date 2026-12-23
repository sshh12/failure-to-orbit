/**
 * What is drawn on the ground is what lies under a wheel: a tile's block of paint, read the way the shader reads it
 * (shaders/paint.ts), against the surface the ground authority answers, for tiles from a yard to a county.
 */
import { describe, expect, it } from 'vitest';
import surfaces from '../../../data/defs/surfaces.json';
import type { BodyDef, EarthworkDef } from '@/core/contracts/defs';
import { surfaceLibrary } from '@/core/defs/earthworks';
import { v3, type Vec3 } from '@/core/math';
import { GroundPaint, LOOK_CODE, PAINT_CELLS, PAINT_INDEX_ROW, PAINT_SEGMENT_ROW, PAINT_SEGMENT_ROWS } from '@/render/terrain/paint';
import { tangentFrame } from '@/terrain/earthworks';
import { GroundWorks } from '@/terrain/groundWorks';

const R = 6_371_000;
const library = surfaceLibrary(surfaces, (what) => {
  throw new Error(what);
});
const O = v3.normalize({ x: -0.86, y: -0.39, z: 0.32 });
const frame = tangentFrame(O);

const works: EarthworkDef[] = [
  { kind: 'ribbon', id: 'road', width: 8, surface: 'asphalt', shoulder: { width: 2, surface: 'gravel' }, bend: 40, markings: { kind: 'road' }, points: [[-3000, -200], [-900, -40], [-500, 300], [100, 260], [700, -500], [4200, -900]] },
  { kind: 'ribbon', id: 'spur', width: 7, surface: 'asphalt', shoulder: { width: 2, surface: 'gravel' }, bend: 20, points: [[100, 260], [180, 420], [60, 700]] },
  { kind: 'area', id: 'runway', east: -200, north: 1300, length: 1800, width: 45, headingDeg: 50, surface: 'concrete', shoulder: { width: 7.5, surface: 'packed-soil' }, markings: { kind: 'runway', designators: ['05', '23'] } },
  { kind: 'area', id: 'yard', east: 60, north: 760, length: 120, width: 90, headingDeg: 10, surface: 'concrete' },
];
const body = { id: 'b', radius: R, terrain: { modifiers: [{ kind: 'earthworks', latDeg: (Math.asin(O.z) * 180) / Math.PI, lonDeg: (Math.atan2(O.y, O.x) * 180) / Math.PI, works }] } } as unknown as BodyDef;
const ground = new GroundWorks(body, []);
const paint = new GroundPaint(ground.strips, library, R);

const place = (e: number, n: number): Vec3 => {
  const w = Math.sqrt(R * R - e * e - n * n);
  return v3.add(v3.add(v3.scale(O, w), v3.scale(frame.east, e)), v3.scale(frame.north, n));
};

/** Look code at a place of a tile, and the distance to the nearest edge there; what `paintAt` does without its softening. */
function read(block: Float32Array, middle: Vec3, at: Vec3): { look: number; edge: number } {
  const u = new Uint32Array(block.buffer);
  const row = (r: number): number[] => Array.from(block.subarray(4 * r, 4 * r + 4));
  const local = v3.sub(at, middle);
  const axis = (r: number): number => row(r)[0]! * local.x + row(r)[1]! * local.y + row(r)[2]! * local.z;
  const [x, y] = [axis(0), axis(1)];
  const [gx, gy, kx, ky] = row(2) as [number, number, number, number];
  const c = (v: number): number => Math.min(PAINT_CELLS - 1, Math.max(0, Math.floor(v)));
  const head = u[12 + c((y - gy) * ky) * PAINT_CELLS + c((x - gx) * kx)]!;
  let paved = 0;
  let loose = 0;
  let edge = Infinity;
  for (let i = 0; i < (head & 255); i++) {
    const r = PAINT_SEGMENT_ROW + PAINT_SEGMENT_ROWS * u[4 * PAINT_INDEX_ROW + (head >> 8) + i]!;
    const [ax, ay, bx, by] = row(r) as [number, number, number, number];
    const [px, py, qx, qy] = row(r + 1) as [number, number, number, number];
    const [, , half, wide] = row(r + 2) as [number, number, number, number];
    const code = u[4 * (r + 3)]!;
    const da = (x - ax) * px + (y - ay) * py;
    const db = (bx - x) * qx + (by - y) * qy;
    if ((da < 0 && !(code & 0x1000)) || (db < 0 && !(code & 0x2000)) || da + db <= 0) continue;
    const l = Math.hypot(bx - ax, by - ay);
    const side = Math.abs(((y - ay) * (bx - ax) - (x - ax) * (by - ay)) / l);
    const over = Math.max(-da, -db, 0);
    const out = (h: number): number => (over > 0 ? Math.hypot(over, Math.max(0, side - h)) : side - h);
    edge = Math.min(edge, Math.abs(out(half)), Math.abs(out(wide)));
    if (out(half) <= 0) paved = code & 15;
    else if (out(wide) <= 0) loose = (code >> 4) & 15;
  }
  return { look: paved || loose, edge };
}

describe('the paint of a tile', () => {
  it.each([60, 480, 3800, 8000])('of %d m shows the surface that lies under a wheel', (size) => {
    // Edges may move by the thinning of the lines, a fraction of a pixel of the tile.
    const slack = Math.max(0.02, size / 1500);
    const span = Math.min(size, 3000);
    let compared = 0;
    let paved = 0;
    for (let k = 0; k < 160; k++) {
      const middle = place(-1500 + ((k * 787) % 3000), -700 + ((k * 1213) % 2700));
      const dir = v3.normalize(middle);
      const f = tangentFrame(dir);
      const block = paint.block(dir, size);
      for (let i = 0; i < 60; i++) {
        const a = (((i * 37) % 61) / 61 - 0.5) * span;
        const b = (((i * 23) % 59) / 59 - 0.5) * span;
        const at = v3.scale(v3.normalize(v3.add(v3.add(middle, v3.scale(f.east, a)), v3.scale(f.north, b))), R);
        const d = v3.normalize(at);
        const truth = ground.surfaceAt(d.x, d.y, d.z);
        const look = truth === null ? 0 : LOOK_CODE[library.classes[truth]!.look];
        const drawn = block ? read(block, middle, at) : { look: 0, edge: Infinity };
        if (drawn.edge < slack) continue;
        expect(drawn.look, `tile ${k}, ${a.toFixed(1)} ${b.toFixed(1)}`).toBe(look);
        compared++;
        if (look > 0) paved++;
      }
    }
    expect(compared).toBeGreaterThan(5000);
    expect(paved).toBeGreaterThan(20);
  });

  it('is none where no work comes near, nor on a tile so wide that all of it is under a pixel', () => {
    expect(paint.block(v3.normalize(place(40_000, 0)), 400)).toBeNull();
    expect(paint.block(O, 400_000)).toBeNull();
  });
});

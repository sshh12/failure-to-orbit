/**
 * The frame's local lights (src/render/core/frame/lightGrid.ts): every light that reaches a point of the picture is
 * found there, a pixel is not charged for lamps far from it, and where a scene has more lights than a frame holds
 * none of them comes or goes at once.
 */
import { describe, expect, it } from 'vitest';
import type { LocalLight } from '@/core/contracts/render';
import { quat, v3, type Vec3 } from '@/core/math';
import { buildProjection, LIGHT_GRID_FLOATS, LIGHT_GRID_OFFSET, LIGHT_MASK_WORDS, chooseLights, lightSlice, MAX_LIGHTS, packLightGrid, type GridLight, type LightView } from '@/render/core';
import { LIGHT_GRID } from '@/render/core/shaders/chunksFrame';

let seed = 1;
const rnd = (): number => {
  seed = (seed * 1103515245 + 12345) & 0x7fffffff;
  return seed / 0x7fffffff;
};
const between = (a: number, b: number): number => a + (b - a) * rnd();

/** The camera at the origin looking along -Z, up +Y. */
const camera = (lensShift: [number, number] = [0, 0]): LightView => ({ view: Float64Array.from([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]), projection: buildProjection(1, 1600, 900, [0, 0], lensShift) });
const lamp = (posRelCam: Vec3, range: number, power = 1000): LocalLight => ({ kind: 'point', posRelCam, intensity: [power, power, power], range });

/** What the shader does with a point of the picture (chunk local_lights): the lights in its tile's and its slice's masks. */
function lightsAt(p: Vec3, v: LightView, chosen: readonly GridLight[]): number[] | null {
  const data = new ArrayBuffer(LIGHT_GRID_FLOATS * 4);
  const u = new Uint32Array(data);
  packLightGrid(new Float32Array(data), u, chosen);
  return readAt(p, v, u);
}
function readAt(p: Vec3, v: LightView, u: Uint32Array): number[] | null {
  const { tanHalfFovX, tanHalfFovY, lensShift } = v.projection;
  const depth = -p.z;
  const tx = Math.floor(((p.x / tanHalfFovX / depth + lensShift[0]) * 0.5 + 0.5) * LIGHT_GRID.tilesX);
  const ty = Math.floor(((p.y / tanHalfFovY / depth + lensShift[1]) * 0.5 + 0.5) * LIGHT_GRID.tilesY);
  if (depth <= 0 || tx < 0 || ty < 0 || tx >= LIGHT_GRID.tilesX || ty >= LIGHT_GRID.tilesY) return null;
  const found: number[] = [];
  for (let w = 0; w < LIGHT_MASK_WORDS; w++) {
    const bits = u[LIGHT_GRID_OFFSET.slices + lightSlice(depth) * LIGHT_MASK_WORDS + w]! & u[LIGHT_GRID_OFFSET.tiles + (ty * LIGHT_GRID.tilesX + tx) * LIGHT_MASK_WORDS + w]!;
    for (let b = 0; b < 32; b++) if (bits & (1 << b)) found.push(w * 32 + b);
  }
  return found;
}

describe('the light grid', () => {
  it('finds every light that reaches a point of the picture, in the order the features gave them', () => {
    for (const shift of [[0, 0], [0.4, -0.3]] as [number, number][]) {
      const v = camera(shift);
      const lights: LocalLight[] = [];
      for (let i = 0; i < 240; i++) {
        const at = { x: between(-150, 150), y: between(-80, 80), z: between(-400, 20) };
        lights.push(i % 3 === 0 ? { ...lamp(at, between(2, 60)), kind: 'capsule', endRelCam: v3.add(at, { x: between(-30, 30), y: between(-30, 30), z: between(-30, 30) }) } : lamp(at, between(2, 60)));
      }
      const chosen = chooseLights(lights, v);
      expect(chosen.map((c) => lights.indexOf(c.light))).toEqual([...chosen.map((c) => lights.indexOf(c.light))].sort((a, b) => a - b));
      const data = new ArrayBuffer(LIGHT_GRID_FLOATS * 4);
      const u = new Uint32Array(data);
      packLightGrid(new Float32Array(data), u, chosen);
      let reached = 0;
      let given = 0;
      let points = 0;
      for (let k = 0; k < 4000; k++) {
        const depth = 0.1 * 2 ** between(0, 12);
        const { tanHalfFovX: kx, tanHalfFovY: ky } = v.projection;
        const p = { x: (between(-1, 1) - shift[0]) * kx * depth, y: (between(-1, 1) - shift[1]) * ky * depth, z: -depth };
        const found = readAt(p, v, u);
        if (!found) continue;
        points++;
        given += found.length;
        lights.forEach((l) => {
          const a = l.posRelCam;
          const ab = v3.sub(l.endRelCam ?? a, a);
          const t = Math.max(0, Math.min(1, v3.dot(v3.sub(p, a), ab) / Math.max(v3.dot(ab, ab), 1e-9)));
          if (v3.len(v3.sub(v3.addScaled(a, ab, t), p)) >= l.range) return;
          reached++;
          expect(found.some((i) => chosen[i]!.light === l)).toBe(true);
        });
      }
      expect(reached).toBeGreaterThan(1000);
      expect(given / points).toBeLessThan(0.2 * chosen.length);
    }
  });

  it('a pixel of a field of 200 lamps is charged for the few round it', () => {
    const v = camera();
    const lamps: LocalLight[] = [];
    for (let i = 0; i < 20; i++) for (let j = 0; j < 10; j++) lamps.push(lamp({ x: (i - 9.5) * 25, y: -12, z: -40 - j * 25 }, 30));
    const chosen = chooseLights(lamps, v);
    const at = lightsAt({ x: 3, y: -20, z: -120 }, v, chosen)!;
    expect(at.length).toBeGreaterThan(0);
    expect(at.length).toBeLessThan(24);
  });

  it('leaves out lights that reach nothing in the view', () => {
    const v = camera();
    const behind = lamp({ x: 0, y: 0, z: 50 }, 20);
    const beside = lamp({ x: 200, y: 0, z: -50 }, 20);
    const seen = lamp({ x: 0, y: 0, z: -50 }, 20);
    const round = lamp({ x: 0, y: 0, z: 5 }, 20);
    expect(chooseLights([behind, beside, seen, round], v).map((c) => c.light)).toEqual([seen, round]);
  });
});

describe('more lights in view than a frame holds', () => {
  const field = Array.from({ length: 700 }, () => ({ at: { x: between(-200, 200), y: between(-30, 5), z: between(-200, 200) }, power: between(200, 4000) }));

  it('holds the ones that contribute most', () => {
    const v = camera();
    const chosen = chooseLights(field.map((f) => lamp({ ...f.at, z: -30 - Math.abs(f.at.z) }, 60, f.power)), v);
    expect(chosen.length).toBe(MAX_LIGHTS);
  });

  it('NONE COMES OR GOES AT ONCE: while the camera turns and moves, no light changes by a visible step between two frames', () => {
    // (By how deep its reach is in the picture: a light just past the edge shows at the edge only.)
    let last = new Map<number, number>();
    let biggest = 0;
    let changes = 0;
    for (let k = 0; k < 900; k++) {
      const turn = quat.fromAxisAngle({ x: 0, y: 1, z: 0 }, k * 0.002);
      const eye = { x: k * 0.02, y: 0, z: 0 };
      const lights = field.map((f) => lamp(quat.rotate(turn, v3.sub(f.at, eye)), 60, f.power));
      const now = new Map<number, number>();
      for (const c of chooseLights(lights, camera())) now.set(lights.indexOf(c.light), c.weight * c.reach.inside);
      if (k > 0) {
        for (const i of new Set([...last.keys(), ...now.keys()])) {
          const d = Math.abs((now.get(i) ?? 0) - (last.get(i) ?? 0));
          if (d > 0) changes++;
          biggest = Math.max(biggest, d);
        }
      }
      last = now;
    }
    expect(changes).toBeGreaterThan(100);
    expect(biggest).toBeLessThan(0.2);
  });

  it('a held camera holds its lights', () => {
    const lights = field.map((f) => lamp(f.at, 60, f.power));
    const once = chooseLights(lights, camera());
    expect(chooseLights(lights, camera())).toEqual(once);
  });
});

import { describe, expect, it } from 'vitest';
import type { MeshEntry } from '@/core/packs';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { lookMesh, type LookSource } from '@/render/shared/looks';
import { LookStore } from '../../tools/pack/lookStore';
import type { Piece } from '../../tools/pack/piece';
import { sceneOf, TOWN_SCENES } from './liteScenes';
import { D, defs, GROUND, MOST_DRAWS, MOST_TRIANGLES, PLAIN, stage } from './liteStage';

/** The looks a page gets out of packs, made here. */
function asPacked(): LookSource {
  const store = new LookStore(defs);
  return {
    async ask(look, level) {
      if (!defs.parts[look] && !look.startsWith('vehicle:')) return null;
      const of = store.levels(look).levels.map(({ entry, bytes }) => ({ entry: entry as MeshEntry, bytes })).filter((l) => l.entry.level <= level);
      const best = of[of.length - 1];
      return best ? lookMesh({ ...best.entry, hash: best.entry.id }, new Uint8Array(best.bytes)) : null;
    },
  };
}

/** What of a thing an eye in its axes sees first in a direction: the room the piece is of. Undefined: nothing of it is there. */
function seenFrom(pieces: readonly Piece[], [x, y, z]: readonly [number, number, number], [u, v, w]: readonly [number, number, number]): string | null | undefined {
  let zone: string | null | undefined;
  let near = Infinity;
  for (const piece of pieces) {
    const { p, index } = piece.shape;
    for (let i = 0; i < index.length; i += 3) {
      const [a, b, c] = [index[i]! * 3, index[i + 1]! * 3, index[i + 2]! * 3];
      const [e1, e2] = [[p[b]! - p[a]!, p[b + 1]! - p[a + 1]!, p[b + 2]! - p[a + 2]!] as const, [p[c]! - p[a]!, p[c + 1]! - p[a + 1]!, p[c + 2]! - p[a + 2]!] as const];
      const h = [v * e2[2] - w * e2[1], w * e2[0] - u * e2[2], u * e2[1] - v * e2[0]] as const;
      const k = e1[0] * h[0] + e1[1] * h[1] + e1[2] * h[2];
      // (Its back is not drawn.)
      if (k < 1e-9) continue;
      const s = [x - p[a]!, y - p[a + 1]!, z - p[a + 2]!] as const;
      const m = (s[0] * h[0] + s[1] * h[1] + s[2] * h[2]) / k;
      const q = [s[1] * e1[2] - s[2] * e1[1], s[2] * e1[0] - s[0] * e1[2], s[0] * e1[1] - s[1] * e1[0]] as const;
      const n = (u * q[0] + v * q[1] + w * q[2]) / k;
      const t = (e2[0] * q[0] + e2[1] * q[1] + e2[2] * q[2]) / k;
      if (m >= 0 && n >= 0 && m + n <= 1 && t > 1e-3 && t < near) [near, zone] = [t, piece.zone];
    }
  }
  return zone;
}

describe('a module of a town', () => {
  it('has whole walls round its doors: nowhere in them one looks at its outer side, which has another light', () => {
    const LOOKS = 4000;
    const store = new LookStore(defs);
    for (const id of ['module-hab', 'module-node', 'module-commons', 'module-ops', 'module-store']) {
      const pieces = store.look(id).pieces.filter((x) => x.joint === null && !x.glass);
      let holes = 0;
      for (let i = 0; i < LOOKS; i++) {
        // To both ends, all over them.
        const along = 0.75 + (0.25 * (i + 0.5)) / LOOKS;
        const across = Math.sqrt(1 - along * along);
        if (seenFrom(pieces, [0.1, 0, 0.5], [across * Math.cos(i * 2.39996), i % 2 ? along : -along, across * Math.sin(i * 2.39996)]) === null) holes++;
      }
      expect.soft(holes, id).toBe(0);
    }
  }, 120_000);
});

describe.skipIf(!D)('a town on a phone', () => {
  for (const device of [PLAIN, 'an Android phone in compatibility mode']) {
    it(`from outside, out of a window and along its doors, standing, walking and looking round, is inside a frame's cost on ${device}`, async () => {
      const s = await stage(device, asPacked());
      for (const id of TOWN_SCENES) {
        const scene = sceneOf(defs, id, () => GROUND);
        await s.settle(scene);
        s.most();
        const { positionRoot, qViewToRoot } = scene.camera;
        const ahead = quat.rotate(qViewToRoot, { x: 0, y: 0, z: -1 });
        const way = { town: 30, window: 0, doors: 12 }[id];
        for (let i = 0; i < 90; i++) await s.frame({ ...scene, camera: { ...scene.camera, positionRoot: v3.addScaled(positionRoot, ahead, (way * (1 - Math.cos((i / 45) * Math.PI))) / 2) } });
        for (let i = 0; i < 90; i++) await s.frame({ ...scene, camera: { ...scene.camera, qViewToRoot: quat.mul(quat.fromAxisAngle(v3.normalize(positionRoot), (i / 90) * 2 * Math.PI), qViewToRoot) } });
        const { draws, triangles } = s.most();
        expect.soft(draws, id).toBeLessThan(MOST_DRAWS);
        expect.soft(triangles, id).toBeLessThan(MOST_TRIANGLES);
        expect.soft(s.craft.vessels.stats.things, id).toBeGreaterThan(0);
      }
      expect(s.errors.map((e) => e.split('\n')[0])).toEqual([]);
      expect(s.said()).toEqual([]);
    }, 300_000);
  }
});

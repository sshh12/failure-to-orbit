/**
 * The map's encounter anchors on the two body libraries (the lead's decision
 * of 2026-12-02): AN EXIT UPWARD IS NO ENCOUNTER. An encounter is an entry into a sphere of influence, and its
 * patches are drawn about the body where it will be met (a ghost); the fall back into the sphere the trajectory
 * came from is not one, and its patches go on about that body where the list draws it already. In the library of
 * three bodies that body is the root of the body tree, which was never anchored; in the library of the whole
 * solar system it is the Earth under the Sun, and the map drew a second Earth 108,000 km off after every pass
 * of the Moon. Both libraries are flown here by a real session on its way to the Moon, whichever is the live one.
 */
import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { CameraState } from '@/core/contracts/render';
import type { SimSnapshot } from '@/core/contracts/sim';
import { homeBodyId, homeMoonId } from '@/core/defs/home';
import { loadDefs } from '@/core/defs/loader';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { SceneBuilder, type MapScene } from '@/map/scene';
import { v1LibrarySource } from '../../../tools/bodies/lib/v1Library';
import { loadLibrary, loadLibraryOver, repoRoot } from '../../../tools/sim/realWorld';
import { flatTerrain, makeSim } from '../session/fixtures';

const libraries: { name: string; defs: DefLibrary }[] = [];

beforeAll(async () => {
  const live = await loadLibrary();
  const sunRooted = live.rootBodyId !== homeBodyId(live);
  // The other library: the staged bodies laid over a live library of three bodies; the three bodies kept by
  // tools/bodies beside a live library of the whole solar system.
  if (sunRooted) libraries.push({ name: 'three bodies', defs: await loadDefs(v1LibrarySource()) }, { name: 'the whole solar system', defs: live });
  else {
    libraries.push({ name: 'three bodies', defs: live });
    if (fs.existsSync(path.join(repoRoot, 'data', 'staged', 'bodies'))) libraries.push({ name: 'the whole solar system', defs: await loadLibraryOver() });
  }
});

/** A session on its way to the Moon with a node ahead (so that there is a planned list too), and its snapshot. */
async function translunar(defs: DefLibrary): Promise<SimSnapshot> {
  const sim = await makeSim(defs, 'qa-translunar', flatTerrain(defs));
  const node = sim.commands.addNode(sim.peek().simUt + 900);
  sim.commands.setNode(node, { dv: { prograde: 5, normal: 0, radial: 0 } });
  for (let i = 0; i < 5; i++) sim.step();
  return sim.snapshot();
}

function sceneOf(defs: DefLibrary, s: SimSnapshot): MapScene {
  const v = s.vessels.find((x) => x.id === s.activeVesselId)!;
  const camera = { mode: 'map', kind: 'map', positionRoot: v3.add(v.rRoot, { x: 0, y: 0, z: 5e8 }), qViewToRoot: quat.identity(), fovY: 1, insideVesselId: null, focusVesselId: v.id, focusBodyId: v.bodyId, exposureCompensation: 0, minEv100: null, fillLight: 0 } as CameraState;
  const labels = new Proxy({}, { get: () => () => ({ label: [], details: [] }) }) as ConstructorParameters<typeof SceneBuilder>[1];
  return new SceneBuilder(defs, labels).build(s, camera, { width: 1280, height: 720, pxScale: 1 }, { atIntercept: true, debrisOrbits: false, highlightVesselId: null });
}

/** Where each ghost stands from its body as it is now: the picture, whatever the origin of the frame. */
const ghostsOf = (s: SimSnapshot, scene: MapScene): { id: string; bodyId: string; from: Vec3 }[] => scene.ghosts.map((g) => ({ id: g.id, bodyId: g.bodyId, from: v3.sub(g.pos, s.bodies.find((b) => b.id === g.bodyId)!.rRoot) }));

describe('encounter anchors: an exit upward is no encounter', () => {
  it('both libraries are here, the three bodies with the home body at the root and the whole solar system with the star there', () => {
    expect(libraries.length).toBeGreaterThanOrEqual(1);
    expect(libraries[0]!.defs.rootBodyId).toBe(homeBodyId(libraries[0]!.defs));
    if (libraries[1]) expect(libraries[1].defs.rootBodyId).not.toBe(homeBodyId(libraries[1].defs));
  });

  it('on the way to the Moon: the Moon is met at its intercepts, and the home body the trajectory falls back into is not drawn a second time', async () => {
    for (const { name, defs } of libraries) {
      const [home, moon] = [homeBodyId(defs), homeMoonId(defs)!];
      const s = await translunar(defs);
      // The flight: out of the home body's sphere into the Moon's, and back up into the home body's.
      expect(s.patches.current.slice(0, 3).map((p) => p.bodyId), name).toEqual([home, moon, home]);
      expect(s.patches.planned.map((p) => p.bodyId).slice(0, 3), name).toEqual([home, moon, home]);
      const ghosts = ghostsOf(s, sceneOf(defs, s));
      // An entry into a child's sphere is anchored: a ghost of the Moon for each pass, in the current list and in the planned one.
      expect(ghosts.filter((g) => g.bodyId === moon).length, name).toBeGreaterThanOrEqual(2);
      // The exit upward is not: no ghost of the home body, on either library.
      expect(ghosts.map((g) => g.bodyId).filter((id) => id !== moon), name).toEqual([]);
    }
  });

  it('an entry into the sphere of a body that is not above the one left is still anchored', async () => {
    for (const { name, defs } of libraries) {
      const [home, moon] = [homeBodyId(defs), homeMoonId(defs)!];
      const s = await translunar(defs);
      // A body that is neither above the Moon in the tree nor the root: a sibling of the Moon in the three-body
      // library (the star hangs under the home body there), a body of another planet's system in the whole one.
      const above = new Set<string>();
      for (let p = defs.bodies[moon]!.parent; p !== null; p = defs.bodies[p]!.parent) above.add(p);
      const other = Object.keys(defs.bodies).find((id) => id !== moon && id !== defs.rootBodyId && !above.has(id))!;
      expect(other, name).toBeDefined();
      const [first, pass] = [s.patches.current[0]!, s.patches.current[1]!];
      const bent: SimSnapshot = { ...s, patches: { current: [first, pass, { ...pass, bodyId: other }], planned: [] } };
      expect(ghostsOf(bent, sceneOf(defs, bent)).map((g) => g.bodyId), name).toEqual([moon, other]);
      // And the same list with the home body after the pass: the Moon's ghost alone.
      const back: SimSnapshot = { ...s, patches: { current: [first, pass, { ...pass, bodyId: home }], planned: [] } };
      expect(ghostsOf(back, sceneOf(defs, back)).map((g) => g.bodyId), name).toEqual([moon]);
    }
  });

  it('the two libraries draw the same ghosts at the same places from their bodies', async () => {
    if (libraries.length < 2) return; // one library only: nothing to hold against
    const [three, whole] = await Promise.all(libraries.map(async ({ defs }) => { const s = await translunar(defs); return ghostsOf(s, sceneOf(defs, s)); }));
    expect(whole!.map((g) => g.id)).toEqual(three!.map((g) => g.id));
    // (The Moon's place is a difference of two heliocentric positions in the whole solar system: 1.5e-5 m.)
    for (const [i, g] of three!.entries()) expect(v3.dist(g.from, whole![i]!.from), g.id).toBeLessThan(1e-3);
  });
});

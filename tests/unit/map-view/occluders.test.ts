/**
 * THE MAP'S OCCLUDERS ARE CHOSEN BY THE VIEW, NOT BY THE SNAPSHOT'S ORDER (review 1 of bodies-activation, finding
 * 1). The line shader has room for MAX_OCCLUDERS spheres and takes the first ones of `scene.occluders`; the CPU
 * twin (markers, labels, picking) walks them all. On the library of 32 bodies the scene listed the bodies in the
 * snapshot's order and the ghosts after them: at sixteen bodies (the last planet of that order, the giants past
 * the count and their moons) no orbit line was hidden behind the body it went round, and no ghost hid one.
 *
 * Held here, on the live library and on the three bodies of before:
 *   - the order itself (`orderOccluders`): the view's system, the ghosts, the rest by apparent size;
 *   - a real session in a low orbit about the home body, about the last planet of the snapshot's order, about
 *     the body with the most moons and about the first moon past the shader's count: every point of the craft's
 *     orbit has the same hidden weight by the shader's list as by every occluder, and a third of them are hidden;
 *   - the same for a view at EVERY body of the library that has a radius;
 *   - the at-intercept drawing: a pass behind a ghost is hidden by the shader's list as by the twin.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary, ScenarioDef } from '@/core/contracts/defs';
import type { CameraState } from '@/core/contracts/render';
import type { SimSnapshot } from '@/core/contracts/sim';
import { lookRotation } from '@/camera/cameraMath';
import { homeBodyId, homeMoonId, starBodyId } from '@/core/defs/home';
import { loadDefs } from '@/core/defs/loader';
import { conicPosition } from '@/core/math/conic';
import { v3, type Vec3 } from '@/core/math/vec3';
import { viewSystem } from '@/map/bodyOrbits';
import { OCCLUSION_FADE_PX } from '@/map/constants';
import { MAX_OCCLUDERS } from '@/map/gpu/shaders';
import { occlusionWeight, orderOccluders, type Occluder, type OccluderCandidate } from '@/map/occlusion';
import { SceneBuilder, type MapScene } from '@/map/scene';
import { v1LibrarySource } from '../../../tools/bodies/lib/v1Library';
import { loadLibrary } from '../../../tools/sim/realWorld';
import { active, flatTerrain, makeSim } from '../session/fixtures';

let live: DefLibrary;
let three: DefLibrary;

beforeAll(async () => {
  live = await loadLibrary();
  three = live.rootBodyId === homeBodyId(live) ? live : await loadDefs(v1LibrarySource());
});

const FOV = (50 * Math.PI) / 180;
const labels = new Proxy({}, { get: () => () => ({ label: [], details: [] }) }) as ConstructorParameters<typeof SceneBuilder>[1];

function sceneOf(defs: DefLibrary, s: SimSnapshot, eye: Vec3, lookAt: Vec3, up: Vec3, focusBodyId = s.frame.origin.bodyId): MapScene {
  const camera = { mode: 'map', kind: 'map', positionRoot: eye, qViewToRoot: lookRotation(v3.sub(lookAt, eye), up), fovY: FOV, insideVesselId: null, focusVesselId: null, focusBodyId, exposureCompensation: 0, minEv100: null, fillLight: 0 } as CameraState;
  return new SceneBuilder(defs, labels).build(s, camera, { width: 1280, height: 720, pxScale: 1 }, { debrisOrbits: false, highlightVesselId: null });
}

/** Of ROOT points: how many every occluder hides, how many the shader's list hides, and how many have another weight by the two. */
function judged(scene: MapScene, points: readonly Vec3[]): { all: number; shader: number; differ: number } {
  const fade = OCCLUSION_FADE_PX * scene.proj.pxScale;
  const shaderList = scene.occluders.slice(0, MAX_OCCLUDERS);
  let all = 0;
  let shader = 0;
  let differ = 0;
  for (const p of points) {
    const view = scene.proj.toView(p);
    const wAll = occlusionWeight(view, scene.occluders, scene.proj.focal, fade);
    const wShader = occlusionWeight(view, shaderList, scene.proj.focal, fade);
    if (wAll >= 0.5) all++;
    if (wShader >= 0.5) shader++;
    if (wAll !== wShader) differ++;
  }
  return { all, shader, differ };
}

/** The same points judged by the first MAX_OCCLUDERS bodies of the SNAPSHOT'S order (the list of before the cure). */
function hiddenBySnapshotOrder(defs: DefLibrary, scene: MapScene, points: readonly Vec3[]): number {
  const old: Occluder[] = [];
  for (const b of scene.snapshot.bodies) {
    const radius = defs.bodies[b.id]?.radius ?? 0;
    if (!(radius > 0)) continue;
    const c = scene.proj.toView(b.rRoot);
    old.push({ x: c.x, y: c.y, z: c.z, radius, vis: radius });
  }
  const fade = OCCLUSION_FADE_PX * scene.proj.pxScale;
  return points.filter((p) => occlusionWeight(scene.proj.toView(p), old.slice(0, MAX_OCCLUDERS), scene.proj.focal, fade) >= 0.5).length;
}

/** A circle of `n` ROOT points about `centre` in the plane of e1 and e2. */
const circle = (centre: Vec3, e1: Vec3, e2: Vec3, r: number, n: number): Vec3[] => Array.from({ length: n }, (_, k) => v3.add(centre, v3.add(v3.scale(e1, r * Math.cos((2 * Math.PI * k) / n)), v3.scale(e2, r * Math.sin((2 * Math.PI * k) / n)))));

/** The place of a body among the snapshot's bodies that have a radius (the scene's list of before). */
const placeInSnapshot = (defs: DefLibrary, s: SimSnapshot, bodyId: string): number => s.bodies.filter((b) => (defs.bodies[b.id]?.radius ?? 0) > 0).findIndex((b) => b.id === bodyId);

/** The same snapshot stated about another body's centre (the frame of a view whose focus is in that body's sphere). */
function about(s: SimSnapshot, bodyId: string): SimSnapshot {
  const o = s.bodies.find((b) => b.id === bodyId)!.rRoot;
  return { ...s, frame: { epoch: s.frame.epoch + 1, origin: { kind: 'body', bodyId }, rebase: null, previous: [] }, bodies: s.bodies.map((b) => ({ ...b, rRoot: v3.sub(b.rRoot, o) })), vessels: s.vessels.map((v) => ({ ...v, rRoot: v3.sub(v.rRoot, o) })) };
}

describe("the map's occluders", () => {
  it("the order: the view's system, the ghosts, the rest; in each the one that looks largest first, a sphere round the eye last, equal sizes by id", () => {
    const at = (z: number, radius: number, vis = radius): Occluder => ({ x: 0, y: 0, z: -z, radius, vis });
    const c = (id: string, tier: 0 | 1 | 2, occluder: Occluder): OccluderCandidate => ({ id, tier, occluder });
    const list: OccluderCandidate[] = [
      c('far-large', 2, at(1e9, 1e7)), // 0.01
      c('near-small', 2, at(1e6, 1e5)), // 0.1
      c('ghost-b', 1, at(1e8, 1e6)), // 0.01
      c('ghost-a', 1, at(1e8, 1e6)), // the same size: by id
      c('system-small', 0, at(1e10, 1e6)), // 0.0001: of the system, so before every other
      c('system-round-the-eye', 0, at(1e3, 1e6)), // the eye inside it
      c('system-glow', 0, at(1e8, 1e6, 2e6)), // judged by its visible limb: 0.02
      c('system-large', 0, at(1e8, 1.5e6)), // 0.015
    ];
    const ordered = orderOccluders(list);
    expect(ordered.map((o) => list.find((x) => x.occluder === o)!.id)).toEqual(['system-glow', 'system-large', 'system-small', 'system-round-the-eye', 'ghost-a', 'ghost-b', 'near-small', 'far-large']);
    expect(ordered).toHaveLength(list.length);
    expect(orderOccluders([])).toEqual([]);
  });

  it("the view's system is the frame's body, its ancestors, the star and its attractor children, on both libraries", async () => {
    for (const defs of [three, live]) {
      const [home, moon, star] = [homeBodyId(defs), homeMoonId(defs)!, starBodyId(defs)!];
      const sim = await makeSim(defs, 'qa-translunar', flatTerrain(defs));
      const s = sim.snapshot();
      sim.dispose();
      expect([...viewSystem(about(s, home), defs)].sort()).toEqual([home, moon, star].sort());
      expect([...viewSystem(about(s, moon), defs)].sort()).toEqual([home, moon, star].sort());
      // About the star: the star, what is above it in the tree (the home body on three bodies, nothing where
      // the star is the root) and the attractors round it.
      const above: string[] = [];
      for (let p = defs.bodies[star]!.parent; p !== null; p = defs.bodies[p]!.parent) above.push(p);
      const roundStar = Object.values(defs.bodies).filter((b) => b.parent === star && b.gravityRole === 'attractor' && s.bodies.some((x) => x.id === b.id));
      expect([...viewSystem(about(s, star), defs)].sort()).toEqual([star, ...above, ...roundStar.map((b) => b.id)].sort());
    }
  });

  it('a craft in a low orbit about the home body, the last planet of the snapshot, the body with the most moons and the first moon past the count: its orbit is hidden behind the body by the shader as by the twin', async () => {
    const defs = live;
    const base = defs.scenarios['lunar-direct']!;
    const star = starBodyId(defs)!;
    const probe = await makeSim(defs, 'qa-translunar', flatTerrain(defs));
    const order = probe.snapshot().bodies.map((b) => b.id);
    probe.dispose();
    const moons = (id: string): number => Object.values(defs.bodies).filter((b) => b.parent === id && b.gravityRole === 'attractor').length;
    const lastPlanet = [...order].reverse().find((id) => defs.bodies[id]!.parent === star)!;
    const mostMoons = order.filter((id) => defs.bodies[id]!.parent === star).sort((a, b) => moons(b) - moons(a) || (a < b ? -1 : 1))[0]!;
    const withRadius = order.filter((id) => defs.bodies[id]!.radius > 0);
    const firstMoonPast = withRadius.slice(MAX_OCCLUDERS).find((id) => defs.bodies[id]!.parent !== star && defs.bodies[id]!.parent !== null);
    const at = [homeBodyId(defs), lastPlanet, mostMoons, ...(firstMoonPast ? [firstMoonPast] : [])];
    let pastTheCount = 0;
    for (const bodyId of at) {
      const b = defs.bodies[bodyId]!;
      const r = b.radius * 1.15 + 100e3;
      const vc = Math.sqrt(b.mu / r);
      const scenario = { ...base, id: `low-${bodyId}`, name: `low-${bodyId}`, start: { kind: 'state', bodyId, r: [r, 0, 0], v: [0, vc * 0.9, vc * 0.436] }, stagesAlreadyFired: 7, milestones: [], target: null } as ScenarioDef;
      const sim = await makeSim(defs, scenario, flatTerrain(defs));
      for (let i = 0; i < 3; i++) sim.step();
      const s = sim.snapshot();
      sim.dispose();
      expect(s.frame.origin.bodyId, bodyId).toBe(bodyId);
      const craft = active(s);
      const body = s.bodies.find((x) => x.id === bodyId)!;
      const n = v3.normalize(v3.cross(craft.r, craft.v));
      const e1 = v3.normalize(craft.r);
      const e2 = v3.cross(n, e1);
      // The camera six radii out, 30 degrees above the orbit's plane, looking at the body.
      const out = v3.normalize(v3.add(v3.scale(e1, Math.cos(Math.PI / 6)), v3.scale(n, Math.sin(Math.PI / 6))));
      const scene = sceneOf(defs, s, v3.addScaled(body.rRoot, out, 6 * b.radius), body.rRoot, n);
      const points = circle(body.rRoot, e1, e2, r, 360);
      const j = judged(scene, points);
      expect(j.all, `${bodyId}: points of the orbit behind the body`).toBeGreaterThan(100);
      expect(j.shader, `${bodyId}: hidden by the shader's list`).toBe(j.all);
      expect(j.differ, `${bodyId}: points with another weight by the shader's list`).toBe(0);
      if (placeInSnapshot(defs, s, bodyId) >= MAX_OCCLUDERS) {
        pastTheCount++;
        // What the test is for: by the snapshot's order the shader's list hid none of them.
        expect(hiddenBySnapshotOrder(defs, scene, points), `${bodyId}: hidden by the first ${MAX_OCCLUDERS} of the snapshot's order`).toBe(0);
      }
    }
    // On a library with more bodies than the shader has room for, the cases above stand past the count.
    if (withRadius.length > MAX_OCCLUDERS) expect(pastTheCount, at.join(' ')).toBeGreaterThanOrEqual(3);
  });

  it('a view at every body of the library: what is behind the body is hidden by the shader as by the twin', async () => {
    for (const defs of [three, live]) {
      const sim = await makeSim(defs, 'qa-translunar', flatTerrain(defs));
      const s0 = sim.snapshot();
      sim.dispose();
      for (const b of s0.bodies) {
        const radius = defs.bodies[b.id]?.radius ?? 0;
        if (!(radius > 0)) continue;
        const s = about(s0, b.id);
        const centre = s.bodies.find((x) => x.id === b.id)!.rRoot;
        const e1: Vec3 = { x: 1, y: 0, z: 0 };
        const e2: Vec3 = { x: 0, y: 1, z: 0 };
        const up: Vec3 = { x: 0, y: 0, z: 1 };
        const out = v3.normalize({ x: Math.cos(Math.PI / 6), y: 0, z: Math.sin(Math.PI / 6) });
        const scene = sceneOf(defs, s, v3.addScaled(centre, out, 6 * radius), centre, up);
        const j = judged(scene, circle(centre, e1, e2, radius * 1.3, 360));
        expect(j.all, `${b.id}: points behind the body`).toBeGreaterThan(100);
        expect([j.shader, j.differ], `${b.id}: the shader's list against every occluder`).toEqual([j.all, 0]);
      }
    }
  });

  it('a pass behind the Moon as it will be is hidden by the shader as by the twin, on both libraries', async () => {
    for (const defs of [three, live]) {
      const moon = homeMoonId(defs)!;
      const sim = await makeSim(defs, 'qa-translunar', flatTerrain(defs));
      for (let i = 0; i < 5; i++) sim.step();
      const s = sim.snapshot();
      sim.dispose();
      const craft = active(s);
      const pass = s.patches.current.find((p) => p.bodyId === moon)!;
      const up: Vec3 = { x: 0, y: 0, z: 1 };
      // A first scene to learn where the ghost stands; then the camera 20,000 km from it, on the side away
      // from the periapsis of the pass.
      const ghost = sceneOf(defs, s, v3.add(craft.rRoot, { x: 0, y: 0, z: 5e8 }), craft.rRoot, { x: 0, y: 1, z: 0 }).ghosts.find((g) => g.bodyId === moon)!;
      const peri = conicPosition(pass.conic, 0);
      const scene = sceneOf(defs, s, v3.add(ghost.pos, v3.scale(v3.normalize(peri), -2e7)), ghost.pos, up, homeBodyId(defs));
      const points: Vec3[] = [];
      for (let k = -200; k <= 200; k++) {
        const nu = (k / 200) * 1.6;
        if (nu >= pass.nuStart && nu <= pass.nuEnd) points.push(v3.add(ghost.pos, conicPosition(pass.conic, nu)));
      }
      const j = judged(scene, points);
      expect(scene.ghosts.length).toBeGreaterThan(0);
      expect(j.all, 'points of the pass behind the ghost').toBeGreaterThan(100);
      expect([j.shader, j.differ]).toEqual([j.all, 0]);
    }
  });
});

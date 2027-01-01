/**
 * THE FRAME'S BODIES BY ROLE (src/render/core/frame/bodies.ts; package home-by-role, the lead's decision of
 * 2026-12-02), on BOTH body libraries whichever is live: the three bodies with the home planet at the root of
 * the body tree, and the whole solar system with the star there.
 *
 *   - the focus system: the origin's body, its ancestors, the star, the origin body's attractor children;
 *   - a frame in the home system holds the home body, its moon and the star, in the order of their ids, at the
 *     same indices on both libraries;
 *   - on the three-body library that is every body of the snapshot in the snapshot's own order, so every index,
 *     every loop over the frame's bodies and every source of the shine is what it was before the choice by role;
 *   - the frame uniforms a scene packs (the body block, the counts, the shine) are the same on both libraries;
 *   - where more than MAX_BODIES qualify the origin's body and the star stay and the rest go by apparent size
 *     at the camera;
 *   - a body outside the focus system gives no planetshine and eclipses nothing; a body of it still does.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { CameraState, FrameContext } from '@/core/contracts/render';
import { NEAR_PLANE } from '@/core/contracts/render';
import type { SimSnapshot } from '@/core/contracts/sim';
import { homeBodyId, homeMoonId, moonsOf, starBodyId } from '@/core/defs/home';
import { loadDefs } from '@/core/defs/loader';
import { FAKE_SCENES } from '@/core/fakes/fakeSession';
import { createFakeSim } from '@/core/fakes/fakeSim';
import { mat4, quat, v3, type Vec3 } from '@/core/math';
import { focusSystem, frameBodyIds } from '@/render/core/frame/bodies';
import { buildBodyPoses, buildProjection, buildVesselPoses, cameraBasis, frameShine, lensShiftOf, planetshineAt, shineAtCamera, shineVisibleFraction, sunAt, sunVisibilityAt } from '@/render/core/frame/math';
import { BODY_UNIFORM_FLOATS, FRAME_UNIFORM_FLOATS, OFFSET, packFrameUniforms } from '@/render/core/frame/uniforms';
import { MAX_BODIES, SHINE_PER_RECEIVER, SHINE_RECEIVERS } from '@/render/core/frame/limits';
import { v1LibrarySource } from '../../../tools/bodies/lib/v1Library';
import { loadLibrary } from '../../../tools/sim/realWorld';
import { flatTerrain, makeSim } from '../session/fixtures';

const libraries: { name: string; defs: DefLibrary }[] = [];

beforeAll(async () => {
  // The three bodies of before the activation (tools/bodies/reference/v1) and the live library, data/defs by itself.
  libraries.push({ name: 'three bodies', defs: await loadDefs(v1LibrarySource()) }, { name: 'the whole solar system', defs: await loadLibrary() });
});

const camera = (positionRoot: Vec3, q = quat.identity()): CameraState => ({
  mode: 'chase',
  kind: 'external',
  positionRoot,
  qViewToRoot: q,
  fovY: Math.PI / 3,
  insideVesselId: null,
  focusVesselId: null,
  focusBodyId: null,
  exposureCompensation: 0,
  minEv100: null,
  fillLight: 0,
});

const body = (s: SimSnapshot, id: string) => s.bodies.find((b) => b.id === id)!;

/** The same snapshot stated about another body's centre (what a session does when the viewer's sphere of influence changes). */
function about(s: SimSnapshot, bodyId: string): SimSnapshot {
  const o = body(s, bodyId).rRoot;
  return {
    ...s,
    frame: { epoch: s.frame.epoch + 1, origin: { kind: 'body', bodyId }, rebase: null, previous: [] },
    bodies: s.bodies.map((b) => ({ ...b, rRoot: v3.sub(b.rRoot, o) })),
    vessels: s.vessels.map((v) => ({ ...v, rRoot: v3.sub(v.rRoot, o) })),
  };
}

/** The frame uniforms as the renderer packs them (renderer.ts: frameBodyIds, a pose per chosen body, frameShine). */
function packed(s: SimSnapshot, defs: DefLibrary, cam: CameraState): { ids: string[]; f32: Float32Array; u32: Uint32Array } {
  const [rw, rh] = [1280, 720];
  const projection = buildProjection(cam.fovY, rw, rh, [0, 0], lensShiftOf(cam));
  const view = mat4.viewRotation(cam.qViewToRoot);
  const ids = frameBodyIds(s, defs, cam.positionRoot);
  const byId = new Map(buildBodyPoses(s, s, cam, cam, defs).map((b) => [b.id, b]));
  const sun = sunAt(cam.positionRoot, s, defs);
  const frame = {
    frameIndex: 0,
    realTime: 0,
    realDt: 1 / 60,
    snapshot: s,
    prevSnapshot: s,
    camera: cam,
    prevCamera: cam,
    renderSize: [rw, rh],
    displaySize: [rw, rh],
    view,
    proj: projection.proj,
    projUnjittered: projection.projUnjittered,
    prevViewProj: mat4.mul(projection.projUnjittered, view),
    prevEyeOffset: v3.zero(),
    jitterPx: [0, 0],
    bodies: ids.map((id) => byId.get(id)!),
    vessels: buildVesselPoses(s, s, cam, cam),
    sun: { dirRoot: sun.dirRoot, illuminance: sun.illuminance, color: sun.color, angularRadius: sun.angularRadius, bodyId: sun.bodyId },
    exposure: 1e-4,
    ev100: 14,
    qualityScale: 1,
    lights: [],
    animate: false,
  } as unknown as FrameContext;
  const data = new ArrayBuffer(FRAME_UNIFORM_FLOATS * 4);
  const [f32, u32] = [new Float32Array(data), new Uint32Array(data)];
  packFrameUniforms(f32, u32, frame, {
    projection,
    lightCount: 0,
    prevEyeOffset: v3.zero(),
    basis: cameraBasis(cam),
    renderScale: 1,
    sunVisibility: sunVisibilityAt(cam.positionRoot, s, defs, sun),
    noiseOffset: [0, 0],
    cloudShadow: { near: null, far: null },
    shine: frameShine(ids, s, defs, cam.positionRoot),
    defs,
    near: NEAR_PLANE,
  });
  return { ids, f32, u32 };
}

/** A camera near the scene's vessel, as a chase camera stands. */
const chase = (s: SimSnapshot): CameraState => camera(v3.add((s.vessels.find((v) => v.id === s.activeVesselId) ?? s.vessels[0]!).rRoot, { x: 30, y: -12, z: 8 }), quat.fromAxisAngle(v3.normalize({ x: 0.2, y: 1, z: -0.3 }), 0.7));

describe("the frame's bodies by role", () => {
  it('what lights the ground round the camera, the shadow maps by night, goes by the index and the direction its shading has', () => {
    for (const { name, defs } of libraries) {
      for (const scene of ['lowOrbit', 'lunarSurface', 'translunar'] as const) {
        const s = createFakeSim(defs, { scene }).snapshot();
        // (Over the night side of the Earth: by day no moon is asked for.)
        const cam = scene === 'lowOrbit' ? camera(v3.neg(chase(s).positionRoot)) : chase(s);
        const { ids, f32 } = packed(s, defs, cam);
        const lights = shineAtCamera(frameShine(ids, s, defs, cam.positionRoot), ids, s, defs, cam.positionRoot);
        expect(lights.length, `${name} ${scene}`).toBeGreaterThan(0);
        for (const l of lights) {
          const shaded = Array.from({ length: SHINE_RECEIVERS * SHINE_PER_RECEIVER }, (_, k) => f32.subarray(OFFSET.shine + k * 8, OFFSET.shine + k * 8 + 8));
          expect(shaded.some((d) => d[3] === l.body && d[4]! > 0 && Math.hypot(d[0]! - l.dirRoot.x, d[1]! - l.dirRoot.y, d[2]! - l.dirRoot.z) < 1e-6), `${name} ${scene} ${ids[l.body]}`).toBe(true);
        }
      }
    }
  });

  it('both libraries are here', () => {
    expect(libraries[0]!.defs.rootBodyId).toBe(homeBodyId(libraries[0]!.defs));
    if (libraries[1]) expect(libraries[1].defs.rootBodyId).toBe(starBodyId(libraries[1].defs));
  });

  it('the focus system is the origin\'s body, its ancestors, the star and the origin body\'s attractor children', () => {
    for (const { name, defs } of libraries) {
      const [home, moon, star] = [homeBodyId(defs), homeMoonId(defs)!, starBodyId(defs)!];
      const pad = createFakeSim(defs, { scene: 'pad' }).snapshot();
      // At the home body: itself, its moons, the star (its ancestor where the tree hangs from the star).
      expect([...focusSystem(pad, defs)].sort(), name).toEqual([home, ...moonsOf(defs, home), star].sort());
      // At its moon: the moon, the home body above it, the star; no sibling, no other planet.
      expect([...focusSystem(about(pad, moon), defs)].sort(), name).toEqual([home, moon, star].sort());
      // In the star's own sphere: the star, what is above it in the tree, and what goes round it.
      const atStar = focusSystem(about(pad, star), defs);
      const aboveStar = defs.bodies[star]!.parent;
      expect([...atStar].sort(), name).toEqual([star, ...(aboveStar ? [aboveStar] : []), ...moonsOf(defs, star)].sort());
      expect(atStar.has(moon), `${name}: the home body's moon is no body of the star's own system`).toBe(false);
      // At a giant with moons (the body with the most attractor children that is not the star): its moons, never a planet beside it.
      const giant = Object.keys(defs.bodies)
        .filter((id) => id !== star)
        .sort((a, b) => moonsOf(defs, b).length - moonsOf(defs, a).length || (a < b ? -1 : 1))[0]!;
      const atGiant = focusSystem(about(pad, giant), defs);
      for (const id of [giant, star, ...moonsOf(defs, giant)]) expect(atGiant.has(id), `${name}: ${id} at ${giant}`).toBe(true);
      for (const id of atGiant) {
        const lineage: string[] = [];
        for (let p: string | null = giant; p !== null; p = defs.bodies[p]!.parent) lineage.push(p);
        expect(id === star || lineage.includes(id) || defs.bodies[id]!.parent === giant, `${name}: ${id} at ${giant}`).toBe(true);
      }
    }
  });

  it('a frame in the home system holds the home body, its moon and the star in id order, at the same indices on both libraries', async () => {
    const lists: string[][] = [];
    for (const { name, defs } of libraries) {
      const want = [homeBodyId(defs), homeMoonId(defs)!, starBodyId(defs)!].sort();
      lists.push(want);
      const check = (s: SimSnapshot, label: string): void => {
        for (const cam of [chase(s), camera(v3.addScaled(body(s, s.frame.origin.bodyId).rRoot, v3.normalize({ x: 0.4, y: 0.5, z: 0.77 }), 80 * defs.bodies[s.frame.origin.bodyId]!.radius))]) {
          expect(frameBodyIds(s, defs, cam.positionRoot), `${name}, ${label}`).toEqual(want);
        }
      };
      for (const scene of FAKE_SCENES) {
        check(createFakeSim(defs, { scene }).snapshot(), `the fake's ${scene}`);
      }
      for (const scenario of ['lunar-direct', 'qa-lunar-orbit']) check((await makeSim(defs, scenario, flatTerrain(defs))).snapshot(), `session ${scenario}`);
    }
    // The same ids at the same indices whatever the root of the tree is.
    if (lists[1]) expect(lists[1]).toEqual(lists[0]);
  });

  it('on the three-body library the frame is every body of the snapshot in the snapshot\'s own order (what it was before the choice by role)', async () => {
    const { defs } = libraries[0]!;
    const snapshots: SimSnapshot[] = FAKE_SCENES.map((scene) => createFakeSim(defs, { scene }).snapshot());
    for (const scenario of ['lunar-direct', 'qa-lunar-orbit']) snapshots.push((await makeSim(defs, scenario, flatTerrain(defs))).snapshot());
    for (const s of snapshots) {
      const all = s.bodies.map((b) => b.id);
      // Every index into the frame's bodies is the index into the snapshot it was.
      expect(frameBodyIds(s, defs, chase(s).positionRoot)).toEqual(all);
      // Every source of the shine and every occluder of an eclipse is every body, as it was.
      expect([...focusSystem(s, defs)].sort()).toEqual([...all].sort());
      // The Hapke rows, the shadow plan's casters and the shine's receivers follow from the same list.
      expect(frameShine(all, s, defs, chase(s).positionRoot)).toHaveLength(SHINE_RECEIVERS);
    }
  });

  it('the frame uniforms of a scene are the same on both libraries: the counts, the home body\'s and its moon\'s blocks and the shine to the bit', () => {
    if (!libraries[1]) return;
    const [three, whole] = [libraries[0]!.defs, libraries[1].defs];
    const [home, moon, star] = [homeBodyId(three), homeMoonId(three)!, starBodyId(three)!];
    for (const scene of FAKE_SCENES) {
      const a = createFakeSim(three, { scene }).snapshot();
      const b = createFakeSim(whole, { scene }).snapshot();
      expect(b.bodies.length, scene).toBeGreaterThan(a.bodies.length);
      const [pa, pb] = [packed(a, three, chase(a)), packed(b, whole, chase(b))];
      expect(pb.ids, scene).toEqual(pa.ids);
      // counts: the number of frame bodies (3, not MAX_BODIES) and the star's index.
      expect([pb.u32[OFFSET.counts], pb.u32[OFFSET.counts + 3]], scene).toEqual([pa.u32[OFFSET.counts], pa.u32[OFFSET.counts + 3]]);
      expect(pb.u32[OFFSET.counts], scene).toBe(3);
      const block = (p: { ids: string[]; f32: Float32Array }, id: string, floats = BODY_UNIFORM_FLOATS): number[] => {
        const o = OFFSET.bodies + p.ids.indexOf(id) * BODY_UNIFORM_FLOATS;
        return [...p.f32.slice(o, o + floats)];
      };
      expect(block(pb, home), `${scene}: the home body's block`).toEqual(block(pa, home));
      expect(block(pb, moon), `${scene}: the moon's block`).toEqual(block(pa, moon));
      // The star: its place, its radius, its direction and distance from the camera (its own turn is the library's).
      expect(block(pb, star, 12), `${scene}: the star's place`).toEqual(block(pa, star, 12));
      // A slot that holds no body is zero, as on three bodies.
      expect([...pb.f32.slice(OFFSET.bodies + 3 * BODY_UNIFORM_FLOATS, OFFSET.shine)].every((x) => x === 0), scene).toBe(true);
      // The shine: every receiver's lights (direction, the shining body's frame index, illuminance, angular radius).
      expect([...pb.f32.slice(OFFSET.shine, FRAME_UNIFORM_FLOATS)], `${scene}: the shine`).toEqual([...pa.f32.slice(OFFSET.shine, FRAME_UNIFORM_FLOATS)]);
      expect(FRAME_UNIFORM_FLOATS - OFFSET.shine).toBe(SHINE_RECEIVERS * SHINE_PER_RECEIVER * 8);
      // The sun's visibility at the camera (misc.y).
      expect(pb.f32[OFFSET.misc + 1], scene).toBe(pa.f32[OFFSET.misc + 1]);
    }
  });

  it('where more than MAX_BODIES qualify the origin\'s body and the star stay and the rest go by apparent size at the camera, in id order', () => {
    for (const { name, defs } of libraries) {
      const star = starBodyId(defs)!;
      const pad = createFakeSim(defs, { scene: 'pad' }).snapshot();
      const crowded = Object.keys(defs.bodies).filter((id) => [...focusSystem(about(pad, id), defs)].length > MAX_BODIES);
      // The three-body library has no such system: its frames never choose.
      if (defs.rootBodyId === homeBodyId(defs)) {
        expect(crowded, name).toEqual([]);
        continue;
      }
      expect(crowded.length, name).toBeGreaterThan(0);
      for (const origin of crowded) {
        const s = about(pad, origin);
        const system = [...focusSystem(s, defs)].filter((id) => id !== origin && id !== star);
        // The camera close to each body of the system in turn: that body is in the frame, with the origin's body and the star.
        for (const near of system) {
          const at = v3.add(body(s, near).rRoot, { x: 3 * defs.bodies[near]!.radius, y: 0, z: 0 });
          const ids = frameBodyIds(s, defs, at);
          expect(ids, `${name}: at ${origin}, the camera by ${near}`).toHaveLength(MAX_BODIES);
          expect([...ids].sort(), `${name}: id order`).toEqual(ids);
          for (const id of new Set([origin, star, near])) expect(ids, `${name}: at ${origin}, the camera by ${near}`).toContain(id);
          // No body left out looks larger from the camera than one that was taken.
          const size = (id: string): number => Math.asin(Math.min(1, defs.bodies[id]!.radius / v3.dist(body(s, id).rRoot, at)));
          const taken = ids.filter((id) => id !== origin && id !== star);
          const left = system.filter((id) => !ids.includes(id));
          expect(Math.min(...taken.map(size)), `${name}: at ${origin}, the camera by ${near}`).toBeGreaterThanOrEqual(Math.max(0, ...left.map(size)));
        }
        // A smaller frame keeps the same two first.
        if (origin !== star) expect(frameBodyIds(s, defs, v3.zero(), 2), name).toEqual([origin, star].sort());
      }
    }
  });

  it('a body outside the focus system gives no planetshine and eclipses nothing; a body of the system still does', () => {
    for (const { name, defs } of libraries) {
      const [home, moon, star] = [homeBodyId(defs), homeMoonId(defs)!, starBodyId(defs)!];
      const s = createFakeSim(defs, { scene: 'lowOrbit' }).snapshot();
      const system = focusSystem(s, defs);
      // The home body's planetshine is its moon's, on every library; the frame's lists name no body outside the system.
      expect(planetshineAt(body(s, home).rRoot, home, s, defs).map((x) => x.bodyId), name).toEqual([moon]);
      const p = chase(s).positionRoot;
      for (const list of frameShine(frameBodyIds(s, defs, p), s, defs, p)) for (const light of list) expect(system.has(light.bodyId), `${name}: ${light.bodyId}`).toBe(true);
      // A body put on the line from the camera to the star, half way: of another system it hides nothing; the moon there is an eclipse.
      const sun = sunAt(p, s, defs);
      const between = v3.addScaled(p, sun.dirRoot, 0.5 * sun.distance);
      const put = (id: string): SimSnapshot => ({ ...s, bodies: s.bodies.map((b) => (b.id === id ? { ...b, rRoot: between } : b)) });
      expect(sunVisibilityAt(p, s, defs), name).toBe(1);
      expect(sunVisibilityAt(p, put(moon), defs), `${name}: the moon before the star`).toBeLessThan(1);
      for (const id of Object.keys(defs.bodies)) {
        if (system.has(id)) continue;
        expect(sunVisibilityAt(p, put(id), defs), `${name}: ${id} before the star`).toBe(1);
        // The same for a shining body's disc: the moon seen from the camera with that body put before it.
        const toMoon = v3.sub(body(s, moon).rRoot, p);
        const hidden: SimSnapshot = { ...s, bodies: s.bodies.map((b) => (b.id === id ? { ...b, rRoot: v3.addScaled(p, toMoon, 0.5) } : b)) };
        expect(shineVisibleFraction(p, moon, hidden, defs), `${name}: ${id} before the moon`).toBe(shineVisibleFraction(p, moon, s, defs));
      }
      // (The star itself is in the system and is never an occluder.)
      expect(system.has(star), name).toBe(true);
    }
  });
});

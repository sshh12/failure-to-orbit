/**
 * WHICH BODIES' ORBIT LINES A MAP VIEW DRAWS (src/map/bodyOrbits.ts; the lead's
 * decision of 2026-12-02), on BOTH body libraries whichever is live. With the star at the root of the tree every
 * planet is an attractor with a parent, and the map drew ten orbit lines where it drew one: the Earth's own
 * orbit about the Sun went through the Earth in every view of the home system.
 *
 *   - three bodies: the picture of before in every view (the Moon's line, at the home body and inside the
 *     Moon's sphere alike, at every zoom), the rule and the scene both;
 *   - the whole solar system: a view of the home system draws the Moon's orbit only; the planets' lines appear
 *     once the view's extent exceeds the home planet's sphere of influence; a view about the star draws the
 *     planets' lines and no moon's; a view at a giant draws its moons' lines and no other planet's moon.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { CameraState } from '@/core/contracts/render';
import type { SimSnapshot } from '@/core/contracts/sim';
import { homeBodyId, homeMoonId, moonsOf, starBodyId } from '@/core/defs/home';
import { loadDefs } from '@/core/defs/loader';
import { quat } from '@/core/math/quat';
import { v3 } from '@/core/math/vec3';
import { bodyOrbitLineDrawn, orbitLineView, systemHead, viewExtentAt } from '@/map/bodyOrbits';
import { SceneBuilder } from '@/map/scene';
import { v1LibrarySource } from '../../../tools/bodies/lib/v1Library';
import { loadLibrary } from '../../../tools/sim/realWorld';
import { flatTerrain, makeSim } from '../session/fixtures';

const libraries: { name: string; defs: DefLibrary }[] = [];

beforeAll(async () => {
  // The three bodies of before the activation (tools/bodies/reference/v1) and the live library, data/defs by itself.
  libraries.push({ name: 'three bodies', defs: await loadDefs(v1LibrarySource()) }, { name: 'the whole solar system', defs: await loadLibrary() });
});

const FOV = (50 * Math.PI) / 180;

/** A map camera looking down ROOT -Z at a point from the height that gives the view the extent asked for there. */
const cameraOver = (s: SimSnapshot, bodyId: string, extent: number): CameraState => ({
  mode: 'map',
  kind: 'map',
  positionRoot: v3.add(s.bodies.find((b) => b.id === bodyId)!.rRoot, { x: 0, y: 0, z: extent / Math.tan(FOV / 2) }),
  qViewToRoot: quat.identity(),
  fovY: FOV,
  insideVesselId: null,
  focusVesselId: null,
  focusBodyId: bodyId,
  exposureCompensation: 0,
  minEv100: null,
  fillLight: 0,
});

/** The same snapshot stated about another body's centre (the frame of a view whose focus is in that body's sphere). */
function about(s: SimSnapshot, bodyId: string): SimSnapshot {
  const o = s.bodies.find((b) => b.id === bodyId)!.rRoot;
  return {
    ...s,
    frame: { epoch: s.frame.epoch + 1, origin: { kind: 'body', bodyId }, rebase: null, previous: [] },
    bodies: s.bodies.map((b) => ({ ...b, rRoot: v3.sub(b.rRoot, o) })),
    vessels: s.vessels.map((v) => ({ ...v, rRoot: v3.sub(v.rRoot, o) })),
  };
}

/** The bodies that can have a line at all: attractors with a parent and an orbit (rule 3 is the caller's). */
const candidates = (defs: DefLibrary, s: SimSnapshot): string[] => s.bodies.filter((b) => b.orbit && defs.bodies[b.id]?.parent && defs.bodies[b.id]?.gravityRole === 'attractor').map((b) => b.id);

/** The lines the rule draws in a view. */
const drawn = (defs: DefLibrary, s: SimSnapshot, camera: CameraState): string[] => {
  const view = orbitLineView(s, defs, camera);
  return candidates(defs, s)
    .filter((id) => bodyOrbitLineDrawn(defs, id, view))
    .sort();
};

/** The body-orbit lines a scene holds (those the view does not cull), by body id. */
function sceneLines(defs: DefLibrary, s: SimSnapshot, camera: CameraState): string[] {
  const labels = new Proxy({}, { get: () => () => ({ label: [], details: [] }) }) as ConstructorParameters<typeof SceneBuilder>[1];
  const scene = new SceneBuilder(defs, labels).build(s, camera, { width: 1280, height: 720, pxScale: 1 }, { atIntercept: false, debrisOrbits: false, highlightVesselId: null });
  return scene.lines
    .filter((l) => l.kind === 'bodyOrbit')
    .map((l) => l.id.replace(/^orbit:/, ''))
    .sort();
}

describe("the map's body-orbit lines", () => {
  it('both libraries are here', () => {
    expect(libraries[0]!.defs.rootBodyId).toBe(homeBodyId(libraries[0]!.defs));
    if (libraries[1]) expect(libraries[1].defs.rootBodyId).toBe(starBodyId(libraries[1].defs));
  });

  it('the system head of a body is the planet it belongs to; the root of its tree where the star is not above it', () => {
    for (const { name, defs } of libraries) {
      const [home, moon, star] = [homeBodyId(defs), homeMoonId(defs)!, starBodyId(defs)!];
      expect([systemHead(defs, home, star), systemHead(defs, moon, star)], name).toEqual([home, home]);
      expect(systemHead(defs, star, star), name).toBe(defs.rootBodyId);
      for (const id of Object.keys(defs.bodies)) {
        const head = systemHead(defs, id, star);
        const parent = defs.bodies[head]!.parent;
        expect(parent === star || parent === null, `${name}: the head of ${id} is ${head}`).toBe(true);
      }
      expect(systemHead(defs, 'no-such-body', star), name).toBe('no-such-body');
    }
  });

  it('three bodies: the picture of before in every view - the Moon\'s line at the home body and inside the Moon\'s sphere, at every zoom', async () => {
    const { defs } = libraries[0]!;
    const [home, moon] = [homeBodyId(defs), homeMoonId(defs)!];
    for (const scenario of ['lunar-direct', 'qa-translunar', 'qa-lunar-orbit']) {
      const s = (await makeSim(defs, scenario, flatTerrain(defs))).snapshot();
      const moonSoi = s.bodies.find((b) => b.id === moon)!.soiRadius!;
      // Before the rule: every attractor with a parent and an orbit. That is the Moon, and the rule draws it in every view.
      expect(candidates(defs, s), scenario).toEqual([moon]);
      for (const at of [home, moon]) {
        for (const extent of [1e5, 0.5 * moonSoi, 2 * moonSoi, 1e9, 1e11, 1e13]) {
          const camera = cameraOver(s, at, extent);
          expect(drawn(defs, s, camera), `${scenario}: over ${at}, extent ${extent}`).toEqual([moon]);
          // The same in a frame about either body (a view at the home body, a view inside the Moon's sphere).
          for (const frame of [home, moon]) expect(drawn(defs, about(s, frame), cameraOver(about(s, frame), at, extent)), `${scenario}: frame ${frame}`).toEqual([moon]);
        }
      }
      // The scene itself: a view of the whole home system holds the Moon's line and no other.
      const d = v3.dist(s.bodies.find((b) => b.id === moon)!.rRoot, s.bodies.find((b) => b.id === home)!.rRoot);
      expect(sceneLines(defs, s, cameraOver(s, home, 1.5 * d)), scenario).toEqual([moon]);
    }
  });

  it('the whole solar system: a home-system view draws the Moon\'s orbit only, and the planets\' lines appear past the home planet\'s sphere', async () => {
    const whole = libraries[1];
    if (!whole) return;
    const { defs } = whole;
    const [home, moon, star] = [homeBodyId(defs), homeMoonId(defs)!, starBodyId(defs)!];
    const planets = moonsOf(defs, star);
    expect(planets.length).toBeGreaterThan(4);
    for (const scenario of ['lunar-direct', 'qa-lunar-orbit']) {
      const s = (await makeSim(defs, scenario, flatTerrain(defs))).snapshot();
      const soi = s.bodies.find((b) => b.id === home)!.soiRadius!;
      expect(candidates(defs, s).length, scenario).toBeGreaterThan(20);
      // The view's frame is the home body's or its moon's: inside the home planet's sphere the Moon's line and no other.
      expect([home, moon], scenario).toContain(s.frame.origin.bodyId);
      for (const at of [home, moon]) {
        for (const extent of [1e6, 4e8, 0.999 * soi]) expect(drawn(defs, s, cameraOver(s, at, extent)), `${scenario}: over ${at}, extent ${extent}`).toEqual([moon]);
      }
      // Either side of the sphere, measured at the home planet: just inside, the Moon only; just outside, the planets' lines too.
      expect(viewExtentAt(cameraOver(s, home, 1.001 * soi), s.bodies.find((b) => b.id === home)!.rRoot)).toBeCloseTo(1.001 * soi, 0);
      expect(drawn(defs, s, cameraOver(s, home, 1.001 * soi)), scenario).toEqual([moon, ...planets].sort());
      expect(drawn(defs, s, cameraOver(s, home, 1e12)), scenario).toEqual([moon, ...planets].sort());
      // No moon of another planet at any zoom of a home-system view.
      for (const id of drawn(defs, s, cameraOver(s, home, 1e13))) expect(id === moon || defs.bodies[id]!.parent === star, id).toBe(true);
    }
    // The scene of a home-system view: the Moon's line and no other (it held ten, the Earth's own orbit among them).
    const s = (await makeSim(defs, 'lunar-direct', flatTerrain(defs))).snapshot();
    const d = v3.dist(s.bodies.find((b) => b.id === moon)!.rRoot, s.bodies.find((b) => b.id === home)!.rRoot);
    expect(sceneLines(defs, s, cameraOver(s, home, 1.5 * d))).toEqual([moon]);
    // And zoomed out of the sphere the scene holds the home planet's own orbit about the star.
    expect(sceneLines(defs, s, cameraOver(s, home, 3 * s.bodies.find((b) => b.id === home)!.soiRadius!))).toContain(home);
  });

  it('the whole solar system: a view about the star draws the planets\' lines and no moon\'s; a view at a giant draws its moons\' and no other planet\'s moon', async () => {
    const whole = libraries[1];
    if (!whole) return;
    const { defs } = whole;
    const [home, moon, star] = [homeBodyId(defs), homeMoonId(defs)!, starBodyId(defs)!];
    const planets = moonsOf(defs, star);
    const s = (await makeSim(defs, 'lunar-direct', flatTerrain(defs))).snapshot();
    // The frame at the star: every planet's line, at every zoom; no moon's.
    const atStar = about(s, star);
    for (const extent of [1e9, 1e11, 1e13]) expect(drawn(defs, atStar, cameraOver(atStar, star, extent)), `extent ${extent}`).toEqual([...planets].sort());
    // The frame at a giant with moons (the planet with the most): its moons' lines inside its sphere; the planets' as well beyond it.
    const giant = [...planets].sort((a, b) => moonsOf(defs, b).length - moonsOf(defs, a).length || (a < b ? -1 : 1))[0]!;
    const moons = moonsOf(defs, giant);
    expect(moons.length).toBeGreaterThan(1);
    const atGiant = about(s, giant);
    const soi = atGiant.bodies.find((b) => b.id === giant)!.soiRadius!;
    expect(drawn(defs, atGiant, cameraOver(atGiant, giant, 0.5 * soi))).toEqual([...moons].sort());
    expect(drawn(defs, atGiant, cameraOver(atGiant, giant, 2 * soi))).toEqual([...moons, ...planets].sort());
    // The frame at one of its moons: the same system (the view is inside the giant's planetary system).
    const atMoon = about(s, moons[0]!);
    expect(drawn(defs, atMoon, cameraOver(atMoon, moons[0]!, 0.01 * soi))).toEqual([...moons].sort());
    expect(drawn(defs, atGiant, cameraOver(atGiant, giant, 0.5 * soi))).not.toContain(moon);
    expect(planets).toContain(home);
  });
});

/**
 * THE GUARD OF "HOME BY ROLE" (package home-by-role, 2026-12-02), headless and cheap, on BOTH body libraries:
 * the three bodies with the Earth at the root of the body tree, and the whole solar system with the Sun there
 * (the live library, data/defs, since a08688f8; the first is kept under tools/bodies/reference/v1). On 2026-12-02 the second
 * was made live and every browser page broke: the fake session, the labs and the presentation took the ROOT of
 * the tree for the HOME body. This test would have said so before the step:
 *
 *   - the home body by role is the body of every launch site and has what a scene at home needs (the ground, the
 *     sea, the air, their render sections), its moon and the star are found by role;
 *   - every scene of the fake session, and a session on the pad, stands in the home system, states its ROOT
 *     positions about a body of that system which is itself at exactly zero, and has no vessel further from that
 *     body than a sphere of influence reaches (never a position of 1 AU);
 *   - the frame's bodies chosen by role (src/render/core/frame/bodies.ts: request home-by-role-1, item 2) hold
 *     the home body, its moon and the star at the indices of the three-body library;
 *   - a lab's world that pins the star moves it about the home body, at its distance from it.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { firstPresentableVehicleId } from '@/core/access/presentable';
import type { DefLibrary } from '@/core/contracts/defs';
import type { LocalSession } from '@/core/contracts/session';
import type { SimSnapshot } from '@/core/contracts/sim';
import { homeBodyId, homeMoonId, starBodyId } from '@/core/defs/home';
import { loadDefs } from '@/core/defs/loader';
import { createFakeSession, FAKE_SCENES, FAKE_V2_SCENES } from '@/core/fakes/fakeSession';
import { createFakeSim } from '@/core/fakes/fakeSim';
import { v3 } from '@/core/math/vec3';
import { frameBodyIds } from '@/render/core/frame/bodies';
import { assembleVessel, vesselPartSnapshots } from '@/sim/vessel/public';
import { withOverrides } from '../../../labs/sky/world';
import { v1LibrarySource } from '../../../tools/bodies/lib/v1Library';
import { loadLibrary } from '../../../tools/sim/realWorld';
import { flatTerrain, makeSim } from '../session/fixtures';

/** No vessel of a scene in the home system is further from the origin's body than this: the home body's sphere of influence under the star is 9.25e8 m. */
const HOME_SYSTEM_REACH = 1e9;

const libraries: { name: string; defs: DefLibrary }[] = [];

beforeAll(async () => {
  // The three bodies of before the activation (tools/bodies/reference/v1) and the live library, data/defs by itself.
  libraries.push({ name: 'three bodies', defs: await loadDefs(v1LibrarySource()) }, { name: 'the whole solar system', defs: await loadLibrary() });
});

/** What a snapshot of a scene in the home system must be, whatever the root of the body tree is. */
function expectHomeSystem(defs: DefLibrary, s: SimSnapshot, label: string): void {
  const [home, moon, star] = [homeBodyId(defs), homeMoonId(defs)!, starBodyId(defs)!];
  expect(s.starId, label).toBe(star);
  for (const v of s.vessels) expect([home, moon], `${label}: the body of ${v.id}`).toContain(v.bodyId);
  // The frame: about a body of the home system, which is itself at exactly zero; never about the root of a tree that is not the home body.
  expect(s.frame.origin.kind, label).toBe('body');
  expect([home, moon], `${label}: the origin`).toContain(s.frame.origin.bodyId);
  const origin = s.bodies.find((b) => b.id === s.frame.origin.bodyId)!;
  expect(origin.rRoot, `${label}: the origin's body`).toEqual({ x: 0, y: 0, z: 0 });
  // No ROOT position of a vessel beyond the reach of a sphere of influence from the origin's body (a snapshot about the star has 1.5e11 m here).
  const reach = Math.max(origin.soiRadius ?? 0, HOME_SYSTEM_REACH);
  for (const v of s.vessels) expect(v3.dist(v.rRoot, origin.rRoot), `${label}: ${v.id} from the origin's body`).toBeLessThan(reach);
  // The star is a star's distance away, in every frame.
  expect(v3.dist(s.bodies.find((b) => b.id === star)!.rRoot, s.bodies.find((b) => b.id === home)!.rRoot), label).toBeGreaterThan(1e11);
  // The frame's bodies chosen by role hold the home body, its moon and the star at the indices of the three-body library (the order of their ids).
  expect(frameBodyIds(s, defs, s.vessels[0]?.rRoot ?? origin.rRoot), `${label}: the frame's bodies chosen by role`).toEqual([home, moon, star].sort());
  // Every body of the library, each once.
  expect(s.bodies.map((b) => b.id).sort(), label).toEqual(Object.keys(defs.bodies).sort());
}

describe('home by role: the guard', () => {
  it('both libraries are here', () => {
    expect(libraries[0]!.defs.rootBodyId).toBe(homeBodyId(libraries[0]!.defs));
    if (libraries[1]) expect(libraries[1].defs.rootBodyId).toBe(starBodyId(libraries[1].defs));
  });

  it('the home body has the sites and what a scene at home needs; its moon and the star are found by role', () => {
    for (const { name, defs } of libraries) {
      const home = defs.bodies[homeBodyId(defs)]!;
      expect(Object.keys(defs.sites).length, name).toBeGreaterThan(0);
      for (const site of Object.values(defs.sites)) expect(site.bodyId, `${name}: ${site.id}`).toBe(home.id);
      expect([home.terrain, home.ocean, home.atmosphere].map((x) => x !== null), `${name}: the ground, the sea, the air`).toEqual([true, true, true]);
      expect([home.render.surface, home.render.ocean, home.render.atmosphere, home.render.clouds].map((x) => x != null), `${name}: their render sections`).toEqual([true, true, true, true]);
      expect(home.emission, name).toBeNull();
      const moon = defs.bodies[homeMoonId(defs)!]!;
      expect([moon.parent, moon.terrain !== null, moon.render.surface != null], name).toEqual([home.id, true, true]);
      const star = defs.bodies[starBodyId(defs)!]!;
      expect(star.emission, name).not.toBeNull();
      expect(star.id, name).not.toBe(home.id);
    }
  });

  it('every scene of the fake session is in the home system, about a body of it, under either render root', () => {
    for (const { name, defs } of libraries) {
      const vehicleId = firstPresentableVehicleId(defs)!;
      const parts = vesselPartSnapshots(assembleVessel(defs, vehicleId, { stagesAlreadyFired: 6 }));
      for (const scene of [...FAKE_SCENES, ...FAKE_V2_SCENES]) {
        const fake = createFakeSession(defs, { scene, vehicleId, parts });
        expectHomeSystem(defs, fake.snapshot(), `${name}, ${scene}`);
        for (let i = 0; i < 30; i++) fake.advance(1 / 60);
        expectHomeSystem(defs, fake.snapshot(), `${name}, ${scene} after half a second`);
        // v1's render root (`createFakeSim`): the home body, never the root of a tree that is not the home body.
        const rooted = createFakeSession(defs, { scene, vehicleId, parts, renderRoot: 'rootBody' }).snapshot();
        expectHomeSystem(defs, rooted, `${name}, ${scene}, renderRoot rootBody`);
        expect(rooted.frame.origin, `${name}, ${scene}`).toEqual({ kind: 'body', bodyId: homeBodyId(defs) });
      }
      for (const scene of FAKE_SCENES) expectHomeSystem(defs, createFakeSim(defs, { scene }).snapshot(), `${name}, createFakeSim ${scene}`);
    }
  });

  it('a session on the pad and one at the Moon state their snapshots in the home system', async () => {
    for (const { name, defs } of libraries) {
      for (const scenario of ['lunar-direct', 'qa-lunar-orbit']) {
        const sim = await makeSim(defs, scenario, flatTerrain(defs));
        expectHomeSystem(defs, sim.snapshot(), `${name}, session ${scenario}`);
      }
    }
  });

  it("a lab's world that pins the star moves it about the home body, at its distance from it (labs/sky/world.ts)", () => {
    for (const { name, defs } of libraries) {
      const home = homeBodyId(defs);
      const dir = v3.normalize({ x: 0.3, y: -0.5, z: 0.8 });
      for (const scene of ['pad', 'lunarOrbit'] as const) {
        const inner: LocalSession = createFakeSim(defs, { scene });
        const before = inner.peek();
        const s = withOverrides(inner, { sunDir: () => dir, vesselAltitude: null, groundAltitude: 0 }).snapshot();
        const at = (x: SimSnapshot, id: string) => x.bodies.find((b) => b.id === id)!;
        const toStar = v3.sub(at(s, s.starId).rRoot, at(s, home).rRoot);
        const was = v3.dist(at(before, before.starId).rRoot, at(before, home).rRoot);
        expect(Math.abs(v3.len(toStar) - was) / was, `${name}, ${scene}: the star's distance from the home body`).toBeLessThan(1e-12);
        expect(v3.dist(v3.normalize(toStar), dir), `${name}, ${scene}: its direction from the home body`).toBeLessThan(1e-9);
        expect(v3.dist(at(s, home).sunDir, dir), `${name}, ${scene}: the home body's sunDir`).toBeLessThan(1e-9);
      }
    }
  });
});

/**
 * THE SKY PROBE'S ALBEDO MAPS (src/render/sky/probe.ts; the lead's decision of
 * 2026-12-02), on BOTH body libraries whichever is live. The probe fetched the albedoLowRes map of every body
 * with a baked tile set when the page started: two maps on the library of three bodies, 27 on the library of the
 * whole solar system (55 files, 15.05 MB, for 5 files and 0.78 MB), and its four slots went to the first four
 * bodies of the library, the home body and its moon not among them.
 *
 *   - a map is asked for when its body is first a body of the frame (the focus system), each once;
 *   - on three bodies those are the maps of before, in the order of before;
 *   - on the whole solar system a start in the home system asks for the home body's and its moon's and for none
 *     of the others; another system's are asked for when the frame is there;
 *   - a new map takes a free slot, else the slot of the body longest out of the frame, never a frame body's.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import type { SimSnapshot } from '@/core/contracts/sim';
import { homeBodyId, homeMoonId, moonsOf, starBodyId } from '@/core/defs/home';
import { loadDefs } from '@/core/defs/loader';
import { FAKE_SCENES } from '@/core/fakes/fakeSession';
import { createFakeSim } from '@/core/fakes/fakeSim';
import { v3 } from '@/core/math';
import { frameBodyIds } from '@/render/core';
import { albedoMapsWanted, albedoSlotFor, PROBE_ALBEDO_SLOTS } from '@/render/sky/probe';
import { v1LibrarySource } from '../../../tools/bodies/lib/v1Library';
import { loadLibrary } from '../../../tools/sim/realWorld';

const libraries: { name: string; defs: DefLibrary }[] = [];

beforeAll(async () => {
  // The three bodies of before the activation (tools/bodies/reference/v1) and the live library, data/defs by itself.
  libraries.push({ name: 'three bodies', defs: await loadDefs(v1LibrarySource()) }, { name: 'the whole solar system', defs: await loadLibrary() });
});

/** What the probe loaded before the choice by role: every body with terrain that is no star, in the library's order. */
const before = (defs: DefLibrary): string[] =>
  Object.values(defs.bodies)
    .filter((b) => !b.emission && b.terrain)
    .map((b) => b.id);

const frameOf = (s: SimSnapshot, defs: DefLibrary): string[] => frameBodyIds(s, defs, s.vessels[0]?.rRoot ?? v3.zero());

function about(s: SimSnapshot, bodyId: string): SimSnapshot {
  const o = s.bodies.find((b) => b.id === bodyId)!.rRoot;
  return { ...s, frame: { epoch: s.frame.epoch + 1, origin: { kind: 'body', bodyId }, rebase: null, previous: [] }, bodies: s.bodies.map((b) => ({ ...b, rRoot: v3.sub(b.rRoot, o) })), vessels: [] };
}

describe("the sky probe's albedo maps", () => {
  it('three bodies: the frame of every scene asks for the maps of before, in the order of before, and for each once', () => {
    const { defs } = libraries[0]!;
    expect(before(defs)).toEqual([homeBodyId(defs), homeMoonId(defs)!]);
    for (const scene of FAKE_SCENES) {
      const ids = frameOf(createFakeSim(defs, { scene }).snapshot(), defs);
      const asked = new Set<string>();
      const wanted = albedoMapsWanted(ids, defs, asked);
      expect(wanted, scene).toEqual(before(defs));
      for (const id of wanted) asked.add(id);
      expect(albedoMapsWanted(ids, defs, asked), scene).toEqual([]);
    }
  });

  it('the whole solar system: a start in the home system asks for the home body\'s and its moon\'s maps and for none of the others', () => {
    const whole = libraries[1];
    if (!whole) return;
    const { defs } = whole;
    const [home, moon] = [homeBodyId(defs), homeMoonId(defs)!];
    expect(before(defs).length).toBeGreaterThan(20);
    const asked = new Set<string>();
    for (const scene of FAKE_SCENES) {
      const s = createFakeSim(defs, { scene }).snapshot();
      for (let frame = 0; frame < 3; frame++) for (const id of albedoMapsWanted(frameOf(s, defs), defs, asked)) asked.add(id);
    }
    // Over every scene of the home system: the same two maps as on three bodies, and nothing of the other bodies.
    expect([...asked]).toEqual([home, moon]);
    expect(before(defs).filter((id) => !asked.has(id)).length).toBe(before(defs).length - 2);
  });

  it('the whole solar system: the maps of another system are asked for when the frame is there, never the star\'s or a body\'s without terrain', () => {
    const whole = libraries[1];
    if (!whole) return;
    const { defs } = whole;
    const star = starBodyId(defs)!;
    const pad = createFakeSim(defs, { scene: 'pad' }).snapshot();
    const asked = new Set<string>(albedoMapsWanted(frameOf(pad, defs), defs, new Set()));
    // A planet with terrain and moons that is not the home body.
    const planet = moonsOf(defs, star).find((id) => id !== homeBodyId(defs) && defs.bodies[id]!.terrain && moonsOf(defs, id).length > 0 && moonsOf(defs, id).length + 2 <= 4)!;
    expect(planet).toBeDefined();
    const there = about(pad, planet);
    const wanted = albedoMapsWanted(frameBodyIds(there, defs, v3.zero()), defs, asked);
    expect(wanted).toEqual([planet, ...moonsOf(defs, planet)].filter((id) => defs.bodies[id]!.terrain).sort());
    // A giant without terrain: its moons that are in the frame, not itself.
    const giant = moonsOf(defs, star).find((id) => !defs.bodies[id]!.terrain && moonsOf(defs, id).length > 0)!;
    const atGiant = albedoMapsWanted(frameBodyIds(about(pad, giant), defs, v3.zero()), defs, asked);
    expect(atGiant.length).toBeGreaterThan(0);
    for (const id of atGiant) expect(defs.bodies[id]!.parent, id).toBe(giant);
    expect(albedoMapsWanted([star, giant, 'no-such-body'], defs, new Set())).toEqual([]);
  });

  it('a new map takes a free slot, else the slot of the body longest out of the frame, never a frame body\'s', () => {
    expect(PROBE_ALBEDO_SLOTS).toBe(4);
    // The first maps take the slots in their order (the home body 0, its moon 1: as before).
    expect(albedoSlotFor([null, null, null, null], ['a', 'b', 's'], new Map())).toBe(0);
    expect(albedoSlotFor(['a', null, null, null], ['a', 'b', 's'], new Map([['a', 5]]))).toBe(1);
    // Every slot taken: the body last in a frame the longest ago goes; a body of the present frame never.
    const seen = new Map([['a', 100], ['b', 100], ['c', 40], ['d', 60], ['e', 100]]);
    expect(albedoSlotFor(['a', 'b', 'c', 'd'], ['a', 'e', 's'], seen)).toBe(2);
    expect(albedoSlotFor(['a', 'b', 'c', 'd'], ['c', 'e', 's'], seen)).toBe(3);
    // A body never seen in a frame goes before one that was.
    expect(albedoSlotFor(['a', 'x', 'c', 'd'], ['a', 'e'], seen)).toBe(1);
    // Every slot holds a body of the present frame: none.
    expect(albedoSlotFor(['a', 'b', 'c', 'd'], ['a', 'b', 'c', 'd'], seen)).toBe(-1);
  });
});

/**
 * Launch-complex structures: every structure listed for a site has a generator, its meshes are valid at
 * every LOD, it stands on the pad surface, and its moving pieces (swing arms, crew arm) move away from the
 * vehicle when they retract. (The nozzle's heat, which this file held too: nozzleHeat.test.ts.)
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { padsOf } from '@/core/defs/sites';
import type { QuatTuple, Vec3Tuple } from '@/core/math';
import { checkMesh } from '@/render/vehicle/geom/validate';
import { isMatId } from '@/render/vehicle/materials';
import { generateStructure, siteGeneratorIds, type SiteState, type SiteVisual } from '@/render/vehicle/site';
import { LEVEL_GROUND, siteGround, siteSurvey, structureGround, surveySectionOf } from '@/render/vehicle/site/survey';

let defs: DefLibrary;
const visuals: { site: string; pad: string; cls: string; index: number; model: string; offset: Vec3Tuple; heading: number; visual: SiteVisual }[] = [];

beforeAll(async () => {
  defs = await loadDefs(fsDefSource());
  // (The structures of every pad of every site, each on its own pad's ground survey.)
  for (const site of Object.values(defs.sites)) {
    for (const pad of padsOf(site)) {
      pad.structures.forEach((s, index) => {
        visuals.push({ site: site.id, pad: pad.id, cls: pad.class ?? 'heavy', index, model: s.model, offset: [s.offsetEnu[0], s.offsetEnu[1], s.offsetEnu[2]], heading: s.headingDeg, visual: generateStructure(defs, site, s.model, s.params ?? {}, s, undefined, pad) });
      });
    }
  }
});

function rotate(q: QuatTuple, x: number, y: number, z: number): Vec3Tuple {
  const tx = 2 * (q[1] * z - q[2] * y);
  const ty = 2 * (q[2] * x - q[0] * z);
  const tz = 2 * (q[0] * y - q[1] * x);
  return [x + q[3] * tx + (q[1] * tz - q[2] * ty), y + q[3] * ty + (q[2] * tx - q[0] * tz), z + q[3] * tz + (q[0] * ty - q[1] * tx)];
}

interface Extent {
  yMin: number;
  yMax: number;
  /** Smallest horizontal distance of a vertex above `above` metres from the point `axis` (x, z). */
  nearest: number;
  triangles: number;
  items: number;
}

/** Bounds of a posed structure at one LOD in its model frame. */
function extent(v: SiteVisual, state: SiteState, lod: number, only: (name: string) => boolean, axis: [number, number] = [0, 0], above = 0): Extent {
  const e: Extent = { yMin: Infinity, yMax: -Infinity, nearest: Infinity, triangles: 0, items: 0 };
  v.pose(
    state,
    (name, pos, rot) => {
      const model = v.models[name];
      if (!model) throw new Error(`posed an unknown model "${name}"`);
      if (!only(name)) return;
      const mesh = model.lods[Math.min(lod, model.lods.length - 1)]!;
      e.items++;
      e.triangles += mesh.indices.length / 3;
      const p = mesh.positions;
      for (let k = 0; k < p.length; k += 3) {
        let c: Vec3Tuple = [p[k]!, p[k + 1]!, p[k + 2]!];
        if (rot) c = rotate(rot, c[0], c[1], c[2]);
        if (pos) c = [c[0] + pos[0], c[1] + pos[1], c[2] + pos[2]];
        e.yMin = Math.min(e.yMin, c[1]);
        e.yMax = Math.max(e.yMax, c[1]);
        if (c[1] > above) e.nearest = Math.min(e.nearest, Math.hypot(c[0] - axis[0], c[2] - axis[1]));
      }
    },
    { arms: false, crewArm: false },
  );
  return e;
}

const REST: SiteState = { night: 0, arms: 0, crewArm: 0 };
const all = (): boolean => true;

describe('launch complex structures', () => {
  it('every structure of every site has a generator and at least three LODs of every model', () => {
    expect(visuals.length).toBeGreaterThanOrEqual(15);
    const known = new Set(siteGeneratorIds());
    for (const s of visuals) {
      expect(known.has(s.model), `${s.site}[${s.index}] ${s.model}`).toBe(true);
      const names = Object.keys(s.visual.models);
      expect(names.length).toBeGreaterThan(0);
      for (const name of names) {
        const m = s.visual.models[name]!;
        // Three LODs; a wire has a fourth gauge so that it holds a pixel out to where its masts fade.
        expect(m.lods.length, `${s.model}.${name}`).toBeGreaterThanOrEqual(3);
        for (const mat of m.materials) expect(isMatId(mat.name), `${s.model}.${name} material ${mat.name}`).toBe(true);
        const tris = m.lods.map((l) => l.indices.length / 3);
        expect(tris[0]!, `${s.model}.${name}`).toBeGreaterThan(0);
        expect(tris[1]!).toBeLessThanOrEqual(tris[0]!);
        expect(tris[2]!).toBeLessThanOrEqual(tris[1]!);
      }
    }
  });

  it('every mesh has unit normals, orthonormal tangents, no degenerate triangles and watertight solids', () => {
    const seen = new Set<SiteVisual>();
    for (const s of visuals) {
      if (seen.has(s.visual)) continue;
      seen.add(s.visual);
      for (const [name, m] of Object.entries(s.visual.models)) {
        m.lods.forEach((mesh, lod) => {
          const r = checkMesh(mesh);
          const where = `${s.site}/${s.pad} ${s.model}.${name} LOD${lod}`;
          expect(r.badNormals, `${where}: normals`).toBe(0);
          expect(r.badTangents, `${where}: tangents`).toBe(0);
          expect(r.degenerate, `${where}: degenerate triangles`).toBe(0);
          expect(r.leaks, `${where}: leaking closed components`).toEqual([]);
          expect(r.insideOut, `${where}: inside-out solids`).toEqual([]);
          expect(r.flipped, `${where}: flipped triangles ${JSON.stringify(r.flippedByTag)}`).toBe(0);
        });
      }
    }
  });

  it('every structure stands on the pad surface and none floats or is buried', () => {
    for (const s of visuals) {
      for (let lod = 0; lod < 3; lod++) {
        const e = extent(s.visual, REST, lod, all);
        expect(e.items, `${s.model} LOD${lod}`).toBeGreaterThan(0);
        if (s.model === 'pad.catenary') {
          // Wires strung between the mast tops: the only structure that is meant to hang in the air.
          expect(e.yMin, `${s.model} LOD${lod}`).toBeGreaterThan(60);
          continue;
        }
        if (s.model === 'pad.vehicle') {
          // A parked vehicle stands on the slab or the stone pad under it, which lie 0.1 to 0.3 m over the pad plane.
          expect(e.yMin, `${s.model} LOD${lod}`).toBeGreaterThan(0.05);
          expect(e.yMin, `${s.model} LOD${lod} floats`).toBeLessThan(0.36);
          continue;
        }
        // The lowest point is at or just below the surface (foundations, the flame trench), never above it.
        expect(e.yMin, `${s.model} LOD${lod} floats`).toBeLessThanOrEqual(0.02);
        expect(e.yMin, `${s.model} LOD${lod} buried`).toBeGreaterThan(-30);
        expect(e.yMax, `${s.model} LOD${lod}`).toBeGreaterThan(-0.5);
      }
    }
  });

  it('earthworks, roads, fences and pipe supports are built on the surveyed ground: fill above it, feet below it', () => {
    let checked = 0;
    for (const site of Object.values(defs.sites)) for (const pad of padsOf(site)) {
      const survey = siteSurvey(defs, site, pad);
      // (Only a pad without structures may be without a survey.)
      if (!survey) {
        expect(pad.structures, `${site.id}/${pad.id}: structures and no survey`).toEqual([]);
        continue;
      }
      // The survey bounds the terrain: its bounds are ordered (and on a site's first pad, whose shape keeps a
      // quarter of the relief between its level areas, it is not level).
      if (pad.id === padsOf(site)[0]!.id && pad.shape) expect(Math.max(...survey.hiCm) - Math.min(...survey.loCm)).toBeGreaterThan(50);
      for (let k = 0; k < survey.hiCm.length; k++) expect(survey.hiCm[k]!).toBeGreaterThanOrEqual(survey.loCm[k]!);
      pad.structures.forEach((s, index) => {
        if (s.model !== 'pad.groundworks' && s.model !== 'pad.fence' && s.model !== 'pad.pipeRun') return;
        const ground = structureGround(siteGround(defs, site, pad), s.offsetEnu, s.headingDeg);
        const v = visuals.find((x) => x.site === site.id && x.pad === pad.id && x.index === index)!.visual;
        for (const [name, model] of Object.entries(v.models)) {
          model.lods.forEach((mesh, lod) => {
            const p = mesh.positions;
            const n = mesh.normals;
            const where = `${s.model}.${name} LOD${lod}`;
            if (name === 'ground') {
              // Every vertex of the ground model is either fill over the highest terrain or a foot under the lowest:
              // none lies inside the band the terrain occupies, where a surface could be buried or show its edge.
              for (let k = 0; k < p.length; k += 3) {
                const hi = ground.hi(p[k]!, p[k + 2]!);
                const lo = ground.lo(p[k]!, p[k + 2]!);
                const y = p[k + 1]!;
                expect(y >= hi + 0.02 || y <= lo - 0.3, `${where}: vertex at ${p[k]!.toFixed(1)}, ${p[k + 2]!.toFixed(1)} is at ${y.toFixed(2)} m, terrain ${lo.toFixed(2)} .. ${hi.toFixed(2)} m`).toBe(true);
                checked++;
              }
              // And the level faces between them stay above the terrain all the way across (centres of the triangles).
              const ix = mesh.indices;
              for (let t = 0; t < ix.length; t += 3) {
                const a = ix[t]! * 3;
                const c = ix[t + 1]! * 3;
                const d = ix[t + 2]! * 3;
                if (Math.min(n[a + 1]!, n[c + 1]!, n[d + 1]!) < 0.99) continue;
                const x = (p[a]! + p[c]! + p[d]!) / 3;
                const z = (p[a + 2]! + p[c + 2]! + p[d + 2]!) / 3;
                const y = (p[a + 1]! + p[c + 1]! + p[d + 1]!) / 3;
                expect(y, `${where}: face at ${x.toFixed(1)}, ${z.toFixed(1)}`).toBeGreaterThan(ground.hi(x, z));
              }
            } else if (name !== 'shadow' && name !== 'pole-lamps') {
              // Posts, plinths, berms and fabric: the lowest point of the model is under the terrain there
              // (shadow stand-ins and lamp lenses are not on the ground).
              let yMin = Infinity;
              let at = 0;
              for (let k = 0; k < p.length; k += 3) {
                if (p[k + 1]! < yMin) {
                  yMin = p[k + 1]!;
                  at = k;
                }
              }
              if (p.length > 0) expect(yMin, where).toBeLessThanOrEqual(ground.lo(p[at]!, p[at + 2]!) + 1e-6);
            }
          });
        }
      });
    }
    expect(checked).toBeGreaterThan(1000);
  });

  it('a site with structures and no ground survey does not load; level ground has to be asked for', () => {
    for (const site of Object.values(defs.sites)) {
      const first = padsOf(site)[0]!;
      const s = first.structures[0];
      if (!s) continue;
      const bare: DefLibrary = { ...defs, sections: Object.fromEntries(Object.entries(defs.sections).filter(([key]) => key !== surveySectionOf(site.id))) };
      expect(() => siteGround(bare, site)).toThrow(/no ground survey/);
      expect(() => generateStructure(bare, site, s.model, s.params ?? {}, s)).toThrow(/no ground survey/);
      // A caller that draws the site on a level stand-in surface says so.
      expect(Object.keys(generateStructure(bare, site, s.model, s.params ?? {}, s, LEVEL_GROUND).models).length).toBeGreaterThan(0);
      // A site without structures has nothing to build and needs no survey.
      expect(siteGround(bare, site, { ...first, structures: [] }).surveyed).toBe(false);
      // Another pad of the site has a survey of its own or none: the first pad's is never taken for it.
      const second = { ...first, id: `${first.id}-second` };
      const twoPads = { ...site, pads: [first, second] };
      expect(siteGround(defs, twoPads, first).surveyed).toBe(true);
      expect(() => siteGround(defs, twoPads, second)).toThrow(/no ground survey/);
      expect(siteGround(defs, twoPads, { ...second, structures: [] }).surveyed).toBe(false);
    }
  });

  it('swing arms and the crew arm move away from the vehicle when they retract, and nothing else moves', () => {
    let towers = 0;
    for (const s of visuals) {
      const names = Object.keys(s.visual.models);
      const arms = names.filter((n) => /^arm\d+$/.test(n));
      // The crew access arm, and the tail service mast of the launch mount (it tilts back with the arms).
      const crew = names.filter((n) => n === 'crewArm' || n === 'mast');
      if (arms.length + crew.length === 0) {
        // Static structure: the pose does not depend on the arm state.
        const a = extent(s.visual, REST, 0, all);
        const b = extent(s.visual, { night: 1, arms: 1, crewArm: 1 }, 0, all);
        expect(b, s.model).toEqual(a);
        continue;
      }
      towers++;
      // The pad axis (the vehicle) in the structure's frame: the structure stands at offsetEnu = (east, north, up)
      // turned clockwise by its heading (model +X = east turned by it, +Z = south turned by it).
      const h = (s.heading * Math.PI) / 180;
      const axis: [number, number] = [-s.offset[0] * Math.cos(h) + s.offset[1] * Math.sin(h), s.offset[0] * Math.sin(h) + s.offset[1] * Math.cos(h)];
      for (const name of [...arms, ...crew]) {
        const is = (n: string): boolean => n === name;
        const connected = extent(s.visual, REST, 0, is, axis, 5);
        const retracted = extent(s.visual, { night: 0, arms: 1, crewArm: 1 }, 0, is, axis, 5);
        expect(connected.items, `${s.model}.${name}`).toBe(1);
        // Connected: the arm reaches to within 7 m of the pad axis (the stack is up to 4.2 m in radius; a light
        // pad's 1.1 m).
        expect(connected.nearest, `${s.model}.${name} connected`).toBeLessThan(7);
        expect(connected.nearest, `${s.model}.${name} inside the vehicle`).toBeGreaterThan(s.cls === 'light' ? 1.0 : 1.4);
        // Retracted: clear of the vehicle's flight path by more than the largest radius of the class's stacks
        // (heavy 4.75 m, medium 4 m over the upper stage's thruster pods, light 1.1 m).
        console.log(`${s.site}/${s.pad} ${s.model}.${name}: nearest to the pad axis ${connected.nearest.toFixed(2)} m connected, ${retracted.nearest.toFixed(2)} m retracted`);
        expect(retracted.nearest - connected.nearest, `${s.model}.${name} retracts`).toBeGreaterThan(name === 'mast' ? 1 : 3);
        const clear = s.cls === 'light' ? 3.5 : s.cls === 'medium' ? 6 : 7.5;
        expect(retracted.nearest, `${s.site}/${s.pad} ${s.model}.${name} retracted`).toBeGreaterThan(name === 'mast' ? clear - 2 : clear);
      }
    }
    expect(towers).toBeGreaterThanOrEqual(1);
  });

  it('lamps: floodlights and tower lamps give lights in front of a lamp model', () => {
    let lit = 0;
    for (const s of visuals) {
      const lights = s.visual.lights ?? [];
      if (lights.length === 0) continue;
      lit++;
      for (const l of lights) {
        expect(Math.max(...l.intensity), s.model).toBeGreaterThan(1000);
        expect(l.range, s.model).toBeGreaterThan(10);
        expect(Number.isFinite(l.pos[0] + l.pos[1] + l.pos[2])).toBe(true);
        expect(l.pos[1], `${s.model} lamp height`).toBeGreaterThan(1);
      }
    }
    expect(lit).toBeGreaterThanOrEqual(6);
  });

  it('triangle budget of each complex (every pad of every site)', () => {
    const pads = new Map<string, number[]>();
    for (const s of visuals) {
      const t = [0, 1, 2].map((lod) => extent(s.visual, REST, lod, all).triangles);
      const key = `${s.site}/${s.pad}`;
      const sum = pads.get(key) ?? [0, 0, 0];
      t.forEach((n, i) => (sum[i] = sum[i]! + n));
      pads.set(key, sum);
    }
    console.log(`launch complexes: ${visuals.length} structures on ${pads.size} pads; triangles LOD0 / LOD1 / LOD2:\n${[...pads].map(([k, t]) => `  ${k.padEnd(16)} ${t.join(' / ')}`).join('\n')}`);
    for (const [key, t] of pads) {
      expect(t[0]!, key).toBeLessThan(900_000);
      expect(t[1]!, key).toBeLessThan(260_000);
      expect(t[2]!, key).toBeLessThan(40_000);
    }
  });
});

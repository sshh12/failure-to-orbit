/**
 * A region's own material table (request terrain-render-14): the Earth's set states the ground of the second
 * launch site (Madrakah, the Arabian Sea coast of Al Wusta) in a table of its own over the same texture layers.
 * On the game's own files: where the table applies (the imagery's regional rectangle that holds its point, and
 * only that one), that the rest of the uniform is byte for byte what it was without it (the first site draws
 * as it did), and what the table makes of Madrakah's ground by the shader's own colour rule.
 */
import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import { LANDCOVER_CLASS, type TileManifest } from '@/core/contracts/terrain';
import { latLonToDir } from '@/core/geo/cubeSphere';
import { DEG } from '@/core/math';
import {
  buildMaterialUniform,
  materialRegions,
  REGION_TABLE_FLOAT,
  REGION_TABLE_FLOATS,
  regionShareAt,
  regionTableOf,
  SURFACE_PARAM_KEYS,
  type MaterialSet,
  type MaterialSetManifest,
  type SurfaceParams,
} from '@/render/terrain/materials';
import { MATERIAL_UNIFORM_FLOATS, MAX_CLASSES, MAX_MATERIALS } from '@/render/terrain/shaders/surface';
import { hasTiles } from '../sim-island/lazyGround';

const root = process.cwd();
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'public/assets/terrain/earth-volcanic-coast/set.json'), 'utf8')) as MaterialSetManifest;
const surface = JSON.parse(fs.readFileSync(path.join(root, 'data/defs/render/earth.surface.json'), 'utf8')) as { params: Record<string, number> };
const params = Object.fromEntries(SURFACE_PARAM_KEYS.map((k) => [k, surface.params[k]!])) as SurfaceParams;
const set = { manifest, index: new Map(manifest.materials.map((m, i) => [m.id, i])) } as unknown as MaterialSet;
const location = (site: string) => JSON.parse(fs.readFileSync(path.join(root, `data/defs/sites/${site}.location.json`), 'utf8')) as { latDeg: number; lonDeg: number; pads?: Record<string, { latDeg: number; lonDeg: number }> };
const dir = (p: { latDeg: number; lonDeg: number }) => latLonToDir(p.latDeg * DEG, p.lonDeg * DEG);

describe.skipIf(!hasTiles('earth'))("a region's own material table", () => {
  let regions: ReturnType<typeof materialRegions>;
  let entry: ReturnType<typeof regionTableOf>;
  beforeAll(() => {
    const tiles = JSON.parse(fs.readFileSync(path.join(root, 'data/tiles/earth/manifest.json'), 'utf8')) as TileManifest;
    regions = materialRegions(tiles.layers.albedo!, params.imageryCalibrationLevel);
    entry = regionTableOf(manifest, regions);
  });

  it('applies to the regional rectangle that holds its point: all of Madrakah, nothing of Ka Lae', () => {
    expect(regions.length).toBe(2);
    expect(entry).not.toBeNull();
    const region = regions[entry!.region]!;
    const madrakah = location('madrakah');
    const kaLae = location('ka-lae');
    for (const p of [madrakah, ...Object.values(madrakah.pads ?? {})]) expect(regionShareAt(region, dir(p))).toBe(1);
    for (const p of [kaLae, ...Object.values(kaLae.pads ?? {})]) expect(regionShareAt(region, dir(p))).toBe(0);
    // Ka Lae is calibrated by its own rectangle, as before.
    expect(regionShareAt(regions[1 - entry!.region]!, dir(kaLae))).toBe(1);
  });

  it('leaves every float of the uniform before its block as it was without it; its block says which region, or none', () => {
    const without = buildMaterialUniform(set, params, [], regions, null);
    const withTable = buildMaterialUniform(set, params, [], regions, entry);
    expect(REGION_TABLE_FLOAT + REGION_TABLE_FLOATS).toBe(MATERIAL_UNIFORM_FLOATS);
    expect(Array.from(withTable.subarray(0, REGION_TABLE_FLOAT))).toEqual(Array.from(without.subarray(0, REGION_TABLE_FLOAT)));
    const altP = REGION_TABLE_FLOAT + REGION_TABLE_FLOATS - 12;
    expect(without[altP]).toBe(-1);
    expect(Array.from(without.subarray(REGION_TABLE_FLOAT, altP)).every((v) => v === 0)).toBe(true);
    expect(withTable[altP]).toBe(entry!.region);
  });

  it("puts the table's weights, gains and albedos where the shader reads them", () => {
    const f = buildMaterialUniform(set, params, [], regions, entry);
    const t = entry!.table;
    const m = (id: string) => set.index.get(id)!;
    const at = REGION_TABLE_FLOAT;
    // altClassW[2c] / [2c + 1]: material weights 0..3 / 4..7 of class c.
    for (const cls of ['sand', 'bareRock', 'water', 'wetland'] as const) {
      const c = LANDCOVER_CLASS[cls];
      for (const [id, w] of Object.entries(t.classWeights[cls]!)) expect(f[at + c * 8 + m(id)]).toBeCloseTo(w, 6);
    }
    // altGain [2, 3] = slope; [12, 13] = shore; anchors after the 14 gain vectors.
    const gain = at + MAX_CLASSES * 12;
    expect(f[gain + 8 + m('aa')]).toBeCloseTo(t.slopeGain.aa!, 6);
    expect(f[gain + 48 + m('pahoehoe')]).toBeCloseTo(t.shoreGain.pahoehoe!, 6);
    const anchor = gain + 56;
    expect(Array.from(f.subarray(anchor + 4 * m('black-sand'), anchor + 4 * m('black-sand') + 3))).toEqual(t.anchorAlbedo['black-sand']!.map(Math.fround));
    // A material the table does not restate keeps the set's albedo.
    expect(Array.from(f.subarray(anchor + 4 * m('concrete-apron'), anchor + 4 * m('concrete-apron') + 3))).toEqual(manifest.materials[m('concrete-apron')]!.layers[0].meanAlbedo.map(Math.fround));
    const look = anchor + MAX_MATERIALS * 4;
    expect(f[look + 4 * m('pahoehoe') + 2]).toBe(1);
  });

  it("makes Madrakah's ground pale desert by the shader's colour rule, where the set made it basalt", () => {
    // The colour block of the terrain's fragment shader (fs, `rel` and `toned`), for one material at the
    // imagery's luminance, a pixel of a few metres (the material's own hue by anchorNear): what the ground's
    // brightness is, relative to the anchors of each table. Madrakah's land imagery: p10 / p50 / p90 = 0.29 /
    // 0.48 / 0.64 around the pad row (the hand-off's trace, 1.1).
    const rule = (lumI: number, anchor: number[], ref: number, contrast: number, toneMax: number) => {
      const rel = Math.min(Math.max((lumI / ref) ** contrast, 0.55), toneMax);
      return (0.2126 * anchor[0]! + 0.7152 * anchor[1]! + 0.0722 * anchor[2]!) * rel;
    };
    const t = entry!.table;
    for (const lumI of [0.29, 0.48, 0.64]) {
      const before = rule(lumI, manifest.anchorAlbedo['black-sand']!, params.imageryRefLuminance, params.imageryContrast, manifest.toneMax['black-sand'] ?? 1.1);
      const after = rule(lumI, t.anchorAlbedo['black-sand']!, t.imagery.refLuminance, t.imagery.contrast, t.toneMax['black-sand']!);
      const gravel = rule(lumI, t.anchorAlbedo['scrub-soil']!, t.imagery.refLuminance, t.imagery.contrast, t.toneMax['scrub-soil']!);
      expect(before).toBeLessThan(0.045);
      expect(after).toBeGreaterThan(0.22);
      expect(after).toBeLessThan(0.48);
      expect(gravel).toBeGreaterThan(0.17);
      expect(gravel).toBeLessThan(0.4);
    }
    // The imagery's light and dark survive: no longer clamped at the bound on every texel.
    const lo = rule(0.29, t.anchorAlbedo['scrub-soil']!, t.imagery.refLuminance, t.imagery.contrast, t.toneMax['scrub-soil']!);
    const hi = rule(0.64, t.anchorAlbedo['scrub-soil']!, t.imagery.refLuminance, t.imagery.contrast, t.toneMax['scrub-soil']!);
    expect(hi / lo).toBeGreaterThan(1.6);
  });
});

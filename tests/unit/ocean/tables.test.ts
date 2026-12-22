/**
 * The ocean's start and the near sea's tables (the start was one task of 539 ms).
 *
 * The start needs two numbers of the sea for its chunk `brdf_water`, and gets both without building a table:
 *  - the roughness field's mean, RECORDED in the body's ocean definition (`roughnessFieldMean`): held here to
 *    the computed mean exactly, for every body with an ocean;
 *  - the long-wave layer's slope variance (`longSlopeVariance`): the layer's own number to the bit.
 * Everything else is built by `buildOceanTables` (in a worker in the page): the tables are the ones the start
 * built before, and their buffers are handed over, not copied.
 */
import { describe, expect, it } from 'vitest';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { buildCascades, layerLengths, longSlopeVariance } from '@/render/ocean/cascades';
import { fieldMean } from '@/render/ocean/fieldModel';
import { buildFoamLace } from '@/render/ocean/foamLace';
import { oceanTunables, type OceanTunables } from '@/render/ocean/params';
import { buildOceanTables, tablesTransfer } from '@/render/ocean/tables';

const defs = await loadDefs(fsDefSource());
const oceans = Object.values(defs.bodies)
  .map((b) => oceanTunables(b))
  .filter((t): t is OceanTunables => t !== null);

describe("the ocean's start: the two numbers of its chunk", () => {
  it('the library has a body with an ocean', () => {
    expect(oceans.length).toBeGreaterThan(0);
  });

  it("the recorded mean of the roughness field is the field's mean, exactly, for every ocean", () => {
    for (const t of oceans) {
      const computed = fieldMean(t);
      expect(t.roughnessFieldMean, `data/defs/render/${t.bodyId}.ocean.json: record "roughnessFieldMean": ${String(computed)} (the field's parameters changed)`).toBe(computed);
    }
  });

  it("the long-wave layer's slope variance without its tables is the layer's own, to the bit", () => {
    for (const t of oceans) {
      const set = buildCascades(t);
      expect(longSlopeVariance(t)).toBe(set.long.slopeVariance);
      expect(set.long.slopeVariance).toBeGreaterThan(0);
      // A sea with more swell leaves less to the layer, and the short-cut follows it.
      const more = { ...t, swell: t.swell.map((c) => ({ ...c, amplitude: c.amplitude * 1.2 })) };
      expect(longSlopeVariance(more)).toBe(buildCascades(more).long.slopeVariance);
      expect(longSlopeVariance(more)).toBeLessThan(longSlopeVariance(t));
    }
  });

  it('the layers have their patch lengths before any table exists', () => {
    for (const t of oceans) {
      const set = buildCascades(t);
      expect(layerLengths(t)).toEqual([...set.spectra.map((s) => s.band.length), set.long.band.length]);
    }
  });
});

describe("the near sea's tables", () => {
  const tables = buildOceanTables({ bodies: oceans, laceSeed: 7 });

  it('are the cascades, the lace and the field mean the start built before, to the bit', () => {
    expect(tables.bodies.map((b) => b.bodyId)).toEqual(oceans.map((t) => t.bodyId));
    for (const [i, t] of oceans.entries()) {
      const mine = tables.bodies[i]!;
      const set = buildCascades(t);
      expect(mine.fieldMean).toBe(fieldMean(t));
      const layers = [...set.spectra, set.long];
      const got = [...mine.cascades.spectra, mine.cascades.long];
      expect(got.length).toBe(layers.length);
      for (const [c, s] of layers.entries()) {
        expect(Buffer.from(got[c]!.h0.buffer).equals(Buffer.from(s.h0.buffer)), `layer ${c}: h0`).toBe(true);
        expect(Buffer.from(got[c]!.omegaIndex.buffer).equals(Buffer.from(s.omegaIndex.buffer)), `layer ${c}: omegaIndex`).toBe(true);
        expect(got[c]!.slopeVariance).toBe(s.slopeVariance);
        expect(got[c]!.heightVariance).toBe(s.heightVariance);
        expect(got[c]!.filteredSlopeFraction).toEqual(s.filteredSlopeFraction);
        expect(got[c]!.meanOmega).toBe(s.meanOmega);
      }
      expect(mine.cascades.long.gain).toBe(set.long.gain);
    }
    const lace = buildFoamLace(7);
    expect(tables.lace.size).toBe(lace.size);
    expect(tables.lace.levels.length).toBe(lace.levels.length);
    for (const [m, lv] of lace.levels.entries()) {
      expect(Buffer.from(tables.lace.levels[m]!.buffer).equals(Buffer.from(lv.buffer)), `lace level ${m}`).toBe(true);
      expect(Buffer.from(tables.lace.gradients[m]!.buffer).equals(Buffer.from(lace.gradients[m]!.buffer)), `lace gradients ${m}`).toBe(true);
    }
  });

  it('are handed over whole: every table of them is in the transfer list, once', () => {
    const list = tablesTransfer(tables);
    const perBody = 2 * (tables.bodies[0]!.cascades.spectra.length + 1);
    expect(list.length).toBe(tables.bodies.length * perBody + tables.lace.levels.length + tables.lace.gradients.length);
    expect(new Set(list).size).toBe(list.length);
    // What crosses to the page survives a structured clone (plain objects, numbers and typed arrays).
    const clone = structuredClone(tables);
    expect(clone.bodies[0]!.cascades.long.slopeVariance).toBe(tables.bodies[0]!.cascades.long.slopeVariance);
    expect(clone.lace.levels[0]!.length).toBe(tables.lace.levels[0]!.length);
  });
});

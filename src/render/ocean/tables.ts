/**
 * THE NEAR SEA'S TABLES, built off the page's main thread (the ocean's start was one task of
 * 539 ms - on the ocean lab 605 ms: the foam's lace 415 ms, the wave cascades 108 ms, the roughness field's mean
 * 54 ms - with the sky's and the atmosphere's starts waiting behind it).
 *
 * What the START needs of the sea is its chunk `brdf_water`, and that is built from two numbers: the roughness
 * field's mean (recorded in the body's ocean definition, `roughnessFieldMean`) and the long-wave layer's slope
 * variance (cascades.ts `longSlopeVariance`: two milliseconds). Everything else is the near sea's and is built
 * here, in a worker (tablesWorker.ts), when the near sea is begun: for every body with an ocean its wave
 * cascades (the four spectra and the long-wave layer: `buildCascades`), what its whitecaps take from them
 * (`foamSea`), and the foam's lace. The field's mean
 * is computed with them, so that a recorded value that no longer fits its parameters is reported.
 *
 * The same functions as before, called with the same arguments: the tables are the tables to the bit. Pure;
 * the worker and the unit test call `buildOceanTables`.
 */
import { buildCascades, type OceanCascadeSet } from './cascades';
import { fieldMean } from './fieldModel';
import { foamSea, type FoamSea } from './foamCriterion';
import { buildFoamLace, type FoamLace } from './foamLace';
import type { OceanTunables } from './params';

export interface OceanTablesRequest {
  /** The tunables of every body with an ocean. */
  bodies: OceanTunables[];
  laceSeed: number;
}

export interface OceanTables {
  bodies: { bodyId: string; cascades: OceanCascadeSet; foam: FoamSea; fieldMean: number }[];
  lace: FoamLace;
}

export type OceanTablesAnswer = { ok: true; tables: OceanTables } | { ok: false; error: string };

export function buildOceanTables(request: OceanTablesRequest): OceanTables {
  return {
    bodies: request.bodies.map((t) => {
      const cascades = buildCascades(t);
      return { bodyId: t.bodyId, cascades, foam: foamSea(cascades, t), fieldMean: fieldMean(t) };
    }),
    lace: buildFoamLace(request.laceSeed),
  };
}

/** The buffers of the tables, for a transfer between the worker and the page (nothing is copied). */
export function tablesTransfer(tables: OceanTables): ArrayBuffer[] {
  const out: ArrayBuffer[] = [];
  for (const b of tables.bodies) for (const s of [...b.cascades.spectra, b.cascades.long]) out.push(s.h0.buffer as ArrayBuffer, s.omegaIndex.buffer as ArrayBuffer);
  for (const a of [...tables.lace.levels, ...tables.lace.gradients]) out.push(a.buffer as ArrayBuffer);
  return out;
}

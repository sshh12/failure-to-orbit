/**
 * A stage's painted markings stand over its skin at every LOD (fleet-pads, builder 2: the Azimuth S1's wordmark
 * broke into dashes on the pad). A marking is a patch 4 mm over the skin, lathed in columns that are chords of its
 * arc; a chord dips under the arc between its ends, and where it dips under the skin the skin covers the ink.
 * A stage whose visual file states `markingsSag` has columns short enough at every LOD: no point of a patch's
 * edges is under the skin's radius. (The stages that do not state it keep their columns of 0.25 / 0.5 / 1.5 m
 * by LOD and their models to the byte: on 4.5 m the first dips 1.7 mm, under the 4 mm the patch stands off.)
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { generatePart } from '@/render/vehicle/parts';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadDefs(fsDefSource());
});

describe('the markings of a stage stand over its skin', () => {
  it('every stage that states markingsSag: the lowest point of every edge of its markings, at every LOD, is over the skin', () => {
    const stated = Object.values(defs.parts).filter((p) => p.visual?.generator === 'stage.tank' && typeof p.visual.params?.['markingsSag'] === 'number');
    // (The Azimuth's two stages and the Solstice's first.)
    expect(stated.map((p) => p.id).sort()).toEqual(['azimuth-s1', 'azimuth-s2', 'solstice-s1']);
    for (const part of stated) {
      const R = part.bounds.radius;
      const sag = part.visual!.params!['markingsSag'] as number;
      const model = generatePart(defs, part).models['markings'];
      expect(model, `${part.id}: a markings model`).toBeDefined();
      model!.lods.forEach((lod, k) => {
        const p = lod.positions;
        const idx = lod.indices;
        let lowest = Infinity;
        for (let t = 0; t < idx.length; t += 3) {
          for (let e = 0; e < 3; e++) {
            const a = idx[t + e]! * 3;
            const b = idx[t + ((e + 1) % 3)]! * 3;
            // The edge's lowest point on the way round: its midpoint's distance from the axis.
            const mx = (p[a]! + p[b]!) / 2;
            const mz = (p[a + 2]! + p[b + 2]!) / 2;
            lowest = Math.min(lowest, Math.hypot(mx, mz));
          }
        }
        // Over the skin by the stand-off less the stated dip (a float32 position: 0.2 mm of slack).
        expect(lowest - R, `${part.id} LOD ${k}: the lowest point of a marking's edge over the skin, m`).toBeGreaterThanOrEqual(0.004 - sag - 2e-4);
      });
    }
  });
});

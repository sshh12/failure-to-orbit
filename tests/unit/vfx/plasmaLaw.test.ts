/**
 * AN EMITTING VOLUME IS NEVER BRIGHTER SEEN FROM INSIDE THAN ITS BRIGHTEST PART SEEN FROM OUTSIDE (the lead's law, vfx round
 * 3 of 2026-12-15; plasma.ts): each part of the entry's gas has one source brightness (`plasmaSources`: what its hottest
 * gas shows straight across, over `reentry.opticalDepth`) and a depth that goes with its emission (kap = j / S). The march
 * the shader makes - over each stretch the source times (1 - e^-kd), through what lies before it - is written out here:
 * however long the path (the wake seen from inside it), the radiance never passes the source; across the hottest gas it
 * is what the thin glow was there within the depth's loss; cold gas is thin and hides nothing.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { loadVfxData, type VfxData } from '@/render/vfx';
import { plasmaSources } from '@/render/vfx/plasmaModel';

let defs: DefLibrary;
let data: VfxData;

beforeAll(async () => {
  defs = await loadDefs(fsDefSource());
  data = loadVfxData(defs);
});

/** The shader's march of one part along a ray: emission j(s) (per metre) in stretches of ds, the part's source S. */
const march = (j: (s: number) => number, length: number, S: number, ds = 0.05): { L: number; tau: number } => {
  let L = 0;
  let T = 1;
  let tau = 0;
  for (let s = 0; s < length; s += ds) {
    const e = j(s);
    const kap = e / S;
    const kd = kap * ds;
    L += T * (kd > 1e-6 ? (e * (1 - Math.exp(-kd))) / kap : e * ds);
    T *= Math.exp(-kd);
    tau += kd;
  }
  return { L, tau };
};

describe("the entry's gas saturates at its source", () => {
  it('the sources go with the gas luminance and fall as the part is given more depth', () => {
    const a = plasmaSources(data.reentry, 1e5, 1);
    const b = plasmaSources(data.reentry, 2e5, 1);
    expect(b.layer / a.layer).toBeCloseTo(2, 9);
    expect(b.skirt / a.skirt).toBeCloseTo(2, 9);
    expect(b.core / a.core).toBeCloseTo(2, 9);
    // The layer is the brightest part, the wake's core the faintest.
    expect(a.layer).toBeGreaterThan(a.skirt);
    expect(a.skirt).toBeGreaterThan(a.core);
    const deeper = plasmaSources({ ...data.reentry, opticalDepth: 2 * data.reentry.opticalDepth }, 1e5, 1);
    expect(deeper.skirt).toBeCloseTo(a.skirt / 2, 6);
  });

  it('seen from inside - a uniform wake 200 m long - the radiance stays under the source; the thin sum is far above it', () => {
    const S = plasmaSources(data.reentry, 1e5, 1).core;
    // A core as hot as its hottest gas all along: its emission across its width is the source times the depth.
    const width = 1;
    const j = (S * data.reentry.opticalDepth) / width;
    const inside = march(() => j, 200, S);
    expect(inside.L).toBeLessThanOrEqual(S * (1 + 1e-9));
    expect(inside.L).toBeGreaterThan(0.99 * S);
    expect(j * 200).toBeGreaterThan(100 * S);
  });

  it('across its hottest gas the part shows its thin glow less what its depth takes; cold gas is thin', () => {
    const S = plasmaSources(data.reentry, 1e5, 1).skirt;
    const d = data.reentry.opticalDepth;
    const width = 0.5;
    const j = (S * d) / width;
    const across = march(() => j, width, S, 0.001);
    expect(across.tau).toBeCloseTo(d, 3);
    expect(across.L / (j * width)).toBeCloseTo((1 - Math.exp(-d)) / d, 3);
    // A gas a hundredth as hot is a hundredth as deep: it hides (in the lines' share of the band) next to nothing.
    const cold = march(() => j / 100, width, S, 0.001);
    expect(cold.tau).toBeCloseTo(d / 100, 5);
    expect(Math.exp(-data.reentry.lineShare * cold.tau)).toBeGreaterThan(0.9999);
  });
});

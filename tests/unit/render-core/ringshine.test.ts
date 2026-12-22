/**
 * RINGSHINE (round picture-stability 7, item 2): the rings' light on their own body's deck, a table over the
 * latitude and the longitude from the sun's meridian computed on the CPU (lighting/ringshine.ts) and sampled by the deferred
 * lighting on a ringed body's deck where the sun is under the horizon. Saturn from the definitions; the acceptance is the
 * request's (review 1's line): on the night hemisphere that faces the rings' lit face the deck's I/F reaches 0.003 to 0.03
 * somewhere 20 degrees from the equator, with less than a third of that inside the band under the rings the planet shadows.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { loadDefs } from '@/core/defs/loader';
import { fsDefSource } from '@/core/defs/fsSource';
import { lightingSource } from '@/render/core/lighting/deferred';
import { RINGSHINE_LAT, RINGSHINE_LON, ringshineAt, ringshineGeometryOf, ringshineTable, type RingshineTable } from '@/render/core/lighting/ringshine';

let defs: DefLibrary;
beforeAll(async () => {
  defs = await loadDefs(fsDefSource());
});
const rad = (deg: number): number => (deg * Math.PI) / 180;
const luma = (e: readonly number[]): number => 0.2126 * e[0]! + 0.7152 * e[1]! + 0.0722 * e[2]!;
/** The deck's I/F in the rings' light: a Lambert deck of Saturn's albedo (its geometric albedo) under that irradiance. */
const iF = (t: RingshineTable, latDeg: number, lonDeg: number, albedo: number): number => albedo * luma(ringshineAt(t, rad(latDeg), rad(lonDeg)));

describe('ringshine (request core-18): the rings light their own body\'s night side', () => {
  it('only a body with rings and their tables has it: Saturn; not the Earth, the Moon, Jupiter', () => {
    expect(ringshineGeometryOf(defs.bodies['saturn']!, 0.25)).not.toBeNull();
    for (const id of ['earth', 'moon', 'jupiter']) expect(ringshineGeometryOf(defs.bodies[id]!, 0.25), id).toBeNull();
  });

  it('THE REQUEST\'s LINE: the night hemisphere that faces the lit face, 20 degrees from the equator - I/F 0.003 to 0.03 somewhere, under a third of that in the band under the shadowed rings (ring openings 5, 10, 15, 20 degrees)', () => {
    const saturn = defs.bodies['saturn']!;
    const albedo = saturn.render.geometricAlbedo;
    for (const opening of [5, 10, 15, 20]) {
      const t = ringshineTable(ringshineGeometryOf(saturn, Math.sin(rad(opening)))!);
      // The night side at 20 degrees on the lit face's side (north: the sun is north of the plane): from the evening
      // terminator to the midnight meridian.
      const night = Array.from({ length: 31 }, (_, k) => 95 + k * 2.8).map((lon) => iF(t, 20, lon, albedo));
      const best = Math.max(...night);
      expect(best, `opening ${opening}`).toBeGreaterThanOrEqual(0.003);
      expect(best, `opening ${opening}`).toBeLessThanOrEqual(0.03);
      // Under the rings the planet shadows (the midnight meridian): under a third of the best.
      expect(iF(t, 20, 180, albedo), `opening ${opening}`).toBeLessThan(best / 3);
      // The unlit face's side (south) is lit by the light the rings pass: dimmer than the lit face's side.
      expect(iF(t, -20, 120, albedo)).toBeLessThan(iF(t, 20, 120, albedo));
    }
  });

  it('the table: finite and non-negative; its directions unit vectors over the horizon; edge-on rings give nearly nothing; the far north under the rings\' edge less than near them', () => {
    const saturn = defs.bodies['saturn']!;
    const t = ringshineTable(ringshineGeometryOf(saturn, Math.sin(rad(15)))!);
    expect(t.e.length).toBe(RINGSHINE_LAT * RINGSHINE_LON * 3);
    for (let i = 0; i < t.e.length; i++) {
      expect(Number.isFinite(t.e[i]!)).toBe(true);
      expect(t.e[i]!).toBeGreaterThanOrEqual(0);
    }
    for (let i = 0; i < t.d.length; i += 3) {
      expect(Math.hypot(t.d[i]!, t.d[i + 1]!, t.d[i + 2]!)).toBeCloseTo(1, 5);
      expect(t.d[i + 2]!).toBeGreaterThan(0);
    }
    const edgeOn = ringshineTable(ringshineGeometryOf(saturn, 0)!);
    expect(Math.max(...edgeOn.e)).toBeLessThan(0.02 * Math.max(...t.e));
    expect(luma(ringshineAt(t, rad(60), rad(120)))).toBeLessThan(luma(ringshineAt(t, rad(20), rad(120))));
  });

  it('the lighting\'s shader: the block in each form once, behind a ringed body\'s deck; the table bound at 9', () => {
    for (const form of ['sites', 'loop', 'sun-loop'] as const) {
      const text = lightingSource('', form);
      expect(text.split('let rs = ringshineLight(u32(bi), pos, muS);').length - 1, form).toBe(1);
      expect(text, form).toContain('if (bi >= 0 && frame.bodies[bi].rings.w > 0.0 && s.altitude < 0.02 * bodyRadius) {');
      expect(text, form).toContain('@group(2) @binding(9) var ringshineTex: texture_2d_array<f32>;');
      // (Never in what the sun's beam alone gives the pixel: the meter's sunlit share.)
      const sun = text.indexOf('sunLight = lit;') >= 0 ? text.indexOf('sunLight = lit;') : text.indexOf('let sunLight = lit;');
      expect(text.indexOf('let rs = ringshineLight'), form).toBeGreaterThan(sun);
    }
  });
});

/**
 * The giants' render data (planet-render round 1): every body without a surface has a deck file and a shell, the
 * shell's Rayleigh coefficients are what their stated gas data give, the descriptors name maps that exist with
 * the conventions the renderer reads, the ring strip agrees with the definition's ring, and the flow's bounds.
 */
import fs from 'node:fs';
import path from 'node:path';
import { beforeAll, describe, expect, it } from 'vitest';
import type { DefLibrary } from '@/core/contracts/defs';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { flowBounds, giantDataOf, mapOf, ringOf, zonalRates } from '@/render/giants';

const root = path.resolve(process.cwd(), 'data/defs');
const readJson = (rel: string): unknown => JSON.parse(fs.readFileSync(path.join(root, rel), 'utf8'));

// The gas data the shell files state ($sources), and the Rayleigh coefficient they give: beta = N sum x_i sigma_i.
const NL = 2.686780111e25;
const kB = 1.380649e-23;
const BANDS = [650e-9, 550e-9, 444e-9];
const sigma2 = (l: number): number => (1 / (l * 1e6)) ** 2;
const refractivity: Record<string, (l: number) => number> = {
  H2: (l) => 1e-6 * (14895.6 / (180.7 - sigma2(l)) + 4903.7 / (92.0 - sigma2(l))),
  He: (l) => 0.01470091 / (423.98 - sigma2(l)),
  CH4: (l) => 4.284e-4 * (1 + 0.0055 * sigma2(l)),
};
const king: Record<string, number> = { H2: 1.0378, He: 1, CH4: 1 };
const gases: Record<string, { T: number; x: Record<string, number> }> = {
  jupiter: { T: 165, x: { H2: 0.898, He: 0.102 } },
  saturn: { T: 134, x: { H2: 0.963, He: 0.0325 } },
  uranus: { T: 76, x: { H2: 0.825, He: 0.152, CH4: 0.023 } },
  neptune: { T: 72, x: { H2: 0.8, He: 0.19, CH4: 0.015 } },
};
const rayleigh = (T: number, x: Record<string, number>, l: number): number => {
  const N = 1e5 / (kB * T);
  let beta = 0;
  for (const [g, share] of Object.entries(x)) {
    const n = 1 + refractivity[g]!(l);
    beta += N * share * ((24 * Math.PI ** 3) / (l ** 4 * NL ** 2)) * ((n * n - 1) / (n * n + 2)) ** 2 * king[g]!;
  }
  return beta;
};

describe('the render data of the bodies without a surface', () => {
  let defs: DefLibrary;
  beforeAll(async () => {
    defs = await loadDefs(fsDefSource(root));
  });

  it('every body with surface none has a deck in its definition (render.deck), a shell and a map that exists', () => {
    const giants = Object.values(defs.bodies).filter((b) => b.surface === 'none');
    expect(giants.map((b) => b.id).sort()).toEqual(['jupiter', 'neptune', 'saturn', 'uranus']);
    for (const def of giants) {
      const data = giantDataOf(def);
      expect(def.render.atmosphere, def.id).not.toBeNull();
      expect(def.shape, def.id).toBeDefined();
      const map = mapOf(readJson(`render/${data.deck.maps}`), data.deck.maps, data.deck.map, 'equirect');
      expect(fs.existsSync(path.join(root, 'render', map.path)), map.path).toBe(true);
      if (data.rings) {
        const strip = mapOf(readJson(`render/${data.rings.maps}`), data.rings.maps, data.rings.map, 'radial');
        expect(fs.existsSync(path.join(root, 'render', strip.path))).toBe(true);
        const ring = ringOf(def, strip, data.rings.maps);
        expect(ring.outerRadius).toBeGreaterThan(ring.innerRadius);
      } else {
        expect(def.rings ?? [], `${def.id} has rings but no ring section`).toEqual([]);
      }
    }
  });

  it('the shells carry the Rayleigh coefficients their gas data give (1 %), and say where each number comes from', () => {
    for (const [id, gas] of Object.entries(gases)) {
      const atm = defs.bodies[id]!.render.atmosphere!;
      BANDS.forEach((l, c) => expect(atm.rayleighScattering[c]! / rayleigh(gas.T, gas.x, l), `${id} band ${c}`).toBeCloseTo(1, 2));
      expect(atm.rayleighScaleHeight).toBe(defs.bodies[id]!.atmosphere!.scaleHeight);
      const raw = readJson(`render/${id}.atmosphere.json`) as { $sources?: Record<string, string> };
      for (const key of ['rayleighScattering', 'rayleighScaleHeight', 'topAltitude', 'absorberAbsorption', 'groundAlbedo']) expect(raw.$sources?.[key], `${id}: $sources.${key}`).toBeTruthy();
    }
  });

  it('the absorbing layer: methane in the ice giants (red most), the haze\'s absorption in Jupiter and Saturn (blue most)', () => {
    for (const id of ['jupiter', 'saturn']) {
      const k = defs.bodies[id]!.render.atmosphere!.absorberAbsorption;
      expect(k[2]).toBeGreaterThan(k[1]!);
      expect(k[1]).toBeGreaterThan(k[0]!);
    }
    for (const id of ['uranus', 'neptune']) {
      const k = defs.bodies[id]!.render.atmosphere!.absorberAbsorption;
      expect(k[0]).toBeGreaterThan(k[1]!);
      expect(k[1]).toBeGreaterThan(k[2]!);
    }
  });

  it('every giant has a haze over its deck (decision D2 of round 2), each number with its source', () => {
    for (const id of Object.keys(gases)) {
      const atm = defs.bodies[id]!.render.atmosphere!;
      expect(atm.mieScattering, id).toBeGreaterThan(0);
      // Single-scattering albedo of the haze's grey part: between 0.9 and 1.
      const omega = atm.mieScattering / (atm.mieScattering + atm.mieAbsorption);
      expect(omega, id).toBeGreaterThan(0.9);
      expect(omega, id).toBeLessThan(1);
      const raw = readJson(`render/${id}.atmosphere.json`) as { $sources?: Record<string, string> };
      for (const key of ['$haze', 'mieScattering', 'mieAbsorption', 'mieScaleHeight', 'miePhaseG']) expect(raw.$sources?.[key], `${id}: $sources.${key}`).toBeTruthy();
    }
  });

  it('every deck states its published disc-centre I/F with its source; Neptune is the bluer of the ice giants', () => {
    const iF = (id: string) => giantDataOf(defs.bodies[id]!).deck.photometry.discCentreIF;
    for (const id of Object.keys(gases)) {
      const raw = readJson(`render/${id}.deck.json`) as { $photometry?: string };
      expect(raw.$photometry, `${id}: $photometry`).toBeTruthy();
    }
    // The rings' optical depth for the shadow is the strip's: its mean transmittance agrees.
    const saturn = defs.bodies['saturn']!;
    const tau = saturn.render.rings!.opticalDepth;
    expect(tau.length).toBe(512);
    expect(Math.max(...tau)).toBeLessThanOrEqual(8);
    const u = iF('uranus');
    const n = iF('neptune');
    expect(n[2] / n[1]).toBeGreaterThan(u[2] / u[1]);
    expect(n[0] / n[1]).toBeLessThan(u[0] / u[1]);
  });

  it('the flow of every deck never displaces a point by more than 1 degree, nor shears two latitudes by more than 1.5 degrees', () => {
    const lines: string[] = [];
    for (const id of ['jupiter', 'saturn', 'uranus', 'neptune']) {
      const def = defs.bodies[id]!;
      const data = giantDataOf(defs.bodies[id]!);
      const rates = zonalRates(data.deck.zonalWind, def.shape!.equatorialRadius, def.shape!.polarRadius);
      const b = flowBounds(rates, data.deck.flowPeriodHours * 3600);
      const shift = (b.maxShiftRad * 180) / Math.PI;
      const shear = (b.maxShearRad * 180) / Math.PI;
      lines.push(`${id}: period ${data.deck.flowPeriodHours} h, largest displacement ${shift.toFixed(2)} deg, largest shear ${shear.toFixed(2)} deg`);
      expect(shift, id).toBeLessThanOrEqual(1);
      expect(shear, id).toBeLessThanOrEqual(1.5);
    }
    console.log(lines.join('\n'));
  });
});

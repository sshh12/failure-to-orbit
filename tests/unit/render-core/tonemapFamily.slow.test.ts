/**
 * ROUND picture-stability 7's FAMILY (the lead's design after looks 4, 7, 8 and 9): looks 10 to 13, the members 10a to 10d, on a
 * measurement page only. Look 3 to the bit while no inset channel is over the member's knee; above it the knee's colour,
 * all three channels by one factor, its brightest display channel on a shoulder from its value and slope at the knee
 * (the brightness), moved toward the achromatic axis along constant OKLab hue by the member's schedule w (the share of the
 * knee's saturation given up, by the stops over the knee), the hue turned 1 - hueKeep of the way toward the per-channel
 * shoulder's. On the CPU twin and the shader texts.
 */
import { describe, expect, it } from 'vitest';
import {
  agxDisplayLinear,
  DEFAULT_LOOK,
  displayLinear,
  agxFamily,
  FAMILY_10B,
  familyGrey,
  familyKnots,
  familyOf,
  familyWeight,
  HUE_SHOULDER,
  hueShoulderGrey,
  srgbEncode,
  toOklab,
  tonemapBaseWgsl,
  tonemapWgsl,
  type FamilyLook,
} from '@/render/core/post/tonemap';

type Rgb = [number, number, number];
const code = (x: number): number => 255 * srgbEncode(Math.min(Math.max(x, 0), 1));
const luma = (c: readonly number[]): number => 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
const top = (c: readonly number[]): number => Math.max(c[0]!, c[1]!, c[2]!);
const INSET: Rgb[] = [
  [0.842479062253094, 0.0784335999999992, 0.0792237451477643],
  [0.0423282422610123, 0.878468636469772, 0.0791661274605434],
  [0.0423756549057051, 0.0784336, 0.879142973793104],
];
const insetMax = (c: Rgb): number => Math.max(...INSET.map((r) => r[0] * c[0] + r[1] * c[1] + r[2] * c[2]));
/** The colour scaled so that its brightest inset channel (the curve's variable) is `k` pre-exposed. */
const atM = (c: Rgb, k: number): Rgb => {
  const m = insetMax(c);
  return [(c[0] * k) / m, (c[1] * k) / m, (c[2] * k) / m];
};
const lch = (d: Rgb): { L: number; C: number; h: number; s: number } => {
  const o = toOklab(d);
  const C = Math.hypot(o[1], o[2]);
  return { L: o[0], C, h: ((Math.atan2(o[2], o[1]) * 180) / Math.PI + 360) % 360, s: C / o[0] };
};
const hueDistance = (a: number, b: number): number => Math.abs(((a - b + 540) % 360) - 180);
/** a - b the shorter way round, degrees. */
const hueDelta = (a: number, b: number): number => ((a - b + 540) % 360) - 180;
/** The scene's colours (round 4's: the sheath, the plume, a sky) and the sunset splashdown's, fitted to round 5's pixels. */
const COLOURS: Rgb[] = [
  [1, 0, 0], [0, 1, 0], [0, 0, 1], [1.0, 0.42, 0.14], [1.0, 0.5, 0.62], [0.86, 0.82, 1.0], [1, 0.45, 0.12], [1, 0.6, 0.26],
  [0.5, 0.56, 1], [0.3, 0.5, 1.0], [1.0, 0.55, 0.25], [1.765, 0.3, 0.035], [2.056, 0.905, 0.226], [1.414, 0.806, 0.396],
];
const randomColours = (n: number, seed0: number): Rgb[] => {
  let seed = seed0;
  const random = (): number => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  return Array.from({ length: n }, () => [random(), random(), random()] as Rgb).filter((c) => Math.max(...c) > 0.02);
};
/** The game's look since round 7's flip (look 11, the member 10b). */
const MEMBERS: FamilyLook[] = [11];
const FAMILY_NAMES: Record<number, string> = { 11: '10b' };
/** 10b at hueKeep 1 (the member 10a, flown in round 7 and not taken): the law of the hue held, on the twin. */
const HUE_HELD = { ...FAMILY_10B, hueKeep: 1 };

describe('the game\'s display curve since round 7 (look 11, the family\'s member 10b): the brightest channel\'s shoulder, the saturation\'s schedule along OKLab\'s hue', () => {
  it('is the default (the lead\'s choice); the member is the lead\'s', () => {
    expect(DEFAULT_LOOK).toBe(11);
    expect(FAMILY_10B).toEqual({ knee: 0.7, power: 0.4, given: [[1, 0.06], [2, 0.25], [4, 0.55], [8, 0.85], [16, 1]], hueKeep: 0.6, fitSteps: 12 });
    expect([FAMILY_10B.knee, FAMILY_10B.power]).toEqual([HUE_SHOULDER.knee, HUE_SHOULDER.power]);
    expect(familyOf(11)).toBe(FAMILY_10B);
  });

  it('nothing under a member\'s knee moves: while no inset channel is over it every colour is look 3\'s exactly', () => {
    for (const look of MEMBERS) {
      const knee = familyOf(look).knee;
      for (const c of randomColours(3000, 4242 + look)) {
        const k = (knee * Math.random()) / insetMax(c);
        const x: Rgb = [c[0] * k, c[1] * k, c[2] * k];
        expect(displayLinear(x, look)).toEqual(displayLinear(x, 3));
      }
    }
  });

  it('the greys are look 4\'s (1 to 16 x at 233, 242, 246, 248, 250); the white card of the incident bound where it stands (0.93: 230.9)', () => {
    for (let e = -10; e <= 20; e += 0.05) {
      const x = 0.7 * 2 ** e;
      const four = displayLinear([x, x, x], 4);
      displayLinear([x, x, x], 11).forEach((v, i) => expect(Math.abs(code(v) - code(four[i]!)), `grey ${x}`).toBeLessThan(0.05));
    }
    for (let e = 0; e <= 12; e += 0.25) expect(Math.abs(familyGrey(0.7 * 2 ** e, FAMILY_10B) - hueShoulderGrey(0.7 * 2 ** e, HUE_SHOULDER))).toBeLessThan(1e-12);
    expect([1, 2, 4, 8, 16].map((x) => Math.round(code(displayLinear([x, x, x], 11)[1])))).toEqual([233, 242, 246, 248, 250]);
    expect(Math.round(10 * code(displayLinear([0.93, 0.93, 0.93], 11)[1])) / 10).toBe(230.9);
  });

  it('the schedule meets every point of the member; 0 at the knee with no slope, 1 at the last point and beyond; monotone and C1 between', () => {
    for (const look of MEMBERS) {
      const s = familyOf(look);
      for (const [m, w] of s.given) expect(Math.abs(familyWeight(m, s) - w), `${FAMILY_NAMES[look]} at ${m} x`).toBeLessThan(1e-12);
      expect(familyWeight(s.knee, s)).toBe(0);
      expect(familyWeight(s.knee * 0.5, s)).toBe(0);
      expect(familyWeight(s.knee * 2 ** 1e-4, s)).toBeLessThan(1e-6);
      const last = s.given[s.given.length - 1]![0];
      for (const m of [last, last * 1.01, last * 4, 1e6]) expect(familyWeight(m, s)).toBe(1);
      const kn = familyKnots(s);
      expect(kn.d[0]).toBe(0);
      expect(kn.d[kn.d.length - 1]).toBe(0);
      let prev = 0;
      for (let u = 0; u <= kn.u[kn.u.length - 1]! + 0.5; u += 0.002) {
        const w = familyWeight(s.knee * 2 ** u, s);
        expect(w).toBeGreaterThanOrEqual(prev - 1e-15);
        expect(w).toBeLessThanOrEqual(1);
        prev = w;
      }
      // C1 at every knot: the one-sided slopes (per stop) agree.
      const h = 1e-6;
      for (const u of kn.u) {
        const at = (x: number): number => familyWeight(s.knee * 2 ** x, s);
        expect(Math.abs((at(u + h) - at(u)) / h - (at(u) - at(u - h)) / h), `${FAMILY_NAMES[look]} at the knot ${u}`).toBeLessThan(1e-4);
      }
    }
  });

  it('saturation never rises with brightness (every member); with hueKeep 1 it is the knee colour\'s times 1 - w exactly (no gamut fit acts)', () => {
    for (const look of MEMBERS) {
      const s = familyOf(look);
      for (const c of [...COLOURS, ...randomColours(800, 21 + look)]) {
        const knee = lch(agxDisplayLinear(atM(c, s.knee), look));
        let last = Infinity;
        for (let e = 0; e <= 6; e += 0.02) {
          const m = s.knee * 2 ** e;
          const o = lch(agxDisplayLinear(atM(c, m), look));
          expect(o.s, `${FAMILY_NAMES[look]}, colour ${c.map((x) => x.toFixed(3))}, ${e.toFixed(2)} stops over`).toBeLessThanOrEqual(last + 1e-9);
          last = o.s;
          if (s.hueKeep === 1) expect(Math.abs(o.s - knee.s * (1 - familyWeight(m, s))), `${FAMILY_NAMES[look]} ${e.toFixed(2)}`).toBeLessThan(2e-6);
        }
      }
    }
  });

  it('the hue: the form with hueKeep 1 (10a) holds the knee colour\'s OKLab hue from the knee to white within 1 degree; 10b turns it 0.4 of the way toward the per-channel shoulder\'s (the form at hueKeep 0)', () => {
    for (const c of [...COLOURS, ...randomColours(2000, 5)]) {
      const h0 = lch(agxFamily(atM(c, 0.7), HUE_HELD));
      if (h0.C < 0.01) continue;
      for (let e = 0; e <= 6; e += 0.05) {
        const o = lch(agxFamily(atM(c, 0.7 * 2 ** e), HUE_HELD));
        if (o.C < 0.005) continue;
        expect(hueDistance(o.h, h0.h), `colour ${c.map((x) => x.toFixed(3))}, ${e.toFixed(2)} stops over`).toBeLessThan(1);
      }
    }
    const perChannelForm = { ...FAMILY_10B, hueKeep: 0 };
    for (const c of COLOURS) {
      for (let e = 0.25; e <= 4; e += 0.25) {
        const x = atM(c, 0.7 * 2 ** e);
        const p = lch(agxFamily(x, perChannelForm));
        const b = lch(agxDisplayLinear(x, 11));
        if (p.C < 0.02 || b.C < 0.02) continue;
        const knee = lch(agxDisplayLinear(atM(c, 0.7), 11)).h;
        expect(Math.abs(hueDelta(b.h, knee) - 0.4 * hueDelta(p.h, knee)), `colour ${c.map((v) => v.toFixed(3))}, ${e} stops over`).toBeLessThan(0.2);
      }
    }
  });

  it('monotone in brightness along every ray: the luminance and the OKLab lightness never fall, nor the brightest channel; within the display\'s gamut', () => {
    for (const look of MEMBERS) {
      const s = familyOf(look);
      // (hueKeep 0.6: the hue turning with the brightness moves the luminance by up to 2.4e-5 - 0.006 of a level - on 3,000 rays.)
      const slack = s.hueKeep === 1 ? 1e-12 : 5e-5;
      for (const c of [...COLOURS, ...randomColours(300, 11 + look)]) {
        let last: Rgb | null = null;
        for (let e = -1; e <= 7; e += 0.02) {
          const d = agxDisplayLinear(atM(c, s.knee * 2 ** e), look);
          for (const v of d) {
            expect(v).toBeGreaterThanOrEqual(0);
            expect(v).toBeLessThanOrEqual(1);
          }
          if (last) {
            expect(luma(d), `${FAMILY_NAMES[look]}, colour ${c.map((x) => x.toFixed(3))}, ${e.toFixed(2)}`).toBeGreaterThanOrEqual(luma(last) - slack);
            expect(toOklab(d)[0]).toBeGreaterThanOrEqual(toOklab(last)[0] - slack);
            expect(top(d)).toBeGreaterThanOrEqual(top(last) - 1e-12);
          }
          last = d;
        }
      }
    }
  });

  it('C1 at the knee: continuous for every colour; every grey; the brightest display channel of every colour; over the knee the luminance is the knee colour scaled (10a, 10b: the scene\'s colours AgX shows scaled there keep their luminance\'s slope)', () => {
    for (const look of MEMBERS) {
      const s = familyOf(look);
      const g = (x: number): number => displayLinear([x, x, x], look)[1];
      const hg = 1e-6;
      expect(Math.abs((g(s.knee + hg) - g(s.knee)) / hg - (g(s.knee) - g(s.knee - hg)) / hg)).toBeLessThan(1e-3);
      for (const c of [...COLOURS, ...randomColours(1500, 31 + look)]) {
        const at = (k: number): Rgb => agxDisplayLinear(atM(c, k), look);
        const k0 = at(s.knee);
        // No step: just over the knee the colour is look 3's at the knee (to the published OKLab constants' round trip, 1e-7).
        at(s.knee * (1 + 1e-12)).forEach((v, i) => expect(Math.abs(v - k0[i]!)).toBeLessThan(1e-6));
        // (A colour whose brightest channel stands within 2 % of white at the knee has no room: its shoulder bends within the step.)
        if (top(k0) > 0.98) continue;
        const h = 1e-6;
        const below = (top(k0) - top(at(s.knee - h))) / h;
        const above = (top(at(s.knee + h)) - top(k0)) / h;
        expect(Math.abs(above - below), `${FAMILY_NAMES[look]} brightest channel, colour ${c.map((x) => x.toFixed(3))}`).toBeLessThan(2e-3 + 2e-3 * below);
        // Over the knee the luminance starts as the knee's colour scaled by the brightest channel: its slope there is the
        // colour's luminance times the brightest channel's slope over its value, whatever look 3 does under the knee. (Both
        // points over the knee, 1e-4 apart: the OKLab round trip's offset of 1e-7 from look 3 at the knee does not enter.)
        const h2 = 1e-4;
        const a1 = at(s.knee + h2);
        const a2 = at(s.knee + 2 * h2);
        const yAbove = (luma(a2) - luma(a1)) / h2;
        const scaled = (luma(a1) * (top(a2) - top(a1))) / h2 / top(a1);
        // (With hueKeep 0.6 the hue begins to turn at the knee - the per-channel shoulder's hue moves from there - and the
        // luminance with it: by up to 3.3 % of its slope, 10d's plume afterburn.)
        const within = s.hueKeep === 1 ? 1e-3 : 5e-2;
        expect(Math.abs(yAbove - scaled), `${FAMILY_NAMES[look]} luminance, colour ${c.map((x) => x.toFixed(3))}`).toBeLessThan(within + within * yAbove);
      }
      // 10a and 10b (knee 0.7, on look 2's line): the scene's colours that AgX shows scaled at the knee (every inset channel on
      // the line, over mid-grey) keep their luminance's slope through it - the sunset cloud, the plasma's pink and violet, a
      // sky blue. (Not 10c and 10d: at 0.8 look 2's own shoulder, from 0.758, already squeezes the brightest inset channel
      // under the knee, so look 3 gives up saturation there and the luminance's slope steps to the scaled colour's: the
      // cloud's by 0.83, a sky blue's by 0.81. Nor a colour that AgX clips or desaturates at the knee - the handoff's numbers.)
      if (s.knee !== 0.7) continue;
      for (const c of [[1.414, 0.806, 0.396], [1.0, 0.5, 0.62], [0.86, 0.82, 1.0], [0.3, 0.5, 1.0]] as Rgb[]) {
        const y = (k: number): number => luma(agxDisplayLinear(atM(c, k), look));
        const h = 1e-4;
        const below = (y(s.knee) - y(s.knee - h)) / h;
        const above = (y(s.knee + 2 * h) - y(s.knee + h)) / h;
        expect(Math.abs(above - below) / below, `${FAMILY_NAMES[look]}, colour ${c}`).toBeLessThan(0.01);
      }
    }
  });

  it('the shader: look 3\'s text with the family\'s helpers before agx() and its block over the knee only; the schedule\'s knots and hueKeep in it; both shaders carry it', () => {
    const three = tonemapWgsl(3);
    for (const look of MEMBERS) {
      const s = familyOf(look);
      const text = tonemapWgsl(look);
      const start = text.indexOf(`  if (camM > ${s.knee.toFixed(9)}) {`);
      expect(start).toBeGreaterThan(0);
      const end = text.indexOf('\n  }\n', start) + '\n  }\n'.length;
      expect(text.slice(start, end)).toContain('return familyForm(lin, camM);');
      const from = text.indexOf('/// AgX\'s punchy look and outset');
      const to = text.indexOf('/// AgX (Troy Sobotka');
      expect(from).toBeGreaterThan(0);
      expect(text.slice(0, from) + text.slice(to, start) + text.slice(end)).toBe(three);
      const helpers = text.slice(from, to);
      const kn = familyKnots(s);
      for (let k = 1; k < kn.u.length; k++) expect(helpers).toContain(`if (u < ${kn.u[k]!.toFixed(9)}) { return familyHermite(u, ${kn.u[k - 1]!.toFixed(9)},`);
      expect(helpers).toContain(`b = 1.0 - r * pow(1.0 + (m - ${s.knee.toFixed(9)}) * slope / (${s.power.toFixed(9)} * r), ${(-s.power).toFixed(9)});`);
      if (s.hueKeep < 1) expect(helpers).toContain('h += dh * 0.400000000;');
      else expect(helpers).not.toContain('h += dh');
      const curve = (t: string): string => t.slice(t.indexOf('fn agxTail('), t.indexOf('fn displayTransform'));
      expect(curve(tonemapBaseWgsl(look))).toBe(curve(text));
    }
    // The game's look's text does not change with the family beside it.
    expect(tonemapWgsl(4)).not.toContain('familyForm');
  });
});

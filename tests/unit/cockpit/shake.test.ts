/**
 * The cabin's shake as the display can show it (src/render/cockpit/shake.ts): band-limited
 * under the frame rate's Nyquist rate, its frame-to-frame turn bounded in pixels, and the shake as it was where
 * the frame rate shows all of it.
 */
import { describe, expect, it } from 'vitest';
import { loadCockpitLayout } from '@/render/cockpit/layout';
import { shakeAxis, shakeGain, shakePlan, type ShakeDisplay } from '@/render/cockpit/shake';
import { testDefs } from './helpers';

const kestrel = async (): Promise<{ fs: number[]; d: ShakeDisplay; max: number }> => {
  const v = loadCockpitLayout(await testDefs(), 'kestrel').layout.experience.vibration;
  return { fs: v.frequencies, d: v.display, max: v.maxAmplitude };
};

/** Pixels per metre at the reference distance for a frame `height` px tall at a vertical field of view. */
const pxPerMetre = (height: number, fovDeg: number, d: ShakeDisplay): number => height / (2 * Math.tan((fovDeg * Math.PI) / 360)) / d.referenceDistance;

describe("the cabin's shake at the frame rate (cockpit-23)", () => {
  it("passes the Kestrel's 7.3 and 11.9 Hz whole at 60 Hz and shows nothing of the 17.6 Hz strobe; all three at 120 Hz", async () => {
    const { fs, d } = await kestrel();
    expect(fs).toEqual([7.3, 11.9, 17.6]);
    expect(fs.map((f) => shakeGain(f, 60, d))).toEqual([1, 1, 0]);
    expect(fs.map((f) => shakeGain(f, 120, d))).toEqual([1, 1, 1]);
    // No component above stopShare of the Nyquist rate at any frame rate; the gain falls with the frequency.
    for (const fps of [24, 30, 45, 60, 75, 90, 144]) {
      for (let f = 0.5; f < fps; f += 0.5) {
        const g = shakeGain(f, fps, d);
        if (f >= (d.stopShare * fps) / 2) expect(g).toBe(0);
        expect(g).toBeLessThanOrEqual(shakeGain(f - 0.5, fps, d));
      }
    }
  });

  it('is the shake as it was (equal weights over the root of the count) where every component passes and the turn is within the bound', async () => {
    const { fs, d } = await kestrel();
    const amp = 0.0002;
    const plan = shakePlan(fs, amp, 120, pxPerMetre(1440, 70, d), d);
    expect(plan.scale).toBe(1);
    const w = 1 / Math.sqrt(fs.length);
    for (let i = 0; i < 200; i++) {
      const t = i * 0.0123;
      for (const seed of [1, 2, 3]) {
        const before = fs.reduce((s, f, k) => s + Math.sin(2 * Math.PI * f * t + seed * (k + 1) * 2.399) * w, 0) * amp;
        expect(shakeAxis(fs, plan, amp, t, seed)).toBeCloseTo(before, 12);
      }
    }
  });

  it('keeps its strength in what remains: the weights of the components shown have the unit sum of squares', async () => {
    const { fs, d } = await kestrel();
    for (const fps of [30, 60, 120]) {
      const plan = shakePlan(fs, 0.001, fps, 1, d);
      expect(plan.weights.reduce((s, w) => s + w * w, 0)).toBeCloseTo(1, 12);
    }
  });

  it('turns by at most maxTurnPixels from frame to frame at the reference distance, sampled at the frame rate, up to the largest amplitude', async () => {
    const { fs, d, max } = await kestrel();
    for (const [h, fov] of [[1440, 70], [2160, 60], [1080, 70], [720, 90]] as const) {
      const ppm = pxPerMetre(h, fov, d);
      for (const fps of [30, 60, 120]) {
        for (const amp of [0.0001, 0.0005, 0.001, max]) {
          const plan = shakePlan(fs, amp, fps, ppm, d);
          expect(plan.turnPixels).toBeLessThanOrEqual(d.maxTurnPixels + 1e-9);
          let worst = 0;
          for (const seed of [1, 2, 3]) {
            const x = Array.from({ length: fps * 20 }, (_, i) => shakeAxis(fs, plan, amp, i / fps, seed));
            for (let i = 1; i < x.length - 1; i++) worst = Math.max(worst, Math.abs(x[i + 1]! - 2 * x[i]! + x[i - 1]!) * ppm);
          }
          expect(worst, `${h} px, fov ${fov}, ${fps} Hz, ${amp * 1000} mm`).toBeLessThanOrEqual(d.maxTurnPixels + 1e-9);
        }
      }
    }
  });
});

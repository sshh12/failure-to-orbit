/**
 * B26 OF THE TRAILER EFFORT: THE DAWN DIVE
 * WENT NEAR-BLACK FOR 1.4 s. `?menu=1&menuscenario=trailer-menu-dawn` (the sun 3.7 degrees over Ka Lae), Play,
 * Launch: by day the dive holds the pad's sunlit prior until the meter reads within `dayFollowEv` (3 EV) of it, and
 * the prior was 14 + sin(elevation) - 14.06 at 3.7 degrees - where the sunlit ground at sunrise meters 10 to 11.
 * The meter never came within three stops, so the dive stayed exposed for 14, three to four stops too dark, down
 * to its hold. The prior is now sunny 16 of the light on level ground (src/camera/menuRigs.ts `padSunlitEv`).
 */
import { describe, expect, it } from 'vitest';
import { MENU_EXPOSURE, padSunlitEv, TRANSIT_DARK_PACE, transitExposure, transitPace } from '@/camera/menuRigs';

/** The prior as it was before the cure (src/app/menu.ts `sunEvAt` until this commit). */
const priorBefore = (elevationDeg: number): number => {
  const sun = Math.sin((elevationDeg * Math.PI) / 180);
  return sun > 0.05 ? 14 + Math.min(1, sun) : 5;
};
/** What the sunlit ground at Ka Lae meters at sunrise in the take (op2-menu-dive): about 10 to 11. */
const DAWN_GROUND_EV = [10, 10.5, 11];
const SUN_DEG = 3.7;

describe('the dawn dive (B26): the pad prior by the sun\'s elevation', () => {
  it('is sunny 16 of the light on level ground: 15 overhead, 14 at 30 degrees, 11.05 at 3.7, the flood-lit prior under 2.9', () => {
    expect(padSunlitEv(90)).toBeCloseTo(15, 9);
    expect(padSunlitEv(30)).toBeCloseTo(14, 9);
    expect(padSunlitEv(SUN_DEG)).toBeCloseTo(15 + Math.log2(Math.sin((SUN_DEG * Math.PI) / 180)), 9);
    expect(padSunlitEv(SUN_DEG)).toBeCloseTo(11.05, 2);
    expect(padSunlitEv(2)).toBe(5);
    expect(padSunlitEv(-10)).toBe(5);
    // It never rises as the sun sinks.
    for (let e = 3; e < 90; e += 1) expect(padSunlitEv(e + 1)).toBeGreaterThanOrEqual(padSunlitEv(e));
  });

  it('at a sun of 3.7 degrees the dive follows the meter as soon as it reads the sunlit ground: no stretch held three stops dark', () => {
    const dive = { startEv: MENU_EXPOSURE.earthEv, padEv: padSunlitEv(SUN_DEG), startAltitude: 800_000 };
    for (const metered of DAWN_GROUND_EV) {
      for (const altitude of [200_000, 30_000, 8_000]) expect(transitExposure(dive, altitude, false, metered).targetEv100, `${altitude} m, the ground metering ${metered}`).toBe(metered);
      // And the dive is no longer hurried while the sunlit ground is in the frame.
      expect(transitPace(dive, false, false, metered)).toBe(1);
    }
    // Over the night side under the first seconds it still takes on the prior, as before.
    expect(transitExposure(dive, 700_000, false, -2.6).targetEv100).toBeCloseTo(11.05, 2);
    expect(transitPace(dive, false, false, -2.6)).toBe(TRANSIT_DARK_PACE);
  });

  it('red before the cure: with the old prior (14.06) the same dive held 14.06 over the sunlit dawn ground, 3 to 4 stops under it', () => {
    const dive = { startEv: MENU_EXPOSURE.earthEv, padEv: priorBefore(SUN_DEG), startAltitude: 800_000 };
    expect(dive.padEv).toBeCloseTo(14.06, 2);
    for (const metered of DAWN_GROUND_EV) {
      expect(transitExposure(dive, 30_000, false, metered).targetEv100).toBe(dive.padEv);
      expect(dive.padEv - metered).toBeGreaterThanOrEqual(3);
    }
  });

  it('with the sun at 9.4 and 14 degrees (the takes without a dip) the dive follows the meter at least as early as it did', () => {
    for (const e of [9.4, 14]) expect(padSunlitEv(e)).toBeLessThanOrEqual(priorBefore(e));
  });
});

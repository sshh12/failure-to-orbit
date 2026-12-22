/**
 * `Readouts.docking` AT ITS EDGES (review 1 of contact-docking, finding 7): the pure read (`dockingReadout`,
 * src/sim/view/docking.ts) over a ferry and a station placed by the scene function.
 *  - BEHIND THE TARGET'S FACE (the own face on the port's axis, behind it, attitude as for a dock): by more than the
 *    pair's capture range the island judges no capture, and EVERY LAMP READS OUT (the review found all six green 6 m
 *    inside the station). Within the range on either side of the face the lamps are the envelope's, as the island
 *    judges the capture there (`atTheFaces`: the type C pair's range is 0.1 m, so 5 cm behind the face is judged).
 *  - TURNED EXACTLY AWAY (tail first, 180 degrees): the misalignment reads 180 degrees about the target port's roll
 *    reference, not [0, 0] beside a red lamp; at 179 degrees it reads 179.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { v3 } from '@/core/math/vec3';
import { dockingReadout } from '@/sim/view/docking';
import type { ViewVessel } from '@/sim/view/snapshot';
import type { Vessel } from '@/sim/vessel';
import { partKeyOf } from '@/sim/vessel/ids';
import { loadLibrary, setup, type Setup } from '../sim-island/helpers';
import { arm, meet, type Meeting } from './dockScenes';
import { craft, FERRY, lowOrbit, STATION } from './scenes';

let s: Setup;
beforeAll(async () => {
  s = setup(await loadLibrary());
});

const view = (v: Vessel): ViewVessel => ({ vessel: v, pilot: null, bodyId: 'earth', r: v.r, v: v.v, frame: null, tier: 'full', mode: 'integrated', orbit: null, revision: 0, env: null, previous: null, reducedTick: 0, heldOffset: null }) as unknown as ViewVessel;

function read(m: Partial<Meeting>): NonNullable<ReturnType<typeof dockingReadout>> {
  const orbit = lowOrbit(s.defs, 'earth', 400e3);
  const station = craft(s.defs, STATION, 'station', orbit, v3.zero());
  const ferry = craft(s.defs, FERRY, 'visitor', orbit, { x: 0, y: 0, z: 40 });
  const pa = arm(station, 'sc-c-port-1');
  const pb = arm(ferry, 'sc-port');
  meet(station, pa, ferry, pb, { gap: 2, lateral: 0, angleDeg: 0, rollDeg: 0, closing: 0.1, lateralSpeed: 0, rateDegPerS: 0, ...m });
  ferry.helm = { ...ferry.helm, controlPart: pb.part };
  const d = dockingReadout(view(ferry), view(station), { vesselId: 'station', portId: partKeyOf(station, pa.part) });
  expect(d).not.toBeNull();
  return d!;
}
const lamps = (d: ReturnType<typeof read>): boolean[] => Object.values(d.within);

describe('the docking instrument at its edges', () => {
  it('in front of the face, inside the envelope: every lamp in (the control)', () => {
    const d = read({ gap: 0.05 });
    expect(d.axial).toBeCloseTo(0.05, 6);
    expect(lamps(d)).toEqual([true, true, true, true, true, true]);
  });

  it('BEHIND THE FACE by more than the capture range (6 m, inside the station; and 0.15 m): every lamp out, the axial distance negative as it is', () => {
    for (const gap of [-6, -0.15]) {
      const d = read({ gap });
      expect(d.axial).toBeCloseTo(gap, 6);
      expect(lamps(d), `${gap} m`).toEqual([false, false, false, false, false, false]);
    }
  });

  it('within the capture range behind the face (5 cm): the lamps are the envelope\'s, as the island judges a capture there', () => {
    const d = read({ gap: -0.05 });
    expect(d.axial).toBeCloseTo(-0.05, 6);
    expect(lamps(d)).toEqual([true, true, true, true, true, true]);
  });

  it('TURNED EXACTLY AWAY (tail first): the misalignment reads 180 degrees, not zero; at 179 degrees, 179; the angle lamp out in both', () => {
    for (const angleDeg of [180, 179]) {
      const d = read({ angleDeg });
      expect(Math.hypot(d.angleDeg[0], d.angleDeg[1]), `${angleDeg} degrees`).toBeCloseTo(angleDeg, 6);
      expect(d.within.angle).toBe(false);
    }
    // Aligned, the needle reads zero.
    expect(read({}).angleDeg.map((x) => Math.abs(x))).toEqual([0, 0]);
  });
});

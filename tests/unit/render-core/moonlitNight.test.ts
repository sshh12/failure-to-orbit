/** A night with a moon: how the exposure takes it, on the ground and from orbit. */
import { describe, expect, it } from 'vitest';
import { EV_DARK_FLOOR, HISTOGRAM_BINS, exposureFromEv100, meterExposure } from '@/render/core/post/exposure';
import { frameShine, shineOnAir } from '@/render/core/frame/math';
import type { SimSnapshot } from '@/core/contracts/sim';
import type { CameraState } from '@/core/contracts/render';
import { quat } from '@/core/math/quat';
import { v3, type Vec3 } from '@/core/math/vec3';
import { library } from '../../net/client/harness/world';

const RAD = Math.PI / 180;
const none = new Array<number>(HISTOGRAM_BINS).fill(0);
const night = (shine?: { illuminance: number; share: number }): number =>
  meterExposure({ histogram: none, histogramNear: none, sampleCount: 1e5, sunIlluminance: 0, sunVisibility: 0, litObjectInView: false, kind: 'external', exposureCompensation: 0, minEv100: null, skyInAir: 1, ...(shine ? { shine } : {}) }).targetEv100;

/** The Earth with its Moon and Sun: the Moon at `moonUp` degrees over a point on the night side, `phase` degrees from full. */
async function sky(moonUp: number, phase = 0) {
  const defs = await library();
  const R = defs.bodies.earth!.radius;
  const toMoon = { x: Math.sin(moonUp * RAD), y: Math.cos(moonUp * RAD), z: 0 };
  const sunFar = 1.496e11;
  const sunDir = v3.normalize(v3.add(v3.scale(toMoon, -Math.cos(phase * RAD)), { x: 0, y: 0, z: Math.sin(phase * RAD) }));
  const moonAt = v3.scale(toMoon, 3.844e8);
  const body = (id: string, rRoot: Vec3) => ({ id, rRoot, vRoot: v3.zero(), qFixedToRoot: quat.identity(), sunDir, sunDistance: sunFar });
  const snapshot = { starId: 'sun', frame: { origin: { bodyId: 'earth' }, epoch: 0 }, bodies: [body('sun', v3.scale(sunDir, sunFar)), body('earth', v3.zero()), body('moon', moonAt)], vessels: [] } as unknown as SimSnapshot;
  const ids = ['earth', 'moon'];
  /** What the exposure is told of the Moon, so many metres over the point, by a camera turned `turn` degrees down from straight up, towards the Moon's side. */
  const at = (altitude: number, turn = 90) => {
    const camera = { positionRoot: { x: R + altitude, y: 0, z: 0 }, fovY: 50 * RAD, qViewToRoot: quat.fromAxisAngle({ x: 0, y: 1, z: 0 }, (turn - 90) * RAD) } as unknown as CameraState;
    return shineOnAir(frameShine(ids, snapshot, defs, camera.positionRoot), ids, snapshot, defs, camera, 16 / 9) ?? undefined;
  };
  /** What lights the Earth beside its star in a picture from so many metres over a place that has the Sun so many degrees up. */
  const second = (altitude: number, sunUp: number) => {
    const across = v3.normalize(v3.reject(toMoon, sunDir));
    return frameShine(ids, snapshot, defs, v3.scale(v3.add(v3.scale(sunDir, Math.sin(sunUp * RAD)), v3.scale(across, Math.cos(sunUp * RAD))), R + altitude))[0]!.map((l) => l.bodyId);
  };
  return { at, second };
}

describe('a moonlit night', () => {
  it('a moonlit sky is a dark sky, not a grey sheet: with nothing else in the picture the full Moon stops it down by two stops', async () => {
    const ev = night((await sky(43)).at(2));
    expect(ev).toBeGreaterThan(EV_DARK_FLOOR + 1.7);
    expect(ev).toBeLessThan(EV_DARK_FLOOR + 2.5);
    // (The zenith of such a night has 0.0043 cd/m^2.)
    expect(0.0043 * exposureFromEv100(ev)).toBeLessThan(0.08);
  });

  it('on the way up the stars come out as the air over the camera thins, long before its top', async () => {
    const { at } = await sky(43);
    let before = night(at(0, 0));
    for (let km = 0.5; km <= 100; km += 0.5) {
      const ev = night(at(km * 1e3, 0));
      expect(ev, `${km} km`).toBeLessThanOrEqual(before + 1e-9);
      expect(before - ev, `${km} km`).toBeLessThan(0.25);
      before = ev;
      if (km >= 30) expect(ev, `${km} km`).toBeLessThan(EV_DARK_FLOOR + 0.1);
    }
  });

  it('by day costs nothing: no picture that has nothing but day in it asks for the light of a moon, and every other does', async () => {
    const { second } = await sky(90, 90);
    for (const [altitude, sunUp, asks] of [[2, 60, false], [2, 15, false], [12e3, 30, false], [2, 5, true], [2, -20, true], [400e3, 40, false], [400e3, 20, true], [3e7, 90, true]] as const) {
      expect(second(altitude, sunUp), `${altitude} m, the Sun at ${sunUp} degrees`).toEqual(asks ? ['moon'] : []);
    }
  });

  it('without a moon, and with a thin one, the night is as dark as it was', async () => {
    expect(night()).toBe(EV_DARK_FLOOR);
    expect(night((await sky(43, 140)).at(2))).toBeCloseTo(EV_DARK_FLOOR, 9);
  });

  it('as the Moon rises the picture stops down without a step', async () => {
    let before = night();
    for (let up = -2; up <= 20; up += 0.1) {
      const ev = night((await sky(up)).at(2));
      expect(ev).toBeGreaterThanOrEqual(before - 1e-9);
      expect(ev - before, `${up.toFixed(1)} degrees`).toBeLessThan(0.45);
      before = ev;
    }
    expect(before).toBeGreaterThan(EV_DARK_FLOOR + 1.5);
  });

  it('from orbit the night side under a full Moon is as dark as from the ground, and the stars beside it as bright as ever, with no step between', async () => {
    const { at } = await sky(43);
    // The camera turns from straight up to straight down.
    const evs = Array.from({ length: 181 }, (_, turn) => night(at(4e5, turn)));
    for (let turn = 0; turn <= 60; turn++) expect(evs[turn], `${turn}`).toBeCloseTo(EV_DARK_FLOOR, 6);
    for (let turn = 150; turn <= 180; turn++) expect(evs[turn], `${turn}`).toBeGreaterThan(EV_DARK_FLOOR + 1.7);
    for (let turn = 1; turn <= 180; turn++) expect(Math.abs(evs[turn]! - evs[turn - 1]!), `${turn}`).toBeLessThan(0.15);
  });

  it('from orbit a Moon that has set for the ground below darkens no picture of it, though the camera still sees it', async () => {
    // (The horizon of 400 km lies 20 degrees under the camera's level.)
    let before = night((await sky(20)).at(4e5, 180));
    expect(before).toBeGreaterThan(EV_DARK_FLOOR + 1.5);
    for (let up = 20; up >= -19; up -= 0.5) {
      const ev = night((await sky(up)).at(4e5, 180));
      expect(Math.abs(ev - before), `${up}`).toBeLessThan(0.25);
      if (up < -15) expect(ev, `${up}`).toBeCloseTo(EV_DARK_FLOOR, 6);
      before = ev;
    }
    expect((await sky(-15)).at(4e5, 180)!.illuminance).toBeGreaterThan(0.2);
  });
});

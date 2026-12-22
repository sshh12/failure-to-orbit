/**
 * The footage flags (src/app/settings.ts, src/app/cinema.ts) and the rigs' footage setters (chaseRig/mapRig
 * `setCinema`): absent, nothing changes; present, the lens, the limits, the iris and the ground camera are the asked
 * ones and can be changed during a take and returned to the game's own. Presentation only: no session is made here.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { CameraInput } from '@/core/contracts/render';
import type { DefLibrary } from '@/core/contracts/defs';
import type { SimSnapshot } from '@/core/contracts/sim';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { createFakeSim } from '@/core/fakes/fakeSim';
import { DEG } from '@/core/math/scalar';
import { v3 } from '@/core/math/vec3';
import { chaseDistanceLimits, createChaseRig, createMapRig, MAP_MAX_DISTANCE, vesselComRoot, viewForward, type ChaseCinema, type MapCinema } from '@/camera';
import { createCinema } from '@/app/cinema';
import { readSettings } from '@/app/settings';
import { labVehicleParts, tagLabVehicle, withLabVehicle } from '../../../tests/support/labVehicle';

let defs: DefLibrary;
beforeAll(async () => {
  defs = withLabVehicle(await loadDefs(fsDefSource()));
});

const IDLE: CameraInput = { yaw: 0, pitch: 0, zoom: 1 };
const DT = 1 / 60;
const snapOf = (scene: 'lowOrbit' | 'lunarOrbit'): SimSnapshot => tagLabVehicle(createFakeSim(defs, { scene, parts: labVehicleParts(defs), renderRoot: 'rootBody' }).snapshot());
const q = (s: string): URLSearchParams => new URLSearchParams(s);

describe('footage flags in the page settings', () => {
  it('are absent by default', () => {
    const s = readSettings(q('?scenario=qa-leo&pilot=1'));
    expect([s.pilotWarp, s.mapMax, s.mapFlare, s.chaseMax, s.fovDeg]).toEqual([true, null, null, null, null]);
  });
  it('are read from the query', () => {
    const s = readSettings(q('?scenario=qa-leo&pilotwarp=0&mapmax=1e13&mapflare=1&chasemax=25000&fov=30'));
    expect([s.pilotWarp, s.mapMax, s.mapFlare, s.chaseMax, s.fovDeg]).toEqual([false, 1e13, true, 25000, 30]);
    expect(readSettings(q('?mapflare=0')).mapFlare).toBe(false);
  });
  it('ignore values that are not positive numbers', () => {
    const s = readSettings(q('?pilotwarp=1&mapmax=abc&chasemax=-5&fov=400'));
    expect([s.pilotWarp, s.mapMax, s.chaseMax, s.fovDeg]).toEqual([true, null, null, null]);
    expect(readSettings(q('?fov=')).fovDeg).toBeNull();
  });
});

describe('cinema (src/app/cinema.ts)', () => {
  const fakes = (): { chase: ChaseCinema[]; map: MapCinema[]; targets: Parameters<typeof createCinema>[1] } => {
    const chase: ChaseCinema[] = [];
    const map: MapCinema[] = [];
    return { chase, map, targets: { chase: { setCinema: (c) => chase.push(c) }, map: { setCinema: (c) => map.push(c) }, sky: { parts: { flare: true } } } };
  };
  const none = readSettings(q(''));

  it('touches nothing without a flag or a call', () => {
    const f = fakes();
    const c = createCinema(none, f.targets);
    // (A lab's switch is left as it is: the sky's own value stands.)
    f.targets.sky.parts.flare = false;
    c.beforeRender({ kind: 'map' });
    c.beforeRender({ kind: 'external' });
    expect(f.chase).toEqual([]);
    expect(f.map).toEqual([]);
    expect(f.targets.sky.parts.flare).toBe(false);
    expect(f.targets.sky.parts.flareGain).toBeUndefined();
    expect(c.state()).toEqual({ fov: null, chaseMax: null, mapMax: null, flare: true, mapFlare: true, minEv: null, ev: null, flareGain: 1 });
  });

  it('applies the flags at the start; a map reach of its own takes the flare out of the map view only', () => {
    const f = fakes();
    const c = createCinema(readSettings(q('?mapmax=1e13&fov=30&chasemax=20000')), f.targets);
    // (No exposure is asked for: the rigs are told the game's own, null.)
    expect(f.chase.at(-1)).toEqual({ fovY: 30 * DEG, maxDistance: 20000, minEv100: null, exposureCompensation: null });
    expect(f.map.at(-1)).toEqual({ fovY: 30 * DEG, maxDistance: 1e13, minEv100: null, exposureCompensation: null });
    c.beforeRender({ kind: 'map' });
    expect(f.targets.sky.parts.flare).toBe(false);
    c.beforeRender({ kind: 'external' });
    expect(f.targets.sky.parts.flare).toBe(true);
    expect(c.set({ mapFlare: true }).mapFlare).toBe(true);
    c.beforeRender({ kind: 'map' });
    expect(f.targets.sky.parts.flare).toBe(true);
  });

  it('changes the lens and the limits during a take and returns them to the game with null', () => {
    const f = fakes();
    const c = createCinema(none, f.targets);
    expect(c.set({ fov: 12 })).toMatchObject({ fov: 12 });
    expect(f.chase.at(-1)!.fovY).toBeCloseTo(12 * DEG, 12);
    expect(f.map.at(-1)!.fovY).toBeCloseTo(12 * DEG, 12);
    expect(c.set({ fov: 500 }).fov).toBe(170);
    expect(c.set({ fov: Number.NaN }).fov).toBe(170);
    expect(c.set({ mapMax: 5e12, chaseMax: 9000 })).toMatchObject({ mapMax: 5e12, chaseMax: 9000, mapFlare: false, flare: true });
    // A reach inside the map's nearest distance is not a reach.
    expect(c.set({ mapMax: 10 }).mapMax).toBe(5e12);
    expect(c.set({ flare: false })).toMatchObject({ flare: false, mapFlare: false });
    c.beforeRender({ kind: 'external' });
    expect(f.targets.sky.parts.flare).toBe(false);
    expect(c.set({ fov: null, chaseMax: null, mapMax: null, flare: null })).toEqual({ fov: null, chaseMax: null, mapMax: null, flare: true, mapFlare: true, minEv: null, ev: null, flareGain: 1 });
    expect(f.chase.at(-1)).toEqual({ fovY: null, maxDistance: null, minEv100: null, exposureCompensation: null });
    expect(f.map.at(-1)).toEqual({ fovY: null, maxDistance: null, minEv100: null, exposureCompensation: null });
    c.beforeRender({ kind: 'map' });
    expect(f.targets.sky.parts.flare).toBe(true);
  });

  it('an iris and a flare gain for a take, and back to the game with null (the gain is kept for the sky, which reads it once its side lands)', () => {
    const f = fakes();
    const c = createCinema(none, f.targets);
    expect(c.set({ minEv: 13.5, ev: -0.7, flareGain: 0.15 })).toMatchObject({ minEv: 13.5, ev: -0.7, flareGain: 0.15 });
    expect(f.chase.at(-1)).toMatchObject({ minEv100: 13.5, exposureCompensation: -0.7 });
    expect(f.map.at(-1)).toMatchObject({ minEv100: 13.5, exposureCompensation: -0.7 });
    expect(f.targets.sky.parts.flareGain).toBe(0.15);
    // A gain below zero is none; one that is not a number is the game's.
    expect(c.set({ flareGain: -2 }).flareGain).toBe(0);
    expect(c.set({ flareGain: Number.NaN }).flareGain).toBe(1);
    expect(c.set({ minEv: null, ev: null, flareGain: null })).toMatchObject({ minEv: null, ev: null, flareGain: 1 });
    expect(f.targets.sky.parts.flareGain).toBeUndefined();
    expect(f.chase.at(-1)).toMatchObject({ minEv100: null, exposureCompensation: null });
  });
});

describe('the rigs under a footage take', () => {
  it('map: reaches the asked distance in float64, with the asked field of view, and eases back inside the game limit', () => {
    const s = snapOf('lowOrbit');
    const earth = s.bodies.find((b) => b.id === 'earth')!;
    const R = defs.bodies['earth']!.radius;
    const rig = createMapRig({ defs });
    rig.activate(null, s);
    rig.setOrbit(0.3, 1.2, 1e13);
    let c = rig.update(s, IDLE, DT);
    expect(rig.distance / MAP_MAX_DISTANCE).toBeCloseTo(1, 9);
    expect(c.fovY).toBeCloseTo(50 * DEG, 12);
    rig.setCinema({ maxDistance: 1e13, fovY: 20 * DEG });
    rig.setOrbit(0.3, 1.2, 1e13);
    c = rig.update(s, IDLE, DT);
    expect(Math.abs(v3.dist(c.positionRoot, earth.rRoot) - (R + 1e13))).toBeLessThan(0.1);
    expect(c.fovY).toBeCloseTo(20 * DEG, 12);
    // Back to the game's own: the lens at once, the distance eased (no cut) to 2e9 m.
    rig.setCinema({ maxDistance: null, fovY: null });
    c = rig.update(s, IDLE, DT);
    expect(c.fovY).toBeCloseTo(50 * DEG, 12);
    expect(rig.distance).toBeGreaterThan(MAP_MAX_DISTANCE);
    for (let i = 0; i < 600; i++) rig.update(s, IDLE, DT);
    expect(rig.distance / MAP_MAX_DISTANCE).toBeCloseTo(1, 6);
  });

  it('chase: goes out to the asked distance with the asked field of view; without it the craft limits hold', () => {
    const s = snapOf('lowOrbit');
    const v = s.vessels.find((x) => x.id === s.activeVesselId)!;
    const craftMax = chaseDistanceLimits(defs, v).max;
    const rig = createChaseRig({ defs });
    rig.activate(null, s);
    rig.setOrbit(0.5, 0.2, 10 * craftMax);
    let c = rig.update(s, IDLE, DT);
    expect(rig.distance).toBeCloseTo(craftMax, 6);
    expect(c.fovY).toBeCloseTo(55 * DEG, 12);
    rig.setCinema({ maxDistance: 10 * craftMax, fovY: 8 * DEG });
    rig.setOrbit(0.5, 0.2, 10 * craftMax);
    c = rig.update(s, IDLE, DT);
    expect(rig.distance).toBeCloseTo(10 * craftMax, 6);
    expect(v3.dist(c.positionRoot, vesselComRoot(v))).toBeCloseTo(10 * craftMax, 3);
    expect(c.fovY).toBeCloseTo(8 * DEG, 12);
    // The limit lowered again: the camera travels inside it, it does not cut.
    rig.setCinema({ maxDistance: null, fovY: null });
    c = rig.update(s, IDLE, DT);
    expect(rig.distance).toBeGreaterThan(craftMax);
    expect(c.fovY).toBeCloseTo(55 * DEG, 12);
    for (let i = 0; i < 600; i++) rig.update(s, IDLE, DT);
    expect(rig.distance).toBeCloseTo(craftMax, 3);
  });

  it('chase: a lens change does not move a placed camera; the default framing follows the lens', () => {
    const s = snapOf('lowOrbit');
    const placed = createChaseRig({ defs });
    placed.activate(null, s);
    placed.setOrbit(0.5, 0.2, 2000);
    const a = placed.update(s, IDLE, DT);
    placed.setCinema({ fovY: 10 * DEG });
    const b = placed.update(s, IDLE, DT);
    expect(b.fovY).toBeCloseTo(10 * DEG, 12);
    expect(v3.dist(a.positionRoot, b.positionRoot)).toBeLessThan(1e-3);
    // (Untouched, the reference elevation keeps the body's limb in the narrower frame: the eye rises.)
    const auto = createChaseRig({ defs });
    auto.activate(null, s);
    let c = auto.update(s, IDLE, DT);
    for (let i = 0; i < 120; i++) c = auto.update(s, IDLE, DT);
    auto.setCinema({ fovY: 10 * DEG });
    const d = auto.update(s, IDLE, DT);
    expect(v3.dist(c.positionRoot, d.positionRoot)).toBeGreaterThan(1e-3);
  });

  it('chase: a ground camera stands where it is put, aimed at the vessel, with an iris; let go, the orbit is as it was', () => {
    const s = snapOf('lowOrbit');
    const earth = s.bodies.find((b) => b.id === 'earth')!;
    const R = defs.bodies['earth']!.radius;
    const free = createChaseRig({ defs });
    free.activate(null, s);
    const orbit = free.update(s, IDLE, DT);
    const rig = createChaseRig({ defs });
    rig.activate(null, s);
    rig.update(s, IDLE, DT);
    // 120 m above the datum (asl: no terrain is asked), at 0 N 0 E of a body that turns: the eye goes with it.
    rig.setCinema({ anchor: { bodyId: 'earth', latDeg: 0, lonDeg: 0, height: 120, asl: true }, minEv100: 11, exposureCompensation: 0.5 });
    const c = rig.update(s, IDLE, DT);
    expect(v3.dist(c.positionRoot, earth.rRoot)).toBeCloseTo(R + 120, 3);
    const toVessel = v3.normalize(v3.sub(vesselComRoot(s.vessels.find((v) => v.id === s.activeVesselId)!), c.positionRoot));
    expect(v3.dot(toVessel, viewForward(c.qViewToRoot))).toBeGreaterThan(1 - 1e-9);
    expect([c.minEv100, c.exposureCompensation]).toEqual([11, 0.5]);
    rig.setCinema({ anchor: null, minEv100: null, exposureCompensation: null });
    const back = rig.update(s, IDLE, DT);
    expect(v3.dist(back.positionRoot, orbit.positionRoot)).toBeLessThan(1e-6);
    expect([back.minEv100, back.exposureCompensation]).toEqual([null, 0]);
  });
});

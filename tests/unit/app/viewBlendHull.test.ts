/**
 * B22 OF THE TRAILER EFFORT: THE
 * COCKPIT-TO-CHASE BLEND SHOWED ONE FRAME OF THE HULL AND THEN ABOUT 20 NEAR-WHITE FRAMES (`c11-onetake-pad`
 * 3.13 to 3.43 s, mean luma 233 of 255). The view manager's blend (src/camera/viewManager.ts) carries the eye
 * along a log-polar path about the centre of mass, which leaves the cabin within a few frames of the seat; its
 * presented kind and `insideVesselId` switched at the MIDPOINT, so for a third of a second the eye was outside
 * while the exposure was metered as a cabin's. Now they switch where the eye leaves its seat (and, into the
 * cabin, where it reaches it): the core's cut between views follows the eye from there.
 */
import { beforeAll, describe, expect, it } from 'vitest';
import type { CameraInput, CameraRig } from '@/core/contracts/render';
import type { DefLibrary } from '@/core/contracts/defs';
import type { SimSnapshot } from '@/core/contracts/sim';
import { fsDefSource } from '@/core/defs/fsSource';
import { loadDefs } from '@/core/defs/loader';
import { createFakeSim } from '@/core/fakes/fakeSim';
import { v3 } from '@/core/math/vec3';
import { parseAudioConfig } from '@/audio/config';
import { SoundModel } from '@/audio/model';
import { createChaseRig, createCockpitRig, createMapRig, createViewManager, type ViewFrame } from '@/camera';
import { presentedEnd, VIEW_BLEND_AT_SEAT } from '@/camera/viewManager';
import { compose, SEA_LEVEL, steadyEngines } from '../../../tests/support/audio/scenes';
import { labVehicleParts, tagLabVehicle, withLabVehicle } from '../../../tests/support/labVehicle';

let game: DefLibrary;
let defs: DefLibrary;
beforeAll(async () => {
  game = await loadDefs(fsDefSource());
  defs = withLabVehicle(game);
});

const IDLE: CameraInput = { yaw: 0, pitch: 0, zoom: 1 };
const DT = 1 / 60;
/** Farther than this from the seat the eye has left any cabin a crew sits in, m (a capsule's cabin is about 2 m across). */
const OUT_OF_THE_SEAT_M = 0.25;

function switchOnPad(startMode: 'cockpit' | 'chase', key: 'cycleCamera' | 'toggleMap'): { seat: { x: number; y: number; z: number }; frames: ViewFrame[] } {
  const sim = createFakeSim(defs, { scene: 'pad', parts: labVehicleParts(defs), renderRoot: 'rootBody' });
  const snap: SimSnapshot = tagLabVehicle(sim.snapshot());
  const rigs: CameraRig[] = [createChaseRig({ defs }), createCockpitRig({ defs }), createMapRig({ defs })];
  const vm = createViewManager(rigs, { defs, initialMode: startMode });
  let before: ViewFrame | null = null;
  for (let i = 0; i < 30; i++) before = vm.update(snap, IDLE, DT);
  const frames: ViewFrame[] = [vm.update(snap, IDLE, DT, new Set([key]))];
  for (let i = 0; i < 60; i++) frames.push(vm.update(snap, IDLE, DT));
  // The seat: where the cockpit's eye stands (before the switch from it, at the end of the switch to it).
  const seat = startMode === 'cockpit' ? before!.camera.positionRoot : frames[frames.length - 1]!.camera.positionRoot;
  return { seat, frames };
}

describe('the blend between the cockpit and the chase view (B22): the eye counts as inside only at its seat', () => {
  it('cockpit to chase: interior while the eye is at its seat, exterior from the frame it has left it', () => {
    const { seat, frames } = switchOnPad('cockpit', 'cycleCamera');
    const away = frames.filter((f) => v3.dist(f.camera.positionRoot, seat) > OUT_OF_THE_SEAT_M);
    expect(away.length).toBeGreaterThan(25);
    for (const f of away) {
      expect(f.camera.kind, `${v3.dist(f.camera.positionRoot, seat).toFixed(2)} m from the seat`).toBe('external');
      expect(f.camera.insideVesselId).toBeNull();
      expect(f.listener.insideVesselId).toBeNull();
    }
    // The first frame of the blend is still the cockpit's (the eye has not moved), the last the chase view's.
    expect(frames[0]!.camera.kind).toBe('interior');
    expect(frames[frames.length - 1]!.camera.kind).toBe('external');
    // Interior frames of the blend are only those at the seat.
    for (const f of frames.filter((x) => x.camera.kind === 'interior')) expect(v3.dist(f.camera.positionRoot, seat)).toBeLessThanOrEqual(OUT_OF_THE_SEAT_M);
  });

  it('chase to cockpit: exterior until the eye has reached its seat', () => {
    const { seat, frames } = switchOnPad('chase', 'cycleCamera');
    const away = frames.filter((f) => v3.dist(f.camera.positionRoot, seat) > OUT_OF_THE_SEAT_M);
    expect(away.length).toBeGreaterThan(25);
    for (const f of away) expect(f.camera.kind, `${v3.dist(f.camera.positionRoot, seat).toFixed(2)} m from the seat`).toBe('external');
    expect(frames[frames.length - 1]!.camera.kind).toBe('interior');
    expect(frames[frames.length - 1]!.camera.insideVesselId).not.toBeNull();
  });

  it('cockpit to the map: the eye counts as inside only at its seat there too, and the map begins far from the hull', () => {
    const { seat, frames } = switchOnPad('cockpit', 'toggleMap');
    // (The way to the map is the longer one: at the weight where the eye counts as out of its seat it has gone a little farther.)
    const away = frames.filter((f) => v3.dist(f.camera.positionRoot, seat) > 2 * OUT_OF_THE_SEAT_M);
    expect(away.length).toBeGreaterThan(25);
    for (const f of away) {
      const d = v3.dist(f.camera.positionRoot, seat);
      expect(f.camera.kind, `${d.toFixed(2)} m from the seat`).not.toBe('interior');
      if (d < 1000) expect(f.camera.kind, `${d.toFixed(2)} m from the seat`).toBe('external');
    }
    expect(frames[0]!.camera.kind).toBe('interior');
    expect(frames[frames.length - 1]!.camera.kind).toBe('map');
    expect(presentedEnd('map', 'interior', 1 - VIEW_BLEND_AT_SEAT * 1.01)).toBe('from');
    expect(presentedEnd('map', 'interior', 1 - VIEW_BLEND_AT_SEAT)).toBe('to');
  });

  it.each([
    ['opened from the cockpit', 'cockpit', { 0: 'toggleMap' }, 'map'],
    ['opened from the view outside', 'chase', { 0: 'toggleMap' }, 'map'],
    ['opened, closed and opened in a hurry', 'chase', { 0: 'toggleMap', 16: 'toggleMap', 24: 'toggleMap' }, 'map'],
    ['closed, and on into the cockpit before the craft is reached', 'chase', { 0: 'toggleMap', 45: 'toggleMap', 60: 'cycleCamera' }, 'interior'],
  ] as const)('the map %s: the engines are heard on the way and for as long as it is open', (_, start, keys: Record<number, 'toggleMap' | 'cycleCamera'>, end) => {
    const snap: SimSnapshot = tagLabVehicle(createFakeSim(defs, { scene: 'pad', parts: labVehicleParts(defs), renderRoot: 'rootBody' }).snapshot());
    const v = snap.vessels[0]!;
    const vm = createViewManager([createChaseRig({ defs }), createCockpitRig({ defs }), createMapRig({ defs })], { defs, initialMode: start });
    const engines = steadyEngines(game, 'booster', 1).parts(SEA_LEVEL);
    const model = new SoundModel(parseAudioConfig(game), game);
    const heard: number[] = [];
    let kind = '';
    for (let i = -30; i < 110; i++) {
      const key = keys[i];
      const f = vm.update(snap, IDLE, DT, key ? new Set([key]) : undefined);
      const snapshot = compose(snap, { parts: engines, aero: { pressure: SEA_LEVEL }, airVelocityVes: v3.zero(), boundingRadius: v.boundingRadius, comLocal: v.comLocal }, i / 60, i);
      const gain = model.update({ snapshot, listener: f.listener, realDt: DT, warpFactor: 1, paused: false }).engines.find((e) => e.running > 0)!.paths.air.gain;
      kind = f.camera.kind;
      // (In the seat they come through the hull.)
      if (kind !== 'interior') heard.push(gain);
    }
    expect(kind).toBe(end);
    expect(heard.length).toBeGreaterThan(50);
    expect(Math.min(...heard)).toBeGreaterThan(0.5);
  });

  it('red before the cure: switched at the midpoint, frames metres out of the cabin were presented as interior', () => {
    const { seat, frames } = switchOnPad('cockpit', 'cycleCamera');
    // The blend weight of each frame is not exposed; the frames up to the midpoint are the first 18 of 36.
    const firstHalfOutside = frames.slice(1, 18).filter((f) => v3.dist(f.camera.positionRoot, seat) > 1);
    expect(firstHalfOutside.length, 'frames of the first half of the blend with the eye more than 1 m from its seat').toBeGreaterThan(5);
    // The midpoint rule would present those as the cabin's: the rule in force presents them as the outside.
    for (const f of firstHalfOutside) expect(f.camera.kind).toBe('external');
  });

  it('elsewhere the switch stays at the midpoint (chase to the map and back; one exterior to another)', () => {
    expect(presentedEnd('external', 'map', 0.49)).toBe('from');
    expect(presentedEnd('external', 'map', 0.5)).toBe('to');
    expect(presentedEnd('map', 'external', 0.49)).toBe('from');
    expect(presentedEnd('external', 'external', 0.5)).toBe('to');
    expect(presentedEnd('interior', 'external', VIEW_BLEND_AT_SEAT)).toBe('from');
    expect(presentedEnd('interior', 'external', VIEW_BLEND_AT_SEAT * 1.01)).toBe('to');
    expect(presentedEnd('external', 'interior', 1 - VIEW_BLEND_AT_SEAT * 1.01)).toBe('from');
    expect(presentedEnd('external', 'interior', 1 - VIEW_BLEND_AT_SEAT)).toBe('to');
    const { frames } = switchOnPad('chase', 'toggleMap');
    expect(frames.slice(0, 17).every((f) => f.camera.kind === 'external')).toBe(true);
    expect(frames.slice(19).every((f) => f.camera.kind === 'map')).toBe(true);
  });
});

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
import { createChaseRig, createCockpitRig, createMapRig, createViewManager, type ViewFrame } from '@/camera';
import { presentedEnd, VIEW_BLEND_AT_SEAT } from '@/camera/viewManager';
import { labVehicleParts, tagLabVehicle, withLabVehicle } from '../../../labs/flight-ui/labVehicle';

let defs: DefLibrary;
beforeAll(async () => {
  defs = withLabVehicle(await loadDefs(fsDefSource()));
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

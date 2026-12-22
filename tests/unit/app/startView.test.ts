/**
 * B29: THE BRIEFING'S "YOU
 * START: OUTSIDE | CABIN" CHOICE, THE HOST'S SIDE (src/app/handOverView.ts), built so that it works the day the shell's
 * `transit` intent carries it:
 * - the intent's `startView` is read ('cockpit' the cabin, anything else or nothing the chase view, as every hand-over
 *   was until now);
 * - the hand-over into the chase view presents the chase rig's camera as before (the same object: no pixel moves);
 * - the hand-over into a cabin presents the outside (the menu camera's kind, mode and vessel) until the eye reaches its
 *   seat, by the view manager's own rule (`presentedEnd`, B22), with the field of view and the exposure's numbers
 *   moving with the blend. Before this, the cabin's kind was presented from the first frame, the eye 600 m above the
 *   pad: the exposure metered for a cabin over an outside picture (the red twin below).
 */
import { describe, expect, it } from 'vitest';
import type { CameraState } from '@/core/contracts/render';
import { presentedEnd, VIEW_BLEND_AT_SEAT } from '@/camera/viewManager';
import { handOverPresented, startViewOf } from '@/app/handOverView';

const request = { vehicleId: 'meridian-lunar', site: 'ka-lae', pad: 'lc-1', slot: { kind: 'live' as const }, name: 'x' };

const cam = (over: Partial<CameraState>): CameraState => ({
  mode: 'menu',
  kind: 'external',
  positionRoot: { x: 0, y: 0, z: 0 },
  qViewToRoot: { x: 0, y: 0, z: 0, w: 1 },
  fovY: 0.96,
  insideVesselId: null,
  focusVesselId: 'v1',
  focusBodyId: 'earth',
  exposureCompensation: 0,
  minEv100: null,
  fillLight: 0,
  ...over,
});
/** The transit's last camera (menu.ts `cameraState`, its hint taken off at the hand-over). */
const menuCamera = cam({ exposureHint: null });
const chaseCamera = cam({ mode: 'chase', fovY: 0.96, exposureCompensation: 0 });
const cabinCamera = cam({ mode: 'cockpit', kind: 'interior', insideVesselId: 'v1', fovY: 1.2, exposureCompensation: -0.5, minEv100: 4, fillLight: 0.3 });

describe("the start view a shell's transit intent carries", () => {
  it("'cockpit' is the cabin; nothing, 'chase' or any other value is the chase view", () => {
    expect(startViewOf({ kind: 'transit', request, practice: false })).toBe('chase');
    expect(startViewOf({ kind: 'transit', request, practice: false, startView: 'cockpit' })).toBe('cockpit');
    expect(startViewOf({ kind: 'transit', request, practice: false, startView: 'chase' })).toBe('chase');
    expect(startViewOf({ kind: 'transit', request, practice: false, startView: 'cabin' })).toBe('chase');
    expect(startViewOf({ kind: 'transit', request, practice: false, startView: null })).toBe('chase');
  });
});

describe('what the hand-over presents on its way', () => {
  it('into the chase view: the chase camera itself at every weight (nothing changes for the hand-over as it was)', () => {
    for (const k of [0, 0.25, 0.5, 0.999, 1]) expect(handOverPresented(menuCamera, chaseCamera, k)).toBe(chaseCamera);
  });

  it('into the cabin: the outside until the eye is at its seat, then the cabin; the field of view and the exposure move with the blend', () => {
    const atSeat = 1 - VIEW_BLEND_AT_SEAT;
    for (const k of [0, 0.3, 0.5, 0.9, atSeat - 1e-6]) {
      const c = handOverPresented(menuCamera, cabinCamera, k);
      expect([c.kind, c.mode, c.insideVesselId], `k ${k}`).toEqual(['external', 'menu', null]);
    }
    for (const k of [atSeat, 1]) {
      const c = handOverPresented(menuCamera, cabinCamera, k);
      expect([c.kind, c.mode, c.insideVesselId], `k ${k}`).toEqual(['interior', 'cockpit', 'v1']);
    }
    const start = handOverPresented(menuCamera, cabinCamera, 0);
    // (The menu camera states no floor of the exposure: the outside has none until the cabin is presented.)
    expect([start.fovY, start.exposureCompensation, start.fillLight, start.minEv100]).toEqual([menuCamera.fovY, 0, 0, null]);
    const end = handOverPresented(menuCamera, cabinCamera, 1);
    expect([end.fovY, end.exposureCompensation, end.fillLight, end.minEv100]).toEqual([1.2, -0.5, 0.3, 4]);
    const mid = handOverPresented(menuCamera, cabinCamera, 0.5);
    expect(mid.fovY).toBeCloseTo(1.08, 12);
    expect(mid.fillLight).toBeCloseTo(0.15, 12);
    // The rule is the view manager's own for a blend from an exterior into an interior view.
    expect(presentedEnd('external', 'interior', 0.5)).toBe('from');
  });

  it("THE RED TWIN - the hand-over as it was (`{ ...v.camera, pose }`): the cabin's kind from the first frame, the eye still outside", () => {
    const asItWas = (_from: CameraState, to: CameraState): CameraState => to;
    expect(asItWas(menuCamera, cabinCamera).kind).toBe('interior');
    expect(handOverPresented(menuCamera, cabinCamera, 0).kind).not.toBe(asItWas(menuCamera, cabinCamera).kind);
  });
});

/**
 * WHERE THE PLAYER SITS WHEN A LAUNCH BEGINS (B29 of docs/qa/v2/trailer-platform-feedback.md).
 * The briefing offers "YOU START: OUTSIDE | CABIN" and Settings keeps it; the
 * choice reaches the host with the shell's `transit` intent (`startView`) and the hand-over at
 * the transit's end takes it: the cabin when the seated craft has one, else the chase view, as a craft without a
 * cabin is seen from outside today. An intent that carries no choice (the shell before shell-menu-11 lands) is the
 * chase view, as every hand-over was until now.
 *
 * INTO THE CABIN THE HAND-OVER'S EYE COMES FROM OUTSIDE: the transit's last pose is above the pad, the seat is in the
 * capsule. What is presented on the way (the view's kind, the vessel it is inside, the exposure's fields) is the
 * outside's until the eye reaches its seat, by the view manager's own rule for a blend between an exterior and an
 * interior view (`presentedEnd`, B22: switched at the midpoint, the eye was outside while the exposure was metered for
 * the cabin). The hand-over into the chase view presents exactly what it presented before (the target's camera with
 * the blended pose).
 */
import { presentedEnd } from '@/camera/viewManager';
import type { CameraState } from '@/core/contracts/render';

/** The view a launch begins in: from outside (the chase view) or from the craft's cabin. */
export type StartView = 'chase' | 'cockpit';

/**
 * The start view a shell's `transit` intent carries (`startView`); 'chase' when it carries
 * none or a value that is neither ('outside' and 'cabin' in the shell's words are 'chase' and 'cockpit' here).
 */
export function startViewOf(intent: object): StartView {
  return 'startView' in intent && intent.startView === 'cockpit' ? 'cockpit' : 'chase';
}

/**
 * The camera the hand-over presents at its blend weight `k` (0 at the transit's last pose, 1 at the flight's view),
 * before the blended pose is put in: `to` itself unless `to` is an interior view, whose kind, mode and vessel are
 * presented only from where the eye reaches its seat (`presentedEnd`); the field of view and the exposure's numbers
 * move with the blend, as between two rigs of the view manager.
 */
export function handOverPresented(from: CameraState, to: CameraState, k: number): CameraState {
  if (to.kind !== 'interior') return to;
  const end = presentedEnd(from.kind, to.kind, k) === 'to' ? to : from;
  return {
    ...to,
    mode: end.mode,
    kind: end.kind,
    insideVesselId: end.insideVesselId,
    fovY: from.fovY + (to.fovY - from.fovY) * k,
    exposureCompensation: from.exposureCompensation + (to.exposureCompensation - from.exposureCompensation) * k,
    minEv100: from.minEv100 !== null && to.minEv100 !== null ? from.minEv100 + (to.minEv100 - from.minEv100) * k : end.minEv100,
    fillLight: from.fillLight + (to.fillLight - from.fillLight) * k,
  };
}

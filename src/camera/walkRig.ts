/**
 * The two views of somebody on their feet: out of their own eyes (mode 'walk') and over their shoulder (mode 'follow'). Where they
 * look is theirs and comes with the snapshot, from the same hand that turns the body; what is left to the camera is the lens and
 * how far behind them it stands. Neither has a clock of its own beyond what dies away: who stands still has a still picture.
 */
import type { DefLibrary } from '@/core/contracts/defs';
import type { CameraState } from '@/core/contracts/render';
import type { SimSnapshot } from '@/core/contracts/sim';
import { quat } from '@/core/math/quat';
import { clamp, DEG } from '@/core/math/scalar';
import { v3, type Vec3 } from '@/core/math/vec3';
import { approach, type FlightCameraRig } from './cameraMath';
import { Footing, onFoot, type Stance } from './onFoot';

/** Of what the head of the body does by itself in walking, the eyes take this much, unless the player has it otherwise. */
export const HEAD_SHARE = 0.3;
const FOV = 70 * DEG;
const FOV_RANGE = [25 * DEG, 85 * DEG] as const;

export interface FootRigOptions {
  defs: DefLibrary;
  /** Vertical field of view, rad (70 degrees; a phone held near the face wants 75). */
  fovY?: number;
  /** Of a deck's roll and pitch, 0..1. Asked in every picture, as the player may change it. */
  deckShare?: () => number;
}

export interface WalkRigOptions extends FootRigOptions {
  /** How far the head of the drawn body is from where `viewer.eye` has it: ahead, to the left and up, m. Null: no body is drawn. */
  head?: (s: SimSnapshot) => Vec3 | null;
  /** Of that, 0..1. */
  headShare?: () => number;
}

export interface FollowRigOptions extends FootRigOptions {
  /** How far a ball gets on the straight way between two places in ROOT before it touches something solid, 0..1 of the way. */
  clear?: (s: SimSnapshot, from: Vec3, to: Vec3, radius: number) => number;
}

/** What both say of themselves. A thing that stands is no vessel: in a room of it the view is inside, and inside none. */
const state = (mode: string, { person, aboard, bodyId, look }: Stance, eye: Vec3, fovY: number): CameraState => {
  const inside = person.zone !== null;
  return {
    mode,
    kind: inside ? 'interior' : 'external',
    positionRoot: eye,
    qViewToRoot: look,
    fovY,
    insideVesselId: inside ? (aboard?.id ?? null) : null,
    focusVesselId: aboard?.id ?? null,
    focusBodyId: bodyId,
    exposureCompensation: 0,
    minEv100: null,
    fillLight: 0,
  };
};

const NOBODY = 'a view on foot needs somebody on their feet: ask isAvailable() first';

export function createWalkRig(o: WalkRigOptions): FlightCameraRig {
  const footing = new Footing(o.defs, o.deckShare);
  const wide = o.fovY ?? FOV;
  let fovY = wide;
  return {
    mode: 'walk',
    kind: 'external',
    about: 'viewer',
    isAvailable: (s) => onFoot(s) !== null,
    activate() {
      footing.reset();
      fovY = wide;
    },
    update(s, input, realDt) {
      const viewer = onFoot(s);
      if (viewer === null) throw new Error(NOBODY);
      if (input.zoom > 0 && Number.isFinite(input.zoom)) fovY = clamp(fovY * input.zoom, FOV_RANGE[0], FOV_RANGE[1]);
      const at = footing.update(s, viewer, realDt);
      const head = o.head?.(s) ?? null;
      const eye = head === null ? at.eye : v3.addScaled(at.eye, quat.rotate(at.level, { x: -head.y, y: head.z, z: -head.x }), clamp(o.headShare?.() ?? HEAD_SHARE, 0, 1));
      return state('walk', at, eye, fovY);
    },
  };
}

/** The camera stands so far behind the head, to its right and under the eyes, m; in a room no further behind than `room`. */
const BEHIND = { back: 2.6, right: 0.35, down: 0.08, room: 1.6 };
const BACK_RANGE = [1, 8] as const;
/** It needs so much room about it, m. */
const BALL = 0.2;
/** To another distance, and back out from a wall, with this time constant, s. In front of a wall it is at once: nobody looks through walls. */
const EASE = 0.25;

export function createFollowRig(o: FollowRigOptions): FlightCameraRig {
  const footing = new Footing(o.defs, o.deckShare);
  const fovY = o.fovY ?? FOV;
  let back = BEHIND.back;
  /** Where it stands for all the room there is, and the share of the way there that is free. */
  let stands: number | null = null;
  let free = 1;
  return {
    mode: 'follow',
    kind: 'external',
    about: 'viewer',
    isAvailable: (s) => onFoot(s) !== null,
    activate() {
      footing.reset();
      stands = null;
      free = 1;
    },
    update(s, input, realDt) {
      const viewer = onFoot(s);
      if (viewer === null) throw new Error(NOBODY);
      if (input.zoom > 0 && Number.isFinite(input.zoom)) back = clamp(back * input.zoom, BACK_RANGE[0], BACK_RANGE[1]);
      const at = footing.update(s, viewer, realDt);
      const wish = at.person.zone === null ? back : Math.min(back, BEHIND.room);
      stands = eased(stands ?? wish, wish, realDt);
      const way = v3.add(quat.rotate(at.level, { x: BEHIND.right, y: -BEHIND.down, z: 0 }), quat.rotate(at.look, { x: 0, y: 0, z: stands }));
      const clear = clamp(o.clear?.(s, at.eye, v3.add(at.eye, way), BALL) ?? 1, 0, 1);
      free = Math.min(clear, eased(free, clear, realDt));
      return state('follow', at, v3.addScaled(at.eye, way, free), fovY);
    },
  };
}

const eased = (from: number, to: number, dt: number): number => (Math.abs(to - from) < 1e-6 ? to : from + (to - from) * approach(dt, EASE));

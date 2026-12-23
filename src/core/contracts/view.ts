import type { FrameRef } from './frames';
import type { CraftId } from './ids';
import type { Vec3Tuple } from '../math/vec3';

/** play: one per account, a newer one takes over. watch: any number, no person, no station, no takeover. */
export type SessionKind = 'play' | 'watch';

/** What the server sends for. Being somebody is not needed to see something. */
export type View =
  /** Implied by a person: their surroundings. */
  | { mode: 'ride' }
  | { mode: 'follow'; craft: CraftId }
  | { mode: 'free'; clock: string; frame: FrameRef; pos: Vec3Tuple; vel: Vec3Tuple };

/** What the device asks for in `auth`; the server never sends more, and never more than the rules allow. */
export interface SessionRates {
  kind: SessionKind;
  /** Bytes per second down. */
  budget: number;
  /** Island deltas. Own craft and own person never fall under 10. */
  islandHz: 10 | 15 | 30;
  nearHz: 5 | 10 | 20;
  peopleHz: 5 | 10 | 20;
}

/** How something near moves between samples. */
export type NearMotion =
  /** Free: position, velocity, acceleration in island axes. */
  | 'arc'
  /** Rolling, sailing, taxiing: pose, velocity, turn in a frame. */
  | 'supported'
  /** Does not move in its frame: said once. */
  | 'resting';

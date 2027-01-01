import type { FrameRef } from './frames';
import type { PartKey } from './ids';
import type { ModuleDefBase } from './modules';
import type { Quat } from '../math/quat';
import type { Vec3 } from '../math/vec3';

/** What asks. Feet meet the tops of solids; wheels, hooks and skids the smooth patch laid over them; hull points only ground and water. */
export type Probe = 'foot' | 'wheel' | 'skid' | 'hook' | 'hull';

export interface SupportQuery {
  probe: Probe;
  /** Start, unit direction and length in island axes, at sub-step `sub` (0..4). */
  from: Vec3;
  dir: Vec3;
  reach: number;
  sub: number;
  /** Length over which the normal is smoothed: a tyre's contact length, a sole, m. */
  baseline: number;
  /** Craft index of the asker's own vessel in the step: its parts never support it. -1 = none. */
  self: number;
  /** Only what was built and what goes about: whoever asks meets the ground and the sea by itself. */
  built?: true;
}

export interface SupportHit {
  /** What it stands on. `part` also for a settlement; `body` for terrain, earthworks and water. */
  frame: FrameRef;
  /** Distance along `dir`; negative = already inside. */
  gap: number;
  /**
   * Point, unit normal out of the surface, and velocity of the surface there; island axes. A WHEEL is told how the surface went in the
   * sub-step just past, over its time: so its vessel's own velocity is kept, and at this instant's what is parked would creep.
   */
  at: Vec3;
  n: Vec3;
  v: Vec3;
  /** Index into the surface list (the order of data/defs/surfaces.json); -1 = water. */
  surface: number;
  wet: boolean;
  /** Index in the step's carrier list: where a reaction goes; -1 = ground, water or a settlement (feels nothing). */
  carrier: number;
}

/** A device of another craft or of a settlement that a hook, bar, line or bed may take: a wire, a catapult, a fender, a tow eye. */
export interface DeviceHit {
  carrier: number;
  key: PartKey;
  module: number;
  /** What its file says of it. */
  def: ModuleDefBase;
  /** The device's line in island axes, and the surface's velocity at its middle. */
  a: Vec3;
  b: Vec3;
  v: Vec3;
  /** Named already by some hook, bar or line. Worked out from the states of all members at the start of the tick. */
  taken: boolean;
}

/** Why a vessel is not integrated, and against what. */
export interface Hold {
  /**
   * clamps  held by the pad until the launch action
   * fixed   never wakes (what the pad keeps after lift-off)
   * asleep  came to rest by itself; wakes on contact, input, thrust, or when the support's force leaves `grip`
   * moored  afloat at rest: `p, q` plus the closed-form answer to the known swell
   * berth   held to a port of a settlement: at rest, by an act, never by capture
   */
  kind: 'clamps' | 'fixed' | 'asleep' | 'moored' | 'berth';
  frame: FrameRef;
  /** Vessel axes in the frame. */
  p: Vec3;
  q: Quat;
  /** asleep: support normal in the frame, and the greatest sideways share of the felt weight at which it stays. */
  grip: { n: Vec3; limit: number } | null;
  berth: { own: PartKey; host: PartKey; roll: number; gap: number } | null;
}

/** Numbers of the rules document, `UniverseRules.support`. */
export interface SupportRules {
  /** Nominal masses (tanks full) decide, so a burn never flips the rule. Rider under carrier/heavyRatio: pushes nothing on it. */
  heavyRatio: number;
  /** Rest: speed m/s, rate rad/s, and how long, s, relative to the support. */
  restSpeed: number;
  restRate: number;
  restTime: number;
  /** An input this late, s, is still applied at its stamp when the craft is alone on its support. */
  rewind: number;
  /** Correction tolerance while supported or within 250 m of the carrier it comes to: m, m/s, rad. */
  tolerance: { pos: number; vel: number; att: number };
}
export const SUPPORT_RULES: SupportRules = {
  heavyRatio: 1000,
  restSpeed: 0.03,
  restRate: 0.01,
  restTime: 1.5,
  rewind: 0.5,
  tolerance: { pos: 0.005, vel: 0.02, att: 0.00175 },
};

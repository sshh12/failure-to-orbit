import type { AccountId, CraftId, PartKey, PersonId } from './ids';
import type { FrameRef } from './frames';
import type { Quat } from '../math/quat';
import type { Vec3 } from '../math/vec3';

/**
 * stand   on a floor              air     falling or jumping          ladder  on a ladder, `s` metres up
 * station seated, strapped, lying path    a timed line of the form    float   weightless, pack or hands
 * swim    in water                down    knocked over, no control
 */
export type PersonMode = 'stand' | 'air' | 'ladder' | 'station' | 'path' | 'float' | 'swim' | 'down';

/** What hands or straps hold: item of a part's form. `s`: metres up a ladder or along a rail, or seconds into a path. */
export interface PersonHold {
  key: PartKey;
  item: string;
  s: number;
  /** path: what comes at its end; its whole length in seconds, fixed when it began. */
  then?: { do: 'station' | 'stand' | 'ladder'; item: string; number: number };
  length?: number;
}

/** Island state, 30 Hz, stepped on both sides. */
export interface Person {
  id: PersonId;
  account: AccountId;
  frame: FrameRef;
  mode: PersonMode;
  /** Soles (hips while afloat), in the frame; v relative to it. */
  p: Vec3;
  v: Vec3;
  /**
   * Heading = (base + the hand's running total `turn`) mod 65536, in 2 pi/65536, clockwise from above from the frame's zero
   * direction. `base` changes only with the frame or the up direction, so a look is never in the axes of the last frame.
   */
  base: number;
  seenTurn: number;
  seenTilt: number;
  /** -32767..32767 = +-pi/2. */
  pitch: number;
  /** Mean felt sideways share over 0.3 s. */
  k: number;
  /** Seconds left. One small table, so a new timer changes no layout. */
  timers: { coyote: number; hurt: number; water: number; still: number; tip: number };
  /** Body axes in the frame, only while afloat: x right, y ahead, z up, about the hips. */
  q: Quat | null;
  /** Unit up of the capsule, frame axes. */
  up: Vec3;
  hold: PersonHold | null;
  body: PersonBody;
  /** Controls of station number 0, by the one profile of a body (`UniverseRules.person.profile`), in wire steps. */
  values: number[];
}

export interface PersonBody {
  /** Id in data/defs/gear; null = indoor clothes. Seals when pressure falls under 50 kPa while it is worn. */
  suit: string | null;
  helmet: boolean;
  lamp: boolean;
  /** Magnetic, on. */
  boots: boolean;
  /** In the hand: id in data/defs/gear; null = free. */
  tool: string | null;
  /** m/s left in the pack; kg of oxygen. */
  pack: number;
  o2: number;
  /** 0 well .. 1 lost. */
  hurt: number;
  carries: CraftId | null;
}

/** Table `person`: self-describing, survives every codec. Written at 1 Hz while they move and with every act that touched the world. */
export interface PersonDoc extends Omit<Person, 'values'> {
  format: 1;
  name: string;
  look: Record<string, string>;
  /** Clock and tick they were last on; up-time then. */
  clockId: string | null;
  tick: number;
  upMs: number;
  /** Where they wake when their place is gone: a bed they chose, else the start place of their site. */
  home: PartKey | null;
}

export type PersonOp =
  | { op: 'frame'; frame: FrameRef; p: Vec3; v: Vec3 }
  /** The station number counts from tick `from`: samples up to there are still their body's. `path`: of the station's, '' = straight into it. */
  | { op: 'station'; key: PartKey; item: string; path: string; station: number; from: number }
  | { op: 'leave'; frame: FrameRef; p: Vec3 }
  | { op: 'take'; carries: CraftId | null }
  | { op: 'hurt'; hurt: number; cause: string }
  | { op: 'lost'; cause: string }
  | { op: 'woke'; frame: FrameRef; p: Vec3 };

/** One verb of the Use button: one file of src/sim/person/uses. Offers are never sent; both sides make them from the same state. */
export interface UseVerb {
  readonly verb: string;
  readonly priority: number;
  /** Seconds to hold; 0 = a press. `UseDef.hold` wins. */
  readonly hold: number;
  readonly say: string;
  readonly icon: string;
  readonly predict: 'now' | 'none';
}

/** How people move and what they bear: `UniverseRules.person`, from data/defs/rules/persons.json. SI units; angles in degrees where a field says so. */
export interface PersonRules {
  /** Control profile of a body on foot. */
  profile: string;
  /** Capsule radius and height, m; the step it climbs, m; the slope it stands on, degrees; kg; eye height, m; radius while afloat, m. */
  size: { r: number; h: number; step: number; slope: number; mass: number; eye: number; afloat: number };
  /** m/s; airSteer m/s^2; coyote s (a jump still counts this long after the edge); snap m (a floor this far below keeps the feet on it). */
  speed: { walk: number; run: number; sprint: number; duck: number; jump: number; airSteer: number; coyote: number; snap: number };
  /** Felt weight, m/s^2, under which people lope: the speeds then. */
  low: { below: number; walk: number; run: number };
  /** Felt weight, m/s^2, from which feet hold and under which they let go; how far from upright they may land, degrees; how fast the body turns upright, degrees/s. */
  weight: { stand: number; letGo: number; upWithin: number; upRate: number };
  /** Sideways share of the felt weight: leaning, no more running, being pushed; its averaging time s; g and s that knock down; what a rail holds against. */
  sway: { lean: number; noRun: number; push: number; mean: number; downG: number; downFor: number; rail: number };
  /** Landing speeds, m/s: harmless, hurt, knocked down; how much more water forgives. */
  fall: { fine: number; hurt: number; down: number; waterTimes: number };
  /** m/s; g at which hands let go. */
  ladder: { up: number; down: number; slide: number; letGoG: number };
  /** Timed ways into a seat: s before the first step, m/s, the factor of haste, degrees/s about corners. */
  path: { start: number; speed: number; hurry: number; turning: number };
  /** The word for sitting down at a station by its control profile, at most 7 letters; for any other it is that of the verb. */
  sit: Record<string, string>;
  /** How far a hand reaches, m, and what the server allows on top. */
  reach: { hand: number; slack: number };
  /** Weightless inside: m/s; the push off a wall m/s; how near a wall must be, m; m/s^2 with nothing in reach. */
  float: { speed: number; push: number; near: number; anywhere: number };
  swim: { speed: number; accel: number; depth: number };
  tether: { length: number; pull: number };
  /** A drop this deep, m, holds a walker back this far ahead of it, m. */
  edge: { drop: number; ahead: number };
  /** Seconds in the water before somebody comes, and the mark a ship takes them back at. */
  rescue: { after: number; mark: string };
  /** Slower than this, m/s, for so long, s: up again. */
  down: { still: number; for: number };
  /** Seconds a waking person needs before they may act. */
  wake: number;
  /** Seconds without a player after which a person outdoors is put to bed. */
  outOfSight: number;
  /** W while still, walking and running; kg of oxygen a kJ. */
  energy: { still: number; walk: number; run: number; o2PerKJ: number };
}

/** data/defs/gear/<id>.json: what a person puts on or holds. */
export type GearDef = SuitDef | ToolDef;
export interface SuitDef {
  id: string;
  kind: 'suit';
  /** Look it is drawn with. */
  look: string;
  mass: number;
  /** Capsule while it is worn: as `PersonRules.size`. */
  r: number;
  h: number;
  afloat: number;
  step: number;
  slope: number;
  speed: { walk: number; run: number; jump: number; climb: number };
  /** kg of oxygen; m/s in the pack and its m/s^2 (0 = no pack); seconds to put it on. */
  o2: number;
  pack: number;
  packAccel: number;
  on: number;
}
export interface ToolDef {
  id: string;
  kind: 'tool';
  look: string;
  mass: number;
  /** Whether its bearer can run. */
  runs: boolean;
}

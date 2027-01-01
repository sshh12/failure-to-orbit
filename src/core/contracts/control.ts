import type { FrameRef } from './frames';
import type { AccountId, GoalId, PartKey } from './ids';
import type { Quat } from '../math/quat';
import type { Vec3, Vec3Tuple } from '../math/vec3';

/** data/defs/controls/<id>.json: what client and server agree on. In the definitions' hash. */
export interface ControlProfile {
  id: string;
  /** Touch, key and pad layout of the client (data/defs/schemes); NOT in the hash. */
  scheme: string;
  /** At most 32. The order is the wire's order. */
  channels: ChannelDef[];
  actions: ActionDef[];
  /** Law that turns stick into surfaces, and set-points into sticks. Null = channels go straight to the modules. */
  assist: { law: string; levels: string[]; default: string; params?: Record<string, number> } | null;
}

export interface ChannelDef {
  id: string;
  /** signed -1..1, unsigned 0..1, angle 0..2 pi absolute, flags = bits, dir = a unit vector (0 = none). */
  range: 'signed' | 'unsigned' | 'angle' | 'flags' | 'dir';
  /** dir is 32 (two 16-bit octahedral halves). */
  bits: 8 | 16 | 32;
  /** With hands off it returns to neutral, or stays. */
  rest: 'spring' | 'latched';
  /** When nobody holds the station. */
  unmanned: 'hold' | 'neutral' | 'full';
  /** Hands taking one channel of a group take the whole group from assist and plan. At most 8 groups. */
  group: string;
  /** Who writes it. Absent = the hands, in samples. act: only actions (a switch). law: only the assist. A sample never carries the last two. */
  by?: 'act' | 'law';
  /** Names of the bits of a `flags` channel, lowest first. */
  flags?: string[];
}

/** Integers in wire steps: both sides hold the same numbers. value = n/127, n/255, n/32767, n/65535 or n x 2 pi/65536 by range and bits. 0 is neutral for every channel. */
export interface Controls {
  profile: number;
  values: number[];
}

export type ActionArg =
  | { kind: 'none' }
  | { kind: 'number'; value: number }
  | { kind: 'part'; key: PartKey; item?: string }
  | { kind: 'partNumber'; key: PartKey; item?: string; value: number }
  | { kind: 'use'; key: PartKey; verb: string; item: string }
  /** A way as set-points have it: 2 to 8 points in a frame, and the speed at each. */
  | { kind: 'path'; frame: FrameRef; points: Vec3Tuple[]; speeds: number[] };

export interface ActionDef {
  id: string;
  /** Handler of src/sim/control/actions; several profiles may share one. */
  does: string;
  arg: ActionArg['kind'];
  /** The argument may be left out: a switch is turned over, a control point goes back to the craft's own, what the assist aims at or follows is taken away. */
  optional?: boolean;
  /** station: whoever sits here. craft: anyone seated in the craft who has `use` (standing in it is not enough). take: needs `take`. */
  authority: 'station' | 'craft' | 'take';
  /** now: the client does it at once. none: the server's word is shown when it comes. */
  predict: 'now' | 'none';
  /** Fixed arguments of the handler from data (which gear, which door). */
  params?: Record<string, string | number | boolean>;
}

/** Who moves a channel group now. */
export type Driver = 'hand' | 'assist' | 'plan';

export type SetPoint =
  /** An id the law declares: 'heading', 'altitude', 'speed', 'path', 'bank', 'cutAtKg' (the engine stops inside the sub-step at that mass) ... SI and rad. */
  | { kind: 'value'; id: string; value: number }
  | { kind: 'dir'; id: string; dir: Vec3Tuple; frame: FrameRef }
  /** At most 8 points, speed at each: glide path, taxi route, road. */
  | { kind: 'path'; id: string; frame: FrameRef; points: Vec3Tuple[]; speeds: number[] };

/** Per station with a profile, part of the vessel's state, stepped by src/sim on both sides. */
export interface StationState {
  key: PartKey;
  station: string;
  /** Somebody sits there. */
  manned: boolean;
  /** What is asked. */
  controls: Controls;
  /** What the modules get, integers of the same widths: the law's answer, held for its 4 ticks. */
  applied: number[];
  level: string;
  /** By channel group, in the profile's order: who writes what is asked. */
  drivers: Driver[];
  setPoints: SetPoint[];
  /** Names and order from `AssistLaw.memory`. */
  memory: Record<string, number>;
  /** By group: seconds a hand has been over the edge (taking over). */
  touch: number[];
  /** The goal that drives the groups at 'plan'; and whether a hand needs a second press within 5 s to take one. */
  goal: GoalId | null;
  confirm: boolean;
}

export interface AssistLaw {
  readonly id: string;
  readonly setPoints: readonly string[];
  /** Pairs of them that cannot both be kept: the newer ends the older. */
  readonly either?: readonly (readonly [string, string])[];
  readonly memory: readonly string[];
  /** Levels at which it adds nothing: what is asked there is what the modules get, at once and not from the next control tick. */
  readonly plain?: readonly string[];
  /** Why it cannot fly this craft at a level, in one sentence; null, or left out: it can. */
  refuses?(level: string, view: AssistView): string | null;
  /** Names it needs in `VehicleDef.handling`; the loader checks them. */
  readonly needs: readonly string[];
  /**
   * 30 Hz. Reads the vessel and the set-points, writes `applied`. Pure over state + memory. It uses only forces the craft has. A level it
   * would refuse here it gives up by itself: `state.level` is another one then.
   */
  step(state: StationState, view: AssistView, applied: number[]): void;
}

/** What a law may know: its own vessel, no world but the frames its set-points name. */
export interface AssistView {
  dt: number;
  /** The channels `applied` is in the order of, and the numbers of the law. */
  profile: Pick<ControlProfile, 'channels' | 'assist'>;
  /** The turning body whose pull it is in; from vessel axes to those a `dir` channel is in. */
  body: FrameRef;
  axes: Quat;
  /** The centre of mass, vessel axes. */
  com: Vec3;
  /** Over what it rolls on, else through the air; vessel axes. */
  velocity: Vec3;
  attitude: { pitch: number; bank: number; heading: number };
  rate: Vec3;
  altitude: number;
  height: number;
  climb: number;
  authority: Vec3;
  mass: number;
  inertia: Vec3;
  /** What pulls at something that rests on the turning body here, vessel axes, m/s^2. */
  gravity: Vec3;
  /** What is felt aboard: the push of all but gravity, vessel axes, m/s^2. At rest it is upward. */
  felt: Vec3;
  /** What one full throw of a channel gives now, N and N m in vessel axes, how fast it comes, s, and its least. Null: nothing is bound. */
  effect(channel: string): { force: Vec3; torque: Vec3; lag: number; min: number } | null;
  /** Wheels, legs, hull: what carries it, the share of a load that holds sideways there, and how fast it goes over that. Null in the air. */
  support: {
    mu: number;
    frame: FrameRef;
    speed: number;
    /** Which way it goes when nobody steers, rad to starboard of the nose. */
    way: number;
    /** Tangents of how far the felt weight may lean to either side of that way, along it and against it, until the craft goes over. Null: nobody knows. */
    tips: { side: number; ahead: number; astern: number } | null;
  } | null;
  /** Free docking ports of its own, vessel axes from the centre of mass. */
  ports: readonly Vec3[];
  /** One of its ports has caught another and draws it in by itself. */
  caught: boolean;
  /**
   * A frame as it will be `ahead` seconds from now: exact for a formula, straight on for a steered craft. In the craft's axes of now, from
   * where its centre of mass will be if that goes straight on, and against its speed.
   */
  frame(ref: FrameRef, ahead?: number): { p: Vec3; v: Vec3; q: Quat; w: Vec3 } | null;
  /** `VehicleDef.handling`, and what its modules say of their build (`ModuleKind.handling`). */
  handling: Readonly<Record<string, number>>;
  /** Null without air or without surfaces. The law asks the simulation's own model, so both halves get the same answer. */
  air: {
    /** Through it, m/s: on a deck under way it is not the speed over the deck. */
    speed: number;
    q: number;
    mach: number;
    alpha: number;
    beta: number;
    weight: number;
    inertia: readonly number[];
    refArea: number;
    /** Force (0..2) and torque (3..5) about the centre of mass if the servos named stood so, the others as they do, and the air came at (alpha, beta). `rate`: while it turns so, not as it does. */
    trial(controls: Readonly<Record<string, number>>, alpha: number, beta: number, out: Float64Array, rate?: Vec3): void;
    /** N along the nose once the engines have come to what the lever asks, 0..1; and what the lever at 0 gives. */
    thrustAt(lever: number): number;
    /** Full throws a second of a servo; 0 = there is none. */
    servo(name: string): number;
    limits: { alpha: number; gMax: number; gMin: number };
  } | null;
}

/** One thing a hand can do now. Made by src/sim/person/offers on both sides from the same state. */
export interface Offer {
  /** Registry of src/sim/person/uses: sit, leave, climb, grab, open, work, wear, dock, couple, launch, fuel, moor, latch, right ... */
  verb: string;
  /** Word on the button (7 letters) and the thing (18). */
  say: string;
  label: string;
  key: PartKey;
  /** Station, ladder, door, socket or load of the form. */
  item: string;
  /** Metres and radians from the eye; score = cos(angle) + 0.6 (1 - d/reach) + priority + 0.25 when shown last. */
  distance: number;
  score: number;
  /** Null = possible. Else one sentence, and the button is grey. */
  blocked: string | null;
  /** Who has the thing now, such as the seat; null = nobody. (The simulation knows no callsigns: the page says them.) */
  by: AccountId | null;
  /** Seconds the button must be held; 0 = a press. */
  hold: number;
}

/** data/defs/schemes/<id>.json, client only: bindings of all devices to the same channel and action ids. Not in the hash. */
export interface ControlScheme {
  id: string;
  /** The first whose `while` holds the person's mode; without `while`: turned over by the act mode.next. */
  modes: { id: string; while?: string[] }[];
  /** capture: a click takes the mouse on a desktop (walking). Else drag looks. */
  pointer?: 'capture';
  bind: Bind[];
  acts: Act[];
  surfaces: Surface[];
  /** Instruments of the HUD: three for the strip, one dial. */
  strip: string[];
  dial: string | null;
  views: { id: string; rig: string; mark?: string }[];
}
/** A value for all modes, or by mode. */
export type ByMode<T> = T | Record<string, T>;
export interface Bind {
  /** Channel, or channel.flag; 'view.*' = the camera's own. */
  channel: string;
  keys?: ByMode<[code: string, value: number][]>;
  /** Seconds to full and back. */
  ramp?: [number, number];
  /** Latched: change per second while held; stops and detents in channel units. */
  rate?: number;
  stops?: number[];
  detents?: number[];
  look?: 'x' | 'y';
  pad?: ByMode<PadAxis>;
  padRate?: number;
  /** 'stick.x', 'lever', 'dial.twist', 'edge3-edge2', 'look.x' ...; the first that is held wins. */
  touch?: ByMode<string | string[]>;
  tilt?: 'roll' | 'pitch';
  /** Degrees about the other axis in which this one is 0. */
  cone?: number;
}
export type PadAxis = 'leftX' | 'leftY' | 'rightX' | 'rightY' | 'triggers' | 'bumpers' | PadButton;
export type PadButton = 'south' | 'east' | 'west' | 'north' | 'leftBumper' | 'rightBumper' | 'leftTrigger' | 'rightTrigger' | 'leftStickClick' | 'rightStickClick' | 'dpadUp' | 'dpadDown' | 'dpadLeft' | 'dpadRight' | 'start' | 'select';
export interface Act {
  /** Action of the profile; 'set:<channel>=<v>', 'ring:<action>', 'card:<name>', 'view.*', 'time.*', 'auto', 'mode.next', 'still'. */
  act: string;
  key?: string;
  /** A button, or 'button:hold': the same one held does this instead. */
  pad?: ByMode<string>;
  /** Slot name or 'sheet'. */
  touch?: ByMode<string>;
  /** Default press; what cannot be undone: release or hold. */
  on?: 'press' | 'release' | 'hold';
  icon: string;
  /** 7 letters. */
  label: string;
  /** Instrument-like condition: the button exists only then ('gear', 'hook', 'abortable'). */
  show?: string;
  ring?: [code: string, value: number, label: string][];
  /** Actions a card gives, each with what was picked on it. */
  sets?: string[];
}
/** One control on the glass. */
export interface Surface {
  slot: string;
  kind: ByMode<'stick' | 'lever' | 'springLever' | 'bells' | 'slider' | 'button' | 'dial' | 'strip'>;
  mode?: string;
  label: ByMode<string>;
}

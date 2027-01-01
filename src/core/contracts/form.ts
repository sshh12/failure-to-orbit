import type { ContactPointDef, PartDef } from './defs';
import type { QuatTuple } from '../math/quat';
import type { Vec3Tuple } from '../math/vec3';

/** The thing is there only while a channel stands at one end: a dome unfolded (1), a wall folded (0). Read at control ticks. */
export type When = Record<string, 0 | 1>;

/** One moving piece. Its parent is another joint of the form or '' = the part. At channel value 0 it stands as drawn. */
export interface JointDef {
  id: string;
  type: 'hinge' | 'slide' | 'spin';
  parent: string;
  at: Vec3Tuple;
  /** Unit; right-handed for hinge and spin. */
  axis: Vec3Tuple;
  /** How the joint's axes stand in its parent at rest: pose = T(at) R(axis, q) turn. Absent = not turned. */
  turn?: QuatTuple;
  /** Degrees (hinge, spin) or metres (slide). A spin without a range turns freely. */
  range?: [number, number];
  /** Published value that moves it. */
  channel: string;
  /** Channel value -> position in `range` units, straight between points. Absent = the value itself, in range units. */
  curve?: [number, number][];
}

/** A convex solid, `on` a joint or the part. A floor is the top of a solid; nobody authors floors twice. `zone`: the impact zone it belongs to. */
export type SolidDef = { on?: string; surface: string; zone?: string; hullOnly?: true; when?: When } & (
  | { kind: 'box'; at: Vec3Tuple; size: Vec3Tuple; rotDeg?: Vec3Tuple }
  | { kind: 'cylinder'; at: Vec3Tuple; axis: Vec3Tuple; radius: number; height: number }
  | { kind: 'hull'; points: Vec3Tuple[] }
);

/**
 * Smooth patch over solids for wheels and gear, and named strips. Flat, convex, at most 12 corners; neighbours differ by at
 * most 3 degrees. Strips on the GROUND (runways, taxiways, roads) are earthworks of the site and are found by the same code.
 */
export interface DriveDef {
  id: string;
  on?: string;
  outline: Vec3Tuple[];
  surface: string;
  when?: When;
  role?: 'landing' | 'parking' | 'lane' | 'catapult' | 'berth';
  /** Line of the strip from its beginning, at most 16 points. Ends of lanes within 1 m of each other join into a way. */
  axis?: Vec3Tuple[];
  /** landing: aim point, m from the beginning (150; a deck 57); glide path, degrees (3; a deck 3.5). */
  aim?: number;
  glide?: number;
  /** Vehicle kinds that may use it; absent = all. */
  accepts?: string[];
}

export interface LadderDef {
  id: string;
  on?: string;
  from: Vec3Tuple;
  to: Vec3Tuple;
  /** Out of the wall, towards the climber. */
  out: Vec3Tuple;
  rung: number;
  /** Where a person stands after climbing off, at each end; null = no way off there. */
  foot: Vec3Tuple | null;
  head: Vec3Tuple | null;
}

/** An opening between two zones ('' = outside), shut by a joint or always open. */
export interface DoorDef {
  id: string;
  zoneA: string;
  zoneB: string;
  at: Vec3Tuple;
  up: Vec3Tuple;
  width: number;
  height: number;
  joint: string | null;
  /** Opens to who walks at it and shuts 3 s behind them. */
  auto?: boolean;
}

/** A line for hands: weightless, or on a deck that throws people about. */
export interface RailDef {
  id: string;
  on?: string;
  points: Vec3Tuple[];
}

/** A place for a hand: a call button, a valve, a suit stand, a hose, a hatch lever. */
export interface UseDef {
  id: string;
  on?: string;
  at: Vec3Tuple;
  /** A verb of src/sim/person/uses: 'work', 'wear', 'fuel', 'couple' ... */
  verb: string;
  /** The thing, at most 18 letters. */
  label: string;
  reach?: number;
  /** work: joint orders given together; `to` is a position or a preset of the drive. */
  set?: { joint: string; to: number | string }[];
  /** Offered instead when all of `set` hold already. */
  back?: { label: string; set: { joint: string; to: number | string }[] };
  args?: Record<string, string | number>;
  /** Gear that must be in the hand; seconds to hold. */
  needs?: string;
  hold?: number;
}

/** Something to see through that is no door. zoneB '' = outdoors. clear: 0 dull .. 1 clear. */
export interface PaneDef {
  id: string;
  zoneA: string;
  zoneB: string;
  at: Vec3Tuple;
  normal: Vec3Tuple;
  up: Vec3Tuple;
  width: number;
  height: number;
  clear: number;
}

/** A room: air, sound, light and draw culling share it. Convex pieces, their union is the room. */
export interface ZoneDef {
  id: string;
  pieces: { at: Vec3Tuple; size: Vec3Tuple }[];
  /** Direction of up for its floors; null = weightless room, no preferred up. */
  up: Vec3Tuple | null;
  /** m^3; holds pressure when true. */
  volume: number;
  sealed: boolean;
  sound: string;
  light: string;
  /** Under glass all round, which no pane states: as light in it as outside. */
  canopy?: true;
  when?: When;
}

/** A place to sit, stand strapped or lie. */
export interface StationDef {
  id: string;
  /** Eye point, look and up. */
  eye: Vec3Tuple;
  look: Vec3Tuple;
  up: Vec3Tuple;
  /** Where the hips are. */
  at: Vec3Tuple;
  /** Control profile of the person in it; null = a passenger. */
  profile: string | null;
  /** Flies the whole vessel (at most one hand on it). */
  helm: boolean;
  /** Straps hold up to this, m/s^2; 0 = none. */
  straps: number;
  /** Grips and pedals, part frame; `handsOn`: joint they move with. Null = hands in the lap. */
  hands: [Vec3Tuple, Vec3Tuple] | null;
  handsOn?: string;
  feet: [Vec3Tuple, Vec3Tuple] | null;
  /** Recline from up, rad. */
  back: number;
  /** Default 'sit'. */
  pose?: 'sit' | 'stand' | 'lie';
  /** Gear put on by sitting down here. */
  wear?: string;
  /** Timed paths in and out, first point outside. `door` must be open or openable. */
  paths: { id: string; points: Vec3Tuple[]; door: string | null }[];
}

/** Where another part mates. Becomes an attach node; `port` names the dockingPort module that owns it. */
export interface SocketDef {
  id: string;
  at: Vec3Tuple;
  out: Vec3Tuple;
  /** Keyed when present: mates only upright. */
  up?: Vec3Tuple;
  /** What fits: 'h-door', 'tow-50', 'stack-4m' ...: the same class, or one named in `mates` of either side. */
  cls: string;
  mates?: string[];
  size: number;
}

/** A named point for smoke, sound, light, camera and look-at. */
export interface MarkDef {
  id: string;
  on?: string;
  at: Vec3Tuple;
  out?: Vec3Tuple;
}

export interface FormDef {
  id: string;
  /** Box around everything at rest, part frame, m. `PartDef.bounds` is derived from it. */
  envelope: { min: Vec3Tuple; max: Vec3Tuple };
  joints: JointDef[];
  solids: SolidDef[];
  drive: DriveDef[];
  ladders: LadderDef[];
  doors: DoorDef[];
  zones: ZoneDef[];
  stations: StationDef[];
  sockets: SocketDef[];
  marks: MarkDef[];
  rails: RailDef[];
  uses: UseDef[];
  panes: PaneDef[];
  /** Channel values it stands with when nothing has been published: struts loaded, doors shut. Pictures and packs use it. */
  rest: Record<string, number>;
  contactPoints?: ContactPointDef[];
}

/** How a zone of a part takes blows. Without zones a part is one zone '' made from its `crashTolerance`. */
export interface ImpactZoneDef {
  /** Named by `SolidDef.zone`, a wheel, a leg or a contact point; '' = the rest of the part. */
  id: string;
  /** m/s of closing speed along the normal: nothing below v0, lost at v1. */
  v0: number;
  v1: number;
  /** 1/s, stiffness of the crush; rebound; J of wear. */
  b: number;
  e0: number;
  wear: number;
  /** The whole part is destroyed from this speed on. Default v1. */
  wreck?: number;
  lose: 'part' | 'module' | 'solid';
  /** Modules that stop when the zone's damage reaches `at` (0.3 .. 1). A threshold, no dice. */
  fail?: { module: string; at: number }[];
}

/**
 * Inertia published for a craft, about the part's centre of mass at its dry mass, kg m^2: the diagonal of the tensor and its
 * one element off it (row y, column z: minus the integral of y z dm; a craft whose two sides are alike has no other).
 */
export interface TensorInertia {
  kind: 'tensor';
  i: Vec3Tuple;
  yz: number;
}

/** A part without its shape and its picture: things/<id>/physics.json. */
export type PhysicsDef = Pick<PartDef, 'dryMass' | 'comOffset' | 'resources' | 'aero' | 'thermal' | 'buoyancy' | 'crashTolerance' | 'crossfeed' | 'joint' | 'modules' | 'inertiaShape' | 'zones'>;

/** The picture and the voice, after expansion. Which kind it is may differ per device; nothing else can tell. */
export interface LookDef {
  form: string;
  model: { kit: LookPiece[] } | { generator: string; params: Record<string, unknown> } | { baked: string };
  /** At most 4 slots, 4 bytes each with the craft. */
  paint: Record<string, { default: string; choices: string[] }>;
  /** Voice of the thing: a source of data/defs/audio, the mark it comes from, the published channels that drive it. */
  sounds: { profile: string; mark: string; channels: Record<string, string> }[];
  /** kind: data/defs/render/lamps.json. */
  lamps: { mark: string; channel: string; kind: string }[];
  /** Which mark carries which instrument page. */
  screens: { mark: string; page: string }[];
}
export interface LookPiece {
  piece: string;
  on?: string;
  /** Room it is the inside of; null = outside. */
  zone: string | null;
  at: Vec3Tuple;
  turn: QuatTuple;
  mirrored: boolean;
  /** Face group -> material id of data/defs/render/materials, or '@slot' for the owner's paint. */
  materials: Record<string, string>;
  args: Record<string, unknown>;
}

// ------------------------------------------------------------------------------ what the files hold, before expansion

/** A number, or "[-]$name[*k][+k]" of a kit's parameter. */
export type Num = number | string;

type Word = number | string | boolean | null;
/** What a kit's parameter may be. A list goes in whole, as two places for hands do. */
export type KitArg = Word | Word[] | Word[][];

export interface KitUse {
  kit: string;
  /** Prefix of every id: `<as>.<id>`; an id '' becomes `<as>` itself. */
  as: string;
  on?: string;
  at?: [Num, Num, Num];
  /** R = Rz Ry Rx. */
  rotDeg?: [Num, Num, Num];
  /** A second one at -x: ids get -l and -r. */
  mirror?: true;
  repeat?: { count: number; step: Vec3Tuple };
  args?: Record<string, KitArg>;
}

/** A wall is cut into convex cells once: mesh and collider come from the same cells, so they cannot disagree. */
export type WallDef = {
  id: string;
  on?: string;
  surface: string;
  zone?: string;
  thick: number;
  /** Door or pane ids of this form, or rectangles in the wall's own u, v. */
  openings: (string | [u0: number, v0: number, u1: number, v1: number])[];
} & (
  | { kind: 'flat'; at: Vec3Tuple; u: Vec3Tuple; v: Vec3Tuple; size: [number, number] }
  | { kind: 'drum'; at: Vec3Tuple; axis: Vec3Tuple; zero: Vec3Tuple; radius: number; length: number; wedges: number }
  | { kind: 'disc'; at: Vec3Tuple; out: Vec3Tuple; up: Vec3Tuple; radius: number }
);

/** `sense`: a mirrored use turns the other way round, as in a mirror (gear legs, doors); 'same' keeps the turn (steering). */
export type JointSource = JointDef & { sense?: 'same' };

/** Left out: hands in the lap, feet hanging, a back that stands up straight. */
export type StationSource = Omit<StationDef, 'hands' | 'handsOn' | 'feet' | 'back'> & Partial<Pick<StationDef, 'hands' | 'feet' | 'back'>> & { handsOn?: string | null };

/** things/<id>/form.json */
export interface FormSource extends Partial<Omit<FormDef, 'id' | 'envelope' | 'joints' | 'stations' | 'drive'>> {
  id: string;
  envelope: { min: Vec3Tuple; max: Vec3Tuple };
  joints?: JointSource[];
  stations?: StationSource[];
  kits?: KitUse[];
  walls?: WallDef[];
  /** Any flat simple outline, with holes; the loader cuts it into convex patches. */
  drive?: (DriveDef & { holes?: Vec3Tuple[][] })[];
}

/** things/<id>/look.json; may be missing: then the thing is drawn from its solids. Pieces of the kits a form uses are added by themselves. */
export interface LookSource extends Omit<LookDef, 'model' | 'screens' | 'paint' | 'sounds' | 'lamps'> {
  model: { kit: LookPieceSource[] } | { generator: string; params: Record<string, unknown> } | { baked: string };
  paint?: LookDef['paint'];
  sounds?: LookDef['sounds'];
  lamps?: LookDef['lamps'];
  screens?: LookDef['screens'];
  /** Uses of kits whose pieces this look draws itself. */
  skip?: string[];
  walls?: Record<string, { in: string; out: string }>;
}
export interface LookPieceSource {
  piece: string;
  on?: string;
  /** Room it is the inside of; null, as a kit that may stand in one or not has it, or left out = outside. */
  zone?: string | null;
  at?: [Num, Num, Num];
  rotDeg?: [Num, Num, Num];
  mirror?: true;
  repeat?: { count: number; step: Vec3Tuple };
  materials?: Record<string, string>;
  /** Short for { '*': id }. */
  material?: string;
  args: Record<string, unknown>;
}

/** The same entry as a kit writes it: any number or flag in it may be given by a parameter. */
export type InKit<T> = T extends number ? Num : T extends boolean ? T | string : T extends object ? { [K in keyof T]: InKit<T[K]> } : T;

/** data/defs/kits/<id>.json */
export interface KitDef {
  id: string;
  /** name -> default; an unknown name in `args` is refused. */
  params: Record<string, KitArg>;
  form?: InKit<Omit<FormSource, 'id' | 'envelope'>>;
  look?: LookPieceSource[];
}

/** Published values of one part by name, and their values now. The only link between modules and form, look, sound. */
export interface PartChannels {
  names: readonly string[];
  values: Float64Array;
}

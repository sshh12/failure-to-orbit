import type { ActionArg, Driver, SetPoint } from './control';
import type { FrameRef, Motion } from './frames';
import type { AccountId, CraftId, GoalId, PartKey, PlaceId, SettlementId } from './ids';
import type { BodyId, DockingPortModuleDef, ResourceId, SiteId, VehicleId } from './defs';
import type { DriveDef } from './form';
import type { SettlementAsk } from './settlement';
import type { Booking, EnterRequest, VehicleKind } from './things';
import type { Quat } from '../math/quat';
import type { Vec3, Vec3Tuple } from '../math/vec3';

/**
 * A craft as a goal names it: a goal is given before its launch, when nothing of it has an id yet.
 *  mine        the craft the goal flies                    '@' + goal id   the craft another goal flies
 *  any: carry  a craft of the settlement's owner near it with a latch that takes the load; the same one for the whole goal
 *  load        what rides in a bay of the launch (this goal's, or that of goal `of`): the bays from the launched vehicle inward
 * The executor writes the real id in its place in the record, once: `mine` and `load` when `enter` is answered, the others when
 * their task begins. Plans, bookings and every message down hold ids only.
 */
export type CraftRef = CraftId | 'mine' | `@${string}` | { any: 'carry'; of: SettlementId } | { load: string[]; of?: GoalId };
export interface PartRef {
  craft: CraftRef;
  part: string;
}

/** Any place, on the ground, on a deck, in orbit. Resolved to a frame and a point when used, never stored resolved. */
export type PlaceRef =
  | { kind: 'point'; body: BodyId; lat: number; lon: number; heading?: number }
  | { kind: 'place'; id: PlaceId }
  /** A slot of its plan, or a spot (landing place, stand) of plan or site: ids are unique in both together. */
  | { kind: 'slot'; settlement: SettlementId; slot: string }
  | { kind: 'port'; key: PartRef }
  /** Beside or on a craft, metres in its root part's axes; `drive`: a strip of its form (deck, berth, stand). */
  | { kind: 'craft'; craft: CraftRef; offset?: Vec3Tuple; drive?: string }
  /** A strip on the ground: an earthwork of a site with markings (runway, taxiway, road), landed on or left from this end. */
  | { kind: 'strip'; site: SiteId; id: string; from: 'start' | 'end' };

/** What the player wants. The way there follows from the vehicle: 'reach' drives, sails, taxis, flies or lands. */
export type Goal =
  | { kind: 'orbit'; body: BodyId; pe: number; ap: number; plane: 'any' | { incl: number; node?: number } | { of: CraftRef } }
  /** `height`: m over the ground, for pass and hold. */
  | { kind: 'reach'; at: PlaceRef; speed?: number; height?: number; arrive: 'stop' | 'pass' | 'hold' }
  | { kind: 'meet'; with: CraftRef; distance: number }
  /** `own` absent: the port the slot's `join` names on what is carried, else the free port that fits. */
  | { kind: 'dock'; with: PlaceRef; own?: PartRef }
  | { kind: 'undock'; own: PartRef }
  | { kind: 'load'; craft: CraftRef }
  /** Into a slot: on the ground set down, anchored, joined; in orbit docked, or for a slot without `join` brought to the plan's orbit and filled. */
  | { kind: 'place'; craft: CraftRef; slot: PlaceRef; join: boolean }
  | { kind: 'pump'; from: CraftRef; to: CraftRef; resource: ResourceId; kg: number | 'full' }
  | { kind: 'hold'; seconds: number | null }
  /** Back to the live clock. It is not "back to Earth". */
  | { kind: 'home' }
  /** An unmanned craft nobody needs any more gets itself out of the way for good: off the port, clear, down into the air or onto empty ground. */
  | { kind: 'dispose' };

/** A goal with the craft that does it: a journey over several vehicles is a list of these. */
export interface Task {
  craft: CraftRef;
  goal: Goal;
}

export type Primitive = 'powered' | 'coast' | 'path' | 'contact' | 'configure';

/** Bounds a state must lie in, in `frame`. Absent = free. */
export interface Envelope {
  frame: FrameRef;
  distance?: [number, number];
  offAxis?: number;
  closing?: [number, number];
  speed?: [number, number];
  climb?: [number, number];
  rate?: number;
  angle?: number;
  height?: [number, number];
  pressure?: [number, number];
  engines?: 'off' | 'ready' | 'burning';
  landed?: boolean;
}

/** Checked at 30 Hz while the leg flies. True = the leg may not go on. */
export interface Guard {
  id: string;
  /**
   * Quantity by name from `PlanView`, and the limit it may not pass. 'thrust': what the lit engines give, as a share of what they would
   * give at the lever they are asked for; 1 while nothing is asked. 'periapsis': m over the reference radius. A name that is no quantity
   * of the view ends the goal: nobody may believe a limit is watched that is not.
   */
  of: string;
  over?: number;
  under?: number;
  /** Seconds it must last. */
  for: number;
  /** plan: plan again. abort: fly `Leg.abort` first. safe: stop in a safe state and say so. */
  then: 'plan' | 'abort' | 'safe';
  say: string;
}

export interface Spread {
  mean: number;
  sigma: number;
}

/** Data, shown to the player, stored with the goal. */
export interface Leg {
  /** Model of src/plan/legs. */
  kind: string;
  /** Channel groups of the station it cannot do without. */
  needs: string[];
  /** Where it leads: the page loads that ground and those looks early. */
  at: PlaceRef | null;
  primitive: Primitive;
  params: Record<string, unknown>;
  entry: Envelope;
  exit: Envelope;
  guards: Guard[];
  abort: string | null;
  need: { dv: Spread; time: number; ignitions: number; kg: Record<string, number> };
  /** warp: may be skipped at speed. until: tick the leg waits for. */
  clock: { warp: boolean; until: number | null };
  odds: number;
  say: { now: string; next: string };
}

export interface FlightPlan {
  goal: Goal;
  /** Tick it was made at and digest of the state it was made from: a plan is never flown from another state. */
  madeAt: number;
  from: string;
  legs: Leg[];
  total: { dv: number; reserve: number; time: number };
  odds: Odds;
  /** What the desk books before the leg that uses it. */
  books: { place: Booking['place']; span: Booking['span']; leg: number }[];
  /** Whole sentences: "needs 1,300 kg more methane", "no port that fits". */
  warnings: string[];
}

/** p is at most 0.99. `flown`, `succeeded`: the record of the weakest leg; below 5 flights the page calls the odds an estimate. */
export interface Odds {
  p: number;
  flown: number;
  succeeded: number;
  /** Leg that fails most often, and why. */
  weakest: { leg: number; why: string } | null;
}

export type PlanAnswer = { ok: true; plan: FlightPlan } | { ok: false; reason: string; missing: string[]; instead: Goal | null };

/** Everything a plan may know of its own craft. Built from a vessel in 12 us; rolled forward by `predict`. */
export interface PlanState {
  tick: number;
  craft: CraftId;
  body: BodyId;
  frame: FrameRef;
  /** Island axes about `body`. */
  r: Vec3;
  v: Vec3;
  q: Quat;
  w: Vec3;
  /** From `r` to its own place, by which it stands on a stand or a deck (the origin of its root part): in its axes, m. */
  origin: Vec3;
  /** Over the local ground or sea, m. */
  alt: number;
  landed: boolean;
  /** The craft it hangs on, by a port or in the latch of that one; without such a one the first of `loads`. */
  dockedTo: CraftId | null;
  /** Its own load: what it holds in its latches and its bays, with all that hangs on that. It is flown as a part of the craft until it is told to put it down. */
  loads: CraftId[];
  kg: number;
  /**
   * One entry per burn, [0] burns now or would burn next. propellant: kg of its full tanks; left: kg in them now; dry: kg thrown away
   * once they are empty; waste: kg thrown away if it were staged now; exhaust: m/s in vacuum. What must be dropped before anything can
   * burn is an entry with nothing left. spool, fade: s its thrust takes to come and to die away. From `kg` on: burn `left`, drop
   * `dry`, next entry.
   */
  stages: { dry: number; propellant: number; left: number; waste: number; lit: boolean; spool: number; fade: number; thrust: number; exhaust: number; ignitions: number | null; minThrottle: number }[];
  resources: Record<string, number>;
  configuration: Record<string, boolean>;
  /**
   * Set while it is joined to `dockedTo` and that is no load in its own latch, which it cannot let go of by itself: kg, stages and resources above are then those of everything joined, and these are what it has
   * once it has let go. It may still be joined to others. share: of what each entry of `stages` burns, the part out of its own tanks;
   * at, turned: its centre of mass and its axes, from those of the whole and in them.
   */
  apart?: Pick<PlanState, 'dockedTo' | 'loads' | 'kg' | 'stages' | 'resources' | 'origin' | 'apart'> & { carried: boolean; share: number[]; at: Vec3; turned: Quat };
  /**
   * Of a craft with a hull where there is a sea. held: by its lines at a quay, by its anchor, or not. quay: from its port and its starboard side
   * to the nearest pier, m; Infinity: none is near.
   */
  afloat?: { held: 'berth' | 'anchor' | null; quay: [port: number, starboard: number] };
  /** Set while its engines burn on through the next press of the stage key: kg that press throws away (a tower, a fairing), counted in the dry of `stages[0]`. */
  shell?: number;
}

/** What the craft can do, from its definition once per combination of parts. A group that is null: it does not move like that. */
export interface Capabilities {
  vehicle: VehicleId;
  kind: VehicleKind;
  /** m. below: centre of mass to the lowest contact; radius: of the sphere round everything. */
  size: { radius: number; length: number; width: number; below: number };
  ports: { key: PartKey; cls: string; mates: readonly string[]; out: Vec3Tuple; keyed: boolean; fuel: ResourceId[] }[];
  latches: { key: PartKey; item: string; accepts: string[]; carries: number }[];
  space: null | {
    /** N along +-x, +-y, +-z with all thrusters, and m/s of their exhaust. */
    rcs: [number, number, number, number, number, number];
    /** The same of those that are switched on then, while they also keep the craft from turning: far less for thrusters that all sit behind a heavy load. */
    held: [number, number, number, number, number, number];
    rcsExhaust: number;
    /** kg in the tanks those of `held` draw from: a stage has its own, which go with it. */
    rcsKg: number;
    /** rad/s^2 about x, y, z at the present mass; with the engine burning. */
    turn: Vec3Tuple;
    turnBurning: Vec3Tuple;
    /** Pa rad the weakest joint takes of pressure times angle to the airflow; Pa of pressure. */
    qAlpha: number;
    q: number;
    /** stance: m from the axis to the nearest edge between two feet; slope: rad it stands on; m/s down and sideways at the present mass. */
    legs: null | { stance: number; slope: number; sink: number; sideways: number };
    /** m; J/m^2 its ablator takes away. */
    shield: null | { diameter: number; heat: number };
    /**
     * sink: m/s at sea level under all of them; bears: m/s the part it comes down on takes from solid ground. opens: one entry per press of the
     * stage key that opens some, `stage` its number, and what they are safe under: m over the reference radius, Pa, m/s, Mach.
     */
    chutes: null | { sink: number; bears: number; opens: { stage: number; under: number; q: number; speed: number; mach: number }[] };
    /**
     * How it falls through air by itself, its shield bare and ahead. into, up: where it then moves to and where its lift points, in its axes;
     * drag, lift: m^2 at each Mach number; kg: what it weighs so. Null: it has no shield, or something still stands before it.
     */
    glide: null | { kg: number; into: Vec3Tuple; up: Vec3Tuple; mach: number[]; drag: number[]; lift: number[] };
  };
  air: null | {
    stall: number; rotate: number; approach: number; cruise: number; max: number; ceiling: number;
    glide: number; climb: number; bank: number; takeoff: number; land: number;
    hook: boolean; launchBar: boolean; floats: boolean;
    burn: number;
  };
  ground: null | {
    wheelbase: number; turnRadius: number; road: number; rough: number; grade: number; lateral: number; clearance: number;
    /** m with full tanks, and what those hold, kg; null: it burns nothing. */
    range: number; fuel: null | { id: ResourceId; kg: number };
    /** axle: m from its own place ahead to the axle it turns about; ahead, behind: m from there to its front and its back; width: m across; over: m from the ground it stands on up to its own place. */
    axle: number; ahead: number; behind: number; width: number; over: number;
  };
  sea: null | { draught: number; length: number; beam: number; max: number; stop: number; turnRadius: number; sideForce: number };
  /** What is left of it when `PlanState.stages[0]` has been dropped. Absent: nothing more comes off. */
  next?: Capabilities;
  /** What it can do once it has let go of the craft it is joined to: `PlanState.apart`. Absent when that is. */
  apart?: Capabilities;
}

/** A strip in its own frame, whatever it is made of: a deck's `DriveDef` or a runway's earthwork. */
export interface Strip {
  id: string;
  role: NonNullable<DriveDef['role']>;
  /** From its beginning to its end, m, in the axes of its part or in those that turn with the body. */
  axis: Vec3[];
  width: number;
  /** m from its beginning, and the slope of the way down to it, radians. */
  aim: number;
  glide: number;
}
/** `p`: of a strip that is landed on its aim point, of a stand its far end, of a berth its middle, of a lane its beginning; `heading` along it there, by the compass. */
export interface Resolved {
  frame: FrameRef;
  p: Vec3;
  v: Vec3;
  up: Vec3;
  heading: number | null;
  strip: Strip | null;
  moving: boolean;
  /**
   * Of a craft that stands, sails or is part of a town (`frame` is then the body, and `p`, `v`, `up` are in the axes that turn with it):
   * the part that `strip` and an offset count from, and how it lies and moves there. A set-point in the frame of this part goes with it.
   */
  deck?: { part: PartKey; at: Motion };
  /** Of a berth. out: level, from the pier to where ships lie. calm: the sheltered water round it, m, and what is left of the swell there; null: the open sea. */
  berth?: { out: Vec3; calm: { p: Vec3; inner: number; outer: number; factor: number } | null };
  /** Of a slot in orbit. by: the craft that fills it. dock: the port there, and the part of what comes that goes on it. orbit: for the first piece, that has no port to come to; m, rad. nth: so many slots of its plan stand before it in that. */
  slot?: { by: CraftId | null; dock: { host: PartKey; own: string } | null; orbit: { altitude: number; incl: number } | null; nth?: number };
}

/** A port as whoever comes to it sees it. Places and directions are in the axes of its vessel, m from the centre of mass of all of that. */
export interface SeenPort {
  key: PartKey;
  /** Class of its face, and the others that one goes on. */
  cls: string;
  mates: readonly string[];
  /** Nothing is docked to it or built on it. */
  free: boolean;
  armed: boolean;
  /** Under a fairing, or of a load that is held in a latch. */
  covered: boolean;
  /** It has caught another and draws it in. */
  soft: boolean;
  /** The port that is docked to it. */
  peer: PartKey | null;
  at: Vec3Tuple;
  out: Vec3Tuple;
  /** What a turn about `out` is counted from, and of a port that fits one way only what goes beside the other's. */
  side: Vec3Tuple;
  up: Vec3Tuple | null;
  capture: DockingPortModuleDef['capture'];
}

/** A craft as others see it, about its body. `r`, `v`: of the centre of mass of all it is joined to; `w`: rad/s in the axes `q`. */
export interface SeenCraft {
  r: Vec3;
  v: Vec3;
  q: Quat;
  w: Vec3;
  body: BodyId;
  radius: number;
  /** What it takes up of the water, about `r` and along `q`, m. Absent: it has no hull. */
  waterline?: { length: number; beam: number };
  ports: SeenPort[];
}

/** What stands or goes about its body, for whoever must not run into it. `box`: all of it is in there; its middle from `r` and half its sides, in the axes `q`, m. */
export interface SeenThing {
  r: Vec3;
  v: Vec3;
  q: Quat;
  box: { at: Vec3Tuple; half: Vec3Tuple };
  /** Somebody on their feet: nobody drives close by them. */
  person?: true;
}

/** How a craft on wheels sets out on a way and arrives. Headings by the compass, rad. */
export interface Turning {
  craft: CraftId;
  from: number;
  /** As it is to stand there, come to straight; null: as it comes. */
  to: number | null;
  /** m: it is rolling, turns no shorter than this and does not go backwards; null: it stands. */
  rolls: number | null;
}

/** What a craft that is flown by a goal is doing at another one, by the leg it flies. */
export interface Errand {
  /** That other craft. Null: nobody can say, for its plan is still being made. */
  to: CraftId | null;
  /** It goes onto a port of that; else beside it, or away. */
  docks: boolean;
  /** Tick since which it has been at that, whatever its legs. */
  since: number;
}

/** The world as an argument. No session, no clock, no request inside. */
export interface PlanWorld {
  liveTick: number;
  /** Ephemerides, gravity, rotation, air: the very object the simulation uses (`BodySystem` of src/sim/bodies, typed there). */
  system: unknown;
  ground(body: BodyId, lat: number, lon: number): { height: number; slope: number; rough: number } | null;
  /** The ground of all these places is asked for next. It changes no answer: a world that is far away has them fetched in one go. */
  expect?(body: BodyId, places: readonly { lat: number; lon: number }[]): void;
  /** Asked with a FUTURE tick for what moves: the deck at the moment of touch-down. `wait`: the slot that must be filled first; `nth`: as in `Resolved.slot`. */
  resolve(at: PlaceRef, tick: number): Resolved | { wait: string; nth?: number } | null;
  /**
   * The other craft nearest to it, within 1 km: what it must keep clear of. Not what it is joined to by that state (`dockedTo`, `loads`; with
   * `apart` alone, all of them); but one it is to have let go of by then, though they are joined now.
   */
  near(s: PlanState): CraftId | null;
  /** One craft of each other vessel whose middle is within `reach`, m, of that of this one. errand: null where no goal flies it, or to no craft. */
  around(craft: CraftId, tick: number, reach: number): { craft: CraftId; errand: Errand | null }[];
  craft(id: CraftId, tick: number): SeenCraft | null;
  /** Whether nothing stands, lies or is remembered within `distance`, m, of a place on the ground: no town, no craft, no footprints. */
  empty(body: BodyId, lat: number, lon: number, distance: number): boolean;
  /** Pads, ports, slots, strips and landing places not held by somebody else. */
  free(at: PlaceRef, span: Booking['span']): boolean;
  record(leg: string, vehicle: string): { flown: number; succeeded: number; dvBias: number; dvSigma: number };
  /**
   * Along roads or taxiways, over open ground to them and off them again, or over water. All in the axes that turn with the body, the ends
   * as they were asked for. widths: of the paving at each point, m; 0: open ground. unseen: m of it over ground or water that is not in yet
   * in full, felt by the coarse map alone: whoever goes there asks again on the way. why: one sentence for the player.
   * `as`: for what turns on wheels, as it stands or goes there. Its turns are then part of the way, which keeps to the right of a road and
   * leads round craft that stand about; the ends are places of the axle it turns about. back: whether it goes backwards from each point to
   * the next. rough: m by which the ground from each point to the next is off even, by its stones and hollows; 0 on a paving. loose: it gives way
   * under a wheel there. slides: so does the stand it goes to, and on a slope: whoever stops before it slides aside when they go on.
   */
  route(use: 'taxi' | 'road' | 'sea', body: BodyId, from: Vec3, to: Vec3, caps: Capabilities, as?: Turning): { points: Vec3[]; widths: number[]; unseen: number; back?: boolean[]; rough?: number[]; loose?: boolean[]; slides?: boolean } | { why: string };
  /** From each of these places to the nearest thing built that is in the way of that use, or `most`, m; 0: it stands there. */
  room(use: 'taxi' | 'road' | 'sea', body: BodyId, places: readonly Vec3[], most: number): number[];
}

/** The planner: pure, whole, called again at every engage, failed guard, leg end and change of goal. */
export type Plan = (state: PlanState, caps: Capabilities, world: PlanWorld, goal: Goal, now: number) => PlanAnswer;

/** What a leg in flight sees at 30 Hz. */
export interface PlanView {
  tick: number;
  state: PlanState;
  caps: Capabilities;
  drivers: readonly Driver[];
  /** NaN: there is no such quantity. */
  value(name: string): number;
  /** Any craft as it is at this tick, its own among them. */
  craft(id: CraftId): SeenCraft | null;
  /** What may be within `reach` m of it: craft, but for itself and what it is joined to, and people who sit in none. Absent: nobody looks out for it. */
  about?(reach: number): Iterable<SeenThing>;
}

/**
 * `again`: it goes on, and a new plan is to take its place as soon as there is one. `no`: it leads nowhere, and why in one sentence. The
 * first time another way is looked for, the second time the goal fails with that.
 */
export type LegEnd = 'going' | 'again' | 'done' | { no: string };

export interface LegModel {
  readonly kind: string;
  /** Begun so often for one task and still not there, it gets no further. */
  readonly tries?: number;
  applies(s: PlanState, caps: Capabilities, w: PlanWorld): string | null;
  predict(s: PlanState, leg: Leg, w: PlanWorld, noise?: () => number): { after: PlanState; need: Leg['need'] };
  /** The 30 Hz law. Its memory is thrown away with the leg. */
  fly(leg: Leg): { step(view: PlanView, out: LegOutput): LegEnd };
}

/** A leg moves the craft exactly as a hand does: channels, set-points and actions of the station. */
export interface LegOutput {
  channels: Record<string, number>;
  /** Named at every step for as long as they hold: what a step does not name any more is taken away. In what the pilot says to a station that is a value of NaN. */
  setPoints: SetPoint[];
  acts: { action: string; arg: ActionArg }[];
  time: TimeWish | null;
  /** On the step card in place of the leg's own words. */
  say?: string;
  /** What it turns to: an axis of the craft, and where that is to point. For whoever shows the way; the sticks are in `channels`. */
  aims?: { axis: Vec3Tuple; dir: Vec3Tuple };
  /** What only the books of a place can do, asked in the name of whoever gave the goal. */
  ask?: { settlement: SettlementId; op: Extract<SettlementAsk, { op: 'fill' }> };
}
export type TimeWish = { kind: 'jump'; tick: number } | { kind: 'rate'; rate: number } | { kind: 'home' } | { kind: 'park'; untilUpMs: number | null };

/** Document `goal`: about 600 B, written in the same batch as the ship it flies. */
export interface GoalRecord {
  format: 1;
  id: GoalId;
  owner: AccountId;
  /** How it begins when there is no craft yet: a launch from a pad, a stand, a slot. */
  enter: EnterRequest | null;
  craft: CraftId | null;
  tasks: Task[];
  /** Index of the task under way. */
  task: number;
  /** Goals that must be done before this one begins. */
  after: GoalId[];
  /** Up-time it was given at. */
  at: number;
  /** waiting: for a turn, a goal of `after`, a booking or its time. */
  state: 'waiting' | 'flying' | 'held' | 'done' | 'failed';
  heldBy: 'hand' | 'owner' | 'plan' | null;
  /** When something must next be done for it: what may wake a sleeping server. Null = nothing by itself. */
  dueUpMs: number | null;
  /** One sentence for the owner, always set when held or failed. */
  reason: string | null;
  /** The leg in progress, to say what is happening; never resumed from. */
  leg: { kind: string; say: string; endsAt: number | null } | null;
  /** soon: own clock, jumps over coasts, then home. live: waits its coasts on the live clock, parked. */
  coast: 'soon' | 'live';
  /** What the flight taught: thrust factor, drag factor. */
  learned: Record<string, number>;
  failures: number;
  /** Up-time after which it is given up. Every goal ends. */
  endsUpMs: number;
  version: number;
}

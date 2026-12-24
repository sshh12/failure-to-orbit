/**
 * Codecs of the parts the messages share: vectors, controls, targets, clocks and the view models of the
 * lead's section of net.ts, the rules document, seats and subscriptions.
 *
 * Each `enumOf` list below is exhaustive over its type, checked at compile time (`exhaustive`): a member
 * added to a contract union fails to compile here until it has a wire code. Lists are append-only: the
 * index is the code.
 */
import type { SasMode, SasTargetMode } from '@/core/contracts/controls';
import type {
  AssemblyCraftView,
  AssemblyView,
  ClockKind,
  ClockMember,
  ClockState,
  Conjunction,
  ExpiryView,
  FeedEvent,
  LaunchDelay,
  LendPolicy,
  MovedShip,
  PadClass,
  PadState,
  BoardAccess,
  Prompt,
  RemovedShip,
  PilotPlace,
  RosterEntry,
  ShipDamage,
  ShipRecord,
  TargetRef,
  TimeLimit,
  TimeLimitKind,
  TimeOffer,
  TimeProposal,
  UniverseRules,
  WireBlob,
  WireControls,
  WireControlState,
} from '@/core/contracts/net';
import type { Presence } from '@/core/contracts/net';
import { DEFAULT_UNIVERSE_RULES, WIRE_RANGES } from '@/core/contracts/net';
import type { SeatResult, SpawnRequest, SpawnSlot, Subscriptions } from '@/core/contracts/session';
import type { Quat } from '@/core/math/quat';
import type { Vec3 } from '@/core/math/vec3';
import type { ByteReader, ByteWriter } from '../bytes';
import { FrameVec3, WireEncodeError } from '../bytes';
import {
  array,
  unsent,
  axis8,
  name as clientName,
  ranged,
  blob,
  bool,
  enumOf,
  f32,
  f64,
  id,
  nullable,
  opt,
  struct,
  text,
  tick,
  u8,
  uint,
  union,
  type Codec,
  type Gen,
} from '../schema';

/** Compile-time check that a list names every member of a union: `exhaustive<U>()(list)`. */
export function exhaustive<U extends string>() {
  return <L extends readonly U[]>(list: L & ([Exclude<U, L[number]>] extends [never] ? unknown : { missing: Exclude<U, L[number]> })): readonly U[] => list;
}

// ------------------------------------------------------------------------------------------- geometry

export const vec3: Codec<Vec3> = struct<Vec3>({ x: f64, y: f64, z: f64 });
export const vec3f32: Codec<Vec3> = struct<Vec3>({ x: f32, y: f32, z: f32 });
export const quat64: Codec<Quat> = struct<Quat>({ x: f64, y: f64, z: f64, w: f64 });
export const quat32: Codec<Quat> = struct<Quat>({ x: f32, y: f32, z: f32, w: f32 });

// -------------------------------------------------------------------------------------------- handles

/** A string written as a handle of the writer's string table. */
export const handle: Codec<string> = {
  min: 1,
  write(w, v) {
    if (typeof v !== 'string') throw new WireEncodeError(`handle: ${String(v)} is not a string`);
    if (!w.table) throw new WireEncodeError('handle: the writer has no string table');
    w.varUint(w.table.handleOf(v));
  },
  read(r) {
    const h = r.varUint();
    if (r.failed) return '';
    const s = r.table?.lookup(h);
    if (s === undefined) {
      r.fail('unknownHandle');
      return '';
    }
    return s;
  },
  random: (g) => g.id(10),
};

/** A nullable string as a handle, 0 standing for null (one byte cheaper than a flag). */
export const handleOrNull: Codec<string | null> = {
  min: 1,
  write(w, v) {
    if (v === null) w.varUint(0);
    else handle.write(w, v);
  },
  read(r) {
    const h = r.varUint();
    if (r.failed || h === 0) return null;
    const s = r.table?.lookup(h);
    if (s === undefined) {
      r.fail('unknownHandle');
      return null;
    }
    return s;
  },
  random: (g) => (g.chance(0.3) ? null : g.id(10)),
};

// ------------------------------------------------------------------------------------------- controls

/** Every SAS mode, with the v2 target modes (which join `SasMode` in sub-wave 3.2). */
export const SAS_MODE_LIST = exhaustive<SasMode | SasTargetMode>()([
  'stability',
  'prograde',
  'retrograde',
  'normal',
  'antinormal',
  'radialOut',
  'radialIn',
  'maneuver',
  'target',
  'antiTarget',
  'portAlign',
] as const);
export const sasMode = enumOf<SasMode | SasTargetMode>(SAS_MODE_LIST);

const unitF32: Codec<Vec3> = vec3f32;

/** The seven control bytes: throttle u8, then pitch, yaw, roll, tx, ty, tz as -127..127. */
export function writeControls(w: ByteWriter, c: WireControls): void {
  u8.write(w, c.throttle);
  axis8.write(w, c.pitch);
  axis8.write(w, c.yaw);
  axis8.write(w, c.roll);
  axis8.write(w, c.tx);
  axis8.write(w, c.ty);
  axis8.write(w, c.tz);
}

export function readControls(r: ByteReader, out: WireControls): void {
  out.throttle = r.u8();
  out.pitch = axis8.read(r);
  out.yaw = axis8.read(r);
  out.roll = axis8.read(r);
  out.tx = axis8.read(r);
  out.ty = axis8.read(r);
  out.tz = axis8.read(r);
}

export function randomControls(g: Gen): WireControls {
  return { throttle: g.int(0, 255), pitch: g.int(-127, 127), yaw: g.int(-127, 127), roll: g.int(-127, 127), tx: g.int(-127, 127), ty: g.int(-127, 127), tz: g.int(-127, 127) };
}

/** A SAS hold direction is a unit vector (to `WIRE_RANGES.unitTolerance`). */
export function isUnit(v: { x: number; y: number; z: number }): boolean {
  return Math.abs(Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z) - 1) <= WIRE_RANGES.unitTolerance;
}

/** A random unit vector of float32 values. */
export function randomUnitF32(g: Gen): Vec3 {
  for (;;) {
    const x = g.next() * 2 - 1;
    const y = g.next() * 2 - 1;
    const z = g.next() * 2 - 1;
    const n = Math.sqrt(x * x + y * y + z * z);
    if (n > 0.1) return { x: Math.fround(x / n), y: Math.fround(y / n), z: Math.fround(z / n) };
  }
}

const CS_SAS = 1;
const CS_RCS = 2;
const CS_FINE = 4;
/** Bits of the axis mask: one per control axis (throttle, pitch, yaw, roll, tx, ty, tz), then the hold. */
const AXIS_HOLD = 0x80;
/** The SAS mode index sits above the three flag bits of the second byte. */
const MODE_SHIFT = 3;
/** The top bit of the flag byte: the velocity reference is the surface (else the orbit). */
const CS_SURFACE = 0x80;
if (SAS_MODE_LIST.length > 16) throw new Error('controlState: the SAS modes no longer fit beside the velocity reference in the packed byte');

/**
 * Applied control state, packed (review of the sizes, 2026-11-17): an axis mask (bit i: axis i is non-zero, in
 * the order throttle, pitch, yaw, roll, tx, ty, tz; bit 7: a hold vector follows), the non-zero axes only
 * (throttle u8, the others -127..127), one byte of flags (SAS, RCS, fine) and SAS mode index, then the hold
 * vector. A pilot steering on two axes costs 4 bytes instead of 9.
 */
export const controlState: Codec<WireControlState> = {
  min: 2,
  write(w, v) {
    const t = v.throttle, p = v.pitch, y = v.yaw, r = v.roll, x = v.tx, yy = v.ty, z = v.tz;
    const mask = (t !== 0 ? 1 : 0) | (p !== 0 ? 2 : 0) | (y !== 0 ? 4 : 0) | (r !== 0 ? 8 : 0) | (x !== 0 ? 16 : 0) | (yy !== 0 ? 32 : 0) | (z !== 0 ? 64 : 0) | (v.sasHold ? AXIS_HOLD : 0);
    w.u8(mask);
    if (mask & 1) u8.write(w, t);
    if (mask & 2) axis8.write(w, p);
    if (mask & 4) axis8.write(w, y);
    if (mask & 8) axis8.write(w, r);
    if (mask & 16) axis8.write(w, x);
    if (mask & 32) axis8.write(w, yy);
    if (mask & 64) axis8.write(w, z);
    const mode = SAS_MODE_LIST.indexOf(v.sasMode);
    if (mode < 0) throw new WireEncodeError(`sasMode: ${String(v.sasMode)} is not a SAS mode`);
    if (v.velocityReference !== 'surface' && v.velocityReference !== 'orbit') throw new WireEncodeError(`velocityReference: ${String(v.velocityReference)}`);
    w.u8((v.sasEnabled ? CS_SAS : 0) | (v.rcsEnabled ? CS_RCS : 0) | (v.fineControl ? CS_FINE : 0) | (mode << MODE_SHIFT) | (v.velocityReference === 'surface' ? CS_SURFACE : 0));
    if (v.sasHold) {
      if (!isUnit(v.sasHold)) throw new WireEncodeError('sasHold: not a unit vector');
      unitF32.write(w, v.sasHold);
    }
  },
  read(r) {
    const out = {} as WireControlState;
    readControlStateInto(r, out);
    return out;
  },
  random(g) {
    return { ...randomControls(g), sasEnabled: g.chance(0.5), rcsEnabled: g.chance(0.5), fineControl: g.chance(0.5), sasMode: g.pick(SAS_MODE_LIST), velocityReference: g.chance(0.5) ? 'surface' : 'orbit', sasHold: g.chance(0.5) ? randomUnitF32(g) : null };
  },
};

/** Read a control state into an existing object (no allocation when it already holds a hold vector). */
export function readControlStateInto(r: ByteReader, out: WireControlState): void {
  const mask = r.u8();
  // A present axis is never 0 (the canonical form leaves it out).
  out.throttle = mask & 1 ? r.u8() : 0;
  out.pitch = mask & 2 ? axis8.read(r) : 0;
  out.yaw = mask & 4 ? axis8.read(r) : 0;
  out.roll = mask & 8 ? axis8.read(r) : 0;
  out.tx = mask & 16 ? axis8.read(r) : 0;
  out.ty = mask & 32 ? axis8.read(r) : 0;
  out.tz = mask & 64 ? axis8.read(r) : 0;
  if (((mask & 1) && out.throttle === 0) || ((mask & 2) && out.pitch === 0) || ((mask & 4) && out.yaw === 0) || ((mask & 8) && out.roll === 0) || ((mask & 16) && out.tx === 0) || ((mask & 32) && out.ty === 0) || ((mask & 64) && out.tz === 0)) r.fail('badValue');
  const flags = r.u8();
  const mode = (flags & ~CS_SURFACE) >> MODE_SHIFT;
  out.velocityReference = flags & CS_SURFACE ? 'surface' : 'orbit';
  if (mode >= SAS_MODE_LIST.length) r.fail('badEnum');
  out.sasEnabled = (flags & CS_SAS) !== 0;
  out.rcsEnabled = (flags & CS_RCS) !== 0;
  out.fineControl = (flags & CS_FINE) !== 0;
  out.sasMode = SAS_MODE_LIST[mode] ?? 'stability';
  if (mask & AXIS_HOLD) {
    const h = out.sasHold ?? new FrameVec3();
    r.vec3f32Into(h);
    if (!r.failed && !isUnit(h)) r.fail('badValue');
    out.sasHold = h;
  } else out.sasHold = null;
}

// ------------------------------------------------------------------------------------------- blobs

/** Largest blob a message carries (an island state, a vessel). */
export const MAX_BLOB_BYTES = 6 * 1024 * 1024;

export const wireBlob: Codec<WireBlob> = {
  min: 3,
  write(w, v) {
    if (v.encoding !== 'raw' && v.encoding !== 'deflate-raw') throw new WireEncodeError('blob: unknown encoding');
    if (v.encoding === 'raw' && v.rawLength !== v.bytes.length) throw new WireEncodeError('blob: a raw blob has rawLength = bytes.length');
    w.u8(v.encoding === 'raw' ? 0 : 1);
    if (v.encoding === 'deflate-raw') uint.write(w, v.rawLength);
    blob(MAX_BLOB_BYTES).write(w, v.bytes);
  },
  read(r) {
    const e = r.u8();
    if (e > 1) {
      r.fail('badEnum');
      return { encoding: 'raw', rawLength: 0, bytes: new Uint8Array(0) };
    }
    const rawLength = e === 1 ? r.varUint() : -1;
    const bytes = r.blob(MAX_BLOB_BYTES);
    if (e === 1 && rawLength > MAX_BLOB_BYTES * 16) r.fail('badLength');
    return { encoding: e === 0 ? 'raw' : 'deflate-raw', rawLength: e === 0 ? bytes.length : rawLength, bytes };
  },
  random(g) {
    const bytes = blob(64).random(g);
    return g.chance(0.5) ? { encoding: 'raw', rawLength: bytes.length, bytes } : { encoding: 'deflate-raw', rawLength: g.int(0, 100000), bytes };
  },
};

// --------------------------------------------------------------------------------------------- targets

export const targetRef: Codec<TargetRef> = union<TargetRef, 'kind'>('kind', {
  body: { id },
  vessel: { id },
  port: { vesselId: id, portId: id },
});

// ---------------------------------------------------------------------------------------------- policy

const helmPolicy: Codec<LendPolicy['helm']> = {
  min: 1,
  write(w, v) {
    if (v === 'owner') w.u8(0);
    else if (v === 'crew') w.u8(1);
    else {
      w.u8(2);
      array(id, 256).write(w, v);
    }
  },
  read(r) {
    const k = r.u8();
    if (k === 0) return 'owner';
    if (k === 1) return 'crew';
    if (k !== 2) {
      r.fail('badEnum');
      return 'owner';
    }
    return array(id, 256).read(r);
  },
  random: (g) => (g.chance(0.33) ? 'owner' : g.chance(0.5) ? 'crew' : array(id, 256).random(g)),
};

export const lendPolicy: Codec<LendPolicy> = struct<LendPolicy>({ lendAttitude: bool, lendEngines: bool, lendPropellant: bool, helm: helmPolicy });
export const lendPolicyPatch: Codec<Partial<LendPolicy>> = struct<Partial<LendPolicy>>({
  lendAttitude: opt(bool),
  lendEngines: opt(bool),
  lendPropellant: opt(bool),
  helm: opt(helmPolicy),
});

// ---------------------------------------------------------------------------------------------- clocks

const CLOCK_KINDS = exhaustive<ClockKind>()(['live', 'cohort', 'private', 'shared'] as const);
const LIMIT_KINDS = exhaustive<TimeLimitKind>()(['physics', 'altitude', 'launchRange', 'event', 'encounter', 'members', 'carryLimit', 'leadCap', 'held'] as const);

export const timeLimit: Codec<TimeLimit> = struct<TimeLimit>({
  kind: enumOf(LIMIT_KINDS),
  text,
  vesselIds: array(id, 64),
  accountIds: array(id, 64),
});

export const clockMember: Codec<ClockMember> = struct<ClockMember>({
  accountId: id,
  callsign: id,
  vesselId: id,
  bound: bool,
  requestedRate: f64,
  accepted: bool,
  idle: bool,
});

export const timeProposal: Codec<TimeProposal> = struct<TimeProposal>({
  id,
  kind: enumOf(['rate', 'advance', 'home'] as const),
  fromAccountId: id,
  fromCallsign: id,
  rate: nullable(f64),
  toTick: nullable(tick),
  expiresUpMs: f64,
});

type PendingRate = NonNullable<ClockState['pending']>;
const clockFields = struct<ClockState>({
  id,
  kind: enumOf(CLOCK_KINDS),
  tick0: tick,
  anchorUpMs: f64,
  rate: f64,
  untilTick: nullable(tick),
  limitedBy: nullable(timeLimit),
  members: array(clockMember, 256),
  proposals: array(timeProposal, 64),
  // Protocol 11: the pending change of rate, appended.
  pending: nullable(struct<PendingRate>({ tick, upMs: f64, rate: f64 })),
});

/**
 * What of a clock's schedule contradicts itself, or null (protocol 11): A PENDING CHANGE OF RATE lies at or after the
 * schedule's anchor - its tick at or after `tick0`, its up-time at or after `anchorUpMs` - and its rate is 0 or more (the
 * closed form of `clockTickAt` reads the change from there on and never goes back).
 */
function clockFault(c: ClockState): string | null {
  const p = c.pending;
  if (p === null) return null;
  if (p.tick < c.tick0 || p.upMs < c.anchorUpMs) return `a pending change of rate at tick ${p.tick}, up ${p.upMs} ms, before the schedule's anchor (tick ${c.tick0}, up ${c.anchorUpMs} ms)`;
  if (p.rate < 0) return `a pending change to rate ${p.rate}`;
  return null;
}

/** A clock: its fields, and the refusal of a schedule that contradicts itself (the encoder throws, the decoder fails with 'badValue'). */
export const clockState: Codec<ClockState> = {
  min: clockFields.min,
  write(w, v) {
    clockFields.write(w, v);
    const fault = clockFault(v);
    if (fault !== null) throw new WireEncodeError(fault);
  },
  read(r) {
    const c = clockFields.read(r);
    if (!r.failed && clockFault(c) !== null) r.fail('badValue');
    return c;
  },
  random(g) {
    const c = clockFields.random(g);
    // (A pending change lies after the anchor: a lead of up to 10 s of up-time and its ticks at the rate before it.)
    if (c.pending !== null) {
      const lead = g.int(0, 10_000);
      const at = c.tick0 + Math.floor((Math.max(0, Math.min(c.rate, 1e6)) * 120 * lead) / 1000);
      c.pending = { tick: Number.isSafeInteger(at) ? at : c.tick0, upMs: c.anchorUpMs + lead, rate: Math.abs(c.pending.rate) };
    }
    return c;
  },
};

export const timeOffer: Codec<TimeOffer> = union<TimeOffer, 'kind'>('kind', {
  jump: { toTick: tick, toClockId: nullable(id), vesselId: nullable(id), inPhase: bool, label: text },
  hold: { label: text },
  askAdvance: { vesselId: id, label: text },
  meet: { accountId: id, atTick: tick, label: text },
  link: { accountId: id, label: text },
  follow: { accountId: id, label: text },
  // `toClockId` (protocol 7): always on the wire, and stated by every producer (the member's `?` is gone).
  rejoin: { toTick: tick, toClockId: id, label: text },
});

export const conjunction: Codec<Conjunction> = struct<Conjunction>({
  otherVesselId: id,
  tick,
  distance: f64,
  relSpeed: f64,
  severity: enumOf(['encounter', 'warning'] as const),
});

// ----------------------------------------------------------------------------------------- view models

export const PAD_CLASSES = exhaustive<PadClass>()(['light', 'medium', 'heavy'] as const);
export const padClass = enumOf<PadClass>(PAD_CLASSES);

export const boardAccess = enumOf(exhaustive<BoardAccess>()(['owner', 'crew', 'anyone'] as const));

export const padState: Codec<PadState> = struct<PadState>({
  siteId: id,
  padId: id,
  class: padClass,
  state: enumOf(['free', 'reserved', 'occupied', 'prepared', 'safing', 'closed'] as const),
  range: enumOf(['open', 'count', 'hot', 'safing'] as const),
  rangeFromTick: nullable(tick),
  vehicleId: nullable(id),
  access: nullable(boardAccess),
  accountId: nullable(id),
  callsign: nullable(id),
  vesselId: nullable(id),
  freeAtTick: nullable(tick),
  nextLiveTick: nullable(tick),
  nextCohortTick: nullable(tick),
});

export const expiryView: Codec<ExpiryView> = struct<ExpiryView>({ atWallMs: nullable(f64), rule: id, reasonText: text, protectedBy: nullable(id) });

const PRESENCES = exhaustive<Presence>()(['solid', 'recordedEcho', 'projectedEcho'] as const);

const DAMAGE_CAUSES = exhaustive<ShipDamage['cause']>()(['burnedUp', 'collision', 'impact', 'destroyed'] as const);

export const shipRecord: Codec<ShipRecord> = struct<ShipRecord>({
  craftId: id,
  vesselId: id,
  name: text,
  vehicleId: id,
  isAssembly: bool,
  members: array(id, 64),
  situation: text,
  bodyId: id,
  orbit: nullable(struct<NonNullable<ShipRecord['orbit']>>({ apoapsisAltitude: f64, periapsisAltitude: f64, inclination: f64 })),
  surface: nullable(struct<NonNullable<ShipRecord['surface']>>({ latitude: f64, longitude: f64 })),
  crew: uint,
  deltaVRemaining: f64,
  lastFlownWallMs: f64,
  expiry: expiryView,
  nodesSaved: uint,
  sessionState: enumOf(['idle', 'flownHere', 'flownElsewhere', 'flownByOther'] as const),
  flownBy: nullable(id),
  headTick: tick,
  presence: enumOf(PRESENCES),
  // `liftoffTick` (protocol 7): always on the wire, a nullable tick, and stated by every producer.
  liftoffTick: nullable(tick),
  padUntilTick: nullable(tick),
  damaged: nullable(struct<ShipDamage>({ cause: enumOf(DAMAGE_CAUSES), wallMs: f64 })),
});

const LAUNCH_DELAY_KINDS = exhaustive<LaunchDelay['kind']>()(['padOccupied', 'stayExtended', 'padWithdrawn'] as const);
/** Why a launch-queue estimate grew: the kind (1 byte) and the seconds it adds (a finite float64, not negative). */
export const launchDelay: Codec<LaunchDelay> = struct<LaunchDelay>({ kind: enumOf(LAUNCH_DELAY_KINDS), seconds: ranged(0, Number.MAX_VALUE) });

const REMOVED_REASONS = exhaustive<RemovedShip['reason']>()(['expired', 'limit', 'pressure', 'rolledBack', 'recovered', 'lost', 'burnedUp', 'impact', 'collision', 'crewLost', 'destroyed', 'unreadable'] as const);
/** A craft removed while its owner was away: three ids, the owner's name for it (at most `WIRE_RANGES.maxNameBytes`), the reason (1 byte), the wall time, whether it can be boarded. */
export const removedShip: Codec<RemovedShip> = struct<RemovedShip>({
  craftId: id,
  vesselId: id,
  name: clientName,
  vehicleId: id,
  reason: enumOf(REMOVED_REASONS),
  removedWallMs: f64,
  boardable: bool,
});

/** A craft the range moved while its owner was away (protocol 6): four ids, the owner's name for it, how far it was moved (a finite float64, not negative), the wall time. */
export const movedShip: Codec<MovedShip> = struct<MovedShip>({
  craftId: id,
  vesselId: id,
  name: clientName,
  vehicleId: id,
  awayFromVesselId: id,
  distance: ranged(0, Number.MAX_VALUE),
  movedWallMs: f64,
});

type PortView = AssemblyCraftView['ports'][number];
const portView: Codec<PortView> = struct<PortView>({
  portId: id,
  portType: id,
  state: enumOf(['disabled', 'ready', 'occupied', 'soft', 'hard', 'cooldown'] as const),
  armed: bool,
  peerCraftId: nullable(id),
});

export const assemblyCraftView: Codec<AssemblyCraftView> = struct<AssemblyCraftView>({
  craftId: id,
  name: text,
  vehicleId: id,
  ownerId: nullable(id),
  ownerCallsign: nullable(id),
  attended: bool,
  seniority: uint,
  policy: lendPolicy,
  ports: array(portView, 64),
});

type HelmView = AssemblyView['helm'];
export const assemblyView: Codec<AssemblyView> = struct<AssemblyView>({
  vesselId: id,
  crafts: array(assemblyCraftView, 64),
  links: array(struct<{ a: string; b: string }>({ a: id, b: id }), 128),
  anchorCraftId: id,
  helm: struct<HelmView>({
    accountId: nullable(id),
    callsign: nullable(id),
    craftId: id,
  }),
});

const PILOT_PLACES = exhaustive<PilotPlace>()(['menu', 'pad', 'landed', 'atmosphere', 'suborbital', 'orbit', 'escape'] as const);
export const rosterEntry: Codec<RosterEntry> = struct<RosterEntry>({
  accountId: id,
  callsign: id,
  place: enumOf(PILOT_PLACES),
  vesselId: nullable(id),
  shipName: nullable(text),
  vehicleId: nullable(id),
  bodyId: nullable(id),
  siteId: nullable(id),
  clockId: nullable(id),
  timeOffset: tick,
  aboard: bool,
});

const FEED_KINDS = exhaustive<FeedEvent['kind']>()(['online', 'launch', 'orbit', 'docked', 'undocked', 'collision', 'landing', 'splashdown', 'removed', 'rules', 'notice', 'quick'] as const);
export const feedEvent: Codec<FeedEvent> = struct<FeedEvent>({
  id,
  wallMs: f64,
  tick: nullable(tick),
  kind: enumOf(FEED_KINDS),
  text,
  vesselIds: array(id, 32),
  callsigns: array(id, 32),
  provisional: bool,
});

const PROMPT_KINDS = exhaustive<Prompt['kind']>()(['invite', 'warpProposal', 'advanceRequest', 'meet', 'link', 'abandonChoice', 'notice'] as const);
export const prompt: Codec<Prompt> = struct<Prompt>({
  id,
  kind: enumOf(PROMPT_KINDS),
  fromCallsign: nullable(id),
  text,
  expiresUpMs: nullable(f64),
  onExpire: enumOf(['accept', 'decline', 'none'] as const),
});

// ----------------------------------------------------------------------------------- seats, subscriptions

export const spawnSlot: Codec<SpawnSlot> = union<SpawnSlot, 'kind'>('kind', {
  live: {},
  cohort: { tick },
  clock: { clockId: id },
});

// (`mission`: the contract's own words are "a network session ignores it today": the wire does not carry it, so no
// byte and no layout changes with the member; `unsent` in ./schema.ts says what becomes of it the day it does.)
export const spawnRequest: Codec<SpawnRequest> = struct<SpawnRequest>({ vehicleId: id, site: id, pad: id, slot: spawnSlot, name: clientName, mission: unsent<string>() });

type SeatAlternative = Extract<SeatResult, { ok: false }>['alternative'];
const seatAlternative: Codec<SeatAlternative> = {
  min: 1,
  write(w, v) {
    if (v === null) w.u8(0);
    else if ('clockId' in v) {
      w.u8(1);
      id.write(w, v.clockId);
    } else {
      w.u8(2);
      id.write(w, v.site);
      id.write(w, v.pad);
      spawnSlot.write(w, v.slot);
    }
  },
  read(r) {
    const k = r.u8();
    if (k === 0) return null;
    if (k === 1) return { clockId: id.read(r) };
    if (k === 2) return { site: id.read(r), pad: id.read(r), slot: spawnSlot.read(r) };
    r.fail('badEnum');
    return null;
  },
  random(g) {
    const k = g.int(0, 2);
    if (k === 0) return null;
    if (k === 1) return { clockId: g.id(8) };
    return { site: g.id(8), pad: g.id(4), slot: spawnSlot.random(g) };
  },
};

export const seatResult: Codec<SeatResult> = {
  min: 2,
  write(w, v) {
    if (v.ok) {
      w.u8(1);
      id.write(w, v.vesselId);
      nullable(id).write(w, v.clockId);
    } else {
      w.u8(0);
      text.write(w, v.reason);
      seatAlternative.write(w, v.alternative);
    }
  },
  read(r) {
    const ok = r.u8();
    if (ok === 1) return { ok: true, vesselId: id.read(r), clockId: nullable(id).read(r) };
    if (ok !== 0) r.fail('badEnum');
    return { ok: false, reason: text.read(r), alternative: seatAlternative.read(r) };
  },
  random: (g) => (g.chance(0.5) ? { ok: true, vesselId: g.id(10), clockId: g.chance(0.3) ? null : g.id(6) } : { ok: false, reason: g.str(20), alternative: seatAlternative.random(g) }),
};

export const subscriptions: Codec<Subscriptions> = struct<Subscriptions>({
  censusBodies: opt(array(id, 64)),
  relevantDistance: opt(ranged(0, WIRE_RANGES.relevantDistanceMax)),
  padSites: opt(array(id, 64)),
  worldlineOf: opt(nullable(id)),
});

// ----------------------------------------------------------------------------------------------- rules

type R = UniverseRules;
type PadLimits = R['pads']['classLimits']['light'];
const perClassNumber: Codec<Record<PadClass, number>> = struct<Record<PadClass, number>>({ light: f64, medium: f64, heavy: f64 });
const padLimits: Codec<PadLimits> = struct<PadLimits>({ maxLiftoffMass: f64, maxDiameter: f64 });
const perClassLimits: Codec<Record<PadClass, PadLimits>> = struct<Record<PadClass, PadLimits>>({ light: padLimits, medium: padLimits, heavy: padLimits });

/**
 * The wire-layer limits were optional members when the layout of protocol 2 was frozen and are required
 * since the contract tighten after sub-wave 3.2: the limits block has their presence bits, which every
 * sender sets; a document that arrives without one of them is refused (`badValue`). Protocol 4 appended
 * four (the near distance and the far floor of island deltas, the outcomes' floor share, the structure share
 * of the burst): 28 presence bits, in declaration order (a struct holds at most 30).
 */
type WireLimitKey = 'upstreamBytesPerSecond' | 'upstreamBurstBytes' | 'upstreamFramesPerSecond' | 'upstreamBurstFrames' | 'pingsPerSecond' | 'timeSyncsPerSecond' | 'handshakeMessages' | 'plansPerSecond' | 'quicksPerSecond' | 'targetsPerSecond' | 'seatRequestsPerSecond' | 'nameRequestsPerSecond' | 'namesPerRequest' | 'inputSamplesPerFrame' | 'sendQueueBytes' | 'sendQueueAge' | 'downstreamBytesPerSecond' | 'downstreamBurstBytesPerSecond' | 'downstreamBurstSeconds' | 'downstreamBurstWindow' | 'deltaRateTarget' | 'deltaRateFloor' | 'islandEnterFreeBytes' | 'relevantFloorShare' | 'deltaNearDistance' | 'deltaFarRateFloor' | 'outcomeFloorShare' | 'downstreamBurstStructureShare';
/**
 * THE SENDER'S LIMITS THAT THE `rules` MESSAGE DOES NOT CARRY (protocol 8's layout is not touched for them): the
 * structural loan of a session's downstream budget (`UniverseRules.limits.downstreamStructureBorrow`) and the
 * backlog rule's time (`downstreamOutcomeWait`), the lead's rules of 2026-12-03. Nothing is written for them; a
 * receiver reads the default document's values, and no client reads the fields. They join the wire at the next
 * protocol step, with the other rule fields that are stated in the rules and not carried.
 */
type UnsentLimitKey = 'downstreamStructureBorrow' | 'downstreamOutcomeWait';
const UNSENT_LIMITS: Pick<R['limits'], UnsentLimitKey> = { downstreamStructureBorrow: DEFAULT_UNIVERSE_RULES.limits.downstreamStructureBorrow, downstreamOutcomeWait: DEFAULT_UNIVERSE_RULES.limits.downstreamOutcomeWait };
type LimitsOnTheWire = Omit<R['limits'], WireLimitKey | UnsentLimitKey> & Partial<Pick<R['limits'], WireLimitKey>>;
const WIRE_LIMIT_KEYS: readonly WireLimitKey[] = ['upstreamBytesPerSecond', 'upstreamBurstBytes', 'upstreamFramesPerSecond', 'upstreamBurstFrames', 'pingsPerSecond', 'timeSyncsPerSecond', 'handshakeMessages', 'plansPerSecond', 'quicksPerSecond', 'targetsPerSecond', 'seatRequestsPerSecond', 'nameRequestsPerSecond', 'namesPerRequest', 'inputSamplesPerFrame', 'sendQueueBytes', 'sendQueueAge', 'downstreamBytesPerSecond', 'downstreamBurstBytesPerSecond', 'downstreamBurstSeconds', 'downstreamBurstWindow', 'deltaRateTarget', 'deltaRateFloor', 'islandEnterFreeBytes', 'relevantFloorShare', 'deltaNearDistance', 'deltaFarRateFloor', 'outcomeFloorShare', 'downstreamBurstStructureShare'];

function statedLimits(layout: Codec<LimitsOnTheWire>): Codec<R['limits']> {
  return {
    min: layout.min,
    write: (w, v) => layout.write(w, v),
    read(r) {
      const out = layout.read(r);
      for (const k of WIRE_LIMIT_KEYS) {
        if (out[k] === undefined) {
          r.fail('badValue');
          out[k] = 0;
        }
      }
      return { ...out, ...UNSENT_LIMITS } as R['limits'];
    },
    random(g) {
      const out = layout.random(g);
      for (const k of WIRE_LIMIT_KEYS) if (out[k] === undefined) out[k] = f64.random(g);
      return { ...out, ...UNSENT_LIMITS } as R['limits'];
    },
  };
}

/**
 * THE AUTHORITATIVE ISLAND'S NUMBERS OF CONTACT THAT THE `rules` MESSAGE DOES NOT CARRY
 * (by request lead-16; protocol 8's layout is not touched for them): the pair pass, the
 * damage regimes, the law of a contact's outcomes, fragment merging and the cost backstop. A replica solves no
 * contact. Nothing is written for them; a receiver reads the default document's values, and no client reads the
 * fields. They join the wire at the next protocol step, with the other rule fields that are stated in the rules
 * and not carried. A key of `UniverseRules['contact']` that is in neither list fails to compile here.
 * (The last two: request server-persistence-15, the tolerance of a piece of debris in a lasting contact. Protocol 11 carries
 * the host's bound of an island's work - `islandWorkPerTick`, not carried before, and its weights: request lead-22, by the
 * lead's word "the rules travel on the wire" - and none of these: the lead's step names three things.)
 */
const UNSENT_CONTACT_KEYS = ['speculativeMargin', 'sweepSlack', 'contactReach', 'impactTolerance', 'penetrationSlop', 'correctionFraction', 'correctionMaxSpeed', 'hypervelocityReferenceSpeed', 'explosionReachMinDeltaV', 'restRollingTime', 'collisionEventInterval', 'outcomePositionTolerance', 'outcomeVelocityTolerance', 'outcomeAngleTolerance', 'outcomeFollowTime', 'fragmentMergeMass', 'fragmentMergeDistance', 'contactPairBudget', 'debrisOutcomePositionTolerance', 'debrisOutcomeVelocityTolerance'] as const satisfies readonly (keyof R['contact'])[];
type UnsentContactKey = (typeof UNSENT_CONTACT_KEYS)[number];
type ContactOnTheWire = Omit<R['contact'], UnsentContactKey>;
/** The default document's values of the contact numbers that are not carried: what every receiver's `rules.contact` holds of them. */
function unsentContact(): Pick<R['contact'], UnsentContactKey> {
  const d = DEFAULT_UNIVERSE_RULES.contact;
  const out = {} as Pick<R['contact'], UnsentContactKey>;
  for (const k of UNSENT_CONTACT_KEYS) out[k] = d[k];
  return out;
}

function statedContact(layout: Codec<ContactOnTheWire>): Codec<R['contact']> {
  return {
    min: layout.min,
    write: (w, v) => layout.write(w, v),
    read: (r) => ({ ...layout.read(r), ...unsentContact() }),
    random: (g) => ({ ...layout.random(g), ...unsentContact() }),
  };
}

/** The rules document, field by field (a field added to `UniverseRules` fails to compile here until it is added, or named among the fields that are stated and not carried). */
const carriedRules: Codec<Omit<R, 'support' | 'person'>> = struct<Omit<R, 'support' | 'person'>>({
  id,
  version: uint,
  effectiveWallMs: f64,
  time: struct<R['time']>({
    leadCap: f64,
    advanceGuardBand: f64,
    advanceLimitDefault: f64,
    advanceLimitStation: f64,
    physicsWarpMax: f64,
    launchRangeRadius: f64,
    launchRangeAltitude: f64,
    encounterLeadTime: f64,
    encounterMargin: f64,
    targetApproachSteps: array(struct<{ timeBefore: number; maxRate: number }>({ timeBefore: f64, maxRate: f64 }), 32),
    readyCheckTime: f64,
    openProposalsPerClock: f64,
    proposalInterval: f64,
    idleTime: f64,
    stopWindow: f64,
    roundTripAllowance: f64,
    jumpArrivalClearance: f64,
    jumpArrivalLookahead: f64,
    jumpAlternativeLead: f64,
    advanceRetryInterval: f64,
    openAdvanceRequestsPerGroup: f64,
    departureContactLookahead: f64,
    departureNoticeTime: f64,
    forecastMaxPatches: f64,
    joinCooldown: f64,
    homeInterval: f64,
    resumeWindow: f64,
    resumeWindowBuildChange: f64,
    cohortBucket: f64,
    cohortHorizon: f64,
    cohortOfferWait: f64,
    lagCap: f64,
    watchTemperatureFraction: f64,
    watchJointFraction: f64,
    watchGroundTime: f64,
    reducedStep: f64,
    coastTimeToRails: f64,
    // The scheduler's numbers, appended on 2026-12-01 within protocol 4.
    lagTauDivisor: f64,
    lagZeroTau: f64,
    jitterControlTicks: f64,
    deferredSlice: f64,
    // Request universe-directory-7 (protocol 5).
    limitNoticeLead: f64,
    screenWindowMin: f64,
    screenWindowPerRate: f64,
    linkRetryInterval: f64,
    inviteTime: f64,
    inviteRetryInterval: f64,
    censusRefreshInterval: f64,
    // Protocol 11: the lead of a change of rate on a shared clock.
    rateChangeLead: f64,
  }),
  claim: struct<R['claim']>({
    joinDistanceBase: f64,
    joinClosingTime: f64,
    islandPartFactor: f64,
    armedMarginBase: f64,
    armedClosingTime: f64,
    reservationReleaseDelay: f64,
    materialiseReachTime: f64,
    materialiseClearance: f64,
    clearingTime: f64,
    clearingAccelMax: f64,
    clearingTimeout: f64,
    armedTestInterval: f64,
    reachAcceleration: f64,
    referenceOffsetMax: f64,
    seatReach: f64,
    // Appended with the scheduler's numbers of `time` above.
    neighbourRefresh: f64,
  }),
  disconnect: struct<R['disconnect']>({
    pingInterval: f64,
    lossTimeout: f64,
    engineCheck: f64,
    reconnectGrace: f64,
  }),
  contact: statedContact(
    struct<ContactOnTheWire>({
    subSteps: f64,
    solverIterations: f64,
    restitution: f64,
    restitutionMinSpeed: f64,
    friction: f64,
    speculativeTravelFraction: f64,
    nascentClearance: f64,
    hypervelocitySpeed: f64,
    hypervelocitySpecificEnergy: f64,
    explosionImpulsePerKg: f64,
    maxFragmentsPerCollision: f64,
    fragmentMassLimit: f64,
    fragmentLifetime: f64,
    defaultCrashTolerance: f64,
    // Protocol 11: the host's bound of an island's work and its weights, in the contract's order.
    islandWorkPerTick: f64,
    workPerStep: f64,
    workPerFreeStep: f64,
    workPerProbeSubstep: f64,
    workPerPairSubstep: f64,
    workPerContactPoint: f64,
    workPerPairPass: f64,
    }),
  ),
  docking: struct<R['docking']>({
    hardDockOffset: f64,
    hardDockAngleDeg: f64,
    hardDockSpeed: f64,
    hardDockDwell: f64,
    softCaptureClampTime: f64,
    linkBreakTime: f64,
    portCooldownTime: f64,
    portCooldownDistance: f64,
    defaultLendPolicy: lendPolicy,
    maxCraftPerAssembly: f64,
    maxPartsPerAssembly: f64,
    islandVesselBudget: f64,
  }),
  terrain: struct<R['terrain']>({ requestRadarAltitude: f64, requestAltitude: f64, requestSpeed: f64 }),
  pads: struct<R['pads']>({
    reservationHold: f64,
    maxStay: f64,
    stayExtension: f64,
    maxStayUpTime: f64,
    disconnectGrace: f64,
    clearAltitude: f64,
    clearDistance: f64,
    safingTime: f64,
    meanCycle: f64,
    keepOutRadius: perClassNumber,
    classLimits: perClassLimits,
    restRecoveryTime: f64,
    rangeSafetyAltitude: f64,
    rangeTop: f64,
    rangeWarning: f64,
    mountRadius: perClassNumber,
    towRadius: perClassNumber,
    preparedStay: f64,
    preparedNotice: f64,
    preparedPerAccount: f64,
    preparedShare: f64,
    rollOutTime: f64,
  }),
  expiry: struct<R['expiry']>({
    craftRetention: f64,
    structureRetention: f64,
    shipSlots: f64,
    structureSlots: f64,
    debrisRetention: f64,
    debrisPerAccount: f64,
    unownedPerSoi: f64,
    wreckRetention: f64,
    lostDistance: f64,
    arcRetention: f64,
    accountRetention: f64,
    lobbyObjectCap: f64,
    pressureStart: f64,
    pressureFloorSingleSession: f64,
    pressureFloor: f64,
    sweepInterval: f64,
    outageExtensionThreshold: f64,
    pressureNotice: f64,
  }),
  limits: statedLimits(
    struct<LimitsOnTheWire>({
    inputsPerSecond: f64,
    commandsPerSecond: f64,
    timeMessages: f64,
    timeMessageWindow: f64,
    subscriptionsPerSecond: f64,
    accountsPerAddressPerHour: f64,
    replanCpuBudget: f64,
    upstreamBytesPerSecond: opt(f64),
    upstreamBurstBytes: opt(f64),
    upstreamFramesPerSecond: opt(f64),
    upstreamBurstFrames: opt(f64),
    pingsPerSecond: opt(f64),
    timeSyncsPerSecond: opt(f64),
    handshakeMessages: opt(f64),
    plansPerSecond: opt(f64),
    quicksPerSecond: opt(f64),
    targetsPerSecond: opt(f64),
    seatRequestsPerSecond: opt(f64),
      nameRequestsPerSecond: opt(f64),
      namesPerRequest: opt(f64),
    inputSamplesPerFrame: opt(f64),
    sendQueueBytes: opt(f64),
    sendQueueAge: opt(f64),
    downstreamBytesPerSecond: opt(f64),
    downstreamBurstBytesPerSecond: opt(f64),
    downstreamBurstSeconds: opt(f64),
    downstreamBurstWindow: opt(f64),
    deltaRateTarget: opt(f64),
    deltaRateFloor: opt(f64),
    islandEnterFreeBytes: opt(f64),
    relevantFloorShare: opt(f64),
    // Appended on 2026-12-01 (within protocol 4): four more presence bits at the end of the block.
    deltaNearDistance: opt(f64),
    deltaFarRateFloor: opt(f64),
    outcomeFloorShare: opt(f64),
    downstreamBurstStructureShare: opt(f64),
    // Protocol 8: the near tier's and the relevant set's numbers, always stated (no presence bit: the block has 28 of a struct's 30).
    nearReach: f64,
    nearBand: f64,
    nearRate: f64,
    nearFarRate: f64,
    nearWarmTau: f64,
    relevantDistance: f64,
    }),
  ),
  planning: struct<R['planning']>({ workerMaxEstimateMs: f64, weakClientCpuScore: nullable(f64) }),
});

/** The rules of supports and people are stated and not carried: they are definitions, and both ends of a session hold the same. */
export const universeRules: Codec<UniverseRules> = {
  min: carriedRules.min,
  write: (w, v) => carriedRules.write(w, v),
  read: (r) => ({ ...carriedRules.read(r), support: DEFAULT_UNIVERSE_RULES.support }),
  random: (g) => ({ ...carriedRules.random(g), support: DEFAULT_UNIVERSE_RULES.support }),
};

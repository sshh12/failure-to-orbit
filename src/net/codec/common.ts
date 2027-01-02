/**
 * Codecs of what several messages share: vectors, names, frames, targets, clocks, the view models and the rules document.
 *
 * A list is the wire's order: the index is the code. `exhaustive` holds it to its type: a member added to a contract's union
 * does not compile here until it has a code.
 */
import type { Access, AccessLevel } from '@/core/contracts/assembly';
import type { FrameRef } from '@/core/contracts/frames';
import type { PartKey } from '@/core/contracts/ids';
import type { SpawnSlot } from '@/core/contracts/session';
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
} from '@/core/contracts/net';
import type { Presence } from '@/core/contracts/net';
import { DEFAULT_UNIVERSE_RULES } from '@/core/contracts/net';
import type { Quat } from '@/core/math/quat';
import type { Vec3 } from '@/core/math/vec3';
import { accessBits, accessOf } from '@/core/rights';
import { WireEncodeError } from './bytes';
import {
  array,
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
  uint,
  union,
  type Codec,
} from './schema';

/** Compile-time check that a list names every member of a union: `exhaustive<U>()(list)`. */
export function exhaustive<U extends string>() {
  return <L extends readonly U[]>(list: L & ([Exclude<U, L[number]>] extends [never] ? unknown : { missing: Exclude<U, L[number]> })): readonly U[] => list;
}

// ------------------------------------------------------------------------------------------- geometry

export const vec3: Codec<Vec3> = struct<Vec3>({ x: f64, y: f64, z: f64 });
export const vec3f32: Codec<Vec3> = struct<Vec3>({ x: f32, y: f32, z: f32 });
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

/** An id as a client says it: the handle the server gave it, else 0 and the id itself. */
export const said: Codec<string> = {
  min: 1,
  write(w, v) {
    const h = typeof v === 'string' ? (w.table?.known?.(v) ?? 0) : 0;
    w.varUint(h);
    if (h === 0) id.write(w, v);
  },
  read(r) {
    const h = r.varUint();
    if (r.failed) return '';
    if (h === 0) return id.read(r);
    const s = r.table?.lookup(h);
    if (s === undefined) r.fail('unknownHandle');
    return s ?? '';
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

// --------------------------------------------------------------------------------------- parts, frames

/** Of ids as one end or the other says them: `handle` down, `said` up. */
export const partKey = (name: Codec<string>): Codec<PartKey> => struct<PartKey>({ craft: name, part: name });

export const frameRef = (name: Codec<string>): Codec<FrameRef> => union<FrameRef, 'kind'>('kind', { orbit: { body: name }, body: { body: name }, part: { craft: name, part: name, joint: opt(name) } });

// ------------------------------------------------------------------------------------------- blobs

/** Largest blob a message carries (an island state, a vessel). */
export const MAX_BLOB_BYTES = 6 * 1024 * 1024;

export const wireBlob = (maxBytes: number): Codec<WireBlob> => ({
  min: 3,
  write(w, v) {
    if (v.encoding !== 'raw' && v.encoding !== 'deflate-raw') throw new WireEncodeError('blob: unknown encoding');
    if (v.encoding === 'raw' && v.rawLength !== v.bytes.length) throw new WireEncodeError('blob: a raw blob has rawLength = bytes.length');
    w.u8(v.encoding === 'raw' ? 0 : 1);
    if (v.encoding === 'deflate-raw') uint.write(w, v.rawLength);
    blob(maxBytes).write(w, v.bytes);
  },
  read(r) {
    const e = r.u8();
    if (e > 1) {
      r.fail('badEnum');
      return { encoding: 'raw', rawLength: 0, bytes: new Uint8Array(0) };
    }
    const rawLength = e === 1 ? r.varUint() : -1;
    const bytes = r.blob(maxBytes);
    if (e === 1 && rawLength > MAX_BLOB_BYTES * 16) r.fail('badLength');
    return { encoding: e === 0 ? 'raw' : 'deflate-raw', rawLength: e === 0 ? bytes.length : rawLength, bytes };
  },
  random(g) {
    const bytes = blob(Math.min(64, maxBytes)).random(g);
    return g.chance(0.5) ? { encoding: 'raw', rawLength: bytes.length, bytes } : { encoding: 'deflate-raw', rawLength: g.int(0, 100000), bytes };
  },
});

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
    else if (v === 'aboard') w.u8(1);
    else {
      w.u8(2);
      array(id, 256).write(w, v);
    }
  },
  read(r) {
    const k = r.u8();
    if (k === 0) return 'owner';
    if (k === 1) return 'aboard';
    if (k !== 2) {
      r.fail('badEnum');
      return 'owner';
    }
    return array(id, 256).read(r);
  },
  random: (g) => (g.chance(0.33) ? 'owner' : g.chance(0.5) ? 'aboard' : array(id, 256).random(g)),
};

const lendPolicy: Codec<LendPolicy> = struct<LendPolicy>({ lendAttitude: bool, lendEngines: bool, lendPropellant: bool, helm: helmPolicy });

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
  pending: nullable(struct<PendingRate>({ tick, upMs: f64, rate: f64 })),
});

/** What of a clock's schedule contradicts itself, or null: a pending change of rate lies at or after the schedule's anchor, and time never runs back. */
function clockFault(c: ClockState): string | null {
  const p = c.pending;
  if (p === null) return null;
  if (p.tick < c.tick0 || p.upMs < c.anchorUpMs) return `a pending change of rate at tick ${p.tick}, up ${p.upMs} ms, before the schedule's anchor (tick ${c.tick0}, up ${c.anchorUpMs} ms)`;
  if (p.rate < 0) return `a pending change to rate ${p.rate}`;
  return null;
}

/** A clock: its fields, and the refusal of a schedule that contradicts itself. */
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

export const accessLevel = enumOf<AccessLevel>(exhaustive<AccessLevel>()(['owner', 'anyone'] as const));

export const accessCode: Codec<number> = {
  min: 1,
  write(w, v) {
    if (!Number.isInteger(v) || accessOf(v) === null) throw new WireEncodeError(`access: ${v} are not the bits of an access`);
    w.u8(v);
  },
  read(r) {
    const v = r.u8();
    if (accessOf(v) === null) r.fail('badEnum');
    return v;
  },
  random: (g) => g.int(0, 1) + 4 * g.int(0, 1) + 16 * g.int(0, 1),
};

export const access: Codec<Access> = {
  min: 1,
  write: (w, v) => accessCode.write(w, accessBits(v)),
  read: (r) => accessOf(accessCode.read(r)) ?? { use: 'owner', take: 'owner', edit: 'owner' },
  random: (g) => ({ use: accessLevel.random(g), take: accessLevel.random(g), edit: accessLevel.random(g) }) satisfies Record<keyof Access, AccessLevel>,
};

export const padState: Codec<PadState> = struct<PadState>({
  siteId: id,
  padId: id,
  class: padClass,
  state: enumOf(['free', 'reserved', 'occupied', 'prepared', 'safing', 'closed'] as const),
  range: enumOf(['open', 'count', 'hot', 'safing'] as const),
  rangeFromTick: nullable(tick),
  vehicleId: nullable(id),
  access: nullable(accessLevel),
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
  liftoffTick: nullable(tick),
  padUntilTick: nullable(tick),
  damaged: nullable(struct<ShipDamage>({ cause: enumOf(DAMAGE_CAUSES), wallMs: f64 })),
  access,
});

const LAUNCH_DELAY_KINDS = exhaustive<LaunchDelay['kind']>()(['padOccupied', 'stayExtended', 'padWithdrawn'] as const);
/** Why the wait for a pad grew, and by how many seconds. */
export const launchDelay: Codec<LaunchDelay> = struct<LaunchDelay>({ kind: enumOf(LAUNCH_DELAY_KINDS), seconds: ranged(0, Number.MAX_VALUE) });

const REMOVED_REASONS = exhaustive<RemovedShip['reason']>()(['expired', 'limit', 'pressure', 'rolledBack', 'recovered', 'lost', 'burnedUp', 'impact', 'collision', 'crewLost', 'destroyed', 'unreadable'] as const);
/** A craft removed while its owner was away. */
export const removedShip: Codec<RemovedShip> = struct<RemovedShip>({
  craftId: id,
  vesselId: id,
  name: clientName,
  vehicleId: id,
  reason: enumOf(REMOVED_REASONS),
  removedWallMs: f64,
  boardable: bool,
});

/** A craft the range moved while its owner was away. */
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
  crafts: array(assemblyCraftView, 128),
  links: array(struct<{ a: string; b: string }>({ a: id, b: id }), 256),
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

const FEED_KINDS = exhaustive<FeedEvent['kind']>()(['online', 'launch', 'orbit', 'docked', 'undocked', 'collision', 'landing', 'splashdown', 'removed', 'rules', 'notice'] as const);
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

// ----------------------------------------------------------------------------------------------- slots

export const spawnSlot: Codec<SpawnSlot> = union<SpawnSlot, 'kind'>('kind', { live: {}, cohort: { tick } });

// ----------------------------------------------------------------------------------------------- rules

type R = UniverseRules;
type PadLimits = R['pads']['classLimits']['light'];
const perClassNumber: Codec<Record<PadClass, number>> = struct<Record<PadClass, number>>({ light: f64, medium: f64, heavy: f64 });
const padLimits: Codec<PadLimits> = struct<PadLimits>({ maxLiftoffMass: f64, maxDiameter: f64 });
const perClassLimits: Codec<Record<PadClass, PadLimits>> = struct<Record<PadClass, PadLimits>>({ light: padLimits, medium: padLimits, heavy: padLimits });

/** Field by field: one added to `UniverseRules` does not compile here until it has its place. Both ends hold the rules of supports, of people and of how they come in in their definitions. */
const carriedRules: Codec<Omit<R, 'support' | 'person' | 'enter'>> = struct<Omit<R, 'support' | 'person' | 'enter'>>({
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
    lagTauDivisor: f64,
    lagZeroTau: f64,
    jitterControlTicks: f64,
    deferredSlice: f64,
    limitNoticeLead: f64,
    screenWindowMin: f64,
    screenWindowPerRate: f64,
    linkRetryInterval: f64,
    inviteTime: f64,
    inviteRetryInterval: f64,
    censusRefreshInterval: f64,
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
    neighbourRefresh: f64,
  }),
  disconnect: struct<R['disconnect']>({
    pingInterval: f64,
    lossTimeout: f64,
    engineCheck: f64,
    reconnectGrace: f64,
  }),
  contact: struct<R['contact']>({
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
    speculativeMargin: f64,
    sweepSlack: f64,
    contactReach: f64,
    impactTolerance: f64,
    penetrationSlop: f64,
    correctionFraction: f64,
    correctionMaxSpeed: f64,
    hypervelocityReferenceSpeed: f64,
    explosionReachMinDeltaV: f64,
    restRollingTime: f64,
    collisionEventInterval: f64,
    outcomePositionTolerance: f64,
    outcomeVelocityTolerance: f64,
    outcomeAngleTolerance: f64,
    outcomeFollowTime: f64,
    fragmentMergeMass: f64,
    fragmentMergeDistance: f64,
    contactPairBudget: f64,
    islandWorkPerTick: f64,
    workPerStep: f64,
    workPerFreeStep: f64,
    workPerProbeSubstep: f64,
    workPerPairSubstep: f64,
    workPerContactPoint: f64,
    workPerPairPass: f64,
    debrisOutcomePositionTolerance: f64,
    debrisOutcomeVelocityTolerance: f64,
  }),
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
    vehiclesPerPlace: f64,
    debrisRetention: f64,
    debrisPerAccount: f64,
    unownedPerSoi: f64,
    wreckRetention: f64,
    lostDistance: f64,
    arcRetention: f64,
    accountRetention: f64,
    lobbyObjectCap: f64,
    pressureStart: f64,
    pressureFloor: f64,
    sweepInterval: f64,
    outageExtensionThreshold: f64,
  }),
  limits: struct<R['limits']>({
    inputsPerSecond: f64,
    commandsPerSecond: f64,
    timeMessages: f64,
    timeMessageWindow: f64,
    subscriptionsPerSecond: f64,
    accountsPerAddressPerHour: f64,
    replanCpuBudget: f64,
    upstreamBytesPerSecond: f64,
    upstreamBurstBytes: f64,
    upstreamFramesPerSecond: f64,
    upstreamBurstFrames: f64,
    pingsPerSecond: f64,
    timeSyncsPerSecond: f64,
    handshakeMessages: f64,
    plansPerSecond: f64,
    targetsPerSecond: f64,
    seatRequestsPerSecond: f64,
    nameRequestsPerSecond: f64,
    namesPerRequest: f64,
    inputSamplesPerFrame: f64,
    sendQueueBytes: f64,
    sendQueueAge: f64,
    downstreamBytesPerSecond: f64,
    downstreamBurstBytesPerSecond: f64,
    downstreamBurstSeconds: f64,
    downstreamBurstWindow: f64,
    deltaRateTarget: f64,
    deltaRateFloor: f64,
    deltaNearDistance: f64,
    deltaFarRateFloor: f64,
    islandEnterFreeBytes: f64,
    relevantFloorShare: f64,
    outcomeFloorShare: f64,
    downstreamBurstStructureShare: f64,
    downstreamStructureBorrow: f64,
    downstreamOutcomeWait: f64,
    nearReach: f64,
    nearBand: f64,
    nearRate: f64,
    nearFarRate: f64,
    nearWarmTau: f64,
    relevantDistance: f64,
  }),
  planning: struct<R['planning']>({ workerMaxEstimateMs: f64, weakClientCpuScore: nullable(f64) }),
});

export const universeRules: Codec<UniverseRules> = {
  min: carriedRules.min,
  write: (w, v) => carriedRules.write(w, v),
  read: (r) => ({ ...carriedRules.read(r), support: DEFAULT_UNIVERSE_RULES.support }),
  random: (g) => ({ ...carriedRules.random(g), support: DEFAULT_UNIVERSE_RULES.support }),
};

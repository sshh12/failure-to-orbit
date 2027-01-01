/**
 * The message table of the wire: for every message of src/core/contracts/wire.ts its one-byte code, who may send it, how it is
 * delivered, and its codec.
 *
 * 'reliable' messages are never dropped; 'latest' ones are replaced, while they wait to be sent, by a newer one of the same key
 * (`supersedeKey`). A code is never given to something else without a new WIRE_PROTOCOL_VERSION.
 */
import { WARP_LEVELS } from '@/core/contracts/defs';
import type { CensusUnlisted, LaunchDelay, SessionRefusal, TimeRequest } from '@/core/contracts/net';
import { CENSUS_CELL_DEG, WIRE_CONSTANTS, WIRE_RANGES } from '@/core/contracts/net';
import type {
  CensusDeltaDocument,
  CensusSnapshotDocument,
  EnterQueuedMessage,
  InputDropReason,
  IslandDeltaMessage,
  RateLimitedMessage,
  RelevantDeltaMessage,
  RelevantFullMessage,
  SubscribeMessage,
  WelcomeMessage,
  WireMessage,
  WireMessageType,
} from '@/core/contracts/wire';
import type { SessionRates } from '@/core/contracts/view';
import { ByteWriter, WireEncodeError, type ByteReader } from './bytes';
import { documentEntry, readElements, readEntryList, readFrames, randomElements, randomEntry, writeElements, writeEntryList, writeWithFrames } from './census';
import { assemblyView, clockState, conjunction, exhaustive, feedEvent, handle, launchDelay, MAX_BLOB_BYTES, movedShip, padClass, padState, prompt, removedShip, rosterEntry, shipRecord, targetRef, timeOffer, universeRules, vec3, wireBlob } from './common';
import { simEvent } from './events';
import { DocumentStrings } from './handles';
import type { HotCodec } from './hot';
import { inputAckCodec, inputCodec, islandDeltaCodec, islandKeyCodec, islandSlowCodec } from './island';
import { nearCodec, nearSetEntries } from './near';
import { islandOp, roleOf, type OperationRole } from './operations';
import { peopleCodec, personKeyFields, personOpFields, personsEntries } from './people';
import { array, blob, bool, enumOf, f64, id, nullable, opt, ranged, sint, str, struct, text, tick, u32, u8, uint, union, varUint, type Codec, type Fields, type Gen } from './schema';
import { access, actionArg, crews, documentFields, enterRequest, enterResult, frameEntries, goalAsk, goalsFields, manageAsk, rosterSlots, view, wanted } from './things';

/** Who sends a message. */
export type Sender = 'client' | 'server' | 'both' | 'role' | 'document';
export type Delivery = 'reliable' | 'latest';

type MsgOf<K extends WireMessageType> = Extract<WireMessage, { type: K }>;

export interface MessageSpec<K extends WireMessageType = WireMessageType> {
  type: K;
  code: number;
  sender: Sender;
  delivery: Delivery;
  codec: Codec<MsgOf<K>>;
  /** The decode-into-frame path of a high-rate message. */
  hot?: HotCodec<MsgOf<K>>;
}

const scratch = new ByteWriter(4096);
const MAX_NONCE_BYTES = 256;
const MAX_SIGNATURE_BYTES = 512;
const MAX_ROUTE_BYTES = 8 * 1024 * 1024;

// --------------------------------------------------------------------------------- relevant set, census

const relevantFull: Codec<Omit<RelevantFullMessage, 'type'>> = {
  min: 11,
  write(w, v) {
    if (!Number.isSafeInteger(v.seq) || v.seq < 0 || !Number.isSafeInteger(v.tick)) throw new WireEncodeError('relevantFull: seq or tick');
    w.varUint(v.seq);
    w.f64(v.tick);
    writeWithFrames(w, scratch, (sw, frames) => writeEntryList(sw, v.entries, { baseTick: v.tick, frames, names: true }));
  },
  read(r) {
    const seq = r.varUint();
    const t = r.tick();
    const frames = readFrames(r);
    return { seq, tick: t, entries: readEntryList(r, { baseTick: t, frames, names: true }) };
  },
  random(g) {
    const t = tick.random(g) % 2 ** 51;
    return { seq: g.safeInt(1e9), tick: t, entries: Array.from({ length: g.int(0, 3) }, () => randomEntry(g, t)) };
  },
};

const relevantDelta: Codec<Omit<RelevantDeltaMessage, 'type'>> = {
  min: 15,
  write(w, v) {
    if (!Number.isSafeInteger(v.seq) || v.seq < 0 || !Number.isSafeInteger(v.baseSeq) || v.baseSeq < 0 || !Number.isSafeInteger(v.tick)) throw new WireEncodeError('relevantDelta: seq, baseSeq or tick');
    w.varUint(v.seq);
    w.varUint(v.baseSeq);
    w.f64(v.tick);
    writeWithFrames(w, scratch, (sw, frames) => {
      writeEntryList(sw, v.changed, { baseTick: v.tick, frames, names: true });
      array(handle, 1_000_000).write(sw, v.removed);
      writeElements(sw, v.elements, frames);
    });
  },
  read(r) {
    const seq = r.varUint();
    const baseSeq = r.varUint();
    const t = r.tick();
    const frames = readFrames(r);
    const changed = readEntryList(r, { baseTick: t, frames, names: true });
    const removed = array(handle, 1_000_000).read(r);
    return { seq, baseSeq, tick: t, changed, removed, elements: readElements(r, frames) };
  },
  random(g) {
    const t = tick.random(g) % 2 ** 51;
    return {
      seq: g.safeInt(1e9),
      baseSeq: g.safeInt(1e9),
      tick: t,
      changed: Array.from({ length: g.int(0, 2) }, () => randomEntry(g, t)),
      removed: Array.from({ length: g.int(0, 2) }, () => g.id(8)),
      elements: Array.from({ length: g.int(0, 2) }, () => randomElements(g)),
    };
  },
};

/** Most ids one `names` or `nameInfo` message carries (the rules' `namesPerRequest` is at most this). */
export const MAX_NAMES_PER_MESSAGE = 256;

/** The strings of a census document's table: ids and craft names (UTF-8 of at most `WIRE_RANGES.maxIdBytes`). */
const tableString = str(WIRE_RANGES.maxIdBytes);

/** A census document: header, its own string table, then the frames and entries. */
function writeDocBody(w: ByteWriter, body: (sw: ByteWriter, strings: DocumentStrings) => void): void {
  const strings = new DocumentStrings();
  const inner = new ByteWriter(1024);
  inner.table = strings;
  body(inner, strings);
  if (strings.list.length > 4_000_000) throw new WireEncodeError('census document: too many strings');
  w.varUint(strings.list.length);
  for (const s of strings.list) tableString.write(w, s);
  w.raw(inner.bytes());
}

function readDocStrings(r: ByteReader): DocumentStrings {
  const strings = new DocumentStrings();
  const n = r.count(1, 4_000_000);
  const list: string[] = [];
  for (let i = 0; i < n && !r.failed; i++) list.push(tableString.read(r));
  strings.load(list);
  return strings;
}

const unlisted = nullable(struct<CensusUnlisted>({ coasting: uint, atRest: array(struct<CensusUnlisted['atRest'][number]>({ cell: uint, count: uint }), (180 / CENSUS_CELL_DEG) * (360 / CENSUS_CELL_DEG)) }));

const censusSnapshot: Codec<Omit<CensusSnapshotDocument, 'type'>> = {
  min: 30,
  write(w, v) {
    id.write(w, v.soi);
    uint.write(w, v.seq);
    f64.write(w, v.wallMs);
    tick.write(w, v.tick);
    f64.write(w, v.pollAfterS);
    writeDocBody(w, (sw) =>
      writeWithFrames(sw, scratch, (s2, frames) => {
        writeEntryList(s2, v.entries, { baseTick: v.tick, frames, names: false });
        unlisted.write(s2, v.unlisted);
      }),
    );
  },
  read(r) {
    const soi = id.read(r);
    const seq = r.varUint();
    const wallMs = r.finiteF64();
    const t = r.tick();
    const pollAfterS = r.finiteF64();
    const outer = r.table;
    r.table = readDocStrings(r);
    const frames = readFrames(r);
    const entries = readEntryList(r, { baseTick: t, frames, names: false });
    const rest = unlisted.read(r);
    r.table = outer;
    return { soi, seq, wallMs, tick: t, pollAfterS, entries, unlisted: rest };
  },
  random(g) {
    const t = tick.random(g) % 2 ** 51;
    return { soi: g.id(6), seq: g.safeInt(1e9), wallMs: g.f64(), tick: t, pollAfterS: g.f64(), entries: Array.from({ length: g.int(0, 3) }, () => documentEntry(randomEntry(g, t))), unlisted: unlisted.random(g) };
  },
};

const censusDelta: Codec<Omit<CensusDeltaDocument, 'type'>> = {
  min: 32,
  write(w, v) {
    id.write(w, v.soi);
    uint.write(w, v.seq);
    uint.write(w, v.baseSeq);
    f64.write(w, v.wallMs);
    tick.write(w, v.tick);
    f64.write(w, v.pollAfterS);
    writeDocBody(w, (sw) =>
      writeWithFrames(sw, scratch, (s2, frames) => {
        writeEntryList(s2, v.changed, { baseTick: v.tick, frames, names: false });
        array(handle, 1_000_000).write(s2, v.removed);
        unlisted.write(s2, v.unlisted);
      }),
    );
  },
  read(r) {
    const soi = id.read(r);
    const seq = r.varUint();
    const baseSeq = r.varUint();
    const wallMs = r.finiteF64();
    const t = r.tick();
    const pollAfterS = r.finiteF64();
    const outer = r.table;
    r.table = readDocStrings(r);
    const frames = readFrames(r);
    const changed = readEntryList(r, { baseTick: t, frames, names: false });
    const removed = array(handle, 1_000_000).read(r);
    const rest = unlisted.read(r);
    r.table = outer;
    return { soi, seq, baseSeq, wallMs, tick: t, pollAfterS, changed, removed, unlisted: rest };
  },
  random(g) {
    const t = tick.random(g) % 2 ** 51;
    return {
      soi: g.id(6),
      seq: g.safeInt(1e9),
      baseSeq: g.safeInt(1e9),
      wallMs: g.f64(),
      tick: t,
      pollAfterS: g.f64(),
      changed: Array.from({ length: g.int(0, 2) }, () => documentEntry(randomEntry(g, t))),
      removed: Array.from({ length: g.int(0, 2) }, () => g.id(8)),
      unlisted: unlisted.random(g),
    };
  },
};

// ------------------------------------------------------------------------------------------ the table

const timeRequest = union<TimeRequest, 'kind'>('kind', {
  setRate: { warpIndex: varUint(WARP_LEVELS.length - 1) },
  warpTo: { tick },
  jumpToTick: { tick },
  jumpToClock: { clockId: id },
  hold: { on: bool },
  link: { accountId: id },
  unlink: { accountId: id },
  follow: { accountId: nullable(id) },
  meet: { accountId: id, atTick: tick },
  reply: { proposalId: id, accept: bool },
  askAdvance: { vesselId: id },
  invite: { accountId: id },
  home: {},
});

const rates: Codec<SessionRates> = struct<SessionRates>({ kind: enumOf(['play', 'watch'] as const), budget: u32, islandHz: enumOf([10, 15, 30] as const), nearHz: enumOf([5, 10, 20] as const), peopleHz: enumOf([5, 10, 20] as const) });

type Queued = Omit<EnterQueuedMessage, 'type'>;
const delay: Codec<LaunchDelay | null> = nullable(launchDelay);
const queued: Fields<Queued> = { reqId: uint, position: uint, etaSeconds: uint, serverMs: uint, padClass, reason: delay };

type Resumed = NonNullable<WelcomeMessage['resumed']>;
const resumed: Codec<Resumed> = struct<Resumed>({ clockId: id, craft: nullable(id), station: u8, queued: nullable(struct<Queued>(queued)), lastInputSeq: uint, relevantSeq: nullable(uint) });

const INPUT_DROP_REASONS = exhaustive<InputDropReason>()(['future', 'past', 'rate', 'noClock', 'refused', 'station'] as const);
const LIMITED = exhaustive<RateLimitedMessage['what']>()(['enter', 'manage', 'input', 'act', 'time', 'target', 'subscribe', 'quick', 'names', 'resync', 'view', 'goal', 'want', 'rates'] as const);
/** Most ranges one `inputDropped` carries; the sender cuts a longer list. */
export const MAX_DROP_RANGES = 256;

const REFUSALS = exhaustive<SessionRefusal>()(['protocol', 'build', 'defsHash', 'auth', 'resume', 'standby', 'maintenance', 'full', 'malformed', 'outOfOrder', 'rateLimited', 'timeout', 'kind'] as const);

const SPECS: MessageSpec[] = [];

/** A message, the `type` added to its fields. */
function add<K extends WireMessageType>(type: K, code: number, sender: Sender, delivery: Delivery, fields: Codec<Omit<MsgOf<K>, 'type'>>): void {
  const codec: Codec<MsgOf<K>> = {
    min: fields.min,
    write: (w, v) => fields.write(w, v),
    read: (r) => ({ type, ...fields.read(r) }) as MsgOf<K>,
    random: (g) => ({ type, ...fields.random(g) }) as MsgOf<K>,
  };
  SPECS.push({ type, code, sender, delivery, codec } as unknown as MessageSpec);
}
function plain<K extends WireMessageType>(type: K, code: number, sender: Sender, delivery: Delivery, fields: Fields<Omit<MsgOf<K>, 'type'>>): void {
  add(type, code, sender, delivery, struct<Omit<MsgOf<K>, 'type'>>(fields));
}
function hot<K extends WireMessageType>(type: K, code: number, sender: Sender, delivery: Delivery, codec: HotCodec<MsgOf<K>>): void {
  SPECS.push({ type, code, sender, delivery, codec, hot: codec } as unknown as MessageSpec);
}

// Up.
// FROZEN: the layouts of `hello` (1) and `refused` (34) and the order of its reasons never change, so that a peer of any version can
// say and read why it was refused. A new reason goes to the end.
plain('hello', 1, 'client', 'reliable', { protocol: uint, build: id, defsHash: id, cpuScore: nullable(f64), resume: nullable(struct<{ session: string; relevantSeq: number | null }>({ session: text, relevantSeq: nullable(uint) })) });
plain('auth', 2, 'client', 'reliable', { accountId: id, signature: blob(MAX_SIGNATURE_BYTES), rates });
plain('enter', 3, 'client', 'reliable', { reqId: uint, request: enterRequest });
plain('manage', 4, 'client', 'reliable', { cmdId: uint, ask: manageAsk });
plain('exit', 5, 'client', 'reliable', { reqId: uint });
plain('enterCancel', 6, 'client', 'reliable', { reqId: uint });
// (Reliable: a message carries samples the next may not repeat.)
hot('input', 7, 'client', 'reliable', inputCodec);
plain('act', 8, 'client', 'reliable', { cmdId: uint, tick: sint, station: u8, action: u8, arg: actionArg });
plain('time', 9, 'client', 'reliable', { cmdId: uint, tick, request: timeRequest });
plain('target', 10, 'client', 'reliable', { ref: nullable(targetRef) });
plain('subscribe', 11, 'client', 'reliable', { change: struct<SubscribeMessage['change']>({ censusBodies: opt(array(id, 64)), relevantDistance: opt(ranged(0, WIRE_RANGES.relevantDistanceMax)) }) });
plain('quick', 13, 'client', 'reliable', { phrase: id, toAccountId: nullable(id) });
plain('timeSync', 14, 'client', 'reliable', { seq: uint, clientMs: f64 });
plain('names', 18, 'client', 'reliable', { vessels: array(id, MAX_NAMES_PER_MESSAGE), accounts: array(id, MAX_NAMES_PER_MESSAGE) });
// (Answered by the next `islandEnter`.)
plain('resync', 19, 'client', 'reliable', { island: uint, epoch: uint, tick, reason: enumOf(['ring', 'checksum', 'bound', 'operation'] as const) });
plain('view', 20, 'client', 'reliable', { seq: uint, view });
plain('goal', 21, 'client', 'reliable', { cmdId: uint, ask: goalAsk });
plain('want', 22, 'client', 'reliable', { docs: wanted });
plain('away', 23, 'client', 'reliable', { on: bool });
plain('rates', 24, 'client', 'reliable', { rates });

// Either way.
plain('ping', 15, 'both', 'reliable', { seq: uint });
plain('pong', 16, 'both', 'reliable', { seq: uint });
plain('bye', 17, 'both', 'reliable', { reason: enumOf(['leave', 'drain', 'maintenance', 'lost'] as const), text });

// Down.
plain('challenge', 32, 'server', 'reliable', { nonce: blob(MAX_NONCE_BYTES), serverId: id });
plain('welcome', 33, 'server', 'reliable', { session: text, serverMs: f64, upMs: f64, liveTick: tick, callsign: id, rates, resumed: nullable(resumed) });
plain('refused', 34, 'server', 'reliable', {
  reason: enumOf(REFUSALS),
  text,
  retryAfterMs: nullable(f64),
  queue: nullable(struct<{ position: number; etaSeconds: number }>({ position: uint, etaSeconds: f64 })),
});
plain('takenOver', 35, 'server', 'reliable', { text });
plain('entered', 36, 'server', 'reliable', { reqId: uint, result: enterResult });
plain('enterQueued', 37, 'server', 'latest', queued);
plain('handles', 38, 'server', 'reliable', { entries: array(struct<{ handle: number; id: string }>({ handle: uint, id: text }), 1_000_000) });
plain('clock', 39, 'server', 'reliable', { role: enumOf(['own', 'live'] as const), clock: clockState, maxRate: f64, offers: array(timeOffer, 64) });
plain('islandEnter', 40, 'server', 'reliable', { island: uint, islandId: id, clockId: handle, epoch: uint, tick, members: array(id, 65536), state: wireBlob(MAX_BLOB_BYTES) });
add('islandOp', 41, 'server', 'reliable', islandOp);
hot('islandKey', 42, 'server', 'latest', islandKeyCodec);
hot('islandDelta', 43, 'server', 'latest', islandDeltaCodec);
hot('inputAck', 44, 'server', 'reliable', inputAckCodec);
// (Reliable: it covers only the parts whose turn it is, so a newer one does not replace it.)
add('islandSlow', 45, 'server', 'reliable', islandSlowCodec);
plain('event', 46, 'server', 'reliable', { tick, epoch: uint, event: simEvent });
plain('commandResult', 47, 'server', 'reliable', { cmdId: uint, ok: bool, appliedTick: nullable(tick), reason: nullable(text), alternative: nullable(timeOffer), founded: opt(text) });
plain('nearOrigin', 48, 'server', 'reliable', { island: uint, bodyId: handle, tick, r: vec3, v: vec3 });
hot('near', 49, 'server', 'latest', nearCodec);
add('relevantFull', 50, 'server', 'reliable', relevantFull);
add('relevantDelta', 51, 'server', 'reliable', relevantDelta);
plain('conjunctions', 53, 'server', 'latest', { list: array(conjunction, 4096) });
plain('durable', 54, 'server', 'latest', { tick });
plain('pads', 55, 'server', 'latest', { pads: array(padState, 4096) });
plain('ships', 56, 'server', 'latest', { ships: array(shipRecord, 1024), slots: uint, shared: opt(array(struct({ ship: shipRecord, ownerId: id, access }), WIRE_CONSTANTS.sharedShipsMax)), removed: opt(array(removedShip, WIRE_CONSTANTS.removedShipsMax)), moved: opt(array(movedShip, WIRE_CONSTANTS.removedShipsMax)) });
plain('assembly', 57, 'server', 'latest', { view: nullable(assemblyView) });
plain('roster', 58, 'server', 'latest', { entries: array(rosterEntry, 4096) });
plain('prompts', 59, 'server', 'latest', { prompts: array(prompt, 256) });
plain('feed', 60, 'server', 'reliable', { events: array(feedEvent, 4096) });
plain('rules', 61, 'server', 'reliable', { rules: universeRules });
plain('notice', 62, 'server', 'reliable', { kind: enumOf(['recovering', 'draining', 'maintenance', 'buildChange', 'resync', 'keepOut', 'info'] as const), text, untilUpMs: nullable(f64) });
plain('timeSyncReply', 63, 'server', 'reliable', { seq: uint, clientMs: f64, serverRecvMs: f64, serverSendMs: f64, upMs: f64 });
plain('rateLimited', 64, 'server', 'reliable', { what: enumOf(LIMITED), dropped: uint, ids: array(uint, 64), retryAfterMs: f64 });
plain('nameInfo', 65, 'server', 'reliable', { vessels: array(struct({ id, name: str(WIRE_RANGES.maxIdBytes) }), MAX_NAMES_PER_MESSAGE), accounts: array(struct({ id, callsign: id }), MAX_NAMES_PER_MESSAGE) });
plain('inputDropped', 66, 'server', 'reliable', { clockTick: nullable(tick), ranges: array(struct<{ from: number; to: number; reason: InputDropReason }>({ from: uint, to: uint, reason: enumOf(INPUT_DROP_REASONS) }), MAX_DROP_RANGES) });
plain('frames', 67, 'server', 'reliable', { entries: frameEntries });
plain('persons', 68, 'server', 'reliable', { entries: personsEntries });
hot('people', 69, 'server', 'latest', peopleCodec);
add('personOp', 70, 'server', 'reliable', personOpFields);
add('personKey', 71, 'server', 'latest', personKeyFields);
add('document', 72, 'server', 'reliable', documentFields);
add('goals', 73, 'server', 'reliable', goalsFields);
plain('worldThings', 74, 'server', 'reliable', { seq: uint, slots: rosterSlots });
plain('nearSet', 75, 'server', 'reliable', { tick, entries: nearSetEntries });
add('crews', 76, 'server', 'reliable', crews);

// From role to role, and what is published for everybody.
plain('route', 96, 'role', 'reliable', { route: uint, payload: blob(MAX_ROUTE_BYTES) });
add('censusSnapshot', 112, 'document', 'reliable', censusSnapshot);
add('censusDelta', 113, 'document', 'reliable', censusDelta);

/** Every message spec, by type and by code. */
export const MESSAGE_SPECS: readonly MessageSpec[] = SPECS;
const BY_TYPE = new Map<string, MessageSpec>(SPECS.map((s) => [s.type, s]));
const BY_CODE: (MessageSpec | undefined)[] = new Array(256);
for (const s of SPECS) {
  if (BY_CODE[s.code]) throw new Error(`duplicate message code ${s.code}`);
  BY_CODE[s.code] = s;
}

export function specOf<K extends WireMessageType>(type: K): MessageSpec<K> {
  const s = BY_TYPE.get(type);
  if (!s) throw new WireEncodeError(`unknown message type ${type}`);
  return s as unknown as MessageSpec<K>;
}

export function specByCode(code: number): MessageSpec | undefined {
  return BY_CODE[code];
}

/** A random valid instance of a message type (the round-trip suites). */
export function randomMessage<K extends WireMessageType>(type: K, g: Gen): MsgOf<K> {
  return specOf(type).codec.random(g);
}

/** What a waiting 'latest' message is replaced under; null: nothing takes its place by a key (an `outcome` by `operationRole`). */
export function supersedeKey(m: WireMessage): string | null {
  switch (m.type) {
    case 'islandDelta':
      return isControlFrame(m) ? null : `${m.type}:${m.island}`;
    case 'islandKey':
      return `${m.type}:${m.island}`;
    case 'near':
      return `${m.type}:${m.band}`;
    default:
      return specOf(m.type).delivery === 'latest' ? m.type : null;
  }
}

/** A delta whose one member carries its stations alone (`IslandDeltaMessage`). */
export function isControlFrame(m: Pick<IslandDeltaMessage, 'vessels'>): boolean {
  const v = m.vessels[0];
  return v !== undefined && m.vessels.length === 1 && v.stations !== null && v.pose === null && v.supported === null && v.fast === null;
}

/** The key of the deltas that carry the members far from the pilot's own vessel, at a rate of their own; `supersedeKey` is the near part's. */
export const farDeltaKey = (island: number): string => `islandDeltaFar:${island}`;

/** The role of an island operation in a sender's queue; null for every other message. */
export const operationRole = (m: WireMessage): OperationRole | null => (m.type === 'islandOp' ? roleOf(m) : null);

/** Keys of waiting records a message makes useless: deltas are against the last key, near part and far part. */
export const obsoletedKeys = (m: WireMessage): string[] => (m.type === 'islandKey' ? [`islandDelta:${m.island}`, farDeltaKey(m.island)] : []);

/** Whether a receiver that holds the key at `heldKeyTick` of island `heldIsland` can apply a delta. */
export const deltaMatchesKey = (delta: { island: number; keyTick: number }, heldIsland: number | null, heldKeyTick: number | null): boolean => delta.island === heldIsland && delta.keyTick === heldKeyTick;

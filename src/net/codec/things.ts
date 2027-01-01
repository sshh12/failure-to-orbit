/**
 * THINGS, SETTLEMENTS AND GOALS ON THE WIRE: how somebody comes in, what they may ask of the directory, what a goal is, and the
 * documents that say how something is built. A client names what the server has named by its handle and everything else by its id
 * (`said`), so its words work on a new socket too; a server uses handles (`handle`).
 */
import type { Access, AccessLevel } from '@/core/contracts/assembly';
import type { ActionArg } from '@/core/contracts/control';
import type { GoalId, PartKey } from '@/core/contracts/ids';
import type { CraftRef, Goal, GoalRecord, PartRef, PlaceRef, PlanAnswer, Task } from '@/core/contracts/plan';
import type { SettlementAsk } from '@/core/contracts/settlement';
import type { Crew, EnterRequest, LoadRequest, RosterSlot } from '@/core/contracts/things';
import type { View } from '@/core/contracts/view';
import { FRAME_NUMBERS, MAX_DOCUMENT_PART_BYTES } from '@/core/contracts/wire';
import type { CrewsMessage, DocumentMessage, EnteredMessage, FramesMessage, GoalMessage, GoalsMessage, ManageMessage, WantMessage } from '@/core/contracts/wire';
import type { Vec3Tuple } from '@/core/math/vec3';
import { WireEncodeError } from './bytes';
import { accessBits, accessCode, accessOf } from './census';
import { accessLevel, exhaustive, frameRef, handle, handleOrNull, MAX_BLOB_BYTES, partKey, said, spawnSlot, vec3 } from './common';
import { array, blob, bool, enumOf, f32, f64, id, name, nullable, opt, record, struct, text, u8, uint, union, varUint, type Codec, type Opt } from './schema';

const fail = (msg: string): never => {
  throw new WireEncodeError(msg);
};

// -------------------------------------------------------------------------------------- small pieces

const tuple = (c: Codec<number>): Codec<Vec3Tuple> => ({
  min: 3 * c.min,
  write(w, v) {
    if (!Array.isArray(v) || v.length !== 3) fail('not three numbers');
    for (const x of v) c.write(w, x);
  },
  read: (r) => [c.read(r), c.read(r), c.read(r)],
  random: (g) => [c.random(g), c.random(g), c.random(g)],
});
const metres = tuple(f64);

export const access: Codec<Access> = {
  min: 1,
  write: (w, v) => accessCode.write(w, accessBits(v)),
  read: (r) => accessOf(accessCode.read(r)) ?? { use: 'owner', take: 'owner', edit: 'owner' },
  random: (g) => ({ use: accessLevel.random(g), take: accessLevel.random(g), edit: accessLevel.random(g) }) satisfies Record<keyof Access, AccessLevel>,
};

/** A number of the format, always the same: nothing is sent for it. */
const always = <T extends number>(value: T): Codec<T> => ({
  min: 0,
  write(_w, v) {
    if (v !== value) fail(`${String(v)} is not ${value}`);
  },
  read: () => value,
  random: () => value,
});

/** A field that may not be there. */
const never = <T>(why: string): Opt<T> =>
  ({
    min: 0,
    write(_w: unknown, v: unknown) {
      if (v !== undefined) fail(why);
    },
    read: () => undefined,
    random: () => undefined,
  }) as unknown as Opt<T>;

/** One of some codecs behind a byte: `of` says which writes a value. */
function either<T>(of: (v: T) => number, codecs: readonly Codec<unknown>[]): Codec<T> {
  return {
    min: 1,
    write(w, v) {
      const i = of(v);
      w.u8(i);
      codecs[i]!.write(w, v);
    },
    read(r) {
      const i = r.u8();
      if (i < codecs.length) return codecs[i]!.read(r) as T;
      r.fail('badEnum');
      return codecs[0]!.read(r) as T;
    },
    random: (g) => g.pick(codecs).random(g) as T,
  };
}
const only = <T extends string>(word: T): Codec<T> => ({ min: 0, write: () => undefined, read: () => word, random: () => word });

/** A number as short as it can be said: a small whole one, a float32, a float64. */
const number = either<number>((v) => (Number.isSafeInteger(v) && Math.abs(v) < 2 ** 31 && !Object.is(v, -0) ? 0 : Object.is(Math.fround(v), v) ? 1 : 2), [
  { min: 1, write: (w, v) => w.varInt(v as number), read: (r) => r.varInt(), random: (g) => g.int(-1000, 1000) } satisfies Codec<unknown>,
  f32,
  f64,
]);

// --------------------------------------------------------------------------------------- acts, frames

/** Most points of a way that is stated in one go. */
const MAX_POINTS = 8;

export const actionArg: Codec<ActionArg> = union<ActionArg, 'kind'>('kind', {
  none: {},
  number: { value: number },
  part: { key: partKey(said), item: opt(id) },
  partNumber: { key: partKey(said), item: opt(id), value: number },
  use: { key: partKey(said), verb: id, item: id },
  path: { frame: frameRef(said), points: array(tuple(f64), MAX_POINTS), speeds: array(f64, MAX_POINTS) },
});

export const view: Codec<View> = union<View, 'mode'>('mode', {
  ride: {},
  follow: { craft: said },
  free: { clock: said, frame: frameRef(said), pos: metres, vel: tuple(f32) },
});

type FrameEntry = FramesMessage['entries'][number];
const ANCHORED = 128;
const downFrame = frameRef(handle);
const frameEntry: Codec<FrameEntry> = {
  min: 3,
  write(w, e) {
    if (!Number.isInteger(e.index) || e.index < 0 || e.index >= FRAME_NUMBERS) fail(`frames: ${e.index} is no number of the table`);
    w.u8(e.index + (e.anchor ? ANCHORED : 0));
    downFrame.write(w, e.ref);
    if (e.anchor) vec3.write(w, e.anchor);
  },
  read(r) {
    const n = r.u8();
    if (n % ANCHORED >= FRAME_NUMBERS) r.fail('badValue');
    return { index: n % ANCHORED, ref: downFrame.read(r), anchor: n >= ANCHORED ? vec3.read(r) : null };
  },
  random: (g) => ({ index: g.int(0, FRAME_NUMBERS - 1), ref: downFrame.random(g), anchor: g.chance(0.4) ? vec3.random(g) : null }),
};
export const frameEntries: Codec<FrameEntry[]> = array(frameEntry, FRAME_NUMBERS);

// ----------------------------------------------------------------------------------------- coming in

/** Most things one bay order names, and how deep what is loaded may be loaded itself. */
const MAX_LOADS = 16;

function loadOf(deeper: Opt<LoadRequest[]>): Codec<LoadRequest> {
  return struct<LoadRequest>({ bay: id, vehicle: said, name: opt(name), resources: opt(record(record(f64, 64), 256)), load: deeper });
}
const load = array(loadOf(opt(array(loadOf(never('what rides in a load of a load carries nothing itself')), MAX_LOADS))), MAX_LOADS);

export const enterRequest: Codec<EnterRequest> = union<EnterRequest, 'kind'>('kind', {
  craft: { vehicle: said, site: said, pad: nullable(said), slot: spawnSlot, name, owner: opt(said), access: opt(access), load: opt(load) },
  place: { place: said },
  last: {},
  beside: { account: said },
  station: { craft: said, station: opt(id) },
});

type EnterResult = EnteredMessage['result'];
const entered = struct<Omit<Extract<EnterResult, { ok: true }>, 'ok'>>({ clockId: handle, person: uint, station: u8, profile: handle, craft: handleOrNull, say: nullable(text) });
const notEntered = struct<Omit<Extract<EnterResult, { ok: false }>, 'ok'>>({ reason: text, instead: nullable(enterRequest) });
export const enterResult: Codec<EnterResult> = {
  min: 1,
  write(w, v) {
    bool.write(w, v.ok);
    if (v.ok) entered.write(w, v);
    else notEntered.write(w, v);
  },
  read: (r) => (r.bool() ? { ...entered.read(r), ok: true } : { ...notEntered.read(r), ok: false }),
  random: (g) => (g.chance(0.6) ? { ...entered.random(g), ok: true } : { ...notEntered.random(g), ok: false }),
};

// ----------------------------------------------------------------------------------- the directory

type FoundAt = Extract<SettlementAsk, { op: 'found' }>['at'];
const foundAt = either<FoundAt>((v) => (v === null ? 0 : typeof v === 'string' ? 1 : 2), [
  { min: 0, write: () => undefined, read: () => null, random: () => null } satisfies Codec<unknown>,
  said,
  struct<Extract<FoundAt, object>>({ body: said, lat: f64, lon: f64, heading: f64 }),
]);
const saidKey: Codec<PartKey> = partKey(said);

export const settlementAsk: Codec<SettlementAsk> = union<SettlementAsk, 'op'>('op', {
  found: { plan: nullable(said), at: foundAt, name, owner: said },
  anchor: { vesselId: said, settlement: nullable(said), slot: nullable(id), name: opt(name) },
  join: { a: saidKey, b: saidKey },
  part: { a: saidKey, b: saidKey },
  lift: { craft: said },
  edit: { craft: nullable(said), name: opt(name), access: opt(access), owner: opt(said) },
  claimSlot: { slot: id },
  fill: { slot: id, craft: said },
});

export const manageAsk: Codec<ManageMessage['ask']> = union<ManageMessage['ask'], 'kind'>('kind', {
  settlement: { settlement: nullable(said), op: settlementAsk },
  thing: { craft: said, name: opt(name), access: opt(access), owner: opt(said) },
  crew: { crew: nullable(said), name: opt(name), invite: opt(said), answer: opt(bool), remove: opt(said), lead: opt(said) },
  claim: { craft: said },
  scrap: { craft: said },
  prepare: { vehicle: said, site: said, pad: nullable(said), name, access: accessLevel, load: opt(load) },
});

type Invitation = CrewsMessage['invited'][number];
const crew: Codec<Crew> = struct<Crew>({ format: always(1), id: handle, name, members: record(enumOf(['lead', 'member'] as const), 1024), invited: record(f64, 1024) });
export const crews: Codec<Omit<CrewsMessage, 'type'>> = struct<Omit<CrewsMessage, 'type'>>({
  mine: array(crew, 256),
  invited: array(struct<Invitation>({ crew: handle, name, by: handle, untilUpMs: f64 }), 1024),
});

export const rosterSlots: Codec<RosterSlot[]> = array(struct<RosterSlot>({ entry: handle, k: uint, n: uint, state: enumOf(['home', 'out', 'away'] as const), sinceUpMs: f64 }), 65_536);

// --------------------------------------------------------------------------------------------- goals

const MAX_TASKS = 64;
const MAX_GOALS = 256;
const MAX_PLAN_BYTES = 256 * 1024;
const OTHERS = '@';

/** What goals are made of, with the ids as one end says them. */
function goals(ids: Codec<string>): { task: Codec<Task>; goal: Codec<Goal> } {
  // (`mine` and `@` are words of the format, not ids: an id that reads like one is refused.)
  const plainId: Codec<string> = {
    ...ids,
    read(r) {
      const s = ids.read(r);
      if (s === 'mine' || s.startsWith(OTHERS)) r.fail('badValue');
      return s;
    },
    random: (g) => `c${ids.random(g)}`,
  };
  const ofGoal: Codec<string> = {
    min: ids.min,
    write: (w, v) => ids.write(w, v.slice(OTHERS.length)),
    read: (r) => OTHERS + ids.read(r),
    random: (g) => OTHERS + ids.random(g),
  };
  const craft: Codec<CraftRef> = either<CraftRef>((v) => (typeof v === 'string' ? (v === 'mine' ? 0 : v.startsWith(OTHERS) ? 2 : 1) : 'any' in v ? 3 : 4), [
    only('mine'),
    plainId,
    ofGoal,
    struct<Extract<CraftRef, { any: string }>>({ any: only('carry'), of: ids }),
    struct<Extract<CraftRef, { load: string[] }>>({ load: array(id, 8), of: opt(ids) }),
  ]);
  const part: Codec<PartRef> = struct<PartRef>({ craft, part: ids });
  const place: Codec<PlaceRef> = union<PlaceRef, 'kind'>('kind', {
    point: { body: ids, lat: f64, lon: f64, heading: opt(f64) },
    place: { id: ids },
    slot: { settlement: ids, slot: id },
    port: { key: part },
    craft: { craft, offset: opt(metres), drive: opt(id) },
    strip: { site: ids, id, from: enumOf(['start', 'end'] as const) },
  });
  type Plane = Extract<Goal, { kind: 'orbit' }>['plane'];
  const plane = either<Plane>((v) => (v === 'any' ? 0 : 'of' in v ? 2 : 1), [
    only('any'),
    struct<Extract<Plane, { incl: number }>>({ incl: f64, node: opt(f64) }),
    struct<Extract<Plane, { of: CraftRef }>>({ of: craft }),
  ]);
  const goal: Codec<Goal> = union<Goal, 'kind'>('kind', {
    orbit: { body: ids, pe: f64, ap: f64, plane },
    reach: { at: place, speed: opt(f64), height: opt(f64), arrive: enumOf(['stop', 'pass', 'hold'] as const) },
    meet: { with: craft, distance: f64 },
    dock: { with: place, own: opt(part) },
    undock: { own: part },
    load: { craft },
    place: { craft, slot: place, join: bool },
    pump: { from: craft, to: craft, resource: ids, kg: either<number | 'full'>((v) => (v === 'full' ? 0 : 1), [only('full'), f64]) },
    hold: { seconds: nullable(f64) },
    home: {},
    dispose: {},
  });
  return { goal, task: struct<Task>({ craft, goal }) };
}

const asked = array(goals(said).task, MAX_TASKS);
type Asked = GoalMessage['ask'];
type OnGoal<K extends string> = K extends string ? { kind: K; id: GoalId } : never;
export const goalAsk: Codec<Asked> = union<Extract<Asked, { kind: 'set' | 'preview' | 'takeBack' }> | OnGoal<'resume' | 'hold' | 'cancel'>, 'kind'>('kind', {
  set: { id: nullable(said), enter: nullable(enterRequest), tasks: asked, after: array(said, MAX_GOALS), coast: enumOf(['soon', 'live'] as const) },
  preview: { enter: nullable(enterRequest), tasks: asked },
  resume: { id: said },
  hold: { id: said },
  cancel: { id: said },
  takeBack: { cmdId: uint },
});

const goalRecord: Codec<GoalRecord> = struct<GoalRecord>({
  format: always(1),
  id: handle,
  owner: handle,
  enter: nullable(enterRequest),
  craft: handleOrNull,
  tasks: array(goals(handle).task, MAX_TASKS),
  task: uint,
  after: array(handle, MAX_GOALS),
  at: f64,
  state: enumOf(exhaustive<GoalRecord['state']>()(['waiting', 'flying', 'held', 'done', 'failed'] as const)),
  heldBy: nullable(enumOf(['hand', 'owner', 'plan'] as const)),
  dueUpMs: nullable(f64),
  reason: nullable(text),
  leg: nullable(struct<NonNullable<GoalRecord['leg']>>({ kind: handle, say: text, endsAt: nullable(f64) })),
  coast: enumOf(['soon', 'live'] as const),
  learned: record(f64, 64),
  failures: uint,
  endsUpMs: f64,
  version: uint,
});

const utf8 = new TextEncoder();
const utf8Of = new TextDecoder('utf-8', { fatal: true });

/** A plan is shown, never flown, by who receives it, and a model of a leg may put anything into it: it travels as JSON. */
const planAnswer: Codec<PlanAnswer> = {
  min: 1,
  write: (w, v) => blob(MAX_PLAN_BYTES).write(w, utf8.encode(JSON.stringify(v))),
  read(r) {
    const bytes = r.blob(MAX_PLAN_BYTES);
    if (!r.failed) {
      try {
        const v = JSON.parse(utf8Of.decode(bytes)) as PlanAnswer | null;
        if (v !== null && typeof v === 'object' && (v.ok === true ? Array.isArray(v.plan?.legs) : v.ok === false && typeof v.reason === 'string' && Array.isArray(v.missing))) return v;
      } catch {
        // (Refused below.)
      }
      r.fail('badValue');
    }
    return { ok: false, reason: '', missing: [], instead: null };
  },
  random(g) {
    const goal: Goal = { kind: 'hold', seconds: g.int(0, 1000) };
    if (g.chance(0.4)) return { ok: false, reason: g.str(20), missing: [g.id(8)], instead: g.chance(0.5) ? goal : null };
    return { ok: true, plan: { goal, madeAt: g.int(0, 1e12), from: g.id(8), legs: [], total: { dv: g.int(0, 9000), reserve: 0.5, time: 60 }, odds: { p: 0.9, flown: 3, succeeded: 3, weakest: null }, books: [], warnings: [g.str(20)] } };
  },
};

export const goalsFields: Codec<Omit<GoalsMessage, 'type'>> = struct<Omit<GoalsMessage, 'type'>>({
  goals: array(goalRecord, MAX_GOALS),
  plan: nullable(struct<NonNullable<GoalsMessage['plan']>>({ goal: handleOrNull, cmdId: nullable(uint), answer: planAnswer })),
});

// ----------------------------------------------------------------------------------------- documents

type Wanted = WantMessage['docs'][number];
/** Most documents one `want` names. */
export const MAX_WANTED = 64;
export const wanted: Codec<Wanted[]> = array(struct<Wanted>({ kind: enumOf(['settlement', 'settlementState', 'structure', 'thing'] as const), id: said, revision: uint }), MAX_WANTED);

const MAX_PARTS = 4096;
type Part = Omit<DocumentMessage, 'type'>;
const partBytes = blob(MAX_DOCUMENT_PART_BYTES);

/** One part: the encoding and the length are of the whole document, the bytes are the part's. */
const documentBlob: Codec<Part['blob']> = {
  min: 3,
  write(w, v) {
    if (v.encoding !== 'raw' && v.encoding !== 'deflate-raw') fail('document: unknown encoding');
    w.bool(v.encoding === 'deflate-raw');
    varUint(MAX_BLOB_BYTES).write(w, v.rawLength);
    partBytes.write(w, v.bytes);
  },
  read: (r) => ({ encoding: r.bool() ? 'deflate-raw' : 'raw', rawLength: r.varUintMax(MAX_BLOB_BYTES), bytes: partBytes.read(r) }),
  random: (g) => ({ encoding: g.chance(0.7) ? 'deflate-raw' : 'raw', rawLength: g.int(0, 100_000), bytes: partBytes.random(g) }),
};

const documentPart = struct<Part>({ kind: enumOf(exhaustive<Part['kind']>()(['settlement', 'settlementOp', 'settlementState', 'structure', 'thing'] as const)) as Codec<Part['kind']>, id: handle, revision: uint, part: varUint(MAX_PARTS - 1), parts: varUint(MAX_PARTS), blob: documentBlob });
export const documentFields: Codec<Part> = {
  min: documentPart.min,
  write(w, v) {
    if (!(v.part < v.parts)) fail(`document: part ${v.part} of ${v.parts}`);
    documentPart.write(w, v);
  },
  read(r) {
    const v = documentPart.read(r);
    if (!r.failed && v.part >= v.parts) r.fail('badValue');
    return v;
  },
  random(g) {
    const parts = g.int(1, 4);
    return { ...documentPart.random(g), parts, part: g.int(0, parts - 1) };
  },
};

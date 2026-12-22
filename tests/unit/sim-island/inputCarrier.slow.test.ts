/**
 * THE ISLAND'S SIDE OF THE CARRIERS (request contact-docking-8; the lead's decision on request universe-directory-6: the wire
 * carries an island input it has no carrier of its own for as ONE operation `{ op: 'input'; input: bytes }` in the island's
 * OWN input encoding, in place of saying the whole island again to every session).
 *
 *  - `encodeIslandInput` / `decodeIslandInput` (src/sim/island/codec.ts): ONE ENCODING of an input - the island codec version
 *    it is written in, then the input exactly as an island blob of that version writes a queued input. Every kind round-trips;
 *    the bytes after the version are found verbatim in an island blob whose queue holds the input; a reader takes versions 1
 *    to 5 and refuses what it does not read (`IslandOpError`, 'version' / 'format').
 *  - `INPUT_REPLICATION` (src/sim/island/api.ts), FOR EVERY KIND: does a replica APPLY it, is it AUTHORITATIVE-ONLY, does a due
 *    one make the island STEP. For EACH APPLIED KIND, an authoritative island under the canonical cut (recording its log) and a
 *    replica of it that follows the log by the cut and is given `decodeIslandInput(encodeIslandInput(input))` - at the input's
 *    tick, or when the server queued it, or where both stand when the server applied it at once - ARE ONE REPLICATED HASH at
 *    the first landing after the input's tick, at the next control tick and a second later; a replica NOT given it is not (the
 *    input is state in the hash); and the server stepped at the tick of a due one, accepted or refused, as the table says (a
 *    refused lever: no step, no landing). THE REFUSALS: a destruct is refused by `applyInput` on a replica, at once and when a
 *    queued one (from the server's bytes) comes due, with its reason, and the replica follows the `destroy` operation instead.
 * The scene: a Meridian stack in low orbit flown by pilot-a with pilot-b seated in it, another 5 km off with nobody aboard, an
 * admitted copy 5 km the other way; every member on rails (the schedule is what carries the steps).
 */
import { beforeAll, describe, expect, it } from 'vitest';
import { hashLibrary } from '@/core/defs/hash';
import { CONTROL_TICKS } from '@/sim/clock';
import {
  decodeIsland,
  decodeIslandInput,
  encodeIslandInput,
  followSchedule,
  INPUT_REPLICATION,
  IslandOpError,
  ISLAND_CODEC_VERSION,
  nextControlTick,
  nextGridTick,
  steppedAt,
  type AppliedOp,
  type Island,
  type IslandInput,
  type SteppedRun,
} from '@/sim/island';
import { encodeIsland } from '@/sim/island/codec';
import type { IslandImpl } from '@/sim/island/island';
import { encodeVessel } from '@/sim/vessel';
import { controls, HOST, input, islandAt, loadLibrary, orbiter, PILOT, setup, TICK0, type Setup, type Unstamped } from './helpers';

const PILOT_B = 'pilot-b';
const PILOT_C = 'pilot-c';
const DIRECTORY = 'directory';

let s: Setup;
let mu: number;
let leo: number;
beforeAll(async () => {
  s = setup(await loadLibrary());
  mu = s.system.body('earth').mu;
  leo = s.system.body('earth').radius + 300_000;
});

/** The scene, on rails: "alpha" flown by pilot-a (pilot-b seated in it), "beta" 5 km off with nobody aboard, "gamma" an admitted copy 5 km the other way. */
function scene(): Island {
  const island = islandAt(s, 'earth');
  island.add(orbiter(s.defs, 'alpha', 7, mu, leo), { pilot: PILOT, attended: true });
  island.add(orbiter(s.defs, 'beta', 7, mu, leo, { x: 0, y: 0, z: 5000 }));
  island.add(orbiter(s.defs, 'gamma', 7, mu, leo, { x: 0, y: 0, z: -5000 }), { admittedFromHead: 41 });
  // (Seated in the helm's craft as the directory seats an account that owns no craft of the vessel: no craft named. Naming
  // 'alpha', which pilot-a sits in, is refused since request contact-docking-16: a craft another account sits in is hers.)
  expect(island.applyInput(input(island.tick, { kind: 'seat', vesselId: 'alpha', aboard: true }, PILOT_B)).accepted).toBe(true);
  expect(island.seatOf(PILOT_B)!.craftId).toBe('alpha');
  for (const id of ['alpha', 'beta', 'gamma']) island.settle(id);
  island.recordOps = true;
  island.canonicalCut = true;
  return island;
}

/** The key of a command part of craft "alpha" (her control point, stated: version 5). */
function commandPartKey(island: Island): string {
  const v = island.member('alpha')!.vessel;
  const part = v.parts.find((p) => p.command !== null && v.crafts[p.craft]!.craftId === 'alpha')!;
  return `alpha/${part.instanceId}`;
}

/** One input of each kind of the table but the destruct, as the scene's server is given it (`account` its author), and the rate it leaves the island at. */
interface Case {
  name: string;
  input: (island: Island) => { i: Unstamped; account: string };
  rate?: number;
}
const APPLIED: readonly Case[] = [
  { name: 'controls', input: () => ({ i: { kind: 'controls', vesselId: 'alpha', controls: controls({ roll: 0.25 }), sasHold: null }, account: PILOT }) },
  { name: 'reference', input: () => ({ i: { kind: 'reference', vesselId: 'alpha', reference: 'orbit' }, account: PILOT }) },
  { name: 'command lights', input: () => ({ i: { kind: 'command', vesselId: 'alpha', command: { kind: 'lights' } }, account: PILOT }) },
  { name: 'command abort', input: () => ({ i: { kind: 'command', vesselId: 'alpha', command: { kind: 'abort' } }, account: PILOT }) },
  { name: 'command controlPoint', input: (island) => ({ i: { kind: 'command', vesselId: 'alpha', command: { kind: 'controlPoint', partKey: commandPartKey(island) } }, account: PILOT_B }) },
  { name: 'seat', input: () => ({ i: { kind: 'seat', vesselId: 'beta', aboard: true, craftId: 'beta' }, account: PILOT_C }) },
  { name: 'helm', input: () => ({ i: { kind: 'helm', vesselId: 'alpha', pilot: PILOT_B, craftId: null, controlPartKey: null }, account: PILOT }) },
  {
    name: 'add',
    input: () => ({ i: { kind: 'add', vessel: encodeVessel(orbiter(s.defs, 'delta', 7, mu, leo, { x: 0, y: 0, z: 10_000 }), { defsHash: hashLibrary(s.defs) }), bornTick: TICK0, admittedFromHead: null }, account: HOST }),
  },
  { name: 'remove', input: () => ({ i: { kind: 'remove', vesselId: 'beta', reason: 'left' }, account: HOST }) },
  { name: 'reservation', input: () => ({ i: { kind: 'reservation', vesselId: 'gamma', state: 'granted' }, account: DIRECTORY }) },
  // (Pilot-b's reconnect grace ends: her seat ends. Until island codec 9 the case was pilot-a's 'socketLost', which noted the
  // tick in her seat; since then a socket lost or back changes no state - request contact-docking-20 - and no replica differs
  // for not being given it: tests/unit/docking/outageNotState.test.ts.)
  { name: 'timer', input: () => ({ i: { kind: 'timer', timer: 'graceEnd', vesselId: 'alpha' }, account: PILOT_B }) },
  { name: 'rate', input: () => ({ i: { kind: 'rate', rate: 2 }, account: HOST }), rate: 2 },
  { name: 'mergeAt', input: () => ({ i: { kind: 'mergeAt', mergeTick: TICK0 + 100_000 }, account: DIRECTORY }) },
  { name: 'protect', input: () => ({ i: { kind: 'protect', vesselId: 'beta', on: true }, account: HOST }) },
  // ISLAND CODEC VERSION 6: the host's calls of before, as inputs (beta on rails settled again: its conic of the input's tick).
  { name: 'settle', input: () => ({ i: { kind: 'settle', vesselId: 'beta' }, account: HOST }) },
  { name: 'clearing', input: () => ({ i: { kind: 'clearing', a: 'alpha', b: 'beta', on: true, sinceTick: TICK0 }, account: HOST }) },
];

/** A host's pass to `end` by the canonical cut (steps where the island must integrate, rails advances elsewhere), its log kept and its replicated hash at every landing. Fails where the island does not move. */
function hostPass(island: Island, end: number, log: { ops: AppliedOp[]; runs: SteppedRun[] }, at: Map<number, string>): void {
  for (let n = 0; island.tick < end; n++) {
    if (n > 10_000) throw new Error('the host pass did not end');
    const before = island.tick;
    const r = island.mustIntegrate() ? island.step() : island.advanceTo(end);
    for (const op of r.ops) log.ops.push(op);
    if (r.stepped) log.runs.push(r.stepped);
    if (island.tick === before || r.held) throw new Error(`the server did not advance from tick ${before} toward ${end}`);
    at.set(island.tick, island.replicatedHash());
  }
}

/** The replica to `tick` by the server's log, under the cut (the operations it has not taken yet, in order). */
function follow(replica: Island, log: { ops: AppliedOp[]; runs: SteppedRun[] }, taken: { n: number }, tick: number, opsBefore = Infinity): void {
  const ops = log.ops.slice(taken.n).filter((o) => o.tick < opsBefore);
  const sub = { ops: ops.slice(), runs: log.runs.slice() };
  followSchedule(replica, sub, tick, { cut: 'canonical' });
  taken.n += ops.length - sub.ops.length;
}

type Delivery = 'at its tick' | 'when queued' | 'at once';

/**
 * The flight of one input: the server given it for `T` (queued at the start, or - 'at once' - where it stands at the control
 * tick `T`), flown by the host to a second after the next landing of its grid; the replica, decoded from the server's bytes
 * before the input, follows the log and is given the input's bytes as `delivery` says (none: `undefined`). Returns both
 * islands' replicated hashes at the first landing after `T`, at the next control tick and a second later, and whether the
 * server stepped at `T`.
 */
function flight(c: Case, delivery: Delivery, give: boolean): { server: string[]; replica: string[]; steppedAtT: boolean; serverReceipt: boolean; replicaReceipt: boolean | null; T: number } {
  const server = scene();
  const replica = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
  replica.canonicalCut = true;
  expect(replica.replicatedHash()).toBe(server.replicatedHash());
  // T: off the control grid for a queued input (one tick after a control tick); a control tick where the server stands for one applied at once.
  const T = delivery === 'at once' ? nextControlTick(TICK0 + 20) : nextControlTick(TICK0 + 20) + 1;
  const log = { ops: [] as AppliedOp[], runs: [] as SteppedRun[] };
  const at = new Map<number, string>();
  const taken = { n: 0 };
  let stamped: IslandInput;
  let serverReceipt: boolean;
  let replicaReceipt: boolean | null = null;
  if (delivery === 'at once') {
    hostPass(server, T, log, at);
    const { i, account } = c.input(server);
    stamped = input(T, i, account);
    serverReceipt = server.applyInput(stamped).accepted;
  } else {
    const { i, account } = c.input(server);
    stamped = input(T, i, account);
    serverReceipt = server.applyInput(stamped).accepted;
    expect(serverReceipt).toBe(true);
    // Given when the server queued it: the replica queues it alike.
    if (give && delivery === 'when queued') replicaReceipt = replica.applyInput(decodeIslandInput(encodeIslandInput(stamped))).accepted;
  }
  const rate = c.rate ?? 1;
  const E = nextGridTick(T, rate);
  const E2 = E + 30 * CONTROL_TICKS * Math.max(1, Math.floor(rate));
  hostPass(server, E2, log, at);
  // The replica: to T by the log (the operations stamped before T), the input's bytes there, then on.
  follow(replica, log, taken, T, T);
  expect(replica.tick).toBe(T);
  if (give && delivery !== 'when queued') replicaReceipt = replica.applyInput(decodeIslandInput(encodeIslandInput(stamped))).accepted;
  const marks = [...at.keys()].filter((t) => t > T).sort((a, b) => a - b);
  const first = marks[0]!;
  const hashes: string[] = [];
  for (const t of [first, E, E2]) {
    follow(replica, log, taken, t);
    expect(replica.tick).toBe(t);
    hashes.push(replica.replicatedHash());
  }
  return { server: [first, E, E2].map((t) => at.get(t)!), replica: hashes, steppedAtT: steppedAt(log.runs, T), serverReceipt, replicaReceipt, T };
}

describe("the island's own input encoding: encodeIslandInput / decodeIslandInput", () => {
  const samples = (): IslandInput[] => {
    const island = scene();
    const out: IslandInput[] = APPLIED.map((c) => {
      const { i, account } = c.input(island);
      return input(TICK0 + 7, i, account);
    });
    out.push(input(TICK0 + 7, { kind: 'destruct', vesselId: 'beta' }, HOST));
    out.push(input(TICK0 + 7, { kind: 'controls', vesselId: 'alpha', controls: controls({ pitch: -0.5 }), sasHold: { x: 0, y: 0.6, z: 0.8 } }));
    out.push(input(TICK0 + 7, { kind: 'command', vesselId: 'alpha', command: { kind: 'sasMode', mode: 'retrograde' } }));
    out.push(input(TICK0 + 7, { kind: 'command', vesselId: 'alpha', command: { kind: 'armPort', portId: 'alpha/port', armed: true } }));
    out.push(input(TICK0 + 7, { kind: 'reservation', vesselId: 'gamma', state: 'committed' }, DIRECTORY));
    // ISLAND CODEC VERSION 7: a clock's jump (its flights: tests/unit/docking/jump.test.ts).
    out.push(input(TICK0 + 7, { kind: 'jump', toTick: TICK0 + 432_007 }, HOST));
    return out;
  };

  it('every kind of the table round-trips (`settle`, `clearing` and `jump` among them); the version written is the codec\'s (9: an input\'s layout is 7\'s); and the bytes after it are the input as an island blob writes it queued - ONE encoding', () => {
    const all = samples();
    expect(new Set(all.map((i) => i.kind))).toEqual(new Set(Object.keys(INPUT_REPLICATION)));
    for (const x of all) {
      const bytes = encodeIslandInput(x);
      expect([bytes[0], bytes[1]]).toEqual([ISLAND_CODEC_VERSION, 0]);
      expect(ISLAND_CODEC_VERSION).toBe(9);
      expect(decodeIslandInput(bytes), x.kind).toEqual(x);
      // The island's queue holds the same bytes.
      const island = scene();
      if (x.kind === 'destruct' || island.applyInput(x).accepted) {
        if (x.kind === 'destruct') island.applyInput(x);
        const blob = island.encode();
        const body = bytes.subarray(2);
        let found = false;
        for (let k = 0; k + body.length <= blob.length && !found; k++) found = body.every((b, j) => blob[k + j] === b);
        expect(found, `${x.kind}: the input's bytes in the island's queue`).toBe(true);
      }
    }
  });

  it('a reader takes every version the island codec reads (1 to 8), each as it meant then; it refuses what it does not read, and an older version is not written with what it cannot state', () => {
    const lever = input(TICK0 + 3, { kind: 'controls', vesselId: 'alpha', controls: controls({ yaw: 0.125 }), sasHold: null });
    for (const v of [1, 2, 3, 4, 5, 6, 7, 8] as const) {
      const bytes = encodeIslandInput(lever, v);
      expect([bytes[0], bytes[1]]).toEqual([v, 0]);
      expect(decodeIslandInput(bytes)).toEqual(lever);
    }
    // A version-1 seat names no craft (she sits in the craft of the vessel's helm).
    const seat = input(TICK0 + 3, { kind: 'seat', vesselId: 'beta', aboard: true }, PILOT_C);
    expect(decodeIslandInput(encodeIslandInput(seat, 1))).toEqual(seat);
    const refused = (f: () => unknown, problem: string, text: RegExp): void => {
      let caught: unknown = null;
      try {
        f();
      } catch (e) {
        caught = e;
      }
      expect(caught).toBeInstanceOf(IslandOpError);
      expect((caught as IslandOpError).info.problem).toBe(problem);
      expect((caught as IslandOpError).message).toMatch(text);
    };
    refused(() => encodeIslandInput(input(TICK0, { kind: 'seat', vesselId: 'beta', aboard: true, craftId: 'beta' }, PILOT_C), 1), 'format', /names her craft.*version 1/);
    refused(() => encodeIslandInput(input(TICK0, { kind: 'protect', vesselId: 'beta', on: true }, HOST), 2), 'format', /protect.*version 2/);
    refused(() => encodeIslandInput(input(TICK0, { kind: 'reservation', vesselId: 'gamma', state: 'committed' }, DIRECTORY), 3), 'format', /committed.*version 3/);
    refused(() => encodeIslandInput(input(TICK0, { kind: 'settle', vesselId: 'beta' }, HOST), 5), 'format', /settle input.*version 5/);
    refused(() => encodeIslandInput(input(TICK0, { kind: 'clearing', a: 'alpha', b: 'beta', on: true, sinceTick: TICK0 }, HOST), 5), 'format', /clearing input.*version 5/);
    const settle5 = encodeIslandInput(input(TICK0, { kind: 'settle', vesselId: 'beta' }, HOST));
    settle5[0] = 5;
    refused(() => decodeIslandInput(settle5), 'format', /settle input.*version 5/);
    // An island with one queued is not written in an older version.
    const queued = scene();
    expect(queued.applyInput(input(TICK0 + 9, { kind: 'clearing', a: 'alpha', b: 'beta', on: true, sinceTick: TICK0 }, HOST)).accepted).toBe(true);
    refused(() => encodeIsland(queued as IslandImpl, true, 5), 'format', /clearing input queued is not written in version 5/);
    // A jump (version 7): not written in 6, not read as 6; an island with one queued, or in force, not written in 6.
    const jump = input(TICK0 + 9, { kind: 'jump', toTick: TICK0 + 7_209 }, HOST);
    refused(() => encodeIslandInput(jump, 6), 'format', /jump input.*version 6/);
    const jump6 = encodeIslandInput(jump);
    jump6[0] = 6;
    refused(() => decodeIslandInput(jump6), 'format', /jump input.*version 6/);
    const jumping = scene();
    expect(jumping.applyInput(jump).accepted).toBe(true);
    refused(() => encodeIsland(jumping as IslandImpl, true, 6), 'format', /jump queued is not written in version 6/);
    expect(jumping.applyInput(input(jumping.tick, { kind: 'jump', toTick: TICK0 + 7_209 }, HOST)).accepted).toBe(true);
    refused(() => encodeIsland(jumping as IslandImpl, true, 6), 'format', /jump in force is not written in version 6/);
    const good = encodeIslandInput(lever);
    // A version this build does not read.
    for (const v of [0, ISLAND_CODEC_VERSION + 1]) {
      const later = good.slice();
      later[0] = v;
      refused(() => decodeIslandInput(later), 'version', new RegExp(`version ${v} is not one this build reads`));
    }
    // Cut short; followed by more; an unknown kind; what its version cannot state.
    refused(() => decodeIslandInput(good.subarray(0, good.length - 3)), 'format', /does not read/);
    refused(() => decodeIslandInput(new Uint8Array([...good, 0])), 'format', /followed by 1 bytes/);
    const unknown = good.slice();
    unknown[2] = 200;
    refused(() => decodeIslandInput(unknown), 'format', /unknown input kind 200/);
    const protect2 = encodeIslandInput(input(TICK0, { kind: 'protect', vesselId: 'beta', on: true }, HOST));
    protect2[0] = 2;
    refused(() => decodeIslandInput(protect2), 'format', /protect.*version 2/);
  });
});

describe('INPUT_REPLICATION: what a replica does with each kind', () => {
  it('the table: every kind is applied by a replica but the destruct, which is authoritative-only; only the levers and the reference step only when accepted; only the jump never steps', () => {
    expect(Object.entries(INPUT_REPLICATION).filter(([, r]) => r.replica === 'authoritative').map(([k]) => k)).toEqual(['destruct']);
    expect(Object.entries(INPUT_REPLICATION).filter(([, r]) => r.steps === 'accepted').map(([k]) => k)).toEqual(['controls', 'reference']);
    expect(Object.entries(INPUT_REPLICATION).filter(([, r]) => r.steps === 'never').map(([k]) => k)).toEqual(['jump']);
    // (The jump's flights - one landing, no step, the replica one hash with its server - are tests/unit/docking/jump.test.ts.)
    expect(new Set(APPLIED.map((c) => c.input(scene()).i.kind))).toEqual(new Set(Object.keys(INPUT_REPLICATION).filter((k) => k !== 'destruct' && k !== 'jump')));
  });

  for (const c of APPLIED) {
    it(`${c.name}: the server and a replica given its bytes - at its tick, when it was queued, or where both stand - are one replicated hash at the first landing after it, at the next control tick and a second later; a replica not given it is not; the server stepped at its tick`, () => {
      for (const delivery of ['at its tick', 'when queued', 'at once'] as const) {
        const f = flight(c, delivery, true);
        expect(f.serverReceipt, `${delivery}: the server accepted it`).toBe(true);
        expect(f.replicaReceipt, `${delivery}: the replica accepted it`).toBe(true);
        expect(f.replica, `${delivery}: the replica's replicated hash at the first landing after it, the next control tick, a second later`).toEqual(f.server);
        // A due input (queued) makes the server step at its tick: a run of the log and a landing.
        if (delivery !== 'at once') expect(f.steppedAtT, `${delivery}: the server stepped at the input's tick`).toBe(true);
      }
      // THE INPUT IS STATE IN THE HASH: a replica that is not given it is not the server's after its tick.
      const without = flight(c, 'at its tick', false);
      expect(without.replica[0]).not.toBe(without.server[0]);
    });
  }

  it("the levers of a pilot not at the helm, queued: RECORDED for her seat by the server when due, WITHOUT A STEP AND WITHOUT A LANDING at their tick ('accepted': they change nothing the step reads); a replica given their bytes records them alike and is the server's, one not given them is not", () => {
    // (Request contact-docking-16, the lead's decision: a seat's levers are hers, at the helm or not - recorded, never
    // refused for not being at the helm. Until it this case held them refused alike by server and replica, and a replica
    // that followed the log without them the server's: a recorded lever is state, in the seat's bytes and the hash.)
    const server = scene();
    const given = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
    const without = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
    for (const r of [given, without]) r.canonicalCut = true;
    const T = nextControlTick(TICK0 + 20) + 1;
    const lever = input(T, { kind: 'controls', vesselId: 'alpha', controls: controls({ throttle: 1 }), sasHold: null }, PILOT_B);
    expect(server.applyInput(lever).accepted).toBe(true);
    expect(given.applyInput(decodeIslandInput(encodeIslandInput(lever))).accepted).toBe(true);
    const log = { ops: [] as AppliedOp[], runs: [] as SteppedRun[] };
    const at = new Map<number, string>();
    const E = nextControlTick(T);
    hostPass(server, E + 120, log, at);
    expect(steppedAt(log.runs, T)).toBe(false);
    expect(at.has(T)).toBe(false);
    expect(server.seatOf(PILOT_B)!.controls).toEqual(controls({ throttle: 1 }));
    expect(server.member('alpha')!.pilot).not.toBe(PILOT_B);
    for (const r of [given, without]) followSchedule(r, { ops: log.ops.slice(), runs: log.runs.slice() }, E + 120, { cut: 'canonical' });
    expect(given.seatOf(PILOT_B)!.controls).toEqual(controls({ throttle: 1 }));
    expect([at.get(E), at.get(E + 120)]).toEqual([expect.any(String), given.replicatedHash()]);
    expect(without.replicatedHash()).not.toBe(given.replicatedHash());
  });
});

describe("`settle` and `clearing`, the host's calls of before, as inputs (island codec version 6)", () => {
  it('the calls `Island.settle` and `Island.setClearing` are thin senders: an island so called is, byte for byte, the island given the input where it stands', () => {
    const called = scene();
    const given = decodeIsland(s.deps, called.encode());
    called.settle('beta');
    called.setClearing({ a: 'alpha', b: 'gamma' }, true);
    called.setClearing({ a: 'alpha', b: 'nobody' }, true);
    expect(given.applyInput(input(given.tick, { kind: 'settle', vesselId: 'beta' }, HOST)).accepted).toBe(true);
    expect(given.applyInput(input(given.tick, { kind: 'clearing', a: 'alpha', b: 'gamma', on: true, sinceTick: given.tick }, HOST)).accepted).toBe(true);
    // An id that is no member: refused, changing nothing (the call changes nothing alike).
    const nobody = given.applyInput(input(given.tick, { kind: 'clearing', a: 'alpha', b: 'nobody', on: true, sinceTick: given.tick }, HOST));
    expect([nobody.accepted, nobody.reason]).toEqual([false, 'No vessel']);
    expect(given.applyInput(input(given.tick, { kind: 'settle', vesselId: 'nobody' }, HOST)).reason).toBe('No vessel');
    expect(called.clearingPairs.map((p) => `${p.a} ${p.b}`)).toEqual(['alpha gamma']);
    expect(given.encode()).toEqual(called.encode());
  });

  it("a journal of them, replayed on the checkpoint it was kept after (each input from its own bytes, at the tick the live island was given it), makes the live island again, byte for byte - at once, queued, made and taken away", () => {
    const live = scene();
    const checkpoint = live.encode();
    const T = nextControlTick(TICK0 + 20) + 1;
    const journal: { at: number; bytes: Uint8Array }[] = [];
    const end = nextGridTick(T + 41, 1) + 30 * CONTROL_TICKS;
    const give = (island: Island, x: IslandInput): void => {
      expect(island.applyInput(x).accepted, `${x.kind} at ${x.tick}`).toBe(true);
    };
    const inputs = [
      input(TICK0, { kind: 'settle', vesselId: 'gamma' }, HOST),
      input(T, { kind: 'clearing', a: 'alpha', b: 'gamma', on: true, sinceTick: TICK0 }, HOST),
      input(T + 5, { kind: 'settle', vesselId: 'beta' }, HOST),
      input(T + 41, { kind: 'clearing', a: 'alpha', b: 'gamma', on: false, sinceTick: T + 41 }, HOST),
    ];
    for (const x of inputs) {
      journal.push({ at: live.tick, bytes: encodeIslandInput(x) });
      give(live, x);
    }
    const liveLog = { ops: [] as AppliedOp[], runs: [] as SteppedRun[] };
    hostPass(live, end, liveLog, new Map());
    const replay = decodeIsland(s.deps, checkpoint);
    replay.recordOps = true;
    replay.canonicalCut = true;
    for (const j of journal) {
      expect(replay.tick).toBe(j.at);
      give(replay, decodeIslandInput(j.bytes));
    }
    const replayLog = { ops: [] as AppliedOp[], runs: [] as SteppedRun[] };
    hostPass(replay, end, replayLog, new Map());
    expect(replay.tick).toBe(live.tick);
    expect(replay.encode()).toEqual(live.encode());
    expect(replayLog.runs).toEqual(liveLog.runs);
    // What the four did: the pair made at T and taken away at T + 41; both settled.
    expect(live.clearingPairs).toEqual([]);
    expect(steppedAt(liveLog.runs, T) && steppedAt(liveLog.runs, T + 5) && steppedAt(liveLog.runs, T + 41)).toBe(true);
  });
});

describe('THE REFUSALS: a kind a replica does not apply', () => {
  it('a destruct given to a replica is refused at once with its reason, at its tick or for a later one (not queued), and nothing changes; the authoritative island takes it', () => {
    const server = scene();
    const replica = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
    const before = replica.encode();
    for (const tick of [replica.tick, replica.tick + 40]) {
      const r = replica.applyInput(decodeIslandInput(encodeIslandInput(input(tick, { kind: 'destruct', vesselId: 'beta' }, HOST))));
      expect(r.accepted).toBe(false);
      expect(r.reason).toMatch(/^Authoritative only \(a replica does not apply a destruct\): .*'destroy' operation/);
    }
    expect(replica.encode()).toEqual(before);
    expect(server.applyInput(input(server.tick + 40, { kind: 'destruct', vesselId: 'beta' }, HOST)).accepted).toBe(true);
  });

  it("a destruct the server queued, held by a replica decoded from the server's bytes, is refused by the replica when it comes due; the replica follows the server's 'destroy' operation and is the server's island at the first landing after it, at the next control tick and a second later", () => {
    const server = scene();
    const T = nextControlTick(TICK0 + 20) + 1;
    expect(server.applyInput(input(T, { kind: 'destruct', vesselId: 'beta' }, HOST)).accepted).toBe(true);
    // The replica enters after the queue: it holds the destruct.
    const replica = decodeIsland(s.deps, server.encode(), { mode: 'predict' });
    replica.canonicalCut = true;
    expect(replica.replicatedHash()).toBe(server.replicatedHash());
    const log = { ops: [] as AppliedOp[], runs: [] as SteppedRun[] };
    const at = new Map<number, string>();
    const E = nextControlTick(T);
    hostPass(server, E + 120, log, at);
    expect(steppedAt(log.runs, T)).toBe(true);
    expect(log.ops.filter((o) => o.body.op === 'destroy').map((o) => [o.tick, o.vesselId])).toEqual([[T, 'beta']]);
    expect(server.member('beta')).toBeNull();
    const taken = { n: 0 };
    for (const t of [T + 1, E, E + 120]) {
      follow(replica, log, taken, t);
      expect(replica.replicatedHash(), `tick ${t}`).toBe(at.get(t));
    }
    expect(replica.member('beta')).toBeNull();
  });
});

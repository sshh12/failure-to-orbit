/**
 * What happens to an island at a tick, as its bytes: every operation says one thing in one way, so a replica that takes it
 * stands where the server's island stands, and one that contradicts itself is neither written nor read.
 */
import { describe, expect, it } from 'vitest';
import { MAX_ISLAND_INPUT_BYTES } from '@/core/contracts/net';
import { MAX_OUTCOME_MEMBER_BYTES, type IslandOpBody, type IslandOpMessage } from '@/core/contracts/wire';
import { ByteWriter } from '@/net/codec/bytes';
import { decodeFrame, encodeFrame, encodeMessage } from '@/net/codec/framing';
import { operationRole, randomMessage } from '@/net/codec/messages';
import { canonicalPoseOp, isCanonicalPoseOp, ISLAND_INPUT_HEAD_BYTES, islandInputTick, MAX_STEPPED_RUN_TICKS } from '@/net/codec/operations';
import { Gen } from '@/net/codec/schema';
import { SCENE_CRAFT } from '@/net/testing/scenes';
import { decodeIslandInput, encodeIslandInput, INPUT_REPLICATION } from '@/sim/island';
import { said, type Say } from '../../support/said';
import { diff } from './cases/assert';
import { blobOf } from './helpers/onWire';

const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');
const TICK = 112_588_903_840;

const op = (vesselId: string, body: IslandOpBody, tick = 100, over: Partial<IslandOpMessage> = {}): IslandOpMessage => ({ type: 'islandOp', island: 3, epoch: 2, tick, seq: 4711, vesselId, body, checksum: null, ...over });
const CHECKSUM = { partCount: 1, craftHash: 2, massKg: 3 };

const read = (bytes: Uint8Array): ReturnType<typeof decodeFrame> => decodeFrame(bytes, { source: 'server' });
const code = (r: ReturnType<typeof decodeFrame>): string => (r.ok ? 'ok' : r.error.code);
function back(m: IslandOpMessage): IslandOpMessage {
  const r = read(encodeFrame([m]));
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  return r.messages[0] as IslandOpMessage;
}

/** An operation written by hand, so that it can say what no encoder writes. */
function byHand(tick: number, vesselId: string, body: (w: ByteWriter) => void, checksum = false): ReturnType<typeof decodeFrame> {
  const w = new ByteWriter();
  w.varUint(1);
  w.u8(41);
  w.section(() => {
    w.varUint(3);
    w.varUint(2);
    w.f64(tick);
    w.varUint(4711);
    w.str(vesselId);
    body(w);
    w.u8(checksum ? 1 : 0);
    if (!checksum) return;
    w.varUint(1);
    w.varUint(2);
    w.f64(3);
  });
  return read(w.bytes().slice());
}
/** The places of the kinds in the union of the bodies. */
const KIND = { add: 5, remove: 6, rebase: 7, pose: 10, stepped: 11, input: 12 } as const;

describe('an operation and its vessel', () => {
  it('names it whatever happens to it; a vessel that is added is the one it names', () => {
    const split = op('alpha', { op: 'split', slot: 2, cutJoints: [2], newVesselIds: ['alpha~descent-stage'] });
    expect(back(split)).toEqual(split);
    // The piece that keeps the name can be one of the new ones.
    const kept = op('a~c1~900', { op: 'split', slot: 0, cutJoints: [5], newVesselIds: ['a~c1~900'] });
    expect(back(kept)).toEqual(kept);
    const added = op('beta', { op: 'add', vesselId: 'beta', vessel: blobOf(new Uint8Array(40).fill(7)) });
    expect(back(added)).toEqual(added);
    expect(() => encodeFrame([{ ...added, vesselId: 'alpha' }])).toThrow(/adds "beta"/);
    expect(() => encodeFrame([op('', { op: 'remove', slot: 0, reason: 'left' })])).toThrow(/vesselId is empty/);

    const removed = (named: string) =>
      byHand(100, named, (w) => {
        w.u8(KIND.remove);
        w.varUint(0);
        w.u8(0);
      });
    expect(code(removed('alpha'))).toBe('ok');
    expect(code(removed(''))).toBe('badValue');
    const addedBy = (named: string) =>
      byHand(100, named, (w) => {
        w.u8(KIND.add);
        w.str('beta');
        w.u8(0);
        w.blob(new Uint8Array(4));
      });
    expect(code(addedBy('beta'))).toBe('ok');
    expect(code(addedBy('alpha'))).toBe('badValue');
  });

  it('a new orbit frame is of the tick of its stamp', () => {
    const rebase = (stamp: number, epoch: number) => op('alpha', { op: 'rebase', anchor: 0, bodyId: 'sun', r: { x: 1.5e11, y: 0, z: 0 }, v: { x: 0, y: 29_780, z: 0 }, tick: epoch }, stamp);
    expect(back(rebase(482, 482))).toEqual(rebase(482, 482));
    expect(() => encodeFrame([rebase(483, 482)])).toThrow(/tick 482, the stamp is 483/);
    const rebased = (stamp: number, epoch: number) =>
      byHand(stamp, 'alpha', (w) => {
        w.u8(KIND.rebase);
        w.varUint(0);
        w.str('sun');
        for (let i = 0; i < 6; i++) w.f64(i);
        w.f64(epoch);
      });
    expect(code(rebased(482, 482))).toBe('ok');
    expect(code(rebased(483, 482))).toBe('badValue');
  });

  it("a member's whole state is carried as it is, up to its bound", () => {
    const outcome = (bytes: number): IslandOpMessage => op(SCENE_CRAFT, { op: 'outcome', slot: 0, outcomes: ['touchdown', 'asleep'], whole: true, member: blobOf(new Uint8Array(bytes).map((_, i) => (i * 31) & 0xff)) });
    expect(back(outcome(7700))).toEqual(outcome(7700));
    expect(() => encodeFrame([outcome(MAX_OUTCOME_MEMBER_BYTES + 1)])).toThrow();
  });
});

describe('a run of ticks the island was stepped at', () => {
  const stepped = (first: number, count: number, over: Partial<IslandOpMessage> = {}) => op('', { op: 'stepped', first, count }, first + count, over);
  const steppedBy = (tick: number, vesselId: string, first: number, count: number, checksum = false) =>
    byHand(
      tick,
      vesselId,
      (w) => {
        w.u8(KIND.stepped);
        w.f64(first);
        w.varUint(count);
      },
      checksum,
    );

  it('is 26 bytes: one is sent with every pass over an island that flies', () => {
    const m = stepped(112_588_898_392, 12);
    expect(back(m)).toEqual(m);
    expect(encodeMessage(m)).toHaveLength(26);
    expect(encodeMessage(stepped(112_588_898_392, MAX_STEPPED_RUN_TICKS))).toHaveLength(28);
  });

  it('is of one tick at least, is stamped at its end, and is of the island: it names no vessel and has no checksum', () => {
    expect(() => encodeFrame([stepped(1000, 0)])).toThrow(/at least one/);
    expect(() => encodeFrame([stepped(1000, MAX_STEPPED_RUN_TICKS + 1)])).toThrow(/varUint/);
    expect(() => encodeFrame([stepped(1000, -3)])).toThrow();
    expect(() => encodeFrame([stepped(1000.5, 4)])).toThrow(/tick/);
    expect(() => encodeFrame([stepped(1000, 4, { tick: 1003 })])).toThrow(/its stamp is 1004/);
    expect(() => encodeFrame([stepped(1000, 4, { vesselId: 'alpha' })])).toThrow(/names the vessel "alpha"/);
    expect(() => encodeFrame([stepped(1000, 4, { checksum: CHECKSUM })])).toThrow(/checksum/);

    expect(code(steppedBy(1004, '', 1000, 4))).toBe('ok');
    expect(code(steppedBy(1000 + MAX_STEPPED_RUN_TICKS, '', 1000, MAX_STEPPED_RUN_TICKS))).toBe('ok');
    expect(code(steppedBy(1001 + MAX_STEPPED_RUN_TICKS, '', 1000, MAX_STEPPED_RUN_TICKS + 1))).not.toBe('ok');
    expect(code(steppedBy(1004.5, '', 1000.5, 4))).not.toBe('ok');
    for (const bad of [steppedBy(1000, '', 1000, 0), steppedBy(1003, '', 1000, 4), steppedBy(1005, '', 1000, 4), steppedBy(1004, 'alpha', 1000, 4), steppedBy(1004, '', 1000, 4, true)]) expect(code(bad)).toBe('badValue');
  });

  it('waits for nobody and holds nobody up', () => {
    expect(operationRole(stepped(1000, 4))).toEqual({ outcomeOf: null, names: [] });
    expect(operationRole(op('alpha', { op: 'remove', slot: 0, reason: 'left' }))).toEqual({ outcomeOf: null, names: ['3:alpha'] });
  });
});

describe('an input another hand gave the island', () => {
  /** One of every kind a replica applies and no other message carries, and who gave it. */
  const INPUTS: readonly [Say, string][] = [
    [{ kind: 'command', vesselId: 'alpha', command: { kind: 'lights' } }, 'ann'],
    [{ kind: 'command', vesselId: 'alpha', command: { kind: 'abort' } }, 'ann'],
    [{ kind: 'command', vesselId: 'alpha', command: { kind: 'armPort', portId: 'alpha/port', armed: true } }, 'bob'],
    [{ kind: 'command', vesselId: 'alpha', command: { kind: 'undock', portId: 'alpha/port' } }, 'bob'],
    [{ kind: 'command', vesselId: 'alpha', command: { kind: 'controlPoint', partKey: 'alpha/3' } }, 'bob'],
    [{ kind: 'seat', vesselId: 'beta', aboard: true, craftId: 'beta' }, 'bob'],
    [{ kind: 'helm', vesselId: 'alpha', pilot: 'bob', craftId: null, controlPartKey: null }, 'ann'],
    [{ kind: 'add', vessel: new Uint8Array([5, 0, 1, 2, 3, 4, 5, 6]), bornTick: TICK - 40, admittedFromHead: 41 }, 'directory'],
    [{ kind: 'remove', vesselId: 'beta', reason: 'left' }, 'directory'],
    [{ kind: 'reservation', vesselId: 'gamma', state: 'committed' }, 'directory'],
    [{ kind: 'timer', timer: 'handsOff', vesselId: 'alpha' }, 'ann'],
    [{ kind: 'rate', rate: 10_000 }, 'directory'],
    [{ kind: 'mergeAt', mergeTick: TICK + 100_000 }, 'directory'],
    [{ kind: 'protect', vesselId: 'beta', on: true }, 'directory'],
    [{ kind: 'settle', vesselId: 'beta' }, 'directory'],
    [{ kind: 'clearing', a: 'alpha', b: 'beta', on: true, sinceTick: TICK - 400 }, 'directory'],
  ];
  const lights = (tick: number): Uint8Array => encodeIslandInput(said({ kind: 'command', vesselId: 'alpha', command: { kind: 'lights' }, tick, accountId: 'ann', seq: 3 }));
  const carried = (tick: number, input: Uint8Array, over: Partial<IslandOpMessage> = {}, ahead: unknown = 0): IslandOpMessage => op('alpha', { op: 'input', input, ahead: ahead as number }, tick, over);
  const inputBy = (tick: number, vesselId: string, input: Uint8Array, ahead = 0, checksum = false) =>
    byHand(
      tick,
      vesselId,
      (w) => {
        w.u8(KIND.input);
        w.blob(input);
        w.varUint(ahead);
      },
      checksum,
    );

  it("arrives in the island's own bytes, of every kind, for a vessel or for none", () => {
    for (const [say, account] of INPUTS) {
      const input = said({ ...say, tick: TICK, accountId: account, seq: 17 });
      expect(INPUT_REPLICATION[input.kind].replica, input.kind).toBe('apply');
      const m = carried(TICK, encodeIslandInput(input), { vesselId: 'vesselId' in say ? say.vesselId : '' }, 13);
      const got = back(m);
      expect(got, input.kind).toEqual(m);
      expect(got.body.op === 'input' && decodeIslandInput(got.body.input), input.kind).toEqual(input);
      expect(operationRole(m)).toEqual({ outcomeOf: null, names: m.vesselId ? [`3:${m.vesselId}`] : [] });
    }
  });

  it('is stamped at the tick its bytes state, has no checksum, and is no longer than its bound', () => {
    const bytes = lights(TICK);
    expect(islandInputTick(bytes)).toBe(TICK);
    expect(islandInputTick(bytes.subarray(0, ISLAND_INPUT_HEAD_BYTES - 1))).toBeNull();
    expect(() => encodeFrame([carried(TICK + 1, bytes)])).toThrow(/its stamp is its tick/);
    expect(() => encodeFrame([carried(TICK, bytes.subarray(0, 10))])).toThrow(/states no tick/);
    expect(() => encodeFrame([carried(TICK, bytes, { checksum: CHECKSUM })])).toThrow(/checksum/);
    expect(() => encodeFrame([carried(TICK, new Uint8Array(MAX_ISLAND_INPUT_BYTES + 1))])).toThrow();
    expect(code(inputBy(TICK, 'alpha', bytes))).toBe('ok');
    expect(code(inputBy(TICK, '', bytes))).toBe('ok');
    const half = bytes.slice();
    new DataView(half.buffer).setFloat64(3, TICK + 0.5, true);
    for (const bad of [inputBy(TICK + 1, 'alpha', bytes), inputBy(TICK, 'alpha', bytes.subarray(0, 10)), inputBy(TICK, 'alpha', bytes, 0, true), inputBy(TICK, 'alpha', half)]) expect(code(bad)).toBe('badValue');
  });

  it('says how far ahead of the island it was taken: a whole number of ticks, never from before the first', () => {
    for (const ahead of [0, 1, 31, 200, 20_000, TICK]) expect(back(carried(TICK, lights(TICK), {}, ahead)).body, `${ahead}`).toMatchObject({ ahead });
    for (const ahead of [null, -1, 1.5, Number.NaN, '3']) expect(() => encodeFrame([carried(TICK, lights(TICK), {}, ahead)]), String(ahead)).toThrow();
    expect(() => encodeFrame([carried(5, lights(5), {}, 6)])).toThrow(/stood before tick 0/);
    expect(code(inputBy(5, 'alpha', lights(5), 5))).toBe('ok');
    expect(code(inputBy(5, 'alpha', lights(5), 6))).toBe('badValue');
  });
});

describe('a pose the server puts right', () => {
  const S = 2 ** 34;
  const given = { op: 'pose' as const, slot: 3, r: { x: 1.5e11 + 0.123456, y: -2.5e10, z: 7.25 }, v: { x: 29_780.5, y: -0.001, z: 3 }, q: { x: 0.1, y: -0.7, z: 0.2, w: Math.sqrt(1 - 0.01 - 0.49 - 0.04) }, w: { x: 0.0123456789, y: -0.5, z: 0 } };
  const poseBy = (largest: number, steps: readonly number[], rate: readonly number[] = [0, 0, 0]) =>
    byHand(100, 'alpha', (w) => {
      w.u8(KIND.pose);
      w.varUint(0);
      for (let i = 0; i < 6; i++) w.f64(i);
      w.u8(largest);
      for (const x of [...steps, ...rate]) w.varInt(x);
    });

  it('has one form, which the sender takes itself before it sends it: place and speed exact, attitude and turn on their grids', () => {
    const one = canonicalPoseOp(given);
    expect(isCanonicalPoseOp(one)).toBe(true);
    expect(isCanonicalPoseOp(given)).toBe(false);
    expect(() => encodeFrame([op(SCENE_CRAFT, given)])).toThrow(/canonical/);
    expect(() => encodeFrame([op(SCENE_CRAFT, { ...one, w: given.w })])).toThrow(/pose\.w/);
    expect(() => encodeFrame([op(SCENE_CRAFT, { ...one, q: { x: 0, y: 0, z: 0, w: 1.5 } })])).toThrow(/unit/);
    const got = back(op(SCENE_CRAFT, one)).body as typeof given;
    expect(diff(got, one)).toBeNull();
    expect([got.r, got.v]).toEqual([given.r, given.v]);
    // (q and -q are one attitude: the grid keeps the largest component positive.)
    const sign = got.q.y * given.q.y < 0 ? -1 : 1;
    for (const k of ['x', 'y', 'z', 'w'] as const) expect(Math.abs(got.q[k] - sign * given.q[k])).toBeLessThan(2 ** -33);
    for (const k of ['x', 'y', 'z'] as const) expect(Math.abs(got.w[k] - given.w[k])).toBeLessThanOrEqual(0.5e-6);
    const still = { ...given, q: { x: 0, y: 0, z: 0, w: 1 }, w: { x: 0, y: 0, z: 0 } };
    expect(() => canonicalPoseOp({ ...still, w: { x: 2e6, y: 0, z: 0 } })).toThrow(/out of range/);
    expect(() => canonicalPoseOp({ ...still, q: { x: 0, y: 0, z: 0, w: 1.001 } })).toThrow(/unit/);
  });

  it('is refused in any other form: another component named the largest, a tie named late, a turn out of range', () => {
    const good = poseBy(1, [Math.round(0.6 * S), 0, 0]);
    const x = Math.round(0.6 * S) / S;
    expect(good.ok && (good.messages[0] as IslandOpMessage).body).toMatchObject({ q: { x, y: Math.sqrt(1 - x * x), z: 0, w: 0 } });
    expect(code(poseBy(1, [Math.round(0.8 * S), 0, 0]))).toBe('badValue');
    // Four components alike: the first of them is the one that is left out.
    expect(code(poseBy(0, [S / 2, S / 2, S / 2]))).toBe('ok');
    for (const late of [1, 2, 3]) expect(code(poseBy(late, [S / 2, S / 2, S / 2]))).not.toBe('ok');
    expect(code(poseBy(0, [S, S, 0]))).not.toBe('ok');
    expect(code(poseBy(4, [0, 0, 0]))).not.toBe('ok');
    expect(code(poseBy(0, [0, 0, 0], [2 ** 40, -(2 ** 40), 1]))).toBe('ok');
    expect(code(poseBy(0, [0, 0, 0], [2 ** 40 + 1, 0, 0]))).toBe('badValue');
  });
});

it('operations drawn at random are of every kind and each is a valid one', () => {
  const g = new Gen(9);
  const kinds = new Set<string>();
  const routes = new Set<number>();
  for (let i = 0; i < 4000; i++) {
    const m = randomMessage('islandOp', g);
    kinds.add(m.body.op);
    if (m.body.op === 'input') routes.add(m.body.ahead < 128 ? 1 : m.body.ahead < 16_384 ? 2 : 3);
    const again = back(m);
    expect(again).toEqual(m);
    expect(hex(encodeFrame([again]))).toBe(hex(encodeFrame([m])));
  }
  expect(kinds.size).toBe(13);
  expect(routes.size).toBe(3);
});

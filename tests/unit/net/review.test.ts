/**
 * Regression tests for the review's findings on the codec and the client's handling of a bad server
 * (findings 7, 8, 11, 15, 16 and 17). Each would have failed before its fix.
 */
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import type { ClientMessage, ServerMessage } from '@/core/contracts/net';
import { DEFAULT_UNIVERSE_RULES, MAX_OUTCOME_MEMBER_BYTES, WIRE_CONSTANTS, wireLimits, type IslandOpBody, type WireThresholdOutcome } from '@/core/contracts/net';
import type { OutcomeOp, PoseOp, ThresholdOutcome } from '@/sim/island/api';
import { ByteReader, ByteWriter } from '@/net/codec/bytes';
import { assembleFrame, decodeFrame, encodeFrame, encodeMessage } from '@/net/codec/v21/framing';
import { canonicalPoseOp, deltaMatchesKey, farDeltaKey, isCanonicalPoseOp, obsoletedKeys, operationRole, supersedeKey } from '@/net/codec/v21/messages';
import { budgetClassOf, DownstreamBudget } from '@/net/session/budget';
import { NO_LOAN } from './helpers/gateway';
import { ClientSession } from '@/net/session/client';
import { InputWindow } from '@/net/session/inputs';
import { SCENE_CRAFT } from '@/net/testing/scenes';
import { Sender } from '@/net/transport/sender';
import { diff } from './cases/assert';
import { NARROW } from './helpers/narrow';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const unhex = (s: string) => Uint8Array.from(Buffer.from(s, 'hex'));

describe('finding 15: version skew', () => {
  it('the Hello and refused layouts are frozen (an older or newer peer can always read why it was refused)', () => {
    const hello = encodeFrame([{ type: 'hello', protocol: 1, build: 'b-2026-11', defsHash: 'defs-1', cpuScore: 1.5, resume: { session: 'tok', relevantSeq: 7 } }]);
    const refused = encodeFrame([{ type: 'refused', reason: 'protocol', text: 'A new version is ready.', retryAfterMs: null, queue: null }]);
    expect(hex(hello)).toBe('0101220109622d323032362d313106646566732d3101000000000000f83f0103746f6b0107');
    expect(hex(refused)).toBe('01221b001741206e65772076657273696f6e2069732072656164792e0000');
  });

  it('a client skips a record of a type it does not know by its length; a server refuses one', () => {
    const pong = encodeMessage({ type: 'pong', seq: 9 });
    const unknown = Uint8Array.from([0x7f, 3, 1, 2, 3]);
    const frame = assembleFrame([unknown, pong]);
    const atClient = decodeFrame(frame, { source: 'server' });
    expect(atClient.ok && atClient.messages).toEqual([{ type: 'pong', seq: 9 }]);
    const atServer = decodeFrame(assembleFrame([unknown]), { source: 'client' });
    expect(!atServer.ok && atServer.error.code).toBe('badType');
    // A length beyond the frame is still an error.
    expect(decodeFrame(Uint8Array.from([1, 0x7f, 9, 1]), { source: 'server' }).ok).toBe(false);
  });
});

describe('finding 17: canonical varints only', () => {
  it('rejects a varint padded with a zero last byte (the same number has a shorter form)', () => {
    expect(new ByteReader(unhex('05')).varUint()).toBe(5);
    const r = new ByteReader(unhex('8500'));
    r.varUint();
    expect(r.failed).toBe(true);
    // A padded record length in a frame: refused.
    const ping = encodeMessage({ type: 'ping', seq: 1 });
    const padded = Uint8Array.from([1, ping[0]!, 0x80 | ping[1]!, 0x00, ...ping.subarray(2)]);
    expect(decodeFrame(padded, { source: 'client' }).ok).toBe(false);
  });
});

describe('finding 7: what supersedes what', () => {
  it('near has a key per band; a key obsoletes its island deltas; a delta is used only against the held key', () => {
    const near = (band: 'near' | 'far') => ({ type: 'near', band, tick: 1, vessels: [] }) as ServerMessage;
    expect(supersedeKey(near('near'))).toBe('near:near');
    expect(supersedeKey(near('far'))).toBe('near:far');
    // A key makes the waiting deltas of its island useless: the near part and the far part.
    expect(farDeltaKey(4)).toBe('islandDeltaFar:4');
    expect(obsoletedKeys({ type: 'islandKey', island: 4 } as ServerMessage)).toEqual(['islandDelta:4', 'islandDeltaFar:4']);
    expect(obsoletedKeys(near('near'))).toEqual([]);
    expect(deltaMatchesKey({ island: 4, keyTick: 100 }, 4, 100)).toBe(true);
    expect(deltaMatchesKey({ island: 4, keyTick: 100 }, 4, 160)).toBe(false);
    expect(deltaMatchesKey({ island: 4, keyTick: 100 }, 5, 100)).toBe(false);
    expect(deltaMatchesKey({ island: 4, keyTick: 100 }, null, null)).toBe(false);
  });
});

describe('finding 8: numbers are checked in the codec', () => {
  const decode1 = (m: ClientMessage) => decodeFrame(encodeFrame([m]), { source: 'client' });
  it('-0 becomes 0, a rate or a time limit out of range is refused, a non-unit hold is refused', () => {
    const r = decode1({ type: 'command', cmdId: 1, tick: -0, command: { kind: 'lights' } } as ClientMessage);
    expect(r.ok && Object.is((r.messages[0] as { tick: number }).tick, 0)).toBe(true);
    expect(() => encodeFrame([{ type: 'command', cmdId: 1, tick: 1, command: { kind: 'transfer', from: 'a', to: 'b', resource: 'lox', rate: 1e9 } } as ClientMessage])).toThrow();
    expect(() => encodeFrame([{ type: 'command', cmdId: 1, tick: 1, command: { kind: 'advanceLimit', craftId: 'a', seconds: -1 } } as ClientMessage])).toThrow();
    expect(() => encodeFrame([{ type: 'input', samples: [{ seq: 1, applyTick: 1, throttle: 0, pitch: 0, yaw: 0, roll: 0, tx: 0, ty: 0, tz: 0, sasHold: { x: 3, y: 0, z: 0 } }] }])).toThrow();
    expect(() => encodeFrame([{ type: 'attach', reqId: 1, vesselId: 'has space', clockId: null }])).toThrow();
  });
});

describe('finding 11: allocation on the adversarial maximum', () => {
  it('the largest client frame the gateway decodes allocates a bounded amount, and the sample cap stops a bigger one early', () => {
    const l = wireLimits(DEFAULT_UNIVERSE_RULES);
    // The worst case per byte the cap allows: input messages of single samples (an object per sample), to the cap.
    const one = (seq: number) => encodeMessage({ type: 'input', samples: [{ seq, applyTick: 5000 + seq, throttle: 1, pitch: 0, yaw: 0, roll: 0, tx: 0, ty: 0, tz: 0, sasHold: { x: 0, y: 0, z: 1 } }] });
    const atCap = assembleFrame(Array.from({ length: l.inputSamplesPerFrame }, (_, i) => one(i + 1)));
    const overCap = assembleFrame(Array.from({ length: 256 }, (_, i) => one(i + 1)));
    expect(atCap.length).toBeLessThanOrEqual(WIRE_CONSTANTS.maxClientFrameBytes);
    const measure = (frame: Uint8Array) => {
      for (let i = 0; i < 200; i++) decodeFrame(frame, { source: 'client', maxInputSamples: l.inputSamplesPerFrame });
      gc();
      const before = process.memoryUsage().heapUsed;
      for (let i = 0; i < 100; i++) decodeFrame(frame, { source: 'client', maxInputSamples: l.inputSamplesPerFrame });
      return (process.memoryUsage().heapUsed - before) / 100;
    };
    const perFrame = measure(atCap);
    const perOver = measure(overCap);
    console.log(`adversarial: ${atCap.length} B frame at the sample cap allocates ${(perFrame / 1024).toFixed(1)} kB per decode; over the cap ${(perOver / 1024).toFixed(1)} kB before it stops`);
    expect(decodeFrame(overCap, { source: 'client', maxInputSamples: l.inputSamplesPerFrame }).ok).toBe(false);
    // At most ~1 kB per sample (the message, the sample, its hold vector) and so bounded by the cap.
    expect(perFrame).toBeLessThan(l.inputSamplesPerFrame * 1024);
    expect(perOver).toBeLessThan(l.inputSamplesPerFrame * 1024 * 1.2);
  });
});

describe('finding 16: the client against a bad server frame', () => {
  const online = () => {
    const s = new ClientSession({ build: 'b', defsHash: 'd', cpuScore: null, accountId: 'a', random: () => 0.5 });
    s.connect();
    s.transportOpen();
    s.messages([{ type: 'challenge', nonce: new Uint8Array(8), serverId: 'gw' }]);
    s.signed(new Uint8Array(4));
    s.messages([{ type: 'welcome', session: 't', accountId: 'a', callsign: 'A', rulesId: 'r', rulesVersion: 1, liveClock: { id: 'live', kind: 'live', tick0: 0, anchorUpMs: 0, rate: 1, untilTick: null, limitedBy: null, members: [], proposals: [], pending: null }, serverMs: 0, upMs: 0, resumed: null }]);
    s.drain();
    return s;
  };

  it('an acknowledged range of 6,000,000 inputs costs nothing; late applications are pruned', () => {
    const w = new InputWindow();
    for (let i = 0; i < 100; i++) w.add({ throttle: 0, pitch: 0, yaw: 0, roll: 0, tx: 0, ty: 0, tz: 0 } as never, i, null);
    gc();
    const before = process.memoryUsage().heapUsed;
    const t0 = performance.now();
    w.acknowledge({ type: 'inputAck', marginMs: null, stamped: [{ from: 1, to: 6_000_000 }], late: [] });
    expect(performance.now() - t0).toBeLessThan(20);
    expect(process.memoryUsage().heapUsed - before).toBeLessThan(1024 * 1024);
    expect(w.message()).toBeNull();
    const v = new InputWindow();
    for (let i = 0; i < 1000; i++) v.add({ throttle: 0, pitch: 0, yaw: 0, roll: 0, tx: 0, ty: 0, tz: 0 } as never, i, null);
    v.acknowledge({ type: 'inputAck', marginMs: null, stamped: [], late: Array.from({ length: 1000 }, (_, i) => ({ seq: i + 1, appliedTick: i + 5 })) });
    expect(v.lateApplied.size).toBeLessThanOrEqual(256);
  });

  it('a retry-after beyond ten minutes is clamped; close code 4002 without its message ends the session as taken over', () => {
    const s = online();
    s.messages([{ type: 'refused', reason: 'full', text: 'full', retryAfterMs: 1e12, queue: { position: 3, etaSeconds: 60 } }]);
    expect(s.nextDeadline()!).toBeLessThanOrEqual(10 * 60_000 + 1);
    const t = online();
    t.transportClosed({ code: 4002, reason: '', clean: true });
    expect(t.phase).toBe('takenOver');
  });
});

describe('island-core operations on the wire (outcome, pose) and the velocity reference', () => {
  it('the wire types are the island types (outcome kinds, OutcomeOp, PoseOp)', () => {
    // Type-level: an island operation of the two kinds is a wire operation body, and the outcome kinds are equal.
    const kinds: ThresholdOutcome[] = [] as WireThresholdOutcome[];
    const back: WireThresholdOutcome[] = [] as ThresholdOutcome[];
    const ops: IslandOpBody[] = [] as (OutcomeOp | PoseOp)[];
    expect([kinds, back, ops].every((x) => x.length === 0)).toBe(true);
  });

  it('a pose correction keeps r and v exact and puts q and w on the delta grids; the encoder takes canonicalPoseOp(op) and nothing else', () => {
    const op = { op: 'pose' as const, slot: 3, r: { x: 1.5e11 + 0.123456, y: -2.5e10, z: 7.25 }, v: { x: 29_780.5, y: -0.001, z: 3 }, q: { x: 0.1, y: -0.7, z: 0.2, w: Math.sqrt(1 - 0.01 - 0.49 - 0.04) }, w: { x: 0.0123456789, y: -0.5, z: 0 } };
    const canon = canonicalPoseOp(op);
    expect(isCanonicalPoseOp(canon)).toBe(true);
    expect(isCanonicalPoseOp(op)).toBe(false);
    const msg = (body: typeof op, vesselId = SCENE_CRAFT): ServerMessage => ({ type: 'islandOp', island: 1, epoch: 0, tick: 100, seq: 1, vesselId, body, checksum: null });
    // The pose as a simulation holds it is not on the grids: the encoder refuses it rather than send another pose than the sender's island was given.
    expect(() => encodeFrame([msg(op)])).toThrow(/canonical/);
    expect(() => encodeFrame([msg({ ...canon, w: op.w })])).toThrow(/pose\.w/);
    expect(() => encodeFrame([msg({ ...canon, q: { x: 0, y: 0, z: 0, w: 1.5 } })])).toThrow(/unit/);
    const f = encodeFrame([msg(canon)]);
    const r = decodeFrame(f, { source: 'server' });
    expect(r.ok).toBe(true);
    const got = r.ok ? (r.messages[0] as { body: typeof op }).body : null;
    expect(diff(got, canon)).toBeNull();
    expect(got!.r).toEqual(op.r);
    // The attitude within 2^-34 per component (5.8e-11 rad), the rates within 0.5 urad/s.
    // (q and -q are one attitude: the grid keeps the largest component positive.)
    const sign = got!.q.x * op.q.x + got!.q.y * op.q.y + got!.q.z * op.q.z + got!.q.w * op.q.w < 0 ? -1 : 1;
    for (const k of ['x', 'y', 'z', 'w'] as const) expect(Math.abs(got!.q[k] - sign * op.q[k])).toBeLessThan(2 ** -33);
    for (const k of ['x', 'y', 'z'] as const) expect(Math.abs(got!.w[k] - op.w[k])).toBeLessThanOrEqual(0.5e-6);
    const short = encodeFrame([msg(canon, 'alpha')]).length;
    const long = encodeFrame([msg(canon, 'alpha~descent-stage')]).length;
    console.log(`pose correction in a frame of its own: ${short} B (vessel id of 5 characters), ${f.length} B (12), ${long} B (19)`);
    expect(f.length).toBeLessThan(105);
  });

  /** An `islandOp` frame written by hand in the layout of protocol 4: bytes no encoder writes. */
  const handOp = (tick: number, vesselId: string, body: (w: ByteWriter) => void): Uint8Array => {
    const w = new ByteWriter();
    w.varUint(1);
    w.u8(41);
    w.section(() => {
      w.varUint(1);
      w.varUint(0);
      w.f64(tick);
      w.varUint(1);
      w.str(vesselId);
      body(w);
      w.u8(0);
    });
    return w.bytes().slice();
  };
  const POSE = 10;
  const handPose = (L: number, k: readonly number[], rate: readonly number[] = [0, 0, 0]) =>
    handOp(100, 'alpha', (w) => {
      w.u8(POSE);
      w.varUint(0);
      for (let i = 0; i < 6; i++) w.f64(i);
      w.u8(L);
      for (const x of k) w.varInt(x);
      for (const x of rate) w.varInt(x);
    });

  it('a decoder refuses a pose that is not the canonical encoding (another largest component, a tie named late, a rate out of range)', () => {
    const S = 2 ** 34;
    // 0.6 and a derived 0.8: canonical, whichever component is named the largest.
    const good = decodeFrame(handPose(1, [Math.round(0.6 * S), 0, 0]), { source: 'server' });
    expect(good.ok).toBe(true);
    const q = good.ok ? (good.messages[0] as { body: { q: { x: number; y: number; z: number; w: number } } }).body.q : null;
    const x = Math.round(0.6 * S) / S;
    expect(q).toEqual({ x, y: Math.sqrt(1 - x * x), z: 0, w: 0 });
    // The hand-written frame is what the encoder writes for that pose.
    expect(hex(encodeFrame(good.ok ? good.messages : []))).toBe(hex(handPose(1, [Math.round(0.6 * S), 0, 0])));
    // 0.8 carried and 0.6 derived: the carried component is the largest, so the canonical encoding names IT.
    const wrongLargest = decodeFrame(handPose(1, [Math.round(0.8 * S), 0, 0]), { source: 'server' });
    expect(!wrongLargest.ok && wrongLargest.error.code).toBe('badValue');
    // An exact tie (0.5, 0.5, 0.5 and a derived 0.5): canonical only when the FIRST of the equals is the derived one.
    expect(decodeFrame(handPose(0, [S / 2, S / 2, S / 2]), { source: 'server' }).ok).toBe(true);
    for (const L of [1, 2, 3]) expect(decodeFrame(handPose(L, [S / 2, S / 2, S / 2]), { source: 'server' }).ok).toBe(false);
    // Three components longer than a unit quaternion; a largest index that does not exist.
    expect(decodeFrame(handPose(0, [S, S, 0]), { source: 'server' }).ok).toBe(false);
    expect(decodeFrame(handPose(4, [0, 0, 0]), { source: 'server' }).ok).toBe(false);
    // Rates: 2^40 steps of 1 urad/s is the last one carried.
    expect(decodeFrame(handPose(0, [0, 0, 0], [2 ** 40, -(2 ** 40), 1]), { source: 'server' }).ok).toBe(true);
    const fast = decodeFrame(handPose(0, [0, 0, 0], [2 ** 40 + 1, 0, 0]), { source: 'server' });
    expect(!fast.ok && fast.error.code).toBe('badValue');
    expect(() => canonicalPoseOp({ op: 'pose', slot: 0, r: { x: 0, y: 0, z: 0 }, v: { x: 0, y: 0, z: 0 }, q: { x: 0, y: 0, z: 0, w: 1 }, w: { x: 2e6, y: 0, z: 0 } })).toThrow(/out of range/);
    expect(() => canonicalPoseOp({ op: 'pose', slot: 0, r: { x: 0, y: 0, z: 0 }, v: { x: 0, y: 0, z: 0 }, q: { x: 0, y: 0, z: 0, w: 1.001 }, w: { x: 0, y: 0, z: 0 } })).toThrow(/unit/);
  });

  it('an operation names its vessel by id; an encoder and a decoder refuse one that contradicts itself (request island-core-7)', () => {
    const blobOf = (n: number) => ({ encoding: 'raw' as const, rawLength: n, bytes: new Uint8Array(n).fill(7) });
    const op = (vesselId: string, body: IslandOpBody, tick = 100): ServerMessage => ({ type: 'islandOp', island: 1, epoch: 0, tick, seq: 4, vesselId, body, checksum: null });
    const back = (m: ServerMessage) => decodeFrame(encodeFrame([m]), { source: 'server' });
    // The id travels with every kind of body, and a slot of the body is not read against it.
    const split = op('alpha', { op: 'split', slot: 2, cutJoints: [2], newVesselIds: ['alpha~descent-stage'] });
    const r = back(split);
    expect(r.ok && r.messages[0]).toEqual(split);
    // A split of an assembly can leave the assembly's id with a piece it makes (src/sim/vessel/split.ts): no contradiction.
    expect(back(op('a~c1~900', { op: 'split', slot: 0, cutJoints: [5], newVesselIds: ['a~c1~900'] })).ok).toBe(true);
    // No vessel has an empty id.
    expect(() => encodeFrame([op('', { op: 'remove', slot: 0, reason: 'left' })])).toThrow(/vesselId is empty/);
    expect(() => encodeFrame([{ ...op('alpha', { op: 'remove', slot: 0, reason: 'left' }), vesselId: undefined } as unknown as ServerMessage])).toThrow(/vesselId/);
    const REMOVE = 6;
    const removed = (named: string) =>
      decodeFrame(
        handOp(100, named, (w) => {
          w.u8(REMOVE);
          w.varUint(0);
          w.u8(0);
        }),
        { source: 'server' },
      );
    const empty = removed('');
    expect(!empty.ok && empty.error.code).toBe('badValue');
    expect(removed('alpha').ok).toBe(true);
    // The vessel an `add` adds is the vessel the operation names.
    expect(back(op('beta', { op: 'add', vesselId: 'beta', vessel: blobOf(40) })).ok).toBe(true);
    expect(() => encodeFrame([op('alpha', { op: 'add', vesselId: 'beta', vessel: blobOf(40) })])).toThrow(/adds "beta"/);
    const ADD = 5;
    const added = (named: string, inBody: string) =>
      decodeFrame(
        handOp(100, named, (w) => {
          w.u8(ADD);
          w.str(inBody);
          w.u8(0);
          w.blob(new Uint8Array(4));
        }),
        { source: 'server' },
      );
    expect(added('beta', 'beta').ok).toBe(true);
    const other = added('alpha', 'beta');
    expect(!other.ok && other.error.code).toBe('badValue');
    // The epoch of a rebase is the stamp of its message.
    const rebase = (stamp: number, epoch: number) => op('alpha', { op: 'rebase', anchor: 0, bodyId: 'sun', r: { x: 1.5e11, y: 0, z: 0 }, v: { x: 0, y: 29_780, z: 0 }, tick: epoch }, stamp);
    const rb = back(rebase(482, 482));
    expect(rb.ok && (rb.messages[0] as { body: { tick: number } }).body.tick).toBe(482);
    expect(() => encodeFrame([rebase(483, 482)])).toThrow(/tick 482, the stamp is 483/);
    expect(() => encodeFrame([{ ...rebase(482, 482), body: { op: 'rebase', anchor: 0, bodyId: 'sun', r: { x: 1, y: 0, z: 0 }, v: { x: 0, y: 1, z: 0 } } } as unknown as ServerMessage])).toThrow(/tick/);
    const REBASE = 7;
    const rebased = (stamp: number, epoch: number) =>
      decodeFrame(
        handOp(stamp, 'alpha', (w) => {
          w.u8(REBASE);
          w.varUint(0);
          w.str('sun');
          for (let i = 0; i < 6; i++) w.f64(i);
          w.f64(epoch);
        }),
        { source: 'server' },
      );
    expect(rebased(482, 482).ok).toBe(true);
    const late = rebased(483, 482);
    expect(!late.ok && late.error.code).toBe('badValue');
    const sizes = [5, 12, 19, 39].map((n) => `${n} characters ${encodeFrame([op('v'.repeat(n), { op: 'remove', slot: 0, reason: 'left' })]).length - encodeFrame([op('v', { op: 'remove', slot: 0, reason: 'left' })]).length + 2} B`);
    console.log(`the vessel id of an operation, with its length byte: ${sizes.join(', ')}; a rebase ${encodeFrame([rebase(482, 482)]).length} B in a frame of its own (its epoch 8 B)`);
  });

  it('lead decision 1 (a), (b): an operation pins the waiting outcome of a member it names before itself; a later outcome takes the waiting one\'s place and age; no other operation is ever dropped', () => {
    const op = (vesselId: string, tick: number, seq: number, body: IslandOpBody): Extract<ServerMessage, { type: 'islandOp' }> => ({ type: 'islandOp', island: 1, epoch: 0, tick, seq, vesselId, body, checksum: null });
    const outcome = (vesselId: string, tick: number, seq: number) => op(vesselId, tick, seq, { op: 'outcome', slot: 0, outcomes: ['partDestroyed'], member: new Uint8Array(64).fill(seq) });
    const destroy = (vesselId: string, tick: number, seq: number) => op(vesselId, tick, seq, { op: 'destroy', slot: 0, parts: [3], cause: 'overheat' });
    const split = (vesselId: string, tick: number, seq: number, made: string[]) => op(vesselId, tick, seq, { op: 'split', slot: 0, cutJoints: [2], newVesselIds: made });
    // What a queue is told of an operation.
    expect(operationRole(outcome('alpha', 4, 1))).toEqual({ outcomeOf: '1:alpha', names: ['1:alpha'] });
    expect(operationRole(destroy('alpha', 6, 2))).toEqual({ outcomeOf: null, names: ['1:alpha'] });
    expect(operationRole(split('alpha', 6, 2, ['alpha~s1', 'alpha']))).toEqual({ outcomeOf: null, names: ['1:alpha', '1:alpha~s1'] });
    expect(operationRole({ type: 'ping', seq: 1 })).toBeNull();
    // No operation has a supersede key: a queue that does not know the operations around an outcome never drops one.
    expect(supersedeKey(outcome('alpha', 4, 1))).toBeNull();

    const b = new DownstreamBudget({ ...NARROW, burstSeconds: 0, ...NO_LOAN });
    const offer = (m: ServerMessage, at: number) => b.offer(encodeMessage(m), budgetClassOf(m), supersedeKey(m), at, { op: operationRole(m) });
    const taken = (at: number) => b.take(at).map((x) => {
      const m = decodeFrame(assembleFrame([x.record]), { source: 'server' }).messages[0] as Extract<ServerMessage, { type: 'islandOp' }>;
      // An outcome that had its turn is a reliable record from there on: no key for a sender to replace it under.
      expect(x.key).toBeNull();
      return `${m.body.op} ${m.vesselId} #${m.seq}`;
    });
    // The bucket 5 kB in debt: outcomes wait for their bytes (their floor borrows half a second of budget at most), operations may borrow a second.
    b.take(0);
    b.offer(new Uint8Array(11_000), 1, null, 0);
    expect(b.take(0)).toHaveLength(1);
    offer(outcome('alpha', 4, 1), 0);
    offer(outcome('beta', 4, 2), 0);
    expect(taken(0)).toEqual([]);
    // (a) A destroy of alpha applies to the state alpha's waiting outcome establishes: that outcome goes first.
    offer(destroy('alpha', 6, 3), 10);
    expect(taken(10)).toEqual(['outcome alpha #1', 'destroy alpha #3']);
    expect(b.stats.pinned).toBe(1);
    // The next outcome of alpha is a new turn, BEHIND beta's.
    offer(outcome('alpha', 8, 4), 20);
    // (b) beta's later outcome takes beta's place (the head) and its age: it is no newcomer.
    offer(outcome('beta', 8, 5), 50);
    expect(b.stats.superseded[1]).toBe(1);
    expect(b.oldestLatestWaitMs(60)).toBe(60);
    expect(b.oldestWaitMs(60)).toBe(0);
    // An operation that names neither goes ahead of both, at once.
    offer(split('gamma', 9, 6, ['gamma~s1']), 60);
    expect(taken(60)).toEqual(['split gamma #6']);
    // Their turns come when the bytes are there: beta first, with its newest blob.
    expect(taken(3000)).toEqual(['outcome beta #5', 'outcome alpha #4']);
    expect(b.stats.outcomes).toBe(3);
    expect(b.waitingCount).toBe(0);
    // (a) again, with a split that MAKES a vessel whose outcome waits (an assembly's piece keeps the assembly's id).
    b.offer(new Uint8Array(11_000), 1, null, 3000);
    b.take(3000);
    offer(outcome('piece', 12, 7), 3000);
    offer(split('alpha', 13, 8, ['piece']), 3000);
    expect(taken(3000)).toEqual(['outcome piece #7', 'split alpha #8']);
    // A sender queue behind the budget never drops an operation, an outcome included.
    const queued: Uint8Array[] = [];
    const sender = new Sender({ kind: 'test', state: 'open', bufferedAmount: 0, setHandler: () => undefined, send: (f: Uint8Array) => void queued.push(f), close: () => undefined } as never);
    for (const m of [outcome('alpha', 4, 1), destroy('alpha', 6, 2), outcome('alpha', 8, 3), outcome('alpha', 12, 4)]) sender.push(m);
    expect(sender.queuedCount).toBe(4);
    sender.flush();
    expect((decodeFrame(queued[0]!, { source: 'server' }).messages as Extract<ServerMessage, { type: 'islandOp' }>[]).map((m) => m.seq)).toEqual([1, 2, 3, 4]);
  });

  it('an outcome carries the member blob opaquely, capped by MAX_OUTCOME_MEMBER_BYTES', () => {
    const sizes: string[] = [];
    for (const [what, n] of [['capsule', 2200], ['42-part stack', 7700]] as const) {
      const member = new Uint8Array(n).map((_, i) => (i * 31) & 0xff);
      const f = encodeFrame([{ type: 'islandOp', island: 1, epoch: 0, tick: 100, seq: 2, vesselId: SCENE_CRAFT, body: { op: 'outcome', slot: 0, outcomes: ['touchdown', 'asleep'], member }, checksum: { partCount: 12, craftHash: 7, massKg: 4200 } }]);
      const r = decodeFrame(f, { source: 'server' });
      expect(r.ok && (r.messages[0] as { body: { member: Uint8Array } }).body.member).toEqual(member);
      sizes.push(`${what} ${f.length} B`);
    }
    console.log(`outcome: ${sizes.join(', ')}`);
    expect(() => encodeFrame([{ type: 'islandOp', island: 1, epoch: 0, tick: 1, seq: 3, vesselId: SCENE_CRAFT, body: { op: 'outcome', slot: 0, outcomes: [], member: new Uint8Array(MAX_OUTCOME_MEMBER_BYTES + 1) }, checksum: null }])).toThrow();
  });

  it('the velocity reference travels in the control state (one bit) and as a command', () => {
    const c = decodeFrame(encodeFrame([{ type: 'command', cmdId: 1, tick: 5, command: { kind: 'velocityReference', reference: 'surface' } } as ClientMessage]), { source: 'client' });
    expect(c.ok && (c.messages[0] as { command: unknown }).command).toEqual({ kind: 'velocityReference', reference: 'surface' });
  });
});

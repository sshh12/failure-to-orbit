/**
 * PROTOCOL 10 (2026-12-08; the lead's decision on requests universe-directory-6 and netcode-client-8: ONE operation carries every
 * island input a replica must apply that no other message carries, IN THE ISLAND'S OWN INPUT ENCODING - no wire body per input
 * kind, no second encoding). `IslandOpBody` gains `{ op: 'input'; input: bytes }`: the bytes of `encodeIslandInput`, opaque to
 * the wire but for their head (version, kind, tick); the message is stamped at the input's tick, names the input's vessel or
 * none, carries no checksum; at most `MAX_ISLAND_INPUT_BYTES`. A decoder of protocol 9 cannot read a body of that kind: THE
 * RULE OF THE WIRE IS ONE VERSION A BUILD - a Hello of any other is refused 'protocol' ("A new version is ready.") before any
 * challenge, as at every step; the Hello and the refusal keep their layout for that (review.test.ts).
 */
import { said } from '../../support/said';
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { IslandOpMessage, ServerMessage } from '@/core/contracts/net';
import { DEFAULT_UNIVERSE_RULES, MAX_ISLAND_INPUT_BYTES, WIRE_PROTOCOL_VERSION } from '@/core/contracts/net';
import { ByteWriter } from '@/net/codec/bytes';
import { MAX_BLOB_BYTES } from '@/net/codec/v21/common';
import { assembleFrame, decodeFrame, encodeFrame, encodeMessage } from '@/net/codec/v21/framing';
import { ISLAND_INPUT_HEAD_BYTES, islandInputTick, operationRole, randomMessage } from '@/net/codec/v21/messages';
import { Gen } from '@/net/codec/schema';
import { ClientSession } from '@/net/session/client';
import { ServerSession } from '@/net/session/server';
import { decodeIslandInput, encodeIslandInput, INPUT_REPLICATION, type IslandInput } from '@/sim/island';
import { CORPUS_INPUTS, CORPUS_TICK, corpusMessage, wireVesselOf } from './protocol10Inputs';

const fromHex = (h: string): Uint8Array => new Uint8Array(h.match(/../g)!.map((x) => parseInt(x, 16)));
const toHex = (b: Uint8Array): string => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
const back = (m: ServerMessage) => decodeFrame(encodeFrame([m]), { source: 'server' });
const code = (r: ReturnType<typeof decodeFrame>) => (r.ok ? 'ok' : r.error.code);

/** The variant index of `input` in the body's union (appended after `stepped`, 11). */
const INPUT = 12;
/** An `islandOp` record of an `input` written by hand: island 3, epoch 2, the stamp, seq 4711, the id, the body's bytes, `ahead` 0 (protocol 11), no checksum (or one). */
const handInput = (tick: number, vesselId: string, input: Uint8Array, checksum = false): ReturnType<typeof decodeFrame> => {
  const w = new ByteWriter();
  w.varUint(1);
  w.u8(41);
  w.section(() => {
    w.varUint(3);
    w.varUint(2);
    w.f64(tick);
    w.varUint(4711);
    w.str(vesselId);
    w.u8(INPUT);
    w.blob(input);
    w.varUint(0);
    if (!checksum) w.u8(0);
    else {
      w.u8(1);
      w.varUint(1);
      w.varUint(2);
      w.f64(3);
    }
  });
  return decodeFrame(w.bytes().slice(), { source: 'server' });
};
const lights = (): IslandInput => (said({ kind: 'command', vesselId: 'alpha', command: { kind: 'lights' }, tick: CORPUS_TICK, accountId: 'ann', seq: 3 }));

describe('protocol 10', () => {
  it('an `input` operation of every kind it carries travels as it is, its bytes are the island\'s own encoding of the input, and what each costs is stated', () => {
    expect(WIRE_PROTOCOL_VERSION).toBe(23);
    // THE BOUND: the largest input is an `add`, the vessel's bytes at most a wire blob's and 512 B of its own.
    expect(MAX_ISLAND_INPUT_BYTES).toBe(MAX_BLOB_BYTES + 512);
    const sizes: string[] = [];
    for (let i = 0; i < CORPUS_INPUTS.length; i++) {
      const { input, message } = corpusMessage(i);
      // Every kind the operation carries is one a replica applies (the table), and none is the levers', the reference's or a destruct.
      expect(INPUT_REPLICATION[input.kind].replica).toBe('apply');
      const r = back(message);
      expect(r.ok && r.messages[0]).toEqual(message);
      const got = (r.ok ? r.messages[0] : null) as IslandOpMessage;
      expect(got.body.op === 'input' && decodeIslandInput(got.body.input)).toEqual(input);
      expect(got.vesselId).toBe(wireVesselOf(CORPUS_INPUTS[i]!.input));
      sizes.push(`${CORPUS_INPUTS[i]!.name} ${encodeMessage(message).length} B (the input ${(message.body as { input: Uint8Array }).input.length})`);
    }
    console.log(`an input operation in a frame of other messages (seq 4711 on): ${sizes.join('; ')}`);
    // (The seat of the two pilots' case: about 70 to 110 B, as request universe-directory-6 computed from the layout.)
    expect(encodeMessage(corpusMessage(5).message).length).toBeLessThan(110);
  });

  it('THE STAMP RULE AND THE REFUSALS: an input stamped other than at its tick, one shorter than its head, one over the bound, one with a checksum - the encoder throws, the decoder fails; an empty id is allowed for this kind as for `stepped`', () => {
    const bytes = encodeIslandInput(lights());
    expect(islandInputTick(bytes)).toBe(CORPUS_TICK);
    expect(islandInputTick(bytes.subarray(0, ISLAND_INPUT_HEAD_BYTES - 1))).toBeNull();
    const op = (tick: number, input: Uint8Array, over: Partial<IslandOpMessage> = {}): IslandOpMessage => ({ type: 'islandOp', island: 3, epoch: 2, tick, seq: 4711, vesselId: 'alpha', body: { op: 'input', input, ahead: 0 }, checksum: null, ...over });
    expect(() => encodeFrame([op(CORPUS_TICK + 1, bytes)])).toThrow(/its stamp is its tick/);
    expect(() => encodeFrame([op(CORPUS_TICK, bytes.subarray(0, 10))])).toThrow(/states no tick/);
    expect(() => encodeFrame([op(CORPUS_TICK, bytes, { checksum: { partCount: 1, craftHash: 2, massKg: 3 } })])).toThrow(/checksum/);
    expect(() => encodeFrame([op(CORPUS_TICK, new Uint8Array(MAX_ISLAND_INPUT_BYTES + 1))])).toThrow();
    expect(back(op(CORPUS_TICK, bytes, { vesselId: '' })).ok).toBe(true);
    // The decoder: the one form taken, each other refused.
    expect(code(handInput(CORPUS_TICK, 'alpha', bytes))).toBe('ok');
    expect(code(handInput(CORPUS_TICK, '', bytes))).toBe('ok');
    expect(code(handInput(CORPUS_TICK + 1, 'alpha', bytes))).toBe('badValue');
    expect(code(handInput(CORPUS_TICK, 'alpha', bytes.subarray(0, 10)))).toBe('badValue');
    expect(code(handInput(CORPUS_TICK, 'alpha', bytes, true))).toBe('badValue');
    // (A head whose tick is no whole tick states none.)
    const half = bytes.slice();
    new DataView(half.buffer).setFloat64(3, CORPUS_TICK + 0.5, true);
    expect(code(handInput(CORPUS_TICK, 'alpha', half))).toBe('badValue');
  });

  it('a random `islandOp` of any kind is a valid one (the round-trip suites draw them), the input kind among them', () => {
    const g = new Gen(10);
    let inputs = 0;
    for (let i = 0; i < 4000; i++) {
      const m = randomMessage('islandOp', g);
      if (m.body.op === 'input') {
        inputs++;
        expect(islandInputTick(m.body.input)).toBe(m.tick);
        expect(m.checksum).toBeNull();
      }
      const r = back(m);
      expect(r.ok && r.messages[0]).toEqual(m);
    }
    expect(inputs).toBeGreaterThan(100);
  });

  it("a sender's queue is told what an input names: its vessel (an outcome of it goes first), or none", () => {
    const { message } = corpusMessage(0);
    expect(operationRole(message)).toEqual({ outcomeOf: null, names: ['3:alpha'] });
    expect(operationRole(corpusMessage(11).message)).toEqual({ outcomeOf: null, names: [] });
  });

  it('ONE VERSION A BUILD: a session of protocol 9 is refused at the hello ("A new version is ready."), before any challenge, final for the client of 9; and a client of 10 is refused by a gateway of 9 alike', () => {
    const s = new ServerSession({ build: 'b', defsHash: 'd', serverId: 'gw', rules: DEFAULT_UNIVERSE_RULES, nonce: () => new Uint8Array(8) }, 0, 0);
    s.messages([{ type: 'hello', protocol: 9, build: 'b', defsHash: 'd', cpuScore: null, resume: null }]);
    const actions = s.drain();
    const records = actions.flatMap((a) => (a.kind === 'send' ? a.records : []));
    expect(records).toHaveLength(1);
    const f = decodeFrame(assembleFrame([records[0]!]), { source: 'server' });
    expect(f.ok && f.messages).toEqual([{ type: 'refused', reason: 'protocol', text: 'A new version is ready.', retryAfterMs: null, queue: null }]);
    expect(actions.some((a) => a.kind === 'close')).toBe(true);
    expect(s.phase).toBe('closed');
    const c = new ClientSession({ protocol: 9, build: 'b', defsHash: 'd', cpuScore: null, accountId: 'a', random: () => 0.5 });
    c.connect();
    c.transportOpen();
    c.messages(f.ok ? (f.messages as ServerMessage[]) : []);
    expect(c.phase).toBe('refused');
    expect(c.nextDeadline()).toBeNull();
    const old = new ServerSession({ build: 'b', defsHash: 'd', serverId: 'gw', rules: DEFAULT_UNIVERSE_RULES, nonce: () => new Uint8Array(8), protocol: 9 }, 0, 0);
    old.messages([{ type: 'hello', protocol: WIRE_PROTOCOL_VERSION, build: 'b', defsHash: 'd', cpuScore: null, resume: null }]);
    const told = old.drain().flatMap((a) => (a.kind === 'send' ? a.records : []));
    const g = decodeFrame(assembleFrame([told[0]!]), { source: 'server' });
    expect(g.ok && g.messages[0]).toMatchObject({ type: 'refused', reason: 'protocol', text: 'A new version is ready.' });
    expect(old.phase).toBe('closed');
  });
});

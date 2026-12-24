/**
 * PROTOCOL 9 (2026-12-07; the lead's decision on request contact-docking-6: WHERE AN AUTHORITATIVE ISLAND INTEGRATES IS
 * PART OF WHAT ITS REPLICAS ARE TOLD). `IslandOpBody` gains `stepped`: a run of `count` ticks from `first` at which the
 * authoritative island integrated. Its message is stamped at `first + count`, names no vessel (`vesselId` ''), carries
 * no checksum. A decoder of protocol 8 cannot read a body of that kind, so the two ends refuse each other at the hello.
 */
import { describe, expect, it } from 'vitest';
import type { IslandOpBody, ServerMessage } from '@/core/contracts/net';
import { DEFAULT_UNIVERSE_RULES, WIRE_PROTOCOL_VERSION } from '@/core/contracts/net';
import { ByteWriter } from '@/net/codec/bytes';
import { assembleFrame, decodeFrame, encodeFrame, encodeMessage } from '@/net/codec/v21/framing';
import { MAX_STEPPED_RUN_TICKS, operationRole, randomMessage } from '@/net/codec/v21/messages';
import { Gen } from '@/net/codec/schema';
import { ClientSession } from '@/net/session/client';
import { ServerSession } from '@/net/session/server';

type Op = Extract<ServerMessage, { type: 'islandOp' }>;

const stepped = (first: number, count: number, over: Partial<Op> = {}): Op => ({ type: 'islandOp', island: 3, epoch: 2, tick: first + count, seq: 4711, vesselId: '', body: { op: 'stepped', first, count }, checksum: null, ...over });
const op = (vesselId: string, body: IslandOpBody, tick = 100): Op => ({ type: 'islandOp', island: 3, epoch: 2, tick, seq: 4711, vesselId, body, checksum: null });
const back = (m: ServerMessage) => decodeFrame(encodeFrame([m]), { source: 'server' });

/** An `islandOp` record written by hand: its fields, then the body `body` writes, then the checksum's presence byte (and `checksum`). */
const handOp = (tick: number, vesselId: string, body: (w: ByteWriter) => void, checksum: ((w: ByteWriter) => void) | null = null): Uint8Array => {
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
    if (checksum === null) w.u8(0);
    else {
      w.u8(1);
      checksum(w);
    }
  });
  return w.bytes().slice();
};
/** The variant index of `stepped` in the body's union (appended after `pose`, 10). */
const STEPPED = 11;
const REMOVE = 6;
const handStepped = (tick: number, vesselId: string, first: number, count: number, checksum: ((w: ByteWriter) => void) | null = null) =>
  decodeFrame(
    handOp(
      tick,
      vesselId,
      (w) => {
        w.u8(STEPPED);
        w.f64(first);
        w.varUint(count);
      },
      checksum,
    ),
    { source: 'server' },
  );

describe('protocol 9', () => {
  it('the version is 9 (10 since the `input` operation, protocol10.test.ts; 11 since the input\'s route, the rules\' new fields and the clock\'s pending change, protocol11.test.ts); a `stepped` record travels as it is, every older body keeps its bytes, and what one record costs is stated', () => {
    expect(WIRE_PROTOCOL_VERSION).toBe(23);
    const m = stepped(112_588_898_392, 12);
    const r = back(m);
    expect(r.ok && r.messages[0]).toEqual(m);
    // An older body's bytes are what they were: the new variant is appended (a `remove` is the record review.test.ts writes by hand).
    const removed = decodeFrame(
      handOp(100, 'alpha', (w) => {
        w.u8(REMOVE);
        w.varUint(0);
        w.u8(0);
      }),
      { source: 'server' },
    );
    expect(removed.ok && removed.messages[0]).toEqual(op('alpha', { op: 'remove', slot: 0, reason: 'left' }));
    // THE COST OF ONE RECORD: the code, the length, the island, the epoch, the stamp (8 B), the seq, the empty id (1 B),
    // the body's tag, `first` (8 B), `count` (a varint) and the checksum's absence (1 B).
    const record = encodeMessage(m);
    const small = encodeMessage(stepped(112_588_898_392, 12, { seq: 1 }));
    const long = encodeMessage(stepped(112_588_898_392, MAX_STEPPED_RUN_TICKS));
    const frame = encodeFrame([m]);
    console.log(`a stepped record: ${record.length} B in a frame of other messages (seq 4711, a run of 12 ticks), ${small.length} B with a seq under 128, ${long.length} B for the longest run; ${frame.length} B as a frame of its own. At one record a pass of 100 ms while the island integrates: ${record.length * 10} B/s; at one a control tick: ${record.length * 30} B/s`);
    expect(record.length).toBe(26);
    expect(small.length).toBe(25);
    expect(long.length).toBe(28);
    expect(frame.length).toBe(27);
  });

  it('THE REFUSALS: a run of less than one tick or longer than the bound, a first tick that is not whole, a stamp that is not first + count, a stepped record that names a vessel or carries a checksum; and an empty id for any other kind, as before', () => {
    // The encoder throws.
    expect(() => encodeFrame([stepped(1000, 0)])).toThrow(/at least one/);
    expect(() => encodeFrame([stepped(1000, MAX_STEPPED_RUN_TICKS + 1)])).toThrow(/varUint/);
    expect(() => encodeFrame([stepped(1000, -3)])).toThrow();
    expect(() => encodeFrame([{ ...stepped(1000, 4), body: { op: 'stepped', first: 1000.5, count: 4 }, tick: 1004.5 }])).toThrow(/tick/);
    expect(() => encodeFrame([stepped(1000, 4, { tick: 1003 })])).toThrow(/stamped 1003: its stamp is 1004/);
    expect(() => encodeFrame([stepped(1000, 4, { tick: 1005 })])).toThrow(/its stamp is 1004/);
    expect(() => encodeFrame([stepped(1000, 4, { vesselId: 'alpha' })])).toThrow(/names the vessel "alpha"/);
    expect(() => encodeFrame([stepped(1000, 4, { checksum: { partCount: 1, craftHash: 2, massKg: 3 } })])).toThrow(/checksum/);
    expect(() => encodeFrame([op('', { op: 'remove', slot: 0, reason: 'left' })])).toThrow(/vesselId is empty/);
    expect(() => encodeFrame([op('', { op: 'outcome', slot: 0, outcomes: ['touchdown'], member: new Uint8Array(3) })])).toThrow(/vesselId is empty/);
    // The decoder fails each with 'badValue' (or the bound's own code), and takes the one form.
    expect(handStepped(1004, '', 1000, 4).ok).toBe(true);
    const code = (r: ReturnType<typeof decodeFrame>) => (r.ok ? 'ok' : r.error.code);
    expect(code(handStepped(1000, '', 1000, 0))).toBe('badValue');
    expect(code(handStepped(1000 + MAX_STEPPED_RUN_TICKS + 1, '', 1000, MAX_STEPPED_RUN_TICKS + 1))).not.toBe('ok');
    expect(code(handStepped(1000 + MAX_STEPPED_RUN_TICKS, '', 1000, MAX_STEPPED_RUN_TICKS))).toBe('ok');
    expect(code(handStepped(1004.5, '', 1000.5, 4))).not.toBe('ok');
    expect(code(handStepped(1003, '', 1000, 4))).toBe('badValue');
    expect(code(handStepped(1005, '', 1000, 4))).toBe('badValue');
    expect(code(handStepped(1004, 'alpha', 1000, 4))).toBe('badValue');
    const withChecksum = handStepped(1004, '', 1000, 4, (w) => {
      w.varUint(1);
      w.varUint(2);
      w.f64(3);
    });
    expect(code(withChecksum)).toBe('badValue');
    const emptyRemove = decodeFrame(
      handOp(100, '', (w) => {
        w.u8(REMOVE);
        w.varUint(0);
        w.u8(0);
      }),
      { source: 'server' },
    );
    expect(code(emptyRemove)).toBe('badValue');
  });

  it('a random `islandOp` of any kind is a valid one (the round-trip suites draw them), the stepped kind among them', () => {
    const g = new Gen(9);
    let kinds = 0;
    for (let i = 0; i < 4000; i++) {
      const m = randomMessage('islandOp', g);
      if (m.body.op === 'stepped') {
        kinds++;
        expect(m.vesselId).toBe('');
        expect(m.tick).toBe(m.body.first + m.body.count);
      }
      const r = back(m);
      expect(r.ok && r.messages[0]).toEqual(m);
    }
    expect(kinds).toBeGreaterThan(100);
  });

  it('a queue is told that a stepped record names no member: nothing waits for it, and it waits for no member\'s outcome', () => {
    expect(operationRole(stepped(1000, 4))).toEqual({ outcomeOf: null, names: [] });
    expect(operationRole(op('alpha', { op: 'remove', slot: 0, reason: 'left' }))).toEqual({ outcomeOf: null, names: ['3:alpha'] });
  });

  it('A SESSION OF PROTOCOL 8 IS REFUSED AT THE HELLO as every other mismatch is ("A new version is ready."), before any challenge; the client of 8 takes it as final; and a client of 9 is refused by a gateway of 8 alike', () => {
    const s = new ServerSession({ build: 'b', defsHash: 'd', serverId: 'gw', rules: DEFAULT_UNIVERSE_RULES, nonce: () => new Uint8Array(8) }, 0, 0);
    s.messages([{ type: 'hello', protocol: 8, build: 'b', defsHash: 'd', cpuScore: null, resume: null }]);
    const actions = s.drain();
    const records = actions.flatMap((a) => (a.kind === 'send' ? a.records : []));
    expect(records).toHaveLength(1);
    const f = decodeFrame(assembleFrame([records[0]!]), { source: 'server' });
    expect(f.ok && f.messages).toEqual([{ type: 'refused', reason: 'protocol', text: 'A new version is ready.', retryAfterMs: null, queue: null }]);
    expect(actions.some((a) => a.kind === 'close')).toBe(true);
    expect(s.phase).toBe('closed');
    const c = new ClientSession({ protocol: 8, build: 'b', defsHash: 'd', cpuScore: null, accountId: 'a', random: () => 0.5 });
    c.connect();
    c.transportOpen();
    c.messages(f.ok ? (f.messages as ServerMessage[]) : []);
    expect(c.phase).toBe('refused');
    expect(c.nextDeadline()).toBeNull();
    // The other way round: a gateway that still speaks 8 refuses the client of 9 with the same words.
    const old = new ServerSession({ build: 'b', defsHash: 'd', serverId: 'gw', rules: DEFAULT_UNIVERSE_RULES, nonce: () => new Uint8Array(8), protocol: 8 }, 0, 0);
    old.messages([{ type: 'hello', protocol: WIRE_PROTOCOL_VERSION, build: 'b', defsHash: 'd', cpuScore: null, resume: null }]);
    const told = old.drain().flatMap((a) => (a.kind === 'send' ? a.records : []));
    const g = decodeFrame(assembleFrame([told[0]!]), { source: 'server' });
    expect(g.ok && g.messages[0]).toMatchObject({ type: 'refused', reason: 'protocol', text: 'A new version is ready.' });
    expect(old.phase).toBe('closed');
  });
});

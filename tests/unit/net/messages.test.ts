/**
 * Every message there is, as random as its type allows: it arrives as it was sent, and one that was broken on the way is refused
 * with its name and the byte, never half taken and never thrown.
 */
import { describe, expect, it } from 'vitest';
import type { IslandDeltaMessage, WireMessage } from '@/core/contracts/wire';
import { WATCHER_MESSAGES, WIRE_PROTOCOL_VERSION } from '@/core/contracts/wire';
import { ByteReader } from '@/net/codec/bytes';
import { assembleFrame, decodeDocument, decodeFrame, encodeDocument, encodeMessage, FrameReader, type FrameSource } from '@/net/codec/framing';
import { HandleTableIn, HandleTableOut } from '@/net/codec/handles';
import { farDeltaKey, MESSAGE_SPECS, obsoletedKeys, operationRole, randomMessage, specOf, supersedeKey, type MessageSpec } from '@/net/codec/messages';
import { Gen } from '@/net/codec/schema';

const RUNS = 150;
const sourceOf = (s: MessageSpec): FrameSource => (s.sender === 'both' ? 'server' : s.sender);

/** Both ends of one session's names. */
class Names {
  readonly out = new HandleTableOut();
  readonly in = new HandleTableIn();
  /** What the server sends: its names go first. */
  down(m: WireMessage): Uint8Array {
    const record = encodeMessage(m, this.out);
    const names = this.out.takePending();
    if (names) expect(this.in.apply(names)).toBeNull();
    return assembleFrame([record]);
  }
}

function frameOf(s: MessageSpec, m: WireMessage, names: Names): Uint8Array {
  if (s.sender === 'document') return encodeDocument(m as Parameters<typeof encodeDocument>[0]);
  return s.sender === 'client' ? assembleFrame([encodeMessage(m, names.in)]) : names.down(m);
}
function readBack(s: MessageSpec, bytes: Uint8Array, names: Names): { message: WireMessage | null; error: { where: string; offset: number; code: string } | null } {
  if (s.sender === 'document') {
    const d = decodeDocument(bytes);
    return d.ok ? { message: d.document, error: null } : { message: null, error: d.error };
  }
  const f = decodeFrame(bytes, s.sender === 'client' ? { source: 'client', names: names.out } : { source: sourceOf(s), handles: s.type === 'handles' ? null : names.in });
  // (`handles` is applied to a table when it is read; here only its bytes are asked about.)
  return f.ok ? { message: f.messages[0] ?? null, error: null } : { message: null, error: f.error };
}

describe('every message', () => {
  it('has its code', () => {
    const codes = Object.fromEntries(MESSAGE_SPECS.map((s) => [s.type, s.code]));
    expect(codes).toMatchObject({ hello: 1, auth: 2, enter: 3, manage: 4, exit: 5, enterCancel: 6, input: 7, act: 8, time: 9, view: 20, goal: 21, want: 22, away: 23, rates: 24, welcome: 33, refused: 34, entered: 36, enterQueued: 37, people: 69, personOp: 70, personKey: 71, document: 72, goals: 73, worldThings: 74, nearSet: 75, crews: 76 });
    expect(new Set(Object.values(codes)).size).toBe(MESSAGE_SPECS.length);
    for (const w of WATCHER_MESSAGES) expect(['client', 'both']).toContain(specOf(w).sender);
  });

  it('is refused, not thrown, for a bad number at its very end', () => {
    const bytes = new Uint8Array(32);
    new DataView(bytes.buffer).setFloat64(0, NaN, true);
    const r = new ByteReader(bytes);
    r.f64s(4);
    expect(r.takeError()?.code).toBe('nonFinite');
    new DataView(bytes.buffer).setFloat32(16, NaN, true);
    r.reset(bytes, 16);
    r.f32s(4);
    expect(r.takeError()?.code).toBe('nonFinite');
  });

  describe.each(MESSAGE_SPECS.map((s) => [s.type, s] as const))('%s', (type, spec) => {
    it('arrives as it was sent, and is said the same way again', () => {
      const g = new Gen(spec.code * 7919);
      const names = new Names();
      const reader = new FrameReader(sourceOf(spec), type === 'handles' ? null : names.in);
      for (let i = 0; i < RUNS; i++) {
        const m = randomMessage(type, g);
        const bytes = frameOf(spec, m, names);
        const got = readBack(spec, bytes, names);
        expect(got.error).toBeNull();
        expect(got.message).toEqual(m);
        expect(frameOf(spec, got.message!, names)).toEqual(bytes);
        if (spec.sender === 'client' || spec.sender === 'document') continue;
        // The page reads the frequent ones into objects it keeps.
        let seen = 0;
        expect(reader.read(bytes, (x) => (seen++, expect(encodeMessage(x, names.out)).toEqual(encodeMessage(m, names.out))))).toBeNull();
        expect(seen).toBe(1);
      }
    });

    it('is refused with its place when it is cut short or runs on', () => {
      const g = new Gen(spec.code * 104_729);
      const names = new Names();
      for (let i = 0; i < 20; i++) {
        const record = frameOf(spec, randomMessage(type, g), names).slice(1);
        const lengthBytes = record[1]! < 128 ? 1 : record[2]! < 128 ? 2 : 3;
        const payload = record.subarray(1 + lengthBytes);
        const remade = (p: Uint8Array): Uint8Array => {
          const n = p.length;
          const size = n < 128 ? [n] : n < 16_384 ? [(n & 127) | 128, n >> 7] : [(n & 127) | 128, ((n >> 7) & 127) | 128, n >> 14];
          return new Uint8Array([1, spec.code, ...size, ...p]);
        };
        expect(readBack(spec, remade(payload), names).error).toBeNull();
        for (const broken of [...(payload.length > 0 ? [payload.subarray(0, g.int(0, payload.length - 1))] : []), new Uint8Array([...payload, 0])]) {
          const bytes = remade(broken);
          const { error } = readBack(spec, bytes, names);
          expect(error).not.toBeNull();
          expect(error!.where).toBe(type);
          expect(error!.offset).toBeGreaterThanOrEqual(2);
          expect(error!.offset).toBeLessThanOrEqual(bytes.length);
        }
      }
    });

    it('with a bit turned over is refused, or is a message that could have been sent', () => {
      const g = new Gen(spec.code * 15_485_863);
      const names = new Names();
      for (let i = 0; i < RUNS; i++) {
        const bytes = frameOf(spec, randomMessage(type, g), names).slice();
        for (let k = 0; k < 8; k++) {
          const bent = bytes.slice();
          bent[g.int(1, bent.length - 1)]! ^= 1 << g.int(0, 7);
          const got = readBack(spec, bent, names);
          if (got.error) expect(got.error.offset).toBeLessThanOrEqual(bent.length);
          else if (got.message && got.message.type === type) expect(() => frameOf(spec, got.message!, new Names())).not.toThrow();
        }
      }
    });
  });

  it('is taken only from the side that may say it', () => {
    const g = new Gen(5);
    for (const s of MESSAGE_SPECS) {
      if (s.sender !== 'client' && s.sender !== 'server') continue;
      const names = new Names();
      const f = decodeFrame(frameOf(s, randomMessage(s.type, g), names), { source: s.sender === 'client' ? 'server' : 'client', names: names.out });
      expect(f).toMatchObject({ ok: false, error: { code: 'wrongDirection', where: s.type, offset: 1 } });
    }
  });
});

describe('a page and a server of different versions', () => {
  it('can still say who they are and why it does not go on', () => {
    expect(WIRE_PROTOCOL_VERSION).toBeGreaterThan(21);
    const hex = (m: WireMessage): string => Buffer.from(assembleFrame([encodeMessage(m)])).toString('hex');
    expect(hex({ type: 'hello', protocol: 5, build: 'b', defsHash: 'd', cpuScore: null, resume: null })).toBe('0101070501620164' + '0000');
    expect(hex({ type: 'refused', reason: 'build', text: 'x', retryAfterMs: null, queue: null })).toBe('01220501' + '01780000');
    // (A reason added later has a number of its own, past those every version knows.)
    expect(hex({ type: 'refused', reason: 'kind', text: 'x', retryAfterMs: null, queue: null })).toBe('0122050c' + '01780000');
  });
});

describe('names on the way up', () => {
  it('are short once the server has named the thing, and whole before', () => {
    const names = new Names();
    const craft = 'c-0123456789abcdef';
    const follow: WireMessage = { type: 'view', seq: 1, view: { mode: 'follow', craft } };
    const before = assembleFrame([encodeMessage(follow, names.in)]);
    names.down({ type: 'nearSet', tick: 5, entries: [{ is: 'gone', id: craft }] });
    const after = assembleFrame([encodeMessage(follow, names.in)]);
    expect(after.length).toBeLessThan(before.length - 15);
    for (const bytes of [before, after]) expect(decodeFrame(bytes, { source: 'client', names: names.out })).toEqual({ ok: true, messages: [follow] });
  });

  it('are refused when the server never gave them', () => {
    const names = new Names();
    names.in.apply({ type: 'handles', entries: [{ handle: 1, id: 'craft' }] });
    const bytes = assembleFrame([encodeMessage({ type: 'view', seq: 1, view: { mode: 'follow', craft: 'craft' } }, names.in)]);
    expect(decodeFrame(bytes, { source: 'client', names: names.out })).toMatchObject({ ok: false, error: { code: 'unknownHandle', where: 'view' } });
  });
});

describe('what may take the place of what, while it waits to be sent', () => {
  const g = new Gen(3);
  const delta = (v: Partial<IslandDeltaMessage['vessels'][number]>): IslandDeltaMessage => ({ type: 'islandDelta', island: 4, tick: 9, keyTick: 5, vessels: [{ slot: 0, pose: null, supported: null, stations: null, fast: null, ...v }] });
  const outcome = (whole: boolean): WireMessage => ({ type: 'islandOp', island: 4, epoch: 1, tick: 9, seq: 2, vesselId: 'v', body: { op: 'outcome', slot: 0, outcomes: [], whole, member: { encoding: 'raw', rawLength: 1, bytes: new Uint8Array(1) } }, checksum: null });

  it('a newer look takes the place of an older one, what a hand did does not', () => {
    expect(supersedeKey(delta({}))).toBe(supersedeKey(delta({ fast: new Uint8Array(1) })));
    expect(supersedeKey(delta({ stations: [] }))).toBeNull();
    expect(supersedeKey(randomMessage('near', g))).toMatch(/near|far/);
    for (const type of ['people', 'personKey', 'enterQueued'] as const) expect(supersedeKey(randomMessage(type, g))).toBe(type);
    for (const type of ['nearSet', 'personOp', 'document', 'goals', 'islandSlow', 'input'] as const) expect(supersedeKey(randomMessage(type, g))).toBeNull();
  });

  it('a whole outcome gives way to a later one, a difference must arrive', () => {
    expect(operationRole(outcome(true))).toEqual({ outcomeOf: '4:v', names: ['4:v'] });
    expect(operationRole(outcome(false))).toEqual({ outcomeOf: null, names: ['4:v'] });
  });

  it('a new key makes the waiting deltas of its island useless, near and far', () => {
    const key: WireMessage = { type: 'islandKey', island: 4, tick: 20, vessels: [] };
    expect(obsoletedKeys(key)).toEqual([supersedeKey(delta({})), farDeltaKey(4)]);
  });
});

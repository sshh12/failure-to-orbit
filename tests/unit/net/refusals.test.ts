/** What a peer of another version, a broken page or somebody who means harm can send, and what becomes of it. */
import { setFlagsFromString } from 'node:v8';
import { runInNewContext } from 'node:vm';
import { describe, expect, it } from 'vitest';
import { DEFAULT_UNIVERSE_RULES, WIRE_CONSTANTS, wireLimits, type ClockState } from '@/core/contracts/net';
import type { ClientMessage, ServerMessage } from '@/core/contracts/wire';
import { ByteReader } from '@/net/codec/bytes';
import { assembleFrame, decodeFrame, encodeFrame, encodeMessage } from '@/net/codec/framing';
import { deltaMatchesKey } from '@/net/codec/messages';

setFlagsFromString('--expose-gc');
const gc = runInNewContext('gc') as () => void;
const up = (m: ClientMessage): ReturnType<typeof decodeFrame> => decodeFrame(encodeFrame([m]), { source: 'client' });

describe('a record nobody here knows', () => {
  const pong = encodeMessage({ type: 'pong', seq: 9 });
  const unknown = Uint8Array.from([0x7f, 3, 1, 2, 3]);

  it('is skipped by a page, by its length, and refused by a server', () => {
    const page = decodeFrame(assembleFrame([unknown, pong]), { source: 'server' });
    expect(page).toEqual({ ok: true, messages: [{ type: 'pong', seq: 9 }] });
    expect(decodeFrame(assembleFrame([unknown]), { source: 'client' })).toMatchObject({ ok: false, error: { code: 'badType' } });
  });

  it('is an error for both when its length runs past the frame', () => {
    expect(decodeFrame(Uint8Array.from([1, 0x7f, 9, 1]), { source: 'server' }).ok).toBe(false);
  });
});

describe('numbers', () => {
  it('have one form: a padded one is refused, also as the length of a record', () => {
    expect(new ByteReader(Uint8Array.from([0x05])).varUint()).toBe(5);
    const padded = new ByteReader(Uint8Array.from([0x85, 0x00]));
    padded.varUint();
    expect(padded.failed).toBe(true);
    const ping = encodeMessage({ type: 'ping', seq: 1 });
    expect(decodeFrame(Uint8Array.from([1, ping[0]!, 0x80 | ping[1]!, 0x00, ...ping.subarray(2)]), { source: 'client' }).ok).toBe(false);
  });

  it('of a tick are whole and never minus nothing', () => {
    const r = up({ type: 'act', cmdId: 1, tick: -0, station: 1, action: 0, arg: { kind: 'none' } });
    expect(r.ok && Object.is((r.messages[0] as { tick: number }).tick, 0)).toBe(true);
    expect(() => encodeFrame([{ type: 'act', cmdId: 1, tick: 1.5, station: 1, action: 0, arg: { kind: 'none' } }])).toThrow(/tick/);
  });

  it('of a clock that is about to change its rate lie after the clock was set, and the rate is none that runs back', () => {
    const clock: ClockState = { id: 'c-ann', kind: 'private', tick0: 9000, anchorUpMs: 5000, rate: 1, untilTick: null, limitedBy: null, members: [], proposals: [], pending: { tick: 9030, upMs: 5250, rate: 4 } };
    const told = (pending: ClockState['pending']): ServerMessage => ({ type: 'clock', role: 'own', clock: { ...clock, pending }, maxRate: 4, offers: [] });
    const good = encodeFrame([told(clock.pending)]);
    expect(decodeFrame(good, { source: 'server' })).toEqual({ ok: true, messages: [told(clock.pending)] });
    expect(() => encodeFrame([told({ tick: 8999, upMs: 5250, rate: 4 })])).toThrow(/before the schedule's anchor/);
    expect(() => encodeFrame([told({ tick: 9030, upMs: 4999, rate: 4 })])).toThrow(/before the schedule's anchor/);
    expect(() => encodeFrame([told({ tick: 9030, upMs: 5250, rate: -1 })])).toThrow();
  });
});

it('the rules of the universe arrive as the operator wrote them', () => {
  const d = DEFAULT_UNIVERSE_RULES;
  const rules = { ...d, time: { ...d.time, rateChangeLead: 0.5 }, contact: { ...d.contact, islandWorkPerTick: 833, workPerStep: 5 } };
  expect(decodeFrame(encodeFrame([{ type: 'rules', rules }]), { source: 'server' })).toEqual({ ok: true, messages: [{ type: 'rules', rules }] });
});

it('a delta is used only against the key it was made from', () => {
  expect(deltaMatchesKey({ island: 4, keyTick: 100 }, 4, 100)).toBe(true);
  expect(deltaMatchesKey({ island: 4, keyTick: 100 }, 4, 160)).toBe(false);
  expect(deltaMatchesKey({ island: 4, keyTick: 100 }, 5, 100)).toBe(false);
  expect(deltaMatchesKey({ island: 4, keyTick: 100 }, null, null)).toBe(false);
});

it('the greediest frame a page can send costs the server a bounded amount of memory, and one beyond the cap is given up early', () => {
  const l = wireLimits(DEFAULT_UNIVERSE_RULES);
  // The most objects a byte can ask for: messages of one sample each, up to the cap.
  const one = (seq: number): Uint8Array => encodeMessage({ type: 'input', presence: false, samples: [{ seq, applyTick: 5000 + seq, station: 1, controls: new Uint8Array(0) }] });
  const frameOf = (n: number): Uint8Array => assembleFrame(Array.from({ length: n }, (_, i) => one(i + 1)));
  const atCap = frameOf(l.inputSamplesPerFrame);
  const overCap = frameOf(256);
  expect(atCap.length).toBeLessThanOrEqual(WIRE_CONSTANTS.maxClientFrameBytes);
  const take = (frame: Uint8Array) => decodeFrame(frame, { source: 'client', maxInputSamples: l.inputSamplesPerFrame });
  const costOf = (frame: Uint8Array): number => {
    for (let i = 0; i < 200; i++) take(frame);
    gc();
    const before = process.memoryUsage().heapUsed;
    for (let i = 0; i < 100; i++) take(frame);
    return (process.memoryUsage().heapUsed - before) / 100;
  };
  expect(take(atCap).ok).toBe(true);
  expect(take(overCap).ok).toBe(false);
  expect(costOf(atCap)).toBeLessThan(l.inputSamplesPerFrame * 1024);
  expect(costOf(overCap)).toBeLessThan(l.inputSamplesPerFrame * 1024 * 1.2);
});

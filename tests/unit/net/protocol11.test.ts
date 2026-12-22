/**
 * PROTOCOL 11 (2026-12-08; the lead's answers to requests lead-25, lead-20 and lead-22: THREE THINGS IN ONE VERSION, every new
 * field at a value that changes no behaviour until the universe's half reads it - request universe-directory-49):
 *  1. THE INPUT'S ROUTE: the `input` body states `ahead`, a varint - the stamp less the island's tick when the island took the
 *     input (0: in the call; k > 0: queued, the island standing at `tick - k`). An encoder cannot leave it unset; a value
 *     that names a tick before 0 is refused both ways.
 *  2. THE RULES' NEW FIELDS (the rules document travels): `time.rateChangeLead` (s; 0.25 at the step, in the corpus's record,
 *     and 0.4 in the default document since the lead's restatement of 2026-12-15, request netcode-client-18), and `contact`'s work bound -
 *     `islandWorkPerTick` (not carried before) and its six weights, in units of a microsecond of a step on the development
 *     core.
 *  3. THE CLOCK'S PENDING CHANGE: `ClockState.pending` in every message that holds a clock; `clockTickAt` / `clockUpMsAt` read
 *     it (the old rate up to it, the new from it) and with it null - or absent - are protocol 10's closed form TO THE BIT
 *     (a property case over random clocks and times).
 * A decoder of 10 cannot read a body, a rules document or a clock of 11: ONE VERSION A BUILD - a Hello of 10 is refused
 * 'protocol' ("A new version is ready.") before any challenge, and a client of 11 by a gateway of 10 alike.
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ClockState, IslandOpMessage, ServerMessage, UniverseRules } from '@/core/contracts/net';
import { DEFAULT_UNIVERSE_RULES, TICKS_PER_SECOND, WIRE_PROTOCOL_VERSION } from '@/core/contracts/net';
import { clockTickAt, clockUpMsAt } from '@/core/contracts/universe';
import { ByteWriter } from '@/net/codec/bytes';
import { assembleFrame, decodeFrame, encodeFrame, encodeMessage } from '@/net/codec/framing';
import { randomMessage } from '@/net/codec/messages';
import { Gen } from '@/net/codec/schema';
import { ClientSession } from '@/net/session/client';
import { ServerSession } from '@/net/session/server';
import { decodeIslandInput, encodeIslandInput, type IslandInput } from '@/sim/island';
import { CORPUS_INPUTS, CORPUS_TICK, corpusMessage } from './protocol10Inputs';
import { CORPUS_AHEAD, corpus11 } from './protocol11Corpus';

const CORPUS = JSON.parse(fs.readFileSync(path.join(__dirname, 'corpus', 'protocol11.json'), 'utf8')) as { frames: { name: string; hex: string }[] };
const fromHex = (h: string): Uint8Array => new Uint8Array(h.match(/../g)!.map((x) => parseInt(x, 16)));
const toHex = (b: Uint8Array): string => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
const back = (m: ServerMessage) => decodeFrame(encodeFrame([m]), { source: 'server' });
const code = (r: ReturnType<typeof decodeFrame>) => (r.ok ? 'ok' : r.error.code);

/** The variant index of `input` in the body's union. */
const INPUT = 12;
/** An `islandOp` record of an `input` written by hand: island 3, epoch 2, the stamp, seq 4711, the id, the bytes, the route, no checksum. */
const handInput = (tick: number, input: Uint8Array, ahead: number): ReturnType<typeof decodeFrame> => {
  const w = new ByteWriter();
  w.varUint(1);
  w.u8(41);
  w.section(() => {
    w.varUint(3);
    w.varUint(2);
    w.f64(tick);
    w.varUint(4711);
    w.str('alpha');
    w.u8(INPUT);
    w.blob(input);
    w.varUint(ahead);
    w.u8(0);
  });
  return decodeFrame(w.bytes().slice(), { source: 'server' });
};
const lights = (tick: number): IslandInput => ({ kind: 'command', vesselId: 'alpha', command: { kind: 'lights' }, tick, accountId: 'ann', seq: 3 });
const inputOp = (tick: number, ahead: unknown): IslandOpMessage => ({ type: 'islandOp', island: 3, epoch: 2, tick, seq: 4711, vesselId: 'alpha', body: { op: 'input', input: encodeIslandInput(lights(tick)), ahead: ahead as number }, checksum: null });

/** PROTOCOL 10's closed form of a clock's schedule, copied from src/core/contracts/universe.ts as it stood at 10 (the reference of the property case). */
function tickAt10(clock: Pick<ClockState, 'tick0' | 'anchorUpMs' | 'rate' | 'untilTick'>, upMs: number): number {
  const elapsed = upMs - clock.anchorUpMs;
  const run = elapsed <= 0 || clock.rate <= 0 ? 0 : Math.floor((clock.rate * TICKS_PER_SECOND * elapsed) / 1000);
  const tick = clock.tick0 + run;
  return clock.untilTick !== null && tick > clock.untilTick ? clock.untilTick : tick;
}
function upMsAt10(clock: Pick<ClockState, 'tick0' | 'anchorUpMs' | 'rate' | 'untilTick'>, tick: number): number | null {
  if (tick <= clock.tick0) return clock.anchorUpMs;
  if (clock.rate <= 0) return null;
  if (clock.untilTick !== null && tick > clock.untilTick) return null;
  return clock.anchorUpMs + Math.ceil(((tick - clock.tick0) * 1000) / (clock.rate * TICKS_PER_SECOND));
}

const RATES = [0, 0.25, 0.5, 1, 2, 4, 10, 50, 1000, 100_000, 10_000_000];
/** A random schedule: a tick of the universe's era or a small one, an anchor of up-time, a rate of the warp's levels or any, held or not. */
function randomClock(g: Gen): ClockState {
  const tick0 = g.chance(0.5) ? CORPUS_TICK + g.int(-1e9, 1e9) : g.int(0, 100_000);
  const anchorUpMs = g.chance(0.2) ? g.int(0, 10) : g.int(0, 4e9) + (g.chance(0.3) ? 0.5 : 0);
  const rate = g.chance(0.8) ? g.pick(RATES) : g.int(1, 4000) / 7;
  const untilTick = g.chance(0.6) ? null : tick0 + g.int(0, 1e7);
  return { id: 'c', kind: 'private', tick0, anchorUpMs, rate, untilTick, limitedBy: null, members: [], proposals: [], pending: null };
}

describe('protocol 11', () => {
  it('the version is 11; an `input` operation states its route, ONE VARINT - 1 byte under 128 ticks, 2 under 16,384, 3 beyond', () => {
    expect(WIRE_PROTOCOL_VERSION).toBe(11);
    const bytes = (ahead: number): number => encodeFrame([corpusMessage(5, ahead).message]).length;
    expect([127, 128, 16_383, 16_384].map((ahead) => bytes(ahead) - bytes(0))).toEqual([0, 1, 1, 2]);
  });

  it('THE CORPUS: the frames of every changed message this build wrote are read to the same messages and written again to the same bytes', () => {
    const want = corpus11();
    expect(CORPUS.frames.map((f) => f.name)).toEqual(want.map((c) => c.name));
    for (let i = 0; i < CORPUS.frames.length; i++) {
      const f = CORPUS.frames[i]!;
      const r = decodeFrame(fromHex(f.hex), { source: 'server' });
      expect(r.ok, f.name).toBe(true);
      const m = (r.ok ? r.messages[0] : null) as ServerMessage;
      expect(toHex(encodeFrame([m])), f.name).toBe(f.hex);
      const expected = want[i]!.message;
      if (m.type === 'islandOp' && expected.type === 'islandOp') {
        expect({ ...m, body: null }, f.name).toEqual({ ...expected, body: null });
        expect(m.body.op === 'input' && expected.body.op === 'input' && m.body.ahead, f.name).toBe(CORPUS_AHEAD[i]);
        expect(m.body.op === 'input' && decodeIslandInput(m.body.input), f.name).toEqual(corpusMessage(i, CORPUS_AHEAD[i]).input);
      } else if (m.type === 'rules') {
        // (The record of the default document AT THE STEP: its new fields as protocol 11 stated them.)
        expect(m.rules.time.rateChangeLead, f.name).toBe(0.25);
        const c = m.rules.contact;
        expect([c.islandWorkPerTick, c.workPerStep, c.workPerFreeStep, c.workPerProbeSubstep, c.workPerPairSubstep, c.workPerContactPair, c.workPerPairPass], f.name).toEqual([69, 4.6, 1.8, 0, 19.3, 0, 0]);
      } else expect(m, f.name).toEqual(expected);
    }
    expect(CORPUS.frames).toHaveLength(CORPUS_INPUTS.length + 4);
  });

  it('THE ROUTE AND ITS REFUSALS: a route that is not a whole number of 0 or more (unset among them), or that names a tick before 0 - the encoder throws, the decoder fails', () => {
    const T = CORPUS_TICK;
    for (const ahead of [0, 1, 31, 200, 20_000, T]) expect(back(inputOp(T, ahead)).ok, `ahead ${ahead}`).toBe(true);
    for (const ahead of [undefined, -1, 1.5, Number.NaN, '3']) expect(() => encodeFrame([inputOp(T, ahead)]), `ahead ${String(ahead)}`).toThrow();
    expect(() => encodeFrame([inputOp(5, 6)])).toThrow(/stood before tick 0/);
    expect(back(inputOp(5, 5)).ok).toBe(true);
    // The decoder: the route read as it is, one before tick 0 refused; a body of protocol 10's layout (no route) is no frame of 11.
    const bytes = encodeIslandInput(lights(5));
    expect(code(handInput(5, bytes, 0))).toBe('ok');
    expect(code(handInput(5, bytes, 5))).toBe('ok');
    expect(code(handInput(5, bytes, 6))).toBe('badValue');
  });

  it('a random `islandOp` of the input kind states a route its stamp allows, of every width (the round-trip suites draw them)', () => {
    const g = new Gen(11);
    const widths = new Set<number>();
    let queued = 0;
    for (let i = 0; i < 4000; i++) {
      const m = randomMessage('islandOp', g);
      if (m.body.op !== 'input') continue;
      expect(Number.isSafeInteger(m.body.ahead) && m.body.ahead >= 0 && (m.body.ahead === 0 || m.body.ahead <= m.tick)).toBe(true);
      if (m.body.ahead > 0) queued++;
      widths.add(m.body.ahead < 128 ? 1 : m.body.ahead < 16_384 ? 2 : 3);
      const r = back(m);
      expect(r.ok && r.messages[0]).toEqual(m);
    }
    expect(queued).toBeGreaterThan(50);
    expect([...widths].sort()).toEqual([1, 2, 3]);
  });

  it('THE RULES\' NEW FIELDS travel: the rate change\'s lead and the work bound (its allowance, carried from 11, and its six weights), each as the document states it', () => {
    const d = DEFAULT_UNIVERSE_RULES;
    // (0.25 s when protocol 11 was cut; the lead's restatement of 2026-12-15 made it 0.4 s - universe-directory's 87f85248,
    // request netcode-client-18. A default's value: the wire carries it as the document states it, whatever it is.)
    expect(d.time.rateChangeLead).toBe(0.4);
    // (4.6 / 1.8 / 0 / 19.3 / 0 / 0 when protocol 11 was cut; the lead's accepted medians since the universe's f82c6ce7 -
    // the contract's defaults, src/core/contracts/net.ts `DEFAULT_UNIVERSE_RULES.contact`: the wire carries them as the
    // document states them, whatever they are.)
    expect([d.contact.workPerStep, d.contact.workPerFreeStep, d.contact.workPerProbeSubstep, d.contact.workPerPairSubstep, d.contact.workPerContactPair, d.contact.workPerPairPass]).toEqual([8.977, 1.836, 0, 18.372, 0, 3.968]);
    const other: UniverseRules = {
      ...d,
      time: { ...d.time, rateChangeLead: 0.5 },
      contact: { ...d.contact, islandWorkPerTick: 833, workPerStep: 5, workPerFreeStep: 2, workPerProbeSubstep: 0.5, workPerPairSubstep: 20, workPerContactPair: 1, workPerPairPass: 3 },
    };
    for (const rules of [d, other]) {
      const r = back({ type: 'rules', rules });
      expect(r.ok && r.messages[0]).toEqual({ type: 'rules', rules });
    }
    // (What they cost: eight float64s more than protocol 10's document.)
    const n = encodeMessage({ type: 'rules', rules: d }).length;
    console.log(`the rules message of the default document: ${n} B (protocol 11: + rateChangeLead, islandWorkPerTick and six weights, 64 B)`);
  });

  it('THE CLOCK\'S PENDING CHANGE travels in the `clock` and `welcome` messages; one before the schedule\'s anchor or to a negative rate is refused both ways; a random clock is a valid one', () => {
    const want = corpus11();
    for (const c of want.filter((x) => x.message.type === 'clock' || x.message.type === 'welcome')) {
      const r = back(c.message);
      expect(r.ok && r.messages[0], c.name).toEqual(c.message);
    }
    const own = want.find((x) => x.name === 'clock own pending 1x to 4x')!.message as Extract<ServerMessage, { type: 'clock' }>;
    const p = own.clock.pending!;
    const bad = (pending: ClockState['pending']): ServerMessage => ({ ...own, clock: { ...own.clock, pending } });
    expect(() => encodeFrame([bad({ ...p, tick: own.clock.tick0 - 1 })])).toThrow(/before the schedule's anchor/);
    expect(() => encodeFrame([bad({ ...p, upMs: own.clock.anchorUpMs - 1 })])).toThrow(/before the schedule's anchor/);
    expect(() => encodeFrame([bad({ ...p, rate: -1 })])).toThrow(/negative|rate -1/);
    // The decoder: the pending change's up-time written before the anchor by hand (the record ends with it, the rate, `maxRate` and no offers).
    const frame = encodeFrame([own]);
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    view.setFloat64(frame.length - 1 - 8 - 8 - 8, own.clock.anchorUpMs - 1, true);
    expect(code(decodeFrame(frame, { source: 'server' }))).toBe('badValue');
    const g = new Gen(1111);
    let pending = 0;
    for (let i = 0; i < 2000; i++) {
      const m = randomMessage('clock', g);
      if (m.clock.pending !== null) pending++;
      const r = back(m);
      expect(r.ok && r.messages[0]).toEqual(m);
    }
    expect(pending).toBeGreaterThan(200);
  });

  it('THE CLOSED FORM WITH NO PENDING CHANGE IS PROTOCOL 10\'S TO THE BIT: `clockTickAt` and `clockUpMsAt` of a clock with `pending` null, and of a schedule without the field, against 10\'s over random clocks and times', () => {
    const g = new Gen(2026_12_08);
    let n = 0;
    for (let i = 0; i < 4000; i++) {
      const c = randomClock(g);
      const { pending: _none, ...bare } = c;
      for (let j = 0; j < 8; j++) {
        const up = c.anchorUpMs + (g.chance(0.2) ? -g.int(0, 1e6) : g.int(0, 1e9)) + (g.chance(0.3) ? g.int(0, 999) / 1000 : 0);
        const tick = c.tick0 + (g.chance(0.2) ? -g.int(0, 1000) : g.int(0, 1e8));
        for (const x of [c, bare]) {
          expect(Object.is(clockTickAt(x, up), tickAt10(c, up)), `${JSON.stringify(c)} at ${up}`).toBe(true);
          expect(Object.is(clockUpMsAt(x, tick), upMsAt10(c, tick)), `${JSON.stringify(c)} for ${tick}`).toBe(true);
        }
        n++;
      }
    }
    expect(n).toBe(32_000);
  });

  it('WITH A PENDING CHANGE: the old rate up to it (never past its tick), the new one from it; the schedule never runs back, and `clockUpMsAt` is its inverse', () => {
    const g = new Gen(11_2025);
    let checked = 0;
    for (let i = 0; i < 2000; i++) {
      const c = randomClock(g);
      // (The warp's own levels: a rate like 4000/7 is no level, and the float inverse of protocol 10's form is exact only to its rounding.)
      if (!RATES.includes(c.rate) || c.rate <= 0 || c.rate > 10_000) continue;
      // The change a lead ahead of the anchor (up to 10 s of up-time), at the tick the old schedule reads there, to another rate.
      const lead = g.int(1, 10_000);
      const at = tickAt10(c, c.anchorUpMs + lead);
      if (c.untilTick !== null && at >= c.untilTick) continue;
      const upMs = upMsAt10(c, at)!;
      const pending = { tick: at, upMs, rate: g.pick([0, 0.5, 1, 2, 4, 1000]) };
      const x: ClockState = { ...c, pending };
      let last = -Infinity;
      for (let j = 0; j < 24; j++) {
        const up = c.anchorUpMs + g.int(-1000, lead + 20_000) + (g.chance(0.3) ? 0.25 : 0);
        const t = clockTickAt(x, up);
        if (up < upMs) expect(t).toBe(Math.min(tickAt10(c, up), at));
        else expect(t).toBe(tickAt10({ tick0: at, anchorUpMs: upMs, rate: pending.rate, untilTick: c.untilTick }, up));
        last = Math.max(last, t);
      }
      // Never back: read in the order of up-time.
      let prev = -Infinity;
      for (let up = c.anchorUpMs - 10; up <= upMs + 2000; up += g.int(1, 97)) {
        const t = clockTickAt(x, up);
        expect(t).toBeGreaterThanOrEqual(prev);
        prev = t;
      }
      // The inverse: the first whole millisecond (of the anchors' grid) at which the schedule reads a tick.
      for (let j = 0; j < 8; j++) {
        const tick = c.tick0 + g.int(1, Math.max(1, at - c.tick0 + (pending.rate > 0 ? 5000 : 0)));
        const u = clockUpMsAt(x, tick);
        if (u === null) {
          // (Never reached: past a change to rate 0, or past the tick the clock stops at.)
          expect((tick > at && pending.rate === 0) || (c.untilTick !== null && tick > c.untilTick)).toBe(true);
          continue;
        }
        expect(clockTickAt(x, u)).toBeGreaterThanOrEqual(tick);
        if (u - 1 >= c.anchorUpMs) expect(clockTickAt(x, u - 1)).toBeLessThan(tick);
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(3000);
  });

  it('ONE VERSION A BUILD: a session of protocol 10 is refused at the hello ("A new version is ready."), before any challenge, final for the client of 10; and a client of 11 is refused by a gateway of 10 alike', () => {
    const s = new ServerSession({ build: 'b', defsHash: 'd', serverId: 'gw', rules: DEFAULT_UNIVERSE_RULES, nonce: () => new Uint8Array(8) }, 0, 0);
    s.messages([{ type: 'hello', protocol: 10, build: 'b', defsHash: 'd', cpuScore: null, resume: null }]);
    const actions = s.drain();
    const records = actions.flatMap((a) => (a.kind === 'send' ? a.records : []));
    expect(records).toHaveLength(1);
    const f = decodeFrame(assembleFrame([records[0]!]), { source: 'server' });
    expect(f.ok && f.messages).toEqual([{ type: 'refused', reason: 'protocol', text: 'A new version is ready.', retryAfterMs: null, queue: null }]);
    expect(actions.some((a) => a.kind === 'close')).toBe(true);
    expect(s.phase).toBe('closed');
    const c = new ClientSession({ protocol: 10, build: 'b', defsHash: 'd', cpuScore: null, accountId: 'a', random: () => 0.5 });
    c.connect();
    c.transportOpen();
    c.messages(f.ok ? (f.messages as ServerMessage[]) : []);
    expect(c.phase).toBe('refused');
    expect(c.nextDeadline()).toBeNull();
    const old = new ServerSession({ build: 'b', defsHash: 'd', serverId: 'gw', rules: DEFAULT_UNIVERSE_RULES, nonce: () => new Uint8Array(8), protocol: 10 }, 0, 0);
    old.messages([{ type: 'hello', protocol: WIRE_PROTOCOL_VERSION, build: 'b', defsHash: 'd', cpuScore: null, resume: null }]);
    const told = old.drain().flatMap((a) => (a.kind === 'send' ? a.records : []));
    const h = decodeFrame(assembleFrame([told[0]!]), { source: 'server' });
    expect(h.ok && h.messages[0]).toMatchObject({ type: 'refused', reason: 'protocol', text: 'A new version is ready.' });
    expect(old.phase).toBe('closed');
  });
});

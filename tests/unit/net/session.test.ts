/**
 * Unit tests of the session layer's parts: the gateway's rate limits and stamp bound, the
 * handshake timeout, standby, refusals of messages out of order, the input buffer's acknowledgements, the
 * backoff, the downstream budget, the back-pressure sender, time sync and the input-margin loop.
 */
import { describe, expect, it } from 'vitest';
import type { ClockState, RemovedShip } from '@/core/contracts/net';
import type { ClientMessage, ServerMessage } from '@/core/contracts/wire';
import type { SessionRates } from '@/core/contracts/view';
import { DEFAULT_UNIVERSE_RULES, WIRE_CONSTANTS } from '@/core/contracts/net';
import { WIRE_PROTOCOL_VERSION } from '@/core/contracts/wire';
import { WireEncodeError } from '@/net/codec/bytes';
import { decodeFrame, encodeMessage } from '@/net/codec/framing';
import { DownstreamBudget } from '@/net/session/budget';
import { NO_LOAN } from './helpers/gateway';
import { ClientSession, FULL_RATES } from '@/net/session/client';
import { InputBuffer, InputWindow } from '@/net/session/inputs';
import { backoffMs } from '@/net/session/limits';
import { ServerSession, type ServerConfig } from '@/net/session/server';
import { estimateClock, initialLead, leadParams, nextLead, offsetOf, rttOf } from '@/net/time/sync';
import { clockTickAt } from '@/core/contracts/universe';
import { ManualScheduler } from '@/net/time/scheduler';
import { createLoopbackPair } from '@/net/transport/loopback';
import { Sender } from '@/net/transport/sender';
import { NARROW } from './helpers/narrow';

const rules = DEFAULT_UNIVERSE_RULES;
const live: ClockState = { id: 'live', kind: 'live', tick0: 0, anchorUpMs: 0, rate: 1, untilTick: null, limitedBy: null, members: [], proposals: [], pending: null };
const cfg = (over: Partial<ServerConfig> = {}): ServerConfig => ({ build: 'b', defsHash: 'd', serverId: 'gw', rules, nonce: () => new Uint8Array(8), ...over });

/** The server messages in a session's 'send' actions. */
function sent(s: ServerSession): ServerMessage[] {
  const out: ServerMessage[] = [];
  for (const a of s.drain()) {
    if (a.kind !== 'send') continue;
    for (const r of a.records) {
      const f = decodeFrame(new Uint8Array([1, ...r]), { source: 'server' });
      if (!f.ok) throw new Error(JSON.stringify(f.error));
      out.push(f.messages[0] as ServerMessage);
    }
  }
  return out;
}

/** A server session brought online at t = 0. */
function online(c = cfg(), rates: SessionRates = FULL_RATES): ServerSession {
  const s = new ServerSession(c, 0, 0);
  s.messages([{ type: 'hello', protocol: WIRE_PROTOCOL_VERSION, build: 'b', defsHash: 'd', cpuScore: null, resume: null }]);
  s.messages([{ type: 'auth', accountId: 'a', signature: new Uint8Array(2), rates }]);
  s.authResult({ ok: true, accountId: 'a', callsign: 'A', session: 'tok', liveTick: 0, serverMs: 0, upMs: 0 });
  s.setClock(live);
  s.drain();
  return s;
}

const sample = (seq: number, applyTick: number) => ({ seq, applyTick, station: 1, controls: new Uint8Array([0]) });

describe('the gateway session', () => {
  it('refuses messages out of order with a typed reason and closes', () => {
    const s = new ServerSession(cfg(), 0, 0);
    s.messages([{ type: 'input', presence: false, samples: [] }]);
    expect(s.refusals).toEqual([{ reason: 'outOfOrder', detail: 'input before hello' }]);
    expect(s.phase).toBe('closed');
    const t = online();
    t.messages([{ type: 'auth', accountId: 'a', signature: new Uint8Array(1), rates: FULL_RATES }]);
    expect(t.refusals[0]!.reason).toBe('outOfOrder');
  });

  it('a client that still speaks protocol 4 is told so before any challenge: refused "protocol", "A new version is ready.", and the socket closes', () => {
    expect(WIRE_PROTOCOL_VERSION).toBe(40);
    const s = new ServerSession(cfg(), 0, 0);
    s.messages([{ type: 'hello', protocol: 4, build: 'b', defsHash: 'd', cpuScore: null, resume: null }]);
    const actions = s.drain();
    const records = actions.flatMap((a) => (a.kind === 'send' ? a.records : []));
    // One message, in the layout that never changes (messages.test.ts holds its bytes), so a client of any version reads it.
    expect(records).toHaveLength(1);
    const f = decodeFrame(new Uint8Array([1, ...records[0]!]), { source: 'server' });
    expect(f.ok && f.messages).toEqual([{ type: 'refused', reason: 'protocol', text: 'A new version is ready.', retryAfterMs: null, queue: null }]);
    expect(actions.some((a) => a.kind === 'close')).toBe(true);
    expect(s.phase).toBe('closed');
    // The client of protocol 4 ends there: the refusal is final (no reconnect), and the app shows the text.
    const c = new ClientSession({ protocol: 4, build: 'b', defsHash: 'd', cpuScore: null, accountId: 'a', random: () => 0.5 });
    c.connect();
    c.transportOpen();
    c.messages(f.ok ? (f.messages as ServerMessage[]) : []);
    expect(c.phase).toBe('refused');
    expect(c.nextDeadline()).toBeNull();
  });

  it('refuses a handshake that does not finish in time', () => {
    // A client that keeps the socket alive with pings but never answers the challenge.
    const s = new ServerSession(cfg(), 0, 0);
    s.messages([{ type: 'hello', protocol: WIRE_PROTOCOL_VERSION, build: 'b', defsHash: 'd', cpuScore: null, resume: null }]);
    for (let t = 1000; t < WIRE_CONSTANTS.handshakeTimeoutMs; t += 1000) {
      s.tick(t, 0);
      s.messages([{ type: 'ping', seq: t }]);
    }
    s.tick(WIRE_CONSTANTS.handshakeTimeoutMs - 1, 0);
    expect(s.phase).toBe('challenged');
    s.tick(WIRE_CONSTANTS.handshakeTimeoutMs, 0);
    expect(s.refusals.map((r) => r.reason)).toEqual(['timeout']);
  });

  it('refuses every Hello in standby; the client tries the next candidate at once, then backs off', () => {
    const s = new ServerSession(cfg({ standby: true }), 0, 0);
    s.messages([{ type: 'hello', protocol: WIRE_PROTOCOL_VERSION, build: 'b', defsHash: 'd', cpuScore: null, resume: null }]);
    expect(sent(s).some((m) => m.type === 'refused' && m.reason === 'standby')).toBe(true);
    const c = new ClientSession({ build: 'b', defsHash: 'd', cpuScore: null, accountId: 'a', random: () => 0.5 });
    c.tick(0);
    c.connect();
    c.transportOpen();
    const refuse: ServerMessage = { type: 'refused', reason: 'standby', text: 'standby', retryAfterMs: null, queue: null };
    c.messages([refuse]);
    expect(c.nextDeadline()).toBe(0);
    c.drain();
    c.tick(0);
    expect(c.drain().find((a) => a.kind === 'open')).toEqual({ kind: 'open', attempt: 0, nextCandidate: true });
    c.transportOpen();
    c.messages([refuse]);
    expect(c.nextDeadline()).toBe(WIRE_CONSTANTS.reconnectBackoffMs[0]);
  });

  it('drops acts, time requests and subscriptions beyond the rules limits (answering the acts)', () => {
    const s = online();
    const n = rules.limits.commandsPerSecond;
    s.messages(Array.from({ length: n + 3 }, (_, i): ClientMessage => ({ type: 'act', cmdId: i + 1, tick: 10, station: 1, action: 1, arg: { kind: 'none' } })));
    const actions = s.drain();
    expect(actions.filter((a) => a.kind === 'forward')).toHaveLength(n);
    expect(s.dropped.act).toBe(3);
    // (A COUNTED kind floods the window - since request server-persistence-27 the window counts what the directory counts, and
    // what stops time, a hold, is never dropped: tests/unit/net/timeWindow.test.ts.)
    const t = online();
    t.messages(Array.from({ length: rules.limits.timeMessages + 2 }, (_, i): ClientMessage => ({ type: 'time', cmdId: i + 1, tick: 10, request: { kind: 'jumpToTick', tick: 20 } })));
    expect(t.dropped.time).toBe(2);
    t.messages([{ type: 'time', cmdId: 98, tick: 10, request: { kind: 'hold', on: true } }]);
    expect(t.dropped.time).toBe(2);
    t.tick(rules.limits.timeMessageWindow * 1000 + 1, 0);
    t.messages([{ type: 'time', cmdId: 99, tick: 10, request: { kind: 'jumpToTick', tick: 20 } }]);
    expect(t.dropped.time).toBe(2);
    const u = online();
    u.messages(Array.from({ length: rules.limits.subscriptionsPerSecond + 4 }, (): ClientMessage => ({ type: 'subscribe', change: { relevantDistance: 1 } })));
    expect(u.dropped.subscribe).toBe(4);
  });

  it('answers a request sent again (after a resume) once, from memory', () => {
    const s = online();
    s.messages([{ type: 'act', cmdId: 7, tick: 1, station: 1, action: 1, arg: { kind: 'none' } }]);
    s.commandResult(7, true, 1, null);
    s.drain();
    s.messages([{ type: 'act', cmdId: 7, tick: 1, station: 1, action: 1, arg: { kind: 'none' } }]);
    const again = s.drain();
    expect(again.some((a) => a.kind === 'forward')).toBe(false);
    expect(s.dropped.repeats).toBe(1);
  });

  it('drops inputs beyond the rate and stamps beyond clock(up) + roundTripAllowance, and acknowledges the rest', () => {
    const s = online();
    s.tick(1000, 1000);
    const nowTick = 120;
    const limit = nowTick + rules.time.roundTripAllowance * 120;
    s.messages([{ type: 'input', presence: false, samples: [sample(1, nowTick + 4), sample(2, limit + 1), sample(3, nowTick + 8)] }]);
    expect(s.inputs.stats.dropped.future).toBe(1);
    s.inputApplied(1, nowTick + 4);
    s.inputApplied(3, nowTick + 9);
    const ack = s.inputs.takeAck(1000)!;
    expect(ack.stamped).toEqual([{ from: 1, to: 1 }]);
    expect(ack.late).toEqual([{ seq: 3, appliedTick: nowTick + 9 }]);
    // Margin: the earliest-arriving input was stamped 4 ticks ahead of the clock: 33.3 ms.
    expect(ack.marginMs).toBe(33.3);
    const r = online();
    r.messages([{ type: 'input', presence: false, samples: Array.from({ length: rules.limits.inputsPerSecond + 5 }, (_, i) => sample(i + 1, 4)) }]);
    expect(r.inputs.stats.dropped.rate).toBe(5);
  });

  it('declares the socket lost after lossTimeout without a frame, pinging every pingInterval meanwhile', () => {
    const s = online();
    s.tick(rules.disconnect.pingInterval * 1000, 0);
    expect(sent(s).some((m) => m.type === 'ping')).toBe(true);
    s.tick(rules.disconnect.lossTimeout * 1000, 0);
    const a = s.drain();
    expect(a.some((x) => x.kind === 'lost')).toBe(true);
    expect(s.phase).toBe('closed');
  });
});

describe('inputs, backoff', () => {
  it('the input window repeats unacknowledged changes of the last 250 ms and retires what is acknowledged', () => {
    const w = new InputWindow();
    for (let k = 0; k < 20; k++) w.add(1, new Uint8Array([1, k]), 1000 + 4 * k);
    const m = w.message()!;
    // 250 ms = 30 ticks before the newest (1076): the samples stamped 1048 .. 1076.
    expect(m.samples.map((s) => s.seq)).toEqual([13, 14, 15, 16, 17, 18, 19, 20]);
    w.acknowledge({ type: 'inputAck', marginMs: null, stamped: [{ from: 1, to: 18 }], late: [{ seq: 19, appliedTick: 1080 }] });
    expect(w.pending.map((s) => s.seq)).toEqual([20]);
    expect(w.lateApplied.get(19)).toBe(1080);
  });

  it('an acknowledged range of six million inputs is done at once, and late applications are not kept for ever', () => {
    // (The least of several: a pause of the machine is no walk over the range, which every one of them would pay for.)
    let least = Infinity;
    for (let k = 0; k < 5; k++) {
      const w = new InputWindow();
      for (let i = 0; i < 100; i++) w.add(1, new Uint8Array([0]), i);
      const t0 = performance.now();
      w.acknowledge({ type: 'inputAck', marginMs: null, stamped: [{ from: 1, to: 6_000_000 }], late: [] });
      least = Math.min(least, performance.now() - t0);
      expect(w.message()).toBeNull();
    }
    expect(least).toBeLessThan(20);
    const v = new InputWindow();
    for (let i = 0; i < 1000; i++) v.add(1, new Uint8Array([0]), i);
    v.acknowledge({ type: 'inputAck', marginMs: null, stamped: [], late: Array.from({ length: 1000 }, (_, i) => ({ seq: i + 1, appliedTick: i + 5 })) });
    expect(v.lateApplied.size).toBeLessThanOrEqual(256);
  });

  it('a page told to wait longer than ten minutes tries again after ten; one closed as taken over without a word knows it is', () => {
    const page = (): ClientSession => {
      const s = new ClientSession({ build: 'b', defsHash: 'd', cpuScore: null, accountId: 'a', random: () => 0.5 });
      s.connect();
      s.transportOpen();
      s.messages([{ type: 'challenge', nonce: new Uint8Array(8), serverId: 'gw' }]);
      s.signed(new Uint8Array(4));
      s.messages([{ type: 'welcome', session: 't', callsign: 'A', liveTick: 0, rates: FULL_RATES, serverMs: 0, upMs: 0, resumed: null }]);
      s.drain();
      return s;
    };
    const s = page();
    s.messages([{ type: 'refused', reason: 'full', text: 'full', retryAfterMs: 1e12, queue: { position: 3, etaSeconds: 60 } }]);
    expect(s.nextDeadline()!).toBeLessThanOrEqual(10 * 60_000 + 1);
    const over = page();
    over.transportClosed({ code: 4002, reason: '', clean: true });
    expect(over.phase).toBe('takenOver');
  });

  it('the input buffer keeps inputs with their applied ticks for inputBufferMs', () => {
    const b = new InputBuffer(60);
    b.accept({ type: 'input', presence: false, samples: [sample(1, 10), sample(2, 14)] }, 0, 0, 1, 1e9, -1e9);
    b.applied(1, 10);
    b.prune(WIRE_CONSTANTS.inputBufferMs - 1);
    expect(b.retained().map((r) => [r.sample.seq, r.appliedTick])).toEqual([
      [1, 10],
      [2, null],
    ]);
    b.prune(WIRE_CONSTANTS.inputBufferMs + 1);
    expect(b.retained()).toEqual([]);
  });

  it('REQUEST server-persistence-5: an acknowledgement says the route (applied at once is `late`, whatever the tick), and an input that was queued and never applied is told dropped though the buffer held it as applied', () => {
    const b = new InputBuffer(60);
    b.accept({ type: 'input', presence: false, samples: [sample(1, 10), sample(2, 14), sample(3, 18), sample(4, 22)] }, 0, 0, 1, 1e9, -1e9);
    // 1: queued for its stamp. 2: applied at once AT its stamp. 3: applied at once past it. 4: queued, acknowledged, then its vessel left.
    b.applied(1, 10);
    b.applied(2, 14, true);
    b.applied(3, 20, true);
    b.applied(4, 22);
    expect(b.takeAck(0)).toMatchObject({ stamped: [{ from: 1, to: 1 }, { from: 4, to: 4 }], late: [{ seq: 2, appliedTick: 14 }, { seq: 3, appliedTick: 20 }] });
    expect(b.refused(4)).toBe(true);
    expect(b.takeDropped()).toEqual([{ from: 4, to: 4, reason: 'refused' }]);
    expect(b.retained().map((r) => r.sample.seq)).toEqual([1, 2, 3]);
    // (What the buffer does not hold is nobody's to drop.)
    expect(b.refused(4)).toBe(false);
    expect(b.refused(9)).toBe(false);
  });

  it('while the seat is held the client tries at least every two seconds or so, however long the server is away; then rarely', () => {
    const c = new ClientSession({ build: 'b', defsHash: 'd', cpuScore: null, accountId: 'a', random: () => 0.5 });
    const live = { id: 'live', kind: 'live' as const, tick0: 0, anchorUpMs: 0, rate: 1, untilTick: null, limitedBy: null, members: [], proposals: [], pending: null };
    c.tick(0);
    c.connect();
    c.transportOpen();
    c.messages([{ type: 'challenge', nonce: new Uint8Array(8), serverId: 'gw' }]);
    c.signed(new Uint8Array(2));
    c.messages([{ type: 'welcome', session: 'tok', callsign: 'A', rates: FULL_RATES, liveTick: 0, serverMs: 0, upMs: 0, resumed: null }]);
    const waits: { at: number; wait: number }[] = [];
    let now = 0;
    c.transportClosed({ code: 1006, reason: '', clean: false });
    while (now < 200_000) {
      const next = c.nextDeadline()!;
      waits.push({ at: now, wait: next - now });
      now = next;
      c.tick(now);
      c.transportClosed({ code: 1006, reason: '', clean: false });
    }
    const grace = rules.disconnect.reconnectGrace * 1000;
    expect(Math.max(...waits.filter((w) => w.at < grace).map((w) => w.wait))).toBe(2000);
    expect(waits.at(-1)!.wait).toBe(WIRE_CONSTANTS.reconnectSteadyMs);
  });

  it('backs off 0.5, 1, 2, 4, 8 s, then every 15 s, each within the jitter', () => {
    const j = WIRE_CONSTANTS.reconnectJitter;
    const bases = [500, 1000, 2000, 4000, 8000, 15000, 15000, 15000];
    bases.forEach((base, i) => {
      expect(backoffMs(i, () => 0)).toBe(Math.round(base * (1 - j)));
      expect(backoffMs(i, () => 0.999999)).toBeLessThanOrEqual(Math.round(base * (1 + j)));
    });
  });
});

describe('the downstream budget', () => {
  const rec = (n: number) => new Uint8Array(n);

  it('(a) 6 kB/s sustained; 24 kB/s while the island waits, for at most 60 s in any 600 s', () => {
    const b = new DownstreamBudget(NARROW);
    // A near tier that wants 24 kB/s for 20 minutes (400 B at 60 Hz, latest-wins).
    const perSecond: number[] = [];
    for (let t = 0; t <= 1_200_000; t += 1000 / 60) {
      b.offer(rec(400), 2, 'near:near', t);
      const s = Math.floor(t / 1000);
      for (const r of b.take(t)) perSecond[s] = (perSecond[s] ?? 0) + r.record.length;
    }
    const sum = (from: number, to: number) => perSecond.slice(from, to).reduce((a, x) => a + (x ?? 0), 0);
    // The first minute bursts, the next nine do not, the eleventh bursts again.
    expect(sum(1, 59) / 58).toBeGreaterThan(20_000);
    expect(sum(61, 600) / 539).toBeLessThan(6100);
    expect(sum(601, 659) / 58).toBeGreaterThan(20_000);
    // Every 600-s window: at most 540 s at 6 kB/s, 60 s at 24 kB/s and one bucket.
    for (let s = 0; s + 600 <= perSecond.length; s += 30) expect(sum(s, s + 600)).toBeLessThanOrEqual(540 * 6000 + 60 * 24_000 + 6000 + 400);
    expect(b.stats.burstSeconds).toBeLessThanOrEqual(120.1);
  });

  it('a computer has the burst the rules allow; a phone that asks for less than the sustained rate never gets more than it asked for, until it asks for all', () => {
    const l = rules.limits;
    /** Bytes a second over twenty seconds in which more waits than any rate of the rules carries. */
    const offered = (s: ServerSession, from: number): number => {
      let bytes = 0;
      for (let t = from; t < from + 20_000; t += 50) {
        s.budget.offer(rec(l.downstreamBurstBytesPerSecond / 10), 1, null, t);
        for (const r of s.budget.take(t)) if (t >= from + 5000) bytes += r.record.length;
      }
      return bytes / 15;
    };
    const computer = online();
    expect(offered(computer, 1000)).toBeGreaterThan(l.downstreamBurstBytesPerSecond * 0.95);

    const half = l.downstreamBytesPerSecond / 2;
    const phone = online(cfg(), { ...FULL_RATES, budget: half });
    expect(phone.rates!.budget).toBe(half);
    expect(offered(phone, 1000)).toBeLessThan(half * 1.05);
    phone.messages([{ type: 'rates', rates: FULL_RATES }]);
    expect(phone.rates!.budget).toBe(l.downstreamBytesPerSecond);
    expect(phone.budget.burstLeft(22_000)).toBeGreaterThan(0);
  });

  it('(b) near deltas take what the budget leaves, between the floor and the target', () => {
    const rate = (size: number, opts = { burstSeconds: 0 }, extra: (b: DownstreamBudget, t: number) => void = () => undefined): number => {
      const b = new DownstreamBudget({ ...NARROW, ...opts });
      let n = 0;
      for (let t = 0; t < 20_000; t += 1000 / 60) {
        b.offer(rec(size), 1, 'islandDelta:1', t);
        extra(b, t);
        for (const r of b.take(t)) if (r.key === 'islandDelta:1' && t >= 10_000) n++;
      }
      return n / 10;
    };
    // Alone: everything the bucket holds, 6000 / 300 = 20 Hz; small deltas: the target, never more; huge ones: 12 Hz.
    expect(rate(300)).toBeGreaterThan(19.5);
    expect(rate(300)).toBeLessThanOrEqual(20.1);
    expect(rate(60)).toBeGreaterThan(29);
    expect(rate(60)).toBeLessThanOrEqual(30.1);
    expect(rate(500)).toBeGreaterThan(11.5);
    expect(rate(500)).toBeLessThanOrEqual(12.1);
    // THE FLOOR IS HELD BY PRIORITY: beside a relevant set, a near-tier message and outcomes that each want the
    // whole budget, deltas of 500 B (5 kB/s at the floor) still go at 10 Hz.
    let seq = 0;
    const crowded = rate(500, { burstSeconds: 0 }, (b, t) => {
      b.offer(rec(900), 3, null, t);
      b.offer(rec(400), 2, 'near:near', t);
      b.offer(rec(2000), 1, null, t, { op: { outcomeOf: `1:m${seq++ % 4}`, names: [] } });
    });
    expect(crowded).toBeGreaterThanOrEqual(9.9);
    expect(crowded).toBeLessThanOrEqual(10.1);
  });

  it('what is shed in which order: outcomes to their share, far deltas and the near-tier message to the far floor, class 3 to its share, the near deltas last', () => {
    const b = new DownstreamBudget({ ...NARROW, burstSeconds: 0, ...NO_LOAN });
    const got = { near: 0, far: 0, tier: 0, census: 0, outcomes: 0 };
    let member = 0;
    const FROM = 20_000;
    const SPAN = 40;
    for (let t = 0; t < FROM + SPAN * 1000; t += 1000 / 60) {
      // An island that asks 60 Hz x (300 + 150) B, a near-tier message of 200 B at 60 Hz, 9 kB/s of class 3, and an
      // outcome of 1,500 B for one of three members at every step.
      b.offer(rec(300), 1, 'islandDelta:1', t);
      b.offer(rec(150), 1, 'islandDeltaFar:1', t);
      b.offer(rec(200), 2, 'near:near', t);
      if (Math.round(t / (1000 / 60)) % 6 === 0) b.offer(rec(900), 3, null, t);
      b.offer(rec(1500), 1, null, t, { op: { outcomeOf: `1:m${member++ % 3}`, names: [] } });
      for (const r of b.take(t)) {
        if (t < FROM) continue;
        if (r.key === 'islandDelta:1') got.near++;
        else if (r.key === 'islandDeltaFar:1') got.far++;
        else if (r.key === 'near:near') got.tier++;
        else if (r.record.length === 900) got.census += 900;
        else if (r.record.length === 1500) got.outcomes += 1500;
      }
    }
    // The floors: far deltas and the near-tier message 2 Hz each, class 3 a tenth (600 B/s), outcomes a quarter
    // (1,500 B/s); the near deltas take the rest: (6000 - 300 - 400 - 600 - 1500) / 300 = 10.7 Hz.
    expect(got.far / SPAN).toBeCloseTo(2, 1);
    expect(got.tier / SPAN).toBeCloseTo(2, 1);
    expect(got.census / SPAN).toBeGreaterThan(540);
    expect(got.census / SPAN).toBeLessThan(660);
    expect(got.outcomes / SPAN).toBeGreaterThan(1350);
    expect(got.outcomes / SPAN).toBeLessThan(1650);
    expect(got.near / SPAN).toBeGreaterThan(10.3);
    expect(got.near / SPAN).toBeLessThan(11.1);
    const line = (g: typeof got): string => `near ${(g.near / SPAN).toFixed(1)} Hz, far ${(g.far / SPAN).toFixed(2)} Hz, near-tier message ${(g.tier / SPAN).toFixed(2)} Hz, class 3 ${(g.census / SPAN).toFixed(0)} B/s, outcomes ${(g.outcomes / SPAN).toFixed(0)} B/s`;
    console.log(`shed order, near deltas of 300 B: ${line(got)}`);
    // With near deltas of 500 B the floors no longer all fit beside 10 Hz of them (5 kB/s + 600 + 300 + 400 + 1500):
    // the outcomes give way first (nothing is left for them), then the near-tier message; the near deltas keep 10 Hz.
    const tight = new DownstreamBudget({ ...NARROW, burstSeconds: 0 });
    const t2 = { near: 0, far: 0, tier: 0, census: 0, outcomes: 0 };
    for (let t = 0; t < FROM + SPAN * 1000; t += 1000 / 60) {
      tight.offer(rec(500), 1, 'islandDelta:1', t);
      tight.offer(rec(150), 1, 'islandDeltaFar:1', t);
      tight.offer(rec(200), 2, 'near:near', t);
      if (Math.round(t / (1000 / 60)) % 6 === 0) tight.offer(rec(900), 3, null, t);
      tight.offer(rec(1500), 1, null, t, { op: { outcomeOf: `1:m${member++ % 3}`, names: [] } });
      for (const r of tight.take(t)) {
        if (t < FROM) continue;
        if (r.key === 'islandDelta:1') t2.near++;
        else if (r.key === 'islandDeltaFar:1') t2.far++;
        else if (r.key === 'near:near') t2.tier++;
        else if (r.record.length === 900) t2.census += 900;
        else if (r.record.length === 1500) t2.outcomes += 1500;
      }
    }
    expect(t2.near / SPAN).toBeGreaterThanOrEqual(9.9);
    expect(t2.near / SPAN).toBeLessThanOrEqual(10.1);
    expect(t2.census / SPAN).toBeGreaterThan(540);
    console.log(`shed order, near deltas of 500 B: ${line(t2)}`);
    expect(t2.outcomes / SPAN).toBeLessThan(100);
    // What 10 Hz of the near deltas and the floor of class 3 leave (6000 - 5000 - 600) is all the far floor gets.
    const farBytes = (t2.far * 150 + t2.tier * 200) / SPAN;
    expect(farBytes).toBeGreaterThan(330);
    expect(farBytes).toBeLessThan(410);
    expect(t2.far / SPAN).toBeLessThan(2);
    expect(t2.tier / SPAN).toBeLessThan(2);
  });

  it('a share of the burst allowance is reserved for structure: operations and the outcomes pinned before them draw it when the bucket and the ordinary burst cannot pay, the outcomes that wait their turn its upper half, deltas and class 3 never', () => {
    const b = new DownstreamBudget({ ...NARROW, burstSeconds: 60, burstStructureShare: 0.05 });
    const RESERVE = 60 * 0.05 * (24_000 - 6000);
    expect(b.structureLeft(0)).toBe(RESERVE);
    const STEP = 1000 / 60;
    let t = 0;
    let seq = 0;
    /** One 60 Hz step: deltas that want 24 kB/s, and whatever `more` offers; returns the near deltas released. */
    const step = (more: () => void = () => undefined): number => {
      b.offer(rec(400), 1, 'islandDelta:1', t);
      more();
      const near = b.take(t).filter((r) => r.key === 'islandDelta:1').length;
      t += STEP;
      return near;
    };
    // The ORDINARY burst is the allowance less the reserve: 57 s of the 60.
    while (t < 200_000) step();
    expect(b.stats.burstSeconds).toBeGreaterThan(56);
    expect(b.stats.burstSeconds).toBeLessThanOrEqual(57.1);
    expect(b.burstLeft(t)).toBeLessThanOrEqual(0);
    // Deltas and class 3 never draw the reserve, however short they are of bytes.
    for (let k = 0; k < 300; k++) step(() => void (k % 30 === 0 && b.offer(rec(300), 3, null, t)));
    expect(b.structureLeft(t)).toBe(RESERVE);
    expect(b.stats.structureReserveBytes).toBe(0);
    // OUTCOMES THAT WAIT THEIR TURN DRAW IT DOWN TO ITS HALF AND NO FURTHER (the lead's decision of 2026-12-03: the
    // reserve covers contact outcomes as it covers structural operations; the other half stays the operations'):
    // three members journalling 2 kB at every step, 120 kB/s against 6.
    for (let k = 0; k < 300; k++) {
      step(() => {
        if (k % 30 === 0) b.offer(rec(300), 3, null, t);
        b.offer(rec(2000), 1, null, t, { op: { outcomeOf: `1:m${seq++ % 3}`, names: [] } });
      });
    }
    expect(b.structureLeft(t)).toBeGreaterThanOrEqual(RESERVE / 2);
    expect(b.structureLeft(t)).toBeLessThan(RESERVE / 2 + 2000);
    expect(b.stats.outcomeReserveBytes).toBe(b.stats.structureReserveBytes);
    for (let k = 0; k < 600; k++) step();
    expect(b.waitingBytes()).toBeLessThan(1000);
    // (The window passes: the reserve is whole again for what follows.)
    const outcomesDrew = b.stats.structureReserveBytes;
    {
      const from = t;
      while (t < from + 600_000 + 1000) step();
    }
    expect(b.structureLeft(t)).toBe(RESERVE);
    // A member breaks: ten times a second an outcome of 3 kB and then a destroy that names its vessel, so the
    // outcome is pinned: 30.5 kB/s of records that must go, against 6 kB/s. They are paid from the reserve, and
    // the near deltas keep their 10 Hz in every second meanwhile.
    const breaking = (): void => {
      b.offer(rec(3000), 1, null, t, { op: { outcomeOf: '1:alpha', names: ['1:alpha'] } });
      b.offer(rec(50), 1, null, t, { op: { outcomeOf: null, names: ['1:alpha'] } });
    };
    const before = b.stats.pinned;
    const perSecond: number[] = [];
    for (let second = 0; second < 1; second++) {
      let near = 0;
      for (let k = 0; k < 60; k++) near += step(k % 6 === 0 ? breaking : undefined);
      perSecond.push(near);
    }
    expect(b.stats.pinned - before).toBe(10);
    expect(b.stats.structureReserveBytes - outcomesDrew).toBeGreaterThan(10 * 3050 - 6000);
    expect(b.stats.structureReserveBytes - outcomesDrew).toBeLessThanOrEqual(10 * 3050);
    expect(Math.min(...perSecond)).toBeGreaterThanOrEqual(10);
    expect(b.waitingBytes()).toBeLessThan(4000);
    // The reserve is bytes in a window: what is drawn is gone until the window has passed, and it is never overdrawn.
    while (b.structureLeft(t) >= 3050) for (let k = 0; k < 6; k++) step(k === 0 ? breaking : undefined);
    expect(b.structureLeft(t)).toBeGreaterThanOrEqual(0);
    expect(b.stats.structureReserveBytes - outcomesDrew).toBeLessThanOrEqual(RESERVE);
    const drawnAt = t;
    while (t < drawnAt + 600_000 + 1000) step();
    expect(b.structureLeft(t)).toBe(RESERVE);
  });

  it('(c) a record with a key replaces the waiting one IN PLACE; a key removes the deltas it obsoletes, near part and far part; reliable records keep their order', () => {
    const b = new DownstreamBudget(NARROW);
    b.take(0);
    // Drain the bucket so everything below the island's own records waits.
    b.offer(rec(6000), 1, null, 0);
    expect(b.take(0)).toHaveLength(1);
    const a1 = rec(10).fill(1);
    const a2 = rec(10).fill(2);
    b.offer(a1, 3, 'pads', 0);
    b.offer(rec(10).fill(9), 3, null, 0);
    b.offer(a2, 3, 'pads', 0);
    b.offer(rec(50), 1, 'islandDelta:4', 0);
    b.offer(rec(50), 1, 'islandDeltaFar:4', 0);
    b.offer(rec(80), 1, 'islandKey:4', 0, { obsoletes: ['islandDelta:4', 'islandDeltaFar:4'] });
    const out = b.take(2000);
    // The island's key first, then class 3 in its own order: the newer pads in the older one's place.
    expect(out.map((r) => r.key)).toEqual(['islandKey:4', 'pads', null]);
    expect(out[1]!.record[0]).toBe(2);
    expect(b.stats.superseded[3]).toBe(1);
    expect(b.stats.superseded[1]).toBe(2);
  });

  it('(d) an island enter is free up to 256 kB and charged beyond; (e) class 3 keeps its floor under an island that wants everything', () => {
    const b = new DownstreamBudget({ ...NARROW, burstSeconds: 0 });
    b.take(0);
    b.offer(rec(200 * 1024), 1, null, 0, { islandEnter: true });
    b.offer(rec(500), 3, null, 0);
    expect(b.take(0).map((r) => r.record.length)).toEqual([200 * 1024, 500]);
    b.offer(rec(300 * 1024), 1, null, 0, { islandEnter: true });
    // 44 kB charged: it waits for a full bucket, then takes the bucket into its debt.
    expect(b.take(1)).toHaveLength(0);
    expect(b.take(1000)).toHaveLength(1);
    // An island that wants 30 kB/s of deltas and a relevant set that wants 9 kB/s.
    const s = new DownstreamBudget({ ...NARROW, burstSeconds: 0 });
    for (let t = 0; t <= 100_000; t += 1000 / 60) {
      s.offer(rec(500), 1, 'islandDelta:1', t);
      if (Math.round(t / (1000 / 60)) % 6 === 0) s.offer(rec(900), 3, null, t);
      s.take(t);
    }
    const share = s.stats.sentBytes[3] / (s.stats.sentBytes[1] + s.stats.sentBytes[3]);
    expect(share).toBeGreaterThan(0.09);
    expect(share).toBeLessThan(0.11);
    expect(s.stats.sentBytes[1] + s.stats.sentBytes[3]).toBeLessThanOrEqual(6000 * 100 + 6000 + 3000);
  });

  it('an island sent again is paid for, and the own craft moves ten times a second behind it; asked for without end it gets no more than the rate', () => {
    const [ISLAND, DELTA, RATE] = [50_000, 400, 30_000];
    /** So many seconds of a phone in a crowd that is sent the island again every so many of them: its bytes, and the longest it was told nothing of its craft, ms. */
    const flown = (seconds: number, every: number): { bytes: number; silence: number } => {
      const b = new DownstreamBudget();
      b.ask(RATE, 15);
      let [bytes, last, silence] = [0, 0, 0];
      for (let tick = 0; tick < seconds * 30; tick++) {
        const t = tick * (1000 / 30);
        if (tick % (every * 30) === 0) b.offer(rec(ISLAND), 1, null, t, { islandEnter: true, enterCharged: true });
        b.offer(rec(DELTA), 1, 'islandDelta:1', t);
        for (const { record, key } of b.take(t)) {
          bytes += record.length;
          if (key === null) continue;
          silence = Math.max(silence, t - last);
          last = t;
        }
      }
      return { bytes, silence };
    };
    expect(flown(30, 5).silence).toBeLessThanOrEqual(101);
    expect(flown(600, 0.5).bytes).toBeLessThan(RATE * 600 + 256 * 1024);
  });

  it('control records go first but into a bounded debt', () => {
    const b = new DownstreamBudget({ ...NARROW, burstSeconds: 0, ...NO_LOAN });
    for (let i = 0; i < 1000; i++) b.offer(rec(100), 0, null, 0);
    // One bucket plus one second of debt: 120 records of 100 B, then they wait.
    expect(b.take(0).length).toBe(120);
    expect(b.waitingCount).toBe(880);
  });
});

describe('the back-pressure sender', () => {
  it('holds frames above the high-water mark, superseding latest-wins records, and keeps reliable ones in order', () => {
    const sch = new ManualScheduler();
    const [a] = createLoopbackPair(sch);
    const s = new Sender(a, { highWaterBytes: 10 });
    s.push({ type: 'ping', seq: 1 });
    s.push({ type: 'durable', tick: 1 });
    s.push({ type: 'durable', tick: 2 });
    expect(s.stats.superseded).toBe(1);
    s.flush();
    expect(a.bufferedAmount).toBeGreaterThan(10);
    s.push({ type: 'durable', tick: 3 });
    s.push({ type: 'pong', seq: 2 });
    s.push({ type: 'durable', tick: 4 });
    expect(s.flush()).toBe(0);
    expect(s.stats.heldBack).toBe(1);
    sch.advanceBy(1);
    expect(s.flush()).toBeGreaterThan(0);
    expect(s.stats.messages).toBe(4);
    expect(s.stats.superseded).toBe(2);
    expect(encodeMessage({ type: 'durable', tick: 4 }).length).toBeGreaterThan(0);
  });
});

describe('time sync and the input margin', () => {
  it('the minimum-round-trip filter keeps the least disturbed sample', () => {
    const mk = (send: number, rtt: number, skew: number) => ({ clientSendMs: send, serverRecvMs: send + rtt / 2 + skew, serverSendMs: send + rtt / 2 + skew + 1, clientRecvMs: send + rtt + 1, upMs: 5000 + send + rtt / 2 + skew + 1 });
    const samples = [mk(0, 180, 1000), mk(100, 40, 1000), mk(200, 400, 1000)];
    expect(rttOf(samples[1]!)).toBe(40);
    expect(offsetOf(samples[1]!)).toBe(1000);
    const e = estimateClock(samples)!;
    expect(e.rttMs).toBe(40);
    expect(e.offsetMs).toBe(1000);
    expect(e.upOffsetMs).toBe(6000);
  });

  it('the lead starts at half the round trip plus the jitter buffer and converges to the target margin, capped by the rules', () => {
    const p = leadParams(rules);
    let lead = initialLead(150, p);
    expect(lead).toBeCloseTo(75 + 66.667, 2);
    // Inputs arrive 120 ms early: the lead shrinks toward the 33 ms target.
    for (let i = 0; i < 40; i++) lead = nextLead(lead, lead - 75 + 53, p);
    expect(lead - 75 + 53).toBeCloseTo(p.targetMarginMs, 0);
    expect(nextLead(240, -500, p)).toBe(p.capMs);
    expect(clockTickAt(live, 1000)).toBe(120);
    expect(clockTickAt({ ...live, untilTick: 100 }, 1000)).toBe(100);
  });
});

describe('request universe-directory-7 (protocol 5): why a launch-queue estimate grew, and the craft removed while their owner was away', () => {
  const only = <T extends ServerMessage['type']>(s: ServerSession, type: T): Extract<ServerMessage, { type: T }>[] => sent(s).filter((m): m is Extract<ServerMessage, { type: T }> => m.type === type);

  it('enterQueued carries a kind and the seconds it adds, never a sentence; the client store states the reason, null while the estimate is the planned one', () => {
    const s = online();
    const planned: ServerMessage = { type: 'enterQueued', reqId: 1, position: 1, etaSeconds: 140, serverMs: 10, padClass: 'heavy', reason: null };
    const grown: ServerMessage = { type: 'enterQueued', reqId: 1, position: 1, etaSeconds: 290, serverMs: 160_000, padClass: 'heavy', reason: { kind: 'padOccupied', seconds: 150 } };
    const stated: ServerMessage = { ...planned, etaSeconds: 139 };
    s.push(planned);
    s.push(grown);
    s.push(stated);
    // What the sender stated is what arrives: nothing more, a reason, nothing more.
    const got = only(s, 'enterQueued');
    expect(got).toEqual([planned, grown, stated]);
    expect(got[2]!.reason).toBeNull();
    expect(() => encodeMessage({ ...grown, reason: { kind: 'padOccupied', seconds: -1 } })).toThrow(WireEncodeError);
    expect(() => encodeMessage({ ...grown, reason: { kind: 'because', seconds: 1 } } as unknown as ServerMessage)).toThrow(WireEncodeError);
    // The client: the launch-queue entry of the session contract.
    const c = new ClientSession({ build: 'b', defsHash: 'd', cpuScore: null, accountId: 'a', random: () => 0.5 });
    c.tick(0);
    c.connect();
    c.transportOpen();
    c.messages([{ type: 'challenge', nonce: new Uint8Array(8), serverId: 'gw' }]);
    c.signed(new Uint8Array(2));
    c.messages([{ type: 'welcome', session: 'tok', callsign: 'A', rates: FULL_RATES, liveTick: 0, serverMs: 0, upMs: 0, resumed: null }]);
    expect(c.phase).toBe('online');
    const request = { kind: 'craft' as const, vehicle: 'meridian-lunar', site: 'ka-lae', pad: 'LC-1', slot: { kind: 'live' as const }, name: 'Queued' };
    const reqId = c.enter(request);
    c.messages([{ ...planned, reqId } as ServerMessage]);
    expect(c.launchQueue).toMatchObject({ request, position: 1, etaSeconds: 140, reason: null });
    c.messages([{ ...grown, reqId } as ServerMessage]);
    expect(c.launchQueue).toMatchObject({ etaSeconds: 290, reason: { kind: 'padOccupied', seconds: 150 } });
    c.messages([{ ...stated, reqId } as ServerMessage]);
    expect(c.launchQueue!.reason).toBeNull();
  });

  it('ships.removed is bounded by the gateway session whatever it is handed: nothing older than the account retention, the newest 64 of the rest, oldest first; the codec refuses a longer list', () => {
    const WALL = 1_700_000_000_000;
    const RETENTION = 100;
    const s = new ServerSession(cfg({ rules: { ...rules, expiry: { ...rules.expiry, accountRetention: RETENTION } } }), 0, 0);
    s.messages([{ type: 'hello', protocol: WIRE_PROTOCOL_VERSION, build: 'b', defsHash: 'd', cpuScore: null, resume: null }]);
    s.messages([{ type: 'auth', accountId: 'a', signature: new Uint8Array(2), rates: FULL_RATES }]);
    s.authResult({ ok: true, accountId: 'a', callsign: 'A', session: 'tok', liveTick: 0, serverMs: WALL, upMs: 0 });
    s.setClock(live);
    s.drain();
    const REASONS: RemovedShip['reason'][] = ['expired', 'limit', 'pressure', 'rolledBack', 'recovered', 'lost', 'burnedUp', 'impact', 'destroyed'];
    const ship = (i: number, agoS: number): RemovedShip => ({ craftId: `c${i}`, vesselId: `v${i}`, name: `Ship ${i}`, vehicleId: 'meridian-lunar', reason: REASONS[i % REASONS.length]!, removedWallMs: WALL - agoS * 1000, boardable: i % 9 === 0 });
    // 70 craft removed within the retention (handed newest first), 5 removed before it.
    const young = Array.from({ length: 70 }, (_, i) => ship(i, i + 1));
    const old = Array.from({ length: 5 }, (_, i) => ship(100 + i, RETENTION + 1 + i));
    s.push({ type: 'ships', ships: [], slots: 0, removed: [...old, ...young] });
    const [m] = only(s, 'ships');
    const cap = WIRE_CONSTANTS.removedShipsMax;
    expect(cap).toBe(64);
    expect(m!.removed).toEqual(young.slice(0, cap).reverse());
    expect(Math.min(...m!.removed!.map((r) => r.removedWallMs))).toBeGreaterThanOrEqual(WALL - RETENTION * 1000);
    // A list within both bounds travels as it is (in time order); a message without the member has none; an empty list is empty.
    s.push({ type: 'ships', ships: [], slots: 0, removed: [young[1]!, young[0]!] });
    expect(only(s, 'ships')).toEqual([{ type: 'ships', ships: [], slots: 0, removed: [young[1]!, young[0]!] }]);
    s.push({ type: 'ships', ships: [], slots: 0 });
    const bare = only(s, 'ships');
    expect(bare).toEqual([{ type: 'ships', ships: [], slots: 0 }]);
    expect(bare[0]!.removed).toBeUndefined();
    s.push({ type: 'ships', ships: [], slots: 0, removed: [] });
    expect(only(s, 'ships')[0]!.removed).toEqual([]);
    // The codec itself: 64 at most; and the largest list there can be (ids and names at their caps) is under 30 kB.
    expect(() => encodeMessage({ type: 'ships', ships: [], slots: 0, removed: young.slice(0, cap + 1) })).toThrow(WireEncodeError);
    const widest = (i: number): RemovedShip => ({ craftId: `${i}`.padEnd(128, 'c'), vesselId: `${i}`.padEnd(128, 'v'), name: `${i}`.padEnd(64, 'n'), vehicleId: `${i}`.padEnd(128, 'h'), reason: 'destroyed', removedWallMs: WALL, boardable: false });
    const largest = encodeMessage({ type: 'ships', ships: [], slots: 0, removed: Array.from({ length: cap }, (_, i) => widest(i)) });
    expect(largest.length).toBeLessThan(30_000);
    expect(() => encodeMessage({ type: 'ships', ships: [], slots: 0, removed: [{ ...widest(0), name: 'n'.repeat(65) }] })).toThrow(WireEncodeError);
  });
});

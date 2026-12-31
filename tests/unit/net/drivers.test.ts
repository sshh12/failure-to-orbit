/**
 * The drivers against a hostile peer (review findings 1, 2 and 11): the frame that took a gateway down, an
 * error inside a host's callback, the upstream bucket, pings before the welcome, the send-queue caps, and a
 * structure-aware fuzz that drives a ServerDriver and a ClientDriver with decoded messages (valid ones, ones
 * with extreme field values, and bit-flipped frames) while time advances. Nothing a peer sends may throw out
 * of a driver; an error inside a machine would close one socket and is counted as a failure here.
 */
import { describe, expect, it } from 'vitest';
import type { ClockState } from '@/core/contracts/net';
import type { ClientMessage, ServerMessage, WireMessage, WireMessageType } from '@/core/contracts/wire';
import { wireLimits } from '@/core/contracts/net';
import { WIRE_PROTOCOL_VERSION } from '@/core/contracts/wire';
import { assembleFrame, decodeFrame, encodeFrame, encodeMessage } from '@/net/codec/framing';
import { HandleTableOut } from '@/net/codec/handles';
import { MESSAGE_SPECS, randomMessage } from '@/net/codec/messages';
import { Gen } from '@/net/codec/schema';
import { ClientSession, FULL_RATES } from '@/net/session/client';
import { ClientDriver, ServerDriver, type ServerHost } from '@/net/session/driver';
import { ManualScheduler } from '@/net/time/scheduler';
import { createLoopbackPair, type LoopbackTransport } from '@/net/transport/loopback';
import { CLOSE, type Transport } from '@/net/transport/types';
import { NARROW_RULES } from './helpers/narrow';
import { blobOf } from './helpers/onWire';

const rules = NARROW_RULES;
const live: ClockState = {
  id: 'live',
  kind: 'live',
  tick0: 0,
  anchorUpMs: 0,
  rate: 1,
  untilTick: null,
  limitedBy: null,
  members: [],
  proposals: [],
  pending: null,
};
const HELLO: ClientMessage = {
  type: 'hello',
  protocol: WIRE_PROTOCOL_VERSION,
  build: 'b',
  defsHash: 'd',
  cpuScore: null,
  resume: null,
};
const AUTH: ClientMessage = {
  type: 'auth',
  accountId: 'a',
  signature: new Uint8Array(4),
  rates: FULL_RATES,
};

interface Gateway {
  sch: ManualScheduler;
  client: LoopbackTransport;
  driver: ServerDriver;
  errors: unknown[];
  closes: number[];
  received: ServerMessage[];
  forwarded: ClientMessage[];
}

/** A gateway driver on a loopback; `withClock`: the host sets the pilot's clock after the welcome; `wrap`: what the driver is given as its socket. */
function gateway(sch: ManualScheduler, withClock: boolean, host: Partial<ServerHost> = {}, wrap: (server: Transport) => Transport = (t) => t): Gateway {
  const [client, serverEnd] = createLoopbackPair(sch);
  const server = wrap(serverEnd);
  const g: Gateway = {
    sch,
    client,
    driver: null as unknown as ServerDriver,
    errors: [],
    closes: [],
    received: [],
    forwarded: [],
  };
  g.driver = new ServerDriver({
    transport: server,
    scheduler: sch,
    upMs: () => sch.now(),
    config: {
      build: 'b',
      defsHash: 'd',
      serverId: 'gw',
      rules,
      nonce: () => new Uint8Array(8),
    },
    host: {
      verifyAuth: (_r, d) => {
        d.authResult({
          ok: true,
          accountId: 'a',
          callsign: 'A',
          session: 't',
          liveTick: 0,
          serverMs: sch.now(),
          upMs: sch.now(),
        });
        if (withClock) d.enter((s) => s.setClock(live));
      },
      resume: (_r, d) => d.resumeResult({ ok: false, text: 'no' }),
      forward: (m) => g.forwarded.push(m),
      error: (e) => g.errors.push(e),
      ...host,
    },
  });
  client.setHandler({
    frame: (bytes) => {
      const r = decodeFrame(bytes, { source: 'server' });
      if (r.ok) g.received.push(...(r.messages as ServerMessage[]));
    },
    close: (info) => g.closes.push(info.code),
  });
  return g;
}

function online(g: Gateway): void {
  g.client.send(encodeFrame([HELLO]));
  g.sch.advanceBy(5);
  g.client.send(encodeFrame([AUTH]));
  g.sch.advanceBy(5);
  expect(g.driver.session.phase).toBe('online');
}

describe('blocker 1: one frame from an authenticated client', () => {
  const FRAME = Uint8Array.from(Buffer.from('01070d0201ffffffffffff3fc3010100', 'hex'));

  it('decodes as an input stamped at -(2^53 - 1)', () => {
    const r = decodeFrame(FRAME, { source: 'client' });
    expect(r.ok).toBe(true);
    if (r.ok && r.messages[0]!.type === 'input') expect(r.messages[0]!.samples[0]!.applyTick).toBe(-(2 ** 53 - 1));
  });

  it('is dropped without a pilot clock (fail closed); the gateway goes on', () => {
    const g = gateway(new ManualScheduler(), false);
    online(g);
    g.client.send(FRAME);
    expect(() => g.sch.advanceBy(2000)).not.toThrow();
    expect(g.driver.session.inputs.stats.dropped.noClock).toBe(1);
    expect(g.forwarded.filter((m) => m.type === 'input')).toHaveLength(0);
    expect(g.errors).toEqual([]);
    expect(g.driver.session.phase).toBe('online');
  });

  it('is dropped as stamped before the window with a clock; the margin reported stays in range', () => {
    const g = gateway(new ManualScheduler(), true);
    online(g);
    g.client.send(FRAME);
    expect(() => g.sch.advanceBy(2000)).not.toThrow();
    expect(g.driver.session.inputs.stats.dropped.past).toBe(1);
    expect(g.errors).toEqual([]);
    for (const m of g.received) if (m.type === 'inputAck' && m.marginMs !== null) expect(Math.abs(m.marginMs)).toBeLessThanOrEqual(60_000);
  });

  it('an error inside the machine or the host closes THAT socket (1011) and no other', () => {
    const sch = new ManualScheduler();
    const bad = gateway(sch, true, {
      forward: (m) => {
        if (m.type === 'act') throw new Error('host bug');
      },
    });
    const good = gateway(sch, true);
    online(bad);
    online(good);
    const cmd: ClientMessage = {
      type: 'act',
      cmdId: 1,
      tick: 10,
      station: 1,
      action: 1,
      arg: { kind: 'none' },
    } as ClientMessage;
    bad.client.send(encodeFrame([cmd]));
    good.client.send(encodeFrame([cmd]));
    expect(() => sch.advanceBy(100)).not.toThrow();
    expect(bad.errors).toHaveLength(1);
    expect(bad.closes).toEqual([CLOSE.internalError]);
    expect(good.closes).toEqual([]);
    expect(good.driver.session.phase).toBe('online');
  });
});

describe('blocker 2: floods', () => {
  const l = wireLimits(rules);

  it('the upstream bucket closes a socket that sends more frames than the rules allow, before decoding', () => {
    const g = gateway(new ManualScheduler(), true);
    online(g);
    for (let i = 0; i < l.upstreamBurstFrames + 5; i++) g.client.send(encodeFrame([{ type: 'ping', seq: i }]));
    g.sch.advanceBy(10);
    expect(g.closes).toEqual([CLOSE.refused]);
  });

  it('pings are answered at the rules rate and never before the welcome; the handshake takes a handful of messages', () => {
    const g = gateway(new ManualScheduler(), true);
    for (let i = 0; i < 30; i++) g.client.send(encodeFrame([{ type: 'ping', seq: i }]));
    g.sch.advanceBy(5);
    expect(g.received.filter((m) => m.type === 'pong')).toHaveLength(0);
    online(g);
    g.received.length = 0;
    for (let t = 0; t < 10; t++) {
      g.client.send(
        encodeFrame(
          Array.from({ length: 10 }, (_, i) => ({
            type: 'ping' as const,
            seq: i,
          })),
        ),
      );
      g.client.send(
        encodeFrame(
          Array.from({ length: 10 }, (_, i) => ({
            type: 'timeSync' as const,
            seq: i,
            clientMs: 0,
          })),
        ),
      );
      g.sch.advanceBy(1000);
    }
    expect(g.received.filter((m) => m.type === 'pong').length).toBeLessThanOrEqual(10 * l.pingsPerSecond + 1);
    expect(g.received.filter((m) => m.type === 'timeSyncReply').length).toBeLessThanOrEqual(10 * l.timeSyncsPerSecond + 1);
    const h = gateway(new ManualScheduler(), true);
    h.client.send(encodeFrame([HELLO]));
    h.sch.advanceBy(5);
    h.client.send(encodeFrame(Array.from({ length: l.handshakeMessages }, () => HELLO)));
    h.sch.advanceBy(5);
    expect(h.closes).toEqual([CLOSE.refused]);
  });

  const big = (i: number): ServerMessage => ({
    type: 'commandResult',
    cmdId: i,
    ok: false,
    appliedTick: null,
    reason: 'x'.repeat(3000),
    alternative: null,
  });

  it('what waits for a socket is capped in bytes and in age (control records included): over a cap the socket closes', () => {
    // Bytes: 1.2 MB of control records at once.
    const a = gateway(new ManualScheduler(), true);
    online(a);
    for (let i = 0; i < 400; i++) a.driver.push(big(i));
    a.sch.advanceBy(10);
    expect(a.closes).toEqual([CLOSE.slowConsumer]);
    // Age: 150 kB of control records drain at 6 kB/s in 25 s, longer than the age cap.
    const b = gateway(new ManualScheduler(), true);
    online(b);
    for (let i = 0; i < 50; i++) b.driver.push(big(i));
    // The client stays alive (pings), it just cannot take what is sent fast enough.
    for (let t = 0; t < l.sendQueueAge + 1; t++) {
      b.client.send(encodeFrame([{ type: 'ping', seq: t }]));
      b.sch.advanceBy(1000);
    }
    expect(b.closes).toEqual([CLOSE.slowConsumer]);
  });

  it('a member that grinds for a minute at the most the island may journal (a POSITION of 7.7 kB every control tick: request server-persistence-25) does not close the socket: the latest outcome replaces the waiting one, and the stale near tier is no queue', () => {
    const g = gateway(new ManualScheduler(), true);
    online(g);
    g.received.length = 0;
    // (A POSITION: no kind that changes the member. What ends or changes what a member is, is a RECORD that is never replaced
    // - and is bounded by the member's structure, never one a control tick for a minute: tests/unit/net/records.test.ts.)
    const outcome = (k: number): ServerMessage => ({ type: 'islandOp', island: 1, epoch: 1, tick: 1000 + 4 * k, seq: k + 1, vesselId: 'k7x2m9q4b1zt', body: { op: 'outcome', slot: 0, outcomes: [], whole: true, member: blobOf(new Uint8Array(7656).fill(k & 0xff)) }, checksum: null });
    const near = (k: number): ServerMessage => ({ type: 'near', band: 'near', tick: 1000 + 4 * k, vessels: [] });
    const CONTROL_TICKS = 60 * 30;
    for (let k = 0; k < CONTROL_TICKS; k++) {
      g.driver.push(outcome(k));
      if (k % 3 === 0) g.driver.push(near(k));
      // The client stays alive (a ping a second), as in the test above.
      if (k % 30 === 0) g.client.send(encodeFrame([{ type: 'ping', seq: k }]));
      g.sch.advanceBy(33);
    }
    // The break-up is over: what still waits drains.
    for (let t = 0; t < 5; t++) {
      g.client.send(encodeFrame([{ type: 'ping', seq: CONTROL_TICKS + t }]));
      g.sch.advanceBy(1000);
    }
    expect(g.errors).toEqual([]);
    expect(g.closes).toEqual([]);
    const got = g.received.filter((m): m is Extract<ServerMessage, { type: 'islandOp' }> => m.type === 'islandOp');
    // What fits is delivered, in order, and the LAST outcome of the member arrives; 231 kB/s was offered.
    expect(got.length).toBeGreaterThan(30);
    expect(got.length).toBeLessThan(CONTROL_TICKS / 5);
    for (let i = 1; i < got.length; i++) expect(got[i]!.seq).toBeGreaterThan(got[i - 1]!.seq);
    expect(got[got.length - 1]!.seq).toBe(CONTROL_TICKS);
    // The same stream with every outcome reliable (as protocol 3 queued them) is over the caps within seconds.
    const h = gateway(new ManualScheduler(), true);
    online(h);
    for (let k = 0; k < 10 * 30 && h.closes.length === 0; k++) {
      if (k % 30 === 0) h.client.send(encodeFrame([{ type: 'ping', seq: k }]));
      h.driver.push({ ...outcome(k), body: { op: 'replace', slot: 0, vessel: { encoding: 'raw', rawLength: 7656, bytes: new Uint8Array(7656) } } } as ServerMessage);
      h.sch.advanceBy(33);
    }
    expect(h.closes).toEqual([CLOSE.slowConsumer]);
  });

  it('a client that does not READ is still caught when only outcomes are waiting: what the budget releases is a reliable record behind the socket, and the sender\'s age cap closes it', () => {
    // The client goes on sending (pings: it is not declared lost) but takes nothing more off its socket: what the
    // gateway hands the socket from then on stays in the socket's buffer.
    let stalled = false;
    let held = 0;
    const sch = new ManualScheduler();
    const g = gateway(sch, true, {}, (server) => ({
      kind: 'stalling(loopback)',
      get state() {
        return server.state;
      },
      get bufferedAmount() {
        return stalled ? held : server.bufferedAmount;
      },
      setHandler: (h) => server.setHandler(h),
      send: (frame) => {
        if (stalled) held += frame.length;
        else server.send(frame);
      },
      close: (code, reason) => server.close(code, reason),
    }));
    online(g);
    stalled = true;
    // (POSITIONS, latest-wins: request server-persistence-25 - a record is never replaced, and none comes a control tick for a minute.)
    const outcome = (k: number): ServerMessage => ({ type: 'islandOp', island: 1, epoch: 1, tick: 1000 + 4 * k, seq: k + 1, vesselId: 'k7x2m9q4b1zt', body: { op: 'outcome', slot: 0, outcomes: [], whole: true, member: blobOf(new Uint8Array(3000).fill(k & 0xff)) }, checksum: null });
    const from = sch.now();
    let closedAt = -1;
    let waitingMost = 0;
    for (let k = 0; k < 60 * 30 && g.closes.length === 0; k++) {
      // ONLY outcomes of one member: in the budget one waits at a time, whatever the client does.
      g.driver.push(outcome(k));
      if (k % 30 === 0) g.client.send(encodeFrame([{ type: 'ping', seq: k }]));
      sch.advanceBy(33);
      waitingMost = Math.max(waitingMost, g.driver.session.budget.waitingBytes());
      if (g.closes.length > 0) closedAt = (sch.now() - from) / 1000;
    }
    expect(g.errors).toEqual([]);
    expect(g.closes).toEqual([CLOSE.slowConsumer]);
    // The budget never held more than the member's one outcome; the socket's buffer filled to the sender's
    // high-water mark (64 KiB, at the burst rate) and the first record held back after it aged `sendQueueAge`.
    expect(waitingMost).toBeLessThan(2 * 3100);
    expect(held).toBeGreaterThan(64 * 1024);
    expect(closedAt).toBeGreaterThan(l.sendQueueAge);
    expect(closedAt).toBeLessThan(l.sendQueueAge + 8);
    console.log(`a client that stopped reading, only outcomes offered: closed as a slow consumer after ${closedAt.toFixed(1)} s (${(held / 1024).toFixed(0)} KiB in the socket's buffer, at most ${waitingMost} B waiting in the budget)`);
  });
});

describe('names are static metadata, asked for on demand within the rules', () => {
  it('a names request is forwarded; one over namesPerRequest or the rate is dropped and answered once as rateLimited', () => {
    const l = wireLimits(rules);
    const g = gateway(new ManualScheduler(), true);
    online(g);
    g.client.send(encodeFrame([{ type: 'names', vessels: ['v1', 'v2'], accounts: ['acct-1'] }]));
    g.sch.advanceBy(10);
    expect(g.forwarded.filter((m) => m.type === 'names')).toHaveLength(1);
    const many = Array.from({ length: l.namesPerRequest + 1 }, (_, i) => `v${i}`);
    g.client.send(encodeFrame([{ type: 'names', vessels: many, accounts: [] }]));
    for (let i = 0; i < 5; i++) g.client.send(encodeFrame([{ type: 'names', vessels: ['v9'], accounts: [] }]));
    g.sch.advanceBy(1500);
    expect(g.forwarded.filter((m) => m.type === 'names').length).toBeLessThanOrEqual(1 + l.nameRequestsPerSecond * 2);
    expect(g.received.filter((m) => m.type === 'rateLimited' && m.what === 'names')).toHaveLength(1);
    g.driver.push({ type: 'nameInfo', vessels: [{ id: 'v1', name: 'ORBITER ONE' }], accounts: [{ id: 'acct-1', callsign: 'ALPHA' }] });
    g.sch.advanceBy(10);
    expect(g.received.find((m) => m.type === 'nameInfo')).toEqual({ type: 'nameInfo', vessels: [{ id: 'v1', name: 'ORBITER ONE' }], accounts: [{ id: 'acct-1', callsign: 'ALPHA' }] });
  });
});

// ------------------------------------------------------------------------------------- the fuzz

describe('a line that is cut while the device key signs', () => {
  it('the player is known on the next line, though the signature for the first one is ready only then', async () => {
    const sch = new ManualScheduler();
    const asked: { nonce: number; done: (signature: Uint8Array) => void }[] = [];
    const lines: LoopbackTransport[] = [];
    let nonce = 0;
    let strangers = 0;
    const session = new ClientSession({ build: 'b', defsHash: 'd', cpuScore: null, accountId: 'a', rules, random: () => 0.5 });
    const client = new ClientDriver({
      session,
      scheduler: sch,
      connect: () => {
        const [c, s] = createLoopbackPair(sch);
        lines.push(s);
        new ServerDriver({
          transport: s,
          scheduler: sch,
          upMs: () => sch.now(),
          config: { build: 'b', defsHash: 'd', serverId: 'gw', rules, nonce: () => new Uint8Array(16).fill(++nonce) },
          host: {
            verifyAuth: (proof, d) => {
              if (proof.signature[0] === proof.nonce[0]) d.authResult({ ok: true, accountId: 'a', callsign: 'A', session: 't', liveTick: 0, serverMs: sch.now(), upMs: sch.now() });
              else {
                strangers++;
                d.authResult({ ok: false, reason: 'auth', text: 'This device key is not known.' });
              }
            },
            resume: (_r, d) => d.resumeResult({ ok: false, text: 'no' }),
            forward: () => undefined,
          },
        });
        return c;
      },
      sign: (n) => new Promise((done) => asked.push({ nonce: n[0]!, done })),
    });
    const until = (met: () => boolean): void => {
      for (let ms = 0; ms < 20_000 && !met(); ms += 10) sch.advanceBy(10);
      expect(met()).toBe(true);
    };
    const signs = async (n: number): Promise<void> => {
      asked[n]!.done(new Uint8Array(64).fill(asked[n]!.nonce));
      await Promise.resolve();
      sch.advanceBy(50);
    };
    client.start();
    until(() => asked.length === 1);
    lines[0]!.close(CLOSE.goingAway, 'the network changed');
    until(() => asked.length === 2);
    await signs(0);
    expect(session.phase).toBe('signing');
    await signs(1);
    expect(session.phase).toBe('online');
    expect(strangers).toBe(0);
    client.stop();
  });
});

const EXTREMES = [0, -0, 1, -1, 0.5, 2 ** 31, -(2 ** 31), 2 ** 32, 2 ** 53 - 1, -(2 ** 53 - 1), 1e15, 1e300, -1e300, 5e-324];

/** A copy of `v` with some numeric fields replaced by extreme values (the codec decides what may be encoded). */
function mutate(v: unknown, g: Gen, p: number): unknown {
  if (typeof v === 'number') return g.chance(p) ? g.pick(EXTREMES) : v;
  if (v instanceof Uint8Array) return v;
  if (Array.isArray(v)) return v.map((x) => mutate(x, g, p));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, k === 'type' ? x : mutate(x, g, p)]));
  return v;
}

const typesFrom = (senders: string[]) => MESSAGE_SPECS.filter((s) => senders.includes(s.sender)).map((s) => s.type);

/** Encode `m` (mutated with probability, falling back to the valid instance when the encoder refuses). */
function fuzzRecord(type: WireMessageType, g: Gen, table: HandleTableOut | null): Uint8Array[] {
  const valid = randomMessage(type, g) as WireMessage;
  const candidates = g.chance(0.4) ? [mutate(valid, g, 0.2) as WireMessage, valid] : [valid];
  for (const m of candidates) {
    try {
      const rec = encodeMessage(m, table);
      const h = table?.takePending();
      return h ? [encodeMessage(h), rec] : [rec];
    } catch {
      table?.takePending();
    }
  }
  return [];
}

function flip(frame: Uint8Array, g: Gen): Uint8Array {
  const out = frame.slice();
  for (let i = 0; i < g.int(1, 3); i++) out[g.int(0, out.length - 1)]! ^= 1 << g.int(0, 7);
  return out;
}

describe('structure-aware fuzz of the drivers (decoded messages, extreme fields, bit flips, advancing time)', () => {
  it('a ServerDriver never throws and never errors inside its machine over 20,000 client frames', () => {
    const sch = new ManualScheduler();
    const g = new Gen(0xf0221);
    const types = typesFrom(['client', 'both']).filter((t) => t !== 'hello' && t !== 'auth' && t !== 'bye');
    let gw = gateway(sch, true);
    online(gw);
    let errors = 0;
    let reopened = 0;
    let delivered = 0;
    for (let i = 0; i < 20_000; i++) {
      if (gw.driver.session.phase === 'closed') {
        errors += gw.errors.length;
        gw = gateway(sch, g.chance(0.8));
        online(gw);
        reopened++;
      }
      const records = Array.from({ length: g.int(1, 4) }, () => fuzzRecord(g.pick(types), g, null)).flat();
      if (records.length === 0) continue;
      let frame = assembleFrame(records);
      if (g.chance(0.1)) frame = flip(frame, g);
      gw.client.send(frame);
      delivered++;
      expect(() => sch.advanceBy(g.int(0, 60))).not.toThrow();
    }
    errors += gw.errors.length;
    console.log(`server fuzz: ${delivered} frames, ${reopened} sockets closed by the gateway (malformed or limited), ${errors} internal errors`);
    expect(errors).toBe(0);
  });

  it('a ClientDriver never throws and never errors inside its machine over 20,000 server frames', () => {
    const sch = new ManualScheduler();
    const g = new Gen(0xc11e);
    // Messages that end or restart the session (and the handshake's own) are rarer, so most frames reach an online client.
    // (The rules document is left out: it sets the client's own timeouts, so a server can make its client lose
    // every socket at once; that is the server's configuration to get right, not something to fuzz past.)
    const ending = ['refused', 'takenOver', 'bye', 'challenge', 'welcome'];
    const all = typesFrom(['server', 'both']).filter((t) => t !== 'handles' && t !== 'rules');
    const types = all.filter((t) => !ending.includes(t));
    const pickType = () => (g.chance(0.01) ? g.pick(all) : g.pick(types));
    let server: LoopbackTransport | null = null;
    let table = new HandleTableOut();
    const firstErrors: string[] = [];
    let errors = 0;
    /** A client session and its driver (a new one when the last ended for good: taken over, refused). */
    const newClient = () => {
      const session = new ClientSession({
        build: 'b',
        defsHash: 'd',
        cpuScore: null,
        accountId: 'a',
        rules,
        random: () => 0.5,
      });
      const driver = new ClientDriver({
        session,
        scheduler: sch,
        connect: () => {
          const [c, s] = createLoopbackPair(sch);
          server = s;
          table = new HandleTableOut();
          s.setHandler({
            frame: (bytes) => {
              const r = decodeFrame(bytes, { source: 'client' });
              if (!r.ok) return;
              for (const m of r.messages) {
                if (m.type === 'hello')
                  s.send(
                    encodeFrame([
                      {
                        type: 'challenge',
                        nonce: new Uint8Array(8),
                        serverId: 'gw',
                      },
                    ]),
                  );
                if (m.type === 'auth')
                  s.send(
                    encodeFrame([
                      {
                        type: 'welcome',
                        session: 't',
                        callsign: 'A',
                        rates: FULL_RATES,
                        liveTick: 0,
                        serverMs: sch.now(),
                        upMs: sch.now(),
                        resumed: null,
                      },
                    ]),
                  );
              }
            },
            close: () => undefined,
          });
          return c;
        },
        sign: () => new Uint8Array(4),
        onError: (e) => {
          errors++;
          if (firstErrors.length < 3)
            firstErrors.push(
              String((e as Error).stack ?? e)
                .split('\n')
                .slice(0, 4)
                .join(' | '),
            );
        },
      });
      driver.start();
      return { session, driver };
    };
    let { session, driver } = newClient();
    let sessions = 1;
    sch.advanceBy(50);
    let sent = 0;
    for (let i = 0; i < 20_000; i++) {
      const s = server as LoopbackTransport | null;
      if (s && s.state === 'open') {
        const records = Array.from({ length: g.int(1, 3) }, () => fuzzRecord(pickType(), g, table)).flat();
        if (records.length) {
          let frame = assembleFrame(records);
          if (g.chance(0.01)) frame = flip(frame, g);
          s.send(frame);
          sent++;
        }
      }
      if (session.phase === 'takenOver' || session.phase === 'refused' || session.phase === 'closed') {
        driver.stop();
        ({ session, driver } = newClient());
        sessions++;
      }
      // The app keeps using the session meanwhile.
      if (i % 7 === 0) driver.enter((c) => c.act(Math.floor(sch.now() * 0.12), 1, 1, { kind: 'none' }));
      // And once in a while a request the encoder refuses (an app bug): answered as refused, never queued.
      if (i % 997 === 0) driver.enter((c) => c.act(0.5, 1, 1, { kind: 'none' }));
      expect(() => sch.advanceBy(g.int(0, 80))).not.toThrow();
    }
    console.log(`client fuzz: ${sent} frames to ${sessions} client sessions, ${errors} internal errors`, firstErrors);
    expect(errors).toBe(0);
  });
});

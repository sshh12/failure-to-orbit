/**
 * THE TIME SYNC IS THE CONNECTION'S (src/net/session/client.ts, `onWelcome`). The directory's up-time does not
 * run while the directory is down ("up-time timers do not run across an outage"), so the
 * mapping from a client's clock to up-time moves by the length of every outage. The minimum-round-trip filter
 * kept the samples of the connection before, and whenever one of them had the smallest round trip the resumed
 * pilot stamped its inputs ahead by the outage: the gateway dropped every one as beyond the allowance (the
 * server's slice, 2026-12-03: 855 of 872 inputs after a restart of 1.5 s).
 */
import { describe, expect, it } from 'vitest';
import type { ClockState } from '@/core/contracts/net';
import type { ClientMessage, ServerMessage } from '@/core/contracts/wire';
import { ClientSession, CLOSE, FULL_RATES } from '@/net';

const live: ClockState = { id: 'live', kind: 'live', tick0: 1000, anchorUpMs: 0, rate: 1, untilTick: null, limitedBy: null, members: [], proposals: [], pending: null };

class Link {
  readonly c = new ClientSession({ build: 'b', defsHash: 'd', cpuScore: null, accountId: 'a', random: () => 0.5 });
  now = 0;
  /** Up-time minus the client's clock, and the server's wall clock minus it, ms. */
  upOffset = -500;
  wallOffset = 1000;
  sent: ClientMessage[] = [];

  private pump(): void {
    for (const a of this.c.drain()) if (a.kind === 'send') this.sent.push(a.message);
  }

  at(ms: number): void {
    this.now = ms;
    this.c.tick(ms);
    this.pump();
  }

  hear(m: ServerMessage): void {
    this.c.messages([m]);
    this.pump();
  }

  /** The handshake to the welcome; `resumed`: the welcome of a resume. */
  welcome(resumed: boolean): void {
    this.c.transportOpen();
    this.hear({ type: 'challenge', nonce: new Uint8Array(16), serverId: 'gw' });
    this.c.signed(new Uint8Array(64));
    this.pump();
    this.hear({ type: 'welcome', session: 's1', callsign: 'ANN', rates: FULL_RATES, liveTick: 0, serverMs: this.now + this.wallOffset, upMs: this.now + this.upOffset, resumed: resumed ? { clockId: 'live', craft: null, station: 0, queued: null, relevantSeq: null, lastInputSeq: 0 } : null });
  }

  /** Answer every probe that waits, each after a round trip of `rttMs` (symmetric). */
  answerProbes(rttMs: number): number {
    const probes = this.sent.filter((m): m is Extract<ClientMessage, { type: 'timeSync' }> => m.type === 'timeSync');
    this.sent = this.sent.filter((m) => m.type !== 'timeSync');
    for (const p of probes) {
      const serverAt = p.clientMs + rttMs / 2;
      this.at(p.clientMs + rttMs);
      this.hear({ type: 'timeSyncReply', seq: p.seq, clientMs: p.clientMs, serverRecvMs: serverAt + this.wallOffset, serverSendMs: serverAt + this.wallOffset, upMs: serverAt + this.upOffset });
    }
    return probes.length;
  }
}

describe('the client\'s time sync across a resume', () => {
  it('after an outage in which up-time stood the estimate is the new connection\'s, whatever round trips the old samples had; it is null from the welcome to the first answer', () => {
    const l = new Link();
    l.at(0);
    l.c.connect();
    l.at(0);
    l.welcome(false);
    expect(l.c.phase).toBe('online');
    // The first connection: a quiet link, round trips of 2 ms.
    let answered = 0;
    for (let t = 0; t <= 3000; t += 50) {
      l.at(Math.max(l.now, t));
      answered += l.answerProbes(2);
    }
    expect(answered).toBeGreaterThanOrEqual(4);
    expect(l.c.clock!.upOffsetMs).toBeCloseTo(-500, 6);
    expect(l.c.clock!.rttMs).toBeCloseTo(2, 6);

    // The socket is lost; the directory is down for ten seconds, in which its up-time stands.
    l.at(4000);
    l.c.transportClosed({ code: CLOSE.lost, reason: 'lost', clean: false });
    // (A probe that was on its way is lost with it.)
    l.sent = [];
    l.upOffset -= 10_000;
    let opened = false;
    for (let t = 4000; t <= 20_000 && !opened; t += 100) {
      l.now = t;
      l.c.tick(t);
      for (const a of l.c.drain()) if (a.kind === 'open') opened = true;
    }
    expect(opened).toBe(true);
    l.welcome(true);
    expect(l.c.phase).toBe('online');
    // FROM THE WELCOME TO THE FIRST ANSWER THERE IS NO ESTIMATE (the one of before is known to be of another mapping).
    expect(l.c.clock).toBeNull();

    // The new connection is the worse link: round trips of 40 ms, every one longer than any sample of before.
    const t0 = l.now;
    answered = 0;
    for (let t = t0; t <= t0 + 3000; t += 50) {
      l.at(Math.max(l.now, t));
      answered += l.answerProbes(40);
    }
    expect(answered).toBeGreaterThanOrEqual(4);
    expect(l.c.clock!.upOffsetMs).toBeCloseTo(-10_500, 6);
    expect(l.c.clock!.rttMs).toBeCloseTo(40, 6);
    expect(l.c.clock!.samples).toBe(answered);
  });

  it('says within two seconds that the line is full, and keeps the clock it has for as long as it is', () => {
    const l = new Link();
    l.at(0);
    l.c.connect();
    l.at(0);
    l.welcome(false);
    const run = (until: number, rttMs: number): void => {
      for (let t = l.now; t <= until; t += 50) {
        l.at(Math.max(l.now, t));
        l.answerProbes(rttMs);
      }
    };
    run(5000, 20);
    expect(l.c.linkState().line).toEqual({ floorMs: 20, excessMs: 0 });
    run(7000, 220);
    expect(l.c.linkState().line).toEqual({ floorMs: 20, excessMs: 200 });
    run(50_000, 220);
    expect(l.c.linkState().line!.excessMs).toBe(200);
    expect(l.c.clock!.rttMs).toBeCloseTo(20, 6);
    run(53_000, 20);
    expect(l.c.linkState().line!.excessMs).toBe(0);
  });

  it('THE CATCH-UP OF A RESUME NEVER PUTS MORE INPUT SAMPLES IN ONE FRAME THAN THE GATEWAY TAKES (limits.inputSamplesPerFrame, 128): 300 samples of a five-second outage go a message a flush, each sample once (in one frame the gateway closed the socket as malformed, at every resume again: the server\'s kill point 17)', () => {
    const l = new Link();
    l.at(0);
    l.c.connect();
    l.at(0);
    l.welcome(false);
    l.hear({ type: 'entered', reqId: 1, result: { ok: true, clockId: 'live', person: 0, station: 1, profile: 'helm', craft: 'c', say: null } });
    for (let t = 0; t <= 1000; t += 50) {
      l.at(Math.max(l.now, t));
      l.answerProbes(2);
    }
    // The socket is lost; the pilot's levers go on at 60 Hz for five seconds (two ticks a sample).
    l.at(1100);
    l.c.transportClosed({ code: CLOSE.lost, reason: 'lost', clean: false });
    l.sent = [];
    for (let i = 0; i < 300; i++) l.c.input(1, new Uint8Array([1, i % 256]), 2000 + 2 * i);
    let opened = false;
    for (let t = 1100; t <= 20_000 && !opened; t += 100) {
      l.now = t;
      l.c.tick(t);
      for (const a of l.c.drain()) if (a.kind === 'open') opened = true;
    }
    expect(opened).toBe(true);
    l.sent = [];
    l.welcome(true);
    // Every flush is a frame: what the welcome sent, then what each later entry sends.
    const seen = new Set<number>();
    let frames = 0;
    let largest = 0;
    const count = (): void => {
      const samples = l.sent.filter((m): m is Extract<ClientMessage, { type: 'input' }> => m.type === 'input').flatMap((m) => m.samples);
      l.sent = [];
      if (samples.length === 0) return;
      frames++;
      largest = Math.max(largest, samples.length);
      for (const s of samples) {
        expect(seen.has(s.seq)).toBe(false);
        seen.add(s.seq);
      }
    };
    count();
    for (let i = 0; i < 20; i++) {
      // (The session asks to be entered again at once while the catch-up lasts.)
      expect(seen.size === 300 || l.c.nextDeadline() === l.now).toBe(true);
      l.at(l.now);
      count();
    }
    expect(seen.size).toBe(300);
    expect(largest).toBeLessThanOrEqual(64);
    expect(frames).toBe(5);
  });

  it('A FREEZE THE SOCKET LIVES THROUGH (Postgres restarted under a live directory, 15.4): up-time stands for six seconds and runs on; the estimate is the new mapping within two probes of the thaw, and the probes go at the burst\'s rate from the notice on', () => {
    const l = new Link();
    l.at(0);
    l.c.connect();
    l.at(0);
    l.welcome(false);
    // (The server answers the client's pings: the socket lives.)
    const pong = (): void => {
      const pings = l.sent.filter((m): m is Extract<ClientMessage, { type: 'ping' }> => m.type === 'ping');
      l.sent = l.sent.filter((m) => m.type !== 'ping');
      for (const p of pings) l.hear({ type: 'pong', seq: p.seq });
    };
    // A quiet link for twenty seconds: the window holds samples of 2 ms round trips, the probes are ten pings apart.
    for (let t = 0; t <= 20_000; t += 50) {
      l.at(Math.max(l.now, t));
      pong();
      l.answerProbes(2);
    }
    expect(l.c.phase).toBe('online');
    expect(l.c.clock!.upOffsetMs).toBeCloseTo(-500, 6);
    // THE FREEZE: told (`recovering`), then up-time stands from 20.1 s to 26.1 s on a link that got worse (30 ms).
    l.at(20_050);
    l.hear({ type: 'notice', kind: 'recovering', text: 'held', untilUpMs: null });
    const freezeAt = 20_100;
    const thawAt = 26_100;
    const upOffsetAt = (ms: number): number => -500 - Math.max(0, Math.min(ms, thawAt) - freezeAt);
    let probesInTheFreeze = 0;
    let settledAt: number | null = null;
    for (let t = 20_050; t <= 30_000; t += 10) {
      l.upOffset = upOffsetAt(t);
      l.at(Math.max(l.now, t));
      pong();
      const n = l.answerProbes(30);
      if (t > freezeAt && t < thawAt) probesInTheFreeze += n;
      // (The mapping after the thaw: up-time is six seconds behind where the old samples put it.)
      if (settledAt === null && t >= thawAt && l.c.clock !== null && Math.abs(l.c.clock.upOffsetMs - -6500) < 1) settledAt = l.now;
    }
    // At the burst's rate while the up-time stood (a probe every quarter of a second), not one in ten pings.
    expect(probesInTheFreeze).toBeGreaterThanOrEqual(20);
    // The new mapping within two probes of the thaw, although every old sample has the smaller round trip: the
    // server's wall clock is still read off the best sample of the window (2 ms), the up-time's anchor off the newest.
    expect(settledAt).not.toBeNull();
    expect(settledAt! - thawAt).toBeLessThanOrEqual(600);
    expect(l.c.clock!.upOffsetMs).toBeCloseTo(-6500, 6);
    expect(l.c.clock!.offsetMs).toBeCloseTo(1000, 6);
  });
});

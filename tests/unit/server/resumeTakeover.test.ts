/**
 * A RESUME TAKES NOTHING OVER, AND ITS TOKEN IS NOBODY's, UNTIL THE SHARD HAS ACCEPTED IT (review 2 of this package,
 * findings 4 and 7; server/gate/gateway.ts `open`, `takeOverFor`, `Conn.claimed`). The REAL `Gateway` with two sockets of
 * one account (the reviewer's probe P13a): tab A flies; tab B resumes with a token -
 *   - THAT THE SHARD REFUSES (a session that ended): tab A's socket stands, the shard is told NOTHING of tab A (no `lost`,
 *     no `over`), tab B is refused; and while the shard had not answered, tab B's chosen string was no live token;
 *   - THAT THE SHARD ACCEPTS (tab A's own token, a second device): only then is tab A taken over and closed, the shard told
 *     `lost` with `over: true` for it, and the token is tab B's.
 */
import { describe, expect, it } from 'vitest';
import type { ClientMessage, ClockState } from '@/core/contracts/net';
import { DEFAULT_UNIVERSE_RULES, WIRE_PROTOCOL_VERSION } from '@/core/contracts/net';
import { ManualScheduler } from '@/net';
import { Gateway } from '../../../server/gate/gateway';
import type { Accounts } from '../../../server/gate/identity';
import type { FromShard, ToShard } from '../../../server/link/messages';
import { fakeSocket } from './fakeSocket';

const LIVE: ClockState = { id: 'live', kind: 'live', tick0: 0, anchorUpMs: 0, rate: 1, untilTick: null, limitedBy: null, members: [], proposals: [], pending: null };
const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const SEAT = { vesselId: null, queued: null, clockId: null, relevantSeq: null, lastInputSeq: 0 };

describe('a resume and the session that stands', () => {
  const account = '0b1e7c1e-0000-4000-8000-00000000000a';
  const hello = (resume: string | null): ClientMessage => ({ type: 'hello', protocol: WIRE_PROTOCOL_VERSION, build: 'b', defsHash: 'd', cpuScore: null, resume: resume === null ? null : { session: resume, relevantSeq: null } });
  const setup = async () => {
    const toShard: ToShard[] = [];
    const accounts = { verify: (proof: { accountId: string }) => Promise.resolve({ accountId: proof.accountId, callsign: 'ANN' }) } as unknown as Accounts;
    const g = new Gateway({ rules: DEFAULT_UNIVERSE_RULES, build: 'b', defsHash: 'd', serverId: 'lobby', accounts, toShard: (m) => void toShard.push(m), kick: () => undefined, standby: () => false, upMs: () => 0, sent: () => undefined, log: () => undefined, scheduler: new ManualScheduler(1_000), wallMs: () => 1_900_000_000_000 });
    // TAB A: a new session, welcomed. It flies.
    const a = fakeSocket();
    g.accept(a as never, '203.0.113.5');
    a.say(hello(null));
    a.say({ type: 'auth', accountId: account, signature: new Uint8Array(64) });
    await tick();
    const openA = toShard.find((m): m is Extract<ToShard, { t: 'open' }> => m.t === 'open')!;
    g.fromShard({ t: 'opened', session: openA.session, ok: true, liveClock: LIVE, upMs: 0, seat: SEAT } as FromShard);
    expect(a.sent.some((m) => m.type === 'welcome')).toBe(true);
    return { g, a, toShard, tokenA: openA.token };
  };

  it('A RESUME THE SHARD REFUSES takes nothing over: the standing session\'s socket stands and the shard is told nothing of it; the refused tab is told why; its chosen string was no live token while the shard had not answered', async () => {
    const { g, a, toShard, tokenA } = await setup();
    const before = toShard.length;
    const b = fakeSocket();
    g.accept(b as never, '203.0.113.5');
    b.say(hello('the-token-of-a-session-that-ended'));
    b.say({ type: 'auth', accountId: account, signature: new Uint8Array(64) });
    await tick();
    const told = toShard.slice(before);
    const openB = told.find((m): m is Extract<ToShard, { t: 'open' }> => m.t === 'open')!;
    expect(openB).toMatchObject({ resume: true, token: 'the-token-of-a-session-that-ended' });
    // (Finding 7: before the shard's answer the claimed string is nobody's token; tab A's is.)
    expect(g.liveToken('the-token-of-a-session-that-ended')).toBe(false);
    expect(g.accountOfToken('the-token-of-a-session-that-ended')).toBeNull();
    expect(g.liveToken(tokenA)).toBe(true);
    g.fromShard({ t: 'opened', session: openB.session, ok: false, text: 'The session ended.' } as FromShard);
    expect(a.closed, 'the standing session\'s socket').toBe(null);
    expect(told.filter((m) => m.t === 'lost'), 'what the shard was told of the standing session').toEqual([]);
    expect(g.stats.takenOver).toBe(0);
    expect(g.liveToken(tokenA)).toBe(true);
    expect(g.liveToken('the-token-of-a-session-that-ended')).toBe(false);
  });

  it('A RESUME THE SHARD ACCEPTS takes the standing session over then, and only then: tab A is closed `taken over`, the shard told `lost` with `over` AFTER the open it accepted, and the token is tab B\'s', async () => {
    const { g, a, toShard, tokenA } = await setup();
    const before = toShard.length;
    const b = fakeSocket();
    g.accept(b as never, '203.0.113.6');
    b.say(hello(tokenA));
    b.say({ type: 'auth', accountId: account, signature: new Uint8Array(64) });
    await tick();
    const openB = toShard.slice(before).find((m): m is Extract<ToShard, { t: 'open' }> => m.t === 'open')!;
    expect(a.closed, 'nothing is taken over before the shard answers').toBe(null);
    expect(toShard.slice(before).filter((m) => m.t === 'lost')).toEqual([]);
    g.fromShard({ t: 'opened', session: openB.session, ok: true, liveClock: LIVE, upMs: 0, seat: SEAT } as FromShard);
    expect(a.closed).toMatchObject({ reason: 'taken over' });
    const told = toShard.slice(before);
    expect(told.map((m) => m.t)).toEqual(['open', 'lost']);
    expect(told[1]).toMatchObject({ t: 'lost', over: true });
    expect(g.stats.takenOver).toBe(1);
    expect(g.accountOfToken(tokenA)).toBe(account);
    expect(b.sent.some((m) => m.type === 'welcome')).toBe(true);
  });
});

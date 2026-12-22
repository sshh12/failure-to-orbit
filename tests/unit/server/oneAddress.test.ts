/**
 * ONE ADDRESS CANNOT FILL THE LOBBY (server/gate/gateway.ts `addressFull`): the real gateway, admission queue and shipped
 * settings against a stand-in shard. A script with twenty accounts at one address is let in as often as a LAN party of
 * eight is, by a new session or by a resume, and a player elsewhere always finds a place.
 */
import { describe, expect, it } from 'vitest';
import type { ClientMessage, ClockState, RefusedMessage } from '@/core/contracts/net';
import { DEFAULT_UNIVERSE_RULES, WIRE_PROTOCOL_VERSION } from '@/core/contracts/net';
import { ManualScheduler } from '@/net';
import { settingsFromEnv } from '../../../server/config';
import { AdmissionQueue } from '../../../server/gate/admission';
import { Gateway } from '../../../server/gate/gateway';
import type { Accounts } from '../../../server/gate/identity';
import type { FromShard, ToShard } from '../../../server/link/messages';
import { fakeSocket } from './fakeSocket';

const LIVE: ClockState = { id: 'live', kind: 'live', tick0: 0, anchorUpMs: 0, rate: 1, untilTick: null, limitedBy: null, members: [], proposals: [], pending: null };
const SEAT = { vesselId: null, queued: null, clockId: null, relevantSeq: null, lastInputSeq: 0 };

function lobby(env: Record<string, string> = {}) {
  const settings = settingsFromEnv({ DATABASE_URL: 'postgres://x', LOBBY_EPOCH_TICK: '0', ...env });
  const accounts = { verify: (proof: { accountId: string }) => Promise.resolve({ accountId: proof.accountId, callsign: proof.accountId.toUpperCase() }) } as unknown as Accounts;
  const tokens = new Map<string, string>();
  const gate: Gateway = new Gateway({
    rules: DEFAULT_UNIVERSE_RULES, build: 'b', defsHash: 'd', serverId: 'lobby', accounts, kick: () => undefined, standby: () => false, upMs: () => 0, sent: () => undefined, log: () => undefined,
    scheduler: new ManualScheduler(1_000), wallMs: () => 1_900_000_000_000, admissionCap: () => settings.admissionCap, admission: new AdmissionQueue(settings.admissionQueue),
    // (The shard takes every session, and a resume by the token it gave.)
    toShard: (m: ToShard) => {
      if (m.t !== 'open') return;
      const ok = !m.resume || tokens.get(m.accountId) === m.token;
      if (!m.resume) tokens.set(m.accountId, m.token);
      queueMicrotask(() => gate.fromShard({ t: 'opened', session: m.session, ok, text: 'ended', liveClock: LIVE, upMs: 0, seat: SEAT } as unknown as FromShard));
    },
  });
  const join = async (accountId: string, address: string, resume = false) => {
    const socket = fakeSocket();
    gate.accept(socket as never, address);
    socket.say({ type: 'hello', protocol: WIRE_PROTOCOL_VERSION, build: 'b', defsHash: 'd', cpuScore: null, resume: resume ? { session: tokens.get(accountId)!, relevantSeq: null } : null } as ClientMessage);
    socket.say({ type: 'auth', accountId, signature: new Uint8Array(64) });
    await new Promise((resolve) => setImmediate(resolve));
    return { socket, in: socket.sent.some((m) => m.type === 'welcome'), refused: socket.sent.find((m): m is RefusedMessage => m.type === 'refused') ?? null };
  };
  return { gate, join };
}

describe('the pilots of one address', () => {
  it('eight are let in, as at a LAN party; the ninth is told in plain words why and when, and is let in when one leaves; players elsewhere find their place', async () => {
    const { join } = lobby();
    const here = [];
    for (let k = 0; k < 8; k++) here.push(await join(`lan-${k}`, '203.0.113.5'));
    expect(here.map((p) => p.in)).toEqual(Array(8).fill(true));
    const ninth = await join('lan-8', '203.0.113.5');
    expect(ninth.in).toBe(false);
    expect(ninth.refused).toMatchObject({ reason: 'full', queue: null, text: '8 pilots are in the game from your network address, as many as may be at once. You get a place as soon as one of them leaves; the game keeps trying.' });
    expect(ninth.refused!.retryAfterMs).toBeGreaterThan(0);
    for (let k = 0; k < 12; k++) expect((await join(`far-${k}`, `198.51.100.${k}`)).in).toBe(true);
    // One who is in comes again from another tab: no further place is taken.
    expect((await join('lan-3', '203.0.113.5')).in).toBe(true);
    here[0]!.socket.close();
    expect((await join('lan-8', '203.0.113.5')).in).toBe(true);
  });

  it('A SCRIPT THAT STACKS SESSIONS BY RESUMING THEM is held to the same number', async () => {
    const { gate, join } = lobby();
    const first = [];
    for (let k = 0; k < 8; k++) first.push(await join(`a-${k}`, '203.0.113.5'));
    for (const p of first) p.socket.close();
    for (let k = 0; k < 8; k++) expect((await join(`b-${k}`, '203.0.113.5')).in).toBe(true);
    for (let k = 0; k < 8; k++) {
      const back = await join(`a-${k}`, '203.0.113.5', true);
      expect(back.in).toBe(false);
      expect(back.refused).toMatchObject({ reason: 'full' });
    }
    expect((await join('someone', '198.51.100.7')).in).toBe(true);
    expect(gate.stats.refusedSocketsOfAddress).toBe(8);
    // A pilot who lost her connection elsewhere comes back as always.
    const away = await join('c', '198.51.100.8');
    away.socket.close();
    expect((await join('c', '198.51.100.8', true)).in).toBe(true);
  });

  it('the number is the operator\'s (`SESSIONS_PER_ADDRESS`)', async () => {
    const { join } = lobby({ SESSIONS_PER_ADDRESS: '2' });
    const got = [];
    for (let k = 0; k < 3; k++) got.push((await join(`p-${k}`, '203.0.113.5')).in);
    expect(got).toEqual([true, true, false]);
  });
});

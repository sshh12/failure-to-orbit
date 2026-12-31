/**
 * WHO MAY LOOK ON: the real gateway and its session layer against a stand-in shard, with the shipped settings. Watching takes no
 * pilot's place and disturbs no pilot; there are so many watchers of an account, of an address and in all; nobody pays for a page
 * that nobody looks at.
 */
import { describe, expect, it } from 'vitest';
import { WATCH_RATES } from '@/client/net';
import { DEFAULT_UNIVERSE_RULES, type RefusedMessage } from '@/core/contracts/net';
import { WIRE_PROTOCOL_VERSION, type ClientMessage } from '@/core/contracts/wire';
import { FULL_RATES, ManualScheduler } from '@/net';
import { settingsFromEnv } from '../../../server/config';
import { AdmissionQueue } from '../../../server/gate/admission';
import { Gateway } from '../../../server/gate/gateway';
import type { Accounts } from '../../../server/gate/identity';
import type { FromShard, ToShard } from '../../../server/link/messages';
import { fakeSocket } from './fakeSocket';

function lobby(env: Record<string, string> = {}) {
  const settings = settingsFromEnv({ DATABASE_URL: 'postgres://x', LOBBY_EPOCH_TICK: '0', ...env });
  const accounts = { verify: (proof: { accountId: string }) => Promise.resolve({ accountId: proof.accountId, callsign: proof.accountId.toUpperCase() }) } as unknown as Accounts;
  const shard: ToShard[] = [];
  const gate: Gateway = new Gateway({
    rules: DEFAULT_UNIVERSE_RULES, build: 'b', defsHash: 'd', serverId: 'lobby', accounts, kick: () => undefined, standby: () => false, upMs: () => 0, sent: () => undefined, log: () => undefined,
    scheduler: new ManualScheduler(1_000), wallMs: () => 1_900_000_000_000, admissionCap: () => settings.admissionCap, admission: new AdmissionQueue(settings.admissionQueue),
    toShard: (m) => {
      shard.push(m);
      if (m.t === 'open') queueMicrotask(() => gate.fromShard({ t: 'opened', session: m.session, ok: true, liveTick: 0, upMs: 0, seat: null } as unknown as FromShard));
    },
  });
  const join = async (rates: typeof FULL_RATES, accountId: string, address: string, resume: string | null) => {
    const socket = fakeSocket();
    gate.accept(socket as never, address);
    socket.say({ type: 'hello', protocol: WIRE_PROTOCOL_VERSION, build: 'b', defsHash: 'd', cpuScore: null, resume: resume === null ? null : { session: resume, relevantSeq: null } } as ClientMessage);
    socket.say({ type: 'auth', accountId, signature: new Uint8Array(64), rates });
    await new Promise((resolve) => setImmediate(resolve));
    const welcome = socket.sent.find((m) => m.type === 'welcome');
    return { socket, welcome: welcome?.type === 'welcome' ? welcome : null, refused: socket.sent.find((m): m is RefusedMessage => m.type === 'refused') ?? null };
  };
  return {
    gate,
    shard,
    play: (accountId: string, address = '198.51.100.1') => join(FULL_RATES, accountId, address, null),
    watch: (accountId: string, address = '198.51.100.1', resume: string | null = null) => join(WATCH_RATES, accountId, address, resume),
  };
}

describe('watching', () => {
  it('a pilot is watched on four devices of their own and flies on; the fifth is told in plain words, and gets in when one is closed', async () => {
    const { gate, shard, play, watch } = lobby();
    const pilot = await play('ann');
    const devices = [];
    for (let i = 0; i < 4; i++) devices.push(await watch('ann'));
    expect(devices.map((d) => d.welcome?.resumed)).toEqual([null, null, null, null]);
    expect(devices[0]!.welcome!.rates).toMatchObject({ kind: 'watch', nearHz: 20 });
    expect(pilot.socket.closed).toBeNull();
    expect(gate.stats).toMatchObject({ online: 1, watching: 4, takenOver: 0 });
    expect(shard.filter((m) => m.t === 'open').map((m) => (m as { watches?: true }).watches)).toEqual([undefined, true, true, true, true]);
    const fifth = await watch('ann');
    expect(fifth.welcome).toBeNull();
    expect(fifth.refused).toMatchObject({ reason: 'full', queue: null, text: 'You are watching on 4 devices already, as many as may be at once. Close one of them to watch here.' });
    expect(fifth.refused!.retryAfterMs).toBeGreaterThan(0);
    devices[1]!.socket.close();
    expect((await watch('ann')).welcome).not.toBeNull();
    // The pilot comes with another page: that one takes the first over, and nobody who watches.
    expect((await play('ann')).welcome).not.toBeNull();
    expect(pilot.socket.closed).not.toBeNull();
    expect(gate.stats).toMatchObject({ online: 1, watching: 4, takenOver: 1 });
  });

  it('forty watch at once and the next one is refused, while every place of a pilot stays free', async () => {
    const { gate, play, watch } = lobby();
    for (let i = 0; i < 40; i++) expect((await watch(`w-${i}`, `203.0.113.${i}`)).welcome).not.toBeNull();
    expect((await watch('late', '203.0.113.99')).refused).toMatchObject({ reason: 'full', text: '40 people are watching already, as many as may be at once. The game keeps trying.' });
    for (let i = 0; i < 60; i++) expect((await play(`p-${i}`, `198.51.100.${i}`)).welcome).not.toBeNull();
    expect((await play('p-60', '198.51.100.60')).refused).toMatchObject({ reason: 'full', queue: { position: 1 } });
    expect(gate.stats).toMatchObject({ online: 60, watching: 40, refusedWatching: 1, refusedFull: 1 });
  });

  it('a house where many watch has room for its twelve pilots, and one address cannot take every place to watch', async () => {
    const { play, watch } = lobby();
    const here = '203.0.113.5';
    for (let i = 0; i < 12; i++) expect((await watch(`w-${i}`, here)).welcome).not.toBeNull();
    expect((await watch('w-12', here)).refused).toMatchObject({ reason: 'full' });
    expect((await watch('w-12', '203.0.113.6')).welcome).not.toBeNull();
    for (let i = 0; i < 12; i++) expect((await play(`p-${i}`, here)).welcome).not.toBeNull();
  });

  it('one who comes back over a new line has their place again, though the old one still seems to stand', async () => {
    const { gate, watch } = lobby();
    const all = [];
    for (let i = 0; i < 4; i++) all.push(await watch('ann'));
    const back = await watch('ann', '198.51.100.1', all[2]!.welcome!.session);
    expect(back.welcome).toMatchObject({ resumed: null });
    expect(all.map((d) => d.socket.closed === null)).toEqual([true, true, false, true]);
    expect(gate.stats.watching).toBe(4);
    // Somebody else's token opens nothing of theirs.
    const other = await watch('bob', '198.51.100.2', all[0]!.welcome!.session);
    expect(other.welcome!.session).not.toBe(all[0]!.welcome!.session);
    expect(all[0]!.socket.closed).toBeNull();
  });

  it('whoever watches may only look: what a pilot does ends the session, with the word for it', async () => {
    const { shard, watch } = lobby();
    const d = await watch('ann');
    d.socket.say({ type: 'view', seq: 1, view: { mode: 'follow', craft: 'x' } });
    expect(d.socket.closed).toBeNull();
    d.socket.say({ type: 'exit', reqId: 1 });
    expect(d.socket.sent.find((m) => m.type === 'refused')).toMatchObject({ reason: 'kind' });
    expect(d.socket.closed).not.toBeNull();
    expect(shard.at(-1)).toMatchObject({ t: 'lost', over: false });
  });

  it('a page that is hidden is let go at once and leaves nothing behind', async () => {
    const { gate, shard, watch } = lobby();
    const d = await watch('ann');
    d.socket.say({ type: 'away', on: true });
    expect(d.socket.closed).not.toBeNull();
    expect(gate.stats).toMatchObject({ sockets: 0, online: 0, watching: 0 });
    expect(shard.filter((m) => m.t === 'lost')).toHaveLength(1);
  });

  it('the operator sets how many', async () => {
    const { watch } = lobby({ WATCHERS_MAX: '2', WATCHERS_PER_ACCOUNT: '1' });
    expect((await watch('ann')).welcome).not.toBeNull();
    expect((await watch('ann')).refused).toMatchObject({ reason: 'full' });
    expect((await watch('bob')).welcome).not.toBeNull();
    expect((await watch('eve')).refused).toMatchObject({ reason: 'full' });
  });
});

/**
 * WHAT A SCRIPT MAY DRAW OVER ITS SOCKET IN A DAY (server/gate/gateway.ts `count`, src/net/session/budget.ts `slow`): the
 * real gateway and session layer against a stand-in shard. A client that asks for its island again and again is counted by
 * account and in one total for all; past either it is slowed to what a ship still flies with, told so, and never cut off.
 */
import { describe, expect, it } from 'vitest';
import type { ClientMessage, ServerMessage } from '@/core/contracts/wire';
import { DEFAULT_UNIVERSE_RULES } from '@/core/contracts/net';
import { WIRE_PROTOCOL_VERSION } from '@/core/contracts/wire';
import { assembleFrame, decodeFrame, encodeMessage, FULL_RATES, HandleTableOut, ManualScheduler } from '@/net';
import { randomMessage } from '@/net/codec/messages';
import { Gen } from '@/net/codec/schema';
import { settingsFromEnv } from '../../../server/config';
import { AdmissionQueue } from '../../../server/gate/admission';
import { Gateway } from '../../../server/gate/gateway';
import type { Accounts } from '../../../server/gate/identity';
import type { FromShard, ToShard } from '../../../server/link/messages';
import { fakeSocket } from './fakeSocket';

const T0 = Date.UTC(2026, 11, 22, 19, 0, 0);
const SLOW = 8000;

const sizeOf = (m: ServerMessage): number => encodeMessage(m, new HandleTableOut()).length;

/** An island sent whole, the largest the codec's own generator makes. */
const island = Array.from({ length: 300 }, (_, k) => randomMessage('islandEnter', new Gen(k + 1))).reduce((a, b) => (sizeOf(b) > sizeOf(a) ? b : a));
/** What a member of it does then: an operation takes along whatever of its island waits before it. */
const lights = { ...Array.from({ length: 300 }, (_, k) => randomMessage('islandOp', new Gen(k + 1))).find((m) => m.body.op === 'input')!, island: island.island };
/** How many of them make the 27 kB of an island with eight ships. */
const ISLANDS = Math.ceil(27_000 / sizeOf(island));

interface Pilot {
  accountId: string;
  socket: ReturnType<typeof fakeSocket>;
  bytes: number;
  notices: string[];
  refused: string | null;
}

function lobby(env: Record<string, string>) {
  const settings = settingsFromEnv({ DATABASE_URL: 'postgres://x', LOBBY_EPOCH_TICK: '0', SOCKET_SLOW_BYTES_PER_S: String(SLOW), ...env });
  const clock = new ManualScheduler(0);
  const logged: { event: string; fields?: Record<string, unknown> }[] = [];
  const gate: Gateway = new Gateway({
    rules: DEFAULT_UNIVERSE_RULES, build: 'b', defsHash: 'd', serverId: 'lobby', kick: () => undefined, standby: () => false, upMs: () => clock.now(), sent: () => undefined,
    accounts: { verify: (proof: { accountId: string }) => Promise.resolve({ accountId: proof.accountId, callsign: proof.accountId.toUpperCase() }) } as unknown as Accounts,
    log: (event, fields) => void logged.push({ event, fields }),
    scheduler: clock, wallMs: () => T0 + clock.now(), admissionCap: () => settings.admissionCap, admission: new AdmissionQueue(settings.admissionQueue),
    toShard: (m: ToShard) => {
      if (m.t === 'client') {
        const asked = decodeFrame(m.frame, { source: 'client' });
        const answers = asked.ok ? asked.messages.filter((x) => x.type === 'resync').length : 0;
        for (let n = 0; n < answers; n++) for (const x of [...Array<ServerMessage>(ISLANDS).fill(island), lights]) gate.fromShard({ t: 'server', session: m.session, frame: frameOf(x) } as unknown as FromShard);
      }
      if (m.t !== 'open') return;
      queueMicrotask(() => gate.fromShard({ t: 'opened', session: m.session, ok: true, text: '', liveTick: 0, upMs: 0, seat: null } as unknown as FromShard));
    },
  });
  const names = new HandleTableOut();
  const frameOf = (m: ServerMessage): Uint8Array => {
    const record = encodeMessage(m, names);
    const named = names.takePending();
    return assembleFrame(named ? [encodeMessage(named), record] : [record]);
  };
  const pilots: Pilot[] = [];
  const join = async (accountId: string, address = '203.0.113.5'): Promise<Pilot> => {
    const socket = fakeSocket();
    const p: Pilot = { accountId, socket, bytes: 0, notices: [], refused: null };
    const { send } = socket;
    socket.send = (data) => {
      p.bytes += data.length;
      send(data);
      for (const m of socket.sent.splice(0)) {
        if (m.type === 'notice') p.notices.push(m.text);
        if (m.type === 'refused') p.refused = m.text;
      }
    };
    gate.accept(socket as never, address);
    socket.say({ type: 'hello', protocol: WIRE_PROTOCOL_VERSION, build: 'b', defsHash: 'd', cpuScore: null, resume: null } as ClientMessage);
    socket.say({ type: 'auth', accountId, signature: new Uint8Array(64), rates: FULL_RATES });
    await new Promise((resolve) => setImmediate(resolve));
    pilots.push(p);
    return p;
  };
  /** Every pilot's client asks for her island again twice a second: the bytes a second each is sent over these seconds. */
  const draw = (seconds: number): number[] => {
    const from = pilots.map((p) => p.bytes);
    for (let t = 0; t < seconds; t += 0.5) {
      for (const p of pilots) {
        if (p.socket.closed) continue;
        p.socket.say({ type: 'ping', seq: 1 }, { type: 'resync', island: island.island, epoch: island.epoch, tick: island.tick, reason: 'ring' });
      }
      gate.flushForwarded();
      clock.advanceBy(500);
    }
    return pilots.map((p, i) => (p.bytes - from[i]!) / seconds);
  };
  return { join, draw, logged, clock };
}

const HER_SHARE = 'You have been sent as much as one pilot may be in a day at full rate. You can fly on, but the ships around you are updated less often until 00:00 UTC, in 5 h.';
const THE_DAY = 'The game has sent its pilots as much as it may in a day at full rate. You can fly on, but the ships around you are updated less often until 00:00 UTC, in 5 h.';

describe('the day of the sockets', () => {
  it("A SCRIPT THAT HAS DRAWN ITS ACCOUNT'S SHARE is slowed until 00:00 UTC and told so, is not cut off, and gains nothing by a new session; another pilot is served as before", async () => {
    const { join, draw, logged, clock } = lobby({ SOCKET_PER_ACCOUNT_BYTES_PER_DAY: '1000000' });
    const script = await join('script');
    expect(draw(15)[0]).toBeGreaterThan(50_000);
    draw(25);
    expect(script.bytes).toBeGreaterThan(1e6);
    expect(draw(60)[0]).toBeLessThan(1.1 * SLOW);
    expect(script.notices).toEqual([HER_SHARE]);
    expect(script.socket.closed).toBeNull();
    // (Its program dies, and is started again when what it owed is paid.)
    clock.advanceBy(5_000);
    const again = await join('script');
    const other = await join('other');
    const [, second, others] = draw(15);
    expect(second).toBeLessThan(1.5 * SLOW);
    expect(again.notices).toEqual([HER_SHARE]);
    expect(others).toBeGreaterThan(50_000);
    expect(other.notices).toEqual([]);
    expect(logged).toEqual([{ event: 'sockets-slowed', fields: { limit: 'SOCKET_PER_ACCOUNT_BYTES_PER_DAY', opensInS: expect.any(Number) } }]);
  });

  it('EIGHT ACCOUNTS TOGETHER spend one day, whatever their number; then everybody flies on slowly, and at full rate from 00:00 UTC', async () => {
    const { join, draw, clock } = lobby({ SOCKET_BYTES_PER_DAY: '5000000' });
    const all = [];
    for (let k = 0; k < 8; k++) all.push(await join(`script-${k}`));
    draw(40);
    const slowed = draw(60);
    expect(Math.max(...slowed)).toBeLessThan(1.1 * SLOW);
    expect(Math.min(...slowed)).toBeGreaterThan(0.8 * SLOW);
    for (const p of all) expect([p.notices, p.socket.closed]).toEqual([[THE_DAY], null]);
    const late = await join('late', '198.51.100.7');
    draw(5);
    expect(late.notices).toEqual([THE_DAY]);
    // (Midnight, after which every client has gone and come back.)
    clock.advanceBy(5 * 3_600_000);
    const morning = await join('morning', '198.51.100.8');
    expect(draw(15).at(-1)).toBeGreaterThan(50_000);
    expect(morning.notices).toEqual([]);
  });

  it('A SCRIPT THAT TAKES ITS OWN SESSION OVER AGAIN AND AGAIN is sent no more for it: what waited for the old one is not sent, and it is told when it may come back', async () => {
    const { join, draw } = lobby({ SOCKET_PER_ACCOUNT_BYTES_PER_DAY: '1000000' });
    await join('script');
    draw(60);
    const sessions = [];
    for (let k = 0; k < 40; k++) {
      sessions.push(await join('script'));
      draw(3);
    }
    expect(sessions.reduce((n, p) => n + p.bytes, 0) / 120).toBeLessThan(1.1 * SLOW);
    expect(sessions.find((p) => p.refused)?.refused).toMatch(/^You have been sent more than one pilot may be for now\. The game tries again in \d+ s\.$/);
  });
});

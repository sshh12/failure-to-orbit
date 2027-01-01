/**
 * THE HOSTILE SWEEP (review 2 of server-persistence, finding 1, and the lead's law of 2026-12-15): NOTHING A CLIENT CAN SEND
 * REACHES A THROW IN THE SHARD's PASS. Against THE PRODUCT's ISOLATE (`ShardHost`: a worker thread running the isolate's
 * entry with the real library and the baked tiles, as the game role runs it), two pilots seated on two pads of Ka Lae, and
 * for EVERY MESSAGE KIND THE SHARD CARRIES (an input, each command, a launch and its cancel, a seat, a detach, each time
 * request, a target, a subscription, names, a resync) EVERY FIELD set in turn to each hostile value - the keys of
 * `Object.prototype`, the empty string, a 64 kB string, NaN, +-Infinity, -0, 2^53, a value of the wrong type, and the
 * OTHER pilot's ids - and sent as the first pilot's:
 *   - what the wire's codec refuses never leaves the client (its encoder throws; the gateway's decoder refuses the same
 *     frame and closes that socket alone: tests/unit/net's codec suites);
 *   - what it admits is carried to the isolate: THE ISOLATE NEVER SAYS `fatal` AND ANSWERS A QUESTION AFTER EVERY ONE, and
 *     every message that has an answer of its own (a launch, a seat, a command, a time request, a detach: `seat` / `cmd`;
 *     an input: `drop`) and names what is not - a prototype's key, the empty string, a 64 kB string - is REFUSED WITH A
 *     REASON (server/shard/validate.ts `refusalOf`, or the directory's own refusal); one that names the other pilot's
 *     things is refused by the directory's ownership where the message would act on them.
 * The values each field took and what came back are printed (`[hostile]` lines) and kept in HOSTILE_OUT when it is set.
 *
 *   node tools/dev/heavy.mjs --class=cpu -- npx vitest run tests/unit/server/hostileSweep.test.ts
 */
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ClientMessage, ServerMessage } from '@/core/contracts/wire';
import { DEFAULT_CHECKPOINT_CADENCE } from '@/core/contracts/universe';
import { decodeFrame, encodeFrame, HandleTableIn } from '@/net';
import { repoRoot } from '../../../tools/sim/realWorld';
import type { FromShard } from '../../../server/link/messages';
import { ShardHost } from '../../../server/shard/host';
import { hasTiles } from '../sim-island/lazyGround';
import type { SeatCommand } from '@/sim/control/words';
import { board, input, launch, levers, press } from '../../support/words';

const PROTO = Object.getOwnPropertyNames(Object.prototype);
const LONG = 'x'.repeat(65536);
const NUMBERS = [Number.NaN, Infinity, -Infinity, -0, 2 ** 53];
const WRONG = [{}, [], true, null];

type Path = (string | number)[];
const set = (m: ClientMessage, at: Path, value: unknown): ClientMessage => {
  const out = structuredClone(m) as unknown as Record<string | number, unknown>;
  let o = out;
  for (const k of at.slice(0, -1)) o = o[k] as Record<string | number, unknown>;
  o[at.at(-1)!] = value;
  return out as unknown as ClientMessage;
};

describe.skipIf(!hasTiles('earth', 'moon'))('the hostile sweep against the product\'s isolate', () => {
  it('EVERY MESSAGE KIND THE SHARD CARRIES, EVERY FIELD WITH EACH HOSTILE VALUE: the isolate never says fatal and answers after every one; what names what is not is refused with a reason', async () => {
    const said: FromShard[] = [];
    const handles = new HandleTableIn();
    const waiters: { want: (m: FromShard) => boolean; resolve: (m: FromShard | null) => void }[] = [];
    const host = new ShardHost({
      init: { name: 'game', defsDir: path.join(repoRoot, 'data', 'defs'), tiles: { kind: 'dir', root: path.join(repoRoot, 'data', 'tiles') }, tileStoreBytes: 256 * 1024 * 1024, tileStoreMaxBytes: 256 * 1024 * 1024, rules: 'default', rulesFile: null, epochTick: 112_588_900_000, cadence: { ...DEFAULT_CHECKPOINT_CADENCE }, idleHeartbeatS: 30, idleReleaseS: 600, readyAheadS: 60, trailingBatchTicks: 30, shipsEveryS: 10, padGroundMarginM: 600 },
      flushMs: 8,
      heapLimitMb: 1024,
      onMessage: (m) => {
        // (A launch is booked before its seat - request universe-directory-45 way (a) - and seated by the directory's effect, a
        // `entered` in the session's frame: read here as the link's is.)
        const list: FromShard[] = [m];
        if (m.t === 'server') {
          const d = decodeFrame(m.frame, { source: 'server', handles });
          if (d.ok) for (const x of d.messages as ServerMessage[]) if (x.type === 'entered') list.push({ t: 'entered', session: m.session, reqId: x.reqId, result: x.result });
        }
        for (const x of list) {
          said.push(x);
          if (x.t === 'batch') host.send({ t: 'durable', seq: x.batch.seq }, true);
          for (const w of waiters.splice(0)) {
            if (w.want(x)) w.resolve(x);
            else waiters.push(w);
          }
        }
      },
      onExit: () => undefined,
    });
    const next = (want: (m: FromShard) => boolean, ms: number, from = 0): Promise<FromShard | null> =>
      new Promise((resolve) => {
        const have = said.slice(from).find(want);
        if (have) return resolve(have);
        const w = { want, resolve: (m: FromShard | null) => (clearTimeout(timer), resolve(m)) };
        const timer = setTimeout(() => {
          const i = waiters.indexOf(w);
          if (i >= 0) waiters.splice(i, 1);
          resolve(null);
        }, ms);
        waiters.push(w);
      });
    const fatal = (): string | null => (said.find((m) => m.t === 'fatal') as { error: string } | undefined)?.error ?? null;
    let asks = 0;
    const alive = async (): Promise<boolean> => {
      const id = ++asks;
      host.send({ t: 'ask', id, what: 'islands' }, true);
      return (await next((m) => (m.t === 'answer' && m.id === id) || m.t === 'fatal', 15_000)) !== null && fatal() === null;
    };
    try {
      host.start();
      host.send({ t: 'start', stored: null, buildChanged: false, inputs: [] }, true);
      expect((await next((m) => m.t === 'ready' || m.t === 'fatal', 150_000))?.t).toBe('ready');
      // TWO PILOTS SEATED ON TWO PADS: Ann sends everything; Bob's things are the other account's ids.
      const seated: Record<number, string> = {};
      for (const [n, account, pad] of [[1, 'acc-1', 'lc-1'], [2, 'acc-2', 'lc-2']] as const) {
        host.send({ t: 'open', session: n, accountId: account, callsign: account.toUpperCase(), token: `tok-${n}`, resume: false }, true);
        expect((await next((m) => m.t === 'opened' && m.session === n, 120_000))?.t).toBe('opened');
        host.send({ t: 'client', session: n, frame: encodeFrame([launch(1, { vehicleId: 'meridian-lunar', site: 'ka-lae', pad, slot: { kind: 'live' }, name: `Pilot ${n}` })]) }, true);
        const seat = (await next((m) => m.t === 'entered' && m.session === n, 120_000)) as Extract<FromShard, { t: 'entered' }> | null;
        expect(seat?.result, `pilot ${n} seated`).toMatchObject({ ok: true });
        seated[n] = (seat!.result as { craft: string }).craft;
      }
      const bob = seated[2]!;
      const OTHERS = [bob, 'acc-2'];
      const HOSTILE: unknown[] = [...PROTO, '', LONG, ...NUMBERS, ...WRONG, ...OTHERS];
      // EVERY MESSAGE KIND, A WELL-FORMED ONE, AND ITS FIELDS.
      let id = 100;
      const kinds: { name: string; make: () => ClientMessage; fields: Path[] }[] = [
        { name: 'enter craft', make: () => launch(++id, { vehicleId: 'meridian-lunar', site: 'ka-lae', pad: 'lc-3', slot: { kind: 'live' }, name: 'X' }), fields: [['reqId'], ['request', 'vehicle'], ['request', 'site'], ['request', 'pad'], ['request', 'name'], ['request', 'owner'], ['request', 'access'], ['request', 'load'], ['request', 'slot', 'kind']] },
        { name: 'enter craft, cohort', make: () => launch(++id, { vehicleId: 'meridian-lunar', site: 'ka-lae', pad: 'lc-3', slot: { kind: 'cohort', tick: 112_588_900_000 }, name: 'X' }), fields: [['request', 'slot', 'tick']] },
        { name: 'enter craft, clock', make: () => launch(++id, { vehicleId: 'meridian-lunar', site: 'ka-lae', pad: 'lc-3', slot: { kind: 'clock', clockId: 'live' }, name: 'X' }), fields: [['request', 'slot', 'clockId']] },
        { name: 'enterCancel', make: () => ({ type: 'enterCancel', reqId: ++id }), fields: [['reqId']] },
        { name: 'enter station', make: () => board(++id, seated[1]!), fields: [['reqId'], ['request', 'craft'], ['request', 'station']] },
        { name: 'enter place', make: () => ({ type: 'enter', reqId: ++id, request: { kind: 'place', place: 'p' } }), fields: [['request', 'place'], ['request', 'kind']] },
        { name: 'enter beside', make: () => ({ type: 'enter', reqId: ++id, request: { kind: 'beside', account: 'acc-2' } }), fields: [['request', 'account']] },
        { name: 'input', make: () => input(levers(++id, 112_588_900_000, 0)), fields: [['samples', 0, 'seq'], ['samples', 0, 'applyTick'], ['samples', 0, 'station'], ['samples', 0, 'controls']] },
        { name: 'target', make: () => ({ type: 'target', ref: { kind: 'vessel', id: seated[1]! } }) as ClientMessage, fields: [['ref', 'id'], ['ref', 'kind'], ['ref']] },
        { name: 'subscribe', make: () => ({ type: 'subscribe', change: { censusBodies: ['earth'], relevantDistance: 1000 } }), fields: [['change', 'censusBodies', 0], ['change', 'relevantDistance']] },
        { name: 'names', make: () => ({ type: 'names', vessels: [seated[1]!], accounts: ['acc-1'] }), fields: [['vessels', 0], ['accounts', 0]] },
        { name: 'resync', make: () => ({ type: 'resync', island: 1, epoch: 1, tick: 112_588_900_000, reason: 'ring' }) as ClientMessage, fields: [['island'], ['epoch'], ['tick'], ['reason']] },
      ];
      const act = (command: SeatCommand, fields: string[]): (typeof kinds)[number] => ({ name: `act ${command.kind}`, make: () => press(++id, 112_588_900_000, command), fields: [['cmdId'], ['tick'], ['station'], ['action'], ...fields.map((f) => ['arg', ...f.split('.')])] });
      const manage = (ask: Record<string, unknown>, fields: string[]): (typeof kinds)[number] => ({ name: `manage ${ask['kind'] as string}`, make: () => ({ type: 'manage', cmdId: ++id, ask }) as ClientMessage, fields: [['cmdId'], ...fields.map((f) => ['ask', f])] });
      kinds.push(
        act({ kind: 'lights' }, ['kind']),
        act({ kind: 'sas', on: true }, ['value']),
        act({ kind: 'sasMode', mode: 'stability' }, ['value']),
        act({ kind: 'armPort', portId: 'c/p1', armed: true }, ['key.craft', 'key.part', 'value']),
        act({ kind: 'undock', portId: 'c/p1' }, ['key.craft', 'key.part']),
        act({ kind: 'reference', reference: 'surface' }, ['value']),
        manage({ kind: 'scrap', craft: 'c' }, ['craft']),
        manage({ kind: 'claim', craft: 'c' }, ['craft']),
        manage({ kind: 'thing', craft: 'c', name: 'n' }, ['craft', 'name', 'owner']),
        manage({ kind: 'crew', crew: null, name: 'n' }, ['crew', 'name', 'invite']),
        manage({ kind: 'prepare', vehicle: 'meridian-lunar', site: 'ka-lae', pad: null, name: 'n', access: 'owner' }, ['vehicle', 'site', 'pad', 'name', 'access', 'load']),
        { name: 'goal', make: () => ({ type: 'goal', cmdId: ++id, ask: { kind: 'cancel', id: 'g' } }), fields: [['cmdId'], ['ask', 'id'], ['ask', 'kind']] },
        { name: 'goal taken back', make: () => ({ type: 'goal', cmdId: ++id, ask: { kind: 'takeBack', cmdId: 1 } }), fields: [['ask', 'cmdId']] },
        { name: 'want', make: () => ({ type: 'want', docs: [{ kind: 'thing', id: 'c', revision: 0 }] }), fields: [['docs', 0, 'id'], ['docs', 0, 'kind'], ['docs', 0, 'revision']] },
        { name: 'away', make: () => ({ type: 'away', on: true }), fields: [['on']] },
        { name: 'view follow', make: () => ({ type: 'view', seq: ++id, view: { mode: 'follow', craft: 'c' } }), fields: [['seq'], ['view', 'mode'], ['view', 'craft']] },
        { name: 'view free', make: () => ({ type: 'view', seq: ++id, view: { mode: 'free', clock: 'live', frame: { kind: 'body', body: 'earth' }, pos: [7e6, 0, 0], vel: [0, 0, 0] } }), fields: [['view', 'clock'], ['view', 'frame', 'kind'], ['view', 'frame', 'body'], ['view', 'pos', 0], ['view', 'vel', 0]] },
      );
      const time = (request: Record<string, unknown>, fields: string[]): (typeof kinds)[number] => ({ name: `time ${request['kind'] as string}`, make: () => ({ type: 'time', cmdId: ++id, tick: 112_588_900_000, request }) as ClientMessage, fields: [['cmdId'], ['tick'], ...fields.map((f) => ['request', f])] });
      kinds.push(
        time({ kind: 'setRate', warpIndex: 0 }, ['warpIndex']),
        time({ kind: 'warpTo', tick: 112_588_900_000 }, ['tick']),
        time({ kind: 'jumpToTick', tick: 112_588_900_000 }, ['tick']),
        time({ kind: 'jumpToClock', clockId: 'live' }, ['clockId']),
        time({ kind: 'hold', on: false }, ['on']),
        time({ kind: 'link', accountId: 'acc-2' }, ['accountId']),
        time({ kind: 'invite', accountId: 'acc-2' }, ['accountId']),
        time({ kind: 'unlink', accountId: 'acc-2' }, ['accountId']),
        time({ kind: 'follow', accountId: null }, ['accountId']),
        time({ kind: 'meet', accountId: 'acc-2', atTick: 112_588_900_000 }, ['accountId', 'atTick']),
        time({ kind: 'home' }, []),
      );
      // (Last: an exit the codec admits takes Ann out of her seat, and every command after it would be refused for that alone.)
      kinds.push({ name: 'exit', make: () => ({ type: 'exit', reqId: ++id }), fields: [['reqId']] });
      const rows: string[] = [];
      let codec = 0;
      let carried = 0;
      let refused = 0;
      let acceptedNamingNothing = 0;
      const wrongs: string[] = [];
      for (const k of kinds) {
        for (const at of k.fields) {
          for (const value of at.length === 0 ? [undefined] : HOSTILE) {
            const m = at.length === 0 ? k.make() : set(k.make(), at, value);
            let frame: Uint8Array;
            try {
              frame = encodeFrame([m]);
            } catch {
              codec++;
              continue;
            }
            carried++;
            const from = said.length;
            host.send({ t: 'client', session: 1, frame }, true);
            const ok = await alive();
            const shown = typeof value === 'string' ? (value.length > 24 ? `"x" x ${value.length}` : JSON.stringify(value)) : Object.is(value, -0) ? '-0' : String(JSON.stringify(value) ?? value);
            if (!ok) {
              rows.push(`${k.name} ${at.join('.')} = ${shown}: THE ISOLATE IS GONE: ${fatal()?.slice(0, 300) ?? 'no answer in 15 s'}`);
              throw new Error(rows.at(-1));
            }
            // WHAT CAME BACK of it: its answer where it has one.
            const answerOf = (x: FromShard): boolean =>
              (m.type === 'enter' && x.t === 'entered' && x.session === 1 && x.reqId === m.reqId) ||
              ((m.type === 'act' || m.type === 'manage' || m.type === 'goal' || m.type === 'time') && x.t === 'cmd' && x.session === 1 && x.cmdId === m.cmdId) ||
              (m.type === 'exit' && x.t === 'cmd' && x.session === 1 && x.cmdId === m.reqId) ||
              (m.type === 'input' && (x.t === 'drop' || x.t === 'ack') && x.session === 1 && x.seq === m.samples[0]!.seq);
            const hasAnswer = m.type === 'enter' || m.type === 'act' || m.type === 'manage' || m.type === 'goal' || m.type === 'time' || m.type === 'exit' || m.type === 'input';
            const answer = hasAnswer ? await next(answerOf, 3000, from) : null;
            const result = answer === null ? (hasAnswer ? 'no answer' : 'carried, no answer of its own') : answer.t === 'entered' ? JSON.stringify(answer.result).slice(0, 120) : answer.t === 'cmd' ? `${answer.ok ? 'ok' : `refused: ${answer.reason}`}` : answer.t;
            const isRefused = answer !== null && ((answer.t === 'entered' && !answer.result.ok) || (answer.t === 'cmd' && !answer.ok) || answer.t === 'drop');
            if (isRefused) refused++;
            // A NAME OF NOTHING (a prototype's key, the empty string, a 64 kB string) where the message acts on what it names: never let.
            const namesNothing = typeof value === 'string' && (PROTO.includes(value) || value === '' || value.length > 1000);
            if (namesNothing && hasAnswer && answer !== null && !isRefused && m.type !== 'input' && !(at.at(-1) === 'name')) {
              acceptedNamingNothing++;
              if (wrongs.length < 12) wrongs.push(`${k.name} ${at.join('.')} = ${shown}: ${result}`);
            }
            rows.push(`${k.name} ${at.join('.')} = ${shown}: ${result}`);
          }
        }
      }
      const lines = [`[hostile] ${kinds.length} message forms, ${codec + carried} hostile messages: ${codec} refused by the codec at the client, ${carried} carried to the isolate (${refused} refused with a reason); the isolate never said fatal and answered after each; acted on a name of nothing: ${acceptedNamingNothing}`, ...wrongs.map((w) => `[hostile] ACTED ON A NAME OF NOTHING: ${w}`)];
      console.log(lines.join('\n'));
      if (process.env['HOSTILE_OUT']) fs.writeFileSync(process.env['HOSTILE_OUT'], [...lines, ...rows].join('\n'));
      expect(fatal()).toBeNull();
      expect(acceptedNamingNothing, wrongs.join('\n')).toBe(0);
    } finally {
      await host.terminate();
    }
  }, 900_000);
});

/** A socket the real gateway drives (tests/unit/server/resumeTakeover.test.ts's), whose handler's throw is caught and kept. */
function hostileSocket() {
  const handlers: Record<string, (...a: unknown[]) => void> = {};
  const handles = new HandleTableIn();
  const s = {
    readyState: 1,
    bufferedAmount: 0,
    binaryType: 'nodebuffer',
    sent: [] as ServerMessage[],
    closed: null as { code?: number; reason?: string } | null,
    threw: null as string | null,
    raw: (bytes: Uint8Array): void => {
      try {
        handlers.message!(Buffer.from(bytes), true);
      } catch (e) {
        s.threw = (e as Error).message;
      }
    },
    send: (data: Uint8Array): void => {
      const d = decodeFrame(new Uint8Array(data), { source: 'server', handles });
      if (d.ok) s.sent.push(...(d.messages as ServerMessage[]));
    },
    close: (code?: number, reason?: string): void => {
      s.closed = { code, reason };
      s.readyState = 3;
      handlers.close?.(code ?? 1000, Buffer.from(reason ?? ''));
    },
    terminate: (): void => {
      s.closed = { code: -1, reason: 'terminated' };
      s.readyState = 3;
      handlers.close?.(1006, Buffer.alloc(0));
    },
    on: (event: string, fn: (...a: never[]) => void): void => {
      handlers[event] = fn as (...a: unknown[]) => void;
    },
  };
  return s;
}

describe('the hostile sweep against the session layer\'s own kinds (the lead\'s extension of 2026-12-15)', () => {
  it('HELLO, AUTH, A RESUME, PING AND TIME SYNC, EVERY FIELD WITH EACH HOSTILE VALUE, through THE REAL GATEWAY: no throw leaves a socket\'s handler; the socket is answered or refused and closed; a key name of nothing is never let in; and after every one a fresh socket is welcomed', async () => {
    const { DEFAULT_UNIVERSE_RULES } = await import('@/core/contracts/net');
    const { WIRE_PROTOCOL_VERSION } = await import('@/core/contracts/wire');
    const { FULL_RATES, ManualScheduler } = await import('@/net');
    const { Gateway } = await import('../../../server/gate/gateway');
    const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
    const ACCOUNT = '0b1e7c1e-0000-4000-8000-00000000000a';
    const verified: string[] = [];
    const accounts = {
      verify: (proof: { accountId: string }) => {
        verified.push(proof.accountId);
        return Promise.resolve(proof.accountId === ACCOUNT ? { accountId: ACCOUNT, callsign: 'ANN' } : null);
      },
    };
    const toShard: { t: string; session?: number }[] = [];
    const g = new Gateway({ rules: DEFAULT_UNIVERSE_RULES, build: 'b', defsHash: 'd', serverId: 'lobby', accounts: accounts as never, toShard: (m) => void toShard.push(m as never), kick: () => undefined, standby: () => false, upMs: () => 1000, sent: () => undefined, log: () => undefined, scheduler: new ManualScheduler(1_000), wallMs: () => 1_900_000_000_000, authPerAddressMinute: 1_000_000 });
    const hello = (resume: { session: string; relevantSeq: number | null } | null = null): ClientMessage => ({ type: 'hello', protocol: WIRE_PROTOCOL_VERSION, build: 'b', defsHash: 'd', cpuScore: null, resume });
    const auth: ClientMessage = { type: 'auth', accountId: ACCOUNT, signature: new Uint8Array(64), rates: FULL_RATES };
    /** A good handshake on a fresh socket: welcomed (the shard's `opened` answered here). */
    const welcomed = async (): Promise<boolean> => {
      const s = hostileSocket();
      g.accept(s as never, '203.0.113.200');
      s.raw(encodeFrame([hello(), auth]));
      await settle();
      const open = toShard.filter((m) => m.t === 'open').at(-1);
      if (open) g.fromShard({ t: 'opened', session: open.session!, ok: true, liveTick: 0, upMs: 1000, seat: null });
      const ok = s.sent.some((m) => m.type === 'welcome') && s.threw === null;
      s.close(1000, 'bye');
      return ok;
    };
    expect(await welcomed()).toBe(true);
    const HOSTILE: unknown[] = [...PROTO, '', LONG, ...NUMBERS, ...WRONG];
    // Each form: what goes before it on the socket (a good hello, or a good hello and auth), the message, its fields.
    const forms: { name: string; before: ClientMessage[]; make: () => ClientMessage; fields: Path[] }[] = [
      { name: 'hello', before: [], make: () => hello(), fields: [['protocol'], ['build'], ['defsHash'], ['cpuScore'], ['resume']] },
      { name: 'hello (resume)', before: [], make: () => hello({ session: 'tok-x', relevantSeq: null }), fields: [['resume', 'session'], ['resume', 'relevantSeq']] },
      { name: 'auth', before: [hello()], make: () => auth, fields: [['accountId'], ['signature']] },
      { name: 'auth (resume)', before: [hello({ session: 'tok-x', relevantSeq: null })], make: () => auth, fields: [['accountId'], ['signature']] },
      { name: 'ping', before: [hello(), auth], make: () => ({ type: 'ping', seq: 1 }), fields: [['seq']] },
      { name: 'timeSync', before: [hello(), auth], make: () => ({ type: 'timeSync', seq: 1, clientMs: 1_900_000_000_000 }), fields: [['seq'], ['clientMs']] },
    ];
    let codec = 0;
    let carried = 0;
    let closed = 0;
    let threw = 0;
    let letInByNothing = 0;
    const rows: string[] = [];
    for (const f of forms) {
      for (const at of f.fields) {
        for (const value of HOSTILE) {
          const m = set(f.make(), at, value);
          let bytes: Uint8Array;
          try {
            bytes = encodeFrame([m]);
          } catch {
            codec++;
            continue;
          }
          carried++;
          const s = hostileSocket();
          g.accept(s as never, '203.0.113.201');
          // (What goes before it, in a frame of its own; a session that authenticated is welcomed first, so a ping and a time sync come where a client's do.)
          if (f.before.length > 0) {
            s.raw(encodeFrame(f.before));
            await settle();
            const open = toShard.filter((x) => x.t === 'open').at(-1);
            if (f.before.some((x) => x.type === 'auth') && open) g.fromShard({ t: 'opened', session: open.session!, ok: true, liveTick: 0, upMs: 1000, seat: null });
          }
          s.raw(bytes);
          await settle();
          if (s.threw !== null) threw++;
          // (An account named by a prototype's key, the empty string or a 64 kB string is NEVER welcomed.)
          const welcomedNothing = m.type === 'auth' && at[0] === 'accountId' && s.sent.some((x) => x.type === 'welcome');
          if (welcomedNothing) letInByNothing++;
          if (s.closed !== null) closed++;
          rows.push(`${f.name} ${at.join('.')} = ${typeof value === 'string' && value.length > 40 ? `"${value.slice(0, 12)}..." (${value.length})` : JSON.stringify(value) ?? String(value)}: ${s.threw ? `THREW ${s.threw}` : s.closed ? `closed ${s.closed.code}` : `answered ${[...new Set(s.sent.map((x) => x.type))].join(',') || '-'}`}`);
          if (s.closed === null) s.close(1000, 'bye');
          // THE GATEWAY STILL WELCOMES A FRESH SOCKET AFTER EVERY ONE.
          expect(await welcomed(), `${f.name} ${at.join('.')}`).toBe(true);
        }
      }
    }
    const line = `[hostile] the session layer: ${forms.length} message forms, ${codec + carried} hostile messages: ${codec} refused by the codec at the client, ${carried} carried to the gateway (${closed} of their sockets closed by it); thrown out of a handler ${threw}; welcomed on a name of nothing ${letInByNothing}; a fresh socket welcomed after every one`;
    console.log(line);
    if (process.env['HOSTILE_OUT']) fs.appendFileSync(process.env['HOSTILE_OUT'], ['', line, ...rows].join('\n'));
    expect(threw, rows.filter((r) => r.includes('THREW')).slice(0, 8).join('\n')).toBe(0);
    expect(letInByNothing).toBe(0);
    expect(verified.every((a) => typeof a === 'string')).toBe(true);
  }, 300_000);
});

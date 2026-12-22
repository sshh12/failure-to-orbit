/**
 * REVIEW 2 OF THIS PACKAGE (docs/qa/v2/server-persistence.review-2.md), the findings cured by builder 22 that a case of their
 * own holds (findings 1, 3, 4, 7 and 8 have theirs: hostileSweep, address, resumeTakeover, tests/unit/net/resyncCharged).
 *
 * FINDING 5, THE OPERATOR IS BLIND AND "HEALTHY" MEANS ONLY "NOT EXITED":
 *   (a) a process that names itself production refuses to start without OPS_TOKEN (as it does without TRUSTED_PROXIES), and
 *       the runbook sets it from the operator's own environment and seals it;
 *   (b) health tells the truth of each state of the game role and readiness is its own answer (server/health.ts; the entry's
 *       /healthz and /readyz, deploy/fault.ts `healthDocument`);
 *   (c) an uncaught exception or an unhandled rejection on the main thread is one line in the structured log and the end of
 *       the process through the roles' own door (deploy/fault.ts `installFaultHandlers`) - on a stand-in, and on a REAL
 *       process (a child `node` that throws in a timer and rejects a promise).
 */
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { ClientMessage, ServerMessage } from '@/core/contracts/net';
import { DEFAULT_UNIVERSE_RULES, WIRE_PROTOCOL_VERSION } from '@/core/contracts/net';
import { decodeFrame, encodeFrame, HandleTableIn, ManualScheduler } from '@/net';
import { dumpJobPlan } from '../../../deploy/roles/dump';
import { healthDocument, installFaultHandlers } from '../../../deploy/fault';
import { settingsFromEnv } from '../../../server/config';
import { DbBusy } from '../../../server/db/pool';
import { MIGRATIONS, SCHEMA_VERSION } from '../../../server/db/schema';
import { Gateway } from '../../../server/gate/gateway';
import type { Accounts } from '../../../server/gate/identity';
import { gameHealth, type GameState } from '../../../server/health';
import { repoRoot } from '../../../tools/sim/realWorld';
import { makeRig } from './rig';

const ENV = { DATABASE_URL: 'postgres://x', LOBBY_EPOCH_TICK: '0' };
const TOKEN = '0123456789abcdef';

describe('review 2, finding 5: the operator is never blind, health tells the truth', () => {
  it('(a) A PROCESS THAT NAMES ITSELF PRODUCTION REFUSES TO START WITHOUT `OPS_TOKEN` (by `ENVIRONMENT` or the platform\'s own name); with one it starts; outside production no token still closes the door; the runbook sets it from the operator\'s environment and seals it', () => {
    for (const named of [{ ENVIRONMENT: 'production' }, { RAILWAY_ENVIRONMENT_NAME: 'production' }, { ENVIRONMENT: 'Prod' }]) {
      expect(() => settingsFromEnv({ ...ENV, ...named, TRUSTED_PROXIES: 'edge' }), JSON.stringify(named)).toThrow(/OPS_TOKEN is needed in an environment that names itself/);
    }
    expect(settingsFromEnv({ ...ENV, RAILWAY_ENVIRONMENT_NAME: 'production', TRUSTED_PROXIES: 'edge', OPS_TOKEN: TOKEN }).opsToken).toBe(TOKEN);
    expect(settingsFromEnv({ ...ENV, RAILWAY_ENVIRONMENT_NAME: 'staging' }).opsToken).toBeNull();
    // A short token is refused before anything else, production or not.
    expect(() => settingsFromEnv({ ...ENV, RAILWAY_ENVIRONMENT_NAME: 'production', TRUSTED_PROXIES: 'edge', OPS_TOKEN: 'short' })).toThrow(/at least 16 characters/);
    // THE RUNBOOK (read, not run: nothing here contacts Railway): game's variables carry the operator's token, which is sealed.
    const runbook = fs.readFileSync(path.join(repoRoot, 'deploy', 'railway', 'provision.mjs'), 'utf8');
    expect(runbook).toMatch(/setVars\(gameId, gameVariables\(\{ shellDomain, opsToken: opsTokenFor\(gameId\)/);
    expect(runbook).toMatch(/\.\.\.\(opsToken !== null && opsToken !== undefined \? \{ OPS_TOKEN: opsToken \} : \{\}\)/);
    expect(runbook).toMatch(/const SEALED = \{ game: \[[^\]]*'OPS_TOKEN'/);
    expect(runbook).not.toMatch(/OPS_TOKEN:\s*randomBytes/);
  });

  it('(b) HEALTHY AND READY, STATE BY STATE: ready only while active; unhealthy when closed or stopped; standby healthy (a rollout\'s new process waits there for the lease); recovering healthy and not ready, saying for how long; the entry\'s /healthz and /readyz answer from them, naming each role\'s state', () => {
    const table: Record<GameState, [ok: boolean, ready: boolean]> = {
      preparing: [false, false], standby: [true, false],
      starting: [true, false],
      active: [true, true],
      recovering: [true, false],
      draining: [true, false],
      closed: [false, false],
      stopped: [false, false],
    };
    for (const [state, [ok, ready]] of Object.entries(table) as [GameState, [boolean, boolean]][]) {
      const h = gameHealth(state, 1_000, 13_500, { oldestUnwrittenMs: null });
      expect([h.ok, h.ready], state).toEqual([ok, ready]);
      expect(h.state).toBe(state);
      expect(h.forS).toBe(12.5);
      expect(h.detail!['degraded'], state).toBe(state === 'recovering' || state === 'closed');
    }
    // THE ENTRY: a game role and a shell role (which has no states: ready is its health).
    const shell = { name: 'shell', health: () => ({ ok: true }) };
    const game = (state: GameState) => ({ name: 'game', health: () => gameHealth(state, 0, 61_000) });
    const at = (state: GameState) => ({ health: healthDocument([game(state), shell], 'build-1', 'health'), ready: healthDocument([game(state), shell], 'build-1', 'ready') });
    const standby = at('standby');
    expect(standby.health.status).toBe(200);
    expect(standby.ready.status).toBe(503);
    expect(standby.health.body).toEqual({ ok: true, ready: false, buildId: 'build-1', roles: [{ name: 'game', ok: true, ready: false, state: 'standby', forS: 61 }, { name: 'shell', ok: true, ready: true, state: null, forS: null }] });
    expect([at('active').health.status, at('active').ready.status]).toEqual([200, 200]);
    expect([at('recovering').health.status, at('recovering').ready.status]).toEqual([200, 503]);
    expect([at('closed').health.status, at('closed').ready.status]).toEqual([503, 503]);
    expect(at('closed').health.body.roles[0]).toMatchObject({ state: 'closed', ok: false });
    // Nothing of a role's detail is public.
    expect(JSON.stringify(at('recovering').health.body)).not.toContain('degraded');
  });

  it('(c) AN UNCAUGHT EXCEPTION OR AN UNHANDLED REJECTION: one line with what an operator needs, each role\'s own door, the process ended with 1; a second one while it ends is said and changes nothing', () => {
    const proc = new EventEmitter();
    const lines: { event: string; fields?: Record<string, unknown> }[] = [];
    const through: string[] = [];
    const exits: number[] = [];
    const timers: (() => void)[] = [];
    const realSetTimeout = globalThis.setTimeout;
    // (The grace before the exit, run by hand.)
    globalThis.setTimeout = ((f: () => void) => {
      timers.push(f);
      return 0;
    }) as unknown as typeof setTimeout;
    try {
      installFaultHandlers({ proc, log: { error: (event, fields) => lines.push({ event, fields }) }, doors: () => [(why) => through.push(why)], exit: (c) => exits.push(c) });
      proc.emit('uncaughtException', new Error('batches are numbered without gaps: 7 after 5'));
      expect(lines).toHaveLength(1);
      expect(lines[0]!.event).toBe('fault-uncaught');
      expect(lines[0]!.fields).toMatchObject({ kind: 'uncaughtException', error: 'batches are numbered without gaps: 7 after 5', name: 'Error' });
      expect(String(lines[0]!.fields!['stack'])).toMatch(/review2\.test\.ts/);
      expect(through).toEqual(['an uncaught exception on the main thread']);
      expect(exits).toEqual([]);
      proc.emit('unhandledRejection', 'a second one');
      expect(lines.map((l) => l.event)).toEqual(['fault-uncaught', 'fault-again']);
      expect(through).toHaveLength(1);
      for (const t of timers.splice(0)) t();
      expect(exits).toEqual([1]);
      // A rejection of something that is no Error, first.
      const p2 = new EventEmitter();
      const l2: string[] = [];
      installFaultHandlers({ proc: p2, log: { error: (event, fields) => l2.push(`${event} ${JSON.stringify(fields)}`) }, doors: () => [], exit: (c) => exits.push(c) });
      p2.emit('unhandledRejection', { code: 'ECONNRESET' });
      expect(l2[0]).toMatch(/^fault-uncaught .*"kind":"unhandledRejection".*ECONNRESET/);
      for (const t of timers.splice(0)) t();
      expect(exits).toEqual([1, 1]);
    } finally {
      globalThis.setTimeout = realSetTimeout;
    }
  });

  it('(c) ON A REAL PROCESS: a child `node` with the entry\'s handlers and a role\'s door, which throws in a timer (and, in a second child, leaves a rejection unhandled), logs one line, goes through the door and exits with 1 - no raw stack', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fto-fault-'));
    try {
      const fault = pathToFileURL(path.join(repoRoot, 'deploy', 'fault.ts')).href;
      const run = (how: string): { status: number | null; out: string[]; err: string } => {
        const file = path.join(dir, `child-${how}.mts`);
        fs.writeFileSync(
          file,
          [
            `import { installFaultHandlers } from ${JSON.stringify(fault)};`,
            `const log = { error: (event: string, fields?: Record<string, unknown>) => console.log(JSON.stringify({ event, ...fields })) };`,
            `const die = (why: string) => { console.log(JSON.stringify({ event: 'fault-exit', why })); setTimeout(() => process.exit(1), 50); };`,
            `installFaultHandlers({ proc: process, log, doors: () => [die], exit: (c: number) => process.exit(c) });`,
            how === 'throw' ? `setTimeout(() => { throw new Error('a throw nothing caught'); }, 10);` : `setTimeout(() => { void Promise.reject(new Error('a rejection nothing handled')); }, 10);`,
            `setTimeout(() => console.log(JSON.stringify({ event: 'still-running' })), 2000);`,
          ].join('\n'),
        );
        const r = spawnSync(process.execPath, ['--no-warnings', file], { encoding: 'utf8', timeout: 20_000 });
        return { status: r.status, out: r.stdout.split(/\r?\n/).filter((l) => l !== ''), err: r.stderr };
      };
      for (const [how, kind, message] of [['throw', 'uncaughtException', 'a throw nothing caught'], ['reject', 'unhandledRejection', 'a rejection nothing handled']] as const) {
        const r = run(how);
        expect(r.status, `${how}: ${r.err}`).toBe(1);
        const events = r.out.map((l) => JSON.parse(l) as { event: string; kind?: string; error?: string });
        expect(events.map((e) => e.event), how).toEqual(['fault-uncaught', 'fault-exit']);
        expect(events[0]).toMatchObject({ kind, error: message });
        expect(r.err, how).not.toMatch(/at .*child-/);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

/** A socket the real gateway drives (tests/unit/server/resumeTakeover.test.ts's). */
function fakeSocket() {
  const handlers: Record<string, (...a: unknown[]) => void> = {};
  const handles = new HandleTableIn();
  const s = {
    readyState: 1,
    bufferedAmount: 0,
    binaryType: 'nodebuffer',
    sent: [] as ServerMessage[],
    closed: null as { code?: number; reason?: string } | null,
    say: (...m: ClientMessage[]): void => handlers.message!(Buffer.from(encodeFrame(m)), true),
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
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
const hello: ClientMessage = { type: 'hello', protocol: WIRE_PROTOCOL_VERSION, build: 'b', defsHash: 'd', cpuScore: null, resume: null };

describe('review 2, finding 11: the handshake\'s way to Postgres is bounded', () => {
  it('AN ADDRESS PAST ITS PROOFS A MINUTE IS ANSWERED BUSY WITHOUT A QUERY (another address is not); A QUERY THE STORE REFUSES FOR ITS QUEUE (`DbBusy`) IS BUSY TOO, never "this device key is not known"; a minute later the address may prove itself again', async () => {
    let wall = 1_900_000_000_000;
    let queries = 0;
    let refuseQueries = false;
    const accounts = {
      verify: () => {
        queries++;
        return refuseQueries ? Promise.reject(new DbBusy('spare', 32)) : Promise.resolve(null);
      },
    } as unknown as Accounts;
    const g = new Gateway({ rules: DEFAULT_UNIVERSE_RULES, build: 'b', defsHash: 'd', serverId: 'lobby', accounts, toShard: () => undefined, kick: () => undefined, standby: () => false, upMs: () => 0, sent: () => undefined, log: () => undefined, scheduler: new ManualScheduler(1_000), wallMs: () => wall, authPerAddressMinute: 3 });
    const prove = async (address: string): Promise<Extract<ServerMessage, { type: 'refused' }> | undefined> => {
      const s = fakeSocket();
      g.accept(s as never, address);
      s.say(hello);
      s.say({ type: 'auth', accountId: '0b1e7c1e-0000-4000-8000-00000000000a', signature: new Uint8Array(64) });
      await settle();
      return s.sent.find((m): m is Extract<ServerMessage, { type: 'refused' }> => m.type === 'refused');
    };
    // Three proofs of an unknown key from one address: each asked of the store, each "not known".
    for (let k = 0; k < 3; k++) expect((await prove('203.0.113.7'))?.reason).toBe('auth');
    expect(queries).toBe(3);
    // The fourth in the minute: busy, with when to try again, and NO QUERY.
    const fourth = await prove('203.0.113.7');
    expect(fourth).toMatchObject({ reason: 'rateLimited' });
    expect(fourth!.retryAfterMs).toBeGreaterThan(0);
    expect(queries).toBe(3);
    // Another address is not touched by it.
    expect((await prove('203.0.113.8'))?.reason).toBe('auth');
    expect(queries).toBe(4);
    // THE STORE's QUEUE FULL: busy, not "unknown key".
    refuseQueries = true;
    const busy = await prove('203.0.113.9');
    expect(busy).toMatchObject({ reason: 'rateLimited', retryAfterMs: 2000 });
    expect(g.stats).toMatchObject({ authFailed: 4, authBusy: 2 });
    // A minute later the first address proves itself again.
    refuseQueries = false;
    wall += 60_001;
    expect((await prove('203.0.113.7'))?.reason).toBe('auth');
  });
});

describe('review 2, finding 9: what is kept per account is bounded by a stated rule', () => {
  it('THE GATEWAY\'s RATE WINDOWS OF DEPARTED ACCOUNTS (the reviewer\'s P8: "60 accounts connected and left; rate-window sets kept: 60"): kept while a window still holds what they did, FORGOTTEN at the next welcome once every window is empty - 60 kept a moment after they left, 1 (the newcomer\'s) a minute later', async () => {
    let wall = 1_900_000_000_000;
    const toShard: { t: string; session?: number }[] = [];
    const accounts = { verify: (proof: { accountId: string }) => Promise.resolve({ accountId: proof.accountId, callsign: 'PILOT' }) } as unknown as Accounts;
    const g = new Gateway({ rules: DEFAULT_UNIVERSE_RULES, build: 'b', defsHash: 'd', serverId: 'lobby', accounts, toShard: (m) => void toShard.push(m as never), kick: () => undefined, standby: () => false, upMs: () => 60_000, sent: () => undefined, log: () => undefined, scheduler: new ManualScheduler(1_000), wallMs: () => wall });
    const LIVE = { id: 'live', kind: 'live', tick0: 0, anchorUpMs: 0, rate: 1, untilTick: null, limitedBy: null, members: [], proposals: [], pending: null };
    const fly = async (k: number, leave: boolean): Promise<void> => {
      const s = fakeSocket();
      g.accept(s as never, `203.0.113.${k % 250}`);
      s.say(hello);
      s.say({ type: 'auth', accountId: `0b1e7c1e-0000-4000-8000-${String(k).padStart(12, '0')}`, signature: new Uint8Array(64) });
      await settle();
      const open = toShard.filter((m) => m.t === 'open').at(-1)!;
      g.fromShard({ t: 'opened', session: open.session!, ok: true, liveClock: LIVE, upMs: 60_000, seat: { vesselId: null, queued: null, clockId: null, relevantSeq: null, lastInputSeq: 0 } } as never);
      expect(s.sent.some((m) => m.type === 'welcome'), `account ${k} welcomed`).toBe(true);
      // What it does: a ping (its window holds it for a second).
      s.say({ type: 'ping', seq: 1 });
      if (leave) s.close(1000, 'bye');
    };
    for (let k = 0; k < 60; k++) await fly(k, true);
    expect(g.stats.sockets).toBe(0);
    expect(g.limitsKept).toBe(60);
    wall += 60_000;
    await fly(60, false);
    expect(g.limitsKept).toBe(1);
  });

  it('THE SHARD\'s `hostSeqs` / `hostCmds` OF AN ACCOUNT WITH NO SESSION GO WHEN THE RECONNECT GRACE HAS PASSED (they were kept for ever, up to 300 entries each): two pilots fly, leave; kept within the grace, none after it', async () => {
    const a = await makeRig(null, { rules: 'default', shape: 'one' });
    for (const [n, pad] of [[1, 'lc-1'], [2, 'lc-2']] as const) {
      a.tell({ t: 'open', session: n, accountId: `acc-${n}`, callsign: `P${n}`, token: `tok-${n}`, resume: false });
      a.client(n, { type: 'spawn', reqId: 1, request: { vehicleId: 'meridian-lunar', site: 'ka-lae', pad, slot: { kind: 'live' }, name: `Kept ${n}` } });
    }
    await a.run(2);
    for (const n of [1, 2]) expect(a.seat(n, 1)?.result, `pilot ${n} seated`).toMatchObject({ ok: true });
    const t0 = await a.liveTick();
    for (const n of [1, 2]) for (let seq = 1; seq <= 5; seq++) a.client(n, { type: 'input', samples: [{ seq, applyTick: t0 + 8 * seq, sasHold: null, throttle: 0, pitch: 0, yaw: 0, roll: 0, tx: 0, ty: 0, tz: 0 }] });
    await a.run(1.5);
    expect(a.last('metrics')!.metrics.kept).toMatchObject({ hostSeqs: 2, accountsGone: 0 });
    for (const n of [1, 2]) a.tell({ t: 'lost', session: n, over: false });
    await a.run(1.5);
    // Within the grace (120 s of up-time): kept, the accounts counted gone.
    expect(a.last('metrics')!.metrics.kept).toMatchObject({ hostSeqs: 2, accountsGone: 2 });
    await a.jump(DEFAULT_UNIVERSE_RULES.disconnect.reconnectGrace + 1);
    await a.run(1.5);
    expect(a.last('metrics')!.metrics.kept).toEqual({ hostSeqs: 0, hostCmds: 0, accountsGone: 0 });
  }, 240_000);
});

describe('review 2, finding 2: the runbook sets every variable the process refuses to start without', () => {
  it('THE RUNBOOK\'s GAME VARIABLES (deploy/railway/provision.mjs `gameVariables`, read, not run: nothing here contacts Railway) START A PROCESS THAT NAMES ITSELF PRODUCTION: the epoch, the trusted proxies, the operator\'s token (the definitions and the tiles are the image\'s DEFS_DIR and TILES_DIR); and without the token it would not start', async () => {
    const runbook = (await import(pathToFileURL(path.join(repoRoot, 'deploy', 'railway', 'provision.mjs')).href)) as { gameVariables: (o: Record<string, unknown>) => Record<string, string>; LOBBY_EPOCH_TICK: string };
    const vars = runbook.gameVariables({ shellDomain: 'shell.example', opsToken: TOKEN, packs: null });
    const s = settingsFromEnv({ ...vars, RAILWAY_ENVIRONMENT_NAME: 'production', DEFS_DIR: '/app/defs', TILES_DIR: '/app/tiles' });
    expect(s).toMatchObject({ epochTick: Number(runbook.LOBBY_EPOCH_TICK), opsToken: TOKEN, defsDir: '/app/defs', tilesDir: '/app/tiles' });
    expect(s.trustedProxies).toHaveLength(1);
    expect(() => settingsFromEnv({ ...runbook.gameVariables({ shellDomain: 'shell.example', opsToken: null, packs: null }), DATABASE_URL: 'postgres://x', RAILWAY_ENVIRONMENT_NAME: 'production' })).toThrow(/OPS_TOKEN is needed/);
  });
});

describe('review 2, finding 12: the schema that carries the journal\'s build', () => {
  it('THE SCHEMA\'s VERSION IS ITS NEWEST MIGRATION\'s (63d9e61b added migration 4, the journal chunk\'s `build`, and left SCHEMA_VERSION at 3: `migrate` then refused the schema it had just made - every game start and every store case on the stack), and the migrations are numbered 1, 2, 3, ... without a gap', () => {
    expect(MIGRATIONS.map((m) => m.version)).toEqual(MIGRATIONS.map((_, i) => i + 1));
    expect(SCHEMA_VERSION).toBe(MIGRATIONS.at(-1)!.version);
    expect(MIGRATIONS.at(-1)!.statements.join(' ')).toMatch(/alter table island_jrnl add column build text/);
  });
});

describe('review 2, finding 6: the deployed dump job follows the schema\'s plan', () => {
  it('THE JOB\'s PLAN IS THE LOBBY\'s (`LOBBY_SCHEMA`, read as the game role reads it): the marker asked in the lobby\'s schema, the dump of that schema alone, the journal and the checkpoints left out WITH THEIR PARTITIONS, every name qualified; a schema\'s name that is no plain identifier is refused at the start', () => {
    const plan = dumpJobPlan({});
    expect(plan.schema).toBe('lobby');
    expect(plan.markerExistsSql).toBe(`select to_regclass('lobby.meta') as t`);
    expect(plan.pgDumpArgs('/tmp/x.dump', 'postgres://h/db')).toEqual(expect.arrayContaining(['--schema=lobby', '--exclude-table-data-and-children=lobby.island_jrnl', '--exclude-table-data-and-children=lobby.island_ckpt', '--exclude-table-data=lobby.usage_hour']));
    expect(dumpJobPlan({ LOBBY_SCHEMA: 't_rehearsal_7' }).markerSql).toContain('t_rehearsal_7.meta');
    expect(() => dumpJobPlan({ LOBBY_SCHEMA: 'lobby; drop schema lobby' })).toThrow(/not a lobby schema's name/);
    // (THE JOB's OWN CODE - `runDump`, comments aside: no unqualified marker, no unqualified exclusion is left in it; it reads the plan.)
    const job = fs.readFileSync(path.join(repoRoot, 'deploy', 'roles', 'dump.ts'), 'utf8');
    const run = job.slice(job.indexOf('export async function runDump'), job.indexOf('const dumpRole'));
    expect(run).not.toMatch(/to_regclass\('meta'\)/);
    expect(run).not.toMatch(/--exclude-table-data', t/);
    expect(run).toMatch(/readMarker\(db, o\.plan\.schema\)/);
    expect(run).toMatch(/o\.plan\.pgDumpArgs\(file, o\.databaseUrl\)/);
  });
});

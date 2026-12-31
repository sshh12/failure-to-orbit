/**
 * What a suite of tests/net/server reads of the local stack it runs inside: the
 * launcher's state file (`STACK_STATE`), the endpoint document (`STACK_ENDPOINTS`) and the launcher's control
 * port (stop a role by the drain message, exit it without draining, start it again: the host stack's stand-in
 * for SIGTERM, SIGKILL and a restart policy; deploy/local/launcher.ts).
 *
 * Nothing here is handed a gateway address: a client finds the roles through the endpoint document.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createServer, type AddressInfo } from 'node:net';
import pg from 'pg';
import type { VesselRow } from '@/core/contracts/universe';
import { Db } from '../../../server/db/pool';
import { Lease } from '../../../server/db/lease';
import { openSchema, startCheck } from '../../../server/db/schema';
import { docFromText } from '../../../server/doc';
import { repoRoot } from '../../../tools/sim/realWorld';

export interface StackState {
  name: string;
  options: { profile: string; rules: string };
  processes: { name: string; pid: number; port: number | null; roles: string }[];
  postgres: { url: string; port: number; postmasterPid?: number | null };
  control?: { url: string; token: string };
  dataDir: string;
}

export interface EndpointDocument {
  v: number;
  build: string | null;
  gate: string[];
  api: string[];
  pub: string[];
}

const HOW = 'run it inside the local stack: STACK_NAME=fto-server-persistence NET=1 npm run stack -- -- npx vitest run tests/net/server';

export function stackState(): StackState {
  const file = process.env.STACK_STATE;
  if (!file) throw new Error(`STACK_STATE is not set: ${HOW}`);
  return JSON.parse(fs.readFileSync(file, 'utf8')) as StackState;
}

/**
 * THE COMMIT THE STACK'S SERVER PROCESSES RUN (deploy/local/headSnapshot.ts). An acceptance suite calls this
 * first and REFUSES a stack that runs the working tree (the escape `STACK_SERVE=worktree`): what it measured
 * would be some builder's uncommitted minute, not a commit anybody can name.
 */
export function servedCommit(): string {
  const served = process.env.STACK_SERVED;
  const commit = process.env.STACK_COMMIT;
  if (served !== 'head' || !commit) throw new Error(`this suite runs only against server processes built from a commit: the stack states STACK_SERVED=${served ?? '(unset)'}${served === 'worktree' ? ' (the escape STACK_SERVE=worktree: unset it)' : ''}; ${HOW}`);
  return commit;
}

export function endpoints(): EndpointDocument {
  const file = process.env.STACK_ENDPOINTS;
  if (!file) throw new Error(`STACK_ENDPOINTS is not set: ${HOW}`);
  return JSON.parse(fs.readFileSync(file, 'utf8')) as EndpointDocument;
}

/** A call on the launcher's control port: `stop`, `kill`, `start` a process of the stack by name, or `status`. */
export async function control(action: 'stop' | 'kill' | 'start' | 'status', name = ''): Promise<{ ok: boolean; [k: string]: unknown }> {
  const c = stackState().control;
  if (!c) throw new Error('the stack has no control port (the launcher of this build writes it into its state file)');
  const res = await fetch(`${c.url}/${action}${name ? `?name=${encodeURIComponent(name)}` : ''}`, { method: 'POST', headers: { 'x-stack-token': c.token } });
  const body = (await res.json()) as { ok: boolean };
  if (!res.ok) throw new Error(`stack control ${action} ${name}: ${res.status} ${JSON.stringify(body)}`);
  return body;
}

/** The stack's database restarted under the live roles (the control port's `pg-restart`): `pg_ctl stop -m <mode>`, `downMs` down, `pg_ctl start`; resolves when it accepts connections again, with what each part took. */
export async function pgRestart(mode: 'fast' | 'immediate', downMs: number): Promise<{ ok: boolean; mode: string; stopMs: number; downMs: number; startMs: number; ms: number }> {
  const c = stackState().control;
  if (!c) throw new Error('the stack has no control port (the launcher of this build writes it into its state file)');
  const res = await fetch(`${c.url}/pg-restart?mode=${mode}&downMs=${downMs}`, { method: 'POST', headers: { 'x-stack-token': c.token } });
  const body = (await res.json()) as { ok: boolean; mode: string; stopMs: number; downMs: number; startMs: number; ms: number };
  if (!res.ok) throw new Error(`stack control pg-restart: ${res.status} ${JSON.stringify(body)}`);
  return body;
}

export interface ProcessLine {
  name: string;
  pid: number;
  running: boolean;
  exitCode: number | null;
}

/**
 * A DEPLOY (the control port's `rollout`): the next game process is started beside the one that serves, which is told to go with
 * `drainS` to do it in; `vesselCodec`: the next flies that version of the vessel's format, absent the stack's own. The endpoint
 * document names the next from then on; the one before is `game-before` in `status`, for as long as it stays.
 */
export async function rollout(drainS: number, vesselCodec?: number): Promise<void> {
  const c = stackState().control!;
  const res = await fetch(`${c.url}/rollout?name=game&drainS=${drainS}${vesselCodec === undefined ? '' : `&vesselCodec=${vesselCodec}`}`, { method: 'POST', headers: { 'x-stack-token': c.token } });
  if (!res.ok) throw new Error(`stack control rollout: ${res.status} ${await res.text()}`);
}

/** Whether the process that a rollout replaces still runs. */
export async function stillThere(): Promise<boolean> {
  return ((await control('status')).processes as ProcessLine[]).some((p) => p.name === 'game-before' && p.running);
}

let counter = 0;

/**
 * A lobby schema of its own in the stack's database, with the lease held: what a directory has before it
 * reads or writes. `dispose` drops the schema and closes the connections.
 */
export async function scratchLobby(tag: string): Promise<{ db: Db; lease: Lease; schema: string; url: string; dispose: () => Promise<void> }> {
  const url = stackState().postgres.url;
  const schema = `t_${tag}_${process.pid}_${Date.now().toString(36)}_${counter++}`.toLowerCase();
  const db = new Db({ url, schema, appName: `test-${tag}` });
  const lease = new Lease({ db, name: 'directory', holder: `test-${tag}`, onLost: () => undefined });
  await db.use('lease', async (c) => {
    await startCheck(c);
  });
  if (!(await lease.tryLock())) throw new Error(`scratch lobby ${schema}: the advisory lock of a new schema is held`);
  await db.use('lease', async (c) => {
    await openSchema(c, schema);
  });
  const got = await lease.takeToken();
  if (!got.held) throw new Error(`scratch lobby ${schema}: the token was not taken`);
  return {
    db,
    lease,
    schema,
    url,
    dispose: async () => {
      await db.close();
      const c = new pg.Client({ connectionString: url });
      await c.connect();
      try {
        await c.query(`drop schema if exists ${schema} cascade`);
      } finally {
        await c.end();
      }
    },
  };
}

export interface GameProcess {
  url: string;
  /** What its operator's door and its stop message ask for. */
  token: string;
  status(path: '/healthz' | '/readyz'): Promise<number>;
  ops(): Promise<string>;
  log(): string;
  exit(): number | null;
  /** Ended as a deploy ends it: it writes what it holds and exits by itself. */
  drain(): Promise<void>;
  /** Ended without a word. */
  end(): Promise<void>;
}

/** A game process of this tree on a lobby of the stack's database, beside the stack's own: for what is asked of one process and its database. */
export async function gameProcess(schema: string, env: Record<string, string> = {}): Promise<GameProcess> {
  const probe = createServer().listen(0, '127.0.0.1');
  await new Promise((r) => probe.once('listening', r));
  const { port } = probe.address() as AddressInfo;
  await new Promise((r) => probe.close(r));
  const token = 'a-token-of-the-test-0123';
  const child = spawn(process.execPath, ['--import', 'tsx', 'deploy/main.ts'], {
    cwd: repoRoot,
    env: { ...process.env, ROLES: 'game', PORT: String(port), HOST: '127.0.0.1', DATABASE_URL: stackState().postgres.url, LOBBY_SCHEMA: schema, LOBBY_EPOCH_TICK: '112588900000', TILES_DIR: 'data/tiles', OPS_TOKEN: token, STACK_CONTROL_TOKEN: token, ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const ended = new Promise((r) => child.once('exit', r));
  let log = '';
  for (const s of [child.stdout, child.stderr]) s.on('data', (d: Buffer) => (log += d.toString()));
  const url = `http://127.0.0.1:${port}`;
  return {
    url,
    token,
    status: (path) => fetch(`${url}${path}`).then((r) => r.status, () => 0),
    ops: async () => (await fetch(`${url}/ops`, { headers: { 'x-ops-token': token } })).text(),
    log: () => log,
    exit: () => child.exitCode,
    drain: async () => {
      await fetch(`${url}/_ctl/stop`, { method: 'POST', headers: { 'x-stack-token': token } });
      await ended;
    },
    end: async () => {
      child.kill();
      await ended;
    },
  };
}

export interface StoredRows {
  vessels: { id: string; pad: string | null; island_id: string | null }[];
  crafts: { id: string; vessel_id: string; owner_account: string | null }[];
}

/** The vessels a lobby holds and their craft, as their rows say. */
export async function storedRows(c: pg.Client, schema = 'lobby'): Promise<StoredRows> {
  const rows = (await c.query<{ doc: string }>(`select doc from ${schema}.vessel`)).rows.map((r) => docFromText(r.doc) as unknown as VesselRow);
  return {
    vessels: rows.map((r) => ({ id: r.vesselId, pad: r.pad ?? null, island_id: r.holder.kind === 'island' ? r.holder.islandId : null })),
    crafts: rows.flatMap((r) => r.crafts.map((x) => ({ id: x.craftId, vessel_id: r.vesselId, owner_account: x.ownerId }))),
  };
}

export const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Wait until `test` answers true (polled every `everyMs`); throws with `what` after `timeoutMs`. */
export async function until(what: string, test: () => boolean | Promise<boolean>, timeoutMs: number, everyMs = 50): Promise<number> {
  const t0 = performance.now();
  for (;;) {
    if (await test()) return performance.now() - t0;
    if (performance.now() - t0 > timeoutMs) throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
    await sleep(everyMs);
  }
}

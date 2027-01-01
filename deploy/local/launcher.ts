/**
 * The local stack: the whole game on this machine with no cloud resource, from one command, inside a `stack` slot of
 * the heavy gate.
 *
 *   npm run stack -- [options] -- <command>   bring the stack up, run <command> with STACK_URL, STACK_ENDPOINTS
 *                                             and STACK_STATE set, bring the stack down when it exits (whatever
 *                                             its exit code, and on a signal); exit with its code
 *   npm run stack -- [options]                the same without a command: in the foreground until interrupted
 *   npm run stack -- status [name]            what runs, with resident memory (no slot needed)
 *   npm run stack -- down [name | --all]      clean up after a launcher that died: no process, no open port
 *
 * Options:
 *   --page=dev|build                the page: the Vite dev server (default; it also serves the plain-file
 *                                   tiles) or the shell role serving the production build OF THE COMMIT THE
 *                                   SERVER PROCESSES RUN (the working tree's with STACK_SERVE=worktree)
 *   --profile=acceptance|load       load: refuses to start with less than 16 GB of physical memory free
 *   --rules=<name>                  the rule set the server roles load (passed as RULES)
 *   --fresh                         a new database (the data directory is deleted first)
 *   --mirror=slices|ranges          the mirror mode the stack's pack list announces (default slices of the
 *                                   measured size, MEASURED_SLICE_BYTES)
 *   STACK_NAME                      state under data/stack/<name> (default `default`); `status` and `down` without
 *                                   a name take it too
 *   STACK_BOOT_PACK=<pack id>       MEASURING ONLY: the shell serves that CANDIDATE boot pack of data/packs/boot
 *                                   instead of the deploy manifest's, and the stack says so in its first log
 *                                   line, its endpoint document, its state and its status (./bootPackChoice.ts).
 *                                   Unset, nothing differs
 *
 * What it starts: a real PostgreSQL 18 from embedded-postgres in data/stack/<name>/pg, created
 * with production's cluster settings (UTF8, the built-in C.UTF-8 locale) and refused if a data directory
 * was created otherwise; the bucket and mirror stand-in over data/packs (deploy/local/bucketStandIn.ts); the
 * role processes (`game` and `shell`: the server bundle, as in the image); the page; the endpoint document
 * data/stack/<name>/endpoints.json, the only way a client learns an address.
 *
 * SEVERAL STACKS stand side by side under different names, in one checkout or in several: as many as the gate has slots
 * for (`HEAVY_CAP_STACK`, 1 by default; the launcher refuses to run outside a slot). Everything a stack writes is under
 * its name, where its launcher holds an exclusive lock (data/stack/<name>/.launcher.lock). Its ports go by its slot
 * (`./ports.ts`): a stack that is alone has 47200 to 47220. Nobody but the launcher knows a port: a command inside the
 * stack reads STACK_URL, STACK_ENDPOINTS and STACK_STATE.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { clusterFacts, productionLocale, type ClusterFacts } from '../roles/cluster';
import { MEASURED_SLICE_BYTES } from '../packs/packList';
import { BOOT_PACK_SWITCH, chooseBootPack, roleBaseEnv, type BootPackChoice } from './bootPackChoice';
import { placeObjects, startBucketStandIn, type StandIn } from './bucketStandIn';
import { removeExport, serve, serveHeader, serveMode, SERVE_SWITCH } from './headSnapshot';
import { portOpen, portsOfSlot, type StackPorts } from './ports';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const STACK_ROOT = path.join(REPO, 'data', 'stack');
export const CLUSTER_FLAGS = ['--encoding=UTF8', '--locale-provider=builtin', '--builtin-locale=C.UTF-8'];
export { PRODUCTION_PG_SETTINGS as PRODUCTION_SETTINGS } from '../roles/pgsettings';
import { PRODUCTION_PG_SETTINGS as PRODUCTION_SETTINGS } from '../roles/pgsettings';
const PG_USER = 'postgres';
const PG_PASSWORD = 'stack-local';
const PG_DB = 'fto';
const STAND_IN = { bucket: 'packs', accessKeyId: 'stack-local', secretAccessKey: 'stack-local-secret' };
/** The epoch of a local lobby: a tick on the grid in 2029 (the universe suites' epoch). `STACK_EPOCH_TICK` states another. */
const LOCAL_EPOCH_TICK = '112588900000';
const SLICE_BYTES = MEASURED_SLICE_BYTES;

interface Options {
  page: 'dev' | 'build';
  profile: 'acceptance' | 'load';
  rules: string;
  fresh: boolean;
  mirror: 'slices' | 'ranges';
}

export interface ProcSpec {
  name: string;
  roles: string;
  port: number;
  db: boolean;
  /** Holds the packs credential: signs the pack list (api) or carries the mirror and the boot pack (shell, packs). */
  packs: boolean;
  /** Its program, where a rollout has put another in the place of the stack's. */
  bundle?: string;
}

export interface StackState {
  name: string;
  running: boolean;
  launcherPid: number;
  startedAt: string;
  options: Options;
  dataDir: string;
  ports: StackPorts;
  urls: { page: string; shell: string; packList: string; bucket: string; mirror: string };
  endpointsFile: string;
  processes: { name: string; pid: number; port: number | null; roles: string }[];
  postgres: { dir: string; port: number; url: string; initMs: number | null; readyMs: number; facts: ClusterFacts | null; postmasterPid: number | null };
  /** `candidate` (words) only when STACK_BOOT_PACK named the pack: it is then NOT the deploy manifest's (./bootPackChoice.ts). */
  bootPack: BootPackChoice | null;
  serverBundle: string;
  /** What the server processes run (`./headSnapshot.ts`): the latest commit's bundle and definitions, or the working tree with the escape. */
  served?: { mode: 'head' | 'worktree'; commit: string; subject: string; notServed: string[] };
  timings: Record<string, number>;
  /** The launcher's control port and its token (a suite stops, kills and starts a process of the stack through it). */
  control?: { url: string; token: string };
}

/** The role processes of the stack, as the hosting has them: the game process and the static front end. */
const stackProcesses = (ports: StackPorts): readonly ProcSpec[] => [
  { name: 'game', roles: 'game', port: ports.game, db: true, packs: true },
  { name: 'shell', roles: 'shell', port: ports.shell, db: false, packs: true },
];

// ------------------------------------------------------------------------------------------------ helpers

const now = (): string => new Date().toISOString().slice(11, 23);
const say = (line: string): void => {
  process.stderr.write(`stack ${now()} ${line}\n`);
};

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function killTree(pid: number): void {
  if (!alive(pid)) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
  else {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      /* gone */
    }
  }
}

async function waitFor(what: string, test: () => Promise<boolean>, timeoutMs: number): Promise<number> {
  const t0 = performance.now();
  while (performance.now() - t0 < timeoutMs) {
    if (await test().catch(() => false)) return performance.now() - t0;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(`${what}: not ready after ${(timeoutMs / 1000).toFixed(0)} s`);
}

const httpOk = (url: string): Promise<boolean> =>
  fetch(url, { signal: AbortSignal.timeout(2000) }).then(
    (r) => {
      void r.body?.cancel();
      return r.ok;
    },
    () => false,
  );

function parseArgs(argv: string[]): { opts: Options; command: string[] } {
  const sep = argv.indexOf('--');
  const own = sep >= 0 ? argv.slice(0, sep) : argv;
  const command = sep >= 0 ? argv.slice(sep + 1) : [];
  const opts: Options = { page: 'dev', profile: 'acceptance', rules: 'local', fresh: false, mirror: 'slices' };
  for (const a of own) {
    const m = /^--([a-z]+)(?:=(.*))?$/.exec(a);
    if (!m) throw new Error(`unknown argument ${a}`);
    const [, k, v] = m;
    const one = <T extends string>(allowed: readonly T[]): T => {
      if (!allowed.includes(v as T)) throw new Error(`--${k} must be one of ${allowed.join(', ')}`);
      return v as T;
    };
    if (k === 'page') opts.page = one(['dev', 'build'] as const);
    else if (k === 'profile') opts.profile = one(['acceptance', 'load'] as const);
    else if (k === 'rules') opts.rules = v ?? 'local';
    else if (k === 'fresh') opts.fresh = true;
    else if (k === 'mirror') opts.mirror = one(['slices', 'ranges'] as const);
    else throw new Error(`unknown option --${k}`);
  }
  return { opts, command };
}

/** The name of this stack: a directory under data/stack. The client builds of all of them have one of their own there. */
function stackName(name = process.env.STACK_NAME || 'default'): string {
  if (!/^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(name) || name === 'client') throw new Error(`STACK_NAME "${name}" may hold letters, digits, dot, dash and underscore, does not begin with a dot, and is not "client"`);
  return name;
}

const quoteArg = (a: string): string => (/^[A-Za-z0-9_\-./:=@,+\\*]+$/.test(a) ? a : `"${a.replace(/"/g, '\\"')}"`);

// --------------------------------------------------------------------------------------------- the lock

interface LockInfo {
  pid: number;
  name: string;
  since: string;
}

const lockFile = (name: string): string => path.join(STACK_ROOT, name, '.launcher.lock');

function readLock(name: string): LockInfo | null {
  try {
    return JSON.parse(fs.readFileSync(lockFile(name), 'utf8')) as LockInfo;
  } catch {
    return null;
  }
}

/** The launcher's exclusive lock on its stack's name; a lock whose holder is dead is taken over. */
function takeLock(name: string): void {
  const lock = lockFile(name);
  fs.mkdirSync(path.dirname(lock), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = fs.openSync(lock, 'wx');
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, name, since: new Date().toISOString() } satisfies LockInfo));
      fs.closeSync(fd);
      return;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
      const h = readLock(name);
      if (h && alive(h.pid)) throw new Error(`the stack ${name} is up (launcher pid ${h.pid}, since ${h.since}): give this one another STACK_NAME`);
      say(`the lock of a dead launcher (${h ? `pid ${h.pid}` : 'unreadable'}) is taken over`);
      fs.rmSync(lock, { force: true });
    }
  }
  throw new Error('could not take the launcher lock');
}

function releaseLock(name: string): void {
  if (readLock(name)?.pid === process.pid) fs.rmSync(lockFile(name), { force: true });
}

// ------------------------------------------------------------------------------------------- postgres

/**
 * The embedded package's binaries for this platform. The package name is computed: each machine installs only
 * its own platform's package (CI on Linux has no windows-x64 one), so the type checker must not resolve it.
 */
export async function pgBinaries(): Promise<{ pg_ctl: string; initdb: string; postgres: string }> {
  const pkg = `@embedded-postgres/${process.platform === 'win32' ? 'windows' : process.platform}-${process.arch}`;
  try {
    return (await import(pkg)) as { pg_ctl: string; initdb: string; postgres: string };
  } catch (e) {
    throw new Error(`no embedded Postgres binaries for ${process.platform}-${process.arch} (${pkg}: ${(e as Error).message})`);
  }
}

const pgUrl = (port: number, db = PG_DB): string => `postgres://${PG_USER}:${PG_PASSWORD}@127.0.0.1:${port}/${db}`;

/**
 * Run pg_ctl. Its output goes to a file, not a pipe: on Windows the server that `pg_ctl start` launches
 * inherits pg_ctl's handles, and a pipe it holds would keep spawnSync waiting for ever.
 */
function pgCtl(bin: string, args: string[]): { status: number; out: string } {
  const file = path.join(os.tmpdir(), `fto-pgctl-${process.pid}-${Date.now()}.log`);
  const fd = fs.openSync(file, 'w');
  try {
    const r = spawnSync(bin, args, { stdio: ['ignore', fd, fd], windowsHide: true });
    return { status: r.status ?? 1, out: fs.readFileSync(file, 'utf8') };
  } finally {
    fs.closeSync(fd);
    fs.rmSync(file, { force: true });
  }
}

function postmasterPid(dir: string): number | null {
  try {
    const n = Number(fs.readFileSync(path.join(dir, 'postmaster.pid'), 'utf8').split(/\r?\n/)[0]);
    return Number.isInteger(n) && n > 0 ? n : null;
  } catch {
    return null;
  }
}

export async function stopPostgres(dir: string, mode: 'fast' | 'immediate' = 'fast'): Promise<void> {
  if (!fs.existsSync(path.join(dir, 'postmaster.pid'))) return;
  const { pg_ctl } = await pgBinaries();
  const r = pgCtl(pg_ctl, ['stop', '-D', dir, '-m', mode, '-w', '-t', '30']);
  if (r.status !== 0 && fs.existsSync(path.join(dir, 'postmaster.pid'))) {
    const pid = postmasterPid(dir);
    if (pid && alive(pid)) {
      say(`pg_ctl stop -m ${mode} failed (${r.out.trim()}); killing the postmaster ${pid}`);
      killTree(pid);
    }
  }
}

/**
 * THE DATABASE RESTARTED UNDER LIVE ROLES (the control port's `pg-restart`): `pg_ctl stop` (every
 * session ends, as a template update's restart ends them), a stated time down, `pg_ctl start` until it accepts
 * connections. What it returns times the restart: the directory's freeze is measured against `ms`.
 */
export async function restartPostgres(dir: string, port: number, logFile: string, mode: 'fast' | 'immediate', downMs: number): Promise<{ stopMs: number; downMs: number; startMs: number; ms: number }> {
  const { pg_ctl } = await pgBinaries();
  const t0 = performance.now();
  const stop = pgCtl(pg_ctl, ['stop', '-D', dir, '-m', mode, '-w', '-t', '30']);
  if (stop.status !== 0) throw new Error(`pg_ctl stop -m ${mode} failed: ${stop.out.trim()}`);
  const t1 = performance.now();
  if (downMs > 0) await new Promise((resolve) => setTimeout(resolve, downMs));
  const t2 = performance.now();
  const start = pgCtl(pg_ctl, ['start', '-D', dir, '-w', '-t', '60', '-l', logFile, '-o', `-p ${port} -c listen_addresses=127.0.0.1`]);
  if (start.status !== 0) throw new Error(`pg_ctl start failed: ${start.out.trim()} (log: ${logFile})`);
  const t3 = performance.now();
  return { stopMs: t1 - t0, downMs: t2 - t1, startMs: t3 - t2, ms: t3 - t0 };
}

/** Start the embedded Postgres (initialising it with production's cluster settings when new); refuse a cluster created otherwise. */
async function startPostgres(dir: string, port: number, fresh: boolean, logFile: string): Promise<{ initMs: number | null; readyMs: number; facts: ClusterFacts }> {
  const { pg_ctl } = await pgBinaries();
  if (fresh && fs.existsSync(dir)) {
    await stopPostgres(dir, 'immediate');
    fs.rmSync(dir, { recursive: true, force: true });
  }
  let initMs: number | null = null;
  if (!fs.existsSync(path.join(dir, 'PG_VERSION'))) {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    const { default: EmbeddedPostgres } = await import('embedded-postgres');
    const t0 = performance.now();
    await new EmbeddedPostgres({
      databaseDir: dir,
      port,
      user: PG_USER,
      password: PG_PASSWORD,
      authMethod: 'scram-sha-256',
      persistent: true,
      initdbFlags: CLUSTER_FLAGS,
      onLog: (m: string) => fs.appendFileSync(logFile, m),
      onError: (m: unknown) => fs.appendFileSync(logFile, `${String(m)}\n`),
    }).initialise();
    initMs = performance.now() - t0;
  }
  const start = (): number => {
    const t0 = performance.now();
    const r = pgCtl(pg_ctl, ['start', '-D', dir, '-w', '-t', '60', '-l', logFile, '-o', `-p ${port} -c listen_addresses=127.0.0.1`]);
    if (r.status !== 0) throw new Error(`pg_ctl start failed: ${r.out.trim()} (log: ${logFile})`);
    return performance.now() - t0;
  };
  let readyMs = start();
  let settingsChanged = false;
  const admin = new pg.Client({ connectionString: pgUrl(port, 'postgres') });
  await admin.connect();
  let facts: ClusterFacts;
  try {
    facts = await clusterFacts(admin);
    if (!productionLocale(facts)) {
      throw new Error(`the cluster in ${dir} is ${facts.serverEncoding} with the ${facts.localeProvider} locale provider and locale ${facts.locale ?? 'unknown'}; production's is UTF8 with the built-in C.UTF-8 locale. Refusing to start on it: delete it or run with --fresh`);
    }
    // Idempotent, so an initialisation that was interrupted is completed by the next start.
    if ((await admin.query('select 1 from pg_database where datname = $1', [PG_DB])).rowCount === 0) await admin.query(`CREATE DATABASE ${PG_DB}`);
    for (const [k, v] of PRODUCTION_SETTINGS) {
      const cur = (await admin.query<{ v: string }>('select current_setting($1) as v', [k])).rows[0]!.v;
      if (cur !== v) {
        await admin.query(`ALTER SYSTEM SET ${k} = '${v}'`);
        settingsChanged = true;
      }
    }
  } catch (e) {
    await admin.end().catch(() => undefined);
    await stopPostgres(dir);
    throw e;
  }
  await admin.end();
  if (settingsChanged) {
    // The settings of ALTER SYSTEM need a restart (shared_buffers, max_connections); time the second start.
    pgCtl(pg_ctl, ['stop', '-D', dir, '-m', 'fast', '-w']);
    readyMs = start();
  }
  return { initMs, readyMs, facts };
}

// ------------------------------------------------------------------------------------------------- run

function stateFile(name: string): string {
  return path.join(STACK_ROOT, name, 'state.json');
}

function writeState(s: StackState): void {
  fs.writeFileSync(stateFile(s.name), `${JSON.stringify(s, null, 1)}\n`);
}

function readState(name: string): StackState | null {
  try {
    const s = JSON.parse(fs.readFileSync(stateFile(name), 'utf8')) as Partial<StackState>;
    return s.ports ? (s as StackState) : null;
  } catch {
    return null;
  }
}

/**
 * The boot manifest the stack's shell serves: deploy/boot-manifest.json when its pack is local, else the newest
 * local one; with STACK_BOOT_PACK=<pack id> a CANDIDATE of data/packs/boot, said in words (./bootPackChoice.ts).
 */
const chooseBootManifest = (): BootPackChoice | null => chooseBootPack(REPO, process.env[BOOT_PACK_SWITCH]);

/** The server bundle, built from `root`: the export of the latest commit, or the repository with the escape (`./headSnapshot.ts`); with `vesselCodec`, flying that version. */
function buildServerBundle(root: string, name: string, vesselCodec: number | null = null): string {
  const out = path.join(STACK_ROOT, name, vesselCodec === null ? 'server' : `server-${vesselCodec}`);
  const r = spawnSync(process.execPath, [path.join(root, 'deploy', 'build', 'build-server.mjs'), `--out=${out}`, ...(vesselCodec === null ? [] : [`--vessel-codec=${vesselCodec}`])], { cwd: root, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`server bundle: ${r.stderr}`);
  say(`server bundle ${r.stdout.trim()}`);
  return path.join(out, 'main.mjs');
}

/**
 * The page of `--page=build`: THE BUILD OF THE COMMIT THE SERVER PROCESSES RUN, not of the working tree (the
 * lead, 2026-12-07: until then `npm run stack:client` built whatever a dozen builders had saved and not
 * committed at that minute, so a cold start's number carried another package's half-made edit). The build runs
 * on tools/dev/at-head.mjs's export of that commit (every tracked file; the git-ignored data directories are
 * junctions to the repository's, `data/stack` among them, so the build lands in data/stack/client/<source
 * hash> as before, the hash being that of the commit's sources). With the escape (STACK_SERVE=worktree) the
 * page is the working tree's, like the server bundle.
 */
function buildClient(served: { mode: 'head' | 'worktree'; commit: string }): string {
  const build = 'node tools/dev/build-client.mjs --target=stack';
  const command = served.mode === 'head' ? `node tools/dev/heavy.mjs --class=cpu -- node tools/dev/at-head.mjs --commit=${served.commit} -- ${build}` : 'npm run --silent stack:client';
  const r = spawnSync(command, { cwd: REPO, encoding: 'utf8', shell: true, maxBuffer: 64 * 1024 * 1024 });
  if (r.status !== 0) throw new Error(`the client build failed (${command}): ${r.stderr || r.stdout}`);
  const last = r.stdout
    .trim()
    .split(/\r?\n/)
    .reverse()
    .find((l) => l.startsWith('{'));
  if (!last) throw new Error(`the client build printed no result (${command}): ${r.stdout}`);
  const j = JSON.parse(last) as { dir: string; built: boolean; seconds: number };
  const dir = path.resolve(REPO, j.dir);
  if (!fs.existsSync(path.join(dir, 'index.html'))) throw new Error(`the client build ${j.dir} is not in the repository's data/stack/client (${command})`);
  say(
    served.mode === 'head'
      ? `THE PAGE: the build of commit ${served.commit.slice(0, 12)}, ${j.dir} (${j.built ? `built in ${j.seconds} s` : 'unchanged'})`
      : `THE PAGE: THE BUILD OF THE WORKING TREE, UNCOMMITTED WORK AND ALL (${SERVE_SWITCH}=worktree), ${j.dir} (${j.built ? `built in ${j.seconds} s` : 'unchanged'})`,
  );
  return dir;
}

async function run(opts: Options, command: string[]): Promise<number> {
  const name = stackName();
  const ports = portsOfSlot(process.env.HEAVY_HELD_SLOTS);
  if (ports === null) throw new Error('the launcher runs only inside a stack slot of the heavy gate: use `npm run stack -- [options] -- <command>`');
  const candidate = process.env[BOOT_PACK_SWITCH];
  // A candidate boot pack, for measuring: refused where it could not be served, and said before anything else.
  if (candidate) say(`${chooseBootManifest()!.candidate!} (${BOOT_PACK_SWITCH}): this stack measures a candidate, not the deployed state`);
  if (opts.profile === 'load') {
    const free = os.freemem() / 1024 ** 3;
    if (free < 16) throw new Error(`--profile=load needs 16 GB of physical memory free; ${free.toFixed(1)} GB is`);
  }
  takeLock(name);
  const dataDir = path.join(STACK_ROOT, name);
  const pgDir = path.join(dataDir, 'pg');
  try {
    // A Postgres of THIS stack name left running by a launcher that died (its postmaster.pid is ours): it outlives the
    // launcher's process tree and holds the port this stack is about to ask for.
    const leftover = postmasterPid(pgDir);
    if (leftover && alive(leftover)) {
      say(`a Postgres of this stack (${name}, pid ${leftover}) was left running by a launcher that died: stopping it`);
      await stopPostgres(pgDir, 'fast');
    }
    const left = await leftoversOf(name);
    if (left.length > 0) throw new Error(`pid ${left.join(', ')} of the last stack ${name} still run (\`npm run stack -- down ${name}\`)`);
    for (const [k, p] of Object.entries(ports)) if (await portOpen(p)) throw new Error(`port ${p} (${k}) is in use by a program that is no stack of this gate, or was left by one (\`npm run stack -- down\` in its checkout)`);
  } catch (e) {
    releaseLock(name);
    throw e;
  }
  const t0 = performance.now();
  fs.mkdirSync(dataDir, { recursive: true });
  const logsDir = path.join(dataDir, 'logs');
  fs.mkdirSync(logsDir, { recursive: true });
  const token = randomBytes(16).toString('hex');
  const children: { name: string; child: ChildProcess; port: number | null; roles: string }[] = [];
  let standIn: StandIn | null = null;
  let pgStarted = false;
  let useFile: string | null = null;
  let exported = false;
  let controlServer: http.Server | null = null;
  const timings: Record<string, number> = {};
  const urls = { page: '', shell: `http://127.0.0.1:${ports.shell}`, packList: '', bucket: `http://127.0.0.1:${ports.bucket}/${STAND_IN.bucket}/p/`, mirror: '' };
  const endpointsFile = path.join(dataDir, 'endpoints.json');
  const state: StackState = {
    name,
    running: true,
    launcherPid: process.pid,
    startedAt: new Date().toISOString(),
    options: opts,
    dataDir,
    ports,
    urls,
    endpointsFile,
    processes: [],
    postgres: { dir: pgDir, port: ports.pg, url: pgUrl(ports.pg), initMs: null, readyMs: 0, facts: null, postmasterPid: null },
    bootPack: null,
    serverBundle: '',
    timings,
  };
  writeState(state);

  let tearingDown: Promise<void> | null = null;
  const teardown = (): Promise<void> => {
    tearingDown ??= (async () => {
      say('stopping');
      // The page server takes no stop message: it holds no state.
      for (const c of children) if (c.port === null && c.child.exitCode === null && c.child.pid) killTree(c.child.pid);
      for (const c of children) {
        if (c.port !== null && c.child.exitCode === null) {
          await fetch(`http://127.0.0.1:${c.port}/_ctl/stop`, { method: 'POST', headers: { 'x-stack-token': token }, signal: AbortSignal.timeout(1500) }).catch(() => undefined);
        }
      }
      if (controlServer) controlServer.close();
      // (A game process drains before it exits: the freeze, the last batch, the lease.)
      const deadline = performance.now() + 10_000;
      while (performance.now() < deadline && children.some((c) => c.child.exitCode === null && c.child.signalCode === null)) await new Promise((r) => setTimeout(r, 100));
      for (const c of children) if (c.child.exitCode === null && c.child.pid) killTree(c.child.pid);
      if (standIn) await standIn.close();
      if (pgStarted) await stopPostgres(pgDir);
      if (useFile) fs.rmSync(useFile, { force: true });
      // (The export of the commit: plain files, no link; a launcher that died leaves it to the next start.)
      if (exported) {
        try {
          removeExport(REPO, name);
        } catch (e) {
          say(`the export of the commit could not be removed (${(e as Error).message}); the next start removes it`);
        }
      }
      state.running = false;
      writeState(state);
      releaseLock(name);
      say('down');
    })();
    return tearingDown;
  };
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGBREAK', 'SIGHUP'] as const) {
    process.on(sig, () => {
      void teardown().then(() => process.exit(130));
    });
  }

  try {
    // 1. Postgres
    const pgRes = await startPostgres(pgDir, ports.pg, opts.fresh, path.join(logsDir, 'postgres.log'));
    pgStarted = true;
    state.postgres = { ...state.postgres, initMs: pgRes.initMs, readyMs: pgRes.readyMs, facts: pgRes.facts, postmasterPid: postmasterPid(pgDir) };
    timings.postgresReadyMs = pgRes.readyMs;
    if (pgRes.initMs !== null) timings.postgresInitMs = pgRes.initMs;
    say(`postgres ${pgRes.facts.serverVersionNum} ${pgRes.facts.serverEncoding}/${pgRes.facts.localeProvider} ready in ${pgRes.readyMs.toFixed(0)} ms${pgRes.initMs !== null ? ` (initialised in ${pgRes.initMs.toFixed(0)} ms)` : ''}`);
    writeState(state);

    // 2. The bucket and mirror stand-in over data/packs and the packs of things and places, where they were baked here
    standIn = await startBucketStandIn({ packsDir: path.join(REPO, 'data', 'packs'), objects: placeObjects(path.join(REPO, 'deploy', 'place-packs.json'), path.join(REPO, 'out', 'bake', 'packs')), ...STAND_IN, port: ports.bucket, log: (l) => fs.appendFileSync(path.join(logsDir, 'stand-in.log'), `${l}\n`) });

    // 3. The server bundle and the roles, of the latest commit, not of the working tree (`./headSnapshot.ts`)
    const served = serve(REPO, name, serveMode(process.env[SERVE_SWITCH]));
    exported = served.mode === 'head';
    for (const line of serveHeader(served, REPO)) say(line);
    state.served = { mode: served.mode, commit: served.commit, subject: served.subject, notServed: served.differences };
    const bundle = buildServerBundle(served.root, name);
    state.serverBundle = bundle;
    const boot = chooseBootManifest();
    state.bootPack = boot;
    if (!boot) throw new Error('no boot pack in data/packs/boot: build one first (npx tsx tools/pack/cli.ts boot --build=<client build>)');
    const clientDir = opts.page === 'build' ? buildClient(served) : null;
    if (clientDir) {
      // npm run stack:client never prunes a build that has a live use file beside it.
      useFile = `${clientDir}.use-${process.pid}`;
      fs.writeFileSync(useFile, JSON.stringify({ pid: process.pid, stack: name, since: new Date().toISOString() }));
    }
    const game = `http://127.0.0.1:${ports.game}`;
    // (The gateway accepts sockets on the process's one port: the entry's upgrade hook.)
    const gate = `ws://127.0.0.1:${ports.game}`;
    urls.mirror = `http://127.0.0.1:${ports.shell}/p/`;
    urls.packList = `${game}/packs.json`;
    const common: Record<string, string> = {
      HOST: '127.0.0.1',
      STACK_CONTROL_TOKEN: token,
      STACK_NAME: name,
      RULES: opts.rules,
      NODE_OPTIONS: opts.profile === 'load' ? '--max-old-space-size=1024' : '--max-old-space-size=512',
    };
    const packsEnv: Record<string, string> = {
      PACKS_BUCKET: STAND_IN.bucket,
      PACKS_ENDPOINT: `http://127.0.0.1:${ports.bucket}`,
      PACKS_REGION: 'us-east-1',
      PACKS_ACCESS_KEY_ID: STAND_IN.accessKeyId,
      PACKS_SECRET_ACCESS_KEY: STAND_IN.secretAccessKey,
      PACKS_PATH_STYLE: '1',
      PACK_SETS_DIR: path.join(REPO, 'data', 'packs'),
      MIRROR_BASE: urls.mirror,
      MIRROR_MODE: opts.mirror,
      MIRROR_SLICE_BYTES: String(SLICE_BYTES),
      BOOT_MANIFEST: boot.manifest,
      ENDPOINT_GATE: gate,
      ENDPOINT_API: game,
      ENDPOINT_PUB: game,
    };
    const baseEnv = roleBaseEnv(process.env);
    // What the game role needs beside the database (server/config.ts). The operator switch is ON here and on
    // rehearsal environments only: the stack's token is the operator's token.
    const gameEnv: Record<string, string> = {
      LOBBY_EPOCH_TICK: process.env.STACK_EPOCH_TICK ?? LOCAL_EPOCH_TICK,
      OPS_TOKEN: token,
      OPERATOR_SWITCH: 'on',
      // (This machine does other work beside it: a pass that waits for a core says nothing of the universe's load.)
      ADMISSION_PASS_MS: '1000',
      // (Every pilot of the stack comes from this machine's one address.)
      SESSIONS_PER_ADDRESS: '1000',
      ...(process.env.STACK_RULES_FILE ? { RULES_FILE: path.resolve(REPO, process.env.STACK_RULES_FILE) } : {}),
      // (The definitions are the commit's too; with the escape the role reads the working tree's, its default.)
      ...(served.mode === 'head' ? { DEFS_DIR: path.join(served.root, 'data', 'defs') } : {}),
      // What a suite sets for the game role (`STACK_GAME_<NAME>=value` reaches it as `<NAME>`): the idle level, a shortened interval.
      ...Object.fromEntries(Object.entries(process.env).flatMap(([k, v]) => (k.startsWith('STACK_GAME_') && v !== undefined ? [[k.slice('STACK_GAME_'.length), v]] : []))),
    };
    /** Start (or start again) a process of the stack: the same bundle, environment and log file. */
    const startProc = (spec: ProcSpec): ChildProcess => {
      const env: Record<string, string | undefined> = { ...baseEnv, ...common, ROLES: spec.roles, PORT: String(spec.port) };
      if (spec.db) env.DATABASE_URL = pgUrl(ports.pg);
      if (spec.packs) Object.assign(env, packsEnv);
      if (spec.roles.split(',').includes('game')) Object.assign(env, gameEnv);
      if (spec.name === 'shell' && clientDir) env.STATIC_DIR = clientDir;
      if (spec.name === 'shell') env.SHELL_SOURCE_MAPS = '1'; // the local stack only: production never sets it
      // (Every browser of the stack comes from this machine's one address.)
      if (spec.name === 'shell') Object.assign(env, { EGRESS_CLIENT_PER_ADDRESS_BYTES_PER_DAY: '1e12', EGRESS_MIRROR_PER_ADDRESS_BYTES_PER_DAY: '1e12', EGRESS_PUBLIC_PER_ADDRESS_BYTES_PER_DAY: '1e12' });
      const out = fs.openSync(path.join(logsDir, `${spec.name}.log`), 'a');
      const child = spawn(process.execPath, [spec.bundle ?? bundle], { cwd: REPO, env, stdio: ['ignore', out, out], windowsHide: true });
      fs.closeSync(out);
      const at = children.findIndex((c) => c.name === spec.name);
      const entry = { name: spec.name, child, port: spec.port, roles: spec.roles };
      if (at >= 0) children[at] = entry;
      else children.push(entry);
      const listed = state.processes.find((p) => p.name === spec.name);
      if (listed) Object.assign(listed, { pid: child.pid!, port: spec.port });
      else state.processes.push({ name: spec.name, pid: child.pid!, port: spec.port, roles: spec.roles });
      writeState(state);
      return child;
    };
    let clientBuild = 'dev';
    /** The endpoint document, with the game at `port`. */
    const writeEndpoints = (port: number): void => {
      const at = `127.0.0.1:${port}`;
      const doc = { v: 1, build: clientBuild, gate: [`ws://${at}`], api: [`http://${at}`], pub: [`http://${at}`], bootPack: { url: `${urls.shell}/pack/${boot.hash}.pack`, hash: boot.hash, bytes: boot.bytes }, ...(boot.candidate ? { bootPackIs: boot.candidate } : {}) };
      fs.writeFileSync(endpointsFile, `${JSON.stringify(doc, null, 1)}\n`);
    };
    const specs = stackProcesses(ports);
    for (const spec of specs) startProc(spec);

    // THE CONTROL PORT: what a suite does to a process of the stack in place of a signal
    // (Windows cannot deliver SIGTERM to another process): `stop` is the drain by control message, `kill` the
    // death without a word, `start` the restart policy, `rollout` a deploy. The token is in the state file, which only this
    // machine reads (data/stack is not in the repository).
    const exited = (child: ChildProcess, ms: number): Promise<boolean> =>
      new Promise((resolve) => {
        if (child.exitCode !== null || child.signalCode !== null) return resolve(true);
        const timer = setTimeout(() => resolve(false), ms);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve(true);
        });
      });
    controlServer = http.createServer((req, res) => {
      const reply = (status: number, body: Record<string, unknown>): void => {
        const b = Buffer.from(JSON.stringify(body));
        res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': String(b.length) }).end(b);
      };
      void (async () => {
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');
        if (req.method !== 'POST' || req.headers['x-stack-token'] !== token) return reply(404, { ok: false });
        const action = url.pathname.slice(1);
        if (action === 'status') return reply(200, { ok: true, processes: children.map((c) => ({ name: c.name, pid: c.child.pid, running: c.child.exitCode === null && c.child.signalCode === null, exitCode: c.child.exitCode })) });
        if (action === 'pg-restart') {
          // The database restarted under the live roles: `mode` fast (the default) or immediate, `downMs` between the stop and the start.
          const mode = url.searchParams.get('mode') === 'immediate' ? 'immediate' : 'fast';
          const downMs = Math.max(0, Math.min(60_000, Number(url.searchParams.get('downMs') ?? 0) || 0));
          const r = await restartPostgres(pgDir, ports.pg, path.join(logsDir, 'postgres.log'), mode, downMs);
          state.postgres.postmasterPid = postmasterPid(pgDir);
          writeState(state);
          say(`control: postgres restarted (${mode}; stop ${r.stopMs.toFixed(0)} ms, down ${r.downMs.toFixed(0)} ms, start ${r.startMs.toFixed(0)} ms)`);
          return reply(200, { ok: true, mode, ...r });
        }
        const spec = specs.find((s) => s.name === url.searchParams.get('name'));
        const entry = spec ? children.find((c) => c.name === spec.name) : undefined;
        if (!spec || !entry) return reply(400, { ok: false, error: `no process "${url.searchParams.get('name')}" in the stack` });
        const t = performance.now();
        if (action === 'stop') {
          await fetch(`http://127.0.0.1:${spec.port}/_ctl/stop`, { method: 'POST', headers: { 'x-stack-token': token }, signal: AbortSignal.timeout(5000) }).catch(() => undefined);
          const gone = await exited(entry.child, 60_000);
          say(`control: ${spec.name} stopped by the drain message (${gone ? `exit ${entry.child.exitCode}` : 'STILL RUNNING after 60 s'})`);
          return reply(gone ? 200 : 500, { ok: gone, exitCode: entry.child.exitCode, ms: performance.now() - t });
        }
        if (action === 'kill') {
          if (entry.child.pid && entry.child.exitCode === null) killTree(entry.child.pid);
          const gone = await exited(entry.child, 10_000);
          say(`control: ${spec.name} killed`);
          return reply(gone ? 200 : 500, { ok: gone, ms: performance.now() - t });
        }
        if (action === 'rollout') {
          // As the hosting deploys: the next process is started beside the one that serves, which is told to go, with
          // `drainS` to do it in, once the next is healthy; from then on the endpoint document names the next. With
          // `vesselCodec` the next flies another version. Nobody waits here for the one before to be gone: `status` says it.
          if (entry.child.exitCode !== null || entry.child.signalCode !== null) return reply(409, { ok: false, error: `${spec.name} is not running` });
          const before = `${spec.name}-before`;
          const last = children.find((c) => c.name === before);
          if (last && last.child.exitCode === null && last.child.signalCode === null) return reply(409, { ok: false, error: `the ${spec.name} of the last rollout still runs` });
          const codec = url.searchParams.get('vesselCodec');
          const drainS = Number(url.searchParams.get('drainS') ?? 2);
          const from = spec.port;
          const next = codec === null ? bundle : buildServerBundle(served.root, name, Number(codec));
          if (last) children.splice(children.indexOf(last), 1);
          entry.name = before;
          state.processes = state.processes.filter((p) => p.name !== before);
          state.processes.find((p) => p.name === spec.name)!.name = before;
          Object.assign(spec, { port: from === ports.game ? ports.gameNext : ports.game, bundle: next });
          const child = startProc(spec);
          await waitFor(`${spec.name} health`, async () => {
            if (child.exitCode !== null) throw new Error(`${spec.name} exited with ${child.exitCode}`);
            return httpOk(`http://127.0.0.1:${spec.port}/healthz`);
          }, 60_000);
          writeEndpoints(spec.port);
          await fetch(`http://127.0.0.1:${from}/_ctl/stop`, { method: 'POST', headers: { 'x-stack-token': token, 'x-drain-s': String(drainS) }, signal: AbortSignal.timeout(5000) });
          say(`control: ${spec.name} pid ${child.pid} on port ${spec.port} takes over from pid ${entry.child.pid}, which has ${drainS} s to go`);
          return reply(200, { ok: true, from, to: spec.port, ms: performance.now() - t });
        }
        if (action === 'start') {
          if (entry.child.exitCode === null && entry.child.signalCode === null) return reply(409, { ok: false, error: `${spec.name} is running` });
          const child = startProc(spec);
          await waitFor(`${spec.name} health`, async () => {
            if (child.exitCode !== null) throw new Error(`${spec.name} exited with ${child.exitCode}`);
            return httpOk(`http://127.0.0.1:${spec.port}/healthz`);
          }, 60_000);
          say(`control: ${spec.name} started again (pid ${child.pid})`);
          return reply(200, { ok: true, pid: child.pid, ms: performance.now() - t });
        }
        return reply(404, { ok: false });
      })().catch((e: unknown) => reply(500, { ok: false, error: (e as Error).message }));
    });
    await new Promise<void>((resolve) => controlServer!.listen(ports.ctl, '127.0.0.1', resolve));
    state.control = { url: `http://127.0.0.1:${ports.ctl}`, token };
    writeState(state);
    const tRoles = performance.now();
    await Promise.all(
      children.map((c) =>
        waitFor(
          `${c.name} health (log: data/stack/${name}/logs/${c.name}.log)`,
          async () => {
            if (c.child.exitCode !== null) throw new Error(`${c.name} exited with ${c.child.exitCode} (log: data/stack/${name}/logs/${c.name}.log)`);
            return httpOk(`http://127.0.0.1:${c.port}/healthz`);
          },
          60_000,
        ),
      ),
    );
    timings.rolesHealthyMs = performance.now() - tRoles;

    // 4. The endpoint document and the page
    const shellVersion = (await (await fetch(`${urls.shell}/version.json`)).json()) as { clientBuild: string | null };
    clientBuild = shellVersion.clientBuild ?? 'dev';
    writeEndpoints(ports.game);
    if (opts.page === 'dev') {
      const out = fs.openSync(path.join(logsDir, 'page.log'), 'a');
      const vite = spawn(process.execPath, [path.join(path.dirname(createRequire(import.meta.url).resolve('vite/package.json')), 'bin', 'vite.js'), '--port', String(ports.page), '--strictPort', '--host', '127.0.0.1'], {
        cwd: REPO,
        env: { ...baseEnv, STACK_ENDPOINTS: endpointsFile },
        stdio: ['ignore', out, out],
        windowsHide: true,
      });
      children.push({ name: 'page', child: vite, port: null, roles: 'vite dev server' });
      state.processes.push({ name: 'page', pid: vite.pid!, port: ports.page, roles: 'vite dev server' });
      urls.page = `http://127.0.0.1:${ports.page}`;
      timings.pageReadyMs = await waitFor('the dev server', () => httpOk(`${urls.page}/endpoints.json`), 120_000);
    } else urls.page = urls.shell;
    timings.upMs = performance.now() - t0;
    writeState(state);
    say(`up in ${(timings.upMs / 1000).toFixed(1)} s: page ${urls.page}, endpoints ${path.relative(REPO, endpointsFile)}`);

    // 5. The command, or the foreground
    if (command.length === 0) {
      say('no command: running until interrupted (Ctrl+C)');
      await new Promise<never>(() => undefined);
    }
    const code = await new Promise<number>((resolve) => {
      const c = spawn(command.map(quoteArg).join(' '), {
        stdio: 'inherit',
        shell: true,
        cwd: REPO,
        env: { ...process.env, STACK_URL: urls.page, STACK_ENDPOINTS: endpointsFile, STACK_STATE: stateFile(name), STACK_SERVED: served.mode, STACK_COMMIT: served.commit },
      });
      c.on('exit', (code, signal) => resolve(code ?? (signal ? 1 : 0)));
      c.on('error', (e) => {
        say(`command failed to start: ${e.message}`);
        resolve(127);
      });
    });
    say(`command exited with ${code}`);
    await teardown();
    return code;
  } catch (e) {
    say(`failed: ${(e as Error).message}`);
    await teardown();
    return 1;
  }
}

// ---------------------------------------------------------------------------------------- status, down

/** Resident memory (bytes) of processes, Postgres children included, from one PowerShell call. */
export function residentMemory(pids: number[], postmaster: number | null): { byPid: Map<number, number>; postgres: number } {
  const byPid = new Map<number, number>();
  let postgres = 0;
  if (process.platform !== 'win32') return { byPid, postgres };
  const ps = [
    `$ids = @(${pids.filter((p) => alive(p)).join(',') || '0'})`,
    `Get-Process -Id $ids -ErrorAction SilentlyContinue | ForEach-Object { "p $($_.Id) $($_.WorkingSet64)" }`,
    postmaster ? `Get-CimInstance Win32_Process -Filter "ProcessId=${postmaster} OR ParentProcessId=${postmaster}" | ForEach-Object { "g $($_.ProcessId) $($_.WorkingSetSize)" }` : '',
  ].join('; ');
  const r = spawnSync('powershell', ['-NoProfile', '-Command', ps], { encoding: 'utf8', windowsHide: true });
  for (const line of (r.stdout ?? '').split(/\r?\n/)) {
    const m = /^([pg]) (\d+) (\d+)$/.exec(line.trim());
    if (!m) continue;
    if (m[1] === 'p') byPid.set(Number(m[2]), Number(m[3]));
    else postgres += Number(m[3]);
  }
  return { byPid, postgres };
}

/** The stacks this checkout has a state or a lock of, in the order of their names. */
function stackNames(): string[] {
  if (!fs.existsSync(STACK_ROOT)) return [];
  return fs.readdirSync(STACK_ROOT).filter((n) => fs.existsSync(stateFile(n)) || fs.existsSync(lockFile(n))).sort();
}

/** Processes a stack of this name left running, by its last state: a launcher that died takes nothing down. (With none of its ports open they are gone, and their pids other programs' by now.) */
async function leftoversOf(name: string): Promise<number[]> {
  const s = readState(name);
  if (!s?.running) return [];
  const open = await Promise.all(Object.values(s.ports).map(portOpen));
  return open.includes(true) ? [...s.processes.map((p) => p.pid), s.launcherPid].filter((pid) => pid !== process.pid && alive(pid)) : [];
}

async function statusOf(name: string): Promise<number> {
  const lock = readLock(name);
  const s = readState(name);
  if (!lock) {
    const left = await leftoversOf(name);
    console.log(left.length === 0 ? `stack ${name}: not running` : `stack ${name}: its launcher is gone and pid ${left.join(', ')} still run (\`npm run stack -- down ${name}\`)`);
    return left.length === 0 ? 0 : 1;
  }
  const up = alive(lock.pid);
  console.log(`stack ${name}: launcher pid ${lock.pid} ${up ? 'running' : `DEAD (\`npm run stack -- down ${name}\`)`} since ${lock.since}`);
  if (!s) return up ? 0 : 1;
  console.log(`page ${s.urls.page}, profile ${s.options.profile}, postgres ${s.postgres.facts?.serverVersionNum ?? '?'} ${s.postgres.facts?.serverEncoding ?? ''}/${s.postgres.facts?.localeProvider ?? ''}`);
  if (s.bootPack?.candidate) console.log(`${s.bootPack.candidate} (${BOOT_PACK_SWITCH}): what this stack measures is the candidate, not the deployed state`);
  const pids = [s.launcherPid, ...s.processes.map((p) => p.pid)];
  const mem = residentMemory(pids, postmasterPid(s.postgres.dir));
  const mb = (b: number): string => `${(b / 1024 ** 2).toFixed(0)} MB`;
  const rows: [string, number][] = [['launcher (bucket and mirror stand-in)', mem.byPid.get(s.launcherPid) ?? 0], ...s.processes.map((p) => [`${p.name} (${p.roles}) :${p.port ?? ''}`, mem.byPid.get(p.pid) ?? 0] as [string, number]), ['postgres (all processes)', mem.postgres]];
  for (const [n, b] of rows) console.log(`  ${n.padEnd(40)} ${mb(b).padStart(8)}`);
  const page = s.processes.find((p) => p.name === 'page');
  const total = rows.reduce((n, [, b]) => n + b, 0);
  const pageBytes = page ? (mem.byPid.get(page.pid) ?? 0) : 0;
  console.log(`  ${'total'.padEnd(40)} ${mb(total).padStart(8)}`);
  console.log(`  ${'stack without the page server'.padEnd(40)} ${mb(total - pageBytes).padStart(8)}`);
  console.log(JSON.stringify({ residentBytes: total, withoutPage: total - pageBytes, postgres: mem.postgres }));
  return 0;
}

async function status(name: string | null): Promise<number> {
  const names: string[] = name !== null ? [name] : [];
  if (name === null) for (const n of stackNames()) if (fs.existsSync(lockFile(n)) || (await leftoversOf(n)).length > 0) names.push(n);
  if (names.length === 0) console.log('no stack is running');
  let code = 0;
  for (const n of names) code = Math.max(code, await statusOf(n));
  return code;
}

async function downOne(name: string): Promise<number> {
  let cleaned = 0;
  const lock = readLock(name);
  if (lock && alive(lock.pid)) {
    console.log(`the launcher (pid ${lock.pid}) is alive: stopping it first`);
    killTree(lock.pid);
  }
  const s = readState(name);
  const ran = s?.running ?? false;
  if (s) {
    for (const pid of await leftoversOf(name)) {
      killTree(pid);
      cleaned++;
    }
    if (fs.existsSync(path.join(s.postgres.dir, 'postmaster.pid'))) {
      await stopPostgres(s.postgres.dir, 'fast');
      cleaned++;
    }
    if (s.running) {
      s.running = false;
      writeState(s);
    }
  }
  fs.rmSync(lockFile(name), { force: true });
  const open: number[] = [];
  // (The ports of one that went down in order may be another stack's by now.)
  if (s && ran) for (const p of Object.values(s.ports)) if (await portOpen(p)) open.push(p);
  console.log(open.length === 0 ? `down ${name}: ${cleaned} leftover(s) stopped; no port of it is open` : `down ${name}: ports still open: ${open.join(', ')} (something outside the stack holds them)`);
  return open.length === 0 ? 0 : 1;
}

/** Without a name: the one stack that is up, or what is left of any that died. Of several that are up it is asked which. */
async function down(name: string | null, all: boolean): Promise<number> {
  const up = stackNames().filter((n) => alive(readLock(n)?.pid ?? 0));
  if (name === null && !all && up.length > 1) {
    console.log(`several stacks are up (${up.join(', ')}): name the one to stop, or --all`);
    return 2;
  }
  let code = 0;
  for (const n of name !== null ? [name] : stackNames()) code = Math.max(code, await downOne(n));
  const clientRoot = path.join(STACK_ROOT, 'client');
  if (fs.existsSync(clientRoot)) {
    for (const f of fs.readdirSync(clientRoot)) {
      const m = /\.use-(\d+)$/.exec(f);
      if (m && !alive(Number(m[1]))) fs.rmSync(path.join(clientRoot, f), { force: true });
    }
  }
  return code;
}

// ------------------------------------------------------------------------------------------------ main

/** The launcher's command line (deploy/local/stack.mjs calls it; importing this module runs nothing). */
export async function main(argv: string[]): Promise<number> {
  try {
    if (argv[0] === 'status' || argv[0] === 'down') {
      const given = argv.slice(1).find((a) => !a.startsWith('--')) ?? process.env.STACK_NAME;
      const name = given ? stackName(given) : null;
      return argv[0] === 'status' ? await status(name) : await down(name, argv.includes('--all'));
    }
    const { opts, command } = parseArgs(argv);
    return await run(opts, command);
  } catch (e) {
    say((e as Error).message);
    return 2;
  }
}
